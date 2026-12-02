import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import type { ChatRequest } from '@tokedex/core';
import { ProviderError } from '@tokedex/core';

import { anthropic } from './client.js';

// Anthropic reports overload two ways: HTTP 529 on the buffered path, and an
// in-band `event: error` on a stream that already committed HTTP 200. Both
// carry the same `error.type`, so both must classify the same way — and the
// type itself (a closed vocabulary, never the prose beside it) is the one
// detail safe to publish to a caller.

const KEY = 'sk-ant-live-SECRET-0123456789';
const REQUEST: ChatRequest = { model: 'claude-haiku-4-5', messages: [{ role: 'user', content: 'hi' }] };

function sseResponse(records: ReadonlyArray<string>): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const record of records) controller.enqueue(encoder.encode(`${record}\n\n`));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

async function drain(iterable: AsyncIterable<unknown>): Promise<unknown> {
  try {
    for await (const _ of iterable) void _;
  } catch (e) {
    return e;
  }
  return undefined;
}

function providerErrorOf(err: unknown): ProviderError {
  assert.ok(err instanceof ProviderError, `expected a ProviderError, got ${String(err)}`);
  return err;
}

describe('anthropic stream: error event before the first delta', () => {
  test('overloaded_error classifies as ServiceUnavailable and publishes only its type', async () => {
    const provider = anthropic({ maxOutputTokens: 4096,
      apiKey: KEY,
      fetch: async () =>
        sseResponse([
          `event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded ${KEY}"}}`,
        ]),
    });

    const err = providerErrorOf(await drain(provider.stream(REQUEST, { signal: new AbortController().signal })));

    assert.equal(err.data.subkind, 'ServiceUnavailable', 'same subkind the HTTP 529 path produces');
    assert.equal(err.data.providerType, 'overloaded_error');
    assert.equal(err.data.clientSafeDetail, 'provider emitted a terminal stream error');
    assert.equal(err.data.statusCode, undefined, 'HTTP succeeded, so no upstream status is claimed');
    assert.equal(err.data.message, 'anthropic stream: upstream sent an error event');
    assert.equal(JSON.stringify(err.data).includes(KEY), false);
  });

  test('rate_limit_error classifies as RateLimit', async () => {
    const provider = anthropic({ maxOutputTokens: 4096,
      apiKey: KEY,
      fetch: async () =>
        sseResponse(['event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}']),
    });

    const err = providerErrorOf(await drain(provider.stream(REQUEST, { signal: new AbortController().signal })));

    assert.equal(err.data.subkind, 'RateLimit');
    assert.equal(err.data.clientSafeDetail, 'provider emitted a terminal stream error');
  });

  for (const type of ['request_too_large', 'billing_error'] as const) {
    test(`${type} is a caller fault, not a retryable ServerError`, async () => {
      const provider = anthropic({ maxOutputTokens: 4096,
        apiKey: KEY,
        fetch: async () => sseResponse([`event: error\ndata: {"type":"error","error":{"type":"${type}","message":"nope"}}`]),
      });

      const err = providerErrorOf(await drain(provider.stream(REQUEST, { signal: new AbortController().signal })));

      assert.equal(err.data.subkind, 'BadRequest');
      assert.equal(err.data.clientSafeDetail, 'provider emitted a terminal stream error');
    });
  }

  test('a type outside the documented vocabulary stays ServerError with no detail', async () => {
    const provider = anthropic({ maxOutputTokens: 4096,
      apiKey: KEY,
      fetch: async () =>
        sseResponse(['event: error\ndata: {"type":"error","error":{"type":"made_up_error","message":"?"}}']),
    });

    const err = providerErrorOf(await drain(provider.stream(REQUEST, { signal: new AbortController().signal })));

    assert.equal(err.data.subkind, 'ServerError');
    assert.equal(err.data.providerType, undefined, 'legacy stream keeps unknown provider vocabulary internal');
    assert.equal(err.data.clientSafeDetail, 'provider emitted a terminal stream error');
  });
});

describe('anthropic HTTP error bodies', () => {
  test('only reviewed structured types may refine HTTP status using context-like prose', async () => {
    const message = 'max_tokens must be a positive integer';
    for (const [body, expected, providerType] of [
      [message, 'BadRequest', undefined],
      [JSON.stringify({ error: { code: 'synthetic-code', message } }), 'BadRequest', undefined],
      [JSON.stringify({ error: { type: 'synthetic-type', message } }), 'BadRequest', undefined],
      [JSON.stringify({ error: { type: 'invalid_request_error', message: 'prompt is too long' } }), 'ContextWindowExceeded', 'invalid_request_error'],
      [JSON.stringify({ error: { type: 'authentication_error', message } }), 'Authentication', 'authentication_error'],
      [JSON.stringify({ error: { type: 'rate_limit_error', message } }), 'RateLimit', 'rate_limit_error'],
    ] as const) {
      const provider = anthropic({ maxOutputTokens: 4096, apiKey: KEY,
        fetch: async () => new Response(body, { status: 400 }),
      });
      await assert.rejects(provider.chat(REQUEST, { signal: new AbortController().signal }), (error: unknown) => {
        const err = providerErrorOf(error);
        assert.equal(err.data.subkind, expected);
        assert.equal(err.data.providerType, providerType);
        return true;
      });
    }
  });

  test('a 400 with a JSON error body surfaces its type as client-safe detail, never its message', async () => {
    const provider = anthropic({ maxOutputTokens: 4096,
      apiKey: KEY,
      fetch: async () =>
        new Response(
          JSON.stringify({
            type: 'error',
            error: { type: 'invalid_request_error', message: `messages.0.content: field required (key ${KEY})` },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json', 'request-id': 'req_upstream_1' } }
        ),
    });

    let caught: unknown;
    try {
      await provider.chat(REQUEST, { signal: new AbortController().signal });
    } catch (e) {
      caught = e;
    }
    const err = providerErrorOf(caught);

    assert.equal(err.data.statusCode, 400);
    assert.equal(err.data.subkind, 'BadRequest');
    assert.equal(err.data.providerType, 'invalid_request_error');
    assert.equal(err.data.clientSafeDetail, 'provider returned HTTP 400');
    assert.equal(err.data.requestId, undefined, 'provider request IDs are not exposed');
    assert.equal(err.data.message, 'anthropic: provider request failed');
  });

  test('a 529 with an overloaded_error body carries the same detail as the stream path', async () => {
    const provider = anthropic({ maxOutputTokens: 4096,
      apiKey: KEY,
      fetch: async () =>
        new Response(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }), {
          status: 529,
          headers: { 'Content-Type': 'application/json' },
        }),
    });

    let caught: unknown;
    try {
      await provider.chat(REQUEST, { signal: new AbortController().signal });
    } catch (e) {
      caught = e;
    }
    const err = providerErrorOf(caught);

    assert.equal(err.data.statusCode, 529);
    assert.equal(err.data.subkind, 'ServiceUnavailable');
    assert.equal(err.data.clientSafeDetail, 'provider returned HTTP 529');
  });

  test('a non-JSON 400 body yields no detail', async () => {
    const provider = anthropic({ maxOutputTokens: 4096, apiKey: KEY, fetch: async () => new Response('Bad Request', { status: 400 }) });

    let caught: unknown;
    try {
      await provider.chat(REQUEST, { signal: new AbortController().signal });
    } catch (e) {
      caught = e;
    }
    const err = providerErrorOf(caught);

    assert.equal(err.data.subkind, 'BadRequest');
    assert.equal(err.data.providerType, undefined);
    assert.equal(err.data.clientSafeDetail, 'provider returned HTTP 400');
  });
});
