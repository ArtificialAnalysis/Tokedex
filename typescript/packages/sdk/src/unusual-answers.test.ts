import assert from 'node:assert/strict';
import { it } from 'vitest';

import { Router, type FidelityDecision } from './index.js';
import { loadAuthority } from './parity.fixtures.js';

/** A streamed Gemini answer has no field for a report, so the observer is the only place that says so. */
it('tells the observer what was unusual about an answer, buffered and streamed', async () => {
  const answer = { responseId: 'google_fixture', modelVersion: 'fixture', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hi.' }] }, finishReason: 'STOP' }] };
  const router = new Router({
    authority: loadAuthority('native'), credentials: () => 'obvious-offline-fixture-key',
    fetch: async (input) => new URL(input instanceof Request ? input.url : input).pathname.endsWith(':streamGenerateContent')
      ? new Response(`data: ${JSON.stringify(answer)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
      : Response.json(answer),
  });
  const body = { model: 'fixture-gemini', contents: [{ role: 'user' as const, parts: [{ text: 'Hi' }] }] };
  for (const streamed of [false, true]) {
    const told: string[] = [];
    const options = { onResponseProjectionReport: (report: { readonly degradations: readonly { readonly code: string }[] }) => { told.push(...report.degradations.map(({ code }) => code)); } };
    if (streamed) for await (const _ of router.generateContent.stream(body, options)) { /* read to the end */ }
    else await router.generateContent.create(body, options);
    assert.deepEqual(told, ['provider.degradation.answer.usage_unknown'], String(streamed));
  }
});

it('tells the observer of a note on a buffered answer, and leaves a stream to carry its own', async () => {
  const message = { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture', content: [{ type: 'text', text: 'Hi.', x_new_member: true }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 2 } };
  const events = [
    { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', x_new_member: true } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi.' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ];
  const router = new Router({
    authority: loadAuthority('native'), credentials: { ANTHROPIC_API_KEY: 'obvious-offline-fixture-key' },
    fetch: async (_input, init) => (JSON.parse(String(init?.body)) as { readonly stream?: boolean }).stream
      ? new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
      : Response.json(message),
  });
  const body = { model: 'fixture-messages', max_tokens: 16, messages: [{ role: 'user' as const, content: 'Hi' }] };
  const reports: unknown[] = [];
  const options = { onResponseProjectionReport: ({ fidelity, degradations, issues }: FidelityDecision) => { reports.push([fidelity, degradations, issues?.map(({ code }) => code)]); } };
  await router.messages.create(body, options);
  assert.deepEqual(reports, [['native', [], ['provider.answer.unknown_members']]]);
  const received: unknown[] = [];
  for await (const event of router.messages.stream(body, options)) received.push(event);
  assert.equal(reports.length, 1);
  assert.match(JSON.stringify(received), /provider\.answer\.unknown_members/u);
});
