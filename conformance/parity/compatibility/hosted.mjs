import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { requireProof } from './recordings.mjs';

// A recording proves the shape of one provider's buffered search response.
// It cannot establish how another deployment, query or tool policy behaves.
const bytes = readFileSync(new URL('./hosted.json', import.meta.url));
export const hostedDigest = createHash('sha256').update(bytes).digest('hex');
const recordings = new Map();
for (const row of JSON.parse(bytes)) {
  if (recordings.has(row.id)) throw Error('Duplicate hosted recording ' + row.id);
  recordings.set(row.id, row);
}

export function searchControls(body) {
  const { tools, tool_choice, toolConfig, web_search_options, parallel_tool_calls, max_tool_calls } = body;
  const input = body.messages ?? body.input ?? body.contents;
  const parts = Array.isArray(input) && input.length === 1 && input[0].role === 'user'
    ? input[0].parts ?? input[0].content : input;
  const query = Array.isArray(parts) && parts.length === 1 && typeof parts[0]?.text === 'string' &&
    Object.keys(parts[0]).every((key) => key === 'text' || (key === 'type' && parts[0].type === 'text'))
    ? parts[0].text : parts;
  return JSON.parse(JSON.stringify({ query, tools, tool_choice, toolConfig, web_search_options,
    parallel_tool_calls, max_tool_calls, system: body.system, instructions: body.instructions }));
}

export function hostedReply(d, body, records = recordings) {
  const row = records.get(d.id);
  if (!row || body.stream || (body.model !== undefined && d.model !== body.model)) return;
  if (!['wire', 'provider', 'providerApi', 'model'].every((key) => row[key] === d[key])) return;
  if (!isDeepStrictEqual(row.controls, searchControls(body))) return;
  // The recording has a separate output budget. Its limits never stand in
  // for an explicit tool limit or any other control in the client request.
  return structuredClone(row.raw);
}

// Count provider-reported units before Tokedex translates the reply. One
// search can produce many pages or citations and several distinct queries.
export function hostedUnits(raw) {
  const reported = raw.usage?.server_tool_use?.web_search_requests ?? raw.usage?.web_search_usage?.tool_usage;
  if (reported !== undefined) return reported;
  if (raw.output) return raw.output.filter((item) => item.type === 'web_search_call').length;
  if (raw.candidates) {
    const { content, groundingMetadata } = raw.candidates[0];
    return new Set([
      ...(groundingMetadata?.webSearchQueries ?? []),
      ...content.parts.flatMap((p) => p.toolCall?.args?.queries ?? []),
    ]).size;
  }
  const calls = raw.choices?.[0]?.message?.annotations?.filter((a) => a.type === 'tool_use' && a.tool_use?.status === 'completed');
  if (calls?.length) return new Set(calls.map((a) => a.tool_use.call_id)).size;
  const results = raw.content?.filter((item) => item.type === 'web_search_tool_result' && Array.isArray(item.content));
  return results?.length || undefined;
}

function completed(reply) {
  if (reply.output) return reply.output.some((item) => item.type === 'web_search_call' && item.status === 'completed');
  if (reply.content)
    return reply.content.some((item, index) => item.type === 'web_search_tool_result' && Array.isArray(item.content) &&
      reply.content.slice(0, index).some((call) =>
        call.type === 'server_tool_use' && call.name === 'web_search' && call.id && call.id === item.tool_use_id));
  if (reply.candidates) {
    const parts = reply.candidates[0].content.parts;
    return parts.some((p, index) => p.toolResponse?.id && !p.toolResponse.response?.error &&
      parts.slice(0, index).some((prev) => prev.toolCall?.id === p.toolResponse.id));
  }
  return hostedUnits(reply) > 0;
}

function answers(reply) {
  if (reply.candidates) return reply.candidates[0].content.parts.filter((p) => p.text && !p.thought);
  if (reply.choices) {
    const message = reply.choices[0].message;
    return [{ text: message.content, annotations: message.annotations }];
  }
  const blocks = reply.content ?? reply.output.filter((item) => item.type === 'message').flatMap((m) => m.content);
  return blocks.filter((item) => ['text', 'output_text'].includes(item.type));
}

function citations(reply) {
  if (reply.candidates) {
    const metadata = reply.candidates[0].groundingMetadata;
    return (metadata?.groundingSupports ?? []).flatMap((support) =>
      (support.groundingChunkIndices ?? []).map((index) => metadata.groundingChunks[index].web?.uri)).filter(Boolean);
  }
  return answers(reply).flatMap((part) =>
    (part.annotations ?? part.citations ?? []).flatMap((a) => {
      const link = a.url_citation ?? a;
      if (link.type === 'web_search_result_location') return [link.url];
      if (a.type !== 'url_citation') return [];
      const start = link.start_index, end = link.end_index;
      if (start === undefined && end === undefined && part.text?.includes(link.url)) return [link.url];
      return Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end > start && end <= part.text.length
        ? [link.url] : [];
    }));
}

// Independently attribute a missing result at the provider boundary and
// reject loss or invention after projection. Chat has no server call item.
export function checkHostedResult(api, task, reply, raw) {
  if (task === 'search-execution') {
    const executed = completed(raw);
    if (api !== 'chat') requireProof(completed(reply) === executed, 'Search execution changed during translation');
    return executed ? 'pass' : 'external';
  }
  if (task === 'search-answer') {
    const correct = (value) => /HTTP Semantics/i.test(answers(value).map((part) => part.text).join(''));
    requireProof(correct(reply) === correct(raw), 'Search answer changed during translation');
    return correct(raw) ? 'pass' : 'external';
  }
  requireProof(task === 'search-citation', 'Unknown search assertion');
  const sources = new Set(citations(raw));
  const received = new Set(citations(reply));
  // Chat renders uncited search results as a source appendix. Those
  // links must be provider URLs but cannot prove a quoted answer span.
  const available = new Set(sources);
  // Responses can include source-only annotations with an empty span.
  // Messages keeps the URL without a quote. It cannot supply missing
  // provider evidence or attribute a new quote to that source.
  if (api === 'messages' && raw.output) {
    for (const part of answers(raw)) {
      for (const link of part.annotations ?? []) {
        if (link.type === 'url_citation' && link.start_index === 0 && link.end_index === 0) {
          const echoed = answers(reply).flatMap((p) => p.citations ?? []).filter((c) => c.url === link.url);
          requireProof(echoed.length && echoed.every((c) => !c.cited_text), 'Unanchored search source changed');
          available.add(link.url);
        }
      }
    }
  }
  if (api === 'chat') {
    for (const item of raw.content ?? [])
      if (item.type === 'web_search_tool_result' && Array.isArray(item.content))
        for (const source of item.content) available.add(source.url);
    for (const chunk of raw.candidates?.[0]?.groundingMetadata?.groundingChunks ?? []) available.add(chunk.web?.uri);
    for (const item of raw.output ?? [])
      for (const source of item.action?.sources ?? []) available.add(source.url);
    for (const entry of raw.choices?.[0]?.message?.annotations ?? [])
      if (entry.type === 'url_citation' && entry.url) available.add(entry.url);
  }
  requireProof([...sources].every((url) => url && received.has(url)) && [...received].every((url) => url && available.has(url)),
    'Search citation changed during translation');
  return sources.size ? 'pass' : 'external';
}
