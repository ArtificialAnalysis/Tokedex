import assert from 'node:assert/strict';
import { it } from 'vitest';

import type { CanonicalResponseRequest, ModelStreamEvent } from '@tokedex/core/ir';
import { MAX_BUFFERED_STREAM_BYTES } from './response-store-limits.js';
import { CompletedCallHold, holdsCompletedCalls } from './schema-failure.js';

const MESSAGES = 'anthropic.messages';
const CHAT = 'openai.chat-completions';
const RESPONSES = 'openai.responses';
const GOOGLE = 'google.generate-content';
const request = (fields: Record<string, unknown>): CanonicalResponseRequest => ({ model: 'fixture/model', input: 'hi', ...fields });
const lookup = (strict: boolean) => ({ type: 'function', name: 'lookup', strict });

it('only a schema-bound request on a final-call API, served by a Messages member, is held', () => {
  const strict = request({ tools: [lookup(false), lookup(true)] });
  const nested = request({ tools: [{ type: 'namespace', config: { name: 'places', description: 'Places', tools: [lookup(true)] } }] });
  const schema = request({ text: { format: { type: 'json_schema', name: 'answer', schema: {} } } });
  for (const bound of [strict, nested, schema]) for (const client of [RESPONSES, GOOGLE]) {
    assert.equal(holdsCompletedCalls(client, bound, MESSAGES), true, client);
    for (const wire of [CHAT, RESPONSES, GOOGLE, 'bedrock.converse', undefined]) assert.equal(holdsCompletedCalls(client, bound, wire), false, `${client} ${wire}`);
  }
  for (const client of [CHAT, MESSAGES]) assert.equal(holdsCompletedCalls(client, strict, MESSAGES), false, client);
  for (const free of [request({}), request({ tools: [lookup(false)] }), request({ text: { format: { type: 'json_object' } } })]) {
    assert.equal(holdsCompletedCalls(RESPONSES, free, MESSAGES), false);
  }
});

const event = (type: string, extra: Record<string, unknown> = {}): ModelStreamEvent => ({ responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type, ...extra } }) as unknown as ModelStreamEvent;
const DONE = 'response.function_call_arguments.done';

it('a hold starts at the first completed call, releases in order at a good ending and drops at an error', () => {
  const held = new CompletedCallHold();
  assert.deepEqual(held.next(event('response.output_text.delta'), ['text'], true), ['text']);
  assert.deepEqual(held.next(event(DONE), ['call'], true), []);
  assert.deepEqual(held.next(event('response.output_text.delta'), ['more'], true), []);
  assert.deepEqual(held.next(event('response.completed'), ['end'], true), ['call', 'more', 'end']);

  const broken = new CompletedCallHold();
  assert.deepEqual(broken.next(event('response.custom_tool_call_input.done'), ['call'], true), []);
  assert.deepEqual(broken.next(event('error'), ['failure'], true), ['failure']);

  assert.deepEqual(new CompletedCallHold().next(event(DONE), ['call'], false), ['call']);
});

it('a hold stays within the buffered stream limit', () => {
  const held = new CompletedCallHold();
  const half = 'x'.repeat(MAX_BUFFERED_STREAM_BYTES / 2);
  assert.deepEqual(held.next(event(DONE, { value: half }), ['call'], true), []);
  assert.throws(() => held.next(event(DONE, { value: half }), ['call'], true), /bounded event capacity/u);
});
