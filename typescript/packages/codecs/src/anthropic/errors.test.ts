import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { ANTHROPIC_ERROR_TYPES, knownAnthropicErrorType } from './errors.js';

describe('Anthropic public error types', () => {
  it('recognizes only the documented finite set', () => {
    for (const errorType of ANTHROPIC_ERROR_TYPES) {
      assert.equal(knownAnthropicErrorType(errorType), errorType);
    }
    assert.equal(knownAnthropicErrorType('future_provider_type'), undefined);
    assert.equal(knownAnthropicErrorType({ type: 'rate_limit_error' }), undefined);
  });
});
