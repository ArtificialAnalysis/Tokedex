import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { CanonicalValidationError } from './index.js';
import { canonicalResponseFault } from '../provider-utils/index.js';

// A synthetic secret standing in for anything a provider can put into a path, key or message.
const SENTINEL = 'sk-tokedex-sentinel-000000000000';

describe('canonical response faults', () => {
  it('names only a fixed structural part of the canonical response', () => {
    assert.equal(canonicalResponseFault(new CanonicalValidationError('$.usage.outputTokensDetails.reasoningTokens', 'exceeds normalized output tokens')), 'usage');
    assert.equal(canonicalResponseFault(new CanonicalValidationError('$.outputTokensDetails.answerTokens', 'violates canonical minimum constraint')), 'usage');
    assert.equal(canonicalResponseFault(new CanonicalValidationError('$.termination.reason', 'unknown')), 'termination');
    assert.equal(canonicalResponseFault(new CanonicalValidationError('$.output[0].content[1].text', 'must be a string')), 'output');
    assert.equal(canonicalResponseFault(new CanonicalValidationError('$.model', 'must be a non-empty string')), 'identity');
    assert.equal(canonicalResponseFault(new TypeError('anything')), 'shape');
    assert.equal(canonicalResponseFault(undefined), 'shape');
  });

  it('never carries a provider-controlled path, key or message', () => {
    const faults = [
      canonicalResponseFault(new CanonicalValidationError(`$.output[0].extensions.${SENTINEL}`, `has ${SENTINEL}`)),
      canonicalResponseFault(new CanonicalValidationError(`$.${SENTINEL}.usage`, SENTINEL)),
      canonicalResponseFault(new CanonicalValidationError(`$.__proto__.${SENTINEL}`, SENTINEL)),
      canonicalResponseFault(new Error(SENTINEL)),
    ];
    assert.deepEqual(faults, ['output', 'usage', 'shape', 'shape']);
    for (const fault of faults) assert.ok(!fault.includes(SENTINEL));
  });
});
