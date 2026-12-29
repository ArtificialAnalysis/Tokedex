import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { RouterError, type ChatDelta } from '@tokedex/core';
import { anthropic } from './client.js';

const CALL = { type: 'tool_use', id: 'call_fixture', name: 'lookup', input: { key: 'one' } };
const REPLY = { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture-model', stop_reason: 'schema_enforcement_failed', stop_sequence: null, stop_details: null, usage: { input_tokens: 3, output_tokens: 2 } };
const REQUEST = { model: 'fixture-model', messages: [{ role: 'user' as const, content: 'hi' }] };

function streamed(blocks: readonly Record<string, unknown>[]): Response {
  const events = [
    { type: 'message_start', message: { ...REPLY, content: [], stop_reason: null } },
    ...blocks,
    { type: 'message_delta', delta: { stop_reason: REPLY.stop_reason, stop_sequence: null, stop_details: null }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
}

function harness(reply: () => Response) {
  let calls = 0;
  const provider = anthropic({ maxOutputTokens: 64, apiKey: 'fixture-key', fetch: async () => { calls += 1; return reply(); } });
  return { provider, context: { signal: new AbortController().signal }, calls: () => calls };
}

const discarded = (error: unknown): boolean => {
  assert.ok(error instanceof RouterError && error.data.kind === 'Provider');
  // The invalid-response mark is what keeps every route from trying a billed turn again.
  assert.equal(error.data.invalidResponse, true);
  assert.match(error.data.clientSafeDetail ?? '', /schema_enforcement_failed/u);
  return true;
};

describe('a schema failure through the plain Messages adapter', () => {
  it('is a terminal failure that names the reason, with or without a call', async () => {
    for (const content of [[], [CALL]]) {
      const { provider, context, calls } = harness(() => Response.json({ ...REPLY, content }));
      await assert.rejects(provider.chat(REQUEST, context), discarded);
      assert.equal(calls(), 1);
    }
  });

  it('never finishes a stream, whether its call was completed, interrupted or absent', async () => {
    const start = { type: 'content_block_start', index: 0, content_block: { ...CALL, input: {} } };
    const delta = (partial_json: string) => ({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json } });
    for (const blocks of [[], [start, delta('{"key":"one"}'), { type: 'content_block_stop', index: 0 }], [start, delta('{')]]) {
      const { provider, context } = harness(() => streamed(blocks));
      const seen: ChatDelta[] = [];
      await assert.rejects(async () => { for await (const event of provider.stream(REQUEST, context)) seen.push(event); }, discarded);
      assert.ok(seen.every((event) => event.finishReason === undefined));
    }
  });
});
