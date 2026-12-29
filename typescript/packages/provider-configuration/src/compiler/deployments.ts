import type { UpstreamCapabilityAuthority } from '../upstream-capabilities.js';
import type { AdapterManifest, CatalogueArtifact, TenantConfiguration } from '../schemas.js';
import { resolveDeploymentLimits } from '../deployment-limits.js';
import { requiresMaxOutputTokens } from '../endpoint-native.js';
import { narrowBehaviorBindings } from './behavior-bindings.js';
import type { BehaviorRegistryIndex } from './behavior-registry.js';
import { assertOneOperation } from './group-fidelity.js';
import { compareId, indexUnique, manifestKey } from './lookups.js';
import { compileAdmission } from './manifests.js';
import { streamCancellationTransportDigest } from './transport-digest.js';

/** What a deployment is compiled from, each part indexed by its id. */
export interface DeploymentSources {
  readonly providers: ReadonlyMap<string, CatalogueArtifact['providers'][number]>;
  readonly providerApis: ReadonlyMap<string, CatalogueArtifact['providerApis'][number]>;
  readonly models: ReadonlyMap<string, CatalogueArtifact['models'][number]>;
  readonly endpoints: ReadonlyMap<string, CatalogueArtifact['endpoints'][number]>;
  readonly providerTenants: ReadonlyMap<string, TenantConfiguration['providerTenants'][number]>;
  readonly policies: ReadonlyMap<string, TenantConfiguration['fidelityPolicies'][number]>;
  readonly manifests: ReadonlyMap<string, AdapterManifest>;
  readonly behaviorRegistry: BehaviorRegistryIndex;
  readonly capabilityAuthority: UpstreamCapabilityAuthority;
  /** Each model's measured output speed, by variant id. */
  readonly measuredVariants: ReadonlyMap<string, ReadonlyMap<string, number | undefined>>;
  readonly nativeOutputLimitExemptions: ReadonlySet<string> | undefined;
}

export function compileDeployment(deployment: TenantConfiguration['deployments'][number], sources: DeploymentSources) {
  const {
    providers, providerApis, models, endpoints, providerTenants, policies, manifests,
    behaviorRegistry, capabilityAuthority, measuredVariants, nativeOutputLimitExemptions,
  } = sources;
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
      ...(route.optionalSchemaProperties === undefined ? {} : { optionalSchemaProperties: route.optionalSchemaProperties }),
      ...(route.strictSchemaRefuses === undefined ? {} : { strictSchemaRefuses: route.strictSchemaRefuses }),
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
    ...(endpoint.deprecatedAt === undefined ? {} : { deprecatedAt: endpoint.deprecatedAt }),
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
}
