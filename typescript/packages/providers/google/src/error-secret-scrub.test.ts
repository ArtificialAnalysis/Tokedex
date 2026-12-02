import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { describe, it } from 'vitest';

import { ProviderError, type CanonicalRequestContext, type ProviderClient } from '@tokedex/core';

import { google } from './index.js';

// An upstream can echo the credential it was sent in any field of its error.
// Every field of the error a caller or operator can read, every canonical
// event and every raw capture must be free of it. Every value here is invented.
const KEY = 'sk-tokedex-sentinel-000000000000';
const MODEL = 'gemini-2.0-flash';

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

describe('google error secret scrubbing', () => {
  it('scrubs a sent credential echoed in any field of an HTTP error, keeping a status that holds none', async () => {
    const respond = () => new Response(
      JSON.stringify({ error: { code: 400, status: `INVALID_ARGUMENT:${KEY}`, message: `API key not valid: ${KEY}`, details: [{ reason: `API_KEY_INVALID ${KEY}` }] } }),
      { status: 400, headers: { 'content-type': 'application/json', 'x-request-id': `req-${KEY}` } },
    );
    const provider = google({ apiKey: KEY, fetch: async () => respond() });
    const captured: unknown[] = [];
    const ctx = context(provider, captured);
    for (const call of [
      () => provider.invoke!({ model: MODEL, input: 'Hi' }, ctx),
      async () => { for await (const _event of provider.streamEvents!({ model: MODEL, input: 'Hi' }, ctx)) void _event; },
      () => provider.chat({ model: MODEL, messages: [{ role: 'user', content: 'Hi' }] }, { signal: ctx.signal }),
    ]) {
      const caught = await call().then(() => undefined, (error: unknown) => error);
      assert.ok(caught instanceof ProviderError);
      assertNoSecret(caught, 'error');
      assertNoSecret(caught.data, 'error data');
    }
    assertNoSecret(captured, 'raw captures');
    const plain = google({ apiKey: KEY, fetch: async () => new Response(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'quota' } }), { status: 429, headers: { 'content-type': 'application/json' } }) });
    const limited = await plain.invoke!({ model: MODEL, input: 'Hi' }, context(plain, [])).then(() => undefined, (error: unknown) => error);
    assert.ok(limited instanceof ProviderError);
    assert.equal(limited.data.providerType, 'RESOURCE_EXHAUSTED');
  });

  it('scrubs a sent credential from the native finish reason a response reports', async () => {
    const frame = { responseId: 'r', modelVersion: MODEL, candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hi' }] }, finishReason: `HALTED_${KEY}` }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
    const captured: unknown[] = [];
    const invoked = google({ apiKey: KEY, fetch: async () => new Response(JSON.stringify(frame), { status: 200, headers: { 'content-type': 'application/json' } }) });
    const result = await invoked.invoke!({ model: MODEL, input: 'Hi' }, context(invoked, captured)).then((value) => value, (error: unknown) => error);
    assertNoSecret(result, 'invocation');
    const streamed = google({ apiKey: KEY, fetch: async () => new Response(`data: ${JSON.stringify(frame)}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } }) });
    const events: unknown[] = [];
    const caught = await (async () => {
      for await (const event of streamed.streamEvents!({ model: MODEL, input: 'Hi' }, context(streamed, captured))) events.push(event);
    })().then(() => undefined, (failure: unknown) => failure);
    assertNoSecret(events, 'events');
    assertNoSecret(caught, 'stream failure');
    assertNoSecret(captured, 'raw captures');
  });
});
