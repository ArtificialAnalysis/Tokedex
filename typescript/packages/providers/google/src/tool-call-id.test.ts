import assert from 'node:assert/strict';
import { test } from 'vitest';
import { RouterError } from '@tokedex/core';
import { google } from './index.js';

const request = { model: 'gemini-3.5-flash', messages: [{ role: 'user' as const, content: 'Weather?' }] };
const call = (id?: unknown, extra = {}) => ({ functionCall: { name: 'get_weather', args: {}, ...(id === undefined ? {} : { id }), ...extra }, thoughtSignature: 'SYNTHETIC==' });
const envelope = (parts: unknown[], finished = true) => ({ modelVersion: 'gemini-3.5-flash', candidates: [{ index: 0, content: { role: 'model', parts }, ...(finished ? { finishReason: 'STOP' } : {}) }] });

for (const stream of [false, true]) {
  // Router-named calls get random ids, so an unnamed call can no longer
  // collide with one Gemini named.
  test(`Google ${stream ? 'streamed' : 'buffered'} rejects malformed and ambiguous native tool IDs`, async () => {
    for (const parts of [
      ...['', null, 1, {}, []].map(id => [call(id)]),
      [call('same'), call('same')],
      [call('valid', { partialArgs: [] })],
      [call('valid', { willContinue: false })],
      [call('valid', { unknown: true })],
      [{ ...call('valid'), thoughtSignature: '' }],
      [{ ...call('valid'), thoughtSignature: 1 }],
    ]) {
      let fetches = 0;
      const provider = google({ apiKey: 'synthetic', fetch: async () => {
        fetches += 1;
        return stream
          ? new Response(parts.map((part, index) => `data: ${JSON.stringify(envelope([part], index === parts.length - 1))}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
          : Response.json(envelope(parts));
      } });
      await assert.rejects(async () => {
        const context = { signal: new AbortController().signal };
        if (stream) { for await (const delta of provider.stream(request, context)) void delta; }
        else await provider.chat(request, context);
      }, (error: unknown) => error instanceof RouterError && error.data.kind === 'Provider' && error.data.invalidResponse === true, JSON.stringify(parts));
      assert.equal(fetches, 1);
    }
  });
}

test('Google Chat-lane response retains the opaque function ID', async () => {
  const provider = google({ apiKey: 'synthetic', fetch: async () => Response.json(envelope([call('call_0')])) });
  const response = await provider.chat(request, { signal: new AbortController().signal });
  assert.equal(response.toolCalls[0]?.id, 'call_0');
});
