import { existsSync, readFileSync } from 'node:fs';
import { deploymentOperation } from '@tokedex/provider-configuration/group-operations';
import {
  synthesizeStream,
  reassembleStream,
  serveFixture,
} from '../../../typescript/packages/llm-replay/src/index.ts';
import {
  AWS_EVENT_STREAM_CONTENT_TYPE,
  sseToAwsEventStream,
  awsEventStreamToSse,
  converseToAwsEventStream,
  awsEventStreamToConverse,
} from '../../../typescript/packages/llm-replay/src/aws-event-stream.ts';

export function requireProof(condition, reason, status = 'fail') {
  if (!condition) throw Object.assign(Error(reason), { status });
}

// The parity corpus constructs a controlled reply to test translation. It is not a provider capture.
export const search = Object.fromEntries(
  Object.entries({
    chat: 'openai-chat-completions',
    messages: 'anthropic-messages',
    responses: 'openai-responses',
  }).map(([api, suffix]) => {
    const file = new URL('../cases/hosted-search/automatic-live-search-from-' + suffix + '.json', import.meta.url);
    const { steps, upstream } = JSON.parse(readFileSync(file));
    return [api, { body: steps[0].body, provider: steps[0].providers[0], raw: upstream[0].json }];
  }),
);

const files = new Map();
function capture(d, wire, name) {
  const path = new URL(
    '../../../typescript/integration/endpoint/mock/fixtures/' + d.providerId + '/' + wire + '/' + name + '.json',
    import.meta.url,
  );
  if (!files.has(path.href)) files.set(path.href, existsSync(path) ? JSON.parse(readFileSync(path)).responses : {});
  const responses = files.get(path.href);
  const answer = responses[d.upstreamModelId] ?? responses[d.upstreamModelId + '+thinking'];
  return answer?.status === 200 ? answer.body : undefined;
}

// Use only a provider reply from the same deployment and upstream model.
// A handoff may cross hosts. Its top-level deployment identifies the first
// request only, so it cannot supply the entire exchange.
const parity = new URL('../../../typescript/packages/gateway/src/compiled/parity/', import.meta.url);
const archived = JSON.parse(readFileSync(new URL('compatibility.recordings.v1.json', parity)));
const conversations = JSON.parse(readFileSync(new URL('agentic.recordings.v1.json', parity))).recordings;

const fixtures = { text: 'one-shot', tool: 'agent-tool', summary: 'agent-summarize' };

export function lookupRecording(deployments, d, wire, kind) {
  const original = capture(d, wire, fixtures[kind]);
  if (original) return original;
  const entry = archived[d.deploymentId]?.[kind];
  if (
    entry &&
    entry.provider === d.providerId &&
    entry.wire === wire &&
    (entry.source === 'provider-capture'
      ? entry.providerApi === d.providerApiId && entry.recordedModel === d.upstreamModelId
      : [d.upstreamModelId, d.upstreamModelId + '+thinking'].includes(entry.recordedModel))
  )
    return entry.body;
  if (kind === 'summary') return;
  if (kind === 'text' && wire === 'chat-completions') {
    const transcript = capture(d, wire, 'transcript-replay-turn1');
    const message = transcript?.choices?.[0]?.message;
    if (message?.content && !message.tool_calls?.length) return transcript;
  }
  if (
    wire !== 'messages' ||
    !deployments.some((x) => x.deploymentId === d.deploymentId && x.upstreamModelId === d.upstreamModelId)
  )
    return;
  for (const row of conversations) {
    const body = conversationReply(row, d, kind);
    if (body) return body;
  }
}

export function conversationReply(row, d, kind) {
  if (
    row.providerId !== d.providerId ||
    row.deploymentId !== d.deploymentId ||
    row.dialect !== deploymentOperation(d).providerDialectId
  )
    return;
  // The deployment on a handoff identifies the first hop alone. Never
  // take its final text from a different host.
  const firstHop = kind === 'tool' && row.scenario === 'handoff' && row.hops?.[0] === d.providerId;
  if (row.scenario !== 'loop' && !firstHop) return;
  const answer = row.answers.at(kind === 'tool' ? 0 : -1)?.buffered;
  const content = answer?.json?.content;
  if (answer?.status === 200 && content?.some((x) => x.type === (kind === 'tool' ? 'tool_use' : 'text')))
    return answer.json;
}

export function observed(t, url, init) {
  const u = new URL(url);
  const body = JSON.parse(init.body);
  const options = t.d ? [t.d] : [...new Set(t.pool.flatMap((p) => p.members))].filter((d) => t.ids.includes(d.id));
  const matches = options.filter(
    (d) =>
      !d.origin.includes('{') &&
      u.origin === new URL(d.origin).origin &&
      u.pathname.startsWith(new URL(d.origin).pathname.replace(/\/$/, '') + '/') &&
      (body.model === d.model ||
        decodeURIComponent(u.pathname).includes('/' + d.model + ':') ||
        (body.model === undefined && decodeURIComponent(u.pathname).includes('/model/' + d.model + '/'))),
  );
  requireProof(
    matches.length === 1 && u.protocol === 'https:' && init.method === 'POST',
    'Unexpected provider or model',
  );
  const d = matches[0];
  const suffix = {
    'chat-completions': '/chat/completions',
    responses: '/responses',
    messages: '/messages',
    chat: '/chat',
    'generate-content': body.stream ? ':streamGenerateContent' : ':generateContent',
  };
  const modelPath = decodeURIComponent(u.pathname).split('/model/' + d.model + '/')[1];
  const apiMatches =
    modelPath !== undefined
      ? (d.wire === 'messages' && /^(invoke|invoke-with-response-stream)$/.test(modelPath)) ||
        (d.wire === 'converse' && /^(converse|converse-stream)$/.test(modelPath))
      : d.wire === 'generate-content'
        ? /:(streamGenerateContent|generateContent)$/.test(u.pathname)
        : !!suffix[d.wire] && u.pathname.endsWith(suffix[d.wire]);
  requireProof(apiMatches, 'Unexpected provider API');
  return {
    d,
    body,
    invokeStream: modelPath === 'invoke-with-response-stream',
    stream: !!body.stream || u.pathname.endsWith(':streamGenerateContent') || !!modelPath?.endsWith('stream'),
  };
}

// The compiled gateway indexes continuation state by tool call ID. Different clients
// can replay the same fixture at the same turn while earlier calls are outstanding.
// Each worker owns its gateway, so a worker-local sequence isolates those calls.
let callSequence = 0;
function replayId(original, chat = false) {
  requireProof(typeof original === 'string' && original.length > 0, 'Missing recorded call ID', 'untested');
  // Replayed usage counts request characters, including a returned tool ID.
  // Keep its width independent of the worker count and case order.
  const serial = (++callSequence).toString(36).padStart(8, '0');
  // Normalisation replaces the original ID. Some Chat clients strip punctuation
  // and truncate to nine characters. Keep both calls distinct in that grammar.
  return chat ? 't' + serial : original + '_' + serial;
}

export const replayWires = new Set([
  'messages',
  'responses',
  'chat-completions',
  'generate-content',
  'chat',
  'converse',
]);

export async function upstreamReply({ d, stream, invokeStream }, response) {
  if (!stream) return response.json();
  const events =
    invokeStream || d.wire === 'converse'
      ? (invokeStream ? awsEventStreamToSse : awsEventStreamToConverse)(new Uint8Array(await response.arrayBuffer()))
      : await response.text();
  return reassembleStream(d.wire, events);
}

// A GenerateContent reasoning turn can spend its output budget before
// finishing. The MAX_TOKENS shape comes from codecs/src/google/canonical.test.ts.
// Use a synthetic token and retain the scenario text as a visible prefix.
const continuation = 'b3BhcXVl';
export function outputLimited(task, wire) {
  return task === 'reasoning' && wire === 'generate-content';
}

export function limitedReply(api, raw) {
  requireProof(!raw.includes(continuation) && !raw.includes('continuationToken'), 'Provider continuation token leaked');
  let reply;
  if (raw.trimStart().startsWith('{')) reply = JSON.parse(raw);
  else if (api === 'responses') {
    // The recorder only reassembles successful response.completed streams.
    const terminal = raw.split(/\r?\n/).filter((line) => line.startsWith('data: {'))
      .map((line) => JSON.parse(line.slice(6)))
      .filter((event) => ['response.completed', 'response.incomplete', 'response.failed', 'error'].includes(event.type));
    requireProof(terminal.length === 1 && terminal[0].type === 'response.incomplete', 'Lost incomplete terminal event');
    reply = terminal[0].response;
  } else reply = reassembleStream(api === 'chat' ? 'chat-completions' : api, raw);
  const limited = api === 'chat' ? reply.choices[0].finish_reason === 'length'
    : api === 'messages' ? reply.stop_reason === 'max_tokens'
    : reply.status === 'incomplete' && reply.incomplete_details?.reason === 'max_output_tokens';
  requireProof(limited, 'Lost output limit');
  return reply;
}

export function replay({ d, stream, invokeStream, body: requestBody, interruptAfter, task }, text, call, turn = 0, onBody) {
  const body = structuredClone(call ? d.tool : d.text);
  requireProof(body, 'Missing ' + (call ? 'tool' : 'text') + ' recording', 'untested');
  const { name, args } = call ?? {};
  if (body.id) body.id += turn;
  if (d.wire === 'chat-completions') {
    const msg = body.choices[0].message;
    if (call) {
      const item = msg.tool_calls?.[0];
      requireProof(item?.function, 'Missing recorded function call', 'untested');
      item.id = replayId(item.id, true);
      item.function = { name, arguments: JSON.stringify(args) };
      msg.tool_calls = [item];
    } else msg.content = text;
  } else if (d.wire === 'responses') {
    const item = body.output.find((i) => i.type === (call ? 'function_call' : 'message'));
    requireProof(item, 'Missing recorded Responses item', 'untested');
    if (call) {
      item.call_id = replayId(item.call_id);
      item.id = replayId(item.id);
      item.name = name;
      if (call.namespace || call.input !== undefined) {
        item.type = 'custom_tool_call';
        if (call.namespace) item.namespace = call.namespace;
        item.input = call.input;
        delete item.arguments;
      } else item.arguments = JSON.stringify(args);
    } else item.content[0].text = text;
  } else if (d.wire === 'messages') {
    const item = body.content.find((i) => i.type === (call ? 'tool_use' : 'text'));
    requireProof(item, 'Missing recorded Messages block', 'untested');
    if (call) {
      item.name = name;
      // The recorded parallel loop may contain several actions. Keep its
      // state blocks alongside the single action requested by this scenario.
      body.content = body.content.filter((block) => block.type !== 'tool_use' || block === item);
      item.input = args;
      item.id = replayId(item.id);
    } else item.text = text;
  } else if (d.wire === 'generate-content') {
    const candidate = body.candidates[0];
    if (outputLimited(task, d.wire)) {
      candidate.finishReason = 'MAX_TOKENS';
      candidate.continuationToken = continuation;
    }
    const parts = candidate.content.parts;
    if (call) {
      const item = parts.find((p) => p.functionCall)?.functionCall;
      requireProof(item, 'Missing recorded function call', 'untested');
      item.name = name;
      item.args = args;
      item.id = replayId(item.id);
    } else parts.find((p) => p.text && !p.thought).text = text;
  } else if (d.wire === 'chat') {
    const msg = body.message;
    if (call) {
      const item = msg.tool_calls?.[0];
      requireProof(item?.function, 'Missing recorded Cohere call', 'untested');
      item.id = replayId(item.id);
      item.function = { name, arguments: JSON.stringify(args) };
      msg.tool_calls = [item];
    } else {
      const item = msg.content?.find((part) => part.type === 'text');
      requireProof(item, 'Missing recorded Cohere text', 'untested');
      item.text = text;
    }
  } else if (d.wire === 'converse') {
    const msg = body.output.message;
    const item = msg.content.find((part) => (call ? part.toolUse : part.text != null));
    requireProof(item, 'Missing recorded Converse block', 'untested');
    if (call) {
      item.toolUse = { ...item.toolUse, toolUseId: replayId(item.toolUse.toolUseId), name, input: args };
      msg.content = msg.content.filter((block) => !block.toolUse || block === item);
    } else item.text = text;
  } else requireProof(false, 'No stream codec for provider', 'untested');
  // The stored counters are sanitised. Restore internally consistent usage
  // through the shared replay template, with only this exact model available.
  const served = serveFixture({
    fixture: {
      wire: d.wire,
      provider: d.provider,
      key: call ? 'agent-tool' : 'one-shot',
      responses: { [d.model]: { body, status: 200 } },
    },
    requestedModel: d.model,
    requestBody,
    requestChars: JSON.stringify(requestBody ?? {}).length,
  });
  requireProof(served && !served.fallbackFrom, 'Missing exact model recording', 'untested');
  onBody?.(served.body);
  if (!stream) return Response.json(served.body);
  const events = synthesizeStream(d.wire, served.body);
  const frame = d.wire === 'converse' ? converseToAwsEventStream : invokeStream ? sseToAwsEventStream : undefined;
  const headers = { 'content-type': frame ? AWS_EVENT_STREAM_CONTENT_TYPE : 'text/event-stream' };
  const bytes = frame ?? ((events) => new TextEncoder().encode(events));
  if (!interruptAfter) return new Response(bytes(events), { headers });
  // Cut the recorded events before framing. Bedrock Invoke streams are binary
  // and the selected event must arrive with its complete header and checksum.
  const chunks = events.split('\n\n');
  const index = chunks.findIndex((chunk) => chunk.includes(interruptAfter));
  requireProof(index >= 0 && index < chunks.length - 1, 'No replayable stream prefix', 'untested');
  const prefix = bytes(chunks.slice(0, index + 1).join('\n\n') + '\n\n');
  let sent = false;
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (sent) controller.error(Error('secret-upstream-detail'));
        else {
          sent = true;
          controller.enqueue(prefix);
        }
      },
    }),
    { headers },
  );
}

export function checkLosses(losses, t, group, applied, body, { fidelityAdmission: admission, providerDialectId }) {
  for (const loss of losses) {
    // An unsigned Chat reasoning echo is a documented input omission under either policy.
    if (loss.code === 'provider.degradation.chat.reasoning_echo_omitted') {
      requireProof(
        t.api === 'chat' &&
          loss.path === '$.messages' &&
          loss.action === 'omit' &&
          loss.source === 'chat.unsigned-reasoning-echo' &&
          group.projectionContract.requestInputOmissions?.includes(loss.source) &&
          body?.messages?.some((m) => m.role === 'assistant' && m.reasoning_content),
        'Unexpected reasoning echo omission',
      );
      continue;
    }
    // These are sealed output carrier omissions. Approving an input degradation
    // with a similar name is insufficient to authorize an output omission.
    const omissions = {
      'provider.degradation.response.encrypted_reasoning_omitted': [
        'encrypted-reasoning',
        '$.output[*].encryptedContent',
        'reasoning.encryptedContent',
      ],
      'provider.degradation.anthropic.thinking_signature_omitted': [
        'anthropic-thinking-signature',
        '$.reasoning',
        ['anthropic.thinking', 'minimax.thinking'],
      ],
      'provider.degradation.anthropic.redacted_thinking_omitted': [
        'anthropic-redacted-thinking',
        '$.reasoning',
        'anthropic.redacted_thinking',
      ],
      'provider.degradation.chat.block_order_changed': [
        'chat-block-order',
        '$.output',
        'interleaved_output',
      ],
    };
    if (Object.hasOwn(omissions, loss.code)) {
      const [kind, path, source] = omissions[loss.code];
      requireProof(
        loss.action === (kind === 'chat-block-order' ? 'approximate' : 'omit') &&
          loss.path === path &&
          [source].flat().includes(loss.source) &&
          (!['anthropic-redacted-thinking', 'chat-block-order'].includes(kind) || applied === 'best_effort') &&
          group.projectionContract.responseOutputOmissions?.some(
            (rule) => rule.kind === kind && rule.providerDialectId === providerDialectId,
          ),
        'Unreviewed output omission',
      );
      continue;
    }
    requireProof(applied !== 'strict', 'Strict request lost fidelity');
    requireProof(
      admission.degradationDecisions.some((d) => d.resultContract.reportCode === loss.code),
      'Unreviewed approximation',
    );
  }
}
