import { assertCatalogueUpstreamCapabilities, assertUpstreamCapabilities, createUpstreamCapabilityAuthority, type UpstreamCapabilityAuthority, UpstreamCapabilityError } from './upstream-capabilities.js';
import {
  assertArtifactDigest,
  assertArtifactDigestThenSecretFree,
  assertSecretFreeSealedArtifacts,
  contentDigest,
  sealArtifact,
} from './artifact-digests.js';
import {
  canonicalJson,
  type JsonValue,
} from './canonical-json.js';
import { addressedGroupRoutes } from './address-routes.js';
import { referencedGroupIds } from './group-references.js';
import { singleWireOperation } from './group-operations.js';
import { projectModelGroupDialects } from './model-group-projection.js';
export { modelGroupAttemptBudgetMaximum } from './model-group-projection.js';
import { admitsDefaultReasoningSummary, exactChatControlFeatures, isParameterDomainSubset as domainSubset, isParameterDomainCovered } from './behavior-coverage.js';
import { provedOnce, rootsKey } from './proof-cache.js';
import { evaluateStrategyTree, strategyTreeFactSources, strategyTreeMemberFacts } from './strategy-evaluation.js';
import { AA_REASONING_EFFORTS, evaluateEffortRankings } from './effort-ranking.js';
import { type StrategyTree, compiledStrategyTree, parseStrategyTreeValue, strategyTreeProviderSelections } from './strategy-tree.js';
import { reviewedStrategyTree, reviewedModelGroupStrategyIdentity, operatorStrategyIdentity } from './strategy.js';
export { reviewedStrategyTree } from './strategy.js';
import {
  indexModelMetadata,
  validateModelMetadataArtifact,
  type ModelMetadataArtifact,
} from './model-metadata.js';
import {
  AdapterRegistrySnapshotSchema,
  BehaviorContractRegistrySnapshotSchema,
  CatalogueArtifactSchema,
  ProjectionContractRegistrySnapshotSchema,
  RoutingStrategyRegistrySnapshotSchema,
  ModelGroupStrategyRegistrySnapshotSchema,
  CompiledProviderConfigurationSchema,
  TenantConfigurationSchema,
  type AdapterManifest,
  type BehaviorContractBinding,
  type BehaviorContractDefinition,
  type BehaviorContractRegistrySnapshot,
  type CatalogueArtifact,
  type CompiledDeployment,
  type CompiledOperationContract,
  type Endpoint,
  type ProviderApi,
  type ProviderTenant,
  type CompiledDegradationDecision,
  type ProjectionContract,
  type CompiledDeploymentGroup,
  type CompiledModelGroup,
  type CompiledModelGroupStrategy,
  type CompiledProviderConfiguration,
  type ModelGroup,
  type ModelGroupStrategy,
  type FidelityAdmissionPolicy,
  type ProjectionContractRegistrySnapshot,
  type RoutingStrategyRegistrySnapshot,
  type TenantConfiguration,
} from './schemas.js';
import { validateCatalogueGraph } from './validation.js';
import { providerManagedFallbackAuthority, SHARED_FALLBACK_TARGET_PARAMETERS, PROVIDER_MANAGED_NAMED_FALLBACK } from './provider-managed-fallback.js';
import { assertCatalogueFallbackTargets, assertDeploymentFallbackTargets } from './fallback-targets.js';
import { assertCatalogueNativeEndpoints, assertEndpointNative, assertWireApprovals, requiresMaxOutputTokens } from './endpoint-native.js';
import { resolveDeploymentLimits } from './deployment-limits.js';
import { assertCompiledTenantSlots, assertTenantSlotReferences, type TenantSlot } from './tenant-slots.js';
import { mixesContinuationDomains, VERTEX_HOSTS } from './vertex-hosts.js';

function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Pin the transport and default-tier credential binding a cancellation review observed. */
export function streamCancellationTransportDigest(
  api: Pick<ProviderApi, 'providerApiId' | 'adapterManifestRef' | 'nativeTransport' | 'authProfiles'>,
  endpoint: Pick<Endpoint, 'endpointId' | 'native' | 'modelPathSegments'>,
  tenant: Pick<ProviderTenant, 'credentialResolverRef'>,
  operation: Pick<CompiledOperationContract, 'requestContractId' | 'streamContractId' | 'authProfileId'>,
): string {
  return contentDigest('stream-cancellation-transport.v1', {
    providerApiId: api.providerApiId,
    endpointId: endpoint.endpointId,
    adapter: api.adapterManifestRef,
    transport: api.nativeTransport ?? null,
    native: endpoint.native ?? null,
    modelPathSegments: endpoint.modelPathSegments ?? null,
    credentialResolver: tenant.credentialResolverRef,
    requestContractId: operation.requestContractId,
    streamContractId: operation.streamContractId,
    authProfileId: operation.authProfileId,
    authProfile: api.authProfiles?.[operation.authProfileId] ?? null,
  } as JsonValue);
}

function exactJson(left: unknown, right: unknown): boolean {
  return canonicalJson(left as JsonValue) === canonicalJson(right as JsonValue);
}

// This is a replay-contract fact, deliberately not a provider or model
// heuristic. The reviewed Google tool-state contract is the only current
// contract that authorizes retention beyond the generic five-minute lease.
const GOOGLE_GENERATE_CONTENT_REPLAY_CONTRACT_ID = 'google.generate-content.replay.v1';
const GOOGLE_GENERATE_CONTENT_REPLAY_RETENTION_MS = 24 * 60 * 60_000;

function assertReplayRetentionContract(operation: {
  readonly replayContractId: string;
  readonly replayRetentionMs?: number | undefined;
}, label: string): void {
  if (operation.replayContractId === GOOGLE_GENERATE_CONTENT_REPLAY_CONTRACT_ID) {
    if (operation.replayRetentionMs !== GOOGLE_GENERATE_CONTENT_REPLAY_RETENTION_MS) {
      throw new Error(`${label} must retain ${GOOGLE_GENERATE_CONTENT_REPLAY_CONTRACT_ID} for ${GOOGLE_GENERATE_CONTENT_REPLAY_RETENTION_MS}ms`);
    }
    return;
  }
  if (operation.replayRetentionMs !== undefined) {
    throw new Error(`${label} assigns replay retention to an unreviewed replay contract`);
  }
}

/**
 * A refusal about one ModelGroup. Hosts read `modelGroupId` and `detail`
 * instead of parsing the message, which is written for people.
 */
export class ModelGroupError extends Error {
  readonly modelGroupId: string;
  readonly detail: string;

  constructor(modelGroupId: string, detail: string) {
    super(`ModelGroup ${modelGroupId} ${detail}`);
    this.name = 'ModelGroupError';
    this.modelGroupId = modelGroupId;
    this.detail = detail;
  }
}

function modelGroupUnique<T>(modelGroupId: string, items: readonly T[], id: (item: T) => string, detail: (key: string) => string): void {
  const seen = new Set<string>();
  for (const item of items) {
    const key = id(item);
    if (seen.has(key)) throw new ModelGroupError(modelGroupId, detail(key));
    seen.add(key);
  }
}

function indexUnique<T>(items: readonly T[], id: (item: T) => string, label: string): Map<string, T> {
  const result = new Map<string, T>();
  for (const item of items) {
    const key = id(item);
    if (result.has(key)) throw new Error(`Duplicate ${label} ${key}`);
    result.set(key, item);
  }
  return result;
}

function manifestKey(reference: { readonly adapterId: string; readonly adapterVersion: string }): string {
  return `${reference.adapterId}@${reference.adapterVersion}`;
}

function projectionContractKey(reference: { readonly projectionContractId: string; readonly projectionContractVersion: string }): string {
  return `${reference.projectionContractId}@${reference.projectionContractVersion}`;
}

function modelGroupStrategyKey(reference: { readonly modelGroupStrategyId: string; readonly modelGroupStrategyVersion: string }): string {
  return `${reference.modelGroupStrategyId}@${reference.modelGroupStrategyVersion}`;
}

function routingStrategyKey(reference: { readonly routingStrategyId: string; readonly routingStrategyVersion: string }): string {
  return `${reference.routingStrategyId}@${reference.routingStrategyVersion}`;
}

const CLASSIFIED_CONTROL_OPERATIONS = ['chat.completions', 'responses'] as const;

const DEGRADABLE_SEMANTIC_FEATURES: Readonly<Record<string, {
  readonly canonicalPath: string;
  readonly semanticClass: 'advisory' | 'operational';
  readonly reportCode?: string;
  /** The operations that may forward the control unhonoured; Chat Completions unless named. */
  readonly forwardOperationIds?: readonly string[];
  // A control an upstream refuses or has no field for may also be left out, under its own report code.
  readonly omitReportCode?: string;
  /** The operations that may leave the control out; Chat Completions unless named. */
  readonly omitOperationIds?: readonly string[];
}>> = {
  // A required or named tool choice has no degradation: a caller who forces a
  // tool call cannot be served by a model that may answer in text instead.
  'operational.parallel-tool-calls-false': {
    canonicalPath: '$.parallelToolCalls', semanticClass: 'operational',
    reportCode: 'provider.degradation.tools.parallel_false_unhonoured', forwardOperationIds: CLASSIFIED_CONTROL_OPERATIONS,
  },
  'operational.json-object-format': {
    canonicalPath: '$.text.format.type', semanticClass: 'operational',
    reportCode: 'provider.degradation.output.json_object_unhonoured', forwardOperationIds: CLASSIFIED_CONTROL_OPERATIONS,
  },
  'operational.json-schema-format': {
    canonicalPath: '$.text.format.type', semanticClass: 'operational',
    reportCode: 'provider.degradation.output.json_schema_unhonoured', forwardOperationIds: CLASSIFIED_CONTROL_OPERATIONS,
  },
  'operational.stop-sequences': {
    canonicalPath: '$.stop', semanticClass: 'operational',
    reportCode: 'provider.degradation.output.stop_sequences_unhonoured',
    omitReportCode: 'provider.degradation.output.stop_sequences_omitted',
  },
  'operational.seed': {
    canonicalPath: '$.seed', semanticClass: 'operational',
    omitReportCode: 'provider.degradation.request.seed_omitted', omitOperationIds: ['chat.completions', 'responses'],
  },
  'advisory.provider-hint': {
    canonicalPath: '$.request.advisoryHint',
    semanticClass: 'advisory',
  },
  'operational.provider-preference': {
    canonicalPath: '$.request.providerPreference',
    semanticClass: 'operational',
  },
  'advisory.public-dialect-beta': {
    canonicalPath: '$.publicDialect.anthropicBeta',
    semanticClass: 'advisory',
  },
  'advisory.prompt-cache-breakpoint': {
    canonicalPath: '$.promptCacheBreakpoint',
    semanticClass: 'advisory',
  },
  'advisory.tool-deferral': {
    canonicalPath: '$.publicDialect.anthropicToolDeferral',
    semanticClass: 'advisory',
  },
  'advisory.request-metadata': {
    canonicalPath: '$.metadata',
    semanticClass: 'advisory',
  },
  'advisory.reasoning-control': {
    canonicalPath: '$.reasoning.mode',
    semanticClass: 'advisory',
  },
  'operational.context-management-edit': {
    canonicalPath: '$.contextManagement',
    semanticClass: 'operational',
  },
  'operational.instruction-placement': {
    canonicalPath: '$.input',
    semanticClass: 'operational',
  },
  'advisory.reasoning-effort': {
    canonicalPath: '$.reasoning.effort',
    semanticClass: 'advisory',
  },
  'advisory.reasoning-budget': {
    canonicalPath: '$.reasoning.budgetTokens',
    semanticClass: 'advisory',
  },
  'operational.encrypted-reasoning-request': {
    canonicalPath: '$.include',
    semanticClass: 'operational',
  },
  'advisory.prompt-cache-hint': {
    canonicalPath: '$.promptCache',
    semanticClass: 'advisory',
  },
  'advisory.reasoning-summary': {
    canonicalPath: '$.reasoning.summary',
    semanticClass: 'advisory',
  },
  'operational.foreign-reasoning-replay': {
    canonicalPath: '$.input',
    semanticClass: 'operational',
  },
  'operational.replayed-tool-signature': {
    canonicalPath: '$.input',
    semanticClass: 'operational',
  },
  'operational.tool-namespace': {
    canonicalPath: '$.tools',
    semanticClass: 'operational',
  },
  'operational.hosted-tool-access': {
    canonicalPath: '$.tools',
    semanticClass: 'operational',
  },
  'operational.custom-tool': {
    canonicalPath: '$.tools',
    semanticClass: 'operational',
  },
  'advisory.reasoning-display': {
    canonicalPath: '$.reasoning.display',
    semanticClass: 'advisory',
  },
  'operational.reasoning-signature': {
    canonicalPath: '$.reasoning',
    semanticClass: 'operational',
  },
  'operational.document-citations': {
    canonicalPath: '$.input',
    semanticClass: 'operational',
  },
};

function canonicalPathSegments(path: string): readonly string[] {
  if (!path.startsWith('$.')) throw new Error(`Degradation path must begin with $.: ${path}`);
  const segments = path.slice(2).split('.');
  if (segments.some((segment) => !/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(segment))) {
    throw new Error(`Degradation path is not a closed dotted path: ${path}`);
  }
  return segments;
}

function assertDegradationRuleValid(
  rule: AdapterManifest['operations'][number]['degradationRules'][number],
  operationId: string,
): void {
  if (rule.operationId !== operationId) {
    throw new Error(`Degradation ${rule.degradationId} operation does not match its operation contract`);
  }
  canonicalPathSegments(rule.when.canonicalPath);
  const authority = DEGRADABLE_SEMANTIC_FEATURES[rule.when.semanticFeatureId];
  if (authority === undefined || authority.canonicalPath !== rule.when.canonicalPath) {
    throw new Error(`Degradation ${rule.degradationId} does not match closed semantic feature authority`);
  }
  if (rule.semanticClass !== authority.semanticClass) {
    throw new Error(`Degradation ${rule.degradationId} semantic class conflicts with its feature authority`);
  }
  const omitted = authority.omitReportCode !== undefined && rule.action === 'omit'
    && (authority.omitOperationIds ?? ['chat.completions']).includes(rule.operationId) && rule.resultContract.reportCode === authority.omitReportCode;
  const forwarded = authority.reportCode !== undefined && rule.action === 'forward_unhonoured'
    && (authority.forwardOperationIds ?? ['chat.completions']).includes(rule.operationId) && rule.resultContract.reportCode === authority.reportCode;
  // A feature with a closed report code admits only its closed rules.
  if (!omitted && !forwarded && (authority.reportCode !== undefined || authority.omitReportCode !== undefined || rule.action === 'forward_unhonoured')) {
    throw new Error(`Degradation ${rule.degradationId} exceeds closed unchanged-forward authority`);
  }
}

interface BehaviorRegistryIndex {
  readonly contracts: ReadonlyMap<string, BehaviorContractDefinition>;
  readonly domains: ReadonlyMap<string, BehaviorContractRegistrySnapshot['parameterDomains'][number]>;
}

function exactControlFeatures(bindings: CompiledOperationContract['effectiveBehaviorBindings'], registry: BehaviorRegistryIndex): ReadonlySet<string> {
  return exactChatControlFeatures(bindings, {
    getBehaviorContract: (id) => registry.contracts.get(id),
    getParameterDomain: (id) => registry.domains.get(id),
  });
}

function validateBehaviorRegistry(
  registry: Pick<BehaviorContractRegistrySnapshot, 'behaviorContracts' | 'parameterDomains'>,
): BehaviorRegistryIndex {
  const contracts = indexUnique(registry.behaviorContracts, (entry) => entry.behaviorContractId, 'behavior contract');
  const domains = indexUnique(registry.parameterDomains, (entry) => entry.parameterDomainId, 'parameter domain');
  for (const domain of registry.parameterDomains) {
    if (domain.domain.kind === 'enum') {
      indexUnique(
        domain.domain.values,
        (value) => `${typeof value}:${canonicalJson(value)}`,
        `value in parameter domain ${domain.parameterDomainId}`,
      );
    } else {
      if (domain.domain.minimum > domain.domain.maximum) {
        throw new Error(`Parameter domain ${domain.parameterDomainId} has an inverted integer range`);
      }
      if ((domain.domain.maximum - domain.domain.minimum) % domain.domain.step !== 0) {
        throw new Error(`Parameter domain ${domain.parameterDomainId} maximum is not aligned to its step`);
      }
    }
  }
  for (const contract of registry.behaviorContracts) {
    indexUnique(
      contract.parameterRequirements,
      (requirement) => requirement.parameterId,
      `parameter requirement in ${contract.behaviorContractId}`,
    );
    indexUnique(
      contract.requiredBehaviorContractIds,
      (value) => value,
      `required behavior contract in ${contract.behaviorContractId}`,
    );
    for (const requiredId of contract.requiredBehaviorContractIds) {
      const required = contracts.get(requiredId);
      if (required === undefined) {
        throw new Error(`Behavior contract ${contract.behaviorContractId} has unknown dependency ${requiredId}`);
      }
      if (required.semanticOperationId !== contract.semanticOperationId) {
        throw new Error(`Behavior contract ${contract.behaviorContractId} has a cross-operation dependency`);
      }
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (contractId: string): void => {
    if (visiting.has(contractId)) throw new Error(`Behavior contract dependency cycle at ${contractId}`);
    if (visited.has(contractId)) return;
    visiting.add(contractId);
    const contract = contracts.get(contractId);
    if (contract === undefined) throw new Error(`Unknown behavior contract ${contractId}`);
    for (const requiredId of contract.requiredBehaviorContractIds) visit(requiredId);
    visiting.delete(contractId);
    visited.add(contractId);
  };
  for (const contractId of contracts.keys()) visit(contractId);
  return { contracts, domains };
}

function validateBinding(
  binding: BehaviorContractBinding,
  operationId: string,
  registry: BehaviorRegistryIndex,
  label: string,
): BehaviorContractDefinition {
  const contract = registry.contracts.get(binding.behaviorContractId);
  if (contract === undefined) throw new Error(`${label} selects unknown behavior contract ${binding.behaviorContractId}`);
  if (contract.semanticOperationId !== operationId) {
    throw new Error(`${label} behavior contract ${binding.behaviorContractId} has the wrong semantic operation`);
  }
  const requirements = indexUnique(
    contract.parameterRequirements,
    (requirement) => requirement.parameterId,
    `parameter requirement in ${binding.behaviorContractId}`,
  );
  const parameters = indexUnique(
    binding.parameterBindings,
    (parameter) => parameter.parameterId,
    `${label} parameter binding in ${binding.behaviorContractId}`,
  );
  for (const requirement of contract.parameterRequirements) {
    if (requirement.required && !parameters.has(requirement.parameterId)) {
      throw new Error(`${label} omits required parameter ${requirement.parameterId} for ${binding.behaviorContractId}`);
    }
  }
  for (const parameter of binding.parameterBindings) {
    if (!requirements.has(parameter.parameterId)) {
      throw new Error(`${label} supplies unknown parameter ${parameter.parameterId} for ${binding.behaviorContractId}`);
    }
    const domain = registry.domains.get(parameter.parameterDomainId);
    if (domain === undefined) throw new Error(`${label} selects unknown parameter domain ${parameter.parameterDomainId}`);
    if (domain.parameterId !== parameter.parameterId) {
      throw new Error(`${label} parameter domain does not match ${binding.behaviorContractId}`);
    }
  }
  return contract;
}

function isParameterDomainSubset(
  narrowerId: string,
  broaderId: string,
  registry: BehaviorRegistryIndex,
): boolean {
  if (narrowerId === broaderId) return true;
  const narrower = registry.domains.get(narrowerId);
  const broader = registry.domains.get(broaderId);
  if (narrower === undefined || broader === undefined || narrower.parameterId !== broader.parameterId) return false;
  return domainSubset(narrower.domain, broader.domain);
}

function assertGroupBehaviorCoverage(
  selection: readonly BehaviorContractBinding[],
  members: readonly (readonly BehaviorContractBinding[])[],
  operationId: string,
  registry: BehaviorRegistryIndex,
  label: string,
): void {
  assertDependencyClosure(selection, registry, label);
  for (const binding of selection) {
    const contract = validateBinding(binding, operationId, registry, label);
    const matching = members.flatMap((bindings) => bindings.filter((member) => member.behaviorContractId === binding.behaviorContractId));
    if (matching.length === 0) throw new Error(`${label} exceeds behavior ceiling: no member selects exact contract ${binding.behaviorContractId}`);
    for (const parameter of binding.parameterBindings) {
      // Named fallback target intersection is independently enforced by its authority helper.
      if (contract.capabilityId === PROVIDER_MANAGED_NAMED_FALLBACK && SHARED_FALLBACK_TARGET_PARAMETERS.includes(parameter.parameterId)) continue;
      const target = registry.domains.get(parameter.parameterDomainId);
      const domains = matching.flatMap((member) => member.parameterBindings
        .filter((candidate) => candidate.parameterId === parameter.parameterId)
        .flatMap((candidate) => {
          const domain = registry.domains.get(candidate.parameterDomainId);
          return domain === undefined || domain.parameterId !== parameter.parameterId ? [] : [domain.domain];
        }));
      if (target === undefined || !isParameterDomainCovered(target.domain, domains)) {
        throw new Error(`${label} has incompatible or wider parameter domain for ${binding.behaviorContractId}/${parameter.parameterId}`);
      }
    }
  }
}

function assertDependencyClosure(
  bindings: readonly BehaviorContractBinding[],
  registry: BehaviorRegistryIndex,
  label: string,
): void {
  const selected = new Set(bindings.map((binding) => binding.behaviorContractId));
  for (const binding of bindings) {
    const contract = registry.contracts.get(binding.behaviorContractId);
    if (contract === undefined) throw new Error(`${label} selects unknown behavior contract ${binding.behaviorContractId}`);
    for (const requiredId of contract.requiredBehaviorContractIds) {
      if (!selected.has(requiredId)) {
        throw new Error(`${label} behavior contract ${binding.behaviorContractId} lacks required contract ${requiredId}`);
      }
    }
  }
}

function narrowBehaviorBindings(
  narrower: readonly BehaviorContractBinding[],
  broader: readonly BehaviorContractBinding[],
  operationId: string,
  registry: BehaviorRegistryIndex,
  label: string,
): BehaviorContractBinding[] {
  const narrowerById = indexUnique(narrower, (binding) => binding.behaviorContractId, `${label} behavior binding`);
  const broaderById = indexUnique(broader, (binding) => binding.behaviorContractId, `${label} ceiling behavior binding`);
  for (const binding of broader) validateBinding(binding, operationId, registry, `${label} ceiling`);
  for (const binding of narrower) {
    validateBinding(binding, operationId, registry, label);
    const ceiling = broaderById.get(binding.behaviorContractId);
    if (ceiling === undefined) {
      throw new Error(`${label} exceeds behavior ceiling with ${binding.behaviorContractId}`);
    }
    const ceilingParameters = indexUnique(
      ceiling.parameterBindings,
      (parameter) => parameter.parameterId,
      `${label} ceiling parameter binding in ${binding.behaviorContractId}`,
    );
    for (const parameter of binding.parameterBindings) {
      const ceilingParameter = ceilingParameters.get(parameter.parameterId);
      if (
        ceilingParameter === undefined ||
        !isParameterDomainSubset(parameter.parameterDomainId, ceilingParameter.parameterDomainId, registry)
      ) {
        throw new Error(
          `${label} has incompatible or wider parameter domain for ${binding.behaviorContractId}/${parameter.parameterId}`,
        );
      }
    }
  }
  assertDependencyClosure([...broaderById.values()], registry, `${label} ceiling`);
  assertDependencyClosure([...narrowerById.values()], registry, label);
  return [...narrowerById.values()]
    .map((binding) => ({
      ...binding,
      parameterBindings: [...binding.parameterBindings].sort((a, b) => compareId(a.parameterId, b.parameterId)),
    }))
    .sort((a, b) => compareId(a.behaviorContractId, b.behaviorContractId));
}

function validateManifest(manifest: AdapterManifest, behaviorRegistry: BehaviorRegistryIndex): void {
  indexUnique(manifest.operations, (operation) => operation.operationId, `operation in ${manifestKey(manifest)}`);
  for (const operation of manifest.operations) {
    indexUnique(operation.nativeOperationIds, (value) => value, `native operation in ${manifestKey(manifest)}`);
    indexUnique(operation.continuationDomainIds, (value) => value, `continuation domain in ${manifestKey(manifest)}`);
    indexUnique(operation.continuationPolicyIds, (value) => value, `continuation policy in ${manifestKey(manifest)}`);
    indexUnique(operation.behaviorCeiling, (binding) => binding.behaviorContractId, `behavior ceiling in ${manifestKey(manifest)}`);
    for (const binding of operation.behaviorCeiling) {
      validateBinding(binding, operation.operationId, behaviorRegistry, `Adapter ${manifestKey(manifest)}`);
    }
    assertDependencyClosure(operation.behaviorCeiling, behaviorRegistry, `Adapter ${manifestKey(manifest)}`);
    indexUnique(operation.degradationRules, (rule) => rule.degradationId, `degradation rule in ${manifestKey(manifest)}`);
    for (const rule of operation.degradationRules) {
      assertDegradationRuleValid(rule, operation.operationId);
    }
  }
}

function compileAdmission(
  policy: FidelityAdmissionPolicy,
  operationId: string,
  routeDegradationIds: readonly string[],
  manifestOperation: AdapterManifest['operations'][number],
) {
  const routeAllowed = indexUnique(
    routeDegradationIds,
    (degradationId) => degradationId,
    `route degradation for ${operationId}`,
  );
  const manifestRules = indexUnique(
    manifestOperation.degradationRules,
    (rule) => rule.degradationId,
    `degradation rule for ${operationId}`,
  );
  for (const degradationId of routeAllowed.keys()) {
    if (!manifestRules.has(degradationId)) {
      throw new Error(`Route fact for ${operationId} exceeds adapter degradation ceiling ${degradationId}`);
    }
  }
  if (policy.mode === 'strict') {
    return { fidelityAdmission: { defaultMode: 'strict', requestModes: ['strict'], degradationDecisions: [] } };
  }
  const approvals = policy.operationApprovals.filter((approval) => approval.operationId === operationId);
  if (approvals.length === 0) {
    throw new Error(`Best-effort policy ${policy.policyId} must contain an approval for ${operationId}`);
  }
  // One Deployment operation serves several client dialects. Each one reviews
  // its own drops against its own carrier; the projection ceiling then keeps
  // only the decisions minted for the dialect actually being served.
  indexUnique(approvals, (approval) => approval.clientDialectId, `approval dialect for ${operationId} in ${policy.policyId}`);
  const decisions = approvals.flatMap((approval) => {
    const carrier = manifestOperation.reportCarriers.find(
      (candidate) =>
        candidate.clientDialectId === approval.clientDialectId &&
        candidate.reportCarrierId === approval.reportCarrierId,
    );
    if (carrier === undefined) {
      throw new Error(`Best-effort policy ${policy.policyId} selects an unreviewed public report carrier`);
    }
    return approval.approvedDegradationIds.map((degradationId) => {
      if (!routeAllowed.has(degradationId)) {
        throw new Error(`Best-effort policy ${policy.policyId} exceeds route fact ${degradationId}`);
      }
      const rule = manifestRules.get(degradationId);
      if (rule === undefined) {
        throw new Error(`Best-effort policy ${policy.policyId} exceeds adapter ceiling ${degradationId}`);
      }
      return {
        ...rule,
        clientDialectId: approval.clientDialectId,
        reportCarrierId: approval.reportCarrierId,
      };
    });
  });
  indexUnique(decisions, (decision) => `${decision.clientDialectId}\u0000${decision.degradationId}`, `approved degradation in ${policy.policyId}`);
  const defaultMode = policy.defaultMode ?? 'strict';
  const retained = [...decisions].sort((a, b) => compareId(a.degradationId, b.degradationId)
    || compareId(a.clientDialectId, b.clientDialectId) || compareId(a.reportCarrierId, b.reportCarrierId));
  return {
    ...(retained.length === 0 ? {} : { reviewedDegradationApprovals: retained }),
    fidelityAdmission: {
      defaultMode,
      requestModes: ['strict', 'best_effort'],
      degradationDecisions: decisions.sort((a, b) => compareId(a.degradationId, b.degradationId)),
    },
  };
}

function assertSameGroupOperation(
  groupId: string,
  left: CompiledOperationContract,
  right: CompiledOperationContract,
): void {
  const fields: ReadonlyArray<keyof CompiledOperationContract> = [
    'operationId', 'providerDialectId', 'nativeOperationId', 'requestContractId',
    'responseContractId', 'streamContractId', 'replayContractId', 'errorContractId',
    'replayRetentionMs', 'continuationDomainId', 'continuationPolicyId',
  ];
  for (const field of fields) {
    if (field === 'continuationDomainId' && mixesContinuationDomains(left.providerDialectId)) continue;
    if (left[field] !== right[field]) throw new Error(`Public exposure Group ${groupId} mixes incompatible ${String(field)}`);
  }
}


// The public lanes reviewed for a provider dialect that can sign its
// reasoning. Bedrock Converse does, and a Group that replays signed state is
// reviewed on Responses alone. A Group that admits none has nothing to lose,
// so it may serve Chat and Messages too. No other lane is reviewed.
const SIGNING_DIALECT_LANES: Readonly<Record<string, { readonly signed: readonly string[]; readonly unsigned: readonly string[] }>> = Object.freeze({
  'bedrock.converse': {
    signed: ['openai.responses'],
    unsigned: ['anthropic.messages', 'openai.chat-completions', 'openai.responses'],
  },
});

function assertLaneCarriesSignedState(label: string, clientDialectId: string, providerDialectId: string, capabilities: readonly string[]): void {
  const lanes = Object.hasOwn(SIGNING_DIALECT_LANES, providerDialectId) ? SIGNING_DIALECT_LANES[providerDialectId]! : undefined;
  if (lanes === undefined) return;
  const signed = capabilities.some((id) => SIGNED_REPLAY_CAPABILITIES.includes(id));
  if (!(signed ? lanes.signed : lanes.unsigned).includes(clientDialectId)) {
    throw new Error(`${label} serves ${providerDialectId} on ${clientDialectId}, which can't carry Bedrock signed reasoning state yet: no reviewed projection carries or discloses it there, so a signed follow-up would lose its reasoning. Serve this provider dialect on an openai.responses Group.`);
  }
}

// Signed replay on Vertex is admitted per row, by what a probe showed each
// host accepting. Claude on Vertex signs with the Anthropic API's state types,
// and Vertex, the Anthropic API, Bedrock and Azure each accept the others'
// untampered signed thinking and refuse a tampered or missing signature, so
// Claude on Vertex shares the Anthropic Messages continuation domain and admits
// what the Anthropic API admits. Gemini on Vertex admits signed tool
// continuations, as the Gemini API does: its signatures are replayed as Google
// returned them. Google refuses a Gemini API signature on Vertex and a Vertex
// signature on the Gemini API ("Invalid thought signature", "Corrupted thought
// signature"), on function call and text parts alike, though not for every
// model in both directions. So the two hosts hold separate continuation
// domains, and a Group may serve both (`mixesContinuationDomains`): the engine
// retries a refused signature on a member of the other domain. Signed and
// redacted reasoning on Gemini on Vertex stay unreviewed. Partner models on
// Vertex speak Chat, which carries no signed state.
const SIGNED_REPLAY_CAPABILITIES: readonly string[] = ['reasoning.signed-state', 'reasoning.redacted-state', 'continuation.signed-tool-state'];
const VERTEX_SIGNED_CAPABILITIES_BY_DIALECT: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'google.generate-content': ['continuation.signed-tool-state'],
  'anthropic.messages': SIGNED_REPLAY_CAPABILITIES,
  'openai.chat-completions': [],
});
const VERTEX_SIGNED_CAPABILITIES: ReadonlyMap<string, readonly string[]> = new Map(VERTEX_HOSTS.map((host) => [
  host.implementationId,
  Object.hasOwn(VERTEX_SIGNED_CAPABILITIES_BY_DIALECT, host.providerDialectId) ? VERTEX_SIGNED_CAPABILITIES_BY_DIALECT[host.providerDialectId]! : [],
]));

function assertSignedReplayReviewed(label: string, members: readonly CompiledDeployment[], capabilities: readonly string[]): void {
  const signed = capabilities.filter((id) => SIGNED_REPLAY_CAPABILITIES.includes(id));
  if (signed.length === 0) return;
  for (const member of members) {
    const admitted = VERTEX_SIGNED_CAPABILITIES.get(member.trustedImplementationId);
    if (admitted === undefined) continue;
    const capability = signed.find((id) => !admitted.includes(id));
    if (capability !== undefined) {
      throw new Error(`${label} admits ${capability} on ${member.trustedImplementationId}, whose signed replay isn't reviewed: its signatures share the direct API's state types and no public carrier records which host issued one. Select no signed replay behavior for this Group until that is reviewed.`);
    }
  }
}

/** The membership and wire facts shared by current plans and recorded authorities. */
export function compiledGroupMembers(
  group: Pick<CompiledDeploymentGroup, 'groupId' | 'deploymentIds' | 'canonicalModelId' | 'operations' | 'continuationPolicyId'>,
  deploymentsById: ReadonlyMap<string, CompiledDeployment>,
) {
  indexUnique(group.deploymentIds, (id) => id, `member in compiled Deployment Group ${group.groupId}`);
  const members = group.deploymentIds.map((id) => {
    const deployment = deploymentsById.get(id);
    if (deployment === undefined) throw new Error(`Compiled Deployment Group ${group.groupId} references unknown deployment ${id}`);
    if (!deployment.enabled) throw new Error(`Compiled Deployment Group ${group.groupId} references disabled deployment ${id}`);
    return deployment;
  });
  const [firstMember, ...remainingMembers] = members;
  if (firstMember === undefined) throw new Error(`Compiled Deployment Group ${group.groupId} has no members`);
  if (group.canonicalModelId !== firstMember.modelId || remainingMembers.some((member) => member.modelId !== firstMember.modelId)) {
    throw new Error(`Compiled Deployment Group ${group.groupId} has inconsistent canonical model identity`);
  }
  const stored = singleWireOperation(group);
  const { operations: selected, first: firstOperation } = groupMemberOperations(
    group.groupId, members, stored.operationId, `Compiled Deployment Group ${group.groupId}`,
  );
  if (
    stored.providerDialectId !== firstOperation.providerDialectId
    || stored.nativeOperationId !== firstOperation.nativeOperationId
    || stored.requestContractId !== firstOperation.requestContractId
    || stored.responseContractId !== firstOperation.responseContractId
    || stored.streamContractId !== firstOperation.streamContractId
    || stored.replayContractId !== firstOperation.replayContractId
    || stored.replayRetentionMs !== firstOperation.replayRetentionMs
    || stored.errorContractId !== firstOperation.errorContractId
    || stored.continuationDomainId !== firstOperation.continuationDomainId
    || group.continuationPolicyId !== firstOperation.continuationPolicyId
  ) throw new Error(`Compiled Deployment Group ${group.groupId} operation tuple is not derived from its members`);
  return { members, stored, selected, firstOperation };
}

export function assertOneOperation(deploymentId: string, count: number): void {
  if (count !== 1) throw new Error(`Deployment ${deploymentId} has ${count} operations; it serves exactly one`);
}

function groupMemberOperations(groupId: string, members: readonly CompiledDeployment[], operationId: string, label: string) {
  const operations = members.map((member) => {
    const operation = member.operations.find((candidate) => candidate.operationId === operationId);
    if (operation === undefined) throw new Error(`${label} selects unavailable operation ${operationId}`);
    return operation;
  });
  const [first, ...remaining] = operations;
  if (first === undefined) throw new Error(`${label} has no operation`);
  for (const operation of remaining) assertSameGroupOperation(groupId, first, operation);
  return { operations, first };
}

const compareDecision = (a: CompiledDegradationDecision, b: CompiledDegradationDecision) => compareId(a.degradationId, b.degradationId)
  || compareId(a.clientDialectId, b.clientDialectId) || compareId(a.reportCarrierId, b.reportCarrierId);

/**
 * Members' decisions merged at their (degradation, dialect, carrier) identity,
 * which is all a catalogue reference carries. Members agreeing on everything
 * but default eligibility merge to a default-eligible decision when any of
 * them is, as the Group's default mode does; the engine still judges each
 * member by its own. Any other disagreement is refused. The result is sorted,
 * so member order never changes it.
 */
function mergeMemberDecisions(decisions: Iterable<CompiledDegradationDecision>): CompiledDegradationDecision[] {
  const merged = new Map<string, CompiledDegradationDecision>();
  for (const decision of decisions) {
    const key = `${decision.degradationId}\u0000${decision.clientDialectId}\u0000${decision.reportCarrierId}`;
    const existing = merged.get(key);
    if (existing === undefined) {
      merged.set(key, decision);
      continue;
    }
    const { defaultEligible: _existingEligible, ...existingRule } = existing;
    const { defaultEligible: _eligible, ...rule } = decision;
    if (canonicalJson(existingRule) !== canonicalJson(rule)) {
      throw new Error(`Deployment Group members disagree on degradation ${decision.degradationId} for ${decision.clientDialectId}`);
    }
    if (decision.defaultEligible !== false) merged.set(key, decision);
  }
  return [...merged.values()].sort(compareDecision);
}

/**
 * A Group admits what any member admits within its projection: the union of
 * members' request modes and decisions, each member first narrowed to the
 * ceiling. A member never narrows another; per request the engine skips a
 * member that cannot honour the request's mode or degradations. The Group
 * defaults to best effort when some member does (narrowing already demands a
 * default-eligible decision for that), else strict.
 */
function groupFidelityAdmission(
  members: readonly CompiledOperationContract[],
  ceiling: ProjectionContract['fidelityCeiling'],
  exact: ReadonlySet<string>,
): CompiledOperationContract['fidelityAdmission'] {
  const narrowed = members.map((member) => narrowFidelityAdmission({
    ...member.fidelityAdmission,
    degradationDecisions: member.fidelityAdmission.degradationDecisions.filter((decision) => !exact.has(decision.when.semanticFeatureId ?? '')),
  }, ceiling));
  const requestModes = (['strict', 'best_effort'] as const).filter((mode) => narrowed.some((admission) => admission.requestModes.includes(mode)));
  const defaultMode = narrowed.some((admission) => admission.defaultMode === 'best_effort') ? 'best_effort' : 'strict';
  return { defaultMode, requestModes: [...requestModes], degradationDecisions: mergeMemberDecisions(narrowed.flatMap((admission) => admission.degradationDecisions)) };
}

// Request coverage is admitted per candidate at runtime, not a property of a
// fallback edge. Execution, continuation, and provider delegation still agree.
function fallbackOperationCompatible(
  left: Omit<CompiledOperationContract, 'authProfileId'>,
  right: Omit<CompiledOperationContract, 'authProfileId'>,
  registry: BehaviorRegistryIndex,
): boolean {
  const execution = ({ reviewedDegradationApprovals: _retained, ...operation }: Omit<CompiledOperationContract, 'authProfileId'>) => ({
    ...operation,
    effectiveBehaviorBindings: operation.effectiveBehaviorBindings.filter((binding) => {
      const contract = registry.contracts.get(binding.behaviorContractId);
      return contract?.phase !== 'request'
        || contract.capabilityId.startsWith('routing.provider-managed-fallback.');
    }),
  });
  return exactJson(execution(left), execution(right));
}

// A fallback Group continues on the same wire, policy and defaults; its
// members may differ.
function fallbackGroupCompatible(left: CompiledDeploymentGroup, right: CompiledDeploymentGroup, registry: BehaviorRegistryIndex): boolean {
  // A fallback Group serves other members on the same wire.
  const execution = (group: CompiledDeploymentGroup) => {
    const wire = singleWireOperation(group);
    return { ...wire, continuationPolicyId: group.continuationPolicyId };
  };
  return left.defaultReasoningEffort === right.defaultReasoningEffort
    && left.alwaysSendDefaultReasoningEffort === right.alwaysSendDefaultReasoningEffort
    && left.defaultReasoningSummary === right.defaultReasoningSummary
    && fallbackOperationCompatible(execution(left), execution(right), registry);
}

// A Deployment serving several dialects narrows to each projection's ceiling
// rather than refusing to compile; the client dialect is below the tenant in
// the stricter-wins order.
function narrowFidelityAdmission(
  admission: CompiledOperationContract['fidelityAdmission'],
  ceiling: ProjectionContract['fidelityCeiling'],
): CompiledOperationContract['fidelityAdmission'] {
  const requestModes = admission.requestModes.filter((mode) => ceiling.allowedRequestModes.includes(mode));
  if (!requestModes.includes('strict')) {
    throw new Error('a projection fidelity ceiling must admit the strict mode');
  }
  const degradationDecisions = requestModes.includes('best_effort')
    ? admission.degradationDecisions.filter((decision) => (
      ceiling.allowedDegradationIds.includes(decision.degradationId)
      && ceiling.reportCarriers.some((carrier) => (
        carrier.clientDialectId === decision.clientDialectId && carrier.reportCarrierId === decision.reportCarrierId
      ))
    ))
    : [];
  if (requestModes.includes('best_effort') && degradationDecisions.length === 0) {
    return { defaultMode: 'strict', requestModes: ['strict'], degradationDecisions: [] };
  }
  // Permission-only decisions admit explicit best effort without removing the
  // strict default that this projection had before those permissions existed.
  const defaultMode = requestModes.includes(admission.defaultMode)
    && degradationDecisions.some((decision) => decision.defaultEligible !== false)
    ? admission.defaultMode : 'strict';
  return { defaultMode, requestModes, degradationDecisions };
}

function groupDegradationApprovals(
  members: readonly CompiledOperationContract[],
  projection: ProjectionContract,
  exact: ReadonlySet<string>,
): { reviewedDegradationApprovals?: CompiledDegradationDecision[] } {
  const ceiling = projection.fidelityCeiling;
  const decisions = mergeMemberDecisions(members.flatMap((member) => member.reviewedDegradationApprovals ?? []).filter((decision) => (
    !exact.has(decision.when.semanticFeatureId ?? '')
    && decision.clientDialectId === projection.clientDialectId
    && ceiling.allowedDegradationIds.includes(decision.degradationId)
    && ceiling.reportCarriers.some((carrier) => carrier.clientDialectId === decision.clientDialectId
      && carrier.reportCarrierId === decision.reportCarrierId))));
  return decisions.length === 0 ? {} : { reviewedDegradationApprovals: decisions };
}

/**
 * A Group's fidelity admission and degradation approvals, derived from its
 * member operations under its projection. The compiler and the validator use
 * it, and so does a proof that narrows a Group to one member. `exact` names
 * the request features the Group's Chat controls promise to honour exactly
 * (exactChatControlFeatures); a member's loss decision for one is left out.
 */
export function deriveGroupOperationFidelity(
  members: readonly CompiledOperationContract[],
  projection: ProjectionContract,
  exact: ReadonlySet<string> = new Set(),
): Pick<CompiledOperationContract, 'fidelityAdmission' | 'reviewedDegradationApprovals'> {
  return {
    fidelityAdmission: groupFidelityAdmission(members, projection.fidelityCeiling, exact),
    ...groupDegradationApprovals(members, projection, exact),
  };
}

function assertDefaultSummaryAdmitted(
  label: string,
  summary: string | undefined,
  operations: readonly Pick<CompiledOperationContract, 'effectiveBehaviorBindings'>[],
  registry: BehaviorRegistryIndex,
): void {
  if (summary === undefined) return;
  const admitted = operations.some((operation) => admitsDefaultReasoningSummary(operation.effectiveBehaviorBindings, summary, (id) => registry.domains.get(id)?.domain));
  if (!admitted) throw new Error(`${label} default reasoning summary ${summary} is admitted by no member`);
}

function compileDeploymentGroups(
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
    const { operations: selected, first: firstOperation } = groupMemberOperations(
      group.groupId, members, targetOperationId, `Public exposure Group ${group.groupId}`,
    );
    assertLaneCarriesSignedState(`Public exposure Group ${group.groupId}`, projection.clientDialectId, firstOperation.providerDialectId,
      group.behaviorSelections.flatMap((binding) => behaviorRegistry.contracts.get(binding.behaviorContractId)?.capabilityId ?? []));
    // A projection owns the public protocol; a selected deployment operation
    // owns the native provider protocol.  They intentionally need not be the
    // same operation: the canonical engine is the reviewed bridge between
    // them. Member protocol equality, common fidelity, the projection ceiling and
    // aggregate selected-member behavior coverage remain admission authority.
    const projectionBindings = narrowBehaviorBindings(group.behaviorSelections, targetProjectionCeiling, targetOperationId, behaviorRegistry,
      `Public exposure Group ${group.groupId} projection`);
    const shared = providerManagedFallbackAuthority(projectionBindings, selected.map((operation) => operation.effectiveBehaviorBindings), behaviorRegistry);
    const effectiveBehaviorBindings = shared.bindings;
    const { fidelityAdmission, ...approvals } = deriveGroupOperationFidelity(selected, projection, exactControlFeatures(effectiveBehaviorBindings, behaviorRegistry));
    assertGroupBehaviorCoverage(effectiveBehaviorBindings, selected.map((operation) => operation.effectiveBehaviorBindings),
      targetOperationId, behaviorRegistry, `Public exposure Group ${group.groupId}`);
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
    const capabilities = [...new Set(effectiveBehaviorBindings
      .map((binding) => behaviorRegistry.contracts.get(binding.behaviorContractId)?.capabilityId)
      .filter((capability): capability is string => capability !== undefined)
    )].sort(compareId);
    assertSignedReplayReviewed(`Public exposure Group ${group.groupId}`, members, capabilities);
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
      continuationPolicyId: firstOperation.continuationPolicyId,
      ...(group.defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort: group.defaultReasoningEffort }),
      ...(group.alwaysSendDefaultReasoningEffort ? { alwaysSendDefaultReasoningEffort: true as const } : {}),
      ...(group.defaultReasoningSummary === undefined ? {} : { defaultReasoningSummary: group.defaultReasoningSummary }),
      operations: [{
        operationId: firstOperation.operationId,
        // The selected operation remains the independent provider target; the
        // projection wire tuple is retained separately on projectionContract.
        providerDialectId: firstOperation.providerDialectId,
        nativeOperationId: firstOperation.nativeOperationId,
        requestContractId: firstOperation.requestContractId,
        responseContractId: firstOperation.responseContractId,
        streamContractId: firstOperation.streamContractId,
        replayContractId: firstOperation.replayContractId,
        ...(firstOperation.replayRetentionMs === undefined ? {} : { replayRetentionMs: firstOperation.replayRetentionMs }),
        errorContractId: firstOperation.errorContractId,
        continuationDomainId: firstOperation.continuationDomainId,
        effectiveBehaviorBindings,
        fidelityAdmission,
        ...approvals,
      }],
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

/**
 * One ModelGroup's sealed form, derived from its authoring and the compiled
 * DeploymentGroups. Compilation and standalone validation both use this, so a
 * round trip must reproduce every derived dialect exactly. Fact coverage is a
 * generation and gateway-load check: the sealed plan carries no metadata, so
 * standalone validation cannot repeat it.
 */
function compileModelGroup(
  group: ModelGroup,
  strategy: CompiledModelGroupStrategy,
  groupsById: ReadonlyMap<string, CompiledDeploymentGroup>,
  modelGroupIds: ReadonlySet<string>,
  deploymentsById: ReadonlyMap<string, CompiledDeployment>,
  factCoverage: FactCoverage,
  strategySource: CompiledModelGroup['strategySource'],
): CompiledModelGroup {
  const refuse = (detail: string) => new ModelGroupError(group.modelGroupId, detail);
  if (!group.enabled && group.discovery.listed) throw refuse('is disabled, so it cannot be discoverable');
  modelGroupUnique(group.modelGroupId, group.models, (member) => member.modelId, (modelId) => `lists member model ${modelId} twice`);
  for (const member of group.models) {
    modelGroupUnique(group.modelGroupId, member.deploymentGroups, (entry) => entry.clientDialectId, (clientDialectId) => `member ${member.modelId} lists client dialect ${clientDialectId} twice`);
  }
  modelGroupUnique(group.modelGroupId, group.models.flatMap((member) => member.deploymentGroups), (entry) => entry.groupId, (groupId) => `names Deployment Group ${groupId} for more than one member`);
  modelGroupUnique(group.modelGroupId, group.fallbackEligibleFailureClasses, (failureClass) => failureClass, (failureClass) => `lists fallback class ${failureClass} twice`);
  for (const failureClass of group.fallbackEligibleFailureClasses) {
    if (!strategy.fallbackEligibleFailureClasses.includes(failureClass)) throw refuse("widens its strategy's fallback classifications");
  }
  if (factCoverage.kind === 'generation') {
    const parsed = parseStrategyTreeValue(compiledStrategyTree(strategy), {});
    if (!parsed.success) throw refuse('has an invalid strategy tree');
    const tree = parsed.value;
    const metadata = factCoverage.metadata === undefined ? undefined : indexModelMetadata(factCoverage.metadata);
    const sources = strategyTreeFactSources(metadata);
    const endpointIds = (member: ModelGroup['models'][number]) => {
      let deployments = member.deploymentGroups.flatMap((entry) => groupsById.get(entry.groupId)?.deploymentIds ?? [])
        .flatMap((id) => deploymentsById.get(id) ?? []);
      // Project the authored inventory, not request/key authority, before reading facts.
      for (const selection of [group.providers, ...strategyTreeProviderSelections(tree), member.providers]) {
        if (selection !== undefined) deployments = deployments.filter((deployment) => selection.includes(deployment.providerId));
      }
      return deployments.map((deployment) => deployment.endpointId);
    };
    const members = group.models.filter((member) => endpointIds(member).length > 0);
    // Generation has no parameter domains here, so an effort-aware member may
    // qualify at any effort or with thinking disabled; the engine narrows that
    // per client dialect at load.
    // Only reviewed groups reach this check today, since operator groups compile
    // with validation coverage; the gate keeps them on the pinned check if that changes.
    const rankings = strategySource !== 'reviewed' ? undefined : evaluateEffortRankings(tree, members, { sources, endpointIds, acceptedEfforts: () => ['none', ...AA_REASONING_EFFORTS] });
    const selected = rankings?.best.selection ?? evaluateStrategyTree(tree, members, {
      members: new Map(members.map((member) => [member.modelId, strategyTreeMemberFacts(tree, member, endpointIds(member), sources)] as const)),
    });
    // A provider-empty router is valid saved intent; execution names that limit, not a missing price.
    if (members.length > 0 && selected.ranked.length === 0 && (rankings?.scored.length ?? 0) === 0) throw refuse(`has no qualifying member: ${JSON.stringify(selected.excluded)}`);
  }
  const clientDialects = projectModelGroupDialects(group, strategy, groupsById, modelGroupIds, deploymentsById, refuse);
  return {
    modelGroupId: group.modelGroupId,
    ...(group.candidateCoverage === undefined ? {} : { candidateCoverage: group.candidateCoverage }),
    publicModelId: group.publicModelId,
    enabled: group.enabled,
    discovery: group.discovery,
    strategySource,
    modelGroupStrategy: strategy,
    ...(group.providers === undefined ? {} : { providers: group.providers }),
    maxRequestNativeAttempts: group.maxRequestNativeAttempts,
    fallbackEligibleFailureClasses: group.fallbackEligibleFailureClasses,
    ...(group.advertisedContextWindowCeilingTokens === undefined
      ? {}
      : { advertisedContextWindowCeilingTokens: group.advertisedContextWindowCeilingTokens }),
    models: group.models,
    clientDialects,
  };
}

/**
 * A follow-up turn may retry each deployment it visits in place, so a Group's
 * visits times the tries per visit must stay inside its strategy's attempt
 * maximum. Follow-up retries and cross-group fallback are not combined yet.
 */
export function assertFollowUpRetryFits(
  label: string,
  strategy: { readonly maximumNativeAttempts: number; readonly followUpRetry?: { readonly attemptsPerDeployment: number } | undefined },
  routing: { readonly maxTotalNativeAttempts: number; readonly fallbackRules: readonly unknown[] },
): void {
  if (strategy.followUpRetry === undefined) return;
  if (routing.maxTotalNativeAttempts * strategy.followUpRetry.attemptsPerDeployment > strategy.maximumNativeAttempts) {
    throw new Error(`${label} retries follow-up turns beyond its routing strategy attempt maximum`);
  }
  if (routing.fallbackRules.length > 0) {
    throw new Error(`${label} combines follow-up retries with cross-group fallback`);
  }
}

/** A public exposure Group's native-attempt ceiling, as it compiles: its reviewed routing budget. */
export function deploymentGroupNativeAttemptCeiling(group: { readonly routing: { readonly maxTotalNativeAttempts: number } }): number {
  return group.routing.maxTotalNativeAttempts;
}

/**
 * Generation checks facts only against a captured metadata artifact; the
 * sealed plan carries none, so standalone validation cannot.
 */
type FactCoverage =
  | { readonly kind: 'generation'; readonly metadata: ModelMetadataArtifact | undefined }
  | { readonly kind: 'validation' };

function addressable(group: { readonly addressable?: false | undefined }): boolean {
  return group.addressable !== false;
}

/**
 * A capability route sends a request needing an input this Group's members do
 * not read to a Group whose members do: the same public model on the same
 * interface, reached only through the route, which routes no further.
 * Only an addressed Group follows one; a ModelGroup candidate does not.
 */
function assertAddressRoutes(groups: readonly CompiledDeploymentGroup[], byId: ReadonlyMap<string, CompiledDeploymentGroup>, label: string): void {
  for (const group of groups) {
    const routes = group.routing.capabilityRoutes ?? [];
    indexUnique(routes, (route) => route.capabilityId, `capability route in ${label} ${group.groupId}`);
    if ((routes.length > 0 || group.routing.whenUnavailableGroupId !== undefined) && !addressable(group)) throw new Error(`${label} ${group.groupId} has no address to route from`);
    // Callers that carry their own history leave no stored turn that would
    // tie a later request, with or without the input, to either Group.
    if (routes.length > 0 && group.projectionContract.continuationPolicyId !== 'canonical-history') {
      throw new Error(`${label} ${group.groupId} routes requests whose history the router keeps`);
    }
    for (const { groupId, reason } of addressedGroupRoutes(group.routing)) {
      const target = byId.get(groupId);
      if (target === undefined) throw new Error(`${label} ${group.groupId} routes ${reason} to unknown Group ${groupId}`);
      if (!target.enabled) throw new Error(`${label} ${group.groupId} routes ${reason} to disabled Group ${groupId}`);
      if (addressable(target) || addressedGroupRoutes(target.routing).length > 0) {
        throw new Error(`${label} ${group.groupId} routes ${reason} to Group ${groupId}, which must be reached only through the route`);
      }
      if (reason === 'unavailable provider' && target.continuationPolicyId !== group.continuationPolicyId) {
        throw new Error(`${label} ${group.groupId} routes to Group ${groupId} with a different continuation policy`);
      }
      if (reason !== 'unavailable provider' && (group.capabilities.includes(reason) || !target.capabilities.includes(reason))) {
        throw new Error(`${label} ${group.groupId} routes ${reason}, which its own members must lack and Group ${groupId}'s must have`);
      }
      if (
        target.clientDialectId !== group.clientDialectId
        || target.publicModelId !== group.publicModelId
        || target.canonicalModelId !== group.canonicalModelId
        || !exactJson(target.projectionContract, group.projectionContract)
      ) throw new Error(`${label} ${group.groupId} routes ${reason} to Group ${groupId}, which is not the same model on the same interface`);
    }
  }
}

// Ids are unique and disjoint from DeploymentGroup ids, and a public address
// never also names an addressable DeploymentGroup on any dialect. Operator
// aliases join this rule when they can be authored.
function assertModelGroupAddresses(
  modelGroups: readonly { readonly modelGroupId: string; readonly publicModelId: string }[],
  deploymentGroups: readonly CompiledDeploymentGroup[],
): void {
  const ids = new Set<string>();
  const addresses = new Set<string>();
  const groupIds = new Set(deploymentGroups.map((group) => group.groupId));
  const groupAddresses = new Set(deploymentGroups.filter(addressable).map((group) => group.publicModelId));
  for (const group of modelGroups) {
    if (ids.has(group.modelGroupId)) throw new ModelGroupError(group.modelGroupId, 'is defined twice');
    if (addresses.has(group.publicModelId)) throw new ModelGroupError(group.modelGroupId, `public model ${group.publicModelId} is another ModelGroup's`);
    ids.add(group.modelGroupId);
    addresses.add(group.publicModelId);
    if (groupIds.has(group.modelGroupId)) throw new ModelGroupError(group.modelGroupId, 'reuses a Deployment Group id');
    if (groupAddresses.has(group.publicModelId)) throw new ModelGroupError(group.modelGroupId, `public model ${group.publicModelId} collides with a Deployment Group address`);
  }
}

function compileModelGroups(
  modelGroups: readonly ModelGroup[],
  deploymentGroups: readonly CompiledDeploymentGroup[],
  deployments: readonly CompiledDeployment[],
  strategies: readonly CompiledModelGroupStrategy[],
  factCoverage: FactCoverage,
  operatorStrategies: Readonly<Record<string, unknown>> = {},
  reviewedStrategies: readonly ModelGroupStrategy[] = [],
  sealedOperatorPrograms?: ReadonlyMap<string, CompiledModelGroupStrategy>,
): CompiledModelGroup[] {
  assertModelGroupAddresses(modelGroups, deploymentGroups);
  const strategiesByVersion = indexUnique(strategies, modelGroupStrategyKey, 'ModelGroup strategy');
  for (const strategy of strategies) {
    indexUnique(strategy.fallbackEligibleFailureClasses, (failureClass) => failureClass, `ModelGroup strategy fallback class ${strategy.modelGroupStrategyId}`);
  }
  const groupsById = new Map(deploymentGroups.map((group) => [group.groupId, group]));
  const deploymentsById = new Map(deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const modelGroupIds = new Set(modelGroups.map((group) => group.modelGroupId));
  return modelGroups.map((group) => {
    const reference = group.strategyRef;
    const strategy = 'operator' in reference
      ? (sealedOperatorPrograms?.get(reference.operator) ?? (Object.hasOwn(operatorStrategies, reference.operator) ? compileOperatorModelGroupStrategy(reference.operator, operatorStrategies[reference.operator]) : undefined))
      : strategiesByVersion.get(modelGroupStrategyKey(reference));
    if (strategy === undefined) throw new ModelGroupError(group.modelGroupId, 'operator' in reference ? `references unknown operator strategy ${reference.operator}` : 'references unknown ModelGroup strategy');
    if ('operator' in reference && reviewedStrategies.some((entry) => entry.id === reference.operator)) {
      throw new ModelGroupError(group.modelGroupId, 'operator strategy id uses the reviewed namespace');
    }
    return compileModelGroup(group, strategy, groupsById, modelGroupIds, deploymentsById, 'operator' in reference ? { kind: 'validation' } : factCoverage, 'operator' in reference ? 'operator' : 'reviewed');
  }).sort((left, right) => compareId(left.modelGroupId, right.modelGroupId));
}

export function strategyTreeDigest(tree: StrategyTree): string {
  return contentDigest('strategy-tree.v1', tree as unknown as JsonValue);
}

export function compileReviewedModelGroupStrategy(strategy: ModelGroupStrategy): CompiledModelGroupStrategy {
  return reviewedModelGroupStrategyIdentity({ ...strategy, strategyDigest: strategyTreeDigest(reviewedStrategyTree(strategy)) });
}

export function compileOperatorModelGroupStrategy(id: string, input: unknown): CompiledModelGroupStrategy {
  const parsed = parseStrategyTreeValue(input, {});
  if (!parsed.success) throw new Error(`Invalid operator strategy: ${JSON.stringify(parsed.errors)}`);
  return operatorStrategyIdentity(id, parsed.value, strategyTreeDigest(parsed.value));
}

function strategyProjection(id: string, version: string, tree: StrategyTree): CompiledModelGroupStrategy {
  return {
    modelGroupStrategyId: id, modelGroupStrategyVersion: version, strategyDigest: strategyTreeDigest(tree), ...tree,
    fallbackEligibleFailureClasses: [...tree.fallbackEligibleFailureClasses],
  };
}

type CompileInput = Parameters<typeof compileProviderConfigurationInFull>[0];

interface CompileOptions {
  /** Runtime-only hosted deployments whose request or adapter supplies the output limit. */
  readonly nativeOutputLimitExemptions?: ReadonlySet<string>;
}

/**
 * Compile sealed sources into one provider configuration. The result is a
 * pure function of the sources' JSON content and the authority, so an
 * unchanged closure under the same immutable authority reuses its proof.
 */
export function compileProviderConfiguration(input: CompileInput, trustedAuthority?: UpstreamCapabilityAuthority, trustedMemberOnlyRoots?: ReadonlySet<string>, options: CompileOptions = {}): CompiledProviderConfiguration {
  const exemptions = options.nativeOutputLimitExemptions;
  return provedOnce('compile', input, trustedAuthority, [rootsKey(trustedMemberOnlyRoots), rootsKey(exemptions)],
    (content) => compileProviderConfigurationInFull(content, trustedAuthority, trustedMemberOnlyRoots, exemptions));
}

/** Validate a compiled configuration; an unchanged one under the same immutable authority reuses its proof. */
export function validateCompiledProviderConfiguration(input: unknown, authority: UpstreamCapabilityAuthority, trustedMemberOnlyRoots?: ReadonlySet<string>, options: CompiledValidationOptions = {}): CompiledProviderConfiguration {
  return provedOnce('validate', input, authority, [rootsKey(trustedMemberOnlyRoots), options.groupFidelity ?? null],
    (content) => validateCompiledProviderConfigurationInFull(content, authority, trustedMemberOnlyRoots, options));
}

function compileProviderConfigurationInFull(input: {
  readonly catalogue: CatalogueArtifact;
  readonly tenantConfiguration: TenantConfiguration;
  readonly adapterRegistry: unknown;
  readonly behaviorContractRegistry: unknown;
  readonly projectionContractRegistry: unknown;
  readonly routingStrategyRegistry: unknown;
  /** Required exactly when the tenant authors ModelGroups. */
  readonly modelGroupStrategyRegistry?: unknown;
  /**
   * Reviewed facts cost and quality ModelGroups rank by. Coverage is checked
   * here and again at host load; the plan does not carry the metadata.
   */
  readonly modelMetadata?: unknown;
}, trustedAuthority?: UpstreamCapabilityAuthority, trustedMemberOnlyRoots?: ReadonlySet<string>, nativeOutputLimitExemptions?: ReadonlySet<string>): CompiledProviderConfiguration {
  const catalogue = CatalogueArtifactSchema.parse(input.catalogue);
  const tenant = TenantConfigurationSchema.parse(input.tenantConfiguration);
  const registry = AdapterRegistrySnapshotSchema.parse(input.adapterRegistry);
  const behaviorContractRegistry = BehaviorContractRegistrySnapshotSchema.parse(input.behaviorContractRegistry);
  const projectionRegistry = ProjectionContractRegistrySnapshotSchema.parse(input.projectionContractRegistry);
  const routingRegistry = RoutingStrategyRegistrySnapshotSchema.parse(input.routingStrategyRegistry);
  assertSecretFreeSealedArtifacts([
    ['catalogue.v1', catalogue],
    ['tenant-configuration.v1', tenant],
    ['adapter-registry-snapshot.v1', registry],
    ['behavior-contract-registry-snapshot.v1', behaviorContractRegistry],
    ['projection-contract-registry-snapshot.v1', projectionRegistry],
    ['routing-strategy-registry-snapshot.v1', routingRegistry],
  ]);
  const modelGroupStrategyRegistry = input.modelGroupStrategyRegistry === undefined
    ? undefined
    : ModelGroupStrategyRegistrySnapshotSchema.parse(input.modelGroupStrategyRegistry);
  if (modelGroupStrategyRegistry !== undefined) {
    assertSecretFreeSealedArtifacts([['model-group-strategy-registry-snapshot.v1', modelGroupStrategyRegistry]]);
  }
  if (tenant.modelGroups !== undefined && modelGroupStrategyRegistry === undefined) {
    throw new Error('ModelGroups require a ModelGroup strategy registry');
  }
  const modelMetadata = input.modelMetadata === undefined ? undefined : validateModelMetadataArtifact(input.modelMetadata);
  const measuredVariants = new Map(modelMetadata?.models.map(({ modelId, variants }) => [modelId,
    new Map(variants.map((variant) => [variant.variantId, variant.outputTokensPerSecond]))] as const));
  for (const [id, tree] of Object.entries(tenant.modelGroupStrategies ?? {})) {
    compileOperatorModelGroupStrategy(id, tree);
    if (modelGroupStrategyRegistry?.strategies.some((strategy) => strategy.id === id)) throw new Error('Operator strategy id uses the reviewed namespace');
  }
  validateCatalogueGraph(catalogue);
  const behaviorRegistry = validateBehaviorRegistry(behaviorContractRegistry);
  const capabilityAuthority = trustedAuthority ?? createUpstreamCapabilityAuthority(behaviorContractRegistry, { adapterRegistry: registry });
  assertCatalogueFallbackTargets(catalogue, behaviorRegistry);

  const providers = indexUnique(catalogue.providers, (entry) => entry.providerId, 'providerId');
  const providerApis = indexUnique(catalogue.providerApis, (entry) => entry.providerApiId, 'providerApiId');
  const models = indexUnique(catalogue.models, (entry) => entry.modelId, 'modelId');
  const endpoints = indexUnique(catalogue.endpoints, (entry) => entry.endpointId, 'endpointId');
  const providerTenants = indexUnique(tenant.providerTenants, (entry) => entry.providerTenantId, 'providerTenantId');
  const policies = indexUnique(tenant.fidelityPolicies, (entry) => entry.policyId, 'fidelity policy');
  const manifests = indexUnique(registry.manifests, manifestKey, 'adapter manifest');
  indexUnique(tenant.deployments, (entry) => entry.deploymentId, 'deploymentId');
  for (const providerTenant of tenant.providerTenants) {
    const slots: Record<string, TenantSlot> = {};
    indexUnique(providerTenant.enabledEndpointIds, (value) => value, `enabled endpoint in ${providerTenant.providerTenantId}`);
    for (const modelId of Object.keys(providerTenant.modelOverrides ?? {})) {
      if (!models.has(modelId) || !providerTenant.enabledEndpointIds.some((id) => endpoints.get(id)?.modelId === modelId)) {
        throw new Error('ProviderTenant model override must select an enabled canonical model');
      }
    }
    for (const endpointId of providerTenant.enabledEndpointIds) {
      const endpoint = endpoints.get(endpointId);
      if (endpoint === undefined) {
        throw new Error(`ProviderTenant ${providerTenant.providerTenantId} enables unknown endpoint ${endpointId}`);
      }
      const providerApi = providerApis.get(endpoint.providerApiId);
      if (providerApi === undefined || providerApi.providerId !== providerTenant.providerId) {
        throw new Error(`ProviderTenant ${providerTenant.providerTenantId} enables a cross-provider endpoint`);
      }
      for (const [name, slot] of Object.entries(providerApi.slots ?? {})) {
        if (slots[name] !== undefined && !exactJson(slots[name], slot)) throw new Error('ProviderTenant has incompatible slot ownership');
        slots[name] = slot;
      }
    }
    assertTenantSlotReferences(slots, providerTenant.slotResolverRefs);
    if (Object.values(providerTenant.slotResolverRefs ?? {}).some((ref) => tenant.providerTenants.some((account) => account.credentialResolverRef.reference === ref.reference))) {
      throw new Error('Tenant slots must not read credential references');
    }
  }
  for (const policy of tenant.fidelityPolicies) {
    if (policy.mode === 'best_effort') {
      indexUnique(policy.operationApprovals, (approval) => `${approval.operationId}\u0000${approval.clientDialectId}`, `operation approval in ${policy.policyId}`);
      for (const approval of policy.operationApprovals) {
        indexUnique(
          approval.approvedDegradationIds,
          (value) => value,
          `approved degradation in ${policy.policyId}/${approval.operationId}`,
        );
      }
    }
  }
  for (const manifest of registry.manifests) validateManifest(manifest, behaviorRegistry);
  for (const manifest of registry.manifests) {
    for (const operation of manifest.operations) {
      assertReplayRetentionContract(operation, `Adapter ${manifestKey(manifest)} operation ${operation.operationId}`);
    }
  }

  assertCatalogueNativeEndpoints(catalogue, registry.manifests);

  const deployments = tenant.deployments.map((deployment) => {
    indexUnique(deployment.operationIds, (value) => value, `operation in deployment ${deployment.deploymentId}`);
    assertOneOperation(deployment.deploymentId, deployment.operationIds.length);
    indexUnique(
      deployment.continuationPolicies,
      (entry) => entry.operationId,
      `continuation policy operation in deployment ${deployment.deploymentId}`,
    );
    indexUnique(
      deployment.behaviorSelections,
      (entry) => entry.operationId,
      `behavior selection operation in deployment ${deployment.deploymentId}`,
    );
    const deploymentOperationIds = [...deployment.operationIds].sort(compareId);
    const continuationOperationIds = deployment.continuationPolicies.map((entry) => entry.operationId).sort(compareId);
    const behaviorOperationIds = deployment.behaviorSelections.map((entry) => entry.operationId).sort(compareId);
    if (JSON.stringify(deploymentOperationIds) !== JSON.stringify(continuationOperationIds)) {
      throw new Error(`Deployment ${deployment.deploymentId} continuation policies do not match its operations`);
    }
    if (JSON.stringify(deploymentOperationIds) !== JSON.stringify(behaviorOperationIds)) {
      throw new Error(`Deployment ${deployment.deploymentId} behavior selections do not match its operations`);
    }
    const endpoint = endpoints.get(deployment.endpointId);
    if (endpoint === undefined) throw new Error(`Deployment ${deployment.deploymentId} references unknown endpoint`);
    const providerApi = providerApis.get(endpoint.providerApiId);
    if (providerApi === undefined) throw new Error(`Endpoint ${endpoint.endpointId} references unknown ProviderAPI`);
    if (!providers.has(providerApi.providerId)) throw new Error(`ProviderAPI ${providerApi.providerApiId} has no provider`);
    const model = models.get(endpoint.modelId);
    if (model === undefined) throw new Error(`Endpoint ${endpoint.endpointId} has no model`);
    const limits = resolveDeploymentLimits(model, endpoint, deployment.limits);
    const { adapterId, adapterVersion } = providerApi.adapterManifestRef;
    if (requiresMaxOutputTokens(adapterId) && limits.maxOutputTokens === undefined
      && !(nativeOutputLimitExemptions?.has(deployment.deploymentId) && providerApi.providerApiId === deployment.deploymentId
        && capabilityAuthority.operatorProfiles?.some((profile) => profile.providerHosted === true
          && profile.native !== undefined && 'messagesWire' in profile.native
          && profile.providerId === providerApi.providerId && profile.adapterId === adapterId && profile.adapterVersion === adapterVersion
          && providerApi.providerApiId.startsWith(profile.providerApiPrefix)))) {
      throw new Error(`Deployment ${deployment.deploymentId} has no reviewed maximum output tokens for model ${model.modelId}`);
    }
    const providerTenant = providerTenants.get(deployment.providerTenantId);
    if (providerTenant === undefined) throw new Error(`Deployment ${deployment.deploymentId} references unknown ProviderTenant`);
    if (providerTenant.providerId !== providerApi.providerId) {
      throw new Error(`Deployment ${deployment.deploymentId} crosses provider ownership`);
    }
    if (!providerTenant.enabledEndpointIds.includes(endpoint.endpointId)) {
      throw new Error(`Deployment ${deployment.deploymentId} activates an endpoint not enabled by its ProviderTenant`);
    }
    const policy = policies.get(deployment.fidelityPolicyId);
    if (policy === undefined) throw new Error(`Deployment ${deployment.deploymentId} references unknown fidelity policy`);
    if (policy.mode === 'best_effort') {
      const approvedOperationIds = [...new Set(policy.operationApprovals.map((approval) => approval.operationId))].sort(compareId);
      if (JSON.stringify(deploymentOperationIds) !== JSON.stringify(approvedOperationIds)) {
        throw new Error(`Best-effort policy ${policy.policyId} approvals do not exactly match deployment operations`);
      }
    }
    const manifest = manifests.get(manifestKey(providerApi.adapterManifestRef));
    if (manifest === undefined) throw new Error(`ProviderAPI ${providerApi.providerApiId} references an untrusted adapter`);

    for (const operation of providerApi.nativeBatchTransport?.operations ?? []) {
      if (!manifest.operations.some((registered) => registered.nativeOperationIds.includes(operation.nativeOperationId))) {
        throw new Error(`ProviderAPI ${providerApi.providerApiId} declares an uninstalled native Batch operation ${operation.nativeOperationId}`);
      }
    }

    const wireModelId = providerTenant.modelOverrides?.[endpoint.modelId];
    const resolvedWireModelId = wireModelId ?? endpoint.upstreamModelId;
    const speeds = endpoint.variants?.map(({ variantId }) => measuredVariants.get(endpoint.modelId)?.get(variantId));
    const measuredSpeed = resolvedWireModelId === endpoint.upstreamModelId && speeds?.length
      && speeds.every((speed) => speed !== undefined) ? Math.max(...speeds) : undefined;
    const operations = deployment.operationIds.map((operationId) => {
      const route = endpoint.routes.find((candidate) => candidate.operationId === operationId);
      if (route === undefined) throw new Error(`Endpoint ${endpoint.endpointId} has no route for ${operationId}`);
      const manifestOperation = manifest.operations.find((candidate) => candidate.operationId === operationId);
      if (manifestOperation === undefined) throw new Error(`Adapter ${manifestKey(manifest)} does not implement ${operationId}`);
      if (!manifestOperation.nativeOperationIds.includes(route.nativeOperationId)) {
        throw new Error(`Route ${endpoint.endpointId}/${operationId} selects an unknown native operation`);
      }
      const continuation = deployment.continuationPolicies.find((candidate) => candidate.operationId === operationId);
      if (continuation === undefined) throw new Error(`Deployment ${deployment.deploymentId} has no continuation authority for ${operationId}`);
      if (!manifestOperation.continuationDomainIds.includes(continuation.continuationDomainId)) {
        throw new Error(`Deployment ${deployment.deploymentId} selects an unknown continuation domain`);
      }
      if (!manifestOperation.continuationPolicyIds.includes(continuation.continuationPolicyId)) {
        throw new Error(`Deployment ${deployment.deploymentId} selects an unknown continuation policy`);
      }
      const routeBindings = narrowBehaviorBindings(
        route.behaviorBindings,
        manifestOperation.behaviorCeiling,
        operationId,
        behaviorRegistry,
        `Route ${endpoint.endpointId}/${operationId}`,
      );
      const behaviorSelection = deployment.behaviorSelections.find((candidate) => candidate.operationId === operationId);
      if (behaviorSelection === undefined) {
        throw new Error(`Deployment ${deployment.deploymentId} has no behavior selection for ${operationId}`);
      }
      const effectiveBehaviorBindings = narrowBehaviorBindings(
        behaviorSelection.bindings,
        routeBindings,
        operationId,
        behaviorRegistry,
        `Deployment ${deployment.deploymentId}/${operationId}`,
      );
      // Templated origins can select a different host, region or project at run time.
      const cancellation = providerApi.slots === undefined ? endpoint.streamCancellation?.filter((evidence) =>
        evidence.operationId === operationId && evidence.nativeOperationId === route.nativeOperationId
        && evidence.providerDialectId === manifestOperation.providerDialectId && evidence.wireModelId === resolvedWireModelId
        && evidence.origin === providerApi.origin && evidence.providerTenantId === providerTenant.providerTenantId
        && evidence.transportDigest === streamCancellationTransportDigest(providerApi, endpoint, providerTenant, manifestOperation)) : undefined;
      if (cancellation !== undefined && cancellation.length > 1) throw new Error(`Deployment ${deployment.deploymentId}/${operationId} has ambiguous stream cancellation evidence`);
      const timing = cancellation?.[0];
      return {
        operationId,
        providerDialectId: manifestOperation.providerDialectId,
        nativeOperationId: route.nativeOperationId,
        ...(route.hostDefaultReasoningEffort === undefined ? {} : { hostDefaultReasoningEffort: route.hostDefaultReasoningEffort }),
        ...(route.thinkingBudgetLevels === undefined ? {} : { thinkingBudgetLevels: route.thinkingBudgetLevels }),
        ...(route.stopSequencesRefused === undefined ? {} : { stopSequencesRefused: route.stopSequencesRefused }),
        ...(route.stopSequencesAnswerOnly === undefined ? {} : { stopSequencesAnswerOnly: route.stopSequencesAnswerOnly }),
        ...(route.maxToolDefinitions === undefined ? {} : { maxToolDefinitions: route.maxToolDefinitions }),
        ...(route.requiresExplicitToolChoice ? { requiresExplicitToolChoice: true as const } : {}),
        authProfileId: manifestOperation.authProfileId,
        ...(timing === undefined ? {} : { streamCancellation: { stopBoundMs: timing.stopBoundMs,
          ...(timing.relayLagBoundMs === undefined ? {} : { relayLagBoundMs: timing.relayLagBoundMs }) } }),
        ...(providerApi.authProfiles === undefined ? {} : { authProfile: (() => {
          const profile = providerApi.authProfiles[manifestOperation.authProfileId];
          if (profile === undefined) throw new Error('ProviderAPI has no selected reviewed auth profile');
          return profile;
        })() }),
        requestContractId: manifestOperation.requestContractId,
        responseContractId: manifestOperation.responseContractId,
        streamContractId: manifestOperation.streamContractId,
        replayContractId: manifestOperation.replayContractId,
        ...(manifestOperation.replayRetentionMs === undefined ? {} : { replayRetentionMs: manifestOperation.replayRetentionMs }),
        errorContractId: manifestOperation.errorContractId,
        continuationDomainId: continuation.continuationDomainId,
        continuationPolicyId: continuation.continuationPolicyId,
        effectiveBehaviorBindings,
        ...compileAdmission(policy, operationId, route.degradationIds, manifestOperation),
      };
    });

    const nativeBatch = providerApi.nativeBatchSubmission
      ?? ((wireModelId ?? endpoint.upstreamModelId) === endpoint.upstreamModelId ? endpoint.nativeBatch : undefined);
    return {
      deploymentId: deployment.deploymentId,
      providerId: providerApi.providerId,
      providerApiId: providerApi.providerApiId,
      providerApiOrigin: providerApi.origin,
      ...(providerApi.nativeTransport === undefined ? {} : { nativeTransport: providerApi.nativeTransport }),
      ...(providerApi.nativeBatchTransport === undefined ? {} : { nativeBatchTransport: providerApi.nativeBatchTransport }),
      ...(providerApi.slots === undefined ? {} : {
        slots: providerApi.slots,
        slotResolverRefs: Object.fromEntries(Object.keys(providerApi.slots).sort(compareId).map((name) => [name, providerTenant.slotResolverRefs![name]!])),
      }),
      adapterManifestRef: providerApi.adapterManifestRef,
      trustedImplementationId: manifest.trustedImplementationId,
      modelId: endpoint.modelId,
      endpointId: endpoint.endpointId,
      upstreamModelId: endpoint.upstreamModelId,
      ...(measuredSpeed === undefined ? {} : { outputTokensPerSecond: measuredSpeed }),
      ...(wireModelId === undefined ? {} : { wireModelId }),
      ...(endpoint.modelPathSegments === undefined ? {} : { modelPathSegments: endpoint.modelPathSegments }),
      providerTenantId: providerTenant.providerTenantId,
      credentialResolverRef: providerTenant.credentialResolverRef,
      limits,
      ...(endpoint.native === undefined ? {} : { native: endpoint.native }),
      ...(nativeBatch === undefined ? {} : { nativeBatch }),
      enabled: deployment.enabled,
      operations: operations.sort((a, b) => compareId(a.operationId, b.operationId)),
      ...(endpoint.variants === undefined ? {} : { variants: endpoint.variants }),
    };
  });

  assertDeploymentFallbackTargets(catalogue, tenant, deployments as CompiledDeployment[], behaviorRegistry);
  const deploymentGroups = compileDeploymentGroups(
    tenant.deploymentGroups,
    deployments as CompiledDeployment[],
    behaviorRegistry,
    projectionRegistry,
    routingRegistry,
  );
  assertWireApprovals(deploymentGroups, deployments as CompiledDeployment[]);
  const modelGroups = tenant.modelGroups === undefined
    ? undefined
    : compileModelGroups(tenant.modelGroups, deploymentGroups, deployments as CompiledDeployment[], modelGroupStrategyRegistry!.strategies.map(compileReviewedModelGroupStrategy), {
      kind: 'generation',
      // An artifact sealed before any capture has no facts to rank by.
      metadata: modelMetadata?.revisionInputs.metadataSnapshotDigest === null ? undefined : modelMetadata,
    }, tenant.modelGroupStrategies, modelGroupStrategyRegistry!.strategies);
  const modelGroupStrategies = modelGroups?.map((group) => group.modelGroupStrategy)
    .filter((strategy, index, all) => all.findIndex((candidate) => modelGroupStrategyKey(candidate) === modelGroupStrategyKey(strategy)) === index)
    .sort((left, right) => compareId(modelGroupStrategyKey(left), modelGroupStrategyKey(right)));
  const projectionContracts = deploymentGroups
    .map((group) => group.projectionContract)
    .filter((contract, index, all) => all.findIndex((candidate) => projectionContractKey(candidate) === projectionContractKey(contract)) === index)
    .sort((left, right) => compareId(projectionContractKey(left), projectionContractKey(right)));
  const routingStrategies = deploymentGroups
    .map((group) => group.routingStrategy)
    .filter((strategy, index, all) => all.findIndex((candidate) => routingStrategyKey(candidate) === routingStrategyKey(strategy)) === index)
    .sort((left, right) => compareId(routingStrategyKey(left), routingStrategyKey(right)));

  const referencedBehaviorContractIds = new Set<string>();
  const referencedParameterDomainIds = new Set<string>();
  for (const deployment of deployments) {
    for (const operation of deployment.operations) {
      for (const binding of operation.effectiveBehaviorBindings) {
        referencedBehaviorContractIds.add(binding.behaviorContractId);
        for (const parameter of binding.parameterBindings) {
          referencedParameterDomainIds.add(parameter.parameterDomainId);
        }
      }
    }
  }
  for (const group of deploymentGroups) {
    for (const binding of group.operations.flatMap((operation) => operation.effectiveBehaviorBindings)) {
      referencedBehaviorContractIds.add(binding.behaviorContractId);
      for (const parameter of binding.parameterBindings) referencedParameterDomainIds.add(parameter.parameterDomainId);
    }
  }
  for (const projection of projectionContracts) {
    for (const binding of projection.behaviorCeiling) {
      referencedBehaviorContractIds.add(binding.behaviorContractId);
      for (const parameter of binding.parameterBindings) referencedParameterDomainIds.add(parameter.parameterDomainId);
    }
  }
  const behaviorContractDefinitions = [...referencedBehaviorContractIds]
    .map((contractId) => {
      const definition = behaviorRegistry.contracts.get(contractId);
      if (definition === undefined) throw new Error(`Compiled behavior contract closure lacks ${contractId}`);
      return definition;
    })
    .sort((a, b) => compareId(a.behaviorContractId, b.behaviorContractId));
  const parameterDomainDefinitions = [...referencedParameterDomainIds]
    .map((domainId) => {
      const definition = behaviorRegistry.domains.get(domainId);
      if (definition === undefined) throw new Error(`Compiled parameter domain closure lacks ${domainId}`);
      return definition;
    })
    .sort((a, b) => compareId(a.parameterDomainId, b.parameterDomainId));

  const compiled = sealArtifact('compiled-provider-configuration.v1', {
    schemaVersion: 'compiled-provider-configuration.v1' as const,
    revisionInputs: {
      reviewedSourceDigest: catalogue.revisionInputs.sourceSnapshotDigest,
      selectorDigest: catalogue.revisionInputs.selectorDigest,
      catalogueDigest: catalogue.contentDigest,
      tenantConfigurationDigest: tenant.contentDigest,
      adapterRegistryDigest: registry.contentDigest,
      behaviorContractRegistry: {
        revision: behaviorContractRegistry.revision,
        contentDigest: behaviorContractRegistry.contentDigest,
      },
      projectionContractRegistryDigest: projectionRegistry.contentDigest,
      routingStrategyRegistryDigest: routingRegistry.contentDigest,
      // A supplied registry is pinned even without inline ModelGroups, so a swapped sibling is refused.
      ...(modelGroupStrategyRegistry === undefined ? {} : { modelGroupStrategyRegistryDigest: modelGroupStrategyRegistry.contentDigest }),
      compilerContractVersion: 'provider-configuration-compiler.v1' as const,
      schemaContractVersion: 'provider-configuration-schema.v1' as const,
    },
    tenantId: tenant.tenantId,
    behaviorContractDefinitions,
    parameterDomainDefinitions,
    deployments: deployments.sort((a, b) => compareId(a.deploymentId, b.deploymentId)),
    deploymentGroups,
    projectionContracts,
    routingStrategies,
    ...(modelGroups === undefined ? {} : { modelGroups, modelGroupStrategies }),
  });
  assertSecretFreeSealedArtifacts([['compiled-provider-configuration.v1', compiled]]);
  assertCatalogueUpstreamCapabilities(catalogue, registry.manifests, tenant.deployments, capabilityAuthority);
  return validateCompiledProviderConfiguration(compiled, capabilityAuthority, trustedMemberOnlyRoots);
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
    if (trusted === undefined || canonicalJson(contract as unknown as JsonValue) !== canonicalJson(trusted as unknown as JsonValue)) {
      const owner = compiled.deployments.find((deployment) => deployment.operations.some((operation) => operation.effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === contract.behaviorContractId)));
      if (owner !== undefined) throw new UpstreamCapabilityError(owner, `contract ${contract.behaviorContractId} definition`);
      throw new Error(`Untrusted compiled contract ${contract.behaviorContractId}`);
    }
  }
  for (const domain of compiled.parameterDomainDefinitions) {
    const trusted = authority.getParameterDomain(domain.parameterDomainId);
    if (trusted === undefined || canonicalJson(domain as unknown as JsonValue) !== canonicalJson(trusted as unknown as JsonValue)) {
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
    const { members, stored, selected, firstOperation } = compiledGroupMembers(group, deploymentsById);
    if (!group.enabled && group.discovery.listed) {
      throw new Error(`Disabled compiled Deployment Group ${group.groupId} cannot be discoverable`);
    }
    if (!addressable(group) && group.discovery.listed) {
      throw new Error(`Compiled Deployment Group ${group.groupId} without an address cannot be discoverable`);
    }
    assertLaneCarriesSignedState(`Compiled Deployment Group ${group.groupId}`, group.clientDialectId, firstOperation.providerDialectId, group.capabilities);
    assertLaneCarriesSignedState(`Compiled Deployment Group ${group.groupId}`, group.clientDialectId, stored.providerDialectId, group.capabilities);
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
      behaviorRegistry.contracts.get(binding.behaviorContractId)?.semanticOperationId === stored.operationId,
    );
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
    if (group.alwaysSendDefaultReasoningEffort && group.defaultReasoningEffort === undefined) {
      throw new Error(`Compiled Deployment Group ${group.groupId} requires a default reasoning effort to send`);
    }
    assertDefaultSummaryAdmitted(`Compiled Deployment Group ${group.groupId}`, group.defaultReasoningSummary, selected, behaviorRegistry);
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
    for (const binding of targetProjectionCeiling) {
      validateBinding(binding, stored.operationId, behaviorRegistry, `Compiled projection ${group.groupId}`);
      referencedContracts.add(binding.behaviorContractId);
      for (const parameter of binding.parameterBindings) referencedDomains.add(parameter.parameterDomainId);
    }
    assertDependencyClosure(stored.effectiveBehaviorBindings, behaviorRegistry, `Compiled Deployment Group ${group.groupId}`);
    const expectedCapabilities = [...new Set(stored.effectiveBehaviorBindings
      .map((binding) => behaviorRegistry.contracts.get(binding.behaviorContractId)?.capabilityId)
      .filter((capability): capability is string => capability !== undefined)
    )].sort(compareId);
    if (!exactJson(group.capabilities, expectedCapabilities)) {
      throw new Error(`Compiled Deployment Group ${group.groupId} capabilities are not its selected behavior union discovery set`);
    }
    assertSignedReplayReviewed(`Compiled Deployment Group ${group.groupId}`, members, expectedCapabilities);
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
  const visitingGroups = new Set<string>();
  const visitedGroups = new Set<string>();
  const visitGroup = (groupId: string): void => {
    if (visitingGroups.has(groupId)) throw new Error(`Compiled Deployment Group fallback cycle at ${groupId}`);
    if (visitedGroups.has(groupId)) return;
    visitingGroups.add(groupId);
    const group = groupsById.get(groupId);
    if (group === undefined) throw new Error(`Unknown compiled Deployment Group ${groupId}`);
    for (const fallbackId of group.routing.fallbackRules.flatMap((rule) => rule.fallbackGroupIds)) visitGroup(fallbackId);
    visitingGroups.delete(groupId);
    visitedGroups.add(groupId);
  };
  for (const group of compiled.deploymentGroups) visitGroup(group.groupId);
  const reachableAttemptCapacity = (groupId: string, seen = new Set<string>()): number => {
    if (seen.has(groupId)) throw new Error(`Compiled Deployment Group fallback cycle at ${groupId}`);
    const group = groupsById.get(groupId);
    if (group === undefined) throw new Error(`Unknown compiled Deployment Group ${groupId}`);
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
  for (const group of compiled.deploymentGroups) {
    if (
      group.routing.fallbackRules.length > 0
      && group.routing.maxRequestNativeAttempts !== reachableAttemptCapacity(group.groupId)
    ) throw new Error(`Compiled Deployment Group ${group.groupId} request attempt budget must equal its reachable fallback plan`);
  }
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

/**
 * Pass the same `modelMetadata` generation used: without it a cost or quality
 * ModelGroup is refused here exactly as generation refuses it.
 */
export function assertCompiledConfigurationCurrent(
  compiledInput: CompiledProviderConfiguration,
  current: {
    readonly catalogue: CatalogueArtifact;
    readonly tenantConfiguration: TenantConfiguration;
    readonly adapterRegistry: unknown;
    readonly behaviorContractRegistry: unknown;
    readonly projectionContractRegistry: unknown;
    readonly routingStrategyRegistry: unknown;
    readonly modelGroupStrategyRegistry?: unknown;
    readonly modelMetadata?: unknown;
  },
): void {
  const compiled = validateCompiledProviderConfiguration(compiledInput, createUpstreamCapabilityAuthority(BehaviorContractRegistrySnapshotSchema.parse(current.behaviorContractRegistry), { adapterRegistry: AdapterRegistrySnapshotSchema.parse(current.adapterRegistry) }));
  const catalogue = CatalogueArtifactSchema.parse(current.catalogue);
  const tenant = TenantConfigurationSchema.parse(current.tenantConfiguration);
  const registry = AdapterRegistrySnapshotSchema.parse(current.adapterRegistry);
  const behaviorContractRegistry = BehaviorContractRegistrySnapshotSchema.parse(current.behaviorContractRegistry);
  const projectionContractRegistry = ProjectionContractRegistrySnapshotSchema.parse(current.projectionContractRegistry);
  const routingStrategyRegistry = RoutingStrategyRegistrySnapshotSchema.parse(current.routingStrategyRegistry);
  assertArtifactDigest('compiled-provider-configuration.v1', compiled);
  assertArtifactDigest('catalogue.v1', catalogue);
  assertArtifactDigest('tenant-configuration.v1', tenant);
  assertArtifactDigest('adapter-registry-snapshot.v1', registry);
  assertArtifactDigest('behavior-contract-registry-snapshot.v1', behaviorContractRegistry);
  assertArtifactDigest('projection-contract-registry-snapshot.v1', projectionContractRegistry);
  assertArtifactDigest('routing-strategy-registry-snapshot.v1', routingStrategyRegistry);
  if (
    compiled.revisionInputs.catalogueDigest !== catalogue.contentDigest ||
    compiled.revisionInputs.tenantConfigurationDigest !== tenant.contentDigest ||
    compiled.revisionInputs.adapterRegistryDigest !== registry.contentDigest ||
    compiled.revisionInputs.behaviorContractRegistry.revision !== behaviorContractRegistry.revision ||
    compiled.revisionInputs.behaviorContractRegistry.contentDigest !== behaviorContractRegistry.contentDigest ||
    compiled.revisionInputs.projectionContractRegistryDigest !== projectionContractRegistry.contentDigest ||
    compiled.revisionInputs.routingStrategyRegistryDigest !== routingStrategyRegistry.contentDigest ||
    (compiled.revisionInputs.modelGroupStrategyRegistryDigest !== undefined
      && (current.modelGroupStrategyRegistry === undefined
        || compiled.revisionInputs.modelGroupStrategyRegistryDigest
          !== ModelGroupStrategyRegistrySnapshotSchema.parse(current.modelGroupStrategyRegistry).contentDigest))
  ) {
    throw new Error('Compiled provider configuration is stale for the current inputs');
  }
  const expected = compileProviderConfiguration({
    catalogue,
    tenantConfiguration: tenant,
    adapterRegistry: registry,
    behaviorContractRegistry,
    projectionContractRegistry,
    routingStrategyRegistry,
    ...(current.modelGroupStrategyRegistry === undefined ? {} : { modelGroupStrategyRegistry: current.modelGroupStrategyRegistry }),
    ...(current.modelMetadata === undefined ? {} : { modelMetadata: current.modelMetadata }),
  });
  if (canonicalJson(compiled as unknown as JsonValue) !== canonicalJson(expected as unknown as JsonValue)) {
    throw new Error('Compiled provider configuration does not match deterministic compilation of current inputs');
  }
}
