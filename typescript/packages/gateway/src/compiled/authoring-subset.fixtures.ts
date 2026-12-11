import {
  fallbackTargetModelIds,
  sealArtifact,
  type AdapterRegistrySnapshot,
  type BehaviorContractBinding,
  type BehaviorContractRegistrySnapshot,
  type CatalogueArtifact,
  type ModelMetadataArtifact,
  type ProjectionContractRegistrySnapshot,
  type RoutingStrategyRegistrySnapshot,
  type TenantConfiguration,
} from '@tokedex/provider-configuration';
import type { CompiledGatewayAuthoring } from './authoring.js';

/** The test catalogue's reviewed inputs, restricted to the Groups and their transitive dependencies a test exercises. */
export function compactAuthoringGroups(authoring: CompiledGatewayAuthoring, groupIds: readonly string[], modelGroupIds: readonly string[] = []): CompiledGatewayAuthoring {
  const catalogue = authoring.catalogue as CatalogueArtifact;
  const tenant = authoring.tenantConfiguration as TenantConfiguration;
  const selected = new Set(groupIds);
  const selectedModelGroups = new Set(modelGroupIds);
  const modelGroups = tenant.modelGroups?.filter((group) => selectedModelGroups.has(group.modelGroupId)) ?? [];
  for (const id of selectedModelGroups) {
    if (!modelGroups.some((group) => group.modelGroupId === id)) throw new Error(`unknown fixture ModelGroup ${id}`);
  }
  for (const group of modelGroups) {
    for (const member of group.models) for (const ref of member.deploymentGroups) selected.add(ref.groupId);
  }
  // Fallback targets remain complete even when the selected Group is not addressable.
  for (const id of selected) {
    const group = tenant.deploymentGroups.find((entry) => entry.groupId === id);
    if (group === undefined) throw new Error(`unknown fixture DeploymentGroup ${id}`);
    for (const rule of group.routing.fallbackRules) for (const target of rule.fallbackGroupIds) selected.add(target);
    for (const route of group.routing.capabilityRoutes ?? []) selected.add(route.groupId);
    if (group.routing.whenUnavailableGroupId !== undefined) selected.add(group.routing.whenUnavailableGroupId);
  }
  const deploymentGroups = tenant.deploymentGroups.filter((group) => selected.has(group.groupId));
  const deploymentIds = new Set(deploymentGroups.flatMap((group) => group.deploymentIds));
  const endpointIds = new Set(tenant.deployments.filter((deployment) => deploymentIds.has(deployment.deploymentId)).map((deployment) => deployment.endpointId));
  const registry = authoring.behaviorContractRegistry as BehaviorContractRegistrySnapshot;
  const fallbackRegistry = {
    contracts: new Map(registry.behaviorContracts.map((contract) => [contract.behaviorContractId, contract])),
    domains: new Map(registry.parameterDomains.map((domain) => [domain.parameterDomainId, domain])),
  };
  const fallbackEndpoints = (endpointId: string) => {
    const source = catalogue.endpoints.find((endpoint) => endpoint.endpointId === endpointId)!;
    const targets = new Set(source.routes.flatMap((route) => fallbackTargetModelIds(route.behaviorBindings, fallbackRegistry)));
    return catalogue.endpoints.filter((endpoint) => endpoint.providerApiId === source.providerApiId && targets.has(endpoint.modelId));
  };
  // Native fallback targets need active tenant deployments, without adding public Groups.
  for (const id of deploymentIds) {
    const source = tenant.deployments.find((deployment) => deployment.deploymentId === id)!;
    for (const endpoint of fallbackEndpoints(source.endpointId)) {
      endpointIds.add(endpoint.endpointId);
      if (!source.enabled) continue;
      for (const target of tenant.deployments) {
        if (target.enabled && target.providerTenantId === source.providerTenantId && target.endpointId === endpoint.endpointId) {
          deploymentIds.add(target.deploymentId);
        }
      }
    }
  }
  // Catalogue admission checks every retained route, including endpoints without a deployment.
  for (const id of endpointIds) for (const target of fallbackEndpoints(id)) endpointIds.add(target.endpointId);
  const deployments = tenant.deployments.filter((deployment) => deploymentIds.has(deployment.deploymentId));
  const endpoints = catalogue.endpoints.filter((endpoint) => endpointIds.has(endpoint.endpointId));
  const modelIds = new Set(endpoints.map((endpoint) => endpoint.modelId));
  const providerApiIds = new Set(endpoints.map((endpoint) => endpoint.providerApiId));
  const providerApis = catalogue.providerApis.filter((api) => providerApiIds.has(api.providerApiId));
  const providerIds = new Set(providerApis.map((api) => api.providerId));
  const providerTenantIds = new Set(deployments.map((deployment) => deployment.providerTenantId));
  const policyIds = new Set(deployments.map((deployment) => deployment.fidelityPolicyId));
  const { revision: _catalogueRevision, contentDigest: _catalogueDigest, ...catalogueSource } = catalogue;
  const { revision: _tenantRevision, contentDigest: _tenantDigest, modelGroups: _modelGroups, ...tenantSource } = tenant;
  // Each caller owns its mutable inputs; installed registries and model facts are unchanged.
  return structuredClone({
    ...authoring,
    catalogue: sealArtifact('catalogue.v1', {
      ...catalogueSource,
      providers: catalogue.providers.filter((provider) => providerIds.has(provider.providerId)),
      providerApis,
      models: catalogue.models.filter((model) => modelIds.has(model.modelId)),
      endpoints,
    }),
    tenantConfiguration: sealArtifact('tenant-configuration.v1', {
      ...tenantSource,
      providerTenants: tenant.providerTenants.filter((provider) => providerTenantIds.has(provider.providerTenantId)).map((provider) => ({
        ...provider, enabledEndpointIds: provider.enabledEndpointIds.filter((id) => endpointIds.has(id)),
      })),
      fidelityPolicies: tenant.fidelityPolicies.filter((policy) => policyIds.has(policy.policyId)),
      deployments,
      deploymentGroups,
      ...(modelGroups.length === 0 ? {} : { modelGroups }),
    }),
  });
}

type SealedSource = { readonly schemaVersion: string; readonly revision: string; readonly contentDigest: string; readonly revisionInputs: Parameters<typeof sealArtifact>[1]['revisionInputs'] };

function reseal<Source extends SealedSource>(source: Source, changes: Partial<Source>): Source {
  const { revision: _revision, contentDigest: _digest, ...body } = source;
  return sealArtifact(source.schemaVersion, { ...body, ...changes }) as Source;
}

/** Close the selected source documents over only the reviewed registries and facts they can use. */
export function compactAuthoringRegistries(authoring: CompiledGatewayAuthoring): CompiledGatewayAuthoring {
  const catalogue = authoring.catalogue as CatalogueArtifact;
  const tenant = authoring.tenantConfiguration as TenantConfiguration;
  const adapters = authoring.adapterRegistry as AdapterRegistrySnapshot;
  const behaviors = authoring.behaviorContractRegistry as BehaviorContractRegistrySnapshot;
  const projections = authoring.projectionContractRegistry as ProjectionContractRegistrySnapshot;
  const routing = authoring.routingStrategyRegistry as RoutingStrategyRegistrySnapshot;
  const metadata = authoring.modelMetadata as ModelMetadataArtifact;
  const key = (id: string, version: string) => `${id}\0${version}`;
  const adapterIds = new Set(catalogue.providerApis.map((api) => key(api.adapterManifestRef.adapterId, api.adapterManifestRef.adapterVersion)));
  const projectionIds = new Set(tenant.deploymentGroups.map((group) => key(group.projectionContractRef.projectionContractId, group.projectionContractRef.projectionContractVersion)));
  // An operator's provider order keeps a Group's own strategy, so the Groups' strategies are the closure.
  const routingIds = new Set(tenant.deploymentGroups.map((group) => key(group.routing.routingStrategyRef.routingStrategyId, group.routing.routingStrategyRef.routingStrategyVersion)));
  const manifests = adapters.manifests.filter((manifest) => adapterIds.has(key(manifest.adapterId, manifest.adapterVersion)));
  const contracts = projections.contracts.filter((contract) => projectionIds.has(key(contract.projectionContractId, contract.projectionContractVersion)));
  const bindings: BehaviorContractBinding[] = [
    ...manifests.flatMap((manifest) => manifest.operations.flatMap((operation) => operation.behaviorCeiling)),
    ...contracts.flatMap((contract) => contract.behaviorCeiling),
    ...catalogue.endpoints.flatMap((endpoint) => endpoint.routes.flatMap((route) => route.behaviorBindings)),
    ...tenant.deployments.flatMap((deployment) => deployment.behaviorSelections.flatMap((selection) => selection.bindings)),
    ...tenant.deploymentGroups.flatMap((group) => group.behaviorSelections),
  ];
  const behaviorIds = new Set(bindings.map((binding) => binding.behaviorContractId));
  const definitions = new Map(behaviors.behaviorContracts.map((contract) => [contract.behaviorContractId, contract]));
  for (const id of behaviorIds) {
    const definition = definitions.get(id);
    if (definition === undefined) throw new Error(`unknown compact fixture behavior ${id}`);
    for (const required of definition.requiredBehaviorContractIds) behaviorIds.add(required);
  }
  const domainIds = new Set(bindings.flatMap((binding) => binding.parameterBindings.map((parameter) => parameter.parameterDomainId)));
  const upstreamIds = new Set(catalogue.endpoints.map((endpoint) => key(endpoint.providerApiId, endpoint.upstreamModelId)));
  const endpointIds = new Set(catalogue.endpoints.map((endpoint) => endpoint.endpointId));
  const modelIds = new Set(catalogue.models.map((model) => model.modelId));
  return structuredClone({
    ...authoring,
    adapterRegistry: reseal(adapters, { manifests }),
    behaviorContractRegistry: reseal(behaviors, {
      behaviorContracts: behaviors.behaviorContracts.filter((contract) => behaviorIds.has(contract.behaviorContractId)),
      parameterDomains: behaviors.parameterDomains.filter((domain) => domainIds.has(domain.parameterDomainId)),
      upstreamCapabilities: behaviors.upstreamCapabilities.filter((upstream) => upstreamIds.has(key(upstream.providerApiId, upstream.upstreamModelId))),
    }),
    projectionContractRegistry: reseal(projections, { contracts }),
    routingStrategyRegistry: reseal(routing, { strategies: routing.strategies.filter((strategy) => routingIds.has(key(strategy.routingStrategyId, strategy.routingStrategyVersion))) }),
    modelMetadata: reseal(metadata, {
      endpoints: metadata.endpoints.filter((endpoint) => endpointIds.has(endpoint.endpointId)),
      models: metadata.models.filter((model) => modelIds.has(model.modelId)),
    }),
  });
}
