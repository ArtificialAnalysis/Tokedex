import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { ProviderError, type ChatDelta, type ChatRequest, type RequestContext } from '@tokedex/core';
import { credentialRedactionVector, renderEchoMessage } from '@tokedex/_test-suite';
import { openai } from './index.js';

const VECTOR = credentialRedactionVector('openai');
const FIRST = VECTOR.firstKey;
const SECOND = VECTOR.secondKey;

const request: ChatRequest = { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'Hi' }] };
const context = { signal: new AbortController().signal };

/** Returns a different credential on every call — the rotating-token shape. */
function rotatingResolver(): { resolve: () => string; calls: () => number } {
  const keys = [FIRST, SECOND];
  let calls = 0;
  return {
    resolve: () => keys[Math.min(calls++, keys.length - 1)] as string,
    calls: () => calls,
  };
}

/**
 * A 401 whose body quotes back the credential the request actually presented —
 * the real OpenAI behaviour this whole layer exists for.
 */
function echoingUnauthorized(seen: { key?: string | undefined }): typeof fetch {
  return (async (_input: unknown, init?: RequestInit) => {
    const authorization = (init?.headers as Record<string, string> | undefined)?.Authorization;
    seen.key = authorization?.replace(/^Bearer /, '');
    return new Response(
      JSON.stringify({
        error: {
          message: renderEchoMessage(VECTOR, seen.key ?? ''),
          type: 'invalid_request_error',
          code: 'invalid_api_key',
        },
      }),
      { status: 401, headers: { 'Content-Type': 'application/json' } }
    );
  }) as unknown as typeof fetch;
}

async function drain(iterable: AsyncIterable<ChatDelta>): Promise<unknown> {
  try {
    for await (const _ of iterable) void _;
    return undefined;
  } catch (err) {
    return err;
  }
}

describe('openai drops reflected credentials from provider errors', () => {
  it('non-stream: a rotating resolver does not leak the transmitted key', async () => {
    const resolver = rotatingResolver();
    const seen: { key?: string | undefined } = {};
    const provider = openai({ apiKey: resolver.resolve, fetch: echoingUnauthorized(seen) });

    const error = await provider.chat(request, context).then(
      () => undefined,
      (e: unknown) => e
    );

    assert.equal(seen.key, FIRST, 'PRECONDITION: the first resolved credential is the one transmitted');
    assert.ok(error instanceof ProviderError);
    assert.equal(error.data.message, 'openai: provider request failed');
    assert.equal(JSON.stringify(error.data).includes(FIRST), false);
    assert.equal(JSON.stringify(error.data).includes(SECOND), false);
    assert.equal(resolver.calls(), 1, 'the credential is resolved exactly once per request');
  });

  it('streaming: a rotating resolver does not leak the transmitted key', async () => {
    const resolver = rotatingResolver();
    const seen: { key?: string | undefined } = {};
    const provider = openai({ apiKey: resolver.resolve, fetch: echoingUnauthorized(seen) });
    const stream = (provider as { stream: (r: ChatRequest, c: RequestContext) => AsyncIterable<ChatDelta> }).stream;

    const error = await drain(stream(request, context));

    assert.equal(seen.key, FIRST, 'PRECONDITION: the first resolved credential is the one transmitted');
    assert.ok(error instanceof ProviderError);
    assert.equal(error.data.message, 'openai: provider request failed');
    assert.equal(JSON.stringify(error.data).includes(FIRST), false);
    assert.equal(JSON.stringify(error.data).includes(SECOND), false);
    assert.equal(resolver.calls(), 1, 'the credential is resolved exactly once per request');
  });

  it('the ordinary non-rotating resolver is unaffected', async () => {
    const seen: { key?: string | undefined } = {};
    const provider = openai({ apiKey: 'sk-stable-secret', fetch: echoingUnauthorized(seen) });

    const error = await provider.chat(request, context).then(
      () => undefined,
      (e: unknown) => e
    );

    assert.ok(error instanceof ProviderError);
    assert.equal(error.data.message.includes('sk-stable-secret'), false);
    assert.equal(error.data.statusCode, 401);
    assert.equal(error.data.subkind, 'Authentication');
    assert.equal(error.data.providerCode, undefined);
    assert.equal(error.data.providerType, undefined);
  });
});
