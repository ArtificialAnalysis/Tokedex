import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  CanonicalValidationError,
  normalizeProviderUsage,
  ProviderUsageAccumulator,
  type ProviderProfile,
  type ProviderUsageSemantics,
  USAGE_DISCLOSURE_EXTENSION,
} from './index.js';

function profile(usage: ProviderUsageSemantics): ProviderProfile {
  return { id: 'usage:test', provider: 'test', dialect: 'test.usage', capabilities: {}, usage };
}

describe('provider-profile usage normalization', () => {


  it('preserves answer tokens derived from inclusive output and reasoning totals', () => {
    const inclusive = profile({ inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' });
    assert.deepEqual(normalizeProviderUsage({
      inputTokens: 12,
      outputTokens: 8,
      totalTokens: 20,
      reasoningTokens: 3,
    }, inclusive), {
      inputTokens: 12,
      outputTokens: 8,
      totalTokens: 20,
      outputTokensDetails: { reasoningTokens: 3, answerTokens: 5 },
    });
  });

  it('clamps a reasoning count above the output it is part of, and discloses the reported count', () => {
    const inclusive = profile({ inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' });
    assert.deepEqual(normalizeProviderUsage({ inputTokens: 15, outputTokens: 16, totalTokens: 31, reasoningTokens: 18 }, inclusive), {
      inputTokens: 15,
      outputTokens: 16,
      totalTokens: 31,
      outputTokensDetails: { reasoningTokens: 16, answerTokens: 0 },
      extensions: { [USAGE_DISCLOSURE_EXTENSION]: { reportedReasoningTokens: 18 } },
    });
    // Billing counts stay strict: a total that disagrees still refuses the response.
    assert.throws(() => normalizeProviderUsage({ inputTokens: 15, outputTokens: 16, totalTokens: 33, reasoningTokens: 18 }, inclusive), CanonicalValidationError);
    // A stream's cumulative snapshots clamp the same way.
    const stream = new ProviderUsageAccumulator(inclusive);
    assert.equal(stream.apply({ inputTokens: 15, outputTokens: 16, totalTokens: 31, reasoningTokens: 17 }).outputTokensDetails?.reasoningTokens, 16);
  });


  it('rejects invalid counts and inconsistent detail subsets', () => {
    const value = profile({ inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' });
    assert.throws(() => normalizeProviderUsage({ inputTokens: -1 }, value), CanonicalValidationError);
    assert.throws(() => normalizeProviderUsage({ inputTokens: 1.5 }, value), CanonicalValidationError);
    assert.throws(() => normalizeProviderUsage({ inputTokens: 1, cachedTokens: 2 }, value), CanonicalValidationError);
    // With an answer count beside it, reasoning above the output is contradicted, not clamped.
    assert.throws(() => normalizeProviderUsage({ outputTokens: 1, reasoningTokens: 2, answerTokens: 0 }, value), CanonicalValidationError);
    assert.throws(() => normalizeProviderUsage({ outputTokens: 1, acceptedPredictionTokens: 1, rejectedPredictionTokens: 1 }, value), CanonicalValidationError);
  });
});
