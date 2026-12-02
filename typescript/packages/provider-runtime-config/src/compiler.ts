import * as z from 'zod';
import { AuthProfileDefinitionSchema, ModelPathSegmentsSchema, NativeTransportSchema, SlotResolverReferencesSchema, TenantSlotsSchema } from '@tokedex/provider-configuration/schemas';
import { assertTenantEndpointTemplate, assertTenantSlotReferences } from '@tokedex/provider-configuration/tenant-slots';
import { directProviderContracts, reviewedOperations, reviewedRequiredHeaders } from './reviewed-wire.js';
import { canonicalJson, type JsonValue } from '@tokedex/provider-configuration/strategy';
import {
  DIRECT_PROVIDER_IDS,
  type DirectProviderAPIsRuntimeConfig,
  type DirectProviderAPIsSource,
  type DirectProviderId,
  type ProviderAPI,
} from './types.js';

const id = z.string().min(1).regex(/^[a-z0-9][a-z0-9.-]*$/);
const providerId = z.enum(DIRECT_PROVIDER_IDS);
const operation = z.object({
  id,
  method: z.literal('POST'),
  pathTemplate: z.string().min(1).startsWith('/').refine((path) => !/\s/.test(path)),
  responseMode: z.enum(['buffered', 'streaming']),
}).strict();
const providerApi = z.object({
  id,
  providerId,
  origin: z.string().min(1),
  slots: TenantSlotsSchema.optional(),
  auth: AuthProfileDefinitionSchema,
  nativeTransport: NativeTransportSchema.optional(),
  protocol: z.enum([
    'anthropic.messages',
    'google.generate-content',
    'openai.chat-completions',
    'openai.responses',
  ]),
  trustedAdapter: providerId,
  requiredHeaders: z.record(z.string().min(1), z.string().min(1)),
  operations: z.array(operation).min(1),
}).strict();
const sourceSchema = z.object({
  schemaVersion: z.literal(1),
  providers: z.array(z.object({ id: providerId, name: z.string().min(1) }).strict()).min(1),
  providerApis: z.array(providerApi).min(1),
  models: z.array(z.object({ id }).strict()).min(1),
  endpoints: z.array(z.object({
    id,
    modelId: id,
    providerApiId: id,
    providerModelId: z.string().min(1),
    modelPathSegments: ModelPathSegmentsSchema.optional(),
  }).strict()).min(1),
  providerTenants: z.array(z.object({
    id,
    providerId,
    slotResolverRefs: SlotResolverReferencesSchema.optional(),
    modelOverrides: z.record(z.string().min(1), z.string().min(1)).optional(),
    credential: z.object({
      source: z.literal('environment'),
      name: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
    }).strict(),
    endpointIds: z.array(id).min(1),
  }).strict()).min(1),
  deployments: z.array(z.object({
    id,
    endpointId: id,
    providerTenantId: id,
    publicModelId: z.string().min(1),
    limits: z.object({ maxNativeAttempts: z.literal(1), maxOutputTokens: z.number().int().positive().optional() }).strict(),
  }).strict()).min(1),
}).strict();

export class DirectProviderAPIsConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(`direct ProviderAPI configuration: ${message}`, options);
    this.name = 'DirectProviderAPIsConfigError';
  }
}

function assertUnique(kind: string, values: readonly string[]): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) throw new DirectProviderAPIsConfigError(`duplicate ${kind} id`);
    seen.add(value);
  }
}

function assertExactDirectProviders(source: DirectProviderAPIsSource): void {
  const actual = [...source.providers.map((provider) => provider.id)].sort();
  if (actual.join('\0') !== DIRECT_PROVIDER_IDS.join('\0')) {
    throw new DirectProviderAPIsConfigError('providers must be exactly the reviewed Provider set');
  }
}

function providerApiProvider(api: ProviderAPI): DirectProviderId {
  if (api.protocol.startsWith('openai.')) return 'openai';
  if (api.protocol.startsWith('anthropic.')) return 'anthropic';
  return 'google';
}

function assertReviewedOperations(api: ProviderAPI): void {
  const expected = reviewedOperations[api.protocol];
  const actual = [...api.operations].sort(compareId);
  if (actual.length !== expected.length || actual.some((operationItem, index) => {
    const reviewed = expected[index];
    return reviewed === undefined
      || operationItem.id !== reviewed.id
      || operationItem.method !== reviewed.method
      || operationItem.pathTemplate !== reviewed.pathTemplate
      || operationItem.responseMode !== reviewed.responseMode;
  })) {
    throw new DirectProviderAPIsConfigError('ProviderAPI operations do not match the reviewed direct API surface');
  }
}

function assertDirectAPIContract(api: ProviderAPI): void {
  const contract: { readonly origin: string; readonly auth: ProviderAPI['auth']; readonly slots?: ProviderAPI['slots']; readonly nativeTransport?: ProviderAPI['nativeTransport'] } = directProviderContracts[api.providerId];
  assertTenantEndpointTemplate(api.origin, api.slots);
  if (api.origin !== contract.origin || slotDefinitions(api.slots) !== slotDefinitions(contract.slots)) {
    throw new DirectProviderAPIsConfigError('ProviderAPI origin is not the reviewed direct Provider origin');
  }
  const header = (auth: ProviderAPI['auth']) => ('header' in auth ? auth.header : undefined);
  if (api.auth.type !== contract.auth.type || header(api.auth) !== header(contract.auth)) {
    throw new DirectProviderAPIsConfigError('ProviderAPI auth does not match the reviewed direct Provider auth style');
  }
  if (canonicalJson((api.nativeTransport ?? null) as JsonValue) !== canonicalJson((contract.nativeTransport ?? null) as JsonValue)) throw new DirectProviderAPIsConfigError('ProviderAPI native transport does not match its reviewed contract');

  const expectedHeaders: Readonly<Record<string, string>> = reviewedRequiredHeaders[api.protocol];
  const actualHeaders = Object.entries(api.requiredHeaders);
  if (
    actualHeaders.length !== Object.keys(expectedHeaders).length
    || actualHeaders.some(([name, value]) => expectedHeaders[name] !== value)
  ) {
    throw new DirectProviderAPIsConfigError('ProviderAPI required headers do not match the reviewed direct API surface');
  }
  assertReviewedOperations(api);
}

function slotDefinitions(slots: ProviderAPI['slots']): string {
  return JSON.stringify(Object.entries(slots ?? {}).sort(([left], [right]) => compareText(left, right))
    .map(([name, slot]) => [name, slot.kind, slot.pattern, slot.headerName]));
}

function assertReferences(source: DirectProviderAPIsSource): void {
  const providers = new Set(source.providers.map((provider) => provider.id));
  const models = new Set(source.models.map((model) => model.id));
  const providerApis = new Map(source.providerApis.map((api) => [api.id, api]));
  const endpoints = new Map(source.endpoints.map((endpoint) => [endpoint.id, endpoint]));
  const tenants = new Map(source.providerTenants.map((tenant) => [tenant.id, tenant]));

  for (const api of source.providerApis) {
    if (!providers.has(api.providerId)) throw new DirectProviderAPIsConfigError('ProviderAPI references an unknown Provider');
    if (api.providerId !== providerApiProvider(api) || api.trustedAdapter !== api.providerId) {
      throw new DirectProviderAPIsConfigError('ProviderAPI protocol or trusted adapter does not match its Provider');
    }
    assertUnique('ProviderAPI operation', api.operations.map((item) => item.id));
    assertDirectAPIContract(api);
    const modes = new Set(api.operations.map((item) => item.responseMode));
    if (!modes.has('buffered') || !modes.has('streaming')) {
      throw new DirectProviderAPIsConfigError('every ProviderAPI must define buffered and streaming operations');
    }
  }

  const endpointPairs = new Set<string>();
  for (const endpoint of source.endpoints) {
    if (!models.has(endpoint.modelId)) throw new DirectProviderAPIsConfigError('Endpoint references an unknown Model');
    if (!providerApis.has(endpoint.providerApiId)) throw new DirectProviderAPIsConfigError('Endpoint references an unknown ProviderAPI');
    const pair = `${endpoint.modelId}\0${endpoint.providerApiId}`;
    if (endpointPairs.has(pair)) throw new DirectProviderAPIsConfigError('duplicate Model and ProviderAPI Endpoint');
    endpointPairs.add(pair);
  }

  const enabledEndpointIds = new Set<string>();
  for (const tenant of source.providerTenants) {
    const slots: NonNullable<ProviderAPI['slots']> = Object.assign({}, ...tenant.endpointIds.map((endpointId) => {
      const endpoint = endpoints.get(endpointId);
      return endpoint === undefined ? {} : providerApis.get(endpoint.providerApiId)?.slots ?? {};
    }));
    assertTenantSlotReferences(slots, tenant.slotResolverRefs);
    if (!providers.has(tenant.providerId)) throw new DirectProviderAPIsConfigError('ProviderTenant references an unknown Provider');
    assertUnique('ProviderTenant Endpoint', tenant.endpointIds);
    for (const modelId of Object.keys(tenant.modelOverrides ?? {})) {
      if (!models.has(modelId) || !tenant.endpointIds.some((id) => endpoints.get(id)?.modelId === modelId)) throw new DirectProviderAPIsConfigError('ProviderTenant model override must select an enabled model');
    }
    for (const endpointId of tenant.endpointIds) {
      const endpoint = endpoints.get(endpointId);
      if (endpoint === undefined) throw new DirectProviderAPIsConfigError('ProviderTenant enables an unknown Endpoint');
      const api = providerApis.get(endpoint.providerApiId);
      if (api?.providerId !== tenant.providerId) {
        throw new DirectProviderAPIsConfigError('ProviderTenant enables an Endpoint owned by another Provider');
      }
      enabledEndpointIds.add(endpointId);
    }
  }

  const deployedEndpointIds = new Set<string>();
  const deploymentPairs = new Set<string>();
  for (const deployment of source.deployments) {
    const endpoint = endpoints.get(deployment.endpointId);
    const tenant = tenants.get(deployment.providerTenantId);
    if (endpoint === undefined) throw new DirectProviderAPIsConfigError('Deployment references an unknown Endpoint');
    if (tenant === undefined) throw new DirectProviderAPIsConfigError('Deployment references an unknown ProviderTenant');
    if (!tenant.endpointIds.includes(endpoint.id)) {
      throw new DirectProviderAPIsConfigError('Deployment Endpoint is not enabled for its ProviderTenant');
    }
    const pair = `${endpoint.id}\0${tenant.id}`;
    if (deploymentPairs.has(pair)) throw new DirectProviderAPIsConfigError('duplicate Endpoint and ProviderTenant Deployment');
    deploymentPairs.add(pair);
    deployedEndpointIds.add(endpoint.id);
  }

  for (const endpoint of source.endpoints) {
    if (!enabledEndpointIds.has(endpoint.id) || !deployedEndpointIds.has(endpoint.id)) {
      throw new DirectProviderAPIsConfigError('every Endpoint must be enabled and deployed');
    }
  }
  for (const model of source.models) {
    if (!source.endpoints.some((endpoint) => endpoint.modelId === model.id)) {
      throw new DirectProviderAPIsConfigError('every Model must have an Endpoint');
    }
  }
  for (const api of source.providerApis) {
    if (!source.endpoints.some((endpoint) => endpoint.providerApiId === api.id)) {
      throw new DirectProviderAPIsConfigError('every ProviderAPI must have an Endpoint');
    }
  }
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareId(left: { readonly id: string }, right: { readonly id: string }): number {
  return compareText(left.id, right.id);
}

function sortRecord(record: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(record).sort(([left], [right]) => compareText(left, right)));
}

export function compileDirectProviderAPIs(source: unknown): DirectProviderAPIsRuntimeConfig {
  const parsed = sourceSchema.safeParse(source);
  if (!parsed.success) throw new DirectProviderAPIsConfigError('source is structurally invalid');
  const config: DirectProviderAPIsSource = parsed.data;

  assertUnique('Provider', config.providers.map((item) => item.id));
  assertUnique('ProviderAPI', config.providerApis.map((item) => item.id));
  assertUnique('Model', config.models.map((item) => item.id));
  assertUnique('Endpoint', config.endpoints.map((item) => item.id));
  assertUnique('ProviderTenant', config.providerTenants.map((item) => item.id));
  assertUnique('Deployment', config.deployments.map((item) => item.id));
  assertExactDirectProviders(config);
  assertReferences(config);

  return {
    schemaVersion: 1,
    providers: [...config.providers].sort(compareId),
    providerApis: [...config.providerApis].sort(compareId).map((api) => ({
      ...api,
      requiredHeaders: sortRecord(api.requiredHeaders),
      operations: [...api.operations].sort(compareId).map((operationItem) => ({
        ...operationItem,
      })),
    })),
    models: [...config.models].sort(compareId),
    endpoints: [...config.endpoints].sort(compareId),
    providerTenants: [...config.providerTenants].sort(compareId).map((tenant) => ({
      ...tenant,
      endpointIds: [...tenant.endpointIds].sort(compareText),
    })),
    deployments: [...config.deployments].sort(compareId),
  };
}

export function serializeDirectProviderAPIs(source: unknown): string {
  return `${JSON.stringify(compileDirectProviderAPIs(source), null, 2)}\n`;
}
