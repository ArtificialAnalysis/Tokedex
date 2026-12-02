import assert from 'node:assert/strict';
import { describe, test } from 'vitest';
import { inspect } from 'node:util';

import { NetworkError, ProviderError } from '@tokedex/core';
import type { CanonicalResponse, CanonicalResponseRequest, InputItem, ModelStreamEvent } from '@tokedex/core/ir';
import { staticRequestAuthorizer } from '@tokedex/core/provider-utils';
import type { AnthropicMessagesWire } from '@tokedex/codecs/anthropic';
import { createCompiledAnthropicClient } from './client.js';
import {
  AWS_STATUS_ERRORS,
  BEDROCK_FIXTURE_KEY as KEY,
  BEDROCK_FIXTURE_MODEL as MODEL,
  BEDROCK_FIXTURE_NEIGHBOR_KEY as NEIGHBOR_KEY,
  BEDROCK_FIXTURE_NEIGHBOR_ORIGIN as NEIGHBOR_ORIGIN,
  BEDROCK_FIXTURE_ORIGIN as ORIGIN,
  BEDROCK_FIXTURE_SIGNATURE as SIGNATURE,
  BEDROCK_FIXTURE_TOOL_CALL_ID as CALL_ID,
  BEDROCK_FIXTURE_USAGE as USAGE,
  awsErrorEnvelope,
  bedrockMessage,
  bedrockStreamEvents,
  sseText,
} from './client.bedrock-wire.fixtures.js';

// The compiled Anthropic Messages client pointed at Bedrock's native
// Anthropic route with a static API key, as a reviewed host row would bind
// it. Every value is invented and every response is synthetic.

const PROVIDER = 'fixture-bedrock';
const WIRE: AnthropicMessagesWire = {
  midConversationSystem: 'accepted',
  thinkingBlock: 'absent',
  adaptiveThinking: 'accepted',
  outputEffort: 'accepted',
  disabledThinking: 'refused',
};
const TOOLS = [{
  type: 'function',
  name: 'lookup_weather',
  parameters: { type: 'object', properties: { city: { type: 'string' }, days: { type: 'integer' } }, required: ['city'] },
}] as const;

interface Sent {
  readonly url: string;
  readonly method: string | undefined;
  readonly headerNames: readonly string[];
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Record<string, unknown>;
  readonly signal: AbortSignal | undefined;
}

function recorder(reply: (sent: Sent) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const raw = init?.headers;
    const headerNames = (raw instanceof Headers ? [...raw.keys()] : Object.keys(raw as Record<string, string>)).map((name) => name.toLowerCase()).sort();
    const text = String(init?.body);
    const record: Sent = {
      url: String(input), method: init?.method, headerNames, headers: Object.fromEntries(new Headers(raw)),
      body: JSON.parse(text) as Record<string, unknown>, signal: init?.signal ?? undefined,
    };
    sent.push(record);
    return reply(record);
  };
  return { fetch, sent };
}

const sse = (text: string | ReadableStream<Uint8Array>) => new Response(text, { headers: { 'content-type': 'text/event-stream' } });
const replyFor = (signature = SIGNATURE) => (sent: Sent) => sent.body['stream'] === true ? sse(sseText(bedrockStreamEvents(signature))) : Response.json(bedrockMessage(signature));

function bedrockClient(fetch: typeof globalThis.fetch, origin = ORIGIN, key = KEY) {
  return createCompiledAnthropicClient({
    baseUrl: origin,
    providerId: PROVIDER,
    messagesWire: WIRE,
    fetch,
    authorize: staticRequestAuthorizer({ type: 'api-key', header: 'x-api-key' }, () => key),
  }, () => {});
}

function context(signal: AbortSignal = new AbortController().signal, promptCachePlacement?: 'caller') {
  return {
    signal,
    fidelity: { policy: 'strict' as const, providerProfileId: 'anthropic:messages', fidelity: 'native' as const, degradations: [] },
    ...(promptCachePlacement === undefined ? {} : { promptCachePlacement }),
  };
}

async function collect(stream: AsyncIterable<ModelStreamEvent>, onEvent?: (event: ModelStreamEvent) => void) {
  const events: ModelStreamEvent[] = [];
  let error: unknown;
  try {
    for await (const event of stream) { events.push(event); onEvent?.(event); }
  } catch (caught) {
    error = caught;
  }
  const completed = events.flatMap((entry) => entry.event.type === 'response.completed' ? [entry.event.response] : []);
  const text = events.map((entry) => entry.event.type === 'response.output_text.delta' ? entry.event.delta : '').join('');
  return { error, completed, text };
}

async function run(client: ReturnType<typeof bedrockClient>, request: CanonicalResponseRequest, streamed: boolean, ctx = context()): Promise<CanonicalResponse> {
  if (!streamed) {
    const result = await client.invoke!(request, ctx);
    assert.equal(result.responses.length, 1);
    return result.responses[0]!;
  }
  const { error, completed } = await collect(client.streamEvents!({ ...request, stream: true }, ctx));
  assert.equal(error, undefined);
  assert.equal(completed.length, 1);
  return completed[0]!;
}

// What the synthetic turn means once decoded, independent of ids the router mints.
function turnSummary(response: CanonicalResponse) {
  return {
    provider: response.provider,
    model: response.model,
    status: response.status,
    output: response.output.map((item) => {
      if (item.type === 'reasoning') return { type: item.type, text: item.content.map((part) => part.text).join(''), state: item.providerState };
      if (item.type === 'message') return { type: item.type, text: typeof item.content === 'string' ? item.content : item.content.map((part) => part.type === 'output_text' ? part.text : '').join('') };
      if (item.type === 'function_call') return { type: item.type, callId: item.callId, name: item.name, arguments: JSON.parse(item.arguments) as unknown };
      return { type: item.type };
    }),
    termination: response.termination,
    usage: response.usage,
  };
}

const expectedTurn = (signature: string) => ({
  provider: PROVIDER,
  model: MODEL,
  status: 'completed',
  output: [
    { type: 'reasoning', text: '', state: [{ type: 'anthropic.thinking', signature }] },
    { type: 'message', text: 'Checking the forecast.' },
    { type: 'function_call', callId: CALL_ID, name: 'lookup_weather', arguments: { city: 'Tromsø', days: 2 } },
  ],
  termination: { reason: 'tool_calls', nativeReason: 'tool_use' },
  usage: {
    inputTokens: USAGE.input_tokens + USAGE.cache_creation_input_tokens + USAGE.cache_read_input_tokens,
    outputTokens: USAGE.output_tokens,
    totalTokens: USAGE.input_tokens + USAGE.cache_creation_input_tokens + USAGE.cache_read_input_tokens + USAGE.output_tokens,
    inputTokensDetails: { cachedTokens: USAGE.cache_read_input_tokens, cacheWriteTokens: USAGE.cache_creation_input_tokens },
  },
});

function assertKeyAbsent(value: unknown, ...keys: readonly string[]) {
  const renderings = [String(value), JSON.stringify(value), inspect(value, { depth: Infinity, showHidden: true })];
  if (value instanceof Error) renderings.push(value.message, JSON.stringify((value as { data?: unknown }).data), inspect(value.cause, { depth: Infinity }));
  for (const key of keys) for (const rendering of renderings) assert.equal(rendering.includes(key), false, `credential surfaced: ${rendering}`);
}

describe('Bedrock Messages request wire', () => {
  for (const streamed of [false, true]) {
    test(`${streamed ? 'streamed' : 'buffered'} request: one POST to {origin}/v1/messages, x-api-key only, model and stream in the body`, async () => {
      const { fetch, sent } = recorder(replyFor());
      await run(bedrockClient(fetch), { model: MODEL, input: 'Hello Bedrock', maxOutputTokens: 64 }, streamed);

      assert.equal(sent.length, 1);
      const [request] = sent;
      assert.equal(request!.url, `${ORIGIN}/v1/messages`);
      assert.equal(request!.method, 'POST');
      assert.deepEqual(request!.headerNames, ['anthropic-version', 'content-type', 'x-api-key']);
      assert.deepEqual(request!.headers, { 'anthropic-version': '2023-06-01', 'content-type': 'application/json', 'x-api-key': KEY });
      assert.equal(request!.body['model'], MODEL);
      assert.equal(request!.body['max_tokens'], 64);
      assert.equal(request!.body['stream'], streamed);
      assert.equal('anthropic_version' in request!.body, false);
    });
  }
});

describe('Bedrock Messages turn and replay', () => {
  for (const streamed of [false, true]) {
    test(`${streamed ? 'streamed' : 'buffered'} turn decodes thinking, text, tool call, usage and stop, then replays the signature byte-identically with tool_use before tool_result`, async () => {
      const signature = streamed ? `${SIGNATURE}-streamed` : `${SIGNATURE}-buffered`;
      const { fetch, sent } = recorder(replyFor(signature));
      const client = bedrockClient(fetch);
      const first: CanonicalResponseRequest = { model: MODEL, input: 'Weather in Tromsø?', tools: TOOLS, maxOutputTokens: 4096, reasoning: { effort: 'low' } };
      const response = await run(client, first, streamed, context(undefined, 'caller'));
      assert.deepEqual(turnSummary(response), expectedTurn(signature));

      const input: InputItem[] = [
        { type: 'message', role: 'user', content: 'Weather in Tromsø?' },
        ...response.output,
        { type: 'function_call_output', callId: CALL_ID, output: '{"tempC":-3}' },
      ];
      await client.invoke!({ ...first, input }, context(undefined, 'caller'));

      assert.equal(sent.length, 2);
      assert.deepEqual(sent[1]!.body['messages'], [
        { role: 'user', content: [{ type: 'text', text: 'Weather in Tromsø?' }] },
        { role: 'assistant', content: [
          { type: 'thinking', thinking: '', signature },
          { type: 'text', text: 'Checking the forecast.' },
          { type: 'tool_use', id: CALL_ID, name: 'lookup_weather', input: { city: 'Tromsø', days: 2 } },
        ] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: CALL_ID, content: '{"tempC":-3}' }] },
      ]);
    });
  }
});

describe('Bedrock Messages errors', () => {
  const invoke = (client: ReturnType<typeof bedrockClient>) =>
    client.invoke!({ model: MODEL, input: 'Hi', maxOutputTokens: 64 }, context()).then(() => undefined, (error: unknown) => error);

  test('untyped AWS {message} bodies classify by status, ignore x-amzn-ErrorType, carry the route id and drop an echoed key', async () => {
    for (const row of AWS_STATUS_ERRORS) {
      const { fetch } = recorder(() => new Response(awsErrorEnvelope(`${row.message}; key ${KEY}`), {
        status: row.status,
        headers: { 'content-type': 'application/json', 'x-amzn-errortype': row.amznErrorType },
      }));
      const error = await invoke(bedrockClient(fetch));

      assert.ok(error instanceof ProviderError, `HTTP ${row.status}: expected a ProviderError, got ${String(error)}`);
      assert.equal(error.data.subkind, row.subkind, `HTTP ${row.status}`);
      assert.equal(error.data.statusCode, row.status);
      assert.equal(error.data.providerType, undefined, `HTTP ${row.status}: x-amzn-ErrorType is not an Anthropic error.type`);
      assert.equal(error.data.provider, PROVIDER);
      assertKeyAbsent(error, KEY);
    }
  });

});

describe('Bedrock Messages cancellation', () => {
  function pendingStream(signal: () => AbortSignal | undefined) {
    const state = { cancelled: false };
    const opening = new TextEncoder().encode(sseText(bedrockStreamEvents().slice(0, 6)));
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        // A real fetch errors its body when its signal aborts.
        signal()?.addEventListener('abort', () => controller.error(new DOMException('The operation was aborted.', 'AbortError')), { once: true });
      },
      pull(controller) {
        if (!sent) { sent = true; controller.enqueue(opening); }
        return new Promise<void>(() => {});
      },
      cancel() { state.cancelled = true; },
    });
    return { state, body };
  }

  test('aborting mid-stream reaches the fetch signal and reports an Abort, not success', async () => {
    const controller = new AbortController();
    const { fetch, sent } = recorder((request) => sse(pendingStream(() => request.signal).body));
    const { error, completed, text } = await collect(
      bedrockClient(fetch).streamEvents!({ model: MODEL, input: 'Hi', maxOutputTokens: 64, stream: true }, context(controller.signal)),
      (event) => { if (event.event.type === 'response.output_text.delta') controller.abort(); },
    );

    assert.equal(sent[0]!.signal?.aborted, true);
    assert.equal(text, 'Checking the ');
    assert.equal(completed.length, 0);
    assert.ok(error instanceof NetworkError, `expected a NetworkError, got ${String(error)}`);
    assert.equal(error.data.subkind, 'Abort');
    assert.equal(error.data.provider, PROVIDER);
  });

  test('a consumer that stops iterating cancels the upstream body', async () => {
    let stream: ReturnType<typeof pendingStream> | undefined;
    const { fetch } = recorder((request) => { stream = pendingStream(() => request.signal); return sse(stream.body); });
    for await (const event of bedrockClient(fetch).streamEvents!({ model: MODEL, input: 'Hi', maxOutputTokens: 64, stream: true }, context())) {
      if (event.event.type === 'response.output_text.delta') break;
    }

    assert.equal(stream!.state.cancelled, true);
  });
});

describe('Bedrock Messages tenant separation', () => {
  test('two clients with different keys and origins never cross a key or an origin, buffered or streamed, concurrently', async () => {
    const { fetch, sent } = recorder(replyFor());
    const tenant = bedrockClient(fetch, ORIGIN, KEY);
    const neighbor = bedrockClient(fetch, NEIGHBOR_ORIGIN, NEIGHBOR_KEY);
    const request: CanonicalResponseRequest = { model: MODEL, input: 'Hi', maxOutputTokens: 64 };
    const responses = await Promise.all([
      run(tenant, request, false), run(neighbor, request, true),
      run(neighbor, request, false), run(tenant, request, true),
    ]);

    assert.ok(responses.every((response) => response.provider === PROVIDER));
    const byOrigin = (origin: string) => sent.filter((entry) => entry.url === `${origin}/v1/messages`).map((entry) => [entry.headers['x-api-key'], entry.body['stream']]);
    assert.equal(sent.length, 4);
    assert.deepEqual(byOrigin(ORIGIN).sort(), [[KEY, false], [KEY, true]]);
    assert.deepEqual(byOrigin(NEIGHBOR_ORIGIN).sort(), [[NEIGHBOR_KEY, false], [NEIGHBOR_KEY, true]]);
  });
});
