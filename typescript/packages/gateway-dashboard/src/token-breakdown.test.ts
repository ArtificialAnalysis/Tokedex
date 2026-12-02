import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { SpanDetail } from './observability-dto.js';
import { cacheSentence, formatShare, tokenBreakdown } from './token-breakdown.js';

type Call = Pick<SpanDetail, 'inputTokens' | 'outputTokens' | 'reasoningOutputTokens' | 'cachedInputTokens' | 'cacheCreationInputTokens' | 'reportedUsage'>;
// A call with `inputTokens` of input whose provider reported these cache counts; null is a count it left out.
const call = (inputTokens: number, read: number | null, write: number | null, outputTokens = 0, reasoningOutputTokens = 0): Call => ({
  inputTokens, outputTokens, reasoningOutputTokens, cachedInputTokens: read ?? 0, cacheCreationInputTokens: write ?? 0,
  reportedUsage: { inputTokens, outputTokens, totalTokens: null, cachedInputTokens: read, cacheCreationInputTokens: write, reasoningOutputTokens, costUsd: null },
});
// A call from a gateway that sends no reported usage (the Python and Rust gateways): flat counts only.
const legacy = (inputTokens: number, read = 0): Call => ({ inputTokens, outputTokens: 0, reasoningOutputTokens: 0, cachedInputTokens: read, cacheCreationInputTokens: 0 });
const of = (...calls: Call[]) => tokenBreakdown(calls);
const sentence = (...calls: Call[]) => cacheSentence(of(...calls));

test('the input divides into cache read, cache write and the rest, and reasoning stays within the output', () => {
  assert.deepEqual({ ...of(call(18_200, 16_800, 900, 1_200, 210)) }, {
    cacheRead: 16_800, cacheWrite: 900, uncached: 500, unreported: 0, input: 18_200, output: 1_200, reasoning: 210, reads: 'all', writes: 'all', saidUnreported: false,
  });
  // A provider whose reasoning count exceeds its output is held to the output, and negative or non-finite counts are none.
  const odd = of(call(Number.NaN, -5, null, 10, 40));
  assert.equal(odd.reasoning, 10);
  assert.equal(odd.input, 0);
  // Each call's reasoning is held to its own output: one call's excess never shrinks another's response.
  const excess = call(500, 0, 0, 10, 40);
  const plain = call(800, 0, 0, 100, 0);
  const both = of(excess, plain);
  assert.deepEqual([both.output, both.reasoning, both.output - both.reasoning], [110, 10, 100]);
  // That is what the two calls' own cards say.
  assert.deepEqual([of(excess).reasoning, of(plain).reasoning], [10, 0]);
  // A provider whose cache counts exceed its input has no rest, and the parts still add up.
  assert.deepEqual([of(call(100, 90, 30)).uncached, of(call(100, 90, 30)).input], [0, 120]);
  // Each call's parts are its own: one provider's excess never shrinks another's rest or unreported input.
  assert.deepEqual({ ...of(call(100, 400, null), call(300, null, null)) }, {
    cacheRead: 400, cacheWrite: 0, uncached: 0, unreported: 300, input: 700, output: 0, reasoning: 0, reads: 'all', writes: 'none', saidUnreported: true,
  });
  assert.equal(of(call(100, 150, 0), call(200, 0, 0)).uncached, 200);
  // A cache count on a call that reported no input is still a part of the input.
  assert.deepEqual([of(call(0, 50, null)).cacheRead, of(call(0, 50, null)).reads, of(call(0, 50, null)).input], [50, 'all', 50]);
});


test('a share never rounds a part away, or rounds a part into all of it', () => {
  assert.equal(formatShare(0), '0%');
  assert.equal(formatShare(Number.NaN), '0%');
  assert.equal(formatShare(0.004), 'under 1%');
  assert.equal(formatShare(0.005), '1%');
  assert.equal(formatShare(0.923), '92%');
  assert.equal(formatShare(0.995), 'over 99%');
  assert.equal(formatShare(1), '100%');
});

test('the sentence says what the cache did with the input, and "none" only of a count every call reported', () => {
  assert.equal(sentence(call(18_200, 16_800, 900)), '92% of the input was read from the cache, and 5% written to it.');
  assert.equal(sentence(call(1_000, 990, null)), '99% of the input was read from the cache.');
  assert.equal(sentence(call(1_000, 999, null)), 'Over 99% of the input was read from the cache.');
  assert.equal(sentence(call(1_000, 1, null)), 'Under 1% of the input was read from the cache.');
  assert.equal(sentence(call(1_000, 0, 800)), 'None of the input was read from the cache; 80% was written to it for later requests.');
  assert.equal(sentence(call(300, 0, 0)), 'None of the input was read from the cache or written to it.');
  // A provider that reports reads only says nothing of writes.
  assert.equal(sentence(call(300, 0, null)), 'None of the input was read from the cache.');
  assert.equal(sentence(call(300, 0, 0), call(300, 0, null)), 'None of the input was read from the cache.');
  assert.equal(sentence(call(1_000, null, 800)), '80% of the input was written to the cache for later requests.');
  assert.equal(sentence(call(300, null, 0)), 'None of the input was written to the cache.');
  assert.equal(sentence(call(300, null, null)), 'Cache use was not reported.');
  // Where some calls reported nothing, a share is the least the cache did, and "none" covers only the rest.
  assert.equal(sentence(call(200, 150, null), call(100, null, null)), '50% of the input was read from the cache. Some calls did not report cache use, so the cache may have done more.');
  assert.equal(sentence(call(200, 0, 0), call(100, null, null)), 'Some calls did not report cache use; the rest read none of their input from the cache and wrote none to it.');
  assert.equal(sentence(call(200, 0, null), call(100, null, null)), 'Some calls did not report cache use; the rest read none of their input from the cache.');
  assert.equal(sentence(call(200, null, 0), call(100, null, null)), 'Some calls did not report cache use.');
  // Zero counts from a gateway that cannot say whether they were reported claim nothing.
  assert.equal(sentence(legacy(300)), null);
  assert.equal(sentence(legacy(400, 300)), '75% of the input was read from the cache.');
  assert.equal(sentence(legacy(2_000), legacy(2_100, 1_900)), '46% of the input was read from the cache. The cache use of some calls is not known, so the cache may have done more.');
  assert.equal(sentence(call(100, 400, null), call(300, null, null)), '57% of the input was read from the cache. Some calls did not report cache use, so the cache may have done more.');
  assert.equal(cacheSentence(of(call(0, null, null, 40))), null);
});
