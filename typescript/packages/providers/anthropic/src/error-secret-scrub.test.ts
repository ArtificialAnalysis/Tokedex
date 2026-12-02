import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { describe, it } from 'vitest';

import { ProviderError, type CanonicalRequestContext, type ProviderClient } from '@tokedex/core';

import { anthropic } from './index.js';

// An upstream can echo the credential it was sent in any field of its error.
// Every field of the error a caller or operator can read, every canonical
// event and every raw capture must be free of it. Every value here is invented.
const KEY = 'sk-tokedex-sentinel-000000000000';
const MODEL = 'claude-haiku-4-5';

function context(provider: ProviderClient, captured: unknown[]): CanonicalRequestContext {
  return {
    signal: new AbortController().signal,
    fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] },
    captureRaw: (raw) => captured.push(raw),
    captureRawEvent: (raw) => captured.push(raw),
  };
}

function assertNoSecret(value: unknown, label: string): void {
  const views = [String(JSON.stringify(value)), inspect(value, { depth: null }), String(value)];
  if (value instanceof Error) views.push(value.message, value.stack ?? '');
  for (const view of views) assert.equal(view.includes(KEY), false, `${label}: ${view}`);
}

describe('anthropic error secret scrubbing', () => {
  it('scrubs a sent credential echoed in any field of an HTTP error', async () => {
    const respond = () => new Response(
      JSON.stringify({ type: 'error', error: { type: `auth:${KEY}`, message: `invalid x-api-key ${KEY}` }, request_id: `req-${KEY}` }),
      { status: 401, headers: { 'content-type': 'application/json', 'request-id': `req-${KEY}` } },
    );
    const provider = anthropic({ maxOutputTokens: 64, apiKey: KEY, fetch: async () => respond() });
    const captured: unknown[] = [];
    const ctx = context(provider, captured);
    for (const call of [
      () => provider.invoke!({ model: MODEL, input: 'Hi' }, ctx),
      async () => { for await (const _event of provider.streamEvents!({ model: MODEL, input: 'Hi' }, ctx)) void _event; },
      () => provider.chat({ model: MODEL, messages: [{ role: 'user', content: 'Hi' }] }, { signal: ctx.signal }),
    ]) {
      const caught = await call().then(() => undefined, (error: unknown) => error);
      assert.ok(caught instanceof ProviderError);
      assert.equal(caught.data.statusCode, 401);
      assertNoSecret(caught, 'error');
      assertNoSecret(caught.data, 'error data');
    }
    assertNoSecret(captured, 'raw captures');
  });

  it('keeps a documented error type, which holds no secret', async () => {
    const provider = anthropic({ maxOutputTokens: 64, apiKey: KEY, fetch: async () => new Response(
      JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }),
      { status: 401, headers: { 'content-type': 'application/json' } },
    ) });
    const caught = await provider.invoke!({ model: MODEL, input: 'Hi' }, context(provider, [])).then(() => undefined, (error: unknown) => error);
    assert.ok(caught instanceof ProviderError);
    assert.equal(caught.data.providerType, 'authentication_error');
  });

  it('scrubs a sent credential from a stream error event', async () => {
    const body =
      'event: message_start\n' +
      `data: ${JSON.stringify({ type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n` +
      'event: error\n' +
      `data: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: `overloaded while holding ${KEY}` } })}\n\n`;
    const provider = anthropic({ maxOutputTokens: 64, apiKey: KEY, fetch: async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }) });
    const captured: unknown[] = [];
    const events: unknown[] = [];
    const caught = await (async () => {
      for await (const event of provider.streamEvents!({ model: MODEL, input: 'Hi' }, context(provider, captured))) events.push(event);
    })().then(() => undefined, (failure: unknown) => failure);
    assertNoSecret(events, 'events');
    assertNoSecret(caught, 'stream failure');
    assertNoSecret(captured, 'raw captures');
  });
});
