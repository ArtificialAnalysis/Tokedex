import assert from 'node:assert/strict';
import { test } from 'vitest';
import { contentDigest, type JsonValue } from '@tokedex/provider-configuration';

import {
  PROVIDER_BASELINE_COHORT_ID,
  PROVIDER_BASELINE_SCENARIO_SPECS,
} from './contracts.js';
import {
  PROVIDER_BASELINE_CALL_BOUNDS,
  PROVIDER_BASELINE_MANIFEST_ID,
  PROVIDER_BASELINE_REVIEW_ID,
} from './manifest.js';
import { reviewedCompiledFixture } from './test-fixture.test.js';

test('archive retains the exact historical fourteen-case order and behavior declarations', () => {
  assert.equal(contentDigest('historical-provider-baseline-scenario-declarations.v1', PROVIDER_BASELINE_SCENARIO_SPECS as unknown as JsonValue),
    'sha256:6dff212204ea1e0e5fc9e2594db186ec4682328b3b5eab3b13549bc0c08634c1');
  const compiled = reviewedCompiledFixture();
  assert.equal(PROVIDER_BASELINE_COHORT_ID, 'openai-anthropic-google.presdk.v1');
  assert.equal(PROVIDER_BASELINE_MANIFEST_ID, 'provider-baseline.openai-anthropic-google.presdk.v1');
  assert.equal(PROVIDER_BASELINE_REVIEW_ID, 'review.provider-baseline.openai-anthropic-google.presdk.v1');
  assert.deepEqual(
    PROVIDER_BASELINE_SCENARIO_SPECS.map((scenario) => scenario.caseId),
    [
      'openai.chat-completions.buffered-history.v1',
      'openai.chat-completions.streaming-text.v1',
      'openai.chat-completions.function-continuation.v1',
      'openai.responses.buffered-reasoning.v1',
      'openai.responses.streaming-reasoning-terminal.v1',
      'openai.responses.function-provider-state-continuation.v1',
      'anthropic.messages.buffered-history.v1',
      'anthropic.messages.streaming-text.v1',
      'anthropic.messages.buffered-reasoning-state.v1',
      'anthropic.messages.reasoning-tool-signed-continuation.v1',
      'google.generate-content.buffered-history.v1',
      'google.generate-content.streaming-text-terminal.v1',
      'google.generate-content.buffered-reasoning-visible.v1',
      'google.generate-content.signed-function-continuation.v1',
    ],
  );
  assert.equal(PROVIDER_BASELINE_SCENARIO_SPECS.length, 14);
  assert.deepEqual(
    [...new Set(PROVIDER_BASELINE_SCENARIO_SPECS.map((scenario) => scenario.providerApiId))].sort(),
    ['anthropic-messages', 'google-generate-content', 'openai-chat-completions', 'openai-responses'],
  );
  assert.ok(compiled.deployments.every((deployment) => deployment.limits.maxNativeAttempts === 1));
  assert.ok(PROVIDER_BASELINE_SCENARIO_SPECS.every((scenario) => scenario.evidencePredicateIds.length > 0));
  assert.deepEqual(
    PROVIDER_BASELINE_SCENARIO_SPECS[8]!.behaviorContractIds,
    ['behavior.anthropic.messages.reasoning.v1', 'behavior.anthropic.messages.signed-reasoning-state.v1'],
  );
  assert.deepEqual(
    PROVIDER_BASELINE_SCENARIO_SPECS[12]!.behaviorContractIds,
    ['behavior.google.generate-content.reasoning.v1', 'behavior.google.generate-content.include-thoughts.v1'],
  );
});

test('manifest call bounds are OpenAI 8, Anthropic 5-6, Google 5, global 18-19', () => {
  const byProvider = new Map<string, { minCalls: number; maxCalls: number }>();
  const compiled = reviewedCompiledFixture();
  for (const scenario of PROVIDER_BASELINE_SCENARIO_SPECS) {
    const providerId = compiled.deployments.find((deployment) => deployment.providerApiId === scenario.providerApiId)!.providerId;
    const current = byProvider.get(providerId) ?? { minCalls: 0, maxCalls: 0 };
    current.minCalls += scenario.minCalls;
    current.maxCalls += scenario.maxCalls;
    byProvider.set(providerId, current);
  }
  assert.deepEqual(
    PROVIDER_BASELINE_CALL_BOUNDS.providers.map(({ providerId, minCalls, maxCalls }) => ({
      providerId,
      ...byProvider.get(providerId),
      expectedMinCalls: minCalls,
      expectedMaxCalls: maxCalls,
    })),
    [
      { providerId: 'openai', minCalls: 8, maxCalls: 8, expectedMinCalls: 8, expectedMaxCalls: 8 },
      { providerId: 'anthropic', minCalls: 5, maxCalls: 6, expectedMinCalls: 5, expectedMaxCalls: 6 },
      { providerId: 'google', minCalls: 5, maxCalls: 5, expectedMinCalls: 5, expectedMaxCalls: 5 },
    ],
  );
  assert.deepEqual(PROVIDER_BASELINE_CALL_BOUNDS.global, { minCalls: 18, maxCalls: 19 });
});
