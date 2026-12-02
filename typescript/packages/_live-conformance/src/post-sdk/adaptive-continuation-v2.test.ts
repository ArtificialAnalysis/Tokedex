import assert from 'node:assert/strict';
import { test } from 'vitest';
import { getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
const compiled = getCompiledProviderConfiguration();
import { contentDigest } from '@tokedex/provider-configuration';
import { planInstalledScenariosV2 as planScenarios } from './installed-plan-v2.js';
import { authorizationForPlan } from '../framework/testing/harness.js';
import { createCallBudget } from '../framework/call-budget.js';
import { createPostSdkCurrentConfigManifestV2 } from './manifest-v2.js';
import { createPostSdkRichScenarioManifestsV2 } from './rich-scenarios-v2.js';
import { POST_SDK_RICH_SCENARIOS_V2 } from './cohort-v2.js';
import { createPostSdkAdaptiveDiagnosticManifestV2 } from './adaptive-diagnostic-manifest-v2.js';
import { POST_SDK_ADAPTIVE_CONTINUATION_CASE_ID_V2 as caseId, POST_SDK_ADAPTIVE_CONTINUATION_IMPLEMENTATION_PATHS_V2, createPostSdkAdaptiveContinuationManifestV2, authorizePostSdkAdaptiveContinuationPlanV2 } from './adaptive-continuation-v2.js';

const input = { compiled, reviewId: 'review.adaptive-continuation.test', implementationClosureDigest: contentDigest('synthetic', { source: 1 }) };
function reviewed(plan: ReturnType<typeof planScenarios>) {
  return { ...authorizationForPlan(plan), ...plan.source };
}

test('isolated manifest is the unchanged rich case and seals its production CLI sources', () => {
  const manifest = createPostSdkAdaptiveContinuationManifestV2(input);
  assert.deepEqual(manifest, createPostSdkRichScenarioManifestsV2(input).find(item => item.cases[0]?.caseId === caseId));
  for (const source of ['adaptive-continuation-v2.ts', 'live-run-v2.ts', 'consumed-sdk-rich-v2.ts', 'run-controller-v2.ts', 'evidence-schema-v2.ts']) assert.ok(POST_SDK_ADAPTIVE_CONTINUATION_IMPLEMENTATION_PATHS_V2.includes(`typescript/packages/_live-conformance/src/post-sdk/${source}` as typeof POST_SDK_ADAPTIVE_CONTINUATION_IMPLEMENTATION_PATHS_V2[number]));
});

test('isolated authority fixes caps and rejects altered case, bounds, behavior, executor and plan identity', () => {
  const plan = planScenarios(createPostSdkAdaptiveContinuationManifestV2(input), compiled);
  const authority = reviewed(plan); const authorization = authorizePostSdkAdaptiveContinuationPlanV2(plan, authority);
  assert.deepEqual(authorization.providerCaps, [{ providerId: 'anthropic', callCap: 3 }]); assert.equal(authorization.globalCallCap, 3);
  const scenario = POST_SDK_RICH_SCENARIOS_V2.find(item => item.id === caseId)!;
  for (const mutation of [{ maxCalls: 4 }, { minCalls: 1 }, { caseId: 'anthropic-other-case' }, { behaviorContractIds: ['behavior.chat.history.v1'], parameterValues: [] }, { boundary: 'external-proxy' as const }]) {
    assert.throws(() => {
      const mutated = planScenarios(createPostSdkCurrentConfigManifestV2({ ...input, groupId: 'anthropic-claude-sonnet-5-messages', caseId, minCalls: 2, maxCalls: 3, behaviorContractIds: scenario.behaviorContractIds, parameterValues: scenario.parameterValues, ...mutation }), compiled);
      authorizePostSdkAdaptiveContinuationPlanV2(mutated, reviewed(mutated));
    });
  }
  const diagnostic = planScenarios(createPostSdkAdaptiveDiagnosticManifestV2(input), compiled);
  assert.throws(() => authorizePostSdkAdaptiveContinuationPlanV2(diagnostic, reviewed(diagnostic)), /exact bounded rich scenario/);
  assert.throws(() => authorizePostSdkAdaptiveContinuationPlanV2(plan, { ...authority, planDigest: `sha256:${'0'.repeat(64)}` }), /does not match/);
  const budget = createCallBudget({ budgetId: 'budget.adaptive-continuation.test', authorization });
  assert.equal(budget.identity.globalCallCap, 3);
  const reserve = (callNumber: number) => budget.reserve({ authorizationDigest: authorization.contentDigest, planDigest: plan.planDigest, runId: authorization.runId, evidenceId: authorization.evidenceId, evidenceDestinationId: authorization.evidenceDestinationId, caseId, providerId: 'anthropic', callNumber });
  for (const callNumber of [1, 2, 3]) assert.equal(reserve(callNumber).status, 'reserved');
  assert.equal(reserve(4).status, 'blocked'); assert.equal(budget.reservedCalls, 3);
});
