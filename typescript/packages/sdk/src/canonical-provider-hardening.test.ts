import { anthropic } from '@tokedex/anthropic';
import {
  AuthenticationError,
  NetworkError,
  ProviderError,
  RateLimitError,
  RouterError,
  createRouter, respond, streamResponse,
  type ProviderClient,
  type ResponseStreamOptions,
} from '@tokedex/core';
import { isCandidateModelStreamEvent, type CanonicalResponse, type CanonicalResponseRequest, type CanonicalStreamEvent } from '@tokedex/core/ir';
import { google } from '@tokedex/google';
import { openai } from '@tokedex/openai';
import { openAiCompatible } from '@tokedex/openai-compatible';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

const API_KEY = 'sdk-hardening-secret';
// The reviewed ceiling a compiled Anthropic binding would supply.
const MAX_OUTPUT_TOKENS = 128_000;
const MODEL = 'hardening-model';

interface ProviderCase {
  readonly name: string;
  readonly make: (fetchImpl: typeof fetch) => ProviderClient;
  readonly authBody: unknown;
  readonly rateLimitBody: unknown;
  readonly overflowBody: unknown;
  readonly malformedBody: unknown;
  readonly initialStreamFrame: string;
  readonly malformedStreamFrame: string;
}

const providerCases: readonly ProviderCase[] = [
  {
    name: 'OpenAI Responses',
    make: (fetchImpl) => openai({ apiKey: API_KEY, baseUrl: 'https://openai.test', fetch: fetchImpl }),
    authBody: { error: { message: `invalid key ${API_KEY}`, type: 'invalid_request_error', code: 'invalid_api_key' } },
    rateLimitBody: { error: { message: 'rate limited', type: 'rate_limit_error', code: 'rate_limit_exceeded' } },
    overflowBody: { error: { message: 'maximum context length exceeded', type: 'invalid_request_error', code: 'context_length_exceeded' } },
    malformedBody: {},
    initialStreamFrame: sseRecord(undefined, { type: 'response.created', sequence_number: 0, response: { id: 'resp_1', model: MODEL, created_at: 1, status: 'in_progress', output: [] } }),
    malformedStreamFrame: sseRecord(undefined, '{not-json'),
  },
  {
    name: 'OpenAI-compatible Chat',
    make: (fetchImpl) => openAiCompatible({ baseUrl: 'https://compatible.test', apiKey: API_KEY, fetch: fetchImpl }),
    authBody: { error: { message: `invalid key ${API_KEY}`, type: 'invalid_request_error', code: 'invalid_api_key' } },
    rateLimitBody: { error: { message: 'rate limited', type: 'rate_limit_error', code: 'rate_limit_exceeded' } },
    overflowBody: { error: { message: 'maximum context length exceeded', type: 'invalid_request_error', code: 'context_length_exceeded' } },
    malformedBody: [],
    initialStreamFrame: sseRecord(undefined, { id: 'chatcmpl_1', model: MODEL, created: 1, choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }] }),
    malformedStreamFrame: sseRecord(undefined, '{not-json'),
  },
  {
    name: 'Anthropic Messages',
    make: (fetchImpl) => anthropic({ apiKey: API_KEY, baseUrl: 'https://anthropic.test', fetch: fetchImpl, maxOutputTokens: MAX_OUTPUT_TOKENS }),
    authBody: { type: 'error', error: { type: 'authentication_error', message: `invalid key ${API_KEY}` } },
    rateLimitBody: { type: 'error', error: { type: 'rate_limit_error', message: 'rate limited' } },
    overflowBody: { type: 'error', error: { type: 'invalid_request_error', message: 'maximum context length exceeded' } },
    malformedBody: [],
    initialStreamFrame: sseRecord('message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }),
    malformedStreamFrame: sseRecord('content_block_delta', '{not-json'),
  },
  {
    name: 'Gemini generateContent',
    make: (fetchImpl) => google({ apiKey: API_KEY, baseUrl: 'https://google.test', fetch: fetchImpl }),
    authBody: { error: { code: 401, status: 'UNAUTHENTICATED', message: `invalid key ${API_KEY}` } },
    rateLimitBody: { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'rate limited' } },
    overflowBody: { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'maximum context length exceeded' } },
    malformedBody: [],
    initialStreamFrame: sseRecord(undefined, { responseId: 'gemini_1', modelVersion: MODEL, candidates: [{ index: 0, content: { parts: [{ text: 'partial' }] } }] }),
    malformedStreamFrame: sseRecord(undefined, '{not-json'),
  },
];

function sseRecord(event: string | undefined, data: unknown): string {
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  return `${event === undefined ? '' : `event: ${event}\n`}data: ${payload}\n\n`;
}

function response(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function sseResponse(body: string): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

interface Route {
  create(request: CanonicalResponseRequest): Promise<CanonicalResponse>;
  stream(request: CanonicalResponseRequest, options?: ResponseStreamOptions): AsyncIterable<CanonicalStreamEvent>;
}

// One canonical route: its single response, and the public events of its stream.
function routerFor(providerCase: ProviderCase, fetchImpl: typeof fetch): Route {
  const router = createRouter({
    routes: [{ provider: providerCase.make(fetchImpl), model: MODEL }],
    retries: { maxAttempts: 1 },
  });
  return {
    create: async (request) => {
      const { responses } = await respond(router, request);
      assert.equal(responses.length, 1);
      return responses[0]!;
    },
    async *stream(request, options) {
      for await (const wrapped of streamResponse(router, { ...request, stream: true }, options)) {
        assert.ok(isCandidateModelStreamEvent(wrapped));
        yield wrapped.event;
      }
    },
  };
}

async function caught(call: Promise<unknown>): Promise<RouterError> {
  let error: unknown;
  try {
    await call;
  } catch (caughtError) {
    error = caughtError;
  }
  assert.ok(error instanceof RouterError);
  return error;
}

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of stream) values.push(value);
  return values;
}

describe('canonical provider HTTP error contracts', () => {
  for (const providerCase of providerCases) {
    it(`${providerCase.name}: classifies 401 and redacts credentials through respond`, async () => {
      const fetchImpl: typeof fetch = async () => response(providerCase.authBody, 401);
      const error = await caught(routerFor(providerCase, fetchImpl).create({ model: MODEL, input: 'hello' }));

      assert.ok(error instanceof AuthenticationError);
      assert.equal(error.data.kind, 'Provider');
      assert.equal(error.data.statusCode, 401);
      assert.doesNotMatch(error.message, new RegExp(API_KEY));
    });

    it(`${providerCase.name}: classifies 429 and preserves Retry-After`, async () => {
      const fetchImpl: typeof fetch = async () => response(providerCase.rateLimitBody, 429, { 'retry-after': '2' });
      const error = await caught(routerFor(providerCase, fetchImpl).create({ model: MODEL, input: 'hello' }));

      assert.ok(error instanceof RateLimitError);
      assert.equal(error.data.kind, 'Provider');
      assert.equal(error.data.statusCode, 429);
      assert.equal(error.data.retryAfterMs, 2_000);
    });


  }

  it('OpenAI Responses classifies an invalid native response status before it crosses the provider boundary', async () => {
    const fetchImpl: typeof fetch = async () => response({
      id: 'resp_bad_status', model: MODEL, created_at: 1, status: 'not-a-status', output: [],
    });
    const error = await caught(routerFor(providerCases[0] as ProviderCase, fetchImpl).create({ model: MODEL, input: 'hello' }));

    assert.ok(error instanceof ProviderError);
    assert.equal(error.data.kind, 'Provider');
    assert.equal(error.data.subkind, 'ServerError');
    assert.equal(error.data.invalidResponse, true);
  });
});

describe('canonical provider stream lifecycle hardening', () => {
  for (const providerCase of providerCases) {
    it(`${providerCase.name}: rejects a stream that closes before its native terminal signal`, async () => {
      const fetchImpl: typeof fetch = async () => sseResponse(providerCase.initialStreamFrame);
      const stream = routerFor(providerCase, fetchImpl).stream({ model: MODEL, input: 'hello' });

      await assert.rejects(
        () => collect(stream),
        (error: unknown) => error instanceof NetworkError && error.data.subkind === 'Other',
      );
    });



    it(`${providerCase.name}: normalizes a mid-body AbortSignal cancellation to NetworkError/Abort`, async () => {
      const abortController = new AbortController();
      const encoder = new TextEncoder();
      const fetchImpl: typeof fetch = async (_input, init) => {
        const signal = init?.signal;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(providerCase.initialStreamFrame));
            const abort = (): void => controller.error(new DOMException('cancelled', 'AbortError'));
            if (signal?.aborted === true) abort();
            else signal?.addEventListener('abort', abort, { once: true });
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      };
      const iterator = routerFor(providerCase, fetchImpl)
        .stream({ model: MODEL, input: 'hello' }, { signal: abortController.signal })
        [Symbol.asyncIterator]();
      const first = await iterator.next();
      assert.equal(first.done, false);
      abortController.abort();

      await assert.rejects(
        async () => {
          while (!(await iterator.next()).done) {
            // Some native frames decode into several canonical events. Drain
            // them until the provider attempts its next body read.
          }
        },
        (error: unknown) => error instanceof NetworkError && error.data.subkind === 'Abort',
      );
    });
  }
});

describe('canonical OpenAI Responses SSE wire framing', () => {
  it('preserves real event lines and done-family events when records and UTF-8 code points cross body chunks', async () => {
    const inProgress = { id: 'resp_chunked', model: MODEL, created_at: 1, status: 'in_progress', output: [] };
    const item = { type: 'message', id: 'msg_chunked', status: 'in_progress', role: 'assistant', content: [] };
    const part = { type: 'output_text', text: '', annotations: [] };
    const completedItem = { ...item, status: 'completed', content: [{ ...part, text: 'hi 🙂' }] };
    const completed = {
      ...inProgress,
      status: 'completed',
      completed_at: 2,
      output: [completedItem],
      usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
    };
    const nativeEvents = [
      { type: 'response.created', sequence_number: 0, response: inProgress },
      { type: 'response.output_item.added', sequence_number: 1, response_id: 'resp_chunked', output_index: 0, item },
      { type: 'response.content_part.added', sequence_number: 2, response_id: 'resp_chunked', item_id: 'msg_chunked', output_index: 0, content_index: 0, part },
      { type: 'response.output_text.delta', sequence_number: 3, response_id: 'resp_chunked', item_id: 'msg_chunked', output_index: 0, content_index: 0, delta: 'hi 🙂', logprobs: [] },
      { type: 'response.output_text.done', sequence_number: 4, response_id: 'resp_chunked', item_id: 'msg_chunked', output_index: 0, content_index: 0, text: 'hi 🙂', logprobs: [] },
      { type: 'response.content_part.done', sequence_number: 5, response_id: 'resp_chunked', item_id: 'msg_chunked', output_index: 0, content_index: 0, part: { ...part, text: 'hi 🙂' } },
      { type: 'response.output_item.done', sequence_number: 6, response_id: 'resp_chunked', output_index: 0, item: completedItem },
      { type: 'response.completed', sequence_number: 7, response: completed },
    ];
    const wire = nativeEvents.map((event) => sseRecord(event.type, event)).join('');
    const bytes = new TextEncoder().encode(wire);
    const cutPoints = [1, 9, 31, 79, 143, 211, Math.max(212, bytes.indexOf(0xf0) + 2), bytes.length];
    const chunks: Uint8Array[] = [];
    let previous = 0;
    for (const cutPoint of [...new Set(cutPoints)].sort((a, b) => a - b)) {
      const bounded = Math.min(Math.max(cutPoint, previous), bytes.length);
      if (bounded > previous) chunks.push(bytes.slice(previous, bounded));
      previous = bounded;
    }
    if (previous < bytes.length) chunks.push(bytes.slice(previous));
    const fetchImpl: typeof fetch = async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });

    const events = await collect(routerFor(providerCases[0] as ProviderCase, fetchImpl).stream({ model: MODEL, input: 'hello' }));

    assert.deepEqual(events.map((event: CanonicalStreamEvent) => event.type), nativeEvents.map((event) => event.type));
    const delta = events.find((event) => event.type === 'response.output_text.delta');
    assert.equal(delta?.type === 'response.output_text.delta' ? delta.delta : undefined, 'hi 🙂');
  });

  it('assembles a live-shaped function done name from its output item through streamResponse', async () => {
    const inProgress = { id: 'resp_tool', model: MODEL, created_at: 1, status: 'in_progress', output: [] };
    const item = {
      type: 'function_call',
      id: 'fc_tool',
      call_id: 'call_tool',
      name: 'submit_route_probe',
      arguments: '',
      status: 'in_progress',
    };
    const completedItem = { ...item, arguments: '{"route":"openai"}', status: 'completed' };
    const completed = {
      ...inProgress,
      status: 'completed',
      completed_at: 2,
      output: [completedItem],
      usage: {
        input_tokens: 10,
        output_tokens: 2,
        total_tokens: 12,
        output_tokens_details: { reasoning_tokens: 1 },
      },
    };
    const nativeEvents = [
      { type: 'response.created', sequence_number: 0, response: inProgress },
      { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item },
      { type: 'response.function_call_arguments.delta', sequence_number: 2, item_id: item.id, output_index: 0, delta: '{"route":' },
      { type: 'response.function_call_arguments.delta', sequence_number: 3, item_id: item.id, output_index: 0, delta: '"openai"}' },
      {
        type: 'response.function_call_arguments.done',
        sequence_number: 4,
        item_id: item.id,
        output_index: 0,
        arguments: completedItem.arguments,
      },
      { type: 'response.output_item.done', sequence_number: 5, output_index: 0, item: completedItem },
      { type: 'response.completed', sequence_number: 6, response: completed },
    ];
    const wire = nativeEvents.map((event) => sseRecord(event.type, event)).join('');
    let requestBody: Record<string, unknown> | undefined;
    const fetchImpl: typeof fetch = async (_input, init) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return sseResponse(wire);
    };

    const events = await collect(routerFor(providerCases[0] as ProviderCase, fetchImpl).stream({
      model: MODEL,
      input: 'Call submit_route_probe.',
      reasoning: { effort: 'low', summary: 'auto' },
      tools: [{
        type: 'function',
        name: 'submit_route_probe',
        parameters: { type: 'object', properties: { route: { type: 'string' } }, required: ['route'] },
        strict: true,
      }],
      toolChoice: { type: 'function', name: 'submit_route_probe' },
      parallelToolCalls: false,
    }));

    assert.deepEqual(requestBody?.['reasoning'], { effort: 'low', summary: 'auto' });
    assert.deepEqual(requestBody?.['tool_choice'], { type: 'function', name: 'submit_route_probe' });
    assert.equal(requestBody?.['parallel_tool_calls'], false);
    const done = events.find((event) => event.type === 'response.function_call_arguments.done');
    assert.equal(done?.type === 'response.function_call_arguments.done' ? done.name : undefined, 'submit_route_probe');
    assert.equal(done?.type === 'response.function_call_arguments.done' ? done.value : undefined, completedItem.arguments);
  });
});

describe('canonical Anthropic streamed tool-call integration', () => {
  it('preserves incremental input_json_delta bytes as one valid JSON argument string', async () => {
    const wire = [
      sseRecord('message_start', { type: 'message_start', message: { id: 'msg_tool', type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }),
      sseRecord('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} } }),
      sseRecord('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"q":' } }),
      sseRecord('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"x"}' } }),
      sseRecord('content_block_stop', { type: 'content_block_stop', index: 0 }),
      sseRecord('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 2 } }),
      sseRecord('message_stop', { type: 'message_stop' }),
    ].join('');
    const fetchImpl: typeof fetch = async () => sseResponse(wire);
    const events = await collect(routerFor(providerCases[2] as ProviderCase, fetchImpl).stream({ model: MODEL, input: 'use lookup' }));
    const deltas = events.filter((event) => event.type === 'response.function_call_arguments.delta');
    const done = events.find((event) => event.type === 'response.function_call_arguments.done');
    const terminal = events.find((event) => event.type === 'response.completed');
    const call = terminal?.type === 'response.completed'
      ? terminal.response.output.find((item) => item.type === 'function_call')
      : undefined;

    assert.equal(deltas.map((event) => event.type === 'response.function_call_arguments.delta' ? event.delta : '').join(''), '{"q":"x"}');
    assert.equal(done?.type === 'response.function_call_arguments.done' ? done.value : undefined, '{"q":"x"}');
    assert.equal(call?.type === 'function_call' ? call.arguments : undefined, '{"q":"x"}');
    assert.doesNotThrow(() => JSON.parse(call?.type === 'function_call' ? call.arguments : ''));
  });
});
