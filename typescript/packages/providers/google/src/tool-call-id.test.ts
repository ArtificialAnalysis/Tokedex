import assert from 'node:assert/strict';
import { test } from 'vitest';
import { RouterError } from '@tokedex/core';
import { google } from './index.js';

const request = { model: 'gemini-3.5-flash', messages: [{ role: 'user' as const, content: 'Weather?' }] };
const call = (id?: unknown, extra = {}) => ({ functionCall: { name: 'get_weather', args: {}, ...(id === undefined ? {} : { id }), ...extra }, thoughtSignature: 'SYNTHETIC==' });
const envelope = (parts: unknown[], finished = true) => ({ modelVersion: 'gemini-3.5-flash', candidates: [{ index: 0, content: { role: 'model', parts }, ...(finished ? { finishReason: 'STOP' } : {}) }] });

for (const stream of [false, true]) {
  // Router-named calls get random ids, so an unnamed call cannot collide with
  // one Gemini named.
  test(`Google ${stream ? 'streamed' : 'buffered'} rejects malformed and ambiguous native tool IDs`, async () => {
    for (const parts of [
      ...['', null, 1, {}, []].map(id => [call(id)]),
      [call('same'), call('same')],
      [call('valid', { partialArgs: [] })],
      [call('valid', { willContinue: false })],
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

test('Google serves a call that holds a member nobody has named, and notes where it was', async () => {
  const sent = envelope([call('call_0', { unknown: true })]);
  const provider = google({ apiKey: 'synthetic', fetch: async (input) => (String(input instanceof Request ? input.url : input).includes('streamGenerateContent')
    ? new Response(`data: ${JSON.stringify(sent)}\n\n`, { headers: { 'content-type': 'text/event-stream' } }) : Response.json(sent)) });
  const context = { signal: new AbortController().signal, fidelity: { policy: 'strict' as const, providerProfileId: provider.profile?.id ?? '', fidelity: 'native' as const, degradations: [] } };
  const canonical = { model: request.model, input: 'Weather?' };
  const served = [...(await provider.invoke!(canonical, context)).responses];
  for await (const { event } of provider.streamEvents!(canonical, context)) if (event.type === 'response.completed') served.push(event.response);
  assert.equal(served.length, 2);
  for (const { output, extensions } of served) {
    assert.deepEqual(output.flatMap((item) => (item.type === 'function_call' ? [item.callId] : [])), ['call_0']);
    assert.deepEqual(extensions?.['tokedex.answer'], { unknown_members: ['$.candidates[*].content.parts[*].functionCall.unknown'] });
  }
});
