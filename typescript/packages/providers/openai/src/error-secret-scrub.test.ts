import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { describe, it } from 'vitest';

import { ProviderError, type CanonicalRequestContext, type ProviderClient } from '@tokedex/core';

import { openai } from './index.js';

// An upstream can echo the credential it was sent in any field of its error.
// Every field of the error a caller or operator can read, every canonical
// event and every raw capture must be free of it. Every value here is invented.
const KEY = 'sk-tokedex-sentinel-000000000000';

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

const echoingError = () => new Response(
  JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}`, code: `bad_key:${KEY}`, type: `auth:${KEY}` } }),
  { status: 401, headers: { 'content-type': 'application/json', 'x-request-id': `req-${KEY}` } },
);

describe('openai error secret scrubbing', () => {
  for (const api of ['chat_completions', 'responses'] as const) {
    it(`scrubs a sent credential from every field of an HTTP error (${api})`, async () => {
      const provider = openai({ apiKey: KEY, api, fetch: async () => echoingError() });
      const captured: unknown[] = [];
      const ctx = context(provider, captured);
      for (const call of [
        () => provider.invoke!({ model: 'gpt-5', input: 'Hi' }, ctx),
        async () => { for await (const _event of provider.streamEvents!({ model: 'gpt-5', input: 'Hi' }, ctx)) void _event; },
      ]) {
        const caught = await call().then(() => undefined, (error: unknown) => error);
        assert.ok(caught instanceof ProviderError);
        assert.equal(caught.data.statusCode, 401);
        assertNoSecret(caught, api);
        assertNoSecret(caught.data, `${api} data`);
      }
      assertNoSecret(captured, 'raw captures');
    });
  }

  it('scrubs a sent credential from a Responses stream error event', async () => {
    const created = { type: 'response.created', sequence_number: 0, response: { id: 'resp_1', object: 'response', created_at: 1, model: 'gpt-5', status: 'in_progress', output: [] } };
    const error = { type: 'error', sequence_number: 1, code: `server_error:${KEY}`, message: `overloaded while holding ${KEY}`, param: null };
    const body = `data: ${JSON.stringify(created)}\n\ndata: ${JSON.stringify(error)}\n\n`;
    const provider = openai({ apiKey: KEY, api: 'responses', fetch: async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }) });
    const captured: unknown[] = [];
    const events: unknown[] = [];
    const caught = await (async () => {
      for await (const event of provider.streamEvents!({ model: 'gpt-5', input: 'Hi' }, context(provider, captured))) events.push(event);
    })().then(() => undefined, (failure: unknown) => failure);
    assert.ok(events.some((event) => (event as { event: { type: string } }).event.type === 'error'), 'the error event reached the stream');
    assertNoSecret(events, 'events');
    assertNoSecret(caught, 'stream failure');
    assertNoSecret(captured, 'raw captures');
  });

  it('scrubs a sent credential from the incomplete details and error of a failed Responses reply', async () => {
    const reply = {
      id: 'resp_1', object: 'response', created_at: 1, model: 'gpt-5', status: 'incomplete', output: [],
      error: { code: 'server_error', message: `failed while holding ${KEY}` },
      incomplete_details: { reason: KEY },
      usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
    };
    const provider = openai({ apiKey: KEY, api: 'responses', fetch: async () => new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } }) });
    const captured: unknown[] = [];
    const result = await provider.invoke!({ model: 'gpt-5', input: 'Hi' }, context(provider, captured)).then((value) => value, (error: unknown) => error);
    assert.ok(!(result instanceof Error), String(result));
    const [response] = (result as { responses: readonly { incompleteDetails?: unknown; error?: { code?: string } }[] }).responses;
    assert.deepEqual(response?.incompleteDetails, { reason: '[redacted]' });
    assert.ok(response?.error !== undefined, 'the error reached the response');
    assertNoSecret(result, 'invocation');
    assertNoSecret(captured, 'raw captures');
  });
});
