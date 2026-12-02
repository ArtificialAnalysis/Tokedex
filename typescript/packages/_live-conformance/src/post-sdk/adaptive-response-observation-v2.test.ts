import assert from 'node:assert/strict';
import { test } from 'vitest';
import { observeAdaptiveNativeReasoningV2 } from './adaptive-response-observation-v2.js';

test('bounded native reasoning inspection retains only presence and leaves original response intact', async () => {
  for (const [body, expected] of [
    [{ content: [{ type: 'thinking', thinking: 'synthetic-private', signature: 'synthetic-secret' }] }, true],
    [{ content: [{ type: 'redacted_thinking', data: 'synthetic-private' }] }, true],
    [{ content: [{ type: 'text', text: 'synthetic-private' }] }, false],
    [{ content: [] }, false],
    [{ content: [null] }, 'not-observed'],
    [{ content: [{}] }, 'not-observed'],
    [{}, 'not-observed'],
  ] as const) {
    const response = Response.json(body);
    assert.equal(await observeAdaptiveNativeReasoningV2(response, new AbortController().signal), expected);
    assert.deepEqual(await response.json(), body);
  }
});

test('native reasoning inspection fails closed on malformed, oversized, unavailable and aborted bodies', async () => {
  for (const response of [new Response('{'), new Response('x'.repeat(1_048_577)), new Response(null), new Response('{}', { status: 500 })]) {
    assert.equal(await observeAdaptiveNativeReasoningV2(response, new AbortController().signal), 'not-observed');
    await response.text();
  }
  const consumed = new Response('{}'); await consumed.text();
  assert.equal(await observeAdaptiveNativeReasoningV2(consumed, new AbortController().signal), 'not-observed');
  const abort = new AbortController(); abort.abort();
  const response = Response.json({ content: [{ type: 'thinking' }] });
  assert.equal(await observeAdaptiveNativeReasoningV2(response, abort.signal), 'not-observed');
  assert.deepEqual(await response.json(), { content: [{ type: 'thinking' }] });
  const lateAbort = new AbortController();
  const stalled = new Response(new ReadableStream({ start() { queueMicrotask(() => lateAbort.abort()); } }));
  assert.equal(await observeAdaptiveNativeReasoningV2(stalled, lateAbort.signal), 'not-observed');
});
