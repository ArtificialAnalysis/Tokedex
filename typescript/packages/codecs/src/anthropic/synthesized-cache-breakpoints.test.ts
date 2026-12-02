import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import type { CanonicalResponseRequest, InputItem } from '@tokedex/core/ir';

import { synthesizeAnthropicCacheBreakpoints } from './cache-breakpoints.js';

const mark = { type: 'prompt_cache_breakpoint' } as const;

function request(input: readonly InputItem[], extra: Partial<CanonicalResponseRequest> = {}): CanonicalResponseRequest {
  return { model: 'claude-sonnet-5', input, ...extra };
}

function user(text: string): InputItem {
  return { type: 'message', role: 'user', content: text };
}

function assistant(text: string): InputItem {
  return { type: 'message', role: 'assistant', assistantMessageId: `msg_${text}`, content: [{ type: 'output_text', text, annotations: [] }] };
}

function marks(result: CanonicalResponseRequest): readonly boolean[] {
  return (result.input as readonly InputItem[]).map((item) => JSON.stringify(item).includes('prompt_cache_breakpoint'));
}

describe('synthesizeAnthropicCacheBreakpoints', () => {


  test('marks string instructions as the system block and turns them into a developer item', () => {
    const result = synthesizeAnthropicCacheBreakpoints(request([user('hi')], { instructions: 'sys' }));
    assert.deepEqual(result.instructions, [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'sys', promptCacheBreakpoint: mark }] }]);
    assert.deepEqual(result.input, [user('hi')]);
  });

  test('marks the two user turns before the newest, with a later developer message not splitting a turn', () => {
    const result = synthesizeAnthropicCacheBreakpoints(request([
      user('one'), assistant('a'),
      user('two'), { type: 'message', role: 'developer', content: 'late' }, user('three'), assistant('b'),
      { type: 'function_call_output', callId: 'call_1', output: 'result' }, assistant('c'),
      user('four'),
    ]));
    // "two" and "three" share one wire message, so only "three" is marked.
    // "late" renders in that user turn rather than as system, so it is not
    // the system mark either.
    assert.deepEqual(marks(result), [false, false, false, false, true, false, true, false, false]);
    const input = result.input as readonly InputItem[];
    assert.deepEqual(input[6], { type: 'function_call_output', callId: 'call_1', output: 'result', promptCacheBreakpoint: mark });
  });

  test('never marks an empty text block, and marks the last part of a multi-part turn', () => {
    const image = { type: 'input_image', source: { type: 'url', url: 'https://example.com/a.png' } } as const;
    const result = synthesizeAnthropicCacheBreakpoints(request([
      user(''), assistant('a'),
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'look' }, image] }, assistant('b'),
      user('now'),
    ]));
    const input = result.input as readonly InputItem[];
    assert.deepEqual(input[0], user(''));
    const emptyResult = { type: 'function_call_output', callId: 'call_1', output: '' } as const;
    const withEmptyResult = synthesizeAnthropicCacheBreakpoints(request([user('a'), assistant('b'), emptyResult, assistant('c'), user('d')]));
    assert.deepEqual((withEmptyResult.input as readonly InputItem[])[2], emptyResult);
    assert.deepEqual(input[2], { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'look' }, { ...image, promptCacheBreakpoint: mark }] });
  });

  test('marks the last function tool, skipping tools Anthropic encodes without a breakpoint', () => {
    const result = synthesizeAnthropicCacheBreakpoints(request([user('hi')], {
      tools: [
        { type: 'function', name: 'first', parameters: { type: 'object' } },
        { type: 'function', name: 'second', parameters: { type: 'object' } },
        { type: 'custom', name: 'patch' },
      ],
    }));
    assert.deepEqual(result.tools?.map((tool) => 'promptCacheBreakpoint' in tool), [false, true, false]);
    assert.deepEqual(result.input, [user('hi')]);
  });
});

describe('synthesizeAnthropicCacheBreakpoints: raw top-level cache_control', () => {
  const turns: CanonicalResponseRequest = {
    model: 'claude-sonnet-5',
    instructions: 'Be brief.',
    input: [
      { type: 'message', role: 'user', content: 'first' },
      { type: 'message', role: 'assistant', content: 'one', assistantMessageId: 'a1' },
      { type: 'message', role: 'user', content: 'second' },
    ],
  };



  test('still marks a request whose provider params carry something else', () => {
    const request: CanonicalResponseRequest = { ...turns, providerOptions: { other: { anthropic: { top_k: 5 } } } };
    assert.notEqual(synthesizeAnthropicCacheBreakpoints(request), request);
  });
});
