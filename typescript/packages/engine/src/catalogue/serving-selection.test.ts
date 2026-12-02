import assert from 'node:assert/strict';
import { test } from 'vitest';
import { parseServingSelection } from './serving-selection.js';

const selection = { strategy: { source: 'operator', id: 'measured', digest: `sha256:${'a'.repeat(64)}` }, position: 2,
  keys: { price: 1.2 }, attempts: [{ model: 'model-a', result: 'failed:provider-unavailable' }, { model: 'model-b', result: 'served' }] };

test('private selection metadata round-trips as owned frozen data', () => {
  const parsed = parseServingSelection(selection);
  assert.deepEqual(parsed, selection);
  assert.equal(parseServingSelection({ ...selection, position: 17 }).position, 17);
  assert.ok(Object.isFrozen(parsed) && Object.isFrozen(parsed.strategy) && Object.isFrozen(parsed.keys) && Object.isFrozen(parsed.attempts));
  assert.notEqual(parsed.attempts, selection.attempts);
  assert.equal(Object.isFrozen(selection), false);
  const perTask = { 'cost-per-task': 0.0425, 'time-per-task': 312.5 };
  assert.deepEqual(parseServingSelection({ ...selection, keys: perTask }).keys, perTask);
});

test('persisted selection metadata rejects malformed, unbounded or non-finite fields', () => {
  const malformed = [null, { ...selection, strategy: { ...selection.strategy, source: 'other' } }, { ...selection, strategy: { ...selection.strategy, digest: 'forged' } },
    { ...selection, position: 0 }, { ...selection, position: Number.MAX_SAFE_INTEGER + 1 }, { ...selection, position: 1.5 }, { ...selection, keys: { price: Infinity } },
    { ...selection, keys: { 'cost-per-task': Infinity } }, { ...selection, keys: { 'time-per-task': Infinity } },
    { ...selection, keys: { latency: 1 } },
    { ...selection, attempts: [] }, { ...selection, attempts: Array.from({ length: 17 }, (_, index) => ({ model: `model-${index}`, result: 'failed:provider-unavailable' })) }, { ...selection, attempts: [{ model: 'x'.repeat(100_000), result: 'served' }] },
    { ...selection, attempts: [{ model: 'model-a', result: 'failed:unknown' }] },
    { ...selection, attempts: [{ model: 'model-a', result: 'failed:provider-unavailable' }, { model: 'model-a', result: 'served' }] }, { ...selection, ['x'.repeat(100_000)]: 1 },
  ];
  for (const value of malformed) assert.throws(() => parseServingSelection(value), (error: unknown) => error instanceof TypeError && error.message === 'Private serving selection is malformed.');
});


test('outside-member fallback selection is a strict private variant with no ranking claims', () => {
  const { position: _position, keys: _keys, ...base } = selection;
  const fallback = { ...base, fallbackTarget: { model: 'model-b' } };
  const parsed = parseServingSelection(fallback);
  assert.deepEqual(parsed, fallback);
  assert.ok(Object.isFrozen(parsed.fallbackTarget));
  for (const malformed of [
    base, { ...base, position: 1 }, { ...base, keys: {} },
    { ...fallback, position: 1 }, { ...fallback, keys: {} }, { ...fallback, keys: undefined },
    { ...fallback, fallbackTarget: {} }, { ...fallback, fallbackTarget: { model: 'other' } },
    { ...fallback, fallbackTarget: { model: 'model-b', position: 1 } },
    { ...fallback, attempts: [{ model: 'model-b', result: 'failed:provider-unavailable' }] },
  ]) assert.throws(() => parseServingSelection(malformed), /Private serving selection is malformed/u);
});
