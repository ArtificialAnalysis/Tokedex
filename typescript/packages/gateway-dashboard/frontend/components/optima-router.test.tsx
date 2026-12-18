import assert from 'node:assert/strict';
import { test } from 'vitest';
import { optimaRouter } from './optima-router.js';
import type { RouterChoice } from './model-group-setup.js';

const first = { modelId: 'fixture/first', groups: { chat: 'a' } };
const second = { modelId: 'fixture/second', groups: { chat: 'b' } };
const choices: RouterChoice[] = [first, second, { modelId: 'local', groups: { chat: '' }, custom: { available: true } }];
const draft = (models: unknown) => JSON.stringify({ source: 'optima', strategy: 'ordered', models });

test('an Optima draft uses local groups in report order', () => {
  assert.deepEqual(optimaRouter(draft([second.modelId, first.modelId]), choices), {
    members: [{ ...second, known: true }, { ...first, known: true }],
  });
});

test('an invalid, unavailable or incompatible Optima draft imports no partial list', () => {
  for (const value of ['{', 'null', '[]', '{}', draft(null), draft([first.modelId]), draft([first.modelId, first.modelId]),
    draft([first.modelId, 'missing']), draft([first.modelId, 'local']), draft([first.modelId, 2]),
    draft([first.modelId, second.modelId, 'third', 'fourth']), draft([first.modelId, second.modelId]).replace('ordered', 'cost')]) {
    assert.ok('error' in optimaRouter(value, choices));
  }
  assert.ok('error' in optimaRouter(draft([first.modelId, second.modelId]), [first, { ...second, groups: { messages: 'b' } }]));
});
