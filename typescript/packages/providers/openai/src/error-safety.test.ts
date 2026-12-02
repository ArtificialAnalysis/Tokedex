import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { NetworkError, ProviderError, type ChatRequest, type ProviderClient } from '@tokedex/core';
import type { CanonicalResponseRequest, ModelStreamEvent } from '@tokedex/core/ir';
import { assertHeaderSnapshotScrubbed, assertScrubbedUpstream } from '@tokedex/_test-suite';
import { openai } from './index.js';

const API_KEY = 'sk-error-safety-exact-key';
const HEADER_SECRET = 'custom-header-secret-marker';
const MESSAGE_MARKER = 'arbitrary-provider-message-marker';
const CODE_MARKER = 'arbitrary-provider-code-marker';
const TYPE_MARKER = 'arbitrary-provider-type-marker';
const REQUEST_ID_MARKER = 'arbitrary-request-id-marker';
const URL_MARKER = 'https://provider-secret.invalid/path?token=marker';
const MALFORMED_MARKER = 'attacker-controlled-shape-marker';
const UNSAFE_MARKERS = [
  API_KEY,
  HEADER_SECRET,
  MESSAGE_MARKER,
  CODE_MARKER,
  TYPE_MARKER,
  REQUEST_ID_MARKER,
  URL_MARKER,
  MALFORMED_MARKER,
] as const;

const chatRequest: ChatRequest = {
  model: 'gpt-4o-mini',
  messages: [{ role: 'user', content: 'Hi' }],
};

const canonicalRequest: CanonicalResponseRequest = { model: 'gpt-5', input: 'Hi' };

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: { 'content-type': 'application/json', ...init.headers },
  });
}

function unsafeHttpResponse(): Response {
  return jsonResponse({
    error: {
      message: `${MESSAGE_MARKER} ${API_KEY} ${HEADER_SECRET} ${URL_MARKER}`,
      code: API_KEY,
      type: TYPE_MARKER,
      param: CODE_MARKER,
    },
  }, {
    status: 429,
    headers: {
      'content-type': 'application/json',
      'retry-after': '2',
      'x-request-id': REQUEST_ID_MARKER,
      'x-unrelated': CODE_MARKER,
    },
  });
}

function providerFor(
  fetchImpl: typeof fetch,
  api: 'responses' | 'chat_completions' = 'responses',
): ProviderClient {
  return openai({
    apiKey: API_KEY,
    api,
    headers: { 'X-Custom-Secret': HEADER_SECRET },
    fetch: fetchImpl,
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

function responseWithAbortedStreamRead(): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(new DOMException(`${MESSAGE_MARKER} ${API_KEY} ${URL_MARKER}`, 'AbortError'));
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
}

function structuredMalformedSse(chunks: readonly Record<string, unknown>[]): Response {
  return new Response([
    ...chunks.flatMap((chunk) => [`data: ${JSON.stringify(chunk)}`, '']),
    'data: [DONE]',
    '',
  ].join('\n'), { headers: { 'content-type': 'text/event-stream' } });
}

function validChatChunk(overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: 'chatcmpl-error-safety',
    object: 'chat.completion.chunk',
    model: 'gpt-4o-mini',
    choices: [{ index: 0, delta: {}, finish_reason: null }],
    ...overrides,
  };
}

function assertSafeHttpError(error: ProviderError): void {
  assert.equal(error.data.subkind, 'RateLimit');
  assert.equal(error.data.statusCode, 429);
  assert.equal(error.data.retryAfterMs, 2_000);
  assert.equal(error.data.message, 'openai: provider request failed');
  assert.equal(error.data.clientSafeDetail, 'provider returned HTTP 429');
  assert.equal(error.data.providerCode, undefined);
  assert.equal(error.data.providerType, undefined);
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

describe('OpenAI public error safety', () => {
  const httpOperations = [
    {
      name: 'Chat-lane buffered',
      run: async (provider: ProviderClient) => provider.chat(chatRequest, { signal: new AbortController().signal }),
    },
    {
      name: 'Chat-lane streaming startup',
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
    it(`${operation.name} keeps provider-controlled HTTP error fields on the scrubbed upstream body only`, async () => {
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

  for (const operation of [
    {
      name: 'Chat-lane buffered',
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
      name: 'Chat-lane streaming',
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
      assert.equal(error.data.message, 'openai: streaming response read failed');
      assertNoUnsafeMarkers(error);
      assert.equal(nativeCalls, 1);
    });
  }

  it('canonical Chat streaming reduces provider-controlled body read failures', async () => {
    let nativeCalls = 0;
    const provider = providerFor(async () => {
      nativeCalls += 1;
      return responseWithFailedStreamRead();
    }, 'chat_completions');

    const error = await captureThrown(() => collectStream(provider.streamEvents!(canonicalRequest, canonicalContext(provider))));

    assert.ok(error instanceof NetworkError);
    assert.equal(error.data.subkind, 'Other');
    assert.equal(error.data.cause, undefined);
    assert.equal(error.data.message, 'openai: streaming response read failed');
    assertNoUnsafeMarkers(error);
    assert.equal(nativeCalls, 1);
  });

  it('canonical Chat streaming classifies an aborted body read without provider detail', async () => {
    let nativeCalls = 0;
    const provider = providerFor(async () => {
      nativeCalls += 1;
      return responseWithAbortedStreamRead();
    }, 'chat_completions');

    const error = await captureThrown(() => collectStream(provider.streamEvents!(canonicalRequest, canonicalContext(provider))));

    assert.ok(error instanceof NetworkError);
    assert.equal(error.data.subkind, 'Abort');
    assert.equal(error.data.cause, undefined);
    assert.equal(error.data.message, 'openai: streaming response aborted');
    assertNoUnsafeMarkers(error);
    assert.equal(nativeCalls, 1);
  });

  it('Chat-lane buffered malformed responses do not publish decoder detail', async () => {
    let nativeCalls = 0;
    const provider = providerFor(async () => {
      nativeCalls += 1;
      return jsonResponse({
        id: 'chatcmpl-malformed',
        object: 'chat.completion',
        model: 'gpt-4o-mini',
        choices: [{ index: 0, finish_reason: 'stop', message: MALFORMED_MARKER }],
      });
    });

    const error = await captureError(() => provider.chat(chatRequest, { signal: new AbortController().signal }));

    assert.equal(error.data.invalidResponse, true);
    assert.equal(error.data.message, 'openai: provider returned a malformed canonical response (shape)');
    assert.equal(error.data.clientSafeDetail, 'malformed canonical provider response shape');
    assertNoUnsafeMarkers({ message: error.message, data: error.data });
    assert.equal(nativeCalls, 1);
  });

  it('canonical buffered malformed responses do not publish decoder detail', async () => {
    let nativeCalls = 0;
    const provider = providerFor(async () => {
      nativeCalls += 1;
      return jsonResponse(canonicalResponse({
        status: 'completed',
        output: [{
          type: 'message',
          id: 'msg-malformed',
          role: 'assistant',
          content: [{ type: MALFORMED_MARKER, text: 'x' }],
        }],
      }));
    });

    const error = await captureError(() => provider.invoke!(canonicalRequest, canonicalContext(provider)));

    assert.equal(error.data.invalidResponse, true);
    assert.equal(error.data.message, 'openai: provider returned a malformed canonical response (shape)');
    assert.equal(error.data.clientSafeDetail, 'malformed canonical provider response shape');
    assertNoUnsafeMarkers({ message: error.message, data: error.data });
    assert.equal(nativeCalls, 1);
  });

  it('canonical failed responses retain status while replacing unsafe error fields', async () => {
    let nativeCalls = 0;
    const provider = providerFor(async () => {
      nativeCalls += 1;
      return jsonResponse(canonicalResponse({
        status: 'failed',
        error: { code: API_KEY, message: `${MESSAGE_MARKER} ${URL_MARKER}` },
      }));
    });

    const result = await provider.invoke!(canonicalRequest, canonicalContext(provider));
    const response = result.responses[0];

    assert.equal(response?.status, 'failed');
    assert.deepEqual(response?.error, {
      code: 'provider_error',
      message: 'openai: provider response failed',
    });
    assertNoUnsafeMarkers(result);
    assert.equal(nativeCalls, 1);
  });

  it('canonical error stream events replace unsafe code, message, and param', async () => {
    let nativeCalls = 0;
    const provider = providerFor(async () => {
      nativeCalls += 1;
      return new Response([
        `data: ${JSON.stringify({ type: 'error', sequence_number: 1, code: API_KEY, message: `${MESSAGE_MARKER} ${URL_MARKER}`, param: HEADER_SECRET })}`,
        '',
        'data: [DONE]',
        '',
      ].join('\n'), { headers: { 'content-type': 'text/event-stream' } });
    });

    const events = await collectStream(provider.streamEvents!(canonicalRequest, canonicalContext(provider))) as readonly ModelStreamEvent[];
    const event = events[0]?.event;

    assert.equal(event?.type, 'error');
    if (event?.type !== 'error') assert.fail('expected a canonical error event');
    assert.deepEqual(event.error, {
      code: 'provider_error',
      message: 'openai: provider response failed',
    });
    assertNoUnsafeMarkers(events);
    assert.equal(nativeCalls, 1);
  });

  it('Chat-lane and canonical malformed streams emit no partial output or unsafe detail', async () => {
    const cases = [
      {
        name: 'Chat lane',
        response: new Response(`data: {"id":"${MALFORMED_MARKER}"\n\n`, { headers: { 'content-type': 'text/event-stream' } }),
        run: (provider: ProviderClient) => provider.stream!(chatRequest, { signal: new AbortController().signal }),
      },
      {
        name: 'Chat lane structured malformed tool-call sibling',
        response: structuredMalformedSse([validChatChunk({
          choices: [{
            index: 0,
            delta: { content: MALFORMED_MARKER, tool_calls: [{ index: 'invalid', function: { name: 42 } }] },
            finish_reason: null,
          }],
        })]),
        run: (provider: ProviderClient) => provider.stream!(chatRequest, { signal: new AbortController().signal }),
      },
      {
        name: 'canonical',
        response: new Response([
          `data: ${JSON.stringify({
            type: 'response.completed',
            sequence_number: 1,
            response: canonicalResponse({
              status: 'completed',
              output: [{ type: 'message', id: 'msg-malformed-stream', role: 'assistant', content: [{ type: MALFORMED_MARKER }] }],
            }),
          })}`,
          '',
          'data: [DONE]',
          '',
        ].join('\n'), { headers: { 'content-type': 'text/event-stream' } }),
        run: (provider: ProviderClient) => provider.streamEvents!(canonicalRequest, canonicalContext(provider)),
      },
      {
        name: 'canonical error with malformed param',
        response: new Response([
          `data: ${JSON.stringify({
            type: 'error',
            sequence_number: 1,
            code: CODE_MARKER,
            message: MESSAGE_MARKER,
            param: { unsafe: MALFORMED_MARKER },
          })}`,
          '',
          'data: [DONE]',
          '',
        ].join('\n'), { headers: { 'content-type': 'text/event-stream' } }),
        run: (provider: ProviderClient) => provider.streamEvents!(canonicalRequest, canonicalContext(provider)),
      },
    ] as const;

    for (const testCase of cases) {
      let nativeCalls = 0;
      const provider = providerFor(async () => {
        nativeCalls += 1;
        return testCase.response.clone();
      });
      const emitted: unknown[] = [];
      const error = await captureError(async () => {
        for await (const value of testCase.run(provider)) emitted.push(value);
      });

      assert.equal(emitted.length, 0, `${testCase.name} emitted partial output`);
      assert.equal(error.data.invalidResponse, true);
      assertNoUnsafeMarkers({ message: error.message, data: error.data });
      assert.equal(nativeCalls, 1);
    }
  });
});

describe('OpenAI static header snapshot', () => {
  for (const api of ['responses', 'chat_completions'] as const) {
    it(`${api} sends and scrubs the headers given at construction, not later mutations`, async () => {
      await assertHeaderSnapshotScrubbed(API_KEY, (headers, fetchImpl) => {
        const provider = openai({ apiKey: API_KEY, api, headers, fetch: fetchImpl });
        return () => provider.chat(chatRequest, { signal: new AbortController().signal });
      });
    });
  }
});

describe('OpenAI canonical stream credential events', () => {
  const upstreamSecret = 'sse-upstream-secret-marker';

  function credentialEvent(payload: Record<string, unknown>): Response {
    return new Response(`data: ${JSON.stringify(payload)}\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    });
  }

  for (const testCase of [
    {
      name: 'Chat Completions authentication event',
      api: 'chat_completions' as const,
      payload: { error: { type: 'invalid_request_error', code: 'invalid_api_key', message: upstreamSecret } },
      expected: 'Authentication',
    },
    {
      name: 'Responses permission event',
      api: 'responses' as const,
      payload: { type: 'error', code: 'insufficient_permissions', message: upstreamSecret, param: API_KEY },
      expected: 'PermissionDenied',
    },
  ]) {
    it(`classifies ${testCase.name} without publishing provider prose or fabricating a transport status`, async () => {
      const provider = providerFor(async () => credentialEvent(testCase.payload), testCase.api);
      const error = await captureError(() =>
        collectStream(provider.streamEvents!(canonicalRequest, canonicalContext(provider))),
      );

      assert.equal(error.data.subkind, testCase.expected);
      assert.equal(error.data.statusCode, undefined);
      assert.equal(error.data.message.includes(upstreamSecret), false);
      assert.equal(JSON.stringify(error.data).includes(API_KEY), false);
      assertNoUnsafeMarkers({ message: error.message, data: error.data });
    });
  }

  it('ends a Chat Completions stream on any other error event, with a fixed message and none of its prose', async () => {
    const provider = providerFor(async () => credentialEvent({ error: { message: upstreamSecret, type: 'server_error', code: 503 } }), 'chat_completions');
    const error = await captureError(() =>
      collectStream(provider.streamEvents!(canonicalRequest, canonicalContext(provider))),
    );

    assert.equal(error.data.subkind, 'ServerError');
    assert.equal(error.data.message, 'openai stream: upstream sent an error event');
    assert.equal(error.data.statusCode, undefined);
    assertNoUnsafeMarkers({ message: error.message, data: error.data });
  });
});

function canonicalResponse(overrides: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return {
    id: 'resp-error-safety',
    model: 'gpt-5',
    created_at: 1,
    output: [],
    usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
    ...overrides,
  };
}

describe('OpenAI encrypted reasoning refusal', () => {
  const refusal = (code: string) => async () => jsonResponse({
    error: { type: 'invalid_request_error', code, param: null, message: 'The encrypted content for item rs_fixture could not be verified.' },
  }, { status: 400 });

  // OpenAI and Azure OpenAI each refuse the other's encrypted reasoning items with
  // this 400; the marker lets a Group spanning both retry on the other host.
  it('marks only a Responses 400 invalid_encrypted_content as refused signed state', async () => {
    const responses = providerFor(refusal('invalid_encrypted_content'));
    for (const run of [
      () => responses.invoke!(canonicalRequest, canonicalContext(responses)),
      () => collectStream(responses.streamEvents!(canonicalRequest, canonicalContext(responses))),
    ]) {
      const error = await captureError(run);
      assert.equal(error.data.signedStateRejected, true);
      assert.equal(error.data.subkind, 'BadRequest');
    }
    const other = providerFor(refusal('invalid_value'));
    assert.equal((await captureError(() => other.invoke!(canonicalRequest, canonicalContext(other)))).data.signedStateRejected, undefined);
    const chat = providerFor(refusal('invalid_encrypted_content'), 'chat_completions');
    assert.equal((await captureError(() => chat.chat(chatRequest, { signal: new AbortController().signal }))).data.signedStateRejected, undefined);
  });
});
