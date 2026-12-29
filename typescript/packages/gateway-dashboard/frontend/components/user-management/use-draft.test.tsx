import assert from 'node:assert/strict';
import { test } from 'vitest';
import { keepEdits } from './use-draft.js';

const read = { name: 'Atlas', limit: 10, notes: ['one'] };

test('a field the person changed keeps their edit, and the others take the new value', () => {
  assert.deepEqual(keepEdits({ ...read, name: 'Atlas two' }, read, { name: 'Renamed', limit: 20, notes: [] }), { name: 'Atlas two', limit: 20, notes: [] });
});

test('a field changed back to what was read counts as unchanged', () => {
  assert.deepEqual(keepEdits({ ...read, name: 'Atlas' }, read, { ...read, name: 'Renamed' }), { ...read, name: 'Renamed' });
});

test('a saved edit gives way to what was stored, unless it was edited again', () => {
  const from = { ...read, name: 'Atlas two ' };
  const stored = { ...read, name: 'Atlas two' };
  assert.equal(keepEdits(from, from, stored).name, 'Atlas two');
  assert.equal(keepEdits({ ...from, name: 'Atlas three' }, from, stored).name, 'Atlas three');
});

test('a list keeps what was added to it and taken out of it, and takes in what changed elsewhere', () => {
  const from = { models: ['a', 'b', 'c'] as readonly string[] | null };
  assert.deepEqual(keepEdits({ models: ['b', 'c', 'mine'] }, from, { models: ['a', 'b', 'theirs'] }), { models: ['b', 'theirs', 'mine'] });
  assert.deepEqual(keepEdits({ models: ['a', 'b', 'c'] }, from, { models: ['b'] }), { models: ['b'] }, 'the same list in a new array is no edit');
  assert.deepEqual(keepEdits({ models: null }, from, { models: ['b'] }), { models: null }, 'no list at all is a choice of its own');
  assert.deepEqual(keepEdits({ models: ['a'] }, { models: null as readonly string[] | null }, { models: ['b'] }), { models: ['a'] }, 'and so is a list where there was none');
});

test('an amount and its window are one edit, so neither is read with the other\'s', () => {
  const budget = (amount: string, window: string) => ({ budget: { amount, window } });
  assert.deepEqual(keepEdits(budget('60', 'month'), budget('50', 'month'), budget('500', 'total')), budget('60', 'month'));
  assert.deepEqual(keepEdits(budget('50', 'month'), budget('50', 'month'), budget('500', 'total')), budget('500', 'total'));
});
