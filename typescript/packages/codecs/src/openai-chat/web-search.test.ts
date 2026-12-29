import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  fidelityDecision,
  fidelityReport,
  providerEgressContext,
  type CanonicalResponseRequest,
  type ModelStreamEvent,
  type OutputItem,
  type ProviderIngressContext,
} from '@tokedex/core/ir';
import { analyzeOpenAiChatRequest } from './provider/analyze-request.js';
import { createOpenAiChatStreamDecoder } from './provider/stream-decoder.js';
import { decodeOpenAiChatResponse } from './provider/decode-response.js';
import { encodeOpenAiChatRequest } from './provider/encode-request.js';
import { OPENAI_CHAT_PROFILE } from './provider/profile.js';
import type { OpenAiChatHostConventions } from './provider/host-conventions.js';
import { decodeChatSdkRequest } from './sdk/decode-request.js';
import { chatCitationEcho } from './web-search.js';
import { answerReport } from '../shared/answer-report.js';
import { decodeRequest, withChatPublicIngress } from './decode-request.js';
import { createOpenAiChatPublicEventProjector, encodeOpenAiChatPublicResponse } from './public-canonical.js';
import { encodeCanonicalResponsesEvent } from '../responses/public/encode-event.js';
import { createAnthropicPublicEventProjector } from '../anthropic/public-canonical.js';

const decodePublic = (fields: Record<string, unknown>) => {
  const decoded = decodeRequest({ model: 'fixture', messages: [{ role: 'user', content: 'find references' }], ...fields });
  assert.equal(decoded.providerParams, undefined);
  return withChatPublicIngress(decodeChatSdkRequest(decoded.request), decoded.rawRequest);
};

test('Chat search options declare a hosted tool independently of client tool names, order and choice', () => {
  const body = {
    tools: [{ type: 'function', function: { name: 'web_search', parameters: { type: 'object' } } }, { type: 'custom', custom: { name: 'edit' } }],
    tool_choice: { type: 'function', function: { name: 'web_search' } },
  };
  const functions = decodePublic(body);
  assert.deepEqual(functions.tools?.map((tool) => tool.type), ['function', 'custom']);
  const both = decodePublic({ ...body, web_search_options: {} });
  assert.deepEqual(both.tools, [...functions.tools, { type: 'web_search' }]);
  assert.deepEqual(both.toolChoice, { type: 'function', name: 'web_search' });
  assert.deepEqual(decodePublic({ web_search_options: {} }).tools, [{ type: 'web_search' }]);
  assert.equal(decodePublic({ web_search_options: null }).tools, undefined);
});

test('Chat search controls survive admission and malformed or unknown options cannot broaden access', () => {
  const approximate = { city: 'Singapore', country: 'SG', timezone: 'Asia/Singapore' };
  const options = { search_context_size: 'low', user_location: { type: 'approximate', approximate } };
  assert.deepEqual(decodePublic({ web_search_options: options }).tools, [
    { type: 'web_search', searchContextSize: 'low', userLocation: { type: 'approximate', ...approximate } },
  ]);
  for (const invalid of [true, [], { filters: {} }, { search_context_size: 'huge' }, { user_location: approximate },
    { user_location: { type: 'approximate', approximate: { city: 1 } } }, { user_location: { ...options.user_location, extra: 1 } }])
    assert.throws(() => decodePublic({ web_search_options: invalid }), /web_search_options/);
});

const request: CanonicalResponseRequest = {
  model: 'host-model', input: 'Search for this document.', toolChoice: 'auto',
  tools: [{ type: 'function', name: 'shell', parameters: { type: 'object' } }, { type: 'web_search' }],
};
const ingress: ProviderIngressContext = { profile: OPENAI_CHAT_PROFILE, requestModel: request.model, publicResponseIdFor: () => 'resp_search' };
const egress = providerEgressContext(OPENAI_CHAT_PROFILE, 'https://host.test', undefined, fidelityDecision(OPENAI_CHAT_PROFILE, fidelityReport(), 'best_effort'));
const url = 'https://example.org/source';
const title = 'Source';
const content = 'Source ' + url;
const completion = { id: 'chatcmpl-host', created: 1, model: request.model };
const deepSeekCall = {
  id: 'search1', type: 'deepseek_web_search', status: 'completed',
  action: { type: 'search', queries: ['source', 'references'] }, sources: [{ url, snippet: 'private' }],
};
const deepSeek = {
  server_tool_calls: [{ calls: [deepSeekCall, { ...deepSeekCall, id: 'fetch1', action: { type: 'open_page', url } }] }],
  annotations: [{ type: 'url_citation', url_citation: { title, url, start_index: 0, end_index: title.length } }],
};
const mimo = { annotations: [{ type: 'url_citation', title, url, summary: 'private' }] };

function publicChatAnnotations(stream: readonly ModelStreamEvent[], hasClientCall = false) {
  const projector = createOpenAiChatPublicEventProjector(completion);
  const frames = stream.flatMap((event) => projector.project(event));
  assert.doesNotMatch(JSON.stringify(frames), /private|server_tool_calls|tokedex\.usage|web_search_usage/);
  assert.equal(JSON.stringify(frames).includes('"tool_calls":'), hasClientCall);
  return frames.flatMap((frame) => 'data' in frame && typeof frame.data === 'object'
    ? (frame.data as { choices: { delta: { annotations?: unknown[] } }[] }).choices.flatMap((choice) => choice.delta.annotations ?? []) : []);
}

for (const webSearchTool of ['deepseek_web_search', 'web_search'] as const) {
  const conventions: OpenAiChatHostConventions = { webSearchTool };
  test(`Chat carries only the translated search on a reviewed host with ${webSearchTool}, preserving ordinary functions`, () => {
    const wire = encodeOpenAiChatRequest(request, egress, conventions);
    assert.deepEqual(wire['tools'], [{ type: 'function', function: { name: 'shell', parameters: { type: 'object' } } }, { type: webSearchTool }]);
    assert.equal(wire['tool_choice'], 'auto');
    assert.equal(analyzeOpenAiChatRequest(request, undefined, 'strict', conventions).fidelity, 'unsupported');
    assert.equal(analyzeOpenAiChatRequest(request, undefined, 'best_effort').fidelity, 'unsupported');
    assert.throws(() => encodeOpenAiChatRequest({ ...request, tools: [{ type: 'web_search', filters: { allowed_domains: ['example.org'] } }] }, egress, conventions));
  });

  test(`Chat decodes ${webSearchTool} evidence once with cited URLs in both buffered and streamed responses`, () => {
    const isDeepSeek = webSearchTool === 'deepseek_web_search';
    const evidence = isDeepSeek ? deepSeek : mimo;
    const startIndex = isDeepSeek ? 0 : content.indexOf(url);
    const expected = { type: 'url_citation', title, url, startIndex, endIndex: isDeepSeek ? title.length : content.length };
    const message = { role: 'assistant', content, ...evidence };
    const buffered = decodeOpenAiChatResponse({ ...completion, choices: [{ index: 0, message, finish_reason: 'stop' }] }, ingress, conventions);
    const decoder = createOpenAiChatStreamDecoder(ingress, conventions);
    const stream = [{ role: 'assistant' }, { content }, evidence, evidence, {}].flatMap((delta, i) =>
      decoder.decode({ ...completion, choices: [{ index: 0, delta, finish_reason: i === 4 ? 'stop' : null }] }),
    ).concat(decoder.finish());
    const events = stream.map(({ event }) => event);
    const streamed = events.flatMap((event) => event.type === 'response.completed' ? [event.response] : [])[0]!;
    assert.deepEqual(events.flatMap((event) => event.type === 'response.output_text.annotation.added' ? [event.annotation] : []), [expected]);
    for (const { output } of [buffered.responses[0]!, streamed]) {
      assert.deepEqual(output.flatMap((item) => item.type === 'web_search_call' ? [{ action: item.action, status: item.status }] : []), [{
        action: { type: 'search', ...(isDeepSeek ? { query: 'source', queries: ['source', 'references'] } : {}), sources: [{ type: 'url', url }] },
        status: 'completed',
      }]);
      assert.deepEqual(output.flatMap((item) => item.type === 'message' && typeof item.content !== 'string' ? item.content : []), [{ type: 'output_text', text: content, annotations: [expected] }]);
    }
    const annotations = [{ type: 'url_citation', url_citation: { url, title, start_index: expected.startIndex, end_index: expected.endIndex } }];
    assert.deepEqual(encodeOpenAiChatPublicResponse(buffered, completion).choices[0]!.message, { role: 'assistant', content, annotations });
    assert.deepEqual(publicChatAnnotations(stream), annotations);
  });
}

test('Chat excludes credentials from search sources, citations and echoed annotations', () => {
  for (const url of ['https://reader@example.org/', 'https://:placeholder@example.org/']) {
    const annotations = [{ type: 'url_citation', url_citation: { title, url, start_index: 0, end_index: title.length } }];
    const call = { ...deepSeekCall, sources: [{ url }] };
    const message = { role: 'assistant', content, annotations, server_tool_calls: [{ calls: [call] }] };
    const buffered = decodeOpenAiChatResponse({ ...completion, choices: [{ message, finish_reason: 'stop' }] }, ingress, { webSearchTool: 'deepseek_web_search' });
    assert.ok(!JSON.stringify(buffered.responses[0]!.output).includes(url));
    assert.deepEqual(encodeOpenAiChatPublicResponse(buffered, completion).choices[0]!.message, { role: 'assistant', content });
    assert.equal(chatCitationEcho(annotations, content), false);
  }
});

test('an ordinary link, failed search, invalid URL, or unreviewed metadata cannot establish a hosted search', () => {
  function calls(extra: Record<string, unknown>, conventions: OpenAiChatHostConventions): readonly OutputItem[] {
    const message = { role: 'assistant', content, ...extra };
    return decodeOpenAiChatResponse({ ...completion, choices: [{ message, finish_reason: 'stop' }] }, ingress, conventions).responses[0]!.output.filter((item) => item.type === 'web_search_call');
  }
  assert.deepEqual(calls(deepSeek, {}), []);
  assert.deepEqual(calls(mimo, {}), []);
  assert.deepEqual(calls({}, { webSearchTool: 'web_search' }), []);
  assert.deepEqual(calls({ annotations: [{ type: 'url_citation', title, url: 'javascript:alert(1)' }] }, { webSearchTool: 'web_search' }), []);
  assert.deepEqual(calls({ server_tool_calls: [{ calls: [{ ...deepSeekCall, status: 'failed' }] }] }, { webSearchTool: 'deepseek_web_search' }), []);
});

const orchestrated = { webSearchTool: 'orchestrated' } as const;
const searchCall = { index: 0, id: 'hosted', type: 'function', function: { name: 'web_search', arguments: '{"query":"doc' } };
const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
  ...completion, choices: [{ index: 0, delta, finish_reason: finish }],
});
const usage = (prompt: number, tokens: number) => ({
  ...completion, choices: [], usage: { prompt_tokens: prompt, completion_tokens: tokens, total_tokens: prompt + tokens },
});
const firstRound = [
  chunk({ role: 'assistant' }), chunk({ tool_calls: [searchCall] }),
  chunk({ tool_calls: [{ index: 0, function: { arguments: 'ument"}' } }] }),
  chunk({}, 'tool_calls'), usage(10, 11),
];

test('MiMo reports search calls independently of pages and citations, without changing public responses', () => {
  const conventions = { webSearchTool: 'web_search' } as const;
  const message = { role: 'assistant', content, ...mimo };
  const report = { ...usage(10, 11).usage, web_search_usage: { tool_usage: 3, page_usage: 7 } };
  const raw = { ...completion, choices: [{ message, finish_reason: 'stop' }], usage: report };
  const buffered = decodeOpenAiChatResponse(raw, ingress, conventions);
  const withExtras = decodeOpenAiChatResponse({ ...raw, provider: 'fixture' }, ingress, conventions);
  assert.deepEqual(withExtras.responses[0]!.extensions, {
    'openai.chat': { provider_extras: { provider: 'fixture' } }, 'tokedex.usage': { web_search: 3 },
  });
  const decoder = createOpenAiChatStreamDecoder(ingress, conventions);
  const usageFrame = { ...completion, choices: [], usage: report };
  const stream = [chunk(message, 'stop'), usageFrame, usageFrame].flatMap((frame) => decoder.decode(frame)).concat(decoder.finish());
  const terminal = stream.at(-1)!.event;
  assert.equal(terminal.type, 'response.completed');
  for (const response of [buffered.responses[0]!, terminal.response]) {
    assert.deepEqual(response.extensions?.['tokedex.usage'], { web_search: 3 });
    assert.equal(response.output.filter((item) => item.type === 'web_search_call').length, 1);
    assert.equal(response.usage?.totalTokens, 21);
  }
  const events = stream.flatMap((event) => encodeCanonicalResponsesEvent(event, {
    dialect: 'openai.responses', clientProfile: 'openai-sdk', endpoint: '/v1/responses', transport: 'sse', fidelityPolicy: 'best_effort',
  }));
  assert.doesNotMatch(JSON.stringify([events, encodeOpenAiChatPublicResponse(buffered, completion)]), /tokedex\.usage|web_search_usage/);
  assert.equal(publicChatAnnotations(stream).length, 1);
  // Without the convention nothing is counted, and the report names the citations as lost.
  const unread = decodeOpenAiChatResponse(raw, ingress);
  assert.equal(unread.responses[0]!.extensions?.['tokedex.usage'], undefined);
  const { losses, notes } = answerReport({ clientDialectId: 'openai.chat-completions', providerDialectId: 'openai.chat-completions', responses: unread.responses, usageReported: true });
  assert.deepEqual([losses.map(({ code, relatedPaths }) => [code, relatedPaths]), notes], [[['provider.degradation.answer.content_omitted', ['$.choices[*].message.annotations']]], []]);
  assert.doesNotMatch(JSON.stringify(encodeOpenAiChatPublicResponse(unread, completion)), /tokedex|undelivered|annotations/);
});

test('MiMo preserves zero and ignores absent or malformed search counts', () => {
  const read = (count: unknown) => decodeOpenAiChatResponse({
    ...completion, choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { web_search_usage: { tool_usage: count, page_usage: 5 } },
  }, ingress, { webSearchTool: 'web_search' }).responses[0]!.extensions?.['tokedex.usage'];
  assert.deepEqual(read(0), { web_search: 0 });
  for (const invalid of [undefined, null, '2', -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) assert.equal(read(invalid), undefined);
});

test('a resumed assistant alone never confirms an orchestrated search', () => {
  for (const text of [content, 'Search failed.']) {
    const decoder = createOpenAiChatStreamDecoder(ingress, orchestrated);
    const initial = [...firstRound, chunk({ role: 'assistant', content: text })].flatMap((raw) => decoder.decode(raw));
    assert.ok(!initial.some(({ event }) => event.type === 'response.output_item.done' && event.item.type === 'web_search_call'));
    const stream = [...initial, ...decoder.decode(chunk({}, 'stop')), ...decoder.finish()];
    const final = stream.flatMap(({ event }) => event.type === 'response.completed' ? [event.response] : [])[0]!;
    const call = final.output[0];
    assert.ok(call?.type === 'web_search_call');
    assert.equal(call.status, 'failed');
    assert.deepEqual(call.action, { type: 'search', query: 'document' });
    assert.deepEqual(stream.flatMap(({ event }) => event.type === 'response.output_item.done' && event.item.type === 'web_search_call' ? [event.item] : []), [call]);
    assert.deepEqual(publicChatAnnotations(stream), []);
    const publicEvents = stream.flatMap((event) => encodeCanonicalResponsesEvent(event, {
      dialect: 'openai.responses', clientProfile: 'openai-sdk', endpoint: '/v1/responses', transport: 'sse', fidelityPolicy: 'best_effort',
    }));
    const response = publicEvents.at(-1)?.['response'] as { output: { status: string }[] };
    assert.deepEqual(response.output.map((item) => item.status), ['failed', 'completed']);
    const projector = createAnthropicPublicEventProjector();
    // As on a cross-dialect route, the Chat stop token isn't a Messages stop reason.
    const messages = stream.flatMap((entry) => {
      if (entry.event.type !== 'response.completed') return projector.project(entry);
      const { nativeReason: _nativeReason, ...termination } = entry.event.response.termination!;
      return projector.project({ responseIndex: 0, candidateIndex: 0, inputIndex: 0,
        event: { ...entry.event, response: { ...entry.event.response, termination } } });
    });
    assert.match(JSON.stringify(messages), /web_search_tool_result_error/);
    assert.doesNotMatch(JSON.stringify(messages), /"type":"web_search_result"/);
  }
});

test('orchestrated searches require matching completion evidence on their own round', () => {
  const tool = { name: 'web_search', arguments: '{"query":"document"}', call_id: 'hosted', status: 'completed' };
  const result = (annotations: unknown[]) => {
    const decoder = createOpenAiChatStreamDecoder(ingress, orchestrated);
    const stream = [...firstRound, chunk({ role: 'assistant', content }), chunk({ annotations }, 'stop')]
      .flatMap((raw) => decoder.decode(raw)).concat(decoder.finish());
    const response = stream.flatMap(({ event }) => event.type === 'response.completed' ? [event.response] : [])[0]!;
    return response.output.flatMap((item) => item.type === 'web_search_call' ? [item.status] : []);
  };
  assert.deepEqual(result([{ type: 'tool_use', tool_use: tool }]), ['completed']);
  assert.deepEqual(result([{ type: 'tool_use', tool_use: { ...tool, arguments: '{"query":"other"}' } }]), ['failed']);
  assert.deepEqual(result([{ type: 'tool_use', tool_use: { ...tool, status: 'failed' } }, ...deepSeek.annotations]), ['failed']);
  assert.deepEqual(result([{ type: 'url_citation', url_citation: { url, title, start_index: 0, end_index: 500 } }]), ['failed']);
  assert.deepEqual(result(deepSeek.annotations), ['completed']);
});

test('one unlabelled citation cannot confirm two concurrent server calls', () => {
  const decoder = createOpenAiChatStreamDecoder(ingress, orchestrated);
  const calls = ['first', 'second'].map((id, index) => ({
    id, index, type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ query: id }) },
  }));
  const stream = [
    chunk({ role: 'assistant', tool_calls: calls }, 'tool_calls'),
    chunk({ role: 'assistant', content, annotations: deepSeek.annotations }, 'stop'),
  ].flatMap((raw) => decoder.decode(raw)).concat(decoder.finish());
  const final = stream.flatMap(({ event }) => event.type === 'response.completed' ? [event.response] : [])[0]!;
  assert.deepEqual(final.output.flatMap((item) => item.type === 'web_search_call' ? [item.status] : []), ['failed', 'failed']);
  assert.deepEqual(publicChatAnnotations(stream), []);
});

test('terminal search citations attach to text even after a client function starts', () => {
  const conventions = { webSearchTool: 'deepseek_web_search' } as const;
  const call = { id: 'client-call', type: 'function', function: { name: 'shell', arguments: '{}' } };
  const message = { role: 'assistant', content, tool_calls: [call], ...deepSeek };
  const buffered = decodeOpenAiChatResponse({ ...completion, choices: [{ message, finish_reason: 'tool_calls' }] }, ingress, conventions);
  const decoder = createOpenAiChatStreamDecoder(ingress, conventions);
  const stream = [
    chunk({ role: 'assistant', content }), chunk({ tool_calls: [{ ...call, index: 0 }] }),
    chunk(deepSeek), chunk(deepSeek, 'tool_calls'),
  ].flatMap((raw) => decoder.decode(raw)).concat(decoder.finish());
  const events = stream.map(({ event }) => event);
  const final = events.flatMap((event) => event.type === 'response.completed' ? [event.response] : [])[0]!;
  const parts = (output: readonly OutputItem[]) => output.flatMap((item) => item.type === 'message' && typeof item.content !== 'string' ? item.content : []);
  assert.deepEqual(parts(final.output), parts(buffered.responses[0]!.output));
  assert.deepEqual(events.flatMap((event) => event.type === 'response.output_text.annotation.added' ? [event.annotation] : []),
    [{ type: 'url_citation', title, url, startIndex: 0, endIndex: title.length }]);
  assert.deepEqual(events.filter((event) => event.type.startsWith('response.output_text.')).map((event) => event.type),
    ['response.output_text.delta', 'response.output_text.annotation.added', 'response.output_text.done']);
  assert.equal(final.termination?.reason, 'tool_calls');
  assert.deepEqual(publicChatAnnotations(stream, true), deepSeek.annotations);
});

test('orchestrated search starts a new answer with turn-relative citations', () => {
  const decoder = createOpenAiChatStreamDecoder(ingress, orchestrated);
  const prefix = 'Looking up.\n';
  const stream = [
    chunk({ role: 'assistant', content: prefix }), ...firstRound.slice(1),
    chunk({ role: 'assistant', content }), chunk({ annotations: deepSeek.annotations }, 'stop'),
  ].flatMap((raw) => decoder.decode(raw)).concat(decoder.finish());
  const final = stream.flatMap(({ event }) => event.type === 'response.completed' ? [event.response] : [])[0]!;
  assert.deepEqual(final.output.map((item) => item.type), ['message', 'web_search_call', 'message']);
  assert.deepEqual(final.output.flatMap((item) => item.type === 'message' && typeof item.content !== 'string' ? item.content : []), [
    { type: 'output_text', text: prefix, annotations: [] },
    { type: 'output_text', text: content, annotations: [{ type: 'url_citation', title, url, startIndex: 0, endIndex: title.length }] },
  ]);
  assert.deepEqual(publicChatAnnotations(stream), [
    { type: 'url_citation', url_citation: { title, url, start_index: prefix.length, end_index: prefix.length + title.length } },
  ]);
  const wire = stream.flatMap((event) => encodeCanonicalResponsesEvent(event, {
    dialect: 'openai.responses', clientProfile: 'openai-sdk', endpoint: '/v1/responses', transport: 'sse', fidelityPolicy: 'best_effort',
  }));
  const response = wire.at(-1)?.['response'] as { output: { type: string; status: string }[] };
  assert.deepEqual(response.output.map((item) => [item.type, item.status]), [
    ['message', 'completed'], ['web_search_call', 'completed'], ['message', 'completed'],
  ]);
});

test('a later server round cannot borrow an earlier answer’s citation', () => {
  const decoder = createOpenAiChatStreamDecoder(ingress, orchestrated);
  const events = [
    ...firstRound, chunk({ role: 'assistant', content, annotations: deepSeek.annotations }),
    chunk({ tool_calls: [{ ...searchCall, id: 'second' }] }), ...firstRound.slice(2),
    chunk({ role: 'assistant', content: 'No source here.' }, 'stop'),
  ].flatMap((raw) => decoder.decode(raw)).concat(decoder.finish());
  const final = events.flatMap(({ event }) => event.type === 'response.completed' ? [event.response] : [])[0]!;
  assert.deepEqual(final.output.map((item) => item.type), ['web_search_call', 'message', 'web_search_call', 'message']);
  assert.deepEqual(final.output.flatMap((item) => item.type === 'web_search_call' ? [item.status] : []), ['completed', 'failed']);
  const answer = final.output.at(-1);
  assert.ok(answer?.type === 'message' && typeof answer.content !== 'string' && answer.content[0]?.type === 'output_text');
  assert.deepEqual(answer.content[0].annotations, []);
});

test('a completed provider search reported before the answer keeps its place once', () => {
  const decoder = createOpenAiChatStreamDecoder(ingress, { webSearchTool: 'deepseek_web_search' });
  const events = [
    chunk({ role: 'assistant', server_tool_calls: deepSeek.server_tool_calls }),
    chunk({ content }), chunk(deepSeek, 'stop'),
  ].flatMap((raw) => decoder.decode(raw)).concat(decoder.finish());
  const final = events.flatMap(({ event }) => event.type === 'response.completed' ? [event.response] : [])[0]!;
  assert.deepEqual(final.output.map((item) => item.type), ['web_search_call', 'message']);
});

test('orchestrated search keeps the server rounds off the client tool list and adds their separate usage', () => {
  const decoder = createOpenAiChatStreamDecoder(ingress, orchestrated);
  const events = [
    ...firstRound, chunk({ role: 'assistant' }), chunk({ content }),
    chunk({ tool_calls: [{ index: 0, id: 'client-call', type: 'function', function: { name: 'shell', arguments: '{}' } }] }),
    chunk({}, 'tool_calls'), usage(100, 12),
  ].flatMap((raw) => decoder.decode(raw)).concat(decoder.finish()).map(({ event }) => event);
  assert.deepEqual(events.flatMap((event) => event.type === 'response.output_item.added' && event.item.type === 'function_call' ? [event.item.name] : []), ['shell']);
  const final = events.flatMap((event) => event.type === 'response.completed' ? [event.response] : [])[0]!;
  assert.deepEqual(final.output.flatMap((item) => item.type === 'web_search_call' ? [item.action] : []), [{ type: 'search', query: 'document' }]);
  assert.deepEqual(final.output.flatMap((item) => item.type === 'web_search_call' ? [item.status] : []), ['failed']);
  assert.equal(final.termination?.reason, 'tool_calls');
  assert.deepEqual(final.usage, { inputTokens: 110, outputTokens: 23, totalTokens: 133 });
});

test('orchestrated search requires a continuation and never claims a server tool name also held by the client', () => {
  const decoder = createOpenAiChatStreamDecoder(ingress, orchestrated);
  firstRound.forEach((frame) => decoder.decode(frame));
  assert.throws(() => decoder.finish(), /finish reason/);
  assert.deepEqual(encodeOpenAiChatRequest(request, egress, orchestrated)['tools'], [
    { type: 'function', function: { name: 'shell', parameters: { type: 'object' } } }, { type: 'web_search' },
  ]);
  for (const name of ['web_search', 'web_fetch']) {
    assert.throws(() => encodeOpenAiChatRequest({
      ...request, tools: [{ type: 'function', name, parameters: { type: 'object' } }, { type: 'web_search' }],
    }, egress, orchestrated));
  }
});

test('buffered orchestrated search accepts only the completed provider annotations and preserves citations', () => {
  const tool = { name: 'web_search', arguments: '{"query":"example"}' };
  const annotations = [
    { type: 'tool_use', tool_use: { ...tool, call_id: 'a', status: 'completed' } },
    { type: 'tool_use', tool_use: { ...tool, call_id: 'b', status: 'failed' } },
    ...deepSeek.annotations,
  ];
  const message = { role: 'assistant', content, annotations };
  const response = decodeOpenAiChatResponse({ ...completion, choices: [{ message, finish_reason: 'stop' }] }, ingress, orchestrated).responses[0]!;
  assert.deepEqual(response.output.flatMap((item) => item.type === 'web_search_call' ? [item.action] : []), [{ type: 'search', query: 'example' }]);
  const item = response.output[1];
  assert.ok(item?.type === 'message' && typeof item.content !== 'string' && item.content[0]?.type === 'output_text');
  assert.deepEqual(item.content[0].annotations, [{ type: 'url_citation', title, url, startIndex: 0, endIndex: title.length }]);
});
