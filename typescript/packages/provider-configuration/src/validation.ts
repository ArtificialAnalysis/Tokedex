import type { CatalogueArtifact } from './schemas.js';

function assertUnique(values: readonly string[], label: string): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) throw new Error(`Duplicate ${label} ${value}`);
    seen.add(value);
  }
}

export function validateCatalogueGraph(catalogue: CatalogueArtifact): void {
  assertUnique(catalogue.providers.map((entry) => entry.providerId), 'providerId');
  assertUnique(catalogue.providerApis.map((entry) => entry.providerApiId), 'providerApiId');
  assertUnique(catalogue.models.map((entry) => entry.modelId), 'modelId');
  assertUnique(catalogue.endpoints.map((entry) => entry.endpointId), 'endpointId');

  const providerIds = new Set(catalogue.providers.map((entry) => entry.providerId));
  const providerApiIds = new Set(catalogue.providerApis.map((entry) => entry.providerApiId));
  const modelIds = new Set(catalogue.models.map((entry) => entry.modelId));
  for (const providerApi of catalogue.providerApis) {
    if (!providerIds.has(providerApi.providerId)) {
      throw new Error(`ProviderAPI ${providerApi.providerApiId} references unknown provider ${providerApi.providerId}`);
    }
  }
  for (const endpoint of catalogue.endpoints) {
    if (!providerApiIds.has(endpoint.providerApiId)) {
      throw new Error(`Endpoint ${endpoint.endpointId} references unknown ProviderAPI ${endpoint.providerApiId}`);
    }
    if (!modelIds.has(endpoint.modelId)) {
      throw new Error(`Endpoint ${endpoint.endpointId} references unknown model ${endpoint.modelId}`);
    }
    assertUnique(endpoint.routes.map((route) => route.operationId), `operationId on endpoint ${endpoint.endpointId}`);
    if (endpoint.variants !== undefined) {
      assertUnique(endpoint.variants.map((variant) => variant.variantId), `variantId on endpoint ${endpoint.endpointId}`);
    }
    for (const route of endpoint.routes) {
      assertUnique(
        route.behaviorBindings.map((binding) => binding.behaviorContractId),
        `behaviorContractId on endpoint route ${endpoint.endpointId}/${route.operationId}`,
      );
      assertUnique(route.degradationIds, `degradationId on endpoint route ${endpoint.endpointId}/${route.operationId}`);
    }
  }
}
