// `@tokedex/local-llm` owns the local-model presets (`lmStudio`,
// `ollama`) built on top of the canonical `openAiCompatible` factory, and
// re-exports that factory (plus its option/capability types) for
// convenience and back-compat. Hosted presets on openai-compatible (for
// example `xai`) stay on that package and are intentionally not re-exported
// here.

import { test } from 'vitest';
import assert from 'node:assert/strict';

import * as localLlm from './index.js';
import * as openAiCompatible from '@tokedex/openai-compatible';

test('local-llm re-exports the canonical openAiCompatible factory (identity-equal)', () => {
  assert.equal(typeof localLlm.openAiCompatible, 'function');
  assert.equal(localLlm.openAiCompatible, openAiCompatible.openAiCompatible);
});

test('local-llm surface is factory re-export ∪ local presets only', () => {
  assert.deepEqual(Object.keys(localLlm).sort(), ['lmStudio', 'ollama', 'openAiCompatible']);
  // Hosted openai-compatible presets must not leak into the local package.
  assert.equal('xai' in localLlm, false);
  assert.equal(typeof openAiCompatible.xai, 'function');
});
