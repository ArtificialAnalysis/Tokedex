import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { NetworkError, ProviderError, type ChatDelta, type ChatRequest, type ProviderClient } from '@tokedex/core';
import { FidelityError, type CanonicalResponseRequest, type ModelStreamEvent } from '@tokedex/core/ir';
import { issueNativeRequestPreservationPermit, revokeNativeRequestPreservationPermit } from '@tokedex/core/internal/native-request-preservation';
import { decodeCompiledAnthropicRequest } from '@tokedex/codecs/anthropic';
import { reviewedMessagesWire } from '../../../codecs/src/anthropic/messages-wire.fixtures.js';
import { assertHeaderSnapshotScrubbed, assertScrubbedUpstream } from '@tokedex/_test-suite';
import { anthropic } from './index.js';

const API_KEY = 'sk-ant-error-safety-exact-key';
const HEADER_SECRET = 'custom-header-secret-marker';
const MESSAGE_MARKER = 'arbitrary-provider-message-marker';
const TYPE_MARKER = 'arbitrary-provider-type-marker';
const REQUEST_ID_MARKER = 'arbitrary-request-id-marker';
const URL_MARKER = 'https://provider-secret.invalid/path?token=marker';
const MALFORMED_MARKER = 'attacker-controlled-shape-marker';
const UNSAFE_MARKERS = [
  API_KEY,
  HEADER_SECRET,
  MESSAGE_MARKER,
  TYPE_MARKER,
  REQUEST_ID_MARKER,
  URL_MARKER,
  MALFORMED_MARKER,
] as const;

const chatRequest: ChatRequest = {
  model: 'claude-sonnet-5',
  messages: [{ role: 'user', content: 'Hi' }],
};

const canonicalRequest: CanonicalResponseRequest = { model: 'claude-sonnet-5', input: 'Hi' };

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: { 'content-type': 'application/json', ...init.headers },
  });
}

function unsafeHttpResponse(errorType: string = 'rate_limit_error'): Response {
  return jsonResponse({
    type: 'error',
    error: {
      type: errorType,
      message: `${MESSAGE_MARKER} ${API_KEY} ${HEADER_SECRET} ${URL_MARKER}`,
    },
  }, {
    status: 429,
    headers: {
      'content-type': 'application/json',
      'retry-after': '2',
      'request-id': REQUEST_ID_MARKER,
      'x-unrelated': TYPE_MARKER,
    },
  });
}

// What a compiled binding supplies from its deployment's reviewed model fact.
const REVIEWED_MAX_OUTPUT_TOKENS = 128_000;

function providerFor(fetchImpl: typeof fetch): ProviderClient {
  return anthropic({
    apiKey: API_KEY,
    headers: { 'X-Custom-Secret': HEADER_SECRET },
    fetch: fetchImpl,
    maxOutputTokens: REVIEWED_MAX_OUTPUT_TOKENS,
  });
}

function canonicalContext(provider: ProviderClient) {
  return {
    signal: new AbortController().signal,
    fidelity: {
      policy: 'strict' as const,
      providerProfileId: provider.profile?.id ?? '',
      fidelity: 'native' as const,
      degradations: [],
    },
  };
}

async function captureError(operation: () => Promise<unknown>): Promise<ProviderError> {
  const error = await captureThrown(operation);
  assert.ok(error instanceof ProviderError);
  return error;
}

async function captureThrown(operation: () => Promise<unknown>): Promise<unknown> {
  try {
    await operation();
  } catch (error) {
    return error;
  }
  assert.fail('expected an error');
}

function assertNoUnsafeMarkers(value: unknown): void {
  const seen = new Set<object>();
  const visit = (candidate: unknown): void => {
    if (typeof candidate === 'string') {
      for (const marker of UNSAFE_MARKERS) {
        assert.equal(candidate.includes(marker), false, `published unsafe marker: ${marker}`);
      }
      return;
    }
    if ((typeof candidate !== 'object' && typeof candidate !== 'function') || candidate === null) return;
    if (seen.has(candidate)) return;
    seen.add(candidate);
    for (const property of Reflect.ownKeys(candidate)) {
      try {
        visit((candidate as Record<PropertyKey, unknown>)[property]);
      } catch (error) {
        if (error instanceof assert.AssertionError) throw error;
      }
    }
  };
  visit(value);
}

function responseWithAbortedJsonRead(): Response {
  const response = new Response();
  Object.defineProperty(response, 'json', {
    value: async (): Promise<never> => {
      throw new DOMException(`${MESSAGE_MARKER} ${API_KEY} ${URL_MARKER}`, 'AbortError');
    },
  });
  return response;
}

function responseWithFailedStreamRead(): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(new Error(`${MESSAGE_MARKER} ${API_KEY} ${URL_MARKER}`));
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
}

function responseWithInvalidUtf8(bytes: Uint8Array): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
}

function sse(event: string, body: unknown): Response {
  return sseSequence([{ event, body }]);
}

function sseSequence(events: ReadonlyArray<{ readonly event?: string; readonly body: unknown }>): Response {
  return new Response([
    ...events.flatMap((entry) => [
      ...(entry.event !== undefined ? [`event: ${entry.event}`] : []),
      `data: ${JSON.stringify(entry.body)}`,
      '',
    ]),
    '',
  ].join('\n'), { headers: { 'content-type': 'text/event-stream' } });
}

function validBufferedResponse(): Record<string, unknown> {
  return {
    id: 'msg-error-safety',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-5',
    content: [{ type: 'text', text: 'x' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

function malformedBufferedResponses(): ReadonlyArray<Record<string, unknown>> {
  const unknownBlock = validBufferedResponse();
  unknownBlock['content'] = [{ type: MALFORMED_MARKER, text: 'x' }];
  const missingType = validBufferedResponse();
  missingType['type'] = 'completion';
  const numericStop = validBufferedResponse();
  numericStop['stop_reason'] = 7;
  const negativeUsage = validBufferedResponse();
  negativeUsage['usage'] = { input_tokens: -1, output_tokens: 1 };
  const fractionalUsage = validBufferedResponse();
  fractionalUsage['usage'] = { input_tokens: 1, output_tokens: 0.5 };
  const missingStopSequence = validBufferedResponse();
  missingStopSequence['stop_reason'] = 'stop_sequence';
  const toolMismatch = validBufferedResponse();
  toolMismatch['stop_reason'] = 'tool_use';
  return [unknownBlock, missingType, numericStop, negativeUsage, fractionalUsage, missingStopSequence, toolMismatch];
}

function assertSafeHttpError(error: ProviderError): void {
  assert.equal(error.data.subkind, 'RateLimit');
  assert.equal(error.data.statusCode, 429);
  assert.equal(error.data.retryAfterMs, 2_000);
  assert.equal(error.data.message, 'anthropic: provider request failed');
  assert.equal(error.data.clientSafeDetail, 'provider returned HTTP 429');
  assert.equal(error.data.providerType, 'rate_limit_error');
  assert.equal(error.data.providerCode, undefined);
  assert.equal(error.data.requestId, undefined);
  // The upstream body rides on `upstream` alone, scrubbed of what
  // the client sent; every other field stays free of provider prose.
  const { upstream, ...published } = error.data;
  assertNoUnsafeMarkers({ message: error.message, data: published });
  assertScrubbedUpstream(upstream, { status: 429, sent: [API_KEY, HEADER_SECRET], bystanders: [MESSAGE_MARKER, URL_MARKER] });
}

async function collectStream(iterable: AsyncIterable<unknown>): Promise<readonly unknown[]> {
  const values: unknown[] = [];
  for await (const value of iterable) values.push(value);
  return values;
}

describe('Anthropic public error safety', () => {
  const httpOperations = [
    {
      name: 'legacy buffered',
      run: async (provider: ProviderClient) => provider.chat(chatRequest, { signal: new AbortController().signal }),
    },
    {
      name: 'legacy streaming startup',
      run: async (provider: ProviderClient) => collectStream(provider.stream!(chatRequest, { signal: new AbortController().signal })),
    },
    {
      name: 'canonical buffered',
      run: async (provider: ProviderClient) => provider.invoke!(canonicalRequest, canonicalContext(provider)),
    },
    {
      name: 'canonical streaming startup',
      run: async (provider: ProviderClient) => collectStream(provider.streamEvents!(canonicalRequest, canonicalContext(provider))),
    },
  ] as const;

  for (const operation of httpOperations) {
    it(`${operation.name} keeps provider prose on the scrubbed upstream body only and retains an allowlisted HTTP error type`, async () => {
      let nativeCalls = 0;
      const provider = providerFor(async () => {
        nativeCalls += 1;
        return unsafeHttpResponse();
      });

      const error = await captureError(() => operation.run(provider));

      assertSafeHttpError(error);
      assert.equal(nativeCalls, 1);
    });
  }

  it('unknown HTTP error types are omitted instead of republished', async () => {
    let nativeCalls = 0;
    const provider = providerFor(async () => {
      nativeCalls += 1;
      return unsafeHttpResponse(API_KEY);
    });

    const error = await captureError(() => provider.chat(chatRequest, { signal: new AbortController().signal }));

    assert.equal(error.data.providerType, undefined);
    assert.equal(error.data.subkind, 'RateLimit');
    const { upstream, ...published } = error.data;
    assertNoUnsafeMarkers({ message: error.message, data: published });
    assertScrubbedUpstream(upstream, { status: 429, sent: [API_KEY, HEADER_SECRET], bystanders: [MESSAGE_MARKER] });
    assert.equal(nativeCalls, 1);
  });

  for (const operation of [
    {
      name: 'legacy buffered',
      run: async (provider: ProviderClient) => provider.chat(chatRequest, { signal: new AbortController().signal }),
    },
    {
      name: 'canonical buffered',
      run: async (provider: ProviderClient) => provider.invoke!(canonicalRequest, canonicalContext(provider)),
    },
  ] as const) {
    it(`${operation.name} drops provider-controlled body-read abort causes`, async () => {
      let nativeCalls = 0;
      const provider = providerFor(async () => {
        nativeCalls += 1;
        return responseWithAbortedJsonRead();
      });

      const error = await captureThrown(() => operation.run(provider));

      assert.ok(error instanceof NetworkError);
      assert.equal(error.data.subkind, 'Abort');
      assert.equal(error.data.cause, undefined);
      assertNoUnsafeMarkers(error);
      assert.equal(nativeCalls, 1);
    });
  }

  for (const operation of [
    {
      name: 'legacy streaming',
      run: async (provider: ProviderClient) => collectStream(provider.stream!(chatRequest, { signal: new AbortController().signal })),
    },
    {
      name: 'canonical streaming',
      run: async (provider: ProviderClient) => collectStream(provider.streamEvents!(canonicalRequest, canonicalContext(provider))),
    },
  ] as const) {
    it(`${operation.name} reduces provider-controlled body read failures`, async () => {
      let nativeCalls = 0;
      const provider = providerFor(async () => {
        nativeCalls += 1;
        return responseWithFailedStreamRead();
      });

      const error = await captureThrown(() => operation.run(provider));

      assert.ok(error instanceof NetworkError);
      assert.equal(error.data.subkind, 'Other');
      assert.equal(error.data.cause, undefined);
      assert.equal(error.data.message, 'anthropic: streaming response read failed');
      assertNoUnsafeMarkers(error);
      assert.equal(nativeCalls, 1);
    });
  }

  it('legacy and canonical malformed buffered responses publish no decoder detail', async () => {
    const operations = [
      {
        name: 'legacy',
        run: async (provider: ProviderClient) => provider.chat(chatRequest, { signal: new AbortController().signal }),
        expectedMessage: 'anthropic: provider returned a malformed response',
        expectedDetail: 'malformed provider response shape',
      },
      {
        name: 'canonical',
        run: async (provider: ProviderClient) => provider.invoke!(canonicalRequest, canonicalContext(provider)),
        expectedMessage: 'anthropic: provider returned a malformed canonical response (shape)',
        expectedDetail: 'malformed canonical provider response shape',
      },
    ] as const;
    for (const malformed of malformedBufferedResponses()) {
      for (const operation of operations) {
        let nativeCalls = 0;
        const provider = providerFor(async () => {
          nativeCalls += 1;
          return jsonResponse(malformed);
        });

        const error = await captureError(() => operation.run(provider));

        assert.equal(error.data.invalidResponse, true, operation.name);
        assert.equal(error.data.message, operation.expectedMessage);
        assert.equal(error.data.clientSafeDetail, operation.expectedDetail);
        assertNoUnsafeMarkers(error);
        assert.equal(nativeCalls, 1);
      }
    }
  });

  it('serves an unknown stop reason and publishes no other provider text', async () => {
    const answer = { ...validBufferedResponse(), stop_reason: 'fixture_reason', note: MESSAGE_MARKER, content: [{ type: 'text', text: 'x', note: MALFORMED_MARKER }] };
    const provider = providerFor(async () => jsonResponse(answer));

    const legacy = await provider.chat(chatRequest, { signal: new AbortController().signal });
    const canonical = await provider.invoke!(canonicalRequest, canonicalContext(provider));

    assert.equal(legacy.text, 'x');
    assert.deepEqual(canonical.responses[0]?.termination, { reason: 'unknown', nativeReason: 'fixture_reason' });
    assertNoUnsafeMarkers([legacy, canonical]);
  });

  it('canonical noncredential error stream events retain only allowlisted type and fixed message', async () => {
    for (const errorType of ['authentication_error', API_KEY] as const) {
      let nativeCalls = 0;
      const provider = providerFor(async () => {
        nativeCalls += 1;
        return sse('error', {
          type: 'error',
          error: { type: errorType, message: `${MESSAGE_MARKER} ${API_KEY} ${URL_MARKER}` },
        });
      });

      if (errorType === 'authentication_error') {
        const error = await captureError(() =>
          collectStream(provider.streamEvents!(canonicalRequest, canonicalContext(provider))),
        );
        assert.equal(error.data.subkind, 'Authentication');
        assert.equal(error.data.statusCode, undefined);
        assertNoUnsafeMarkers(error);
        assert.equal(nativeCalls, 1);
        continue;
      }

      const events = await collectStream(provider.streamEvents!(canonicalRequest, canonicalContext(provider))) as readonly ModelStreamEvent[];
      const event = events[0]?.event;

      assert.equal(event?.type, 'error');
      if (event?.type !== 'error') assert.fail('expected a canonical error event');
      assert.deepEqual(event.error, {
        code: 'provider_error',
        message: 'anthropic: provider response failed',
      });
      assertNoUnsafeMarkers(events);
      assert.equal(nativeCalls, 1);
    }
  });

  it('legacy error stream events classify safely without provider prose', async () => {
    let nativeCalls = 0;
    const provider = providerFor(async () => {
      nativeCalls += 1;
      return sse('error', {
        type: 'error',
        error: { type: 'overloaded_error', message: `${MESSAGE_MARKER} ${API_KEY} ${URL_MARKER}` },
      });
    });

    const error = await captureError(() => collectStream(provider.stream!(chatRequest, { signal: new AbortController().signal })));

    assert.equal(error.data.subkind, 'ServiceUnavailable');
    assert.equal(error.data.providerType, 'overloaded_error');
    assert.equal(error.data.message, 'anthropic stream: upstream sent an error event');
    assertNoUnsafeMarkers(error);
    assert.equal(nativeCalls, 1);
  });

  it('legacy and canonical malformed stream events emit no partial output or unsafe detail', async () => {
    const malformed = {
      type: 'content_block_delta',
      index: MALFORMED_MARKER,
      delta: { type: 'text_delta', text: MALFORMED_MARKER },
    };
    const cases = [
      {
        name: 'legacy',
        run: (provider: ProviderClient) => provider.stream!(chatRequest, { signal: new AbortController().signal }),
      },
      {
        name: 'canonical',
        run: (provider: ProviderClient) => provider.streamEvents!(canonicalRequest, canonicalContext(provider)),
      },
    ] as const;

    for (const testCase of cases) {
      let nativeCalls = 0;
      const provider = providerFor(async () => {
        nativeCalls += 1;
        return sse('content_block_delta', malformed);
      });
      const emitted: unknown[] = [];
      const error = await captureError(async () => {
        for await (const value of testCase.run(provider)) emitted.push(value);
      });

      assert.equal(emitted.length, 0, `${testCase.name} emitted partial output`);
      assert.equal(error.data.invalidResponse, true);
      assertNoUnsafeMarkers(error);
      assert.equal(nativeCalls, 1);
    }
  });

  it('legacy and canonical streams fail closed on invalid and incomplete UTF-8', async () => {
    const prefix = new TextEncoder().encode(
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"',
    );
    const suffix = new TextEncoder().encode('"}}\n\n');
    const byteCases = [
      new Uint8Array([...prefix, 0xc3, 0x28, ...suffix]),
      new Uint8Array([...prefix, 0xe2, 0x82]),
    ];
    const paths = [
      {
        name: 'legacy',
        run: (provider: ProviderClient) => provider.stream!(chatRequest, { signal: new AbortController().signal }),
      },
      {
        name: 'canonical',
        run: (provider: ProviderClient) => provider.streamEvents!(canonicalRequest, canonicalContext(provider)),
      },
    ] as const;

    for (const bytes of byteCases) {
      for (const path of paths) {
        let nativeCalls = 0;
        const provider = providerFor(async () => {
          nativeCalls += 1;
          return responseWithInvalidUtf8(bytes);
        });
        const emitted: unknown[] = [];
        const error = await captureThrown(async () => {
          for await (const value of path.run(provider)) emitted.push(value);
        });

        assert.equal(emitted.length, 0, path.name);
        assert.ok(error instanceof ProviderError, path.name);
        assert.equal(error.data.subkind, 'ServerError', path.name);
        assert.equal(error.data.invalidResponse, true, path.name);
        assert.equal(error.data.message, 'anthropic: provider returned a malformed streaming response', path.name);
        assertNoUnsafeMarkers(error);
        assert.equal(nativeCalls, 1, path.name);
      }
    }
  });

  it('legacy stream rejects missing event names, impossible ordering, mixed deltas, and duplicate terminals with zero output', async () => {
    const messageStart = {
      type: 'message_start',
      message: {
        id: 'msg-lifecycle',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    };
    const messageDelta = {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 1 },
    };
    const cases = [
      sseSequence([{ body: { type: 'message_stop' } }]),
      sse('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: MALFORMED_MARKER },
      }),
      sse('message_stop', { type: 'message_stop' }),
      sseSequence([
        { event: 'message_start', body: messageStart },
        { event: 'content_block_start', body: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
        { event: 'content_block_delta', body: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: MALFORMED_MARKER, partial_json: { unsafe: true } } } },
      ]),
      sseSequence([
        { event: 'message_start', body: messageStart },
        { event: 'message_delta', body: messageDelta },
        { event: 'message_stop', body: { type: 'message_stop' } },
        { event: 'message_stop', body: { type: 'message_stop' } },
      ]),
      sseSequence([
        { event: 'message_start', body: messageStart },
        { event: 'message_delta', body: { ...messageDelta, delta: { stop_reason: null, stop_sequence: null } } },
        { event: 'message_stop', body: { type: 'message_stop' } },
      ]),
      sseSequence([
        { event: 'message_start', body: messageStart },
        { event: 'message_delta', body: { ...messageDelta, delta: { stop_reason: null, stop_sequence: null } } },
        { event: 'content_block_start', body: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
        { event: 'content_block_delta', body: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: MALFORMED_MARKER } } },
        { event: 'content_block_stop', body: { type: 'content_block_stop', index: 0 } },
        { event: 'message_stop', body: { type: 'message_stop' } },
      ]),
    ];

    for (const response of cases) {
      let nativeCalls = 0;
      const provider = providerFor(async () => {
        nativeCalls += 1;
        return response.clone();
      });
      const emitted: unknown[] = [];
      const error = await captureError(async () => {
        for await (const value of provider.stream!(chatRequest, { signal: new AbortController().signal })) emitted.push(value);
      });

      assert.equal(emitted.length, 0);
      assert.equal(error.data.invalidResponse, true);
      assertNoUnsafeMarkers(error);
      assert.equal(nativeCalls, 1);
    }
  });

  it('legacy and canonical streams reject lossy block lifecycle and terminal state without success', async () => {
    const messageStart = {
      type: 'message_start',
      message: {
        id: 'msg-adversarial',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    };
    const textStart = {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    };
    const textStop = { type: 'content_block_stop', index: 0 };
    const terminal = {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 1 },
    };
    const responses = [
      sseSequence([{ event: 'message_start', body: {
        ...messageStart,
        message: { ...messageStart.message, content: [{ type: 'text', text: MALFORMED_MARKER }] },
      } }]),
      sseSequence([
        { event: 'message_start', body: messageStart },
        { event: 'content_block_start', body: {
          ...textStart,
          content_block: { type: 'text', text: '', id: 'toolu_unsafe', name: 'lookup', input: {} },
        } },
      ]),
      sseSequence([
        { event: 'message_start', body: messageStart },
        { event: 'content_block_start', body: { ...textStart, index: 1 } },
      ]),
      sseSequence([
        { event: 'message_start', body: messageStart },
        { event: 'content_block_start', body: textStart },
        { event: 'content_block_stop', body: textStop },
        { event: 'content_block_start', body: textStart },
      ]),
      sseSequence([
        { event: 'message_start', body: messageStart },
        { event: 'content_block_start', body: {
          type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' },
        } },
        { event: 'content_block_delta', body: {
          type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 7 },
        } },
        { event: 'content_block_stop', body: textStop },
      ]),
      sseSequence([
        { event: 'message_start', body: messageStart },
        { event: 'content_block_start', body: {
          type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} },
        } },
        { event: 'content_block_delta', body: {
          type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{' },
        } },
        { event: 'content_block_stop', body: textStop },
      ]),
      sseSequence([
        { event: 'message_start', body: messageStart },
        { event: 'content_block_start', body: textStart },
        { event: 'content_block_stop', body: textStop },
        { event: 'message_delta', body: { ...terminal, delta: { stop_reason: 'tool_use', stop_sequence: null } } },
      ]),
      sseSequence([
        { event: 'message_start', body: messageStart },
        { event: 'content_block_start', body: textStart },
        { event: 'content_block_stop', body: textStop },
        { event: 'message_delta', body: terminal },
        { event: 'message_delta', body: { ...terminal, delta: { stop_reason: 'max_tokens', stop_sequence: null } } },
      ]),
      sseSequence([
        { event: 'message_start', body: messageStart },
        { event: 'message_stop', body: { type: 'message_stop' } },
      ]),
    ];
    const paths = [
      {
        name: 'legacy',
        run: (provider: ProviderClient) => provider.stream!(chatRequest, { signal: new AbortController().signal }),
      },
      {
        name: 'canonical',
        run: (provider: ProviderClient) => provider.streamEvents!(canonicalRequest, canonicalContext(provider)),
      },
    ] as const;

    for (const response of responses) {
      for (const path of paths) {
        let nativeCalls = 0;
        const provider = providerFor(async () => {
          nativeCalls += 1;
          return response.clone();
        });
        const emitted: unknown[] = [];
        const error = await captureError(async () => {
          for await (const value of path.run(provider)) emitted.push(value);
        });

        assert.equal(error.data.invalidResponse, true, path.name);
        assertNoUnsafeMarkers(error);
        assert.equal(nativeCalls, 1, path.name);
        if (path.name === 'legacy') {
          assert.equal(emitted.some((entry) => (
            typeof entry === 'object' && entry !== null && 'finishReason' in entry
          )), false);
        } else {
          assert.equal(emitted.some((entry) => {
            if (typeof entry !== 'object' || entry === null || !('event' in entry)) return false;
            const event = (entry as { event?: { type?: string } }).event;
            return event?.type === 'response.completed' || event?.type === 'response.incomplete' || event?.type === 'response.failed';
          }), false);
        }
      }
    }
  });

  it('legacy and canonical streams preserve an empty token-limit response', async () => {
    const provider = providerFor(async () => sseSequence([
      { event: 'message_start', body: {
        type: 'message_start', message: {
          id: 'msg-empty-limit', type: 'message', role: 'assistant', model: 'fixture-model',
          content: [], stop_reason: null, stop_sequence: null,
          usage: { input_tokens: 9, output_tokens: 0 },
        },
      } },
      { event: 'message_delta', body: {
        type: 'message_delta', delta: { stop_reason: 'max_tokens', stop_sequence: null },
        usage: { output_tokens: 1, output_tokens_details: { thinking_tokens: 0 } },
      } },
      { event: 'message_stop', body: { type: 'message_stop' } },
    ]));
    const legacy: ChatDelta[] = [];
    for await (const delta of provider.stream!(chatRequest, { signal: new AbortController().signal })) legacy.push(delta);
    assert.equal(legacy.at(-1)?.finishReason, 'length');

    const canonical: ModelStreamEvent[] = [];
    for await (const event of provider.streamEvents!(canonicalRequest, canonicalContext(provider))) canonical.push(event);
    const terminal = canonical.at(-1)?.event;
    assert.equal(terminal?.type, 'response.incomplete');
    assert.deepEqual(terminal?.type === 'response.incomplete' ? terminal.response.output : undefined, []);
  });

  it('legacy and canonical streams preserve an empty tool input as an exact JSON object', async () => {
    const events = [
      { event: 'message_start', body: {
        type: 'message_start',
        message: {
          id: 'msg-empty-tool', type: 'message', role: 'assistant', model: 'claude-sonnet-5',
          content: [], stop_reason: null, stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      } },
      { event: 'content_block_start', body: {
        type: 'content_block_start', index: 0,
        content_block: { type: 'tool_use', id: 'toolu_empty', name: 'noop', input: {} },
      } },
      { event: 'content_block_stop', body: { type: 'content_block_stop', index: 0 } },
      { event: 'message_delta', body: {
        type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: { output_tokens: 1 },
      } },
      { event: 'message_stop', body: { type: 'message_stop' } },
    ] as const;
    let nativeCalls = 0;
    const provider = providerFor(async () => {
      nativeCalls += 1;
      return sseSequence(events);
    });

    const legacy: ChatDelta[] = [];
    for await (const delta of provider.stream!(chatRequest, { signal: new AbortController().signal })) legacy.push(delta);
    const legacyArguments = legacy
      .map((delta) => delta.toolCallDelta?.argumentsChunk ?? '')
      .join('');
    assert.equal(legacyArguments, '{}');
    assert.deepEqual(JSON.parse(legacyArguments), {});

    const canonical: ModelStreamEvent[] = [];
    for await (const event of provider.streamEvents!(canonicalRequest, canonicalContext(provider))) canonical.push(event);
    const done = canonical.find((entry) => entry.event.type === 'response.function_call_arguments.done')?.event;
    assert.equal(done?.type === 'response.function_call_arguments.done' ? done.value : undefined, '{}');
    const completed = canonical.find((entry) => entry.event.type === 'response.completed')?.event;
    const call = completed?.type === 'response.completed'
      ? completed.response.output.find((item) => item.type === 'function_call')
      : undefined;
    assert.equal(call?.type === 'function_call' ? call.arguments : undefined, '{}');
    assert.equal(nativeCalls, 2);
  });

  it('legacy stream completes at message_stop without waiting for the HTTP body to close', async () => {
    const complete = sseSequence([
      { event: 'message_start', body: {
        type: 'message_start',
        message: {
          id: 'msg-held-open', type: 'message', role: 'assistant', model: 'claude-sonnet-5',
          content: [], stop_reason: null, stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      } },
      { event: 'content_block_start', body: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      { event: 'content_block_delta', body: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } } },
      { event: 'content_block_stop', body: { type: 'content_block_stop', index: 0 } },
      { event: 'message_delta', body: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } } },
      { event: 'message_stop', body: { type: 'message_stop' } },
    ]);
    const wire = await complete.text();
    const encoder = new TextEncoder();
    const controller = new AbortController();
    const provider = providerFor(async (_input, init) => new Response(new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(encoder.encode(wire));
        init?.signal?.addEventListener('abort', () => streamController.error(new DOMException('cancelled', 'AbortError')), { once: true });
      },
    }), { headers: { 'content-type': 'text/event-stream' } }));
    const deltas: ChatDelta[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      await Promise.race([
        (async () => {
          for await (const delta of provider.stream!(chatRequest, { signal: controller.signal })) deltas.push(delta);
        })(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error('legacy Anthropic stream waited for HTTP EOF after message_stop'));
          }, 500);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    assert.equal(deltas.some((delta) => delta.text === 'done'), true);
    assert.equal(deltas.some((delta) => delta.finishReason === 'stop'), true);
    assert.equal(deltas.some((delta) => delta.usage?.outputTokens === 1), true);
  });

  it('canonical stream preserves a matched stop sequence on the terminal response', async () => {
    const provider = providerFor(async () => sseSequence([
      { event: 'message_start', body: {
        type: 'message_start',
        message: {
          id: 'msg-stop-sequence', type: 'message', role: 'assistant', model: 'claude-sonnet-5',
          content: [], stop_reason: null, stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      } },
      { event: 'content_block_start', body: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      { event: 'content_block_delta', body: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } } },
      { event: 'content_block_stop', body: { type: 'content_block_stop', index: 0 } },
      { event: 'message_delta', body: {
        type: 'message_delta',
        delta: { stop_reason: 'stop_sequence', stop_sequence: '<END>' },
        usage: { output_tokens: 1 },
      } },
      { event: 'message_stop', body: { type: 'message_stop' } },
    ]));
    const events: ModelStreamEvent[] = [];

    for await (const event of provider.streamEvents!(canonicalRequest, canonicalContext(provider))) events.push(event);

    const terminal = events.find((entry) => entry.event.type === 'response.completed')?.event;
    assert.equal(terminal?.type === 'response.completed'
      ? terminal.response.extensions?.['anthropic.messages']?.['stopSequence']
      : undefined, '<END>');
  });

  it('legacy stream fails closed instead of collapsing pause_turn into stop', async () => {
    const provider = providerFor(async () => sseSequence([
      { event: 'message_start', body: {
        type: 'message_start',
        message: {
          id: 'msg-pause', type: 'message', role: 'assistant', model: 'claude-sonnet-5',
          content: [], stop_reason: null, stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      } },
      { event: 'content_block_start', body: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      { event: 'content_block_stop', body: { type: 'content_block_stop', index: 0 } },
      { event: 'message_delta', body: {
        type: 'message_delta', delta: { stop_reason: 'pause_turn', stop_sequence: null },
        usage: { output_tokens: 1 },
      } },
      { event: 'message_stop', body: { type: 'message_stop' } },
    ]));
    const emitted: ChatDelta[] = [];
    const error = await captureError(async () => {
      for await (const delta of provider.stream!(chatRequest, { signal: new AbortController().signal })) emitted.push(delta);
    });

    assert.equal(error.data.invalidResponse, true);
    assert.equal(emitted.some((delta) => delta.finishReason !== undefined), false);
    assertNoUnsafeMarkers(error);
  });

  it('legacy buffered chat fails closed instead of collapsing pause_turn into stop', async () => {
    const paused = validBufferedResponse();
    paused['stop_reason'] = 'pause_turn';
    const provider = providerFor(async () => jsonResponse(paused));

    const error = await captureError(() => provider.chat(chatRequest, { signal: new AbortController().signal }));

    assert.equal(error.data.invalidResponse, true);
    assertNoUnsafeMarkers(error);
  });
});

describe('Anthropic static header snapshot', () => {
  it('sends and scrubs the headers given at construction, not later mutations', async () => {
    await assertHeaderSnapshotScrubbed(API_KEY, (headers, fetchImpl) => {
      const provider = anthropic({ apiKey: API_KEY, headers, fetch: fetchImpl, maxOutputTokens: REVIEWED_MAX_OUTPUT_TOKENS });
      return () => provider.chat(chatRequest, { signal: new AbortController().signal });
    });
  });
});

describe('Anthropic provider fallback stream lifecycle', () => {
  const marker = {
    type: 'fallback', from: { model: 'claude-fable-5-1' }, to: { model: 'claude-opus-5' },
    trigger: { type: 'refusal', category: null },
  };
  const start = {
    event: 'message_start', body: {
      type: 'message_start', message: {
        id: 'msg_fallback', type: 'message', role: 'assistant', model: 'claude-fable-5-1', content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, output_tokens: 0 },
      },
    },
  };
  const blockStart = { event: 'content_block_start', body: { type: 'content_block_start', index: 0, content_block: marker } };
  const tail = [
    { event: 'content_block_stop', body: { type: 'content_block_stop', index: 0 } },
    { event: 'message_delta', body: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } } },
    { event: 'message_stop', body: { type: 'message_stop' } },
  ];

  it('both actual stream paths accept a balanced marker with their established completion behavior', async () => {
    let nativeCalls = 0;
    const provider = providerFor(async () => {
      nativeCalls += 1;
      return sseSequence([start, blockStart, ...tail]);
    });
    const legacy: ChatDelta[] = [];
    for await (const delta of provider.stream!(chatRequest, { signal: new AbortController().signal })) legacy.push(delta);
    assert.equal(legacy.filter((delta) => delta.finishReason === 'stop').length, 1);
    assert.ok(legacy.every((delta) => delta.assistant === undefined));
    assert.ok(legacy.every((delta) => delta.text === undefined && delta.reasoning === undefined && delta.reasoningSignature === undefined && delta.toolCallDelta === undefined));
    assert.deepEqual(legacy.find((delta) => delta.usage !== undefined)?.usage, { inputTokens: 2, outputTokens: 3, totalTokens: 5 });
    assert.equal(nativeCalls, 1);

    const canonical: ModelStreamEvent[] = [];
    for await (const event of provider.streamEvents!(canonicalRequest, canonicalContext(provider))) canonical.push(event);
    assert.equal(canonical.filter(({ event }) => event.type === 'response.completed').length, 1);
    const completed = canonical.at(-1)?.event;
    assert.ok(completed?.type === 'response.completed');
    assert.equal(completed.response.output.length, 1);
    const item = completed.response.output[0];
    assert.ok(item?.type === 'opaque');
    assert.equal(item.nativeType, 'fallback');
    assert.deepEqual(item.data, marker);
    assert.equal(nativeCalls, 2);
  });

  for (const delta of [
    { type: 'text_delta', text: MALFORMED_MARKER },
    { type: 'thinking_delta', thinking: MALFORMED_MARKER },
    { type: 'signature_delta', signature: MALFORMED_MARKER },
    { type: 'input_json_delta', partial_json: '{}' },
    { type: 'citations_delta', citation: { private: MALFORMED_MARKER } },
  ]) {
    for (const path of ['legacy', 'canonical'] as const) {
      it(`${path} rejects ${delta.type} targeting fallback without emission or a success terminal`, async () => {
        let nativeCalls = 0;
        const provider = providerFor(async () => {
          nativeCalls += 1;
          return sseSequence([start, blockStart, { event: 'content_block_delta', body: { type: 'content_block_delta', index: 0, delta } }, ...tail]);
        });
        const emitted: (ChatDelta | ModelStreamEvent)[] = [];
        const error = await captureError(async () => {
          if (path === 'legacy') {
            for await (const value of provider.stream!(chatRequest, { signal: new AbortController().signal })) emitted.push(value);
          } else {
            for await (const value of provider.streamEvents!(canonicalRequest, canonicalContext(provider))) emitted.push(value);
          }
        });
        assert.equal(error.data.kind, 'Provider');
        assert.equal(error.data.subkind, 'ServerError');
        assert.equal(error.data.invalidResponse, true);
        assertNoUnsafeMarkers(error);
        assert.equal(nativeCalls, 1);
        for (const value of emitted) {
          if ('event' in value) {
            assert.ok(value.event.type === 'response.created' || value.event.type === 'response.output_item.added');
          } else {
            assert.equal(value.text, undefined);
            assert.equal(value.reasoning, undefined);
            assert.equal(value.reasoningSignature, undefined);
            assert.equal(value.toolCallDelta, undefined);
            assert.equal(value.finishReason, undefined);
          }
        }
      });
    }
  }
});

describe('Anthropic provider active-credit rewrite refusal', () => {
  const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;
  for (const method of ['invoke', 'streamEvents', 'countInputTokens'] as const) {
    it(`${method} refuses a credit-matched rewrite before resolving its key or dispatching`, async () => {
      let keyReads = 0;
      let nativeCalls = 0;
      const model = 'claude-haiku-4-5-20251001';
      const token = 'private-credit-sentinel';
      const provider = anthropic({
        messagesWire: reviewedMessagesWire(model), maxOutputTokens: 64_000,
        apiKey: () => { keyReads += 1; return API_KEY; },
        fetch: async () => {
          nativeCalls += 1;
          if (method === 'countInputTokens') return Response.json({ input_tokens: 1 });
          const message = { id: 'msg_credit', type: 'message', role: 'assistant', model, content: [], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
          return method === 'invoke' ? Response.json(message) : sseSequence([
            { event: 'message_start', body: { type: 'message_start', message: { ...message, stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } } },
            { event: 'message_delta', body: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } } },
            { event: 'message_stop', body: { type: 'message_stop' } },
          ]);
        },
      });
      const request = decodeCompiledAnthropicRequest({
        model, stream: method === 'streamEvents', max_tokens: 32_000,
        messages: [{ role: 'user', content: 'private-prompt-sentinel' }],
        thinking: { type: 'adaptive' }, output_config: { effort: 'low' },
        fallback_credit_token: { token, mode: 'best_effort' },
      }, association);
      const permit = issueNativeRequestPreservationPermit(request, association);
      try {
        const context = { ...canonicalContext(provider), nativeRequestPreservationPermit: permit };
        const error = await captureThrown(async () => {
          if (method === 'streamEvents') for await (const event of provider.streamEvents!(request, context)) void event;
          else await provider[method]!(request, context);
        });
        assert.ok(error instanceof FidelityError);
        assert.equal(error.phase, 'request');
        assert.deepEqual(error.issues.map((issue) => issue.path), ['$.thinking', '$.output_config']);
        assert.ok(!error.message.includes(token) && !error.message.includes(model) && !error.message.includes('private-prompt-sentinel'));
        assert.equal(keyReads, 0);
        assert.equal(nativeCalls, 0);
      } finally {
        revokeNativeRequestPreservationPermit(permit);
      }
    });
  }
});

describe('Anthropic provider internal beta usage carriers', () => {
  const selected = {
    iterations: [{ type: 'fallback_message', model: 'claude-opus-5', input_tokens: 40, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }],
    fallback_credit: { status: { type: 'redeemed' } },
  };
  const message = {
    id: 'msg_usage', type: 'message', role: 'assistant', model: 'claude-sonnet-5',
    content: [], stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: 2, output_tokens: 3, ...selected },
  };

  it('invoke retains validated internal usage without adding iteration totals', async () => {
    let nativeCalls = 0;
    const provider = providerFor(async () => {
      nativeCalls += 1;
      return Response.json(message);
    });
    const result = await provider.invoke!(canonicalRequest, canonicalContext(provider));
    assert.equal(nativeCalls, 1);
    assert.deepEqual(result.responses[0]?.extensions?.['anthropic.messages']?.['usage'], { effective: selected });
    assert.deepEqual(result.responses[0]?.usage, { inputTokens: 2, outputTokens: 3, totalTokens: 5 });
  });

  it('streamEvents retains source frame presence and the effective SDK snapshot', async () => {
    let nativeCalls = 0;
    const provider = providerFor(async () => {
      nativeCalls += 1;
      return sseSequence([
        { event: 'message_start', body: { type: 'message_start', message: { ...message, stop_reason: null, usage: { ...message.usage, output_tokens: 0 } } } },
        { event: 'message_delta', body: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3, iterations: null } } },
        { event: 'message_stop', body: { type: 'message_stop' } },
      ]);
    });
    const events: ModelStreamEvent[] = [];
    for await (const event of provider.streamEvents!(canonicalRequest, canonicalContext(provider))) events.push(event);
    assert.equal(nativeCalls, 1);
    const created = events[0]?.event;
    const terminal = events.at(-1)?.event;
    assert.ok(created?.type === 'response.created');
    assert.ok(terminal?.type === 'response.completed');
    assert.deepEqual(created.response.extensions?.['anthropic.messages']?.['usage'], { effective: selected, message_start: selected });
    assert.deepEqual(terminal.response.extensions?.['anthropic.messages']?.['usage'], { effective: selected, message_start: selected, message_delta: { iterations: null } });
    assert.deepEqual(terminal.response.usage, { inputTokens: 2, outputTokens: 3, totalTokens: 5 });
  });
});
