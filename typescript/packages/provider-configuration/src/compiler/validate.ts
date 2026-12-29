import { type UpstreamCapabilityAuthority, assertUpstreamCapabilities, UpstreamCapabilityError } from '../upstream-capabilities.js';
import { type CompiledProviderConfiguration, CompiledProviderConfigurationSchema } from '../schemas.js';
import { provedOnce, rootsKey } from '../proof-cache.js';
import { assertArtifactDigestThenSecretFree } from '../artifact-digests.js';
import { validateBehaviorRegistry, assertDegradationRuleValid, exactControlFeatures } from './behavior-registry.js';
import { indexUnique, compareId, exactJson, projectionContractKey, routingStrategyKey, modelGroupStrategyKey } from './lookups.js';
import { assertOneOperation, compiledGroupMembers, deriveGroupOperationFidelity, fallbackGroupCompatible, behaviorCapabilities } from './group-fidelity.js';
import { assertEndpointNative } from '../endpoint-native.js';
import { canonicalJson } from '../canonical-json.js';
import { assertCompiledTenantSlots } from '../tenant-slots.js';
import { assertReplayRetentionContract } from './replay-retention.js';
import { validateBinding, assertDependencyClosure, assertGroupBehaviorCoverage, narrowBehaviorBindings } from './behavior-bindings.js';
import { addressable, assertFollowUpRetryFits, assertAddressRoutes, compileModelGroups } from './model-groups.js';
import { assertLaneCarriesSignedState, assertSignedReplayReviewed } from './signed-replay.js';
import { providerManagedFallbackAuthority } from '../provider-managed-fallback.js';
import { assertDefaultSummaryAdmitted } from './deployment-groups.js';
import { ModelGroupError } from './model-group-error.js';
import { parseStrategyTreeValue, compiledStrategyTree } from '../strategy-tree.js';
import { compileOperatorModelGroupStrategy, strategyProjection } from './strategy-identity.js';
import { referencedGroupIds } from '../group-references.js';
import { assertFallbackPlans } from './fallback-plans.js';

/** Validate a compiled configuration; an unchanged one under the same immutable authority reuses its proof. */
export function validateCompiledProviderConfiguration(input: unknown, authority: UpstreamCapabilityAuthority, trustedMemberOnlyRoots?: ReadonlySet<string>, options: CompiledValidationOptions = {}): CompiledProviderConfiguration {
  return provedOnce('validate', input, authority, [rootsKey(trustedMemberOnlyRoots), options.groupFidelity ?? null],
    (content) => validateCompiledProviderConfigurationInFull(content, authority, trustedMemberOnlyRoots, options));
}

/** Runtime validation requires the caller's trusted, installed capability authority. */
/**
 * How a validator reads each Group's stored fidelity. `derived`, the default,
 * requires it to be exactly what its members derive. `stored` reads it as
 * written, for comparing a base catalogue that an older derivation produced:
 * never for an artifact that will be served.
 */
export interface CompiledValidationOptions {
  readonly groupFidelity?: 'derived' | 'stored';
}

function validateCompiledProviderConfigurationInFull(input: unknown, authority: UpstreamCapabilityAuthority, trustedMemberOnlyRoots?: ReadonlySet<string>, options: CompiledValidationOptions = {}): CompiledProviderConfiguration {
  const compiled = CompiledProviderConfigurationSchema.parse(input);
  assertArtifactDigestThenSecretFree('compiled-provider-configuration.v1', compiled);
  const behaviorRegistry = validateBehaviorRegistry({
    behaviorContracts: compiled.behaviorContractDefinitions,
    parameterDomains: compiled.parameterDomainDefinitions,
  });
  if (compiled.revisionInputs.behaviorContractRegistry.contentDigest !== authority.behaviorRegistryContentDigest) {
    throw new Error('compiled behavior registry digest does not match capability authority; install a package that declares it');
  }
  for (const deployment of compiled.deployments) {
    indexUnique(
      deployment.operations,
      (operation) => operation.operationId,
      `compiled operation in ${deployment.deploymentId}`,
    );
    assertOneOperation(deployment.deploymentId, deployment.operations.length);
    assertEndpointNative(deployment.native, deployment.adapterManifestRef.adapterId, `Compiled Deployment ${deployment.deploymentId}`);
    assertUpstreamCapabilities(deployment, authority);
  }
  for (const contract of compiled.behaviorContractDefinitions) {
    const trusted = authority.getBehaviorContract(contract.behaviorContractId);
    if (trusted === undefined || canonicalJson(contract) !== canonicalJson(trusted)) {
      const owner = compiled.deployments.find((deployment) => deployment.operations.some((operation) => operation.effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === contract.behaviorContractId)));
      if (owner !== undefined) throw new UpstreamCapabilityError(owner, `contract ${contract.behaviorContractId} definition`);
      throw new Error(`Untrusted compiled contract ${contract.behaviorContractId}`);
    }
  }
  for (const domain of compiled.parameterDomainDefinitions) {
    const trusted = authority.getParameterDomain(domain.parameterDomainId);
    if (trusted === undefined || canonicalJson(domain) !== canonicalJson(trusted)) {
      const owner = compiled.deployments.find((deployment) => deployment.operations.some((operation) => operation.effectiveBehaviorBindings.some((binding) => binding.parameterBindings.some((parameter) => parameter.parameterDomainId === domain.parameterDomainId))));
      if (owner !== undefined) throw new UpstreamCapabilityError(owner, `domain ${domain.parameterDomainId} definition`);
      throw new Error(`Untrusted compiled parameter domain ${domain.parameterDomainId}`);
    }
  }
  const referencedContracts = new Set<string>();
  const referencedDomains = new Set<string>();
  const referencedProjectionContracts = new Set<string>();
  const referencedRoutingStrategies = new Set<string>();
  indexUnique(compiled.deployments, (deployment) => deployment.deploymentId, 'compiled deployment');
  assertCompiledTenantSlots(compiled.deployments);
  for (const deployment of compiled.deployments) {
    assertEndpointNative(deployment.native, deployment.adapterManifestRef.adapterId, `Compiled Deployment ${deployment.deploymentId}`);
    for (const operation of deployment.operations) {
      assertReplayRetentionContract(operation, `Compiled ${deployment.deploymentId} operation ${operation.operationId}`);
      const admission = operation.fidelityAdmission;
      indexUnique(
        admission.requestModes,
        (requestMode) => requestMode,
        `compiled fidelity request mode in ${deployment.deploymentId}/${operation.operationId}`,
      );
      const expectedRequestModes = admission.requestModes.includes('best_effort')
        ? ['strict', 'best_effort']
        : ['strict'];
      if (!admission.requestModes.includes(admission.defaultMode)
        || canonicalJson(admission.requestModes) !== canonicalJson(expectedRequestModes)) {
        throw new Error(
          `Compiled fidelity admission in ${deployment.deploymentId}/${operation.operationId} has inconsistent default and request modes`,
        );
      }
      indexUnique(
        admission.degradationDecisions,
        (decision) => `${decision.clientDialectId}\u0000${decision.degradationId}`,
        `compiled degradation decision in ${deployment.deploymentId}/${operation.operationId}`,
      );
      if (admission.requestModes.includes('best_effort') && admission.degradationDecisions.length === 0) {
        throw new Error(
          `Compiled best-effort admission in ${deployment.deploymentId}/${operation.operationId} has no reviewed degradation decisions`,
        );
      }
      if (!admission.requestModes.includes('best_effort') && admission.degradationDecisions.length !== 0) {
        throw new Error(
          `Compiled strict-only admission in ${deployment.deploymentId}/${operation.operationId} contains degradation decisions`,
        );
      }
      for (const decision of admission.degradationDecisions) {
        assertDegradationRuleValid(decision, operation.operationId);
      }
      const retained = operation.reviewedDegradationApprovals ?? [];
      indexUnique(retained, (decision) => `${decision.clientDialectId}\0${decision.degradationId}`, 'reviewed degradation approval');
      const ordered = [...retained].sort((a, b) => compareId(a.degradationId, b.degradationId)
        || compareId(a.clientDialectId, b.clientDialectId) || compareId(a.reportCarrierId, b.reportCarrierId));
      if (!exactJson(ordered, retained)) throw new Error('Noncanonical reviewed degradation approval order');
      const retainedKeys = new Set(retained.map((decision) => canonicalJson(decision)));
      if (admission.degradationDecisions.some((decision) => !retainedKeys.has(canonicalJson(decision)))) {
        throw new Error('Active degradation decision has no identical reviewed approval');
      }
      const manifest = authority.getAdapterManifest(deployment.adapterManifestRef.adapterId, deployment.adapterManifestRef.adapterVersion);
      const trusted = manifest?.operations.find((candidate) => candidate.operationId === operation.operationId);
      const trustedRuleKeys = new Set(trusted?.degradationRules.map((rule) => canonicalJson(rule)));
      for (const decision of retained) {
        assertDegradationRuleValid(decision, operation.operationId);
        const { clientDialectId, reportCarrierId, ...rule } = decision;
        if (manifest?.trustedImplementationId !== deployment.trustedImplementationId
          || !trustedRuleKeys.has(canonicalJson(rule))
          || !trusted?.reportCarriers.some((carrier) => carrier.clientDialectId === clientDialectId
            && carrier.reportCarrierId === reportCarrierId && carrier.contractVersion === 'degradation-report.v1')) {
          throw new Error('Reviewed degradation approval does not match installed rule and report carrier');
        }
      }
      indexUnique(
        operation.effectiveBehaviorBindings,
        (binding) => binding.behaviorContractId,
        `compiled behavior binding in ${deployment.deploymentId}/${operation.operationId}`,
      );
      for (const binding of operation.effectiveBehaviorBindings) {
        validateBinding(binding, operation.operationId, behaviorRegistry, `Compiled ${deployment.deploymentId}`);
        referencedContracts.add(binding.behaviorContractId);
        for (const parameter of binding.parameterBindings) referencedDomains.add(parameter.parameterDomainId);
      }
      assertDependencyClosure(
        operation.effectiveBehaviorBindings,
        behaviorRegistry,
        `Compiled ${deployment.deploymentId}/${operation.operationId}`,
      );
    }
  }
  const deploymentsById = indexUnique(compiled.deployments, (deployment) => deployment.deploymentId, 'compiled deployment');
  const compiledProjections = indexUnique(compiled.projectionContracts, projectionContractKey, 'compiled projection contract');
  const compiledRoutingStrategies = indexUnique(compiled.routingStrategies, routingStrategyKey, 'compiled routing strategy');
  // Compilation retains every reviewed projection-ceiling definition, even
  // when this artifact has Groups for only one of an explicitly approved
  // alternate target. Keep standalone closure accounting symmetric so a
  // legitimate mixed-target projection round-trips without relying on an
  // incidental Group to reference every reviewed ceiling entry.
  for (const projection of compiled.projectionContracts) {
    for (const binding of projection.behaviorCeiling) {
      referencedContracts.add(binding.behaviorContractId);
      for (const parameter of binding.parameterBindings) referencedDomains.add(parameter.parameterDomainId);
    }
  }
  indexUnique(compiled.deploymentGroups, (group) => group.groupId, 'compiled Deployment Group');
  indexUnique(compiled.deploymentGroups.filter(addressable), (group) => `${group.publicModelId}\0${group.clientDialectId}`, 'compiled public exposure address');
  const groupsById = indexUnique(compiled.deploymentGroups, (group) => group.groupId, 'compiled Deployment Group');
  for (const group of compiled.deploymentGroups) {
    indexUnique(group.routing.withinGroupRetryableFailureClasses, (failureClass) => failureClass, `compiled within-group retry class ${group.groupId}`);
    indexUnique(group.routing.fallbackRules, (rule) => rule.failureClassId, `compiled fallback failure class ${group.groupId}`);
    for (const rule of group.routing.fallbackRules) {
      indexUnique(rule.fallbackGroupIds, (id) => id, `fallback in compiled Deployment Group ${group.groupId}`);
    }
    const { members, slices } = compiledGroupMembers(group, deploymentsById);
    const { operationId } = slices[0]!.stored;
    if (!group.enabled && group.discovery.listed) {
      throw new Error(`Disabled compiled Deployment Group ${group.groupId} cannot be discoverable`);
    }
    if (!addressable(group) && group.discovery.listed) {
      throw new Error(`Compiled Deployment Group ${group.groupId} without an address cannot be discoverable`);
    }
    for (const { stored } of slices) {
      assertLaneCarriesSignedState(`Compiled Deployment Group ${group.groupId}`, group.clientDialectId, stored.providerDialectId,
        behaviorCapabilities(stored.effectiveBehaviorBindings, behaviorRegistry));
    }
    const projection = compiledProjections.get(projectionContractKey(group.projectionContract));
    if (projection === undefined || !exactJson(projection, group.projectionContract) || group.clientDialectId !== projection.clientDialectId) {
      throw new Error(`Compiled Deployment Group ${group.groupId} references an unsealed projection contract`);
    }
    referencedProjectionContracts.add(projectionContractKey(group.projectionContract));
    indexUnique(projection.behaviorCeiling, (binding) => binding.behaviorContractId, `compiled projection behavior ceiling ${group.groupId}`);
    indexUnique(projection.fidelityCeiling.allowedRequestModes, (mode) => mode, `compiled projection fidelity mode ${group.groupId}`);
    indexUnique(projection.fidelityCeiling.allowedDegradationIds, (id) => id, `compiled projection degradation ${group.groupId}`);
    indexUnique(projection.fidelityCeiling.reportCarriers, (carrier) => `${carrier.clientDialectId}\0${carrier.reportCarrierId}`, `compiled projection report carrier ${group.groupId}`);
    const routingStrategy = compiledRoutingStrategies.get(routingStrategyKey(group.routingStrategy));
    if (routingStrategy === undefined || !exactJson(routingStrategy, group.routingStrategy)) {
      throw new Error(`Compiled Deployment Group ${group.groupId} references an unsealed routing strategy`);
    }
    referencedRoutingStrategies.add(routingStrategyKey(group.routingStrategy));
    assertFollowUpRetryFits(`Compiled Deployment Group ${group.groupId}`, routingStrategy, group.routing);
    indexUnique(routingStrategy.withinGroupRetryableFailureClasses, (failureClass) => failureClass, `compiled routing strategy retry class ${group.groupId}`);
    indexUnique(routingStrategy.fallbackEligibleFailureClasses, (failureClass) => failureClass, `compiled routing strategy fallback class ${group.groupId}`);
    for (const failureClass of group.routing.withinGroupRetryableFailureClasses) {
      if (!routingStrategy.withinGroupRetryableFailureClasses.includes(failureClass)) {
        throw new Error(`Compiled Deployment Group ${group.groupId} widens within-group retry classifications`);
      }
    }
    for (const rule of group.routing.fallbackRules) {
      if (!routingStrategy.fallbackEligibleFailureClasses.includes(rule.failureClassId)) {
        throw new Error(`Compiled Deployment Group ${group.groupId} widens fallback classifications`);
      }
    }
    const targetProjectionCeiling = projection.behaviorCeiling.filter((binding) =>
      behaviorRegistry.contracts.get(binding.behaviorContractId)?.semanticOperationId === operationId,
    );
    if (group.alwaysSendDefaultReasoningEffort && group.defaultReasoningEffort === undefined) {
      throw new Error(`Compiled Deployment Group ${group.groupId} requires a default reasoning effort to send`);
    }
    assertDefaultSummaryAdmitted(`Compiled Deployment Group ${group.groupId}`, group.defaultReasoningSummary, slices.flatMap((slice) => slice.operations), behaviorRegistry);
    for (const { stored, operations: selected, members: sliceMembers } of slices) {
      const capabilities = behaviorCapabilities(stored.effectiveBehaviorBindings, behaviorRegistry);
      if (
        (stored.operationId !== projection.semanticOperationId && !projection.targetOperationIds?.includes(stored.operationId))
        || (options.groupFidelity !== 'stored' && (
          !exactJson(stored.fidelityAdmission, deriveGroupOperationFidelity(selected, projection, exactControlFeatures(stored.effectiveBehaviorBindings, behaviorRegistry)).fidelityAdmission)
          || !exactJson(stored.reviewedDegradationApprovals ?? null, deriveGroupOperationFidelity(selected, projection, exactControlFeatures(stored.effectiveBehaviorBindings, behaviorRegistry)).reviewedDegradationApprovals ?? null)))
      ) throw new Error(`Compiled Deployment Group ${group.groupId} operation tuple is not derived from its members`);
      const shared = providerManagedFallbackAuthority(stored.effectiveBehaviorBindings, selected.map((operation) => operation.effectiveBehaviorBindings), behaviorRegistry);
      if (!exactJson(shared.bindings, stored.effectiveBehaviorBindings)) throw new Error('Compiled Group selects unavailable provider-managed fallback');
      assertGroupBehaviorCoverage(stored.effectiveBehaviorBindings, selected.map((operation) => operation.effectiveBehaviorBindings),
        stored.operationId, behaviorRegistry, `Compiled Deployment Group ${group.groupId}`);
      const projectionIntersection = narrowBehaviorBindings(
        stored.effectiveBehaviorBindings,
        targetProjectionCeiling,
        stored.operationId,
        behaviorRegistry,
        `Compiled Deployment Group ${group.groupId} projection`,
      );
      if (!exactJson(projectionIntersection, stored.effectiveBehaviorBindings)) {
        throw new Error(`Compiled Deployment Group ${group.groupId} behavior/domain intersection exceeds its projection ceiling`);
      }
      if (stored.fidelityAdmission.requestModes.some(
        (mode) => !projection.fidelityCeiling.allowedRequestModes.includes(mode),
      )) {
        throw new Error(`Compiled Deployment Group ${group.groupId} fidelity mode exceeds its projection ceiling`);
      }
      const storedApprovalKeys = new Set((stored.reviewedDegradationApprovals ?? []).map((decision) => canonicalJson(decision)));
      for (const decision of stored.fidelityAdmission.degradationDecisions) {
        if (
          !storedApprovalKeys.has(canonicalJson(decision))
          || !projection.fidelityCeiling.allowedDegradationIds.includes(decision.degradationId)
          || !projection.fidelityCeiling.reportCarriers.some(
            (carrier) => carrier.clientDialectId === decision.clientDialectId && carrier.reportCarrierId === decision.reportCarrierId,
          )
        ) throw new Error(`Compiled Deployment Group ${group.groupId} degradation report exceeds its projection ceiling`);
      }
      for (const binding of stored.effectiveBehaviorBindings) {
        validateBinding(binding, stored.operationId, behaviorRegistry, `Compiled Deployment Group ${group.groupId}`);
        referencedContracts.add(binding.behaviorContractId);
        for (const parameter of binding.parameterBindings) referencedDomains.add(parameter.parameterDomainId);
      }
      assertDependencyClosure(stored.effectiveBehaviorBindings, behaviorRegistry, `Compiled Deployment Group ${group.groupId}`);
      assertSignedReplayReviewed(`Compiled Deployment Group ${group.groupId}`, sliceMembers, capabilities);
    }
    for (const binding of targetProjectionCeiling) {
      validateBinding(binding, operationId, behaviorRegistry, `Compiled projection ${group.groupId}`);
      referencedContracts.add(binding.behaviorContractId);
      for (const parameter of binding.parameterBindings) referencedDomains.add(parameter.parameterDomainId);
    }
    if (!exactJson(group.capabilities, behaviorCapabilities(slices.flatMap((slice) => slice.stored.effectiveBehaviorBindings), behaviorRegistry))) {
      throw new Error(`Compiled Deployment Group ${group.groupId} capabilities are not its selected behavior union discovery set`);
    }
    const memberCapacity = members.reduce((sum, member) => sum + member.limits.maxNativeAttempts, 0);
    const allowedMaximum = Math.min(memberCapacity, routingStrategy.maximumNativeAttempts);
    if (group.totalNativeAttemptCeiling !== group.routing.maxTotalNativeAttempts || group.totalNativeAttemptCeiling > allowedMaximum) {
      throw new Error(`Compiled Deployment Group ${group.groupId} has an invalid native-attempt ceiling`);
    }
    if (group.routing.fallbackRules.length > 0 && group.routing.maxRequestNativeAttempts === undefined) {
      throw new Error(`Compiled Deployment Group ${group.groupId} requires an explicit request attempt budget for cross-group fallback`);
    }
    for (const fallbackId of group.routing.fallbackRules.flatMap((rule) => rule.fallbackGroupIds)) {
      const fallback = groupsById.get(fallbackId);
      if (fallback === undefined || !fallback.enabled) throw new Error(`Compiled Deployment Group ${group.groupId} has an inactive fallback`);
      if (
        fallback.canonicalModelId !== group.canonicalModelId
        || !exactJson(fallback.projectionContract, group.projectionContract)
        || !exactJson(fallback.routingStrategy, group.routingStrategy)
        || !fallbackGroupCompatible(fallback, group, behaviorRegistry)
      ) throw new Error(`Compiled Deployment Group ${group.groupId} has a cross-protocol or continuation-incompatible fallback`);
    }
  }
  assertAddressRoutes(compiled.deploymentGroups, groupsById, 'Compiled Deployment Group');
  assertFallbackPlans(compiled.deploymentGroups, groupsById);
  if ((compiled.modelGroups !== undefined && compiled.revisionInputs.modelGroupStrategyRegistryDigest === undefined)
    || (compiled.modelGroups === undefined) !== (compiled.modelGroupStrategies === undefined)) {
    throw new Error('Compiled ModelGroups need their strategies and their registry digest');
  }
  if (compiled.modelGroups !== undefined) {
    const strategies = compiled.modelGroupStrategies!;
    const strategiesByVersion = indexUnique(strategies, modelGroupStrategyKey, 'compiled ModelGroup strategy');
    const referencedModelGroupStrategies = new Set<string>();
    const authored = compiled.modelGroups.map((group) => {
      const sealed = strategiesByVersion.get(modelGroupStrategyKey(group.modelGroupStrategy));
      if (sealed === undefined || !exactJson(sealed, group.modelGroupStrategy)) {
        throw new ModelGroupError(group.modelGroupId, 'references an unsealed ModelGroup strategy');
      }
      referencedModelGroupStrategies.add(modelGroupStrategyKey(sealed));
      const parsed = parseStrategyTreeValue(compiledStrategyTree(sealed), {});
      if (!parsed.success) throw new ModelGroupError(group.modelGroupId, 'has an invalid strategy tree');
      const expected = group.strategySource === 'operator'
        ? compileOperatorModelGroupStrategy(sealed.modelGroupStrategyId, parsed.value)
        : strategyProjection(sealed.modelGroupStrategyId, sealed.modelGroupStrategyVersion, parsed.value);
      if (!exactJson(sealed, expected)) throw new ModelGroupError(group.modelGroupId, 'has an inconsistent strategy tree');
      const { modelGroupStrategy: _strategy, strategySource: _source, clientDialects: _dialects, ...rest } = group;
      return { ...rest, strategyRef: group.strategySource === 'operator' ? { operator: sealed.modelGroupStrategyId } : { modelGroupStrategyId: sealed.modelGroupStrategyId, modelGroupStrategyVersion: sealed.modelGroupStrategyVersion } };
    });
    const operator = Object.fromEntries(strategies.map((strategy) => [strategy.modelGroupStrategyId, compiledStrategyTree(strategy)]));
    const rederived = compileModelGroups(authored, compiled.deploymentGroups, compiled.deployments, strategies, { kind: 'validation' }, operator, [], new Map(strategies.map((entry) => [entry.modelGroupStrategyId, entry])));
    if (!exactJson(rederived, compiled.modelGroups)) {
      throw new Error('Compiled ModelGroups are not derived from their DeploymentGroups');
    }
    if (referencedModelGroupStrategies.size !== strategies.length) {
      throw new Error('Compiled provider configuration contains unreferenced ModelGroup strategies');
    }
  }
  const referencedGroups = referencedGroupIds(compiled);
  for (const group of compiled.deploymentGroups) {
    if (!addressable(group) && !referencedGroups.has(group.groupId) && !trustedMemberOnlyRoots?.has(group.groupId)) {
      throw new Error(`Unreachable Deployment Group ${group.groupId}: it has no address, and no fallback rule or ModelGroup member names it`);
    }
  }
  if (
    referencedProjectionContracts.size !== compiled.projectionContracts.length
    || compiled.projectionContracts.some((contract) => !referencedProjectionContracts.has(projectionContractKey(contract)))
  ) throw new Error('Compiled provider configuration contains unreferenced projection contracts');
  if (
    referencedRoutingStrategies.size !== compiled.routingStrategies.length
    || compiled.routingStrategies.some((strategy) => !referencedRoutingStrategies.has(routingStrategyKey(strategy)))
  ) throw new Error('Compiled provider configuration contains unreferenced routing strategies');
  if (
    referencedContracts.size !== compiled.behaviorContractDefinitions.length ||
    compiled.behaviorContractDefinitions.some((definition) => !referencedContracts.has(definition.behaviorContractId))
  ) {
    throw new Error('Compiled provider configuration contains unreferenced behavior contract definitions');
  }
  if (
    referencedDomains.size !== compiled.parameterDomainDefinitions.length ||
    compiled.parameterDomainDefinitions.some((definition) => !referencedDomains.has(definition.parameterDomainId))
  ) {
    throw new Error('Compiled provider configuration contains unreferenced parameter domain definitions');
  }
  return compiled;
}
