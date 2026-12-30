import assert from 'node:assert/strict';
import { test } from 'vitest';

import type { CanonicalResponseRequest } from '@tokedex/core/ir';

import { analyzeOpenAiChatRequest } from './provider/analyze-request.js';

const REQUEST: CanonicalResponseRequest = {
  model: 'host-model',
  input: 'Hi',
  include: ['reasoning.encrypted_content'],
};

test('every Chat wire discloses the exact encrypted reasoning include', () => {
  for (const policy of ['strict', 'best_effort'] as const) {
    const disclosed = analyzeOpenAiChatRequest(REQUEST, undefined, policy);
    assert.equal(disclosed.fidelity, 'native');
    assert.deepEqual(disclosed.issues.map(({ code, path, fidelity }) => [code, path, fidelity]), [
      ['provider.openai_compatible.reasoning_not_encrypted', '$.include', 'native'],
    ]);
    assert.equal(disclosed.issues[0]!.reason, 'This route returns no encrypted reasoning item.');
  }
});

test('other and mixed includes remain unsupported, while an absent or empty include has no disclosure', () => {
  for (const include of [['reasoning.encrypted_content', 'reasoning.encrypted_content'], ['unknown'], ['message.output_text.logprobs'], ['reasoning.encrypted_content', 'message.output_text.logprobs']]) {
    const other = analyzeOpenAiChatRequest({ ...REQUEST, include }, undefined, 'strict');
    assert.equal(other.fidelity, 'unsupported');
    assert.deepEqual(other.issues.map(({ path }) => path), ['$.include']);
  }
  for (const none of [{}, { include: [] }]) assert.deepEqual(analyzeOpenAiChatRequest({ model: REQUEST.model, input: REQUEST.input, ...none }).issues, []);
});
