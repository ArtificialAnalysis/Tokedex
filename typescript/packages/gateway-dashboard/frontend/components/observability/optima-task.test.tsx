import assert from 'node:assert/strict';
import { test } from 'vitest';
import { capturedModel, capturedTasks } from './optima-task.js';

const question = { type: 'message', role: 'user', content: 'Can I export this?' };
const reply = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Use Export.' }] };
const completed = { status: 'ok', finishReason: 'stop' };

test('Optima pairs system text and the final answer with the corresponding captured user turn', () => {
  const request = {
    instructions: [
      { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'Be concise.' }] },
      { type: 'message', role: 'developer', content: 'private' },
    ],
    input: [
      { role: 'user', content: 'What is a board?' },
      { role: 'assistant', content: 'previous reply' },
      { role: 'system', content: 'Use the help centre.' },
      question,
    ],
  };
  const output = [
    { type: 'reasoning', content: 'private reasoning' },
    { ...reply, phase: 'commentary', content: 'private commentary' },
    { ...reply, phase: 'final_answer', content: [...reply.content, { type: 'reasoning_text', text: 'private' }] },
  ];
  const response = { result: { responses: [{ status: 'completed', output }] } };
  assert.deepEqual(capturedTasks({ ...completed, request, response }), [
    { prompt: 'What is a board?', systemPrompt: 'Be concise.' },
    { prompt: question.content, systemPrompt: 'Be concise.\n\nUse the help centre.', answer: 'Use Export.' },
  ]);
});

test('Optima recognizes a standalone prompt and flat chat text, skipping tools and incomplete answers', () => {
  const request = { input: question.content, instructions: 'Be concise.' };
  const response = { text: 'Use Export.', reasoning: 'private', toolCalls: [] };
  const task = { prompt: question.content, systemPrompt: request.instructions };
  const span = { ...completed, request, response };
  assert.deepEqual(capturedTasks(span), [{ ...task, answer: response.text }]);
  assert.deepEqual(capturedTasks({ ...span, status: 'error' }), [task]);
  assert.deepEqual(capturedTasks({ ...span, finishReason: 'length' }), [task]);
  assert.deepEqual(capturedTasks({ ...span, response: { ...response, refusal: 'cannot answer' } }), [task]);
  assert.deepEqual(capturedTasks({ ...span, response: { ...response, toolCalls: [{ name: 'internal' }] } }), [task]);
  assert.deepEqual(capturedTasks({ ...span, request: {
    system: [{ type: 'text', text: task.systemPrompt }],
    messages: [question, { role: 'tool', content: 'private result' }],
  } }), [task]);
});

test('Optima skips ambiguous or non-final canonical answers', () => {
  const value = { status: 'completed', output: [reply] };
  for (const responses of [
    [value, value], [{ ...value, status: 'incomplete' }], [{ ...value, output: [reply, reply] }],
    [{ ...value, output: [{ ...reply, status: 'incomplete' }] }], [{ ...value, termination: { reason: 'length' } }],
    [{ ...value, output: [{ ...reply, phase: 'commentary' }] }],
    [{ ...value, output: [{ ...reply, role: 'tool' }] }],
    [{ ...value, output: [{ ...reply, type: 'function_call_output' }] }],
  ]) {
    assert.deepEqual(capturedTasks({ ...completed, request: { input: [question] }, response: { result: { responses } } }),
      [{ prompt: question.content }]);
  }
});

const group = {
  groupId: 'first', enabled: true, listed: true, addressable: true, publicModelId: 'example',
  clientDialectId: 'example-dialect', releaseSlug: 'example-release',
};
const deployment = { deploymentId: 'deployment', providerId: 'example-provider', upstreamModelId: 'served', ready: true, groupIds: ['first'] };
const call = { provider: 'example-provider', model: 'served', request: { model: 'private-router', reasoning: { effort: 'medium' } } };

test('Optima matches one public release by dispatched provider and model, never by a local address', () => {
  const second = { ...group, groupId: 'second' };
  const shared = { ...deployment, groupIds: ['first', 'second'] };
  assert.deepEqual(capturedModel(call, [group, second], [shared]), { releaseSlug: 'example-release', effort: 'medium' });
  assert.equal(capturedModel(call, [group, { ...second, releaseSlug: 'another' }], [shared]), undefined);
  assert.equal(capturedModel(call, [group], [shared]), undefined);
  assert.equal(capturedModel(call, [{ ...group, listed: false }], [deployment]), undefined);
  assert.equal(capturedModel(call, [{ ...group, addressable: false }], [deployment]), undefined);
  assert.equal(capturedModel(call, [{ ...group, releaseSlug: '' }], [deployment]), undefined);
  assert.equal(capturedModel({ ...call, provider: 'other' }, [group], [deployment]), undefined);
  assert.equal(capturedModel({ ...call, model: 'other' }, [group], [deployment]), undefined);
});

test('Optima offers only explicit, named reasoning levels', () => {
  const pick = (request: unknown) => capturedModel({ ...call, request }, [group], [deployment]);
  assert.deepEqual(pick({ reasoning_effort: 'high' }), { releaseSlug: 'example-release', effort: 'high' });
  for (const request of [{}, { reasoning: { effort: 512 } }, { reasoning_effort: 'private' }]) {
    assert.deepEqual(pick(request), { releaseSlug: 'example-release' });
  }
});
