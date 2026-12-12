import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { CanonicalResponseRequest } from '@tokedex/core/ir';
import { toolOnceChoice } from './tool-once.js';

const request: CanonicalResponseRequest = {
  model: 'fixture',
  input: 'Run a command',
  tools: [{ type: 'function', name: 'shell' }],
};

test('the one-round header preserves explicit choices and leaves tool-free requests alone', () => {
  for (const toolChoice of [
    'none', 'required', { type: 'function', name: 'shell' },
    { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'function', name: 'shell' }] },
  ] as const) {
    assert.equal(toolOnceChoice({ ...request, toolChoice }, 'openai.responses', 'other'), undefined);
  }
  assert.equal(toolOnceChoice({ ...request, tools: [] }, 'openai.chat-completions', 'shell'), undefined);
  assert.equal(toolOnceChoice(request, 'other', 'shell'), undefined);
});

test('a stored continuation or a tool result alone cannot rearm the named function', () => {
  assert.deepEqual(toolOnceChoice({ ...request, conversation: { type: 'new' } }, 'openai.responses', 'shell'),
    { type: 'function', name: 'shell' });
  for (const continuation of [
    { previousResponseId: 'resp_previous' },
    { conversation: { id: 'conversation' } },
    { input: [{ type: 'function_call_output', callId: 'call', output: 'done' }] },
  ] as const) {
    assert.equal(toolOnceChoice({ ...request, ...continuation }, 'openai.responses', 'shell'), 'none');
  }
});

test('the one-round header preserves the Messages parallel tool setting', () => {
  for (const parallelToolCalls of [false, true]) {
    assert.deepEqual(toolOnceChoice({ ...request, parallelToolCalls }, 'anthropic.messages', 'shell'),
      { type: 'tool', name: 'shell', disable_parallel_tool_use: !parallelToolCalls });
  }
});

test.each([false, true])('Messages omits the parallel flag after the tool result with parallelToolCalls=%s', (parallelToolCalls) => {
  assert.deepEqual(toolOnceChoice({
    ...request, parallelToolCalls,
    input: [{ type: 'function_call_output', callId: 'call', output: 'done' }],
  }, 'anthropic.messages', 'shell'), { type: 'none' });
});
