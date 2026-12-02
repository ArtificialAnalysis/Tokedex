import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { ProviderError, type ChatDelta, type ChatRequest, type RequestContext } from '@tokedex/core';
import { credentialRedactionVector, renderEchoMessage } from '@tokedex/_test-suite';
import { google } from './index.js';

// The adapter resolves exactly once per request. Provider-owned error prose is
// carried only on the operator-facing `upstream` body, scrubbed of the exact
// credential transmitted, so a rotating credential cannot leak through
// redaction timing.
const VECTOR = credentialRedactionVector('google');
assert.equal(VECTOR.messagePolicy, 'fixed-safe-message');
const FIRST = VECTOR.firstKey;
const SECOND = VECTOR.secondKey;

const request: ChatRequest = { model: 'gemini-2.0-flash', messages: [{ role: 'user', content: 'Hi' }] };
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
    seen.key = (init?.headers as Record<string, string> | undefined)?.['x-goog-api-key'];
    return new Response(
      JSON.stringify({
        error: { code: 401, message: renderEchoMessage(VECTOR, seen.key ?? ''), status: 'UNAUTHENTICATED' },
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

describe('google adapter error privacy', () => {
  it('non-stream: a rotating resolver does not leak the transmitted key', async () => {
    const resolver = rotatingResolver();
    const seen: { key?: string | undefined } = {};
    const provider = google({ apiKey: resolver.resolve, fetch: echoingUnauthorized(seen) });

    const error = await provider.chat(request, context).then(
      () => undefined,
      (e: unknown) => e
    );

    assert.equal(seen.key, FIRST, 'PRECONDITION: the first resolved credential is the one transmitted');
    assert.ok(error instanceof ProviderError);
    assert.equal(error.data.message, VECTOR.expectedMessage);
    assert.equal(JSON.stringify(error.data).includes(FIRST), false);
    assert.equal(JSON.stringify(error.data).includes(SECOND), false);
    // The fixed-safe message policy covers every published field; the
    // bystander survives only on the scrubbed upstream body.
    const { upstream, ...published } = error.data;
    assert.equal(JSON.stringify(published).includes(VECTOR.bystander), false);
    assert.equal(upstream?.message, renderEchoMessage(VECTOR, '[redacted]'));
    assert.equal(resolver.calls(), 1, 'the credential is resolved exactly once per request');
  });

  it('streaming: a rotating resolver does not leak the transmitted key', async () => {
    const resolver = rotatingResolver();
    const seen: { key?: string | undefined } = {};
    const provider = google({ apiKey: resolver.resolve, fetch: echoingUnauthorized(seen) });
    const stream = (provider as { stream: (r: ChatRequest, c: RequestContext) => AsyncIterable<ChatDelta> }).stream;

    const error = await drain(stream(request, context));

    assert.equal(seen.key, FIRST, 'PRECONDITION: the first resolved credential is the one transmitted');
    assert.ok(error instanceof ProviderError);
    assert.equal(error.data.message, VECTOR.expectedMessage);
    assert.equal(JSON.stringify(error.data).includes(FIRST), false);
    assert.equal(JSON.stringify(error.data).includes(SECOND), false);
    // The fixed-safe message policy covers every published field; the
    // bystander survives only on the scrubbed upstream body.
    const { upstream, ...published } = error.data;
    assert.equal(JSON.stringify(published).includes(VECTOR.bystander), false);
    assert.equal(upstream?.message, renderEchoMessage(VECTOR, '[redacted]'));
    assert.equal(resolver.calls(), 1, 'the credential is resolved exactly once per request');
  });

  it('the ordinary non-rotating resolver is unaffected', async () => {
    const seen: { key?: string | undefined } = {};
    const provider = google({ apiKey: 'AIza-stable-secret', fetch: echoingUnauthorized(seen) });

    const error = await provider.chat(request, context).then(
      () => undefined,
      (e: unknown) => e
    );

    assert.ok(error instanceof ProviderError);
    assert.equal(error.data.message, VECTOR.expectedMessage);
    assert.equal(error.data.message.includes('AIza-stable-secret'), false);
    assert.equal(error.data.statusCode, 401);
    assert.equal(error.data.subkind, 'Authentication');
  });
});
