import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import type { ReasoningFixtures } from './fixtures.js';
import { isObject, makeCtx, makeRecordingFetch, serveRecorded, type ProviderFactory } from './internal/helpers.js';

/**
 * Reasoning contract — gated on `reasoning`.
 *
 * Two invariants: the request's reasoning config reaches the wire, and
 * the response surfaces reasoning into the canonical fields. Reasoning is
 * asymmetric across providers — OpenAI returns only a token count, while
 * Anthropic returns thinking text + signature — so the fixture pins both
 * the provider-specific wire shape and the canonical fields it populates;
 * the runner asserts only what's pinned.
 */
export function runReasoningContract(name: string, makeProvider: ProviderFactory, fixtures: ReasoningFixtures): void {
  describe(`provider contract (reasoning): ${name}`, () => {
    test('reasoning config reaches the native request body', async () => {
      const { fetch: f, calls } = makeRecordingFetch(() =>
        serveRecorded({ status: 200, body: fixtures.reasoningNativeResponse })
      );
      const provider = makeProvider(f);
      await provider.chat(fixtures.reasoningRequest, makeCtx());

      const bodyText = calls[0]?.bodyText;
      assert.ok(bodyText, 'expected request to have a body');
      const sentBody: unknown = JSON.parse(bodyText);
      assert.ok(isObject(sentBody), 'request body should be a JSON object');
      const expectedNative = fixtures.reasoningNativeRequest;
      assert.ok(isObject(expectedNative), 'reasoningNativeRequest fixture should be an object');
      for (const key of Object.keys(expectedNative)) {
        assert.deepEqual(
          sentBody[key],
          expectedNative[key],
          `reasoning wire body field "${key}" diverged from fixture`
        );
      }
    });

    test('response surfaces reasoning into the canonical fields', async () => {
      const { fetch: f } = makeRecordingFetch(() =>
        serveRecorded({ status: 200, body: fixtures.reasoningNativeResponse })
      );
      const provider = makeProvider(f);
      const response = await provider.chat(fixtures.reasoningRequest, makeCtx());

      const exp = fixtures.expectedReasoning;
      let assertedSomething = false;
      if (exp.reasoning !== undefined) {
        assert.equal(response.reasoning, exp.reasoning, 'canonical reasoning text diverged from fixture');
        assertedSomething = true;
      }
      if (exp.reasoningSignature !== undefined) {
        assert.equal(response.reasoningSignature, exp.reasoningSignature, 'reasoningSignature diverged from fixture');
        assertedSomething = true;
      }
      if (exp.reasoningOutputTokens !== undefined) {
        assert.equal(
          response.usage.reasoningOutputTokens,
          exp.reasoningOutputTokens,
          'usage.reasoningOutputTokens diverged from fixture'
        );
        assertedSomething = true;
      }
      if (exp.outputTokens !== undefined) {
        assert.equal(response.usage.outputTokens, exp.outputTokens, 'usage.outputTokens diverged from fixture');
        assertedSomething = true;
      }
      assert.ok(
        assertedSomething,
        'expectedReasoning must pin at least one canonical field (text, signature, or tokens)'
      );

      // Universal OpenAI-compatible usage invariants. Reasoning tokens are a
      // SUBSET of output/completion tokens, and (absent extra buckets) the
      // total equals prompt + output. A provider that reports reasoning
      // tokens separately from visible output (e.g. Gemini's candidates vs
      // thoughts) must fold them together so these hold downstream.
      const usage = response.usage;
      if (usage.reasoningOutputTokens !== undefined) {
        assert.ok(
          usage.reasoningOutputTokens <= usage.outputTokens,
          `reasoning tokens (${usage.reasoningOutputTokens}) must be ≤ output tokens (${usage.outputTokens})`
        );
      }
      assert.equal(
        usage.totalTokens,
        usage.inputTokens + usage.outputTokens,
        'total tokens must equal input + output (output incl. reasoning)'
      );
    });
  });
}
