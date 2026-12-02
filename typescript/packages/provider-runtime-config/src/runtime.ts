import { compileDirectProviderAPIs, DirectProviderAPIsConfigError } from './compiler.js';
import type {
  Deployment,
  DirectProviderAPIsRuntimeConfig,
  Endpoint,
  Model,
  Provider,
  ProviderAPI,
  ProviderAPIProtocol,
  ProviderTenant,
} from './types.js';

export interface ResolvedDirectProviderAPIDeployment {
  readonly provider: Provider;
  readonly providerApi: ProviderAPI;
  readonly model: Model;
  readonly endpoint: Endpoint;
  readonly providerTenant: ProviderTenant;
  readonly deployment: Deployment;
}

// The full document is revalidated first so callers can never select from
// stale, partially trusted, or reference-inconsistent JSON. Callers holding an
// already compiled config use resolveCompiledDirectProviderAPIDeployment.
export function resolveDirectProviderAPIDeployment(
  runtime: unknown,
  deploymentId: string,
  expectedProtocol?: ProviderAPIProtocol
): ResolvedDirectProviderAPIDeployment {
  return resolveCompiledDirectProviderAPIDeployment(compileDirectProviderAPIs(runtime), deploymentId, expectedProtocol);
}

export function resolveCompiledDirectProviderAPIDeployment(
  config: DirectProviderAPIsRuntimeConfig,
  deploymentId: string,
  expectedProtocol?: ProviderAPIProtocol
): ResolvedDirectProviderAPIDeployment {
  const deployment = config.deployments.find((item) => item.id === deploymentId);
  if (deployment === undefined) {
    throw new DirectProviderAPIsConfigError('requested Deployment is not present');
  }
  const endpoint = requiredById(config.endpoints, deployment.endpointId, 'Endpoint');
  const providerApi = requiredById(config.providerApis, endpoint.providerApiId, 'ProviderAPI');
  const providerTenant = requiredById(config.providerTenants, deployment.providerTenantId, 'ProviderTenant');
  const provider = requiredById(config.providers, providerApi.providerId, 'Provider');
  const model = requiredById(config.models, endpoint.modelId, 'Model');

  if (expectedProtocol !== undefined && providerApi.protocol !== expectedProtocol) {
    throw new DirectProviderAPIsConfigError('requested Deployment does not use the expected ProviderAPI protocol');
  }

  return { provider, providerApi, model, endpoint, providerTenant, deployment };
}

function requiredById<Item extends { readonly id: string }>(
  items: readonly Item[],
  id: string,
  kind: string
): Item {
  const item = items.find((candidate) => candidate.id === id);
  if (item === undefined) {
    // compileDirectProviderAPIs currently makes this unreachable. Keep the
    // runtime resolver total if the compiler evolves independently.
    throw new DirectProviderAPIsConfigError(`resolved Deployment references an unknown ${kind}`);
  }
  return item;
}
