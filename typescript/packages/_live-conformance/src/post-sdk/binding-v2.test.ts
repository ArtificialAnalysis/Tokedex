import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { fixtureCapabilityAuthority, validateFixtureCompiled as validateCompiledProviderConfiguration } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  contentDigest,
  type CompiledDeployment,
  type CompiledProviderConfiguration,
} from '@tokedex/provider-configuration';
import { testArtifact } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { createCallBudget } from '../framework/call-budget.js';
import { planScenarios as planWithAuthority } from '../framework/plan.js';
import { authorizationForPlan } from '../framework/testing/harness.js';
import { createPostSdkRunBindingV2 as createRunBinding, createPostSdkV2Authorization as createAuthorization, selectPostSdkGroupDeploymentV2 } from './binding-v2.js';
import { createPostSdkCurrentConfigManifestV2 } from './manifest-v2.js';

const compiled = validateCompiledProviderConfiguration(testArtifact('compiled.v1.json'));
const singleChat = compiled.deploymentGroups.find((item) => item.clientDialectId === 'openai.chat-completions'
  && item.deploymentIds.length === 1 && item.totalNativeAttemptCeiling === 1);
assert.ok(singleChat, 'the test catalogue needs a single-deployment Chat Group');
const SINGLE = singleChat.groupId;
const REFUSED = /is not one sealed operation on one deployment/u;

// The sealed authority with one Group's ceiling or deployment edited, or a copy of its deployment added.
function edited(groupId: string, edit: { readonly ceiling?: number; readonly each?: (deployment: CompiledDeployment) => CompiledDeployment; readonly copy?: true }): CompiledProviderConfiguration {
  const group = compiled.deploymentGroups.find((item) => item.groupId === groupId)!;
  const original = compiled.deployments.find((item) => item.deploymentId === group.deploymentIds[0])!;
  const copy = { ...original, deploymentId: `${original.deploymentId}-copy` };
  return {
    ...compiled,
    deployments: [
      ...compiled.deployments.map((item) => group.deploymentIds.includes(item.deploymentId) && edit.each !== undefined ? edit.each(item) : item),
      ...(edit.copy === true ? [copy] : []),
    ],
    deploymentGroups: compiled.deploymentGroups.map((item) => item !== group ? item : {
      ...item,
      ...(edit.ceiling === undefined ? {} : { totalNativeAttemptCeiling: edit.ceiling }),
      ...(edit.copy === true ? { deploymentIds: [...item.deploymentIds, copy.deploymentId] } : {}),
    }),
  };
}

test('a single-deployment Group binds its deployment, with one attempt and one call', () => {
  const group = compiled.deploymentGroups.find((item) => item.groupId === SINGLE)!;
  const history = singleWireOperation(group).effectiveBehaviorBindings
    .map((binding) => binding.behaviorContractId)
    .filter((id) => id.endsWith('.history.v1'));
  const plan = planScenarios(createPostSdkCurrentConfigManifestV2({
    compiled,
    reviewId: 'review.post-sdk.single-binding.test',
    implementationClosureDigest: contentDigest('post-sdk-single-binding-test.v1', {}),
    caseId: `post-sdk.single.${group.groupId}`,
    groupId: group.groupId,
    behaviorContractIds: history,
  }), compiled);
  const authority = plan.orderedCases[0]!;
  const { route, minCalls, maxCalls } = authority.scenario;
  assert.equal(route.deploymentId, group.deploymentIds[0]);
  assert.equal(route.maxNativeAttempts, 1);
  assert.deepEqual([minCalls, maxCalls], [1, 1]);
  const authorization = authorizationForPlan(plan);
  assert.equal(authorization.globalCallCap, 1);
  const binding = createPostSdkRunBindingV2({
    plan,
    authorization,
    compiled,
    budget: createCallBudget({ budgetId: `budget.single.${group.groupId}`, authorization }),
    v2Authorization: createPostSdkV2Authorization({ plan, authorization, compiled, selections: [{ caseId: authority.scenario.caseId, groupId: group.groupId }] }),
    cases: [{ authority, groupId: group.groupId, deploymentId: route.deploymentId, operationId: route.operationId }],
  });
  assert.equal(binding.cases[0]!.deploymentId, group.deploymentIds[0]);
});

test('a Group with more than one deployment cannot bind a sealed single-request case', () => {
  const multiHost = compiled.deploymentGroups.filter((group) => group.deploymentIds.length > 1);
  assert.ok(multiHost.length > 0, 'the test catalogue needs a multi-host Group');
  const copied = edited(SINGLE, { copy: true });
  for (const [candidate, groupId] of [...multiHost.map((group) => [compiled, group.groupId] as const), [copied, SINGLE] as const]) {
    assert.throws(() => selectPostSdkGroupDeploymentV2(candidate, groupId), REFUSED, groupId);
    assert.throws(() => createPostSdkCurrentConfigManifestV2({
      compiled: candidate,
      reviewId: 'review.post-sdk.multi-binding.test',
      implementationClosureDigest: contentDigest('post-sdk-multi-binding-test.v1', {}),
      caseId: `post-sdk.multi.${groupId}`,
      groupId,
      behaviorContractIds: [],
    }), REFUSED, groupId);
  }
});

test('a deployment or Group that allows a second native attempt is refused', () => {
  const twoAttempts = (deployment: CompiledDeployment): CompiledDeployment => ({ ...deployment, limits: { ...deployment.limits, maxNativeAttempts: 2 } });
  assert.equal(selectPostSdkGroupDeploymentV2(compiled, SINGLE).group.totalNativeAttemptCeiling, 1);
  assert.throws(() => selectPostSdkGroupDeploymentV2(edited(SINGLE, { each: twoAttempts }), SINGLE), REFUSED);
  assert.throws(() => selectPostSdkGroupDeploymentV2(edited(SINGLE, { ceiling: 2 }), SINGLE), REFUSED);
  assert.throws(() => selectPostSdkGroupDeploymentV2(compiled, 'no-such-group'), REFUSED);
});

function createPostSdkRunBindingV2(input: Parameters<typeof createRunBinding>[0]) { return createRunBinding(input, fixtureCapabilityAuthority(input.compiled)); }
function createPostSdkV2Authorization(input: Parameters<typeof createAuthorization>[0]) { return createAuthorization(input, fixtureCapabilityAuthority(input.compiled)); }
function planScenarios(manifest: Parameters<typeof planWithAuthority>[0], compiled: Parameters<typeof planWithAuthority>[1]) { return planWithAuthority(manifest, compiled, fixtureCapabilityAuthority(compiled)); }

test('a slotted host joining a sealed Group leaves its case bound to the same deployment', () => {
  // A second host of the same model that needs a tenant slot, which no
  // post-SDK run sets; joining it raises the Group's attempt ceiling to two.
  const group = compiled.deploymentGroups.find((item) => item.groupId === SINGLE)!;
  const original = compiled.deployments.find((item) => item.deploymentId === group.deploymentIds[0])!;
  const slotted: CompiledDeployment = { ...original, deploymentId: `${original.deploymentId}-slotted-host`, slotResolverRefs: { region: { kind: 'environment', reference: 'FIXTURE_HOST_REGION' } } };
  const joined: CompiledProviderConfiguration = {
    ...compiled,
    deployments: [...compiled.deployments, slotted],
    deploymentGroups: compiled.deploymentGroups.map((item) => item !== group ? item : {
      ...item, deploymentIds: [...item.deploymentIds, slotted.deploymentId], totalNativeAttemptCeiling: 2,
    }),
  };
  assert.equal(selectPostSdkGroupDeploymentV2(joined, SINGLE).deployment.deploymentId, original.deploymentId);
  const route = createPostSdkCurrentConfigManifestV2({
    compiled: joined,
    reviewId: 'review.post-sdk.joined-binding.test',
    implementationClosureDigest: contentDigest('post-sdk-joined-binding-test.v1', {}),
    caseId: `post-sdk.joined.${SINGLE}`,
    groupId: SINGLE,
    behaviorContractIds: singleWireOperation(group).effectiveBehaviorBindings.map((binding) => binding.behaviorContractId).filter((id) => id.endsWith('.history.v1')),
  });
  assert.ok(JSON.stringify(route).includes(original.deploymentId));
  assert.ok(!JSON.stringify(route).includes(slotted.deploymentId));
});
