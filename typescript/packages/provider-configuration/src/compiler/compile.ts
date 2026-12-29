import { type UpstreamCapabilityAuthority, createUpstreamCapabilityAuthority, assertCatalogueUpstreamCapabilities } from '../upstream-capabilities.js';
import {
  type CompiledProviderConfiguration,
  type CatalogueArtifact,
  type TenantConfiguration,
  CatalogueArtifactSchema,
  TenantConfigurationSchema,
  AdapterRegistrySnapshotSchema,
  BehaviorContractRegistrySnapshotSchema,
  ProjectionContractRegistrySnapshotSchema,
  RoutingStrategyRegistrySnapshotSchema,
  ModelGroupStrategyRegistrySnapshotSchema,
  type CompiledDeployment,
} from '../schemas.js';
import { provedOnce, rootsKey } from '../proof-cache.js';
import { assertSecretFreeSealedArtifacts, sealArtifact } from '../artifact-digests.js';
import { validateModelMetadataArtifact } from '../model-metadata.js';
import { compileOperatorModelGroupStrategy, compileReviewedModelGroupStrategy } from './strategy-identity.js';
import { validateCatalogueGraph } from '../validation.js';
import { validateBehaviorRegistry } from './behavior-registry.js';
import { assertCatalogueFallbackTargets, assertDeploymentFallbackTargets } from '../fallback-targets.js';
import { indexUnique, manifestKey, exactJson, compareId, modelGroupStrategyKey, projectionContractKey, routingStrategyKey } from './lookups.js';
import { type TenantSlot, assertTenantSlotReferences } from '../tenant-slots.js';
import { validateManifest } from './manifests.js';
import { assertReplayRetentionContract } from './replay-retention.js';
import { assertCatalogueNativeEndpoints, assertWireApprovals } from '../endpoint-native.js';
import { compileDeployment, type DeploymentSources } from './deployments.js';
import { compileDeploymentGroups } from './deployment-groups.js';
import { compileModelGroups } from './model-groups.js';
import { validateCompiledProviderConfiguration } from './validate.js';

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

  const sources: DeploymentSources = {
    providers, providerApis, models, endpoints, providerTenants, policies, manifests,
    behaviorRegistry, capabilityAuthority, measuredVariants, nativeOutputLimitExemptions,
  };
  const deployments = tenant.deployments.map((deployment) => compileDeployment(deployment, sources));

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
