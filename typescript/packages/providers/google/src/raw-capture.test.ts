import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { ProviderError, type CanonicalRequestContext, type ProviderClient } from '@tokedex/core';
import { createCompiledGoogleClient, google } from './index.js';
import { staticRequestAuthorizer } from '@tokedex/core/provider-utils';

// Canonical streams report each parsed native event for audit capture.

const FRAMES = [
  { responseId: 'native-stream', modelVersion: 'gemini-2.0-flash', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hello ' }] } }] },
  { responseId: 'native-stream', modelVersion: 'gemini-2.0-flash', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'stream.' }] }, finishReason: 'STOP', safetyRatings: [] }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 2, totalTokenCount: 4 } },
];

function streamFetch(body: string): typeof fetch {
  return async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

async function capturedStream(client: ProviderClient, captured: unknown[] = []): Promise<unknown[]> {
  const ctx: CanonicalRequestContext = {
    signal: new AbortController().signal,
    fidelity: { policy: 'strict', providerProfileId: client.profile?.id ?? '', fidelity: 'native', degradations: [] },
    captureRawEvent: (raw) => captured.push(raw),
  };
  for await (const _event of client.streamEvents!({ model: 'gemini-2.0-flash', input: 'Hi' }, ctx)) void _event;
  return captured;
}

describe('Google native stream capture', () => {
  it('reports every parsed generateContent frame in order, on the compiled client too', async () => {
    const body = FRAMES.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('');
    assert.deepEqual(await capturedStream(google({ apiKey: 'g-test', fetch: streamFetch(body) })), FRAMES);
    const compiled = createCompiledGoogleClient('google.generate-content.request.v2', { authorize: staticRequestAuthorizer({ type: 'api-key', header: 'x-goog-api-key' }, () => 'g-test'), fetch: streamFetch(body) }, () => {});
    assert.deepEqual(await capturedStream(compiled), FRAMES);
  });

  it('never reports an upstream error frame', async () => {
    const echoed = 'g-echoed-by-the-provider';
    const body = `data: ${JSON.stringify(FRAMES[0])}\n\ndata: ${JSON.stringify({ error: { code: 401, status: 'UNAUTHENTICATED', message: `API key not valid: ${echoed}` } })}\n\n`;
    for (const [label, client] of [
      ['google', google({ apiKey: 'g-test', fetch: streamFetch(body) })],
      ['compiled', createCompiledGoogleClient('google.generate-content.request.v2', { authorize: staticRequestAuthorizer({ type: 'api-key', header: 'x-goog-api-key' }, () => 'g-test'), fetch: streamFetch(body) }, () => {})],
    ] as const) {
      const captured: unknown[] = [];
      await assert.rejects(capturedStream(client, captured), ProviderError, label);
      assert.deepEqual(captured, [FRAMES[0]], `${label}: only the frame before the error is reported`);
      assert.equal(JSON.stringify(captured).includes(echoed), false, label);
    }
  });
});
