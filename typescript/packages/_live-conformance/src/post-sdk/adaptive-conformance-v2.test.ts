import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
const compiled = getCompiledProviderConfiguration();
import { planAdaptiveConformanceSupportV2, validateAdaptiveCoverageObservationV2 } from './adaptive-conformance-v2.js';
import { POST_SDK_RICH_SCENARIOS_V2 } from './cohort-v2.js';
import { createPostSdkCurrentConfigManifestV2 } from './manifest-v2.js';

test('adaptive planning requires the selected compiled behavior and actual parameter values', () => {
  const scenario = POST_SDK_RICH_SCENARIOS_V2.find(item => item.kind === 'adaptive-signed-tool-continuation')!;
  const input = { compiled, groupId: 'anthropic-claude-sonnet-5-messages', behaviorContractIds: scenario.behaviorContractIds, parameterValues: scenario.parameterValues ?? [] };
  assert.deepEqual(planAdaptiveConformanceSupportV2(input), { status: 'supported' });
  for (const unsupported of [
    { ...input, groupId: 'not-declared-group' },
    { ...input, parameterValues: input.parameterValues.map(value => ({ ...value, value: 'not-declared-value' })) },
    { ...input, compiled: { ...compiled, deploymentGroups: compiled.deploymentGroups.map(group => group.groupId === input.groupId ? { ...group, operations: [{ ...singleWireOperation(group), effectiveBehaviorBindings: singleWireOperation(group).effectiveBehaviorBindings.filter(binding => binding.behaviorContractId !== 'behavior.anthropic.messages.adaptive-reasoning.v1') }] } : group) } },
  ]) {
    assert.deepEqual(planAdaptiveConformanceSupportV2(unsupported), { status: 'unsupported', reason: 'not-declared-by-compiled-group' });
    assert.throws(() => createPostSdkCurrentConfigManifestV2({ ...unsupported, reviewId: 'synthetic-review', implementationClosureDigest: `sha256:${'1'.repeat(64)}`, caseId: scenario.id, minCalls: scenario.minCalls, maxCalls: scenario.maxCalls }));
  }
});

test('adaptive coverage only claims signed state and replay with their prerequisite observations', () => {
  const absent = { phase: 'selection', reasoningPresent: false, toolSelected: true, signedState: 'not-observed', signedReplay: 'not-observed' } as const;
  assert.deepEqual(validateAdaptiveCoverageObservationV2(absent), absent);
  for (const value of [
    { ...absent, signedState: 'observed' },
    { ...absent, signedReplay: 'observed' },
    { ...absent, phase: 'replay', toolSelected: false },
    { ...absent, phase: 'buffered' },
    { ...absent, rawText: 'forbidden' },
  ]) assert.throws(() => validateAdaptiveCoverageObservationV2(value));
});
