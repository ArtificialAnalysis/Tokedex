import { fallbackTargetModelIds, type FallbackBehaviorRegistry } from './provider-managed-fallback.js';
import type { CatalogueArtifact, CompiledDeployment, Endpoint, TenantConfiguration } from './schemas.js';

function targetEndpoint(catalogue: CatalogueArtifact, source: Endpoint, modelId: string): Endpoint {
  if (source.modelId === modelId) throw new Error('provider-managed fallback cannot target its source model');
  const candidates = catalogue.endpoints.filter((endpoint) => endpoint.providerApiId === source.providerApiId && endpoint.modelId === modelId);
  if (candidates.length !== 1) throw new Error('provider-managed fallback target must resolve to exactly one Endpoint on the same ProviderApi: ' + modelId);
  return candidates[0]!;
}

export function assertCatalogueFallbackTargets(catalogue: CatalogueArtifact, registry: FallbackBehaviorRegistry): void {
  for (const endpoint of catalogue.endpoints) {
    for (const route of endpoint.routes) {
      for (const modelId of fallbackTargetModelIds(route.behaviorBindings, registry)) targetEndpoint(catalogue, endpoint, modelId);
    }
  }
}

export function assertDeploymentFallbackTargets(catalogue: CatalogueArtifact, tenant: TenantConfiguration,
  deployments: readonly CompiledDeployment[], registry: FallbackBehaviorRegistry): void {
  for (const source of deployments) {
    if (!source.enabled) continue;
    for (const operation of source.operations) {
      for (const modelId of fallbackTargetModelIds(operation.effectiveBehaviorBindings, registry)) {
        const endpoint = targetEndpoint(catalogue, catalogue.endpoints.find((candidate) => candidate.endpointId === source.endpointId)!, modelId);
        const providerTenant = tenant.providerTenants.find((candidate) => candidate.providerTenantId === source.providerTenantId)!;
        if (!providerTenant.enabledEndpointIds.includes(endpoint.endpointId) || !deployments.some((candidate) => candidate.enabled
          && candidate.endpointId === endpoint.endpointId && candidate.providerTenantId === source.providerTenantId
          && candidate.operations.some((target) => target.operationId === operation.operationId && target.providerDialectId === operation.providerDialectId
            && target.nativeOperationId === operation.nativeOperationId))) {
          throw new Error('provider-managed fallback target is inactive for the source ProviderTenant: ' + modelId);
        }
      }
    }
  }
}
