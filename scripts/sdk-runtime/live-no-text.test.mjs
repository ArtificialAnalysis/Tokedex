import assert from 'node:assert/strict';
import { test } from 'vitest';
import { blockTypes, cutOffAtLimit, replySummary } from './live-no-text.mjs';

test('chat reports content across deltas, the finish and trailing usage separately', () => {
  const frames = [
    { choices: [{ delta: { reasoning_content: 'private' } }] },
    { choices: [{ delta: { content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'private' }] }] } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 0 } },
    { choices: [], usage: { total_tokens: 10, completion_tokens_details: { reasoning_tokens: 7 } } },
  ];
  assert.equal(replySummary('openai.chat-completions', frames, 16, ''),
    '(finish=stop limit=16 tokens(input=3 output=0 total=10 reasoning=7) text=empty shape=delta.content:array+thinking+reasoning_content)');
  const missing = { choices: [{ message: { reasoning_content: 'private' }, finish_reason: 'stop' }] };
  assert.match(replySummary('openai.chat-completions', missing, 16, ''), /tokens\(input=\? output=\? total=\?\) text=empty shape=message.content:missing\+reasoning_content/u);
});

test('Responses reports incomplete output and filters private item types and values', () => {
  const response = {
    status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
    output: [{ type: 'reasoning', encrypted_content: 'private' }, { type: 'message', content: [{ type: 'refusal', refusal: 'private' }] }, { type: 'private' }],
    usage: { input_tokens: 8, output_tokens: 12, total_tokens: 20, output_tokens_details: { reasoning_tokens: 12 } },
  };
  for (const reply of [response, [{ type: 'response.incomplete', response }]]) {
    assert.equal(replySummary('openai.responses', reply, 16, ''),
      '(finish=incomplete/max_output_tokens limit=16 tokens(input=8 output=12 total=20 reasoning=12) text=empty shape=output:reasoning+message+refusal+other)');
  }
});

test('Messages reports the stop and final counts across events without disclosing signed thinking', () => {
  const block = { type: 'thinking', thinking: 'private', signature: 'private' };
  const response = { content: [block], stop_reason: 'max_tokens', usage: { input_tokens: 7, output_tokens: 8 } };
  const frames = [
    { type: 'message_start', message: { usage: { input_tokens: 7, output_tokens: 0 } } },
    { type: 'content_block_start', content_block: block },
    { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 8 } },
    { type: 'message_stop' },
  ];
  for (const reply of [response, frames]) {
    assert.equal(replySummary('anthropic.messages', reply, 16, ''),
      '(finish=max_tokens limit=16 tokens(input=7 output=8 total=?) text=empty shape=content:thinking)');
  }
  const opaque = { type: 'redacted_thinking', data: 'private' };
  response.content = [opaque];
  frames[1].content_block = opaque;
  frames[0].message.usage.output_tokens_details = { thinking_tokens: 1 };
  for (const usage of [response.usage, frames[2].usage]) {
    usage.output_tokens = 4180;
    usage.output_tokens_details = { thinking_tokens: 4096 };
  }
  for (const reply of [response, frames]) {
    assert.equal(replySummary('anthropic.messages', reply, 4096, ''),
      '(finish=max_tokens limit=4096 tokens(input=7 output=4180 total=? reasoning=4096) text=empty shape=content:redacted_thinking)');
  }
  delete frames[2].usage.output_tokens_details;
  assert.doesNotMatch(replySummary('anthropic.messages', frames, 4096, ''), /reasoning=/u);
});

test('Google reports the candidate finish and thought tokens without exposing part data', () => {
  const frames = [
    { candidates: [{ content: { parts: [{ thought: true, text: 'private' }, { functionCall: { name: 'private' } }] } }] },
    { candidates: [{ finishReason: 'MAX_TOKENS' }] },
    { usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 0, totalTokenCount: 10, thoughtsTokenCount: 3 } },
  ];
  assert.equal(replySummary('google.generate-content', frames, 16, ''),
    '(finish=MAX_TOKENS limit=16 tokens(input=7 output=0 total=10 reasoning=3) text=empty shape=parts:thought+functionCall)');
});

test('block types keep the order sent in every API format, buffered and streamed, as known labels only', () => {
  const messages = [{ type: 'thinking', thinking: 'private' }, { type: 'text', text: 'private' }, { type: 'thinking', thinking: 'private' }, { type: 'private' }];
  const output = [{ type: 'reasoning' }, { type: 'function_call', name: 'private' }, { type: 'message' }];
  const parts = [{ thought: true, text: 'private' }, { text: 'private' }, { functionCall: { name: 'private' } }, { functionCall: { name: 'private' } }];
  const message = { role: 'assistant', content: 'private', reasoning_content: 'private', tool_calls: [{}], refusal: null, private: 'private' };
  for (const [dialect, buffered, streamed, expected] of [
    ['anthropic.messages', { content: messages }, messages.flatMap((block) => [{ type: 'content_block_start', content_block: block }, { type: 'content_block_stop' }]), ['thinking', 'text', 'thinking', 'other']],
    ['openai.responses', { output }, output.map((item) => ({ type: 'response.output_item.added', item })), ['reasoning', 'function_call', 'message']],
    ['google.generate-content', { candidates: [{ content: { parts } }] },
      [parts[0], ...parts].map((part) => ({ candidates: [{ content: { parts: [part] } }] })), ['thought', 'text', 'functionCall', 'functionCall']],
    ['openai.chat-completions', { choices: [{ message }] },
      ['content', 'content', 'reasoning_content', 'tool_calls', 'tool_calls'].map((key) => ({ choices: [{ delta: { [key]: message[key] } }] })), ['content', 'reasoning_content', 'tool_calls']],
  ]) {
    assert.deepEqual(blockTypes(dialect, [buffered], false), expected, dialect);
    assert.deepEqual(blockTypes(dialect, streamed, true), expected, `${dialect} streamed`);
  }
  const many = blockTypes('anthropic.messages', [{ content: Array.from({ length: 35 }, () => ({ type: 'text' })) }], false);
  assert.deepEqual([many.length, many.at(-1)], [31, '5 more']);
});

test('a reply counts as cut off only when its own API says the output limit stopped it', () => {
  for (const [dialect, reply] of [
    ['openai.chat-completions', (stopped) => ({ choices: [{ message: { content: 'x' }, finish_reason: stopped ? 'length' : 'stop' }] })],
    ['openai.responses', (stopped) => stopped ? { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } : { status: 'completed' }],
    ['anthropic.messages', (stopped) => ({ content: [], stop_reason: stopped ? 'max_tokens' : 'end_turn' })],
    ['google.generate-content', (stopped) => ({ candidates: [{ finishReason: stopped ? 'MAX_TOKENS' : 'STOP' }] })],
  ]) assert.deepEqual([cutOffAtLimit(dialect, reply(true)), cutOffAtLimit(dialect, reply(false))], [true, false], dialect);
  const alias = { choices: [{ finish_reason: 'model_length' }] };
  assert.equal(cutOffAtLimit('openai.chat-completions', alias, 'mistral'), true);
  assert.equal(cutOffAtLimit('openai.chat-completions', alias), false);
  assert.equal(cutOffAtLimit('openai.responses', { status: 'incomplete', incomplete_details: { reason: 'content_filter' } }), false);
});
