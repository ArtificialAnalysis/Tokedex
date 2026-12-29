import type {
  CompiledOperationContract,
  TenantConfiguration,
  CompiledDeployment,
  ProjectionContractRegistrySnapshot,
  RoutingStrategyRegistrySnapshot,
  CompiledDeploymentGroup,
} from '../schemas.js';
import { sendsCustomToolAsStringFunction } from '../group-operations.js';
import { type BehaviorRegistryIndex, exactControlFeatures } from './behavior-registry.js';
import { admitsDefaultReasoningSummary } from '../behavior-coverage.js';
import { indexUnique, projectionContractKey, routingStrategyKey, compareId, exactJson } from './lookups.js';
import { addressable, assertFollowUpRetryFits, deploymentGroupNativeAttemptCeiling, assertAddressRoutes } from './model-groups.js';
import { deriveGroupOperationFidelity, fallbackGroupCompatible, groupWires, behaviorCapabilities, sliceSelections } from './group-fidelity.js';
import { assertLaneCarriesSignedState, assertSignedReplayReviewed } from './signed-replay.js';
import { narrowBehaviorBindings, assertGroupBehaviorCoverage } from './behavior-bindings.js';
import { providerManagedFallbackAuthority } from '../provider-managed-fallback.js';

function assertCustomToolRepresentationReviewed(
  label: string,
  clientDialectId: string,
  operation: Pick<CompiledOperationContract, 'providerDialectId' | 'continuationDomainId' | 'effectiveBehaviorBindings'>,
  fidelityAdmission: CompiledOperationContract['fidelityAdmission'],
  capabilities: readonly string[],
): void {
  if (!capabilities.includes('tools.custom-roundtrip') || !sendsCustomToolAsStringFunction(operation)) return;
  const reviewed = fidelityAdmission.degradationDecisions.some((decision) => decision.clientDialectId === clientDialectId
    && decision.action === 'approximate' && decision.when.semanticFeatureId === 'operational.custom-tool' && decision.when.canonicalPath === '$.tools');
  if (!reviewed) {
    throw new Error(`${label} admits tools.custom-roundtrip on ${operation.providerDialectId}, which sends a custom tool as a string function, without that approximation reviewed for ${clientDialectId}`);
  }
}

export function assertDefaultSummaryAdmitted(
  label: string,
  summary: string | undefined,
  operations: readonly Pick<CompiledOperationContract, 'effectiveBehaviorBindings'>[],
  registry: BehaviorRegistryIndex,
): void {
  if (summary === undefined) return;
  const admitted = operations.some((operation) => admitsDefaultReasoningSummary(operation.effectiveBehaviorBindings, summary, (id) => registry.domains.get(id)?.domain));
  if (!admitted) throw new Error(`${label} default reasoning summary ${summary} is admitted by no member`);
}

export function compileDeploymentGroups(
  groups: TenantConfiguration['deploymentGroups'],
  deployments: readonly CompiledDeployment[],
  behaviorRegistry: BehaviorRegistryIndex,
  projectionRegistry: ProjectionContractRegistrySnapshot,
  routingRegistry: RoutingStrategyRegistrySnapshot,
): CompiledDeploymentGroup[] {
  indexUnique(groups, (group) => group.groupId, 'Deployment Group');
  indexUnique(groups.filter(addressable), (group) => `${group.publicModelId}\0${group.clientDialectId}`, 'public exposure address');
  const deploymentsById = indexUnique(deployments, (deployment) => deployment.deploymentId, 'compiled deployment');
  const projectionsByVersion = indexUnique(projectionRegistry.contracts, projectionContractKey, 'projection contract');
  const strategiesByVersion = indexUnique(routingRegistry.strategies, routingStrategyKey, 'routing strategy');
  for (const projection of projectionRegistry.contracts) {
    indexUnique(projection.behaviorCeiling, (binding) => binding.behaviorContractId, `projection behavior ceiling ${projection.projectionContractId}`);
    indexUnique(projection.fidelityCeiling.allowedRequestModes, (mode) => mode, `projection fidelity mode ${projection.projectionContractId}`);
    indexUnique(projection.fidelityCeiling.allowedDegradationIds, (id) => id, `projection degradation ${projection.projectionContractId}`);
    indexUnique(projection.fidelityCeiling.reportCarriers, (carrier) => `${carrier.clientDialectId}\0${carrier.reportCarrierId}`, `projection report carrier ${projection.projectionContractId}`);
  }
  for (const strategy of routingRegistry.strategies) {
    indexUnique(strategy.withinGroupRetryableFailureClasses, (failureClass) => failureClass, `routing strategy retry class ${strategy.routingStrategyId}`);
    indexUnique(strategy.fallbackEligibleFailureClasses, (failureClass) => failureClass, `routing strategy fallback class ${strategy.routingStrategyId}`);
  }
  const compiled = groups.map((group) => {
    indexUnique(group.deploymentIds, (id) => id, `deployment member in Deployment Group ${group.groupId}`);
    indexUnique(group.behaviorSelections, (binding) => binding.behaviorContractId, `behavior selection in Deployment Group ${group.groupId}`);
    for (const rule of group.routing.fallbackRules) {
      indexUnique(rule.fallbackGroupIds, (id) => id, `fallback in Deployment Group ${group.groupId}`);
    }
    indexUnique(group.routing.withinGroupRetryableFailureClasses, (failureClass) => failureClass, `within-group retry class in Deployment Group ${group.groupId}`);
    indexUnique(group.routing.fallbackRules, (rule) => rule.failureClassId, `fallback failure class in Deployment Group ${group.groupId}`);
    const members = group.deploymentIds.map((deploymentId) => {
      const deployment = deploymentsById.get(deploymentId);
      if (deployment === undefined) throw new Error(`Public exposure Group ${group.groupId} references unknown deployment ${deploymentId}`);
      if (!deployment.enabled) throw new Error(`Public exposure Group ${group.groupId} references disabled deployment ${deploymentId}`);
      return deployment;
    });
    const [firstMember, ...remainingMembers] = members;
    if (firstMember === undefined) throw new Error(`Public exposure Group ${group.groupId} has no deployment members`);
    if (remainingMembers.some((member) => member.modelId !== firstMember.modelId)) {
      throw new Error(`Public exposure Group ${group.groupId} mixes canonical models`);
    }
    if (!group.enabled && group.discovery.listed) {
      throw new Error(`Disabled Deployment Group ${group.groupId} cannot be discoverable`);
    }
    const projection = projectionsByVersion.get(projectionContractKey(group.projectionContractRef));
    if (projection === undefined) throw new Error(`Public exposure Group ${group.groupId} references unknown projection contract`);
    if (group.clientDialectId !== projection.clientDialectId || group.operationId !== projection.semanticOperationId) {
      throw new Error(`Public exposure Group ${group.groupId} does not match its projection contract dialect or operation`);
    }
    const routingStrategy = strategiesByVersion.get(routingStrategyKey(group.routing.routingStrategyRef));
    if (routingStrategy === undefined) throw new Error(`Public exposure Group ${group.groupId} references unknown routing strategy`);
    if (group.routing.maxTotalNativeAttempts > routingStrategy.maximumNativeAttempts) {
      throw new Error(`Public exposure Group ${group.groupId} widens its routing strategy attempt maximum`);
    }
    assertFollowUpRetryFits(`Public exposure Group ${group.groupId}`, routingStrategy, group.routing);
    for (const failureClass of group.routing.withinGroupRetryableFailureClasses) {
      if (!routingStrategy.withinGroupRetryableFailureClasses.includes(failureClass)) {
        throw new Error(`Public exposure Group ${group.groupId} widens within-group retry classifications`);
      }
    }
    for (const rule of group.routing.fallbackRules) {
      if (!routingStrategy.fallbackEligibleFailureClasses.includes(rule.failureClassId)) {
        throw new Error(`Public exposure Group ${group.groupId} widens fallback classifications`);
      }
    }
    const targetOperationId = group.targetOperationId ?? group.operationId;
    if (
      targetOperationId !== projection.semanticOperationId
      && !projection.targetOperationIds?.includes(targetOperationId)
    ) throw new Error(`Public exposure Group ${group.groupId} selects a target operation not reviewed by its projection contract`);
    // A public projection may explicitly review more than one canonical target
    // operation. Only the slice for this Group's sealed target participates;
    // unrelated ceiling entries must not masquerade as selected behavior.
    const targetProjectionCeiling = projection.behaviorCeiling.filter((binding) =>
      behaviorRegistry.contracts.get(binding.behaviorContractId)?.semanticOperationId === targetOperationId,
    );
    const label = `Public exposure Group ${group.groupId}`;
    const wires = groupWires(group.groupId, members, targetOperationId, label);
    const selected = wires.flatMap((wire) => wire.operations);
    for (const wire of wires) {
      assertLaneCarriesSignedState(label, projection.clientDialectId, wire.first.providerDialectId, behaviorCapabilities(
        wires.length === 1 ? group.behaviorSelections : sliceSelections(group.behaviorSelections, wire, behaviorRegistry, label), behaviorRegistry));
    }
    // A projection owns the public protocol; a selected deployment operation
    // owns the native provider protocol.  They intentionally need not be the
    // same operation: the canonical engine is the reviewed bridge between
    // them. Member protocol equality, common fidelity, the projection ceiling and
    // aggregate selected-member behavior coverage remain admission authority.
    const projectionBindings = narrowBehaviorBindings(group.behaviorSelections, targetProjectionCeiling, targetOperationId, behaviorRegistry,
      `Public exposure Group ${group.groupId} projection`);
    if (wires.length > 1) {
      // Each slice drops what its members don't bind, so a selection no slice
      // keeps has to be refused against the whole Group.
      assertGroupBehaviorCoverage(projectionBindings, selected.map((operation) => operation.effectiveBehaviorBindings), targetOperationId, behaviorRegistry, label);
    }
    const slices = wires.map((wire) => {
      const { first, operations } = wire;
      const memberBindings = operations.map((operation) => operation.effectiveBehaviorBindings);
      const selections = wires.length === 1 ? projectionBindings : sliceSelections(projectionBindings, wire, behaviorRegistry, label);
      const { bindings } = providerManagedFallbackAuthority(selections, memberBindings, behaviorRegistry);
      const capabilities = behaviorCapabilities(bindings, behaviorRegistry);
      const fidelity = deriveGroupOperationFidelity(operations, projection, exactControlFeatures(bindings, behaviorRegistry));
      assertGroupBehaviorCoverage(bindings, memberBindings, targetOperationId, behaviorRegistry, label);
      assertSignedReplayReviewed(label, wire.members, capabilities);
      assertCustomToolRepresentationReviewed(label, group.clientDialectId,
        { ...first, effectiveBehaviorBindings: [...first.effectiveBehaviorBindings, ...bindings] }, fidelity.fidelityAdmission, capabilities);
      return { first, bindings, fidelity };
    });
    if (group.alwaysSendDefaultReasoningEffort && group.defaultReasoningEffort === undefined) {
      throw new Error(`Public exposure Group ${group.groupId} requires a default reasoning effort to send`);
    }
    assertDefaultSummaryAdmitted(`Public exposure Group ${group.groupId}`, group.defaultReasoningSummary, selected, behaviorRegistry);
    const memberCapacity = members.reduce((sum, member) => sum + member.limits.maxNativeAttempts, 0);
    const totalNativeAttemptCeiling = deploymentGroupNativeAttemptCeiling(group);
    const allowedMaximum = Math.min(memberCapacity, routingStrategy.maximumNativeAttempts);
    if (totalNativeAttemptCeiling > allowedMaximum) {
      throw new Error(`Public exposure Group ${group.groupId} exceeds its member or trusted-strategy attempt ceiling`);
    }
    const capabilities = behaviorCapabilities(slices.flatMap((slice) => slice.bindings), behaviorRegistry);
    return {
      groupId: group.groupId,
      clientDialectId: group.clientDialectId,
      publicModelId: group.publicModelId,
      ...(group.addressable === undefined ? {} : { addressable: group.addressable }),
      enabled: group.enabled,
      discovery: group.discovery,
      projectionContract: projection,
      routingStrategy,
      routing: {
        maxTotalNativeAttempts: group.routing.maxTotalNativeAttempts,
        withinGroupRetryableFailureClasses: group.routing.withinGroupRetryableFailureClasses,
        fallbackRules: group.routing.fallbackRules,
        ...(group.routing.maxRequestNativeAttempts === undefined
          ? {}
          : { maxRequestNativeAttempts: group.routing.maxRequestNativeAttempts }),
        ...(group.routing.whenUnavailableGroupId === undefined ? {} : { whenUnavailableGroupId: group.routing.whenUnavailableGroupId }),
        ...(group.routing.capabilityRoutes === undefined ? {} : { capabilityRoutes: group.routing.capabilityRoutes }),
      },
      deploymentIds: group.deploymentIds,
      canonicalModelId: firstMember.modelId,
      capabilities,
      totalNativeAttemptCeiling,
      continuationPolicyId: wires[0]!.first.continuationPolicyId,
      ...(group.defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort: group.defaultReasoningEffort }),
      ...(group.alwaysSendDefaultReasoningEffort ? { alwaysSendDefaultReasoningEffort: true as const } : {}),
      ...(group.defaultReasoningSummary === undefined ? {} : { defaultReasoningSummary: group.defaultReasoningSummary }),
      operations: slices.map(({ first, bindings, fidelity: { fidelityAdmission, ...approvals } }) => ({
        operationId: first.operationId,
        // The selected operation remains the independent provider target; the
        // projection wire tuple is retained separately on projectionContract.
        providerDialectId: first.providerDialectId,
        nativeOperationId: first.nativeOperationId,
        requestContractId: first.requestContractId,
        responseContractId: first.responseContractId,
        streamContractId: first.streamContractId,
        replayContractId: first.replayContractId,
        ...(first.replayRetentionMs === undefined ? {} : { replayRetentionMs: first.replayRetentionMs }),
        errorContractId: first.errorContractId,
        continuationDomainId: first.continuationDomainId,
        effectiveBehaviorBindings: bindings,
        fidelityAdmission,
        ...approvals,
      })),
    };
  });
  const byId = indexUnique(compiled, (group) => group.groupId, 'compiled Deployment Group');
  for (const group of compiled) {
    indexUnique(group.routing.fallbackRules, (rule) => rule.failureClassId, `fallback failure class in Deployment Group ${group.groupId}`);
    const directFallbackIds = group.routing.fallbackRules.flatMap((rule) => rule.fallbackGroupIds);
    if (directFallbackIds.length > 0 && group.routing.maxRequestNativeAttempts === undefined) {
      throw new Error(`Public exposure Group ${group.groupId} requires an explicit request attempt budget for cross-group fallback`);
    }
    for (const targetId of directFallbackIds) {
      const target = byId.get(targetId);
      if (target === undefined) throw new Error(`Public exposure Group ${group.groupId} references unknown fallback ${targetId}`);
      if (!target.enabled) throw new Error(`Public exposure Group ${group.groupId} references disabled fallback ${targetId}`);
      if (
        target.clientDialectId !== group.clientDialectId
        || target.canonicalModelId !== group.canonicalModelId
        || !exactJson(target.projectionContract, group.projectionContract)
        || !exactJson(target.routingStrategy, group.routingStrategy)
        || !fallbackGroupCompatible(target, group, behaviorRegistry)
      ) throw new Error(`Public exposure Group ${group.groupId} has a cross-protocol or continuation-incompatible fallback`);
    }
  }
  assertAddressRoutes(compiled, byId, 'Public exposure Group');
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (groupId: string): void => {
    if (visiting.has(groupId)) throw new Error(`Public exposure Group fallback cycle at ${groupId}`);
    if (visited.has(groupId)) return;
    visiting.add(groupId);
    const group = byId.get(groupId);
    if (group === undefined) throw new Error(`Unknown Deployment Group ${groupId}`);
    for (const targetId of group.routing.fallbackRules.flatMap((rule) => rule.fallbackGroupIds)) visit(targetId);
    visiting.delete(groupId);
    visited.add(groupId);
  };
  for (const group of compiled) visit(group.groupId);
  const reachableAttemptCapacity = (groupId: string, seen = new Set<string>()): number => {
    if (seen.has(groupId)) throw new Error(`Public exposure Group fallback cycle at ${groupId}`);
    const group = byId.get(groupId);
    if (group === undefined) throw new Error(`Unknown Deployment Group ${groupId}`);
    const nextSeen = new Set(seen).add(groupId);
    const fallbackPathCapacity = group.routing.fallbackRules.reduce(
      (maximum, rule) => Math.max(
        maximum,
        rule.fallbackGroupIds.reduce((sum, targetId) => sum + reachableAttemptCapacity(targetId, nextSeen), 0),
      ),
      0,
    );
    return group.totalNativeAttemptCeiling + fallbackPathCapacity;
  };
  for (const group of compiled) {
    if (
      group.routing.fallbackRules.length > 0
      && group.routing.maxRequestNativeAttempts !== reachableAttemptCapacity(group.groupId)
    ) throw new Error(`Public exposure Group ${group.groupId} request attempt budget must equal its reachable fallback plan`);
  }
  return compiled.sort((left, right) => compareId(left.groupId, right.groupId));
}
