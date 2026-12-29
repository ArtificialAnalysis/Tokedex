import { UpstreamCapabilityError } from './upstream-capability-errors.js';
export { UpstreamCapabilityError, upstreamCapabilityFailure } from './upstream-capability-errors.js';
import { canonicalJson } from './canonical-json.js';
import { assertClassifiedChatControlBindings } from './behavior-coverage.js';
import { AdapterRegistrySnapshotSchema, BehaviorContractRegistrySnapshotSchema, type AdapterRegistrySnapshot, type BehaviorContractRegistrySnapshot, type AdapterManifest, type Deployment, type CatalogueArtifact, type CompiledDeployment, type ParameterDomainDefinition, type UpstreamCapabilityDeclaration } from './schemas.js';
import { assertArtifactDigest } from './artifact-digests.js';
import { isOpaqueGoogleToolContinuation, operatorOwnsParameters, type OperatorCapabilityProfile } from './operator-capabilities.js';
import type { JsonValue } from './canonical-json.js';
import type { UpstreamCapabilityAuthority } from './upstream-capability-authority.js';
import { registerImmutableUpstreamCapabilityAuthority } from './internal/upstream-capability-authority.js';
export { isImmutableUpstreamCapabilityAuthority, type UpstreamCapabilityAuthority } from './upstream-capability-authority.js';

export function upstreamKey(identity: { readonly providerApiId: string; readonly upstreamModelId: string }): string {
  return JSON.stringify([identity.providerApiId, identity.upstreamModelId]);
}

/** Project before tenant selection: only reviewed Endpoint routes grant capability ownership. */
export function projectUpstreamCapabilities(catalogue: CatalogueArtifact, domains: readonly Omit<ParameterDomainDefinition, 'bindingScope'>[]) {
  const capabilities = new Map<string, UpstreamCapabilityDeclaration>();
  const owners = new Map<string, Map<string, { providerApiId: string; upstreamModelId: string }>>();
  for (const endpoint of catalogue.endpoints) {
    const api = catalogue.providerApis.find((candidate) => candidate.providerApiId === endpoint.providerApiId);
    if (api === undefined) throw new Error(`Endpoint ${endpoint.endpointId} has no ProviderApi`);
    const identity = { providerApiId: endpoint.providerApiId, upstreamModelId: endpoint.upstreamModelId };
    const key = upstreamKey(identity);
    const declaration = { ...identity, modelId: endpoint.modelId, endpointId: endpoint.endpointId, adapterManifestRef: api.adapterManifestRef, native: endpoint.native ?? null, routes: endpoint.routes };
    const previous = capabilities.get(key);
    if (previous !== undefined && canonicalJson(previous as unknown as JsonValue) !== canonicalJson(declaration as unknown as JsonValue)) {
      throw new Error(`Conflicting Endpoint declarations for upstream ${key}`);
    }
    capabilities.set(key, declaration);
    for (const route of endpoint.routes) for (const binding of route.behaviorBindings) for (const parameter of binding.parameterBindings) {
      const scoped = owners.get(parameter.parameterDomainId) ?? new Map();
      scoped.set(key, identity);
      owners.set(parameter.parameterDomainId, scoped);
    }
  }
  return {
    upstreamCapabilities: [...capabilities.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, value]) => value),
    parameterDomains: domains.map((domain): ParameterDomainDefinition => {
      const scoped = owners.get(domain.parameterDomainId);
      return { ...domain, bindingScope: scoped === undefined ? { kind: 'ceiling-only' } : {
        kind: 'upstreams', upstreams: [...scoped.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, value]) => value),
      } };
    }),
  };
}

function freeze<Value>(value: Value): Value {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/** A self-seal proves consistency; a runtime composition must additionally pin the installed snapshot. */
export function createUpstreamCapabilityAuthority(input: BehaviorContractRegistrySnapshot, options: { readonly operatorProfiles?: readonly OperatorCapabilityProfile[]; readonly adapterRegistry?: AdapterRegistrySnapshot } = {}): UpstreamCapabilityAuthority {
  const registry = freeze(BehaviorContractRegistrySnapshotSchema.parse(input));
  assertArtifactDigest('behavior-contract-registry-snapshot.v1', registry);
  const adapters = options.adapterRegistry === undefined ? undefined : freeze(AdapterRegistrySnapshotSchema.parse(options.adapterRegistry));
  if (adapters !== undefined) assertArtifactDigest('adapter-registry-snapshot.v1', adapters);
  const declarations = new Map(registry.upstreamCapabilities.map((entry) => [upstreamKey(entry), entry]));
  const contracts = new Map(registry.behaviorContracts.map((entry) => [entry.behaviorContractId, entry]));
  const domains = new Map(registry.parameterDomains.map((entry) => [entry.parameterDomainId, entry]));
  if (contracts.size !== registry.behaviorContracts.length || domains.size !== registry.parameterDomains.length) {
    throw new Error('Duplicate contract or domain in upstream capability authority');
  }
  const authority: UpstreamCapabilityAuthority = Object.freeze({
    ...(options.operatorProfiles === undefined ? {} : { operatorProfiles: freeze(structuredClone(options.operatorProfiles)) }),
    behaviorRegistryContentDigest: registry.contentDigest,
    getUpstreamCapability: (providerApiId: string, upstreamModelId: string) => declarations.get(upstreamKey({ providerApiId, upstreamModelId })),
    getBehaviorContract: (id: string) => contracts.get(id),
    getParameterDomain: (id: string) => domains.get(id),
    getAdapterManifest: (adapterId: string, adapterVersion: string) => adapters?.manifests.find((manifest) => manifest.adapterId === adapterId && manifest.adapterVersion === adapterVersion),
  });
  registerImmutableUpstreamCapabilityAuthority(authority);
  return authority;
}

const same = (a: unknown, b: unknown): boolean => canonicalJson(a as JsonValue) === canonicalJson(b as JsonValue);

function nativeField(actual: unknown, expected: unknown, path = 'native'): string {
  if (actual !== null && expected !== null && typeof actual === 'object' && typeof expected === 'object' && !Array.isArray(actual) && !Array.isArray(expected)) {
    for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
      if (!Object.hasOwn(actual, key) || !Object.hasOwn(expected, key)) return `${path}.${key}`;
      const value = (actual as Record<string, unknown>)[key];
      const trusted = (expected as Record<string, unknown>)[key];
      if (!same(value, trusted)) return nativeField(value, trusted, `${path}.${key}`);
    }
  }
  return path;
}

function subset(narrow: ParameterDomainDefinition, broad: ParameterDomainDefinition): boolean {
  if (narrow.parameterId !== broad.parameterId) return false;
  if (narrow.domain.kind === 'enum' && broad.domain.kind === 'enum') {
    const values = broad.domain.values;
    return narrow.domain.values.every((value) => values.some((other) => same(value, other)));
  }
  return narrow.domain.kind === 'integer-range' && broad.domain.kind === 'integer-range'
    && narrow.domain.minimum >= broad.domain.minimum && narrow.domain.maximum <= broad.domain.maximum
    && (narrow.domain.minimum - broad.domain.minimum) % broad.domain.step === 0
    && narrow.domain.step % broad.domain.step === 0;
}

type CapabilitySubject = Pick<CompiledDeployment, 'deploymentId' | 'modelId' | 'endpointId' | 'providerId' | 'providerApiId' | 'upstreamModelId' | 'adapterManifestRef' | 'trustedImplementationId' | 'native'> & {
  readonly operations: readonly Pick<CompiledDeployment['operations'][number], 'operationId' | 'nativeOperationId' | 'hostDefaultReasoningEffort' | 'optionalSchemaProperties' | 'strictSchemaRefuses' | 'thinkingBudgetLevels' | 'stopSequencesRefused' | 'stopSequencesAnswerOnly' | 'maxToolDefinitions' | 'requiresExplicitToolChoice' | 'effectiveBehaviorBindings' | 'reviewedDegradationApprovals'>[];
};

/** The upstream transport key also pins the identities used for fallback targets and prices. */
export function assertUpstreamCapabilities(deployment: CapabilitySubject, authority: UpstreamCapabilityAuthority): void {
  const fail = (field: string): never => { throw new UpstreamCapabilityError(deployment, field); };
  const profile = authority.operatorProfiles?.find((candidate) => deployment.adapterManifestRef.adapterId === candidate.adapterId
    && deployment.adapterManifestRef.adapterVersion === candidate.adapterVersion
    && deployment.trustedImplementationId === candidate.trustedImplementationId && deployment.providerId === candidate.providerId);
  const operator = profile !== undefined;
  if (operator && (deployment.providerApiId !== deployment.deploymentId || !deployment.providerApiId.startsWith(profile.providerApiPrefix))) fail('operator ProviderApi');
  const declaration = operator ? undefined : authority.getUpstreamCapability(deployment.providerApiId, deployment.upstreamModelId);
  if (!operator && declaration === undefined) fail('capability declaration (contracts, domains and native)');
  if (!operator && !same(deployment.adapterManifestRef, declaration!.adapterManifestRef)) fail('adapterManifestRef');
  if (!operator && deployment.modelId !== declaration!.modelId) fail('modelId');
  if (!operator && deployment.endpointId !== declaration!.endpointId) fail('endpointId');
  const native = operator ? profile.native ?? null : declaration!.native;
  if (!same(deployment.native ?? null, native)) fail(nativeField(deployment.native ?? null, native));
  for (const operation of deployment.operations) {
    try {
      assertClassifiedChatControlBindings(operation.effectiveBehaviorBindings, authority, 'serving-singleton', operation.operationId);
    } catch {
      fail(`operation ${operation.operationId} classified Chat control witness`);
    }
    const declaredRoute = declaration?.routes.find((candidate) => candidate.operationId === operation.operationId);
    const route = operator ? { operationId: profile.operationId, nativeOperationId: profile.nativeOperationId, behaviorBindings: profile.behaviorBindings } : declaredRoute;
    if (route === undefined || route.operationId !== operation.operationId || route.nativeOperationId !== operation.nativeOperationId) fail(`operation ${operation.operationId}/${operation.nativeOperationId}`);
    if (operation.optionalSchemaProperties !== declaredRoute?.optionalSchemaProperties) fail(`operation ${operation.operationId} optional JSON schema properties`);
    if (!same(operation.strictSchemaRefuses ?? null, declaredRoute?.strictSchemaRefuses ?? null)) fail(`operation ${operation.operationId} strict JSON schema refusals`);
    const hostDefault = declaredRoute?.hostDefaultReasoningEffort;
    if (operation.hostDefaultReasoningEffort !== hostDefault) fail(`operation ${operation.operationId} host default reasoning effort`);
    const budgetLevels = declaredRoute?.thinkingBudgetLevels;
    if (!same(operation.thinkingBudgetLevels ?? null, budgetLevels ?? null)) fail(`operation ${operation.operationId} thinking budget levels`);
    const stopRefused = declaredRoute?.stopSequencesRefused;
    if (operation.stopSequencesRefused !== stopRefused) fail(`operation ${operation.operationId} stop sequences refused`);
    if (operation.stopSequencesAnswerOnly !== declaredRoute?.stopSequencesAnswerOnly) fail(`operation ${operation.operationId} stop sequences answer only`);
    const toolLimit = declaredRoute?.maxToolDefinitions;
    if (operation.maxToolDefinitions !== toolLimit) fail(`operation ${operation.operationId} maximum tool definitions`);
    if (operation.requiresExplicitToolChoice !== declaredRoute?.requiresExplicitToolChoice) fail(`operation ${operation.operationId} explicit tool choice`);
    if (!operator) {
      try {
        assertClassifiedChatControlBindings(route!.behaviorBindings, authority, 'serving-singleton', operation.operationId);
      } catch {
        fail(`operation ${operation.operationId} classified Chat control witness`);
      }
    }
    for (const decision of operation.reviewedDegradationApprovals ?? []) {
      const approved = operator ? profile.degradationIds?.includes(decision.degradationId) === true
        : declaration!.routes.some((candidate) => candidate.operationId === operation.operationId && candidate.degradationIds.includes(decision.degradationId));
      if (!approved) fail(`degradation ${decision.degradationId}`);
    }
    for (const binding of operation.effectiveBehaviorBindings) {
      const allowed = route!.behaviorBindings.find((candidate) => candidate.behaviorContractId === binding.behaviorContractId);
      if (allowed === undefined) fail(`contract ${binding.behaviorContractId}`);
      // This exact carrier replays a proof the provider returned. It selects no model parameter.
      const opaqueToolProof = operator && operation.nativeOperationId === 'google.generate-content.create'
        && isOpaqueGoogleToolContinuation(binding) && isOpaqueGoogleToolContinuation(allowed!);
      const operatorReasoning = operator && binding.parameterBindings.length !== 0 && !opaqueToolProof
        && operatorOwnsParameters(profile, operation, binding, authority, authority.getAdapterManifest(profile.adapterId, profile.adapterVersion));
      if (operator && !opaqueToolProof && !operatorReasoning && binding.parameterBindings.length !== 0) fail(`contract ${binding.behaviorContractId} parameter domains`);
      for (const parameter of binding.parameterBindings) {
        const domain = authority.getParameterDomain(parameter.parameterDomainId);
        const ceilingParameter = allowed!.parameterBindings.find((candidate) => candidate.parameterId === parameter.parameterId);
        const ceiling = ceilingParameter === undefined ? undefined : authority.getParameterDomain(ceilingParameter.parameterDomainId);
        if (domain === undefined || domain.parameterId !== parameter.parameterId || ceiling === undefined) fail(`contract ${binding.behaviorContractId} domain ${parameter.parameterDomainId}`);
        const scope = domain!.bindingScope;
        if (!operatorReasoning && (scope.kind === 'ceiling-only' || (scope.kind === 'upstreams' && !opaqueToolProof
          && !scope.upstreams.some((owner) => upstreamKey(owner) === upstreamKey(deployment))))) fail(`domain ${parameter.parameterDomainId} binding scope`);
        if (!subset(domain!, ceiling!)) fail(`contract ${binding.behaviorContractId} domain ${parameter.parameterDomainId} bound`);
      }
    }
  }
}

/** Validate all source Endpoints too, including capabilities the tenant has not selected. */
export function assertCatalogueUpstreamCapabilities(catalogue: CatalogueArtifact, manifests: readonly AdapterManifest[], deployments: readonly Pick<Deployment, 'deploymentId' | 'endpointId'>[], authority: UpstreamCapabilityAuthority): void {
  for (const endpoint of catalogue.endpoints) {
    const api = catalogue.providerApis.find((candidate) => candidate.providerApiId === endpoint.providerApiId);
    if (api === undefined) throw new Error(`Endpoint ${endpoint.endpointId} has no ProviderApi`);
    const manifest = manifests.find((candidate) => candidate.adapterId === api.adapterManifestRef.adapterId && candidate.adapterVersion === api.adapterManifestRef.adapterVersion);
    const deploymentIds = deployments.filter((candidate) => candidate.endpointId === endpoint.endpointId).map((candidate) => candidate.deploymentId);
    const subject = { ...endpoint, deploymentId: deploymentIds.join(', ') || `Endpoint ${endpoint.endpointId}`, providerId: api.providerId,
      adapterManifestRef: api.adapterManifestRef, trustedImplementationId: manifest?.trustedImplementationId ?? '',
      operations: endpoint.routes.map((route) => ({ ...route, effectiveBehaviorBindings: route.behaviorBindings })),
    };
    if (manifest === undefined) throw new UpstreamCapabilityError(subject, 'adapterManifestRef');
    assertUpstreamCapabilities(subject, authority);
  }
}
