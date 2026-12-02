import assert from 'node:assert/strict';
import { test } from 'vitest';
import { compareExecution, generatedClockFields } from './compare.mjs';

const request = { method: 'POST', url: 'https://fixture.invalid/responses', body: { model: 'fixture-upstream' } };
const execution = (result, generatedClockFields = []) => ({ request, result, generatedClockFields });

for (const field of ['createdAt', 'completedAt']) {
  test(`provider ${field} values remain part of semantic parity`, () => {
    const reference = execution({ object: 'response', id: 'reference', createdAt: 1, completedAt: 2 });
    const native = execution({ ...reference.result, id: 'native', [field]: 1000 });
    assert.throws(() => compareExecution(reference, native, 'responses.create'), /preserves canonical fields/u);
  });
}

test('timestamp-shaped extension values are never treated as runtime clocks', () => {
  const reference = execution({ object: 'response', id: 'reference', extensions: { fixture: { createdAt: 1 } } }, ['createdAt']);
  const native = execution({ ...reference.result, id: 'native', extensions: { fixture: { createdAt: 1000 } } }, ['createdAt']);
  assert.throws(() => compareExecution(reference, native, 'responses.create'), /preserves canonical fields/u);
});

test('declared runtime clocks and generated identities may differ', () => {
  const reference = execution({ object: 'response', id: 'reference', createdAt: 10, completedAt: 11 }, ['createdAt', 'completedAt']);
  const native = execution({ object: 'response', id: 'native', createdAt: 20, completedAt: 21 }, ['createdAt', 'completedAt']);
  assert.doesNotThrow(() => compareExecution(reference, native, 'responses.create'));
  assert.throws(() => compareExecution(reference, { ...native, request: { ...request, method: 'GET' } }, 'responses.create'), /method/u);
});

test('fixture clocks survive comparison for JSON and streamed native responses', () => {
  for (const fixture of [{ json: { created_at: 1, completed_at: 2 } }, { text: 'data: {"type":"response.completed","response":{"created_at":1,"completed_at":2}}\n\n' }]) {
    const clocks = generatedClockFields('openai.responses', [fixture]);
    const reference = execution({ object: 'response', id: 'reference', createdAt: 1, completedAt: 2 }, clocks);
    const native = execution({ ...reference.result, id: 'native', createdAt: 1000 }, clocks);
    assert.throws(() => compareExecution(reference, native, 'responses.create'), /preserves canonical fields/u);
  }
  const clocks = generatedClockFields('anthropic.messages', [{ json: { type: 'message' } }]);
  assert.doesNotThrow(() => compareExecution(execution({ object: 'response', id: 'first', createdAt: 10 }, clocks), execution({ object: 'response', id: 'second', createdAt: 20 }, clocks), 'responses.create'));
});

test('opaque provider response objects retain their own clocks', () => {
  for (const carrier of ['extensions', 'providerState', 'opaque']) {
    const payload = (createdAt, id) => {
      const value = { object: 'response', id, createdAt };
      return carrier === 'opaque' ? { output: [{ type: 'opaque', data: value }] } : { [carrier]: { fixture: value } };
    };
    const reference = execution({ object: 'response', id: 'reference', ...payload(1, 'provider') }, ['createdAt']);
    for (const value of [payload(1000, 'provider'), payload(1, 'changed-provider')]) {
      const native = execution({ object: 'response', id: 'native', ...value }, ['createdAt']);
      assert.throws(() => compareExecution(reference, native, 'responses.create'), /preserves canonical fields/u);
    }
  }
});
