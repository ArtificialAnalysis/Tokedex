import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { ProviderError, type CanonicalRequestContext, type ProviderClient } from '@tokedex/core';
import { anthropicContractFixtures } from './contract.fixtures.js';
import { anthropic } from './index.js';

// Canonical streams report each parsed native event for audit capture.

function dataPayloads(body: string): unknown[] {
  return body.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as unknown);
}

function provider(body: string): ProviderClient {
  return anthropic({
    apiKey: 'sk-ant-test',
    fetch: async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  });
}

async function capturedStream(client: ProviderClient, captured: unknown[] = []): Promise<unknown[]> {
  const ctx: CanonicalRequestContext = {
    signal: new AbortController().signal,
    fidelity: { policy: 'strict', providerProfileId: client.profile?.id ?? '', fidelity: 'native', degradations: [] },
    captureRawEvent: (raw) => captured.push(raw),
  };
  for await (const _event of client.streamEvents!({ model: 'claude-3-5-haiku-20241022', input: 'Hi', maxOutputTokens: 16 }, ctx)) void _event;
  return captured;
}

describe('Anthropic native stream capture', () => {

  for (const streaming of [false, true]) it(`preserves ordinary header text while redacting an echoed key (${streaming ? 'streamed' : 'buffered'})`, async (t) => {
    const key = 'SYNTHETIC_ANTHROPIC_KEY_DO_NOT_USE_0123456789';
    const ordinary = 'Send Content-Type: application/json, version 2023-06-01, beta ordinary-beta-fixture.';
    const text = `${ordinary} Credential ${key}`;
    const raw = { ...(anthropicContractFixtures.base.basicNativeResponse as Record<string, unknown>), content: [{ type: 'text', text }] };
    const body = anthropicContractFixtures.streaming!.basicStreamingSseBody.replace('"text":"Hello"', `"text":${JSON.stringify(text)}`);
    const captured: unknown[] = [];
    let reads = 0;
    let fetches = 0;
    const client = anthropic({
      apiKey: () => { reads++; return key; },
      anthropicBeta: ['ordinary-beta-fixture'],
      fetch: async () => { fetches++; return streaming ? new Response(body, { headers: { 'content-type': 'text/event-stream' } }) : Response.json(raw); },
    });
    if (streaming) await capturedStream(client, captured);
    else await client.invoke!({ model: 'fixture-model', input: 'Hi', maxOutputTokens: 16 }, {
      signal: new AbortController().signal,
      fidelity: { policy: 'strict', providerProfileId: client.profile!.id, fidelity: 'native', degradations: [] },
      captureRaw: (value) => captured.push(value),
    });
    await t.annotate(`captured: ${JSON.stringify(captured)}`);
    assert.deepEqual(captured, streaming ? dataPayloads(body.replaceAll(key, '[redacted]')) : [{ ...raw, content: [{ type: 'text', text: `${ordinary} Credential [redacted]` }] }]);
    assert.equal(reads, 1);
    assert.equal(fetches, 1);
  });

  it('never reports an upstream credential error event', async () => {
    const echoed = 'sk-ant-echoed-by-the-provider';
    const [messageStart] = dataPayloads(anthropicContractFixtures.streaming!.basicStreamingSseBody);
    const body = `event: message_start\ndata: ${JSON.stringify(messageStart)}\n\nevent: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: `invalid x-api-key ${echoed}` } })}\n\n`;
    const captured: unknown[] = [];
    await assert.rejects(capturedStream(provider(body), captured), ProviderError);
    assert.deepEqual(captured, [messageStart], 'only the event before the credential error is reported');
    assert.equal(JSON.stringify(captured).includes(echoed), false);
  });
});
