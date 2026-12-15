import assert from 'node:assert/strict';
import { test } from 'vitest';
import { modelShortlist } from './optima-review.js';
import { initialTask, reviewedTask, taskError } from './observability/optima-fields.js';
import { capturedTasks } from './observability/optima-task.js';

test('only the text of each captured user message is eligible for an Optima task', () => {
  const capturedPrompts = (request: unknown) => capturedTasks({ request, status: 'ok', finishReason: 'stop' }).map((task) => task.prompt);
  const messages = [
    { role: 'system', content: 'private instructions' },
    { role: 'user', content: 'first question' },
    { role: 'assistant', content: 'previous answer' },
    { role: 'user', content: [{ type: 'tool_result', content: 'tool reply' }] },
    { role: 'tool', content: 'private result' },
    { type: 'message', role: 'user', content: [
      { type: 'text', text: 'follow up' }, { type: 'input_image', text: 'attachment' },
      { type: 'input_text', text: 'second part' }, { type: 'output_text', text: 'private reply' },
    ] },
    { type: 'function_call_output', role: 'user', content: 'tool result' },
  ];
  assert.deepEqual(capturedPrompts({ input: 'standalone', instructions: 'private' }), ['standalone']);
  for (const request of [{ messages }, { input: messages }]) {
    assert.deepEqual(capturedPrompts(request), ['first question', 'follow up\nsecond part']);
  }
  for (const request of [null, undefined, 'raw', { response: 'answer' }, { messages, input: 'ambiguous' },
    { messages: [null, { content: 'unknown author' }, { role: 'user', content: '\n' }] },
    { input: { prompts: ['batch'] } }, { input: [{ type: 'reasoning', content: 'private' }] }]) {
    assert.deepEqual(capturedPrompts(request), []);
  }
});

test('Optima counts UTF-8 bytes and requires text without silently truncating an edit', () => {
  assert.ok(taskError({ source: 'observability', prompt: ' \t', criteria: 'criteria' }));
  const task = { source: 'observability', prompt: 'OK' } as const;
  assert.equal(taskError({ ...task, prompt: '🐈'.repeat(8_000), criteria: 'ó'.repeat(2_000) }), '');
  assert.match(taskError({ ...task, prompt: '🐈'.repeat(8_001) }), /prompt/);
  assert.match(taskError({ ...task, criteria: 'ó'.repeat(2_001) }), /criteria/);
  assert.match(taskError({ ...task, systemPrompt: '🐈'.repeat(8_001) }), /system prompt/);
  assert.match(taskError({ ...task, answer: 'ó'.repeat(5_001) }), /correct answer/);
  assert.match(taskError({ ...task, answer: '   ' }), /correct answer/);
  assert.match(taskError({ ...task, systemPrompt: 'a\0b' }), /null characters/);
});

test('review starts with the user message alone and uses only the chosen form of grading', () => {
  const draft = initialTask([{ prompt: 'question', systemPrompt: 'private instructions', answer: 'unverified' }]);
  const bare = { source: 'observability', prompt: 'question' };
  assert.deepEqual(reviewedTask(draft), bare);
  const withCriteria = { ...draft, criteria: 'reviewed criteria' };
  assert.deepEqual(reviewedTask(withCriteria), { ...bare, criteria: 'reviewed criteria' });
  assert.deepEqual(reviewedTask({ ...withCriteria, includeAnswer: true, answer: 'verified' }), { ...bare, answer: 'verified' });
});

test('the shortlist sends releases once, preserving separate anonymous entries and no local names', () => {
  const choices = [
    { name: 'local label', releaseSlug: 'fixture-first', effort: 'high' },
    { name: 'private alias', effort: 'private effort' },
    { name: 'same release on another route', releaseSlug: 'fixture-first' },
    { name: 'private endpoint' },
    { name: 'local second', releaseSlug: 'fixture-second' },
  ];
  assert.deepEqual(modelShortlist(choices, new Set())[0]?.model, { releaseSlug: 'fixture-first' });
  assert.deepEqual(modelShortlist(choices, new Set(['fixture-first'])).map((entry) => entry.model), [
    { releaseSlug: 'fixture-first', effort: 'high' }, { releaseSlug: null },
    { releaseSlug: null }, { releaseSlug: 'fixture-second' },
  ]);
});
