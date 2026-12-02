import { isDeepStrictEqual } from 'node:util';
import type { SlotReference } from '@tokedex/provider-configuration/tenant-slots';
import {
  validateCompiledProviderConfiguration,
  type CompiledDeployment,
  type UpstreamCapabilityAuthority,
  type CompiledProviderConfiguration,
} from '@tokedex/provider-configuration';
import { compileDirectProviderAPIs, DirectProviderAPIsConfigError } from './compiler.js';
import {
  authProfiles,
  directProviderContracts,
  isProviderAPIProtocol,
  reviewedOperations,
  reviewedRequiredHeaders,
  trustedImplementations,
} from './reviewed-wire.js';
import {
  DIRECT_PROVIDER_IDS,
  type Deployment,
  type DirectProviderAPIsRuntimeConfig,
  type DirectProviderAPIsSource,
  type DirectProviderId,
  type Endpoint,
  type Model,
  type Provider,
  type ProviderAPI,
  type ProviderTenant,
} from './types.js';

function isDirectProviderId(value: string): value is DirectProviderId {
  return DIRECT_PROVIDER_IDS.some((id) => id === value);
}

function lookup<Value>(table: Readonly<Record<string, Value>>, key: string, kind: string): Value {
  const value = Object.hasOwn(table, key) ? table[key] : undefined;
  if (value === undefined) {
    throw new DirectProviderAPIsConfigError(`compiled Deployment uses an unreviewed ${kind} "${key}"`);
  }
  return value;
}

function collect<Item>(items: Map<string, Item>, id: string, item: Item, kind: string): void {
  const existing = items.get(id);
  if (existing === undefined) {
    items.set(id, item);
  } else if (!isDeepStrictEqual(existing, item)) {
    throw new DirectProviderAPIsConfigError(`compiled Deployments disagree about ${kind} "${id}"`);
  }
}

function projectProviderAPI(deployment: CompiledDeployment, providerId: DirectProviderId): ProviderAPI {
  const [first, ...rest] = deployment.operations;
  if (first === undefined) {
    throw new DirectProviderAPIsConfigError('compiled Deployment has no operations');
  }
  if (rest.some((operation) => (
    operation.providerDialectId !== first.providerDialectId || operation.authProfileId !== first.authProfileId
  ))) {
    throw new DirectProviderAPIsConfigError('compiled Deployment operations disagree about the ProviderAPI protocol or auth');
  }
  const protocol = first.providerDialectId;
  if (!isProviderAPIProtocol(protocol)) {
    throw new DirectProviderAPIsConfigError(`compiled Deployment uses an unreviewed provider dialect "${protocol}"`);
  }
  return {
    id: deployment.providerApiId,
    providerId,
    origin: deployment.providerApiOrigin,
    ...(deployment.slots === undefined ? {} : { slots: deployment.slots }),
    auth: first.authProfile ?? lookup(authProfiles, first.authProfileId, 'auth profile'),
    ...(deployment.nativeTransport === undefined ? {} : { nativeTransport: deployment.nativeTransport }),
    protocol,
    trustedAdapter: lookup(trustedImplementations, deployment.trustedImplementationId, 'trusted implementation'),
    requiredHeaders: reviewedRequiredHeaders[protocol],
    operations: reviewedOperations[protocol],
  };
}

function projectCredential(deployment: CompiledDeployment): ProviderTenant['credential'] {
  const ref = deployment.credentialResolverRef;
  if (ref.kind !== 'environment') {
    throw new DirectProviderAPIsConfigError('ProviderTenant credential must resolve from the environment');
  }
  return { source: 'environment', name: ref.reference };
}

function projectMaxNativeAttempts(deployment: CompiledDeployment): 1 {
  if (deployment.limits.maxNativeAttempts !== 1) {
    throw new DirectProviderAPIsConfigError('Deployment limits.maxNativeAttempts must be exactly 1');
  }
  return 1;
}

function validateCompiled(compiled: unknown, authority: UpstreamCapabilityAuthority): CompiledProviderConfiguration {
  try {
    return validateCompiledProviderConfiguration(compiled, authority);
  } catch (error) {
    throw new DirectProviderAPIsConfigError('compiled provider configuration is invalid', { cause: error });
  }
}

export function projectDirectProviderAPIsSource(compiled: unknown, authority: UpstreamCapabilityAuthority): DirectProviderAPIsSource {
  const configuration = validateCompiled(compiled, authority);
  const providers = new Map<string, Provider>();
  const providerApis = new Map<string, ProviderAPI>();
  const models = new Map<string, Model>();
  const endpoints = new Map<string, Endpoint>();
  const tenants = new Map<string, Omit<ProviderTenant, 'endpointIds'>>();
  const tenantSlotReferences = new Map<string, Map<string, SlotReference>>();
  const tenantModelOverrides = new Map<string, Map<string, string>>();
  const tenantEndpointIds = new Map<string, Set<string>>();
  const deployments: Deployment[] = [];

  for (const deployment of configuration.deployments) {
    const providerId = deployment.providerId;
    if (!isDirectProviderId(providerId)) {
      throw new DirectProviderAPIsConfigError(`compiled Deployment references Provider "${providerId}" outside the direct slice`);
    }
    collect(providers, providerId, { id: providerId, name: directProviderContracts[providerId].name }, 'Provider');
    collect(providerApis, deployment.providerApiId, projectProviderAPI(deployment, providerId), 'ProviderAPI');
    collect(models, deployment.modelId, { id: deployment.modelId }, 'Model');
    collect(endpoints, deployment.endpointId, {
      id: deployment.endpointId,
      modelId: deployment.modelId,
      providerApiId: deployment.providerApiId,
      providerModelId: deployment.upstreamModelId,
      ...(deployment.modelPathSegments === undefined ? {} : { modelPathSegments: deployment.modelPathSegments }),
    }, 'Endpoint');
    collect(tenants, deployment.providerTenantId, {
      id: deployment.providerTenantId,
      providerId,
      credential: projectCredential(deployment),
    }, 'ProviderTenant');
    const references = tenantSlotReferences.get(deployment.providerTenantId) ?? new Map<string, SlotReference>();
    for (const [name, reference] of Object.entries(deployment.slotResolverRefs ?? {})) collect(references, name, reference, 'ProviderTenant slot');
    tenantSlotReferences.set(deployment.providerTenantId, references);
    const overrides = tenantModelOverrides.get(deployment.providerTenantId) ?? new Map<string, string>();
    if (deployment.wireModelId !== undefined) collect(overrides, deployment.modelId, deployment.wireModelId, 'ProviderTenant model override');
    tenantModelOverrides.set(deployment.providerTenantId, overrides);
    let enabled = tenantEndpointIds.get(deployment.providerTenantId);
    if (enabled === undefined) {
      enabled = new Set();
      tenantEndpointIds.set(deployment.providerTenantId, enabled);
    }
    enabled.add(deployment.endpointId);
    deployments.push({
      id: deployment.deploymentId,
      endpointId: deployment.endpointId,
      providerTenantId: deployment.providerTenantId,
      publicModelId: deployment.modelId,
      limits: {
        maxNativeAttempts: projectMaxNativeAttempts(deployment),
        ...(deployment.limits.maxOutputTokens === undefined ? {} : { maxOutputTokens: deployment.limits.maxOutputTokens }),
      },
    });
  }

  return {
    schemaVersion: 1,
    providers: [...providers.values()],
    providerApis: [...providerApis.values()],
    models: [...models.values()],
    endpoints: [...endpoints.values()],
    providerTenants: [...tenants.values()].map((tenant) => ({
      ...tenant,
      ...(tenantSlotReferences.get(tenant.id)!.size === 0 ? {} : { slotResolverRefs: Object.fromEntries(tenantSlotReferences.get(tenant.id)!) }),
      ...(tenantModelOverrides.get(tenant.id)!.size === 0 ? {} : { modelOverrides: Object.fromEntries(tenantModelOverrides.get(tenant.id)!) }),
      endpointIds: [...(tenantEndpointIds.get(tenant.id) ?? [])],
    })),
    deployments,
  };
}

export function projectDirectProviderAPIs(compiled: unknown, authority: UpstreamCapabilityAuthority): DirectProviderAPIsRuntimeConfig {
  return compileDirectProviderAPIs(projectDirectProviderAPIsSource(compiled, authority));
}
