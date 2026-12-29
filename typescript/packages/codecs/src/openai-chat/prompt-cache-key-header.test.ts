import assert from 'node:assert/strict';
import { test } from 'vitest';

import { type CanonicalResponseRequest } from '@tokedex/core/ir';

import { analyzeOpenAiChatRequest } from './provider/analyze-request.js';
import { promptCacheHeaderKey } from './provider/prompt-cache-key.js';
import type { OpenAiChatHostConventions } from './provider/host-conventions.js';

const KEY_ONLY: CanonicalResponseRequest = { model: 'host-model', input: 'Hi', promptCache: { key: 'conversation-1' } };
const OMITS: OpenAiChatHostConventions = { omitPromptCacheHint: true };
const CARRIES: OpenAiChatHostConventions = { omitPromptCacheHint: true, promptCacheKeyHeader: 'x-cache-key' };
const OMITTED = 'provider.degradation.openai.prompt_cache_hint_omitted';


test('anything beside the key, an unknown option included, keeps the whole hint dropped at best effort and refused under strict', () => {
  for (const extra of [{ retention: '24h' }, { mode: 'explicit' }, { ttl: '30m' }, { extensions: { 'openai.responses': { future_control: 'must-preserve' } } }]) {
    const request = { ...KEY_ONLY, promptCache: { key: 'conversation-1', ...extra } };
    const strict = analyzeOpenAiChatRequest(request, undefined, 'strict', CARRIES);
    assert.equal(strict.fidelity, 'unsupported', JSON.stringify(extra));
    assert.deepEqual(strict.issues.map(({ code, path }) => [code, path]), [[OMITTED, '$.promptCache']]);
    const dropped = analyzeOpenAiChatRequest(request, undefined, 'best_effort', CARRIES);
    assert.deepEqual(dropped.degradations.map(({ code, action }) => [code, action]), [[OMITTED, 'omit']]);
    assert.equal(promptCacheHeaderKey(request, CARRIES), 'conversation-1', 'the key still goes in the header');
  }
});

test('a hint with no key, and a host with no cache-key header, keep the omission', () => {
  const retentionOnly = { ...KEY_ONLY, promptCache: { retention: '24h' } };
  assert.equal(promptCacheHeaderKey(retentionOnly, CARRIES), undefined);
  assert.equal(analyzeOpenAiChatRequest(retentionOnly, undefined, 'strict', CARRIES).fidelity, 'unsupported');

  assert.equal(promptCacheHeaderKey(KEY_ONLY, OMITS), undefined);
  const strict = analyzeOpenAiChatRequest(KEY_ONLY, undefined, 'strict', OMITS);
  assert.deepEqual(strict.issues.map(({ code, path }) => [code, path]), [[OMITTED, '$.promptCache']]);
  assert.equal(promptCacheHeaderKey({ model: 'host-model', input: 'Hi' }, CARRIES), undefined);
});
