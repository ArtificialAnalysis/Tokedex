import assert from 'node:assert/strict';
import { test } from 'vitest';

import type { CanonicalResponseRequest } from '@tokedex/core/ir';

import { analyzeOpenAiChatRequest } from './provider-canonical.js';

const REQUEST: CanonicalResponseRequest = {
  model: 'host-model',
  input: 'Add a file.',
  tools: [{ type: 'custom', name: 'apply_patch', description: 'Apply a patch' }],
};

test('a Chat host carries a custom tool as a string function only when its conventions opt in', () => {
  const refused = analyzeOpenAiChatRequest(REQUEST, undefined, 'strict');
  assert.equal(refused.fidelity, 'unsupported');
  assert.deepEqual(refused.issues.map(({ path }) => path), ['$.tools[0]']);

  const carried = analyzeOpenAiChatRequest(REQUEST, undefined, 'strict', { customToolsAsStringFunctions: true });
  assert.equal(carried.fidelity, 'native');

  // Calls come back told apart by name, so one name may not be declared twice.
  const clash = analyzeOpenAiChatRequest({
    ...REQUEST,
    tools: [{ type: 'function', name: 'apply_patch', parameters: { type: 'object', properties: {} } }, ...REQUEST.tools!],
  }, undefined, 'strict', { customToolsAsStringFunctions: true });
  assert.equal(clash.fidelity, 'unsupported');
  assert.deepEqual(clash.issues.map(({ path }) => path), ['$.tools[1].name']);
});
