import assert from 'node:assert/strict';
import { test } from 'vitest';
import { startNativeUsageObservationV2 as start } from './native-usage-observation-v2.js';

const openai = { input_tokens: 2, output_tokens: 3, total_tokens: 5, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens_details: { reasoning_tokens: 1 } };
const chat = { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 1 } };
const anthropic = { input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const google = { promptTokenCount: 2, candidatesTokenCount: 3, thoughtsTokenCount: 1, totalTokenCount: 6, cachedContentTokenCount: 0 };
const data = (value: unknown) => `data: ${JSON.stringify(value)}\r\n\r\n`;
const cases = [
  { protocol: 'openai.chat-completions', json: { usage: chat }, stream: data({ choices: [], usage: { ...chat, completion_tokens: 1, total_tokens: 3 } }) + data({ choices: [], usage: chat }) + 'data: [DONE]\r\n\r\n', expected: { inputTokens: 2, outputTokens: 3, totalTokens: 5, cachedReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 1 } },
  { protocol: 'openai.responses', json: { usage: openai }, stream: data({ type: 'response.in_progress', response: { usage: { ...openai, output_tokens: 99 } } }) + data({ type: 'response.completed', response: { usage: openai } }), expected: { inputTokens: 2, outputTokens: 3, totalTokens: 5, cachedReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 1 } },
  { protocol: 'anthropic.messages', json: { usage: anthropic }, stream: data({ type: 'message_start', message: { usage: { ...anthropic, output_tokens: 0 } } }) + data({ type: 'message_delta', usage: { output_tokens: 2 } }) + data({ type: 'message_delta', usage: { output_tokens: 3 } }) + data({ type: 'message_stop' }), expected: { inputTokens: 2, outputTokens: 3, cachedReadTokens: 0, cacheCreationInputTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 } },
  { protocol: 'google.generate-content', json: { usageMetadata: google }, stream: data({ usageMetadata: { ...google, candidatesTokenCount: 1, totalTokenCount: 4 } }) + data({ usageMetadata: google, candidates: [{ finishReason: 'STOP' }] }), expected: { inputTokens: 2, outputTokens: 3, reasoningTokens: 1, cachedReadTokens: 0, totalTokens: 6 } },
];

for (const item of cases) for (const streamed of [false, true]) test(`${item.protocol} ${streamed ? 'SSE' : 'JSON'} retains final numeric usage and untouched response bytes`, async () => {
  const text = streamed ? item.stream : JSON.stringify({ ...item.json, arbitraryContent: 'must never be retained' });
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7)); c.close(); } });
  const response = new Response(body, { headers: { 'content-type': streamed ? 'text/event-stream' : 'application/json', 'x-fixture': 'preserved' } });
  const observer = start(response, item.protocol, new AbortController().signal);
  assert.equal(response.bodyUsed, false);
  assert.equal(await response.text(), text);
  const observed = await observer.finish();
  assert.deepEqual(observed, { status: 'complete', reason: 'complete', quantities: item.expected, billingTier: 'not-observed' });
  assert.equal(response.headers.get('x-fixture'), 'preserved');
  assert.equal(await observer.finish(true), observed);
  assert.ok(Object.isFrozen(observed.quantities));
  assert.equal(JSON.stringify(observed).includes('must never'), false);
});

test('missing, malformed and truncated native usage never produces complete billing evidence', async () => {
  for (const [body, type, reason] of [
    ['{}', 'application/json', 'missing-usage'],
    [JSON.stringify({ usage: { input_tokens: -1, output_tokens: 2 } }), 'application/json', 'invalid-usage'],
    [data({ type: 'message_start', message: { usage: anthropic } }), 'text/event-stream', 'incomplete-response'],
    [data({ type: 'message_start', message: { usage: anthropic } }) + data({ type: 'message_stop' }), 'text/event-stream', 'incomplete-response'],
    ['not-json', 'application/json', 'malformed-response'],
  ]) {
    const response = new Response(body, { headers: { 'content-type': type! } });
    const observer = start(response, 'anthropic.messages', new AbortController().signal);
    await response.text();
    const observed = await observer.finish();
    assert.notEqual(observed.status, 'complete');
    assert.equal(observed.reason, reason);
  }
  const response = Response.json({ usage: { input_tokens: 2, output_tokens: 3 } });
  const observer = start(response, 'anthropic.messages', new AbortController().signal);
  await response.text();
  assert.deepEqual((await observer.finish()).quantities, { inputTokens: 2, outputTokens: 3 });
});

test('observation abort and byte limit remain bounded without consuming or modifying the original', async () => {
  const abort = new AbortController();
  const pending = new Response(new ReadableStream<Uint8Array>({ start() {} }), { headers: { 'content-type': 'text/event-stream' } });
  const observer = start(pending, 'anthropic.messages', abort.signal);
  abort.abort();
  assert.equal((await observer.finish(true)).reason, 'observation-aborted');
  void pending.body?.cancel().catch(() => undefined);
  const large = new Response(new Uint8Array(1_048_577));
  const limited = start(large, 'openai.responses', new AbortController().signal);
  assert.equal((await large.arrayBuffer()).byteLength, 1_048_577);
  assert.equal((await limited.finish()).reason, 'observation-limit');
});


test('explicit nonstandard billing tiers remain visible and failed Responses retain terminal usage', async () => {
  for (const terminal of ['response.failed', 'response.incomplete']) {
    const response = new Response(data({ type: terminal, response: { service_tier: 'priority', usage: openai } }), { headers: { 'content-type': 'text/event-stream' } });
    const observer = start(response, 'openai.responses', new AbortController().signal);
    await response.text();
    const result = await observer.finish(true);
    assert.equal(result.status, 'complete');
    assert.equal(result.billingTier, 'unsupported');
    assert.equal(result.quantities.outputTokens, 3);
  }
});

test('Responses observes billing tiers only from terminal SSE events', async () => {
  const nonterminal = data({ type: 'response.created', response: { service_tier: 'auto' } })
    + data({ type: 'response.in_progress', response: { service_tier: 'auto' } });
  for (const [events, billingTier] of [
    [
      nonterminal
        + data({ type: 'response.completed', response: { service_tier: 'default', usage: openai } }),
      'standard',
    ],
    [
      nonterminal
        + data({ type: 'response.completed', response: { service_tier: 'priority', usage: openai } }),
      'unsupported',
    ],
    [
      nonterminal
        + data({ type: 'response.completed', response: { usage: openai } }),
      'not-observed',
    ],
  ] as const) {
    const response = new Response(events, { headers: { 'content-type': 'text/event-stream' } });
    const observer = start(response, 'openai.responses', new AbortController().signal);
    await response.text();
    const result = await observer.finish();
    assert.equal(result.status, 'complete');
    assert.equal(result.billingTier, billingTier);
  }
});


test('nested usage service tiers stay unsupported after a later standard declaration', async () => {
  for (const protocol of ['anthropic.messages', 'openai.responses']) {
    const text = protocol === 'anthropic.messages'
      ? data({ type: 'message_start', message: { usage: { ...anthropic, service_tier: 'priority' } } }) + data({ type: 'message_delta', usage: { output_tokens: 3, service_tier: 'standard' } }) + data({ type: 'message_stop' })
      : data({ type: 'response.completed', response: { service_tier: 'standard', usage: { ...openai, service_tier: 'priority' } } });
    const response = new Response(text, { headers: { 'content-type': 'text/event-stream' } });
    const observer = start(response, protocol, new AbortController().signal);
    await response.text();
    const result = await observer.finish();
    assert.equal(result.status, 'complete');
    assert.equal(result.billingTier, 'unsupported');
  }
});
