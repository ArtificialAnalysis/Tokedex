import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import { createPostSdkArtifactRichRepresentativesV2, createPostSdkArtifactTextStreamRepresentativesV2 } from './artifact-representatives-v2.js';
import { createPostSdkOfflinePublicRichInventoryV2 } from './offline-public-rich-inventory-v2.js';
import { createPostSdkOfflinePublicTextStreamInventoryV2 } from './offline-public-text-stream-inventory-v2.js';
import { postSdkReachableDeploymentsV2, selectPostSdkGroupDeploymentV2 } from './binding-v2.js';

/**
 * A cell a runner executes: its Group's only reachable host is the cell's own
 * deployment, and that deployment binds the cell's behaviors. A Group's
 * behaviors are the union of its members', so one the reachable member does
 * not bind is served only by a host this harness cannot reach.
 */
function executable(compiled: typeof COMPILED_PROVIDER_CONFIGURATION, cell: { groupId: string; deploymentId: string; behaviorContractIds?: readonly string[] }): boolean {
  const group = compiled.deploymentGroups.find((entry) => entry.groupId === cell.groupId)!;
  const reachable = postSdkReachableDeploymentsV2(compiled, group);
  if (new Set(reachable.map((member) => member.endpointId)).size !== 1) return false;
  const member = reachable.find((entry) => entry.deploymentId === cell.deploymentId);
  if (member === undefined) return false;
  const bound = new Set(member.operations.find((entry) => entry.operationId === singleWireOperation(group).operationId)
    ?.effectiveBehaviorBindings.map((binding) => binding.behaviorContractId) ?? []);
  return (cell.behaviorContractIds ?? []).every((id) => bound.has(id));
}

test('artifact representatives retain native transports and distinct tool-state transcripts without sweeping every model', () => {
  const compiled = COMPILED_PROVIDER_CONFIGURATION;
  const text = createPostSdkArtifactTextStreamRepresentativesV2(compiled);
  const rich = createPostSdkArtifactRichRepresentativesV2(compiled);
  assert.deepEqual(text, createPostSdkArtifactTextStreamRepresentativesV2({ ...compiled, deploymentGroups: [...compiled.deploymentGroups].reverse() }));
  assert.deepEqual(rich, createPostSdkArtifactRichRepresentativesV2({ ...compiled, deploymentGroups: [...compiled.deploymentGroups].reverse() }));
  assert.ok(text.length < createPostSdkOfflinePublicTextStreamInventoryV2(compiled).length / 2);
  assert.ok(rich.length < createPostSdkOfflinePublicRichInventoryV2(compiled).length / 2);
  const transport = (cell: { deploymentId: string; clientDialectId: string; stream: boolean }) => {
    const deployment = compiled.deployments.find((entry) => entry.deploymentId === cell.deploymentId)!;
    return JSON.stringify([cell.clientDialectId, deployment.adapterManifestRef, deployment.providerApiOrigin, cell.stream]);
  };
  // A Group reaching several hosts is never a representative, nor is a member a run cannot reach.
  const oneHost = (cell: { groupId: string; deploymentId: string }) => executable(compiled, cell);
  assert.ok([...text, ...rich].every(oneHost));
  assert.deepEqual(new Set(text.map(transport)), new Set(createPostSdkOfflinePublicTextStreamInventoryV2(compiled).filter(oneHost).map(transport)));
  const transcript = (cell: (typeof rich)[number]) => {
    const deployment = compiled.deployments.find((entry) => entry.deploymentId === cell.deploymentId)!;
    return JSON.stringify([cell.clientDialectId, deployment.adapterManifestRef, deployment.native, cell.behaviorContractIds, cell.parameterValues, cell.chatConventionIds]);
  };
  assert.deepEqual(new Set(rich.map(transcript)), new Set(createPostSdkOfflinePublicRichInventoryV2(compiled).filter(oneHost).map(transcript)));
});

test('an omitted model gets its own artifact representative when its native path or continuation contract changes', () => {
  const compiled = COMPILED_PROVIDER_CONFIGURATION;
  const selected = new Set(createPostSdkArtifactTextStreamRepresentativesV2(compiled).map((cell) => cell.deploymentId));
  const omitted = createPostSdkOfflinePublicTextStreamInventoryV2(compiled).find((cell) => !selected.has(cell.deploymentId))!;
  assert.ok(omitted);
  const changedOrigin = {
    ...compiled,
    deployments: compiled.deployments.map((deployment) => deployment.deploymentId === omitted.deploymentId
      ? { ...deployment, providerApiOrigin: 'https://artifact-fixture.invalid/alternate-prefix' }
      : deployment),
  };
  const changedContinuation = {
    ...compiled,
    deployments: compiled.deployments.map((deployment) => deployment.deploymentId === omitted.deploymentId
      ? { ...deployment, operations: deployment.operations.map((operation) => ({ ...operation, continuationDomainId: 'artifact-fixture-continuation' })) }
      : deployment),
  };
  for (const candidate of [changedOrigin, changedContinuation]) {
    assert.ok(createPostSdkArtifactTextStreamRepresentativesV2(candidate).some((cell) => cell.groupId === omitted.groupId));
  }
});

test('every artifact representative passes the runners\' sealed binding, judged on its Group as authored', () => {
  const compiled = COMPILED_PROVIDER_CONFIGURATION;
  const selected = [...createPostSdkArtifactTextStreamRepresentativesV2(compiled), ...createPostSdkArtifactRichRepresentativesV2(compiled)];
  assert.ok(selected.length > 0);
  for (const cell of selected) {
    assert.equal(selectPostSdkGroupDeploymentV2(compiled, cell.groupId).deployment.deploymentId, cell.deploymentId, cell.id);
  }
  // A signer needs a tenant slot no run sets: it never serves a representative,
  // and a Group it joins is judged on the members a run reaches.
  const signer = (id: string) => compiled.deployments.find((entry) => entry.deploymentId === id)!.operations.some((operation) => operation.authProfile?.type === 'aws-sigv4');
  assert.ok(compiled.deployments.some((deployment) => signer(deployment.deploymentId)));
  assert.ok(!selected.some((cell) => signer(cell.deploymentId)));
});
