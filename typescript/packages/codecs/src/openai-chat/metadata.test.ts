import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { extractProviderMetadata } from './metadata.js';

// Tests for the CLIENT-direction metadata capture. The
// OpenAI-Chat wire is a superset: some hosts return extra fields the
// canonical narrow drops. `extractProviderMetadata` reads them off the VERBATIM
// body into a bag keyed under the HANDED namespace — route-blind.

// Verbatim Chat Completions body with provider response extras.

// Plain OpenAI body — none of the superset extras present.
const PLAIN_OPENAI_RAW = {
  id: 'chatcmpl-x',
  model: 'gpt-4o-mini',
  object: 'chat.completion',
  choices: [{ index: 0, message: { role: 'assistant', content: 'hi there' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
};

describe('extractProviderMetadata: captures Chat response extras into a namespaced bag', () => {


  it('self-gates — a plain OpenAI body (no extras) yields undefined', () => {
    assert.equal(extractProviderMetadata(PLAIN_OPENAI_RAW, 'openai'), undefined);
  });


  it('returns undefined for a non-object body', () => {
    assert.equal(extractProviderMetadata(null, 'synthetic'), undefined);
    assert.equal(extractProviderMetadata('nope', 'synthetic'), undefined);
  });
});
