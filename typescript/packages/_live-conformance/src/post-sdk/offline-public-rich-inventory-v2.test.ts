import { memberSlice, singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { validateCompiledAuthority as validateCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-authority';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import { TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID } from '@tokedex/engine';
import { createPostSdkOfflinePublicRichInventoryV2 } from './offline-public-rich-inventory-v2.js';

test('offline public rich inventory derives every admitted Group and rejects missing capability admission', () => {
  const compiled = validateCompiledProviderConfiguration(COMPILED_PROVIDER_CONFIGURATION);
  const cells = createPostSdkOfflinePublicRichInventoryV2(compiled);
  const capabilityOf = new Map(compiled.behaviorContractDefinitions.map((definition) => [definition.behaviorContractId, definition.capabilityId]));
  // A provider dialect the suite has no fixtures for is skipped and named elsewhere.
  const tooled = (slice: (typeof compiled.deploymentGroups)[number]['operations'][number]) =>
    ['anthropic.messages', 'google.generate-content', 'openai.chat-completions', 'openai.responses'].includes(slice.providerDialectId)
    && slice.effectiveBehaviorBindings.some((binding) => capabilityOf.get(binding.behaviorContractId) === 'tools.function-roundtrip');
  const toolGroups = compiled.deploymentGroups.filter((group) => group.enabled && group.discovery.listed
    && ['anthropic.messages', 'openai.chat-completions', 'openai.responses'].includes(group.clientDialectId)
    && group.operations.some(tooled));
  assert.ok(toolGroups.length > 0);
  // One cell per distinct endpoint of a Group: deployments of one endpoint
  // share one. A member that presents no static key (it signs each request,
  // or exchanges its key for a token) has no offline cell.
  const endpointMembers = (group: (typeof toolGroups)[number]) => {
    const endpoints = new Set<string>();
    return group.deploymentIds.filter((id) => {
      const deployment = compiled.deployments.find((candidate) => candidate.deploymentId === id);
      if (deployment?.operations.some((operation) => ['aws-sigv4', 'oauth2-jwt-bearer'].includes(operation.authProfile?.type ?? ''))) return false;
      const endpointId = deployment?.endpointId;
      if (deployment === undefined || endpointId === undefined || endpoints.has(endpointId) || !tooled(memberSlice(group, deployment))) return false;
      endpoints.add(endpointId);
      return true;
    });
  };
  assert.deepEqual(cells.map((cell) => cell.groupId), toolGroups.flatMap((group) => endpointMembers(group).map(() => group.groupId)).sort());
  // Match the packed SDK's native-route deduplication, independently of inventory output.
  const expectedRoutes = new Set(toolGroups.flatMap((group) => endpointMembers(group).map((deploymentId) => {
    const deployment = compiled.deployments.find((candidate) => candidate.deploymentId === deploymentId);
    assert.ok(deployment, `missing selected compiled deployment for ${group.groupId}`);
    const operation = deployment.operations.find((candidate) => candidate.operationId === memberSlice(group, deployment).operationId);
    assert.ok(operation, `missing selected compiled operation for ${group.groupId}`);
    return [deployment.deploymentId, operation.operationId, group.canonicalModelId, deployment.upstreamModelId, operation.providerDialectId].join('\u0000');
  })));
  const actualRoutes = new Set(cells.map((cell) => [cell.deploymentId, cell.operationId, cell.canonicalModelId, cell.upstreamModelId, cell.providerDialectId].join('\u0000')));
  assert.deepEqual(actualRoutes, expectedRoutes, 'packed SDK native routes must match compiled public tool Groups: missing or extra route');
  // A Group that pins effort none for tools states it, whatever else its effort domain admits.
  const domainOf = new Map(compiled.parameterDomainDefinitions.map((definition) => [definition.parameterDomainId, definition.domain]));
  const effortNone = (group: (typeof toolGroups)[number]) => {
    const efforts = singleWireOperation(group).effectiveBehaviorBindings
      .filter((binding) => capabilityOf.get(binding.behaviorContractId) === 'reasoning.control')
      .flatMap((binding) => binding.parameterBindings.filter((parameter) => parameter.parameterId === 'reasoning.effort')
        .map((parameter) => ({ behaviorContractId: binding.behaviorContractId, domain: domainOf.get(parameter.parameterDomainId) })));
    return efforts.length > 0 && efforts.every(({ domain }) => domain?.kind === 'enum' && domain.values.includes('none'))
      ? efforts.map(({ behaviorContractId }) => ({ behaviorContractId, parameterId: 'reasoning.effort', value: 'none' }))
      : undefined;
  };
  const pinsTools = new Set(toolGroups.filter((group) => group.operations.flatMap((slice) => slice.fidelityAdmission.degradationDecisions)
    .some((decision) => decision.degradationId === TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID)).map((group) => group.groupId));
  // The shipped catalogue need not carry the pin, so one Chat tool Group is given it.
  const pinnable = toolGroups.find((group) => group.operations.length === 1 && group.clientDialectId === 'openai.chat-completions' && !pinsTools.has(group.groupId) && effortNone(group) !== undefined);
  assert.ok(pinnable);
  const pin = { degradationId: TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID } as unknown as (typeof pinnable.operations[number]['fidelityAdmission']['degradationDecisions'])[number];
  const pinned = createPostSdkOfflinePublicRichInventoryV2({ ...compiled, deploymentGroups: compiled.deploymentGroups.map((group) => group === pinnable ? { ...group, operations: [{ ...singleWireOperation(group), fidelityAdmission: { ...singleWireOperation(group).fidelityAdmission, degradationDecisions: [...singleWireOperation(group).fidelityAdmission.degradationDecisions, pin] } }] } : group) })
    .filter((cell) => cell.groupId === pinnable.groupId);
  assert.ok(pinned.length > 0);
  for (const cell of pinned) assert.deepEqual(cell.parameterValues, effortNone(pinnable));
  const first = compiled.deploymentGroups.find((group) => group.groupId === cells[0]!.groupId)!;
  const hostile = { ...compiled, deploymentGroups: compiled.deploymentGroups.map((group) => group.groupId === first.groupId ? { ...group, operations: [{ ...singleWireOperation(group), effectiveBehaviorBindings: singleWireOperation(group).effectiveBehaviorBindings.filter((binding) => binding.behaviorContractId !== 'behavior.chat.history.v1' && binding.behaviorContractId !== 'behavior.responses.history.v1') }] } : group) };
  assert.throws(() => createPostSdkOfflinePublicRichInventoryV2(hostile), /history admission/);
  // A Group that admits neither function tools nor history has no transcript, and is skipped rather than refused.
  const noTools = { ...compiled, deploymentGroups: compiled.deploymentGroups.map((group) => group.groupId === first.groupId ? { ...group, operations: [{ ...singleWireOperation(group), effectiveBehaviorBindings: singleWireOperation(group).effectiveBehaviorBindings.filter((binding) => !['conversation.history', 'tools.function-roundtrip'].includes(capabilityOf.get(binding.behaviorContractId) ?? '')) }] } : group) };
  assert.ok(!createPostSdkOfflinePublicRichInventoryV2(noTools).some((cell) => cell.groupId === first.groupId));
  const google = compiled.deploymentGroups.find((group) => group.groupId === cells.find((cell) => cell.providerDialectId === 'google.generate-content')!.groupId)!;
  const missingSignedState = { ...compiled, deploymentGroups: compiled.deploymentGroups.map((group) => group === google ? { ...group, operations: [{ ...singleWireOperation(group), effectiveBehaviorBindings: singleWireOperation(group).effectiveBehaviorBindings.filter((binding) => binding.behaviorContractId !== 'behavior.google.generate-content.opaque-signed-tool-continuation.v1') }] } : group) };
  assert.throws(() => createPostSdkOfflinePublicRichInventoryV2(missingSignedState), /Google signed-tool replay contract/);
  for (const cell of cells) assert.deepEqual(cell.parameterValues, cell.providerDialectId === 'google.generate-content'
    ? [{ behaviorContractId: 'behavior.google.generate-content.opaque-signed-tool-continuation.v1', parameterId: 'continuation.signed-state-kind', value: 'thought-signature' }]
    : pinsTools.has(cell.groupId)
      ? effortNone(toolGroups.find((group) => group.groupId === cell.groupId)!)
      : []);
});
