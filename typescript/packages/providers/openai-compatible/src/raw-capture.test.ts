import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { ProviderError, type CanonicalRequestContext, type ProviderClient } from '@tokedex/core';

import { createCompiledOpenAiCompatibleClient } from './compiled.js';
import { staticRequestAuthorizer } from '@tokedex/core/provider-utils';

// Canonical streams report each parsed native chunk for audit capture.

const CHUNKS = [
  { id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] },
  { id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { content: 'Hi' }, finish_reason: null }] },
  { id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
];

function client(body: string): ProviderClient {
  return createCompiledOpenAiCompatibleClient({
    requestGuard: () => {},
    providerId: 'fixture-host', baseUrl: 'https://host.test', authorize: staticRequestAuthorizer({ type: 'bearer', header: 'Authorization' }, () => 'sk-test'),
    operation: { operationId: 'chat.completions', effectiveBehaviorBindings: [] },
    fetch: async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  });
}

async function captured(provider: ProviderClient): Promise<{ readonly events: unknown[]; readonly error?: unknown }> {
  const events: unknown[] = [];
  const ctx: CanonicalRequestContext = {
    signal: new AbortController().signal,
    fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] },
    captureRawEvent: (raw) => events.push(raw),
  };
  try {
    for await (const _event of provider.streamEvents!({ model: 'm', input: 'Hi' }, ctx)) void _event;
  } catch (error) {
    return { events, error };
  }
  return { events };
}

describe('OpenAI-compatible native stream capture', () => {

  it('never reports an upstream credential error event', async () => {
    const echoed = 'sk-echoed-by-the-host';
    const body = `data: ${JSON.stringify(CHUNKS[0])}\n\ndata: ${JSON.stringify({ error: { type: 'authentication_error', message: `Incorrect API key provided: ${echoed}` } })}\n\n`;
    const { events, error } = await captured(client(body));
    assert.ok(error instanceof ProviderError);
    assert.deepEqual(events, [CHUNKS[0]]);
    assert.equal(JSON.stringify(events).includes(echoed), false);
  });
});

describe('OpenAI-compatible native capture never keeps the credential it sent', () => {
  const echoed = 'sk-test-echoed-credential';
  const echoing = (body: string, contentType: string) => createCompiledOpenAiCompatibleClient({
    requestGuard: () => {},
    providerId: 'fixture-host', baseUrl: 'https://host.test', authorize: staticRequestAuthorizer({ type: 'bearer', header: 'Authorization' }, () => echoed),
    operation: { operationId: 'chat.completions', effectiveBehaviorBindings: [] },
    fetch: async () => new Response(body, { status: 200, headers: { 'content-type': contentType } }),
  });

  it('scrubs a buffered success body that echoes it', async () => {
    const body = JSON.stringify({ ...CHUNKS[0], object: 'chat.completion', service_note: `served with ${echoed}`, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Hi' } }] });
    const kept: unknown[] = [];
    const provider = echoing(body, 'application/json');
    await provider.invoke!({ model: 'm', input: 'Hi' }, {
      signal: new AbortController().signal,
      fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] },
      captureRaw: (raw) => kept.push(raw),
    });
    assert.equal(kept.length, 1);
    assert.equal(JSON.stringify(kept).includes(echoed), false);
    assert.equal((kept[0] as { service_note: string }).service_note, 'served with [redacted]');
  });

  it('scrubs a streamed chunk and a non-authentication error event that echo it', async () => {
    const chunk = { ...CHUNKS[1], service_note: `served with ${echoed}` };
    const failure = { error: { type: 'server_error', message: `overloaded while holding ${echoed}` } };
    const body = `data: ${JSON.stringify(CHUNKS[0])}\n\ndata: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(failure)}\n\n`;
    const { events } = await captured(echoing(body, 'text/event-stream'));
    assert.equal(events.length, 3, 'the error event is captured, scrubbed');
    assert.equal(JSON.stringify(events).includes(echoed), false);
    assert.deepEqual(events[2], { error: { type: 'server_error', message: 'overloaded while holding [redacted]' } });
  });
});
