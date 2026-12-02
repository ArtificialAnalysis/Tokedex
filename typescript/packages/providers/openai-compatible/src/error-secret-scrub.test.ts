import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { describe, it } from 'vitest';

import { ProviderError, type CanonicalRequestContext, type ProviderClient } from '@tokedex/core';

import { openAiCompatible } from './index.js';

// An upstream can echo the credential it was sent in any field of its error,
// not only its prose. Every field of the error a caller or operator can read,
// and every raw capture, must be free of it. Every value here is invented.
const KEY = 'sk-tokedex-sentinel-000000000000';
const HEADER = 'static-header-sentinel-value';

function client(respond: () => Response, captured: unknown[] = []): { provider: ProviderClient; ctx: CanonicalRequestContext } {
  const provider = openAiCompatible({ name: 'fixture-host', baseUrl: 'https://host.test/v1', apiKey: KEY, headers: { 'X-Static': HEADER }, fetch: async () => respond() });
  const ctx: CanonicalRequestContext = {
    signal: new AbortController().signal,
    fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] },
    captureRaw: (raw) => captured.push(raw),
    captureRawEvent: (raw) => captured.push(raw),
  };
  return { provider, ctx };
}

function assertNoSecret(value: unknown, label: string): void {
  const views = [String(JSON.stringify(value)), inspect(value, { depth: null }), String(value)];
  if (value instanceof Error) views.push(value.message, value.stack ?? '');
  for (const view of views) {
    for (const secret of [KEY, HEADER]) assert.equal(view.includes(secret), false, `${label}: ${secret} in ${view}`);
  }
}

const echoingError = () => new Response(
  JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY} (${HEADER})`, code: `bad_key:${KEY}`, type: `auth:${HEADER}` } }),
  { status: 401, headers: { 'content-type': 'application/json', 'x-request-id': `req-${KEY}` } },
);

describe('openai-compatible error secret scrubbing', () => {
  it('scrubs a sent credential from every field of an HTTP error, on chat and canonical calls', async () => {
    const captured: unknown[] = [];
    const { provider, ctx } = client(echoingError, captured);
    const calls = [
      () => provider.chat({ model: 'm', messages: [{ role: 'user', content: 'Hi' }] }, { signal: ctx.signal }),
      () => provider.invoke!({ model: 'm', input: 'Hi' }, ctx),
      async () => { for await (const _event of provider.streamEvents!({ model: 'm', input: 'Hi' }, ctx)) void _event; },
    ];
    for (const [index, call] of calls.entries()) {
      const caught = await call().then(() => undefined, (error: unknown) => error);
      assert.ok(caught instanceof ProviderError, `call ${index}`);
      assertNoSecret(caught, `call ${index}`);
      assertNoSecret(caught.data, `call ${index} data`);
      assert.equal(caught.data.providerCode, 'bad_key:[redacted]');
      assert.equal(caught.data.providerType, 'auth:[redacted]');
      assert.equal(caught.data.requestId, 'req-[redacted]');
    }
    assertNoSecret(captured, 'raw captures');
  });

  it('keeps an upstream code, type and request id that hold no secret', async () => {
    const { provider, ctx } = client(() => new Response(
      JSON.stringify({ error: { message: 'Incorrect API key provided', code: 'invalid_api_key', type: 'invalid_request_error' } }),
      { status: 401, headers: { 'content-type': 'application/json', 'x-request-id': 'req_fixture_0001' } },
    ));
    const caught = await provider.invoke!({ model: 'm', input: 'Hi' }, ctx).then(() => undefined, (error: unknown) => error);
    assert.ok(caught instanceof ProviderError);
    assert.equal(caught.data.providerCode, 'invalid_api_key');
    assert.equal(caught.data.providerType, 'invalid_request_error');
    assert.equal(caught.data.requestId, 'req_fixture_0001');
    assert.equal(caught.data.message, 'Incorrect API key provided');
  });

  it('scrubs a sent credential from the native finish reason a stream reports', async () => {
    const chunks = [
      { id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: 'Hi' }, finish_reason: null }] },
      { id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: `stopped:${KEY}` }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
    ];
    const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`;
    const captured: unknown[] = [];
    const { provider, ctx } = client(() => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }), captured);
    const events: unknown[] = [];
    for await (const event of provider.streamEvents!({ model: 'm', input: 'Hi' }, ctx)) events.push(event);
    assert.ok(JSON.stringify(events).includes('[redacted]'), 'the finish reason reached the events');
    assertNoSecret(events, 'events');
    assertNoSecret(captured, 'raw captures');
  });

  it('removes a short credential wherever a field or header is exactly that credential, and only there', async () => {
    const short = 'abc123';
    const provider = openAiCompatible({ name: 'fixture-host', baseUrl: 'https://host.test/v1', apiKey: short, fetch: async () => new Response(
      JSON.stringify({ error: { message: `rejected key x${short}y`, code: short, type: short, param: 424242 } }),
      { status: 401, headers: { 'content-type': 'application/json', 'x-request-id': short } },
    ) });
    const ctx: CanonicalRequestContext = { signal: new AbortController().signal, fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] } };
    const caught = await provider.invoke!({ model: 'm', input: 'Hi' }, ctx).then(() => undefined, (error: unknown) => error);
    assert.ok(caught instanceof ProviderError);
    assert.equal(caught.data.providerCode, '[redacted]');
    assert.equal(caught.data.providerType, '[redacted]');
    assert.equal(caught.data.requestId, '[redacted]');
    // A short credential inside other text is left alone: removing it there would shred unrelated prose.
    assert.equal(caught.data.message, `rejected key x${short}y`);
  });
});
