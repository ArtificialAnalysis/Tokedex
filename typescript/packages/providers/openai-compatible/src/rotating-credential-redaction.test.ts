import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { ProviderError, type ChatDelta, type ChatRequest, type RequestContext } from '@tokedex/core';
import { credentialRedactionVector, renderEchoMessage } from '@tokedex/_test-suite';
import { openAiCompatible } from './index.js';

// Layer 2 — REDACT THE CREDENTIAL WE ACTUALLY SENT.
//
// `redactSecret` removes an EXACT value, so layer 2 is only sound if the value
// handed to it is the string that went out on the wire. The client used to
// resolve the credential once for the request headers and then call the
// resolver a SECOND time on the error path (both the non-stream and the stream
// error site). With a rotating or side-effecting resolver — a short-lived
// AA-minted token, a Vault lease, a secret manager that mints on read, exactly
// the shapes `ApiKeyResolver` exists to support — key A is transmitted and key
// B is scrubbed, so the upstream's quoted-back key A survives in plaintext on
// the error object.
//
// See the sibling file in packages/providers/openai for the full note; the two
// are the same defect and the same fix (resolve once, carry the value).

// Shared wire data + the byte-exact expected redacted message — the same rows
// the Rust and Python harnesses consume (conformance/vectors/credential-redaction.json).
// The conformance key for this provider family is "local-llm".
const VECTOR = credentialRedactionVector('local-llm');
const FIRST = VECTOR.firstKey;
const SECOND = VECTOR.secondKey;

const request: ChatRequest = { model: 'some-model', messages: [{ role: 'user', content: 'Hi' }] };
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

function provider(apiKey: string | (() => string), seen: { key?: string | undefined }) {
  return openAiCompatible({
    name: 'compat',
    baseUrl: 'https://upstream.invalid',
    apiKey,
    fetch: echoingUnauthorized(seen),
  });
}

async function drain(iterable: AsyncIterable<ChatDelta>): Promise<unknown> {
  try {
    for await (const _ of iterable) void _;
    return undefined;
  } catch (err) {
    return err;
  }
}

describe('openAiCompatible redacts the credential it actually transmitted', () => {
  it('non-stream: a rotating resolver does not leak the transmitted key', async () => {
    const resolver = rotatingResolver();
    const seen: { key?: string | undefined } = {};
    const client = provider(resolver.resolve, seen);

    const error = await client.chat(request, context).then(
      () => undefined,
      (e: unknown) => e
    );

    assert.equal(seen.key, FIRST, 'PRECONDITION: the first resolved credential is the one transmitted');
    assert.ok(error instanceof ProviderError);
    // Byte-exact vector pin: [redacted] where the key was, GUARD SHAPE 2
    // bystander surviving, no trace of either resolved key.
    assert.equal(error.data.message, VECTOR.expectedMessage);
    assert.equal(resolver.calls(), 1, 'the credential is resolved exactly once per request');
  });

  it('streaming: a rotating resolver does not leak the transmitted key', async () => {
    const resolver = rotatingResolver();
    const seen: { key?: string | undefined } = {};
    const client = provider(resolver.resolve, seen);
    const stream = (client as { stream: (r: ChatRequest, c: RequestContext) => AsyncIterable<ChatDelta> }).stream;

    const error = await drain(stream(request, context));

    assert.equal(seen.key, FIRST, 'PRECONDITION: the first resolved credential is the one transmitted');
    assert.ok(error instanceof ProviderError);
    // Byte-exact vector pin: [redacted] where the key was, GUARD SHAPE 2
    // bystander surviving, no trace of either resolved key.
    assert.equal(error.data.message, VECTOR.expectedMessage);
    assert.equal(resolver.calls(), 1, 'the credential is resolved exactly once per request');
  });

  it('the ordinary non-rotating resolver is unaffected', async () => {
    const seen: { key?: string | undefined } = {};
    const client = provider('sk-compat-stable-secret', seen);

    const error = await client.chat(request, context).then(
      () => undefined,
      (e: unknown) => e
    );

    assert.ok(error instanceof ProviderError);
    assert.equal(error.data.message.includes('sk-compat-stable-secret'), false);
    assert.equal(error.data.statusCode, 401);
    assert.equal(error.data.subkind, 'Authentication');
    assert.equal(error.data.providerCode, 'invalid_api_key', 'structured upstream fields are untouched');
  });

  it('an unauthenticated (no-apiKey) client still builds an error — nothing to redact', async () => {
    // `resolveApiKey` returns `string | undefined` here; the fix must carry the
    // `undefined` through unchanged rather than assume a string.
    const seen: { key?: string | undefined } = {};
    const client = openAiCompatible({
      name: 'compat',
      baseUrl: 'https://upstream.invalid',
      fetch: echoingUnauthorized(seen),
    });

    const error = await client.chat(request, context).then(
      () => undefined,
      (e: unknown) => e
    );

    assert.equal(seen.key, undefined, 'PRECONDITION: no Authorization header was sent');
    assert.ok(error instanceof ProviderError);
    assert.equal(error.data.statusCode, 401);
    assert.match(error.data.message, /Incorrect API key provided/, 'upstream prose is kept when we hold no secret');
  });
});
