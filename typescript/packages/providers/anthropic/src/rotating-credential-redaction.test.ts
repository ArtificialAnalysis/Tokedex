import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { ProviderError, type ChatDelta, type ChatRequest, type RequestContext } from '@tokedex/core';
import { credentialRedactionVector, renderEchoMessage } from '@tokedex/_test-suite';
import { anthropic } from './index.js';

// A rotating resolver must still be read exactly once. Public diagnostics drop
// provider prose entirely, so a reflected credential cannot survive regardless
// of which value a later resolver call might return.
const VECTOR = credentialRedactionVector('anthropic');
const FIRST = VECTOR.firstKey;
const SECOND = VECTOR.secondKey;

const request: ChatRequest = { model: 'claude-haiku-4-5', messages: [{ role: 'user', content: 'Hi' }] };
const context = { signal: new AbortController().signal };

function rotatingResolver(): { resolve: () => string; calls: () => number } {
  const keys = [FIRST, SECOND];
  let calls = 0;
  return {
    resolve: () => keys[Math.min(calls++, keys.length - 1)] as string,
    calls: () => calls,
  };
}

/** A 401 quoting back the credential the request actually presented. */
function echoingUnauthorized(seen: { key?: string | undefined }): typeof fetch {
  return (async (_input: unknown, init?: RequestInit) => {
    seen.key = (init?.headers as Record<string, string> | undefined)?.['x-api-key'];
    return new Response(
      JSON.stringify({
        type: 'error',
        error: { type: 'authentication_error', message: renderEchoMessage(VECTOR, seen.key ?? '') },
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

describe('anthropic drops provider prose that reflects the transmitted credential', () => {
  it('non-stream: a rotating resolver does not leak the transmitted key', async () => {
    const resolver = rotatingResolver();
    const seen: { key?: string | undefined } = {};
    const provider = anthropic({ maxOutputTokens: 4096, apiKey: resolver.resolve, fetch: echoingUnauthorized(seen) });

    const error = await provider.chat(request, context).then(
      () => undefined,
      (e: unknown) => e
    );

    assert.equal(seen.key, FIRST, 'PRECONDITION: the first resolved credential is the one transmitted');
    assert.ok(error instanceof ProviderError);
    assert.equal(error.data.message, 'anthropic: provider request failed');
    assert.equal(error.data.message.includes(FIRST), false);
    assert.equal(resolver.calls(), 1, 'the credential is resolved exactly once per request');
  });

  it('streaming: a rotating resolver does not leak the transmitted key', async () => {
    const resolver = rotatingResolver();
    const seen: { key?: string | undefined } = {};
    const provider = anthropic({ maxOutputTokens: 4096, apiKey: resolver.resolve, fetch: echoingUnauthorized(seen) });
    const stream = (provider as { stream: (r: ChatRequest, c: RequestContext) => AsyncIterable<ChatDelta> }).stream;

    const error = await drain(stream(request, context));

    assert.equal(seen.key, FIRST, 'PRECONDITION: the first resolved credential is the one transmitted');
    assert.ok(error instanceof ProviderError);
    assert.equal(error.data.message, 'anthropic: provider request failed');
    assert.equal(error.data.message.includes(FIRST), false);
    assert.equal(resolver.calls(), 1, 'the credential is resolved exactly once per request');
  });

  it('the ordinary non-rotating resolver is unaffected', async () => {
    const seen: { key?: string | undefined } = {};
    const provider = anthropic({ maxOutputTokens: 4096, apiKey: 'sk-ant-stable-secret', fetch: echoingUnauthorized(seen) });

    const error = await provider.chat(request, context).then(
      () => undefined,
      (e: unknown) => e
    );

    assert.ok(error instanceof ProviderError);
    assert.equal(error.data.message.includes('sk-ant-stable-secret'), false);
    assert.equal(error.data.statusCode, 401);
    assert.equal(error.data.subkind, 'Authentication');
    assert.equal(error.data.providerType, 'authentication_error', 'documented structured type is retained');
  });
});
