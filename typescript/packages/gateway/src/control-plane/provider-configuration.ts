import { companionReferences, parseWorkloadIdentityPrincipal } from '@tokedex/core/provider-utils';
import { workloadIdentityBindingCredentials } from '@tokedex/provider-runtime-assets/trusted-composition';
import { identitySourcesFromEnv } from '../runtime/identity-sources.js';
import { GatewayError, type EnvSource } from '@tokedex/engine';
import type { AuthProfileDefinition, CatalogueArtifact } from '@tokedex/provider-configuration';
import { normalizeTenantSlotValue, type TenantSlot } from '@tokedex/provider-configuration/tenant-slots';
import { narrowTenantConfiguration } from '../compiled/group-authoring.js';
import { credentialSpellings, environmentSpelling, sealedSpelling } from '../config/credential-spellings.js';
import type { StoreState } from '../config/store-state.js';

interface CredentialField {
  readonly name: string;
  readonly label: string;
  readonly kind: 'secret' | 'secret-json';
  readonly required: boolean;
}

interface SettingField {
  readonly name: string;
  readonly label: string;
  readonly kind: 'setting';
  readonly required: true;
  readonly slot: TenantSlot;
}

export interface ConfigurationMethod {
  readonly id: string;
  readonly label: string;
  readonly key: string;
  readonly fields: readonly (CredentialField | SettingField)[];
}

interface ProviderConfiguration {
  readonly provider: string;
  readonly binding: string;
  readonly methods: readonly ConfigurationMethod[];
}

const field = (name: string, label: string, required = true, kind: CredentialField['kind'] = 'secret'): CredentialField =>
  ({ name, label, kind, required });

function authenticationMethods(key: string, profile?: AuthProfileDefinition): readonly { label: string; fields: readonly CredentialField[] }[] {
  switch (profile?.type) {
    case 'aws-sigv4':
      return [
        ...(profile.bearerTokenReference === undefined ? [] : [{ label: 'API key', fields: [field(profile.bearerTokenReference, 'API key')] }]),
        { label: 'AWS access keys (SigV4)', fields: [
          field(key, 'Secret access key'), field(profile.accessKeyIdReference, 'Access key ID'),
          ...(profile.sessionTokenReference === undefined ? [] : [field(profile.sessionTokenReference, 'Session token', false)]),
        ] },
      ];
    case 'oauth2-jwt-bearer':
      return [{ label: 'Service-account key', fields: [field(key, 'Service-account JSON', true, 'secret-json')] }];
    case 'snowflake-keypair-jwt':
      return [{ label: 'Key pair', fields: [field(key, 'Private key'), field(profile.userReference, 'User')] }];
    default:
      return [{ label: 'API key', fields: [field(key, 'API key')] }];
  }
}

function slotLabel(id: string): string {
  if (id === 'resource') return 'Resource name';
  const words = id.replaceAll('-', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const configurations = new WeakMap<object, readonly ProviderConfiguration[]>();

/** Join the admitted tenant's enabled endpoints to the reviewed API slot and authentication definitions. */
export function providerConfigurations(state: StoreState): readonly ProviderConfiguration[] {
  const authoring = state.compiledAuthoring;
  if (authoring === undefined) return [];
  const cached = configurations.get(authoring);
  if (cached !== undefined) return cached;
  const catalogue = authoring.catalogue as Pick<CatalogueArtifact, 'endpoints' | 'providerApis'>;
  const endpoints = new Map((catalogue?.endpoints ?? []).map((endpoint) => [endpoint.endpointId, endpoint.providerApiId]));
  const apis = new Map((catalogue?.providerApis ?? []).map((api) => [api.providerApiId, api]));
  const tenants = narrowTenantConfiguration(authoring.tenantConfiguration).providerTenants;
  const credentialNames = new Set(tenants.flatMap((tenant) => credentialSpellings(tenant.providerId, tenant.credentialResolverRef.reference)));
  for (const { credential } of workloadIdentityBindingCredentials()) credentialNames.add(credential);
  for (const api of apis.values()) {
    for (const profile of Object.values(api.authProfiles ?? {})) {
      const { required, optional } = companionReferences(profile);
      for (const name of [...required, ...optional]) credentialNames.add(name);
    }
  }
  const result: ProviderConfiguration[] = [];
  for (const tenant of tenants) {
    if (tenant.credentialResolverRef.kind !== 'environment') continue;
    const key = tenant.credentialResolverRef.reference;
    const tenantApis = [...new Set(tenant.enabledEndpointIds.map((id) => endpoints.get(id)))].flatMap((id) => {
      const api = id === undefined ? undefined : apis.get(id);
      return api?.providerId === tenant.providerId ? [api] : [];
    });
    const settings = new Map<string, SettingField>();
    for (const api of tenantApis) {
      for (const [id, slot] of Object.entries(api.slots ?? {})) {
        const name = tenant.slotResolverRefs?.[id]?.reference;
        if (name !== undefined && !credentialNames.has(name)) settings.set(id, { name, label: slotLabel(id), kind: 'setting', required: true, slot });
      }
    }
    const methods = new Map<string, ConfigurationMethod>();
    for (const api of tenantApis) {
      const profiles = Object.values(api.authProfiles ?? {});
      for (const profile of profiles.length === 0 ? [undefined] : profiles) {
        for (const auth of authenticationMethods(key, profile)) {
          const signature = JSON.stringify(auth);
          if (methods.has(signature)) continue;
          methods.set(signature, {
            id: `${tenant.providerTenantId}:${methods.size + 1}`, label: auth.label, key: auth.fields[0]!.name,
            fields: [...auth.fields, ...settings.values()],
          });
        }
      }
    }
    // A first-party Provider also takes a workload identity principal in its own binding.
    for (const identity of workloadIdentityBindings(tenant.providerId)) {
      methods.set(identity.credential, { id: `${tenant.providerTenantId}:${methods.size + 1}`, label: 'Workload identity', key: identity.credential,
        fields: [field(identity.credential, 'Principal JSON', true, 'secret-json'), ...settings.values()] });
    }
    const choices = [...methods.values()];
    if (choices.length > 1 || choices.some((method) => method.fields.length > 1 || method.fields[0]?.kind === 'secret-json')) {
      result.push({ provider: tenant.providerId, binding: key, methods: choices });
    }
  }
  configurations.set(authoring, result);
  return result;
}

/** Whether the catalogue reads this binding as one JSON credential, such as a service-account key. */
export function isJsonCredentialBinding(state: StoreState, name: string): boolean {
  return providerConfigurations(state).some(({ provider, binding, methods }) => methods.some((method) => method.fields.some((field) =>
    field.kind === 'secret-json' && (field.name === name || (field.name === binding && credentialSpellings(provider, binding).includes(name))))));
}

/** One JSON object with no whitespace around it; its interior may hold JSON whitespace, as a service-account key's private key does. */
function jsonObjectCredential(value: string): boolean {
  if (value !== value.trim()) return false;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
  } catch { return false; }
}

function refuseJsonCredential(name: string): never {
  throw new GatewayError('BadRequest', `Enter ${name} as one JSON object with no whitespace around it`);
}

function workloadIdentityBindings(providerId: string) {
  return workloadIdentityBindingCredentials().filter((binding) => binding.providerId === providerId);
}

/**
 * A workload identity principal must pass its schema and, where the gateway's
 * environment is known, name a source the deployer bound to this binding. The
 * refusal names only the schema's fields and the binding, never what was written.
 */
function assertWorkloadIdentityPrincipal(name: string, value: string, env: EnvSource | undefined): void {
  const binding = workloadIdentityBindingCredentials().find(({ credential }) => credential === name);
  if (binding === undefined) return;
  const { principal, refused } = parseWorkloadIdentityPrincipal(binding.exchange, value);
  if (refused !== undefined) throw new GatewayError('BadRequest', `${name}: ${refused}`);
  if (env === undefined) return;
  let sources: ReturnType<typeof identitySourcesFromEnv>;
  try { sources = identitySourcesFromEnv(env); } catch { sources = undefined; }
  if (sources === undefined || !sources.bound(principal.source, name)) {
    throw new GatewayError('BadRequest', `${name}: the principal's source is not an identity source the deployer bound to ${name}`);
  }
}

/** A JSON credential binding takes only one JSON object; every other binding's value is checked as before. */
export function assertCredentialValue(state: StoreState, name: string, value: string, env?: EnvSource): void {
  if (isJsonCredentialBinding(state, name) && !jsonObjectCredential(value)) refuseJsonCredential(name);
  assertWorkloadIdentityPrincipal(name, value, env);
}

/** A write that declares its value a JSON credential: the binding must read one, and the value must be one JSON object. */
export function assertJsonCredentialWrite(state: StoreState, name: string, value: string, env?: EnvSource): void {
  if (!isJsonCredentialBinding(state, name)) throw new GatewayError('BadRequest', `${name} is not a JSON credential binding, so it takes no jsonCredential`);
  if (!jsonObjectCredential(value)) refuseJsonCredential(name);
  assertWorkloadIdentityPrincipal(name, value, env);
}

export function settingValue(field: SettingField, value: string | undefined): string | null {
  try { return normalizeTenantSlotValue(field.slot, value); }
  catch { return null; }
}

export type ReadSetting = (field: SettingField) => string | null;

export function readProviderSetting(state: StoreState, env: EnvSource, unseal?: (state: StoreState, name: string) => string): ReadSetting {
  return (field) => settingValue(field, sealedSpelling(state, [field.name]) === undefined ? env[field.name] : unseal?.(state, field.name));
}

export interface ConfigurationInput {
  readonly method?: string;
  readonly settings: Readonly<Record<string, string>>;
  readonly credentials: Readonly<Record<string, string>>;
}

/** Validate the entire method against the current catalogue before sealing any input. */
export function configurationWrites(state: StoreState, env: EnvSource, name: string, input: ConfigurationInput, readSetting: ReadSetting,
  ready: (state: StoreState, name: string) => boolean): ReadonlyMap<string, string> {
  const candidates = providerConfigurations(state).flatMap(({ provider, binding, methods }) => methods.filter((method) =>
    (method.key === name || (method.key === binding && credentialSpellings(provider, binding).includes(name)))
    && (input.method === undefined || method.id === input.method)).map((method) => ({ method, provider })));
  if (candidates.length !== 1) throw new GatewayError('BadRequest', 'Select a provider configuration method for this credential binding');
  const { method, provider } = candidates[0]!;
  const settings = new Map(Object.entries(input.settings));
  const credentials = new Map(Object.entries(input.credentials));
  const writes = new Map<string, string>();
  for (const field of method.fields) {
    const fieldName = field.name === method.key ? name : field.name;
    if (field.kind === 'setting') {
      const supplied = settings.get(fieldName);
      const value = supplied === undefined ? readSetting(field) : settingValue(field, supplied);
      if (value === null) throw new GatewayError('BadRequest', `Enter a valid ${field.label} (${fieldName})`);
      if (supplied !== undefined) writes.set(fieldName, value);
      settings.delete(fieldName);
    } else {
      const supplied = credentials.get(fieldName);
      if (supplied !== undefined && field.kind === 'secret-json' && !jsonObjectCredential(supplied)) refuseJsonCredential(fieldName);
      if (supplied !== undefined) assertWorkloadIdentityPrincipal(fieldName, supplied, env);
      if (supplied !== undefined) writes.set(fieldName, supplied);
      else if (field.required) {
        const names = field.name === method.key ? credentialSpellings(provider, field.name) : [fieldName];
        const stored = sealedSpelling(state, names);
        if (!(stored === undefined ? environmentSpelling(env, names) !== undefined : ready(state, stored))) {
          throw new GatewayError('BadRequest', `Enter ${field.label} (${fieldName})`);
        }
      }
      credentials.delete(fieldName);
    }
  }
  if (settings.size !== 0 || credentials.size !== 0) throw new GatewayError('BadRequest', 'The selected method does not accept one or more submitted fields');
  if (writes.size === 0) throw new GatewayError('BadRequest', 'Enter at least one provider setting or credential to save');
  return writes;
}
