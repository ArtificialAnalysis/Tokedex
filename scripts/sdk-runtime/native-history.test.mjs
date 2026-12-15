import assert from 'node:assert/strict';
import { test } from 'vitest';
import { nativeCallId, nativeCallIds, substituteNativeCallId } from './native-history.mjs';

test('Responses uses the tool call IDs once each, separate from output item IDs', () => {
  const output = [
    { type: 'custom_tool_call', id: 'item-1', call_id: 'custom' },
    { type: 'function_call', id: 'item-2', call_id: 'function' },
  ];
  assert.deepEqual(nativeCallIds('native.responses.create', { output }), ['custom', 'function']);
  assert.deepEqual(nativeCallIds('native.responses.stream', [
    ...output.map((item) => ({ type: 'response.output_item.added', item })),
    { type: 'response.completed', response: { output } },
  ]), ['custom', 'function']);
});

test('native function IDs come from buffered messages or stream starts', () => {
  assert.equal(nativeCallId('native.chat.completions.create', { choices: [{ message: { tool_calls: [{ id: 'chat-call' }] } }] }), 'chat-call');
  assert.equal(nativeCallId('native.chat.completions.stream', [{ choices: [{ delta: { content: '' } }] }, { choices: [{ delta: { tool_calls: [{ id: 'chat-call' }] } }] }]), 'chat-call');
  assert.equal(nativeCallId('native.messages.create', { content: [{ type: 'text', text: '' }, { type: 'tool_use', id: 'message-call' }] }), 'message-call');
  assert.equal(nativeCallId('native.messages.stream', [{ type: 'message_start' }, { type: 'content_block_start', content_block: { type: 'tool_use', id: 'message-call' } }]), 'message-call');
});

test('native ID substitution preserves authored history and refuses missing prior IDs', () => {
  const input = { messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: '$nativeCallId', input: { key: 'value' } }] }] };
  assert.equal(substituteNativeCallId(input, 'public-call').messages[0].content[0].id, 'public-call');
  assert.equal(input.messages[0].content[0].id, '$nativeCallId');
  assert.throws(() => substituteNativeCallId(input, undefined), /preceding tool call/);
});
