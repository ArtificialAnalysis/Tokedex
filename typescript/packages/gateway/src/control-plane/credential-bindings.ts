// What the Providers page asks: which provider credentials does this gateway
// actually hold, and where does each one come from?
//
// The answer has TWO sources and the dashboard only ever saw one of them. A
// credential may be stored (sealed) or it may simply be
// present in the process environment, which is how every container deployment
// supplies one — `compose.self-host.yaml` forwards OPENAI_API_KEY and friends
// and nothing writes them to the store, by design (env stays a
// resolve-time fallback, never a thing the control plane persists for you).
// Listing only the store therefore reported "No keys yet" on a gateway that was
// routing live traffic through three of them.
//
// RESOLUTION IS NOT REIMPLEMENTED HERE. The spelling/precedence helpers are the
// ones the gateway executes with (`credentialSpellings`, `sealedSpelling`,
// `environmentSpelling`), so a row cannot claim a source the call would not
// find. A second copy of that precedence is exactly the drift the gateway-status
// golden exists to catch.

import { PROVIDER_DESCRIPTORS, type EnvSource, type ProviderDescriptor } from '@tokedex/engine';
import { credentialReady, credentialSpellings, environmentSpelling, principalSet, sealedSpelling } from '../config/credential-spellings.js';
import { narrowTenantConfiguration } from '../compiled/group-authoring.js';
import type { StoreState } from '../config/store-state.js';
import { providerConfigurations, readProviderSetting } from './provider-configuration.js';
import { workloadIdentityBindingCredentials } from '@tokedex/provider-runtime-assets/trusted-composition';
import { companionReferences, workloadIdentityRefusal, workloadIdentityUse } from '@tokedex/core/provider-utils';
import { identitySourcesFromEnv } from '../runtime/identity-sources.js';

/**
 * A value the installed compiled catalogue binds for a provider: its key, a
 * companion the key's signing profile requires (an AWS access key id), a
 * Bedrock API key a signing profile accepts instead of its key pair, or a
 * tenant slot (an AWS region, an Azure resource name). Each is sealed like a
 * key and read sealed-before-environment, so a host is configurable here.
 */
export interface CompiledCredential {
  readonly name: string;
  readonly providers: ReadonlyArray<string>;
  readonly kind: 'key' | 'companion' | 'bearer-token' | 'slot';
}

interface AuthoringProviderApis {
  readonly providerApis?: ReadonlyArray<{ readonly providerId: string; readonly authProfiles?: Readonly<Record<string, { readonly type: string }>> }>;
}

/**
 * The environment values a compiled tenant binds, in name order: each tenant's
 * key, the companions its provider's signing profiles require, a Bedrock API
 * key a signing profile accepts instead, and its slots. With `optionalCompanions`, also each companion a signing
 * profile reads when it is set (an AWS session token), as a companion: the binding list shows those, while the init
 * wizard asks only for what a provider needs.
 */
export function compiledCredentials(authoring: { readonly tenantConfiguration: unknown; readonly catalogue: unknown },
  options: { readonly optionalCompanions?: boolean } = {}): ReadonlyArray<CompiledCredential> {
  const credentials = new Map<string, { kind: CompiledCredential['kind']; providers: Set<string> }>();
  const add = (name: string, kind: CompiledCredential['kind'], providerId: string) => {
    const entry = credentials.get(name) ?? { kind, providers: new Set<string>() };
    entry.providers.add(providerId);
    credentials.set(name, entry);
  };
  const providerApis = (authoring.catalogue as AuthoringProviderApis | undefined)?.providerApis ?? [];
  for (const tenant of narrowTenantConfiguration(authoring.tenantConfiguration).providerTenants) {
    if (tenant.credentialResolverRef.kind !== 'environment') continue;
    add(tenant.credentialResolverRef.reference, 'key', tenant.providerId);
    for (const api of providerApis.filter((entry) => entry.providerId === tenant.providerId)) {
      for (const profile of Object.values(api.authProfiles ?? {})) {
        const { required, optional } = companionReferences(profile);
        for (const name of required) add(name, 'companion', tenant.providerId);
        const bearerToken = profile.type === 'aws-sigv4' ? (profile as { readonly bearerTokenReference?: string }).bearerTokenReference : undefined;
        if (bearerToken !== undefined) add(bearerToken, 'bearer-token', tenant.providerId);
        // The bearer token is optional too, but it is an alternative to the key pair, already listed as its own kind.
        if (options.optionalCompanions === true) for (const name of optional.filter((name) => name !== bearerToken)) add(name, 'companion', tenant.providerId);
      }
    }
    for (const slot of Object.values((tenant as { readonly slotResolverRefs?: Readonly<Record<string, { readonly kind: string; readonly reference: string }>> }).slotResolverRefs ?? {})) {
      if (slot.kind === 'environment') add(slot.reference, 'slot', tenant.providerId);
    }
  }
  return [...credentials.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([name, { kind, providers }]) => ({ name, kind, providers: [...providers].sort() }));
}


/** Where the value behind a credential name comes from at request time. */
export type CredentialSource =
  /** Held by this gateway as a sealed envelope. */
  | 'store'
  /** Supplied by the process environment; the gateway never persisted it. */
  | 'environment'
  /** The running configuration binds it, but nothing satisfies it: this route is dark. */
  | 'unset';

export interface CredentialBinding {
  /**
   * The spelling that actually answers — the ALIAS when the alias is what is
   * set (a Gemini key held as GOOGLE_AI_API_KEY reports that name, because that
   * is the variable the operator would edit). An unsatisfied binding reports
   * the primary reference.
   */
  readonly name: string;
  readonly source: CredentialSource;
  /**
   * The provider kinds this binding feeds, from the serving authority itself —
   * sorted, and more than one when several share a binding.
   *
   * Carried because the dashboard otherwise has to GUESS the mapping from
   * provider defaults, which cannot see an operator-chosen
   * compiled reference: a tenant bound to `MY_OPENAI_KEY` would render as
   * "Unmapped" and its Add key form would lose the provider's key link even though the
   * tenant document proves the provider. Empty for a stored credential no
   * binding claims — that one really is unmapped.
   */
  readonly providers: ReadonlyArray<string>;
  /**
   * What the dashboard shows for each of `providers`, in the same order: the
   * catalogue's display name, and where to get a key when the engine's
   * provider descriptor names one. Carried so the dashboard keeps no copy of
   * either fact.
   */
  readonly providerInfo: ReadonlyArray<CredentialProvider>;
  readonly configuration?: readonly CredentialConfigurationMethod[];
  /**
   * What the compiled catalogue binds this name as, the same kinds the init wizard asks for: a provider's key, a
   * companion its signing profile requires, a Bedrock API key it accepts instead, or a tenant setting. Absent for a
   * stored credential no binding claims.
   */
  readonly kind?: CompiledCredential['kind'];
  readonly fieldOnly?: true;
  readonly setting?: { readonly label: string; readonly value: string | null };
  /**
   * What is wrong with how this Provider's credentials are set, and what to do,
   * as the gateway also logs it at startup: a key ignored because a workload
   * identity principal is set (`ignoredCredentialWarning`), or a principal this
   * gateway cannot read or use.
   */
  readonly warning?: string;
  /**
   * This key, or the key pool for it, is set but not used, because the
   * workload identity principal `by` is set and takes precedence.
   */
  readonly ignored?: { readonly by: string; readonly what: 'key' | 'key pool' | 'key and key pool' };
}

interface CredentialConfigurationMethod {
  readonly id: string;
  readonly label: string;
  readonly binding: string;
  readonly fields: readonly {
    readonly name: string;
    readonly label: string;
    readonly kind: 'secret' | 'secret-json' | 'setting';
    readonly required: boolean;
    readonly configured: boolean;
  }[];
}

/** A provider a credential feeds, as the dashboard names and links it. */
export interface CredentialProvider {
  readonly id: string;
  /** The catalogue's display name, or the id when the catalogue has none. */
  readonly displayName: string;
  /** Where to create a key for this provider, when the engine knows it. */
  readonly apiKeyUrl: string | null;
}

/**
 * One credential reference the running configuration binds: every spelling that
 * may satisfy it, and the provider kinds that reference it.
 */
interface CredentialReference {
  readonly reference: string;
  readonly spellings: readonly string[];
  readonly providers: ReadonlyArray<string>;
}

/**
 * Every credential name this gateway resolves, and where each one comes from.
 *
 * Reads compiledAuthoring.tenantConfiguration.providerTenants[] using the same
 * credentialResolverRef and supported spellings that execution resolves.
 *
 * Deduplicated and sorted, for the reason `listKeyNames` gives: an order that
 * shifted with custody state would read as a change that did not happen.
 */
export interface CredentialBindingReads {
  /** Reads a stored value, as custody resolves it. */
  readonly unseal?: (state: StoreState, name: string) => string;
  /** Whether custody can read a stored value now; a stored value is not set until it can. */
  readonly sealedReady?: (state: StoreState, name: string) => boolean;
  /** The key references a provider key pool serves, so a pool counts as a key. */
  readonly pooledReferences?: ReadonlySet<string>;
}

export function listCredentialBindings(state: StoreState, env: EnvSource, reads: CredentialBindingReads = {}): ReadonlyArray<CredentialBinding> {
  const { unseal } = reads;
  const bindings = new Map<string, { source: CredentialSource; providers: Set<string> }>();
  const record = (name: string, source: CredentialSource, providers: ReadonlyArray<string>): void => {
    const existing = bindings.get(name);
    if (existing === undefined) {
      bindings.set(name, { source, providers: new Set(providers) });
      return;
    }
    for (const provider of providers) existing.providers.add(provider);
  };

  for (const { reference, spellings, providers } of credentialReferences(state)) {
    // Store first: a stored credential shadows the ambient environment at
    // request time, so a row that reported the env value would name a secret
    // the gateway would not actually send.
    const stored = sealedSpelling(state, spellings);
    if (stored !== undefined) {
      record(stored, 'store', providers);
      continue;
    }
    const ambient = environmentSpelling(env, spellings);
    record(ambient ?? reference, ambient !== undefined ? 'environment' : 'unset', providers);
  }

  const primaryNames = new Set(bindings.keys());
  const configurations = new Map<string, CredentialConfigurationMethod[]>();
  const fields = new Set<string>();
  const settings = new Map<string, NonNullable<CredentialBinding['setting']>>();
  const readSetting = readProviderSetting(state, env, unseal);
  for (const { provider, binding, methods } of providerConfigurations(state)) {
    const names = credentialSpellings(provider, binding);
    const anchor = sealedSpelling(state, names) ?? environmentSpelling(env, names) ?? binding;
    const choices = configurations.get(anchor) ?? [];
    configurations.set(anchor, choices);
    for (const method of methods) {
      choices.push({ id: method.id, label: method.label, binding: method.key === binding ? anchor : method.key,
        fields: method.fields.map((field) => {
          const name = field.name === binding ? anchor : field.name;
          const source = sealedSpelling(state, [name]) !== undefined ? 'store' : environmentSpelling(env, [name]) !== undefined ? 'environment' : 'unset';
          const value = field.kind === 'setting' ? readSetting(field) : null;
          if (name !== anchor && source !== 'unset') {
            fields.add(name);
            record(name, source, [provider]);
            if (field.kind === 'setting') settings.set(name, { label: field.label, value });
          }
          return { name, label: field.label, kind: field.kind, required: field.required, configured: field.kind === 'setting' ? value !== null : source !== 'unset' };
        }),
      });
    }
  }

  // A stored credential no binding claims is still the operator's — the row
  // builder already labels it "Unmapped". Losing it here would make the page
  // hide a key it had just been used to add.
  for (const name of Object.keys(state.sealedKeys ?? {})) {
    if (!bindings.has(name)) record(name, 'store', []);
  }

  // Every other value the compiled catalogue binds, in the init wizard's kinds: a companion (required, or optional like an
  // AWS session token), a Bedrock API key or a setting nothing has set yet is still a name an operator can set, so it is
  // listed, beside the key it serves.
  const kinds = new Map<string, CompiledCredential['kind']>();
  for (const { spellings } of credentialReferences(state)) for (const spelling of spellings) kinds.set(spelling, 'key');
  for (const { name, kind, providers } of state.compiledAuthoring === undefined ? [] : compiledCredentials(state.compiledAuthoring, { optionalCompanions: true })) {
    if (kind === 'key') continue;
    kinds.set(name, kind);
    if (bindings.has(name)) continue;
    fields.add(name);
    record(name, sealedSpelling(state, [name]) !== undefined ? 'store' : environmentSpelling(env, [name]) !== undefined ? 'environment' : 'unset', providers);
  }

  const findings = workloadIdentityFindings(state, env, reads);

  const displayNames = catalogueDisplayNames(state);
  return [...bindings.entries()]
    .map(([name, { source, providers }]): CredentialBinding => {
      const sorted = [...providers].sort();
      const configuration = configurations.get(name);
      const setting = settings.get(name);
      const kind = kinds.get(name);
      const warning = findings.warnings.get(name);
      const ignored = findings.ignored.get(name);
      return { name, source, providers: sorted, providerInfo: sorted.map((id) => credentialProvider(id, displayNames)),
        ...(kind === undefined ? {} : { kind }),
        ...(configuration === undefined ? {} : { configuration }),
        ...(fields.has(name) && !primaryNames.has(name) ? { fieldOnly: true } : {}),
        ...(setting === undefined ? {} : { setting }),
        ...(warning === undefined ? {} : { warning }),
        ...(ignored === undefined ? {} : { ignored }),
      };
    })
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
}

/**
 * The one sentence a key ignored beside a principal is warned with, as the
 * Providers page, tdx and the startup log show it.
 */
export function ignoredCredentialWarning(ignored: NonNullable<CredentialBinding['ignored']>): string {
  // A pool still decides which workspaces get the Provider, so removing it would give the Provider to every workspace.
  return ignored.what === 'key'
    ? `Not used: ${ignored.by} is set and takes precedence. Remove this key.`
    : `Not used: ${ignored.by} is set and takes precedence. It is used in place of this ${ignored.what}, in the workspaces the pool serves.`;
}

/**
 * Each row's warning under the rule readiness and request authorization apply
 * (`workloadIdentityUse`): a principal that is set is used and the key or key
 * pool beside it is ignored, so the key's row is warned; a principal this
 * gateway cannot read or use fails its Provider's requests, so its own row is warned.
 */
function workloadIdentityFindings(state: StoreState, env: EnvSource, reads: CredentialBindingReads): {
  readonly warnings: ReadonlyMap<string, string>;
  readonly ignored: ReadonlyMap<string, NonNullable<CredentialBinding['ignored']>>;
} {
  // Without custody's answer (the init wizard reads names only), a stored value counts as readable.
  const sealedReady = reads.sealedReady ?? (() => true);
  let sources: ReturnType<typeof identitySourcesFromEnv>;
  try { sources = identitySourcesFromEnv(env); } catch { sources = undefined; }
  const displayNames = catalogueDisplayNames(state);
  const warnings = new Map<string, string>();
  const ignored = new Map<string, NonNullable<CredentialBinding['ignored']>>();
  for (const { providerId, credential, exchange } of workloadIdentityBindingCredentials()) {
    const principal = principalSet(state, env, credential);
    if (!workloadIdentityUse(principal).principal) continue;
    for (const { reference, spellings, providers } of credentialReferences(state)) {
      if (!providers.includes(providerId)) continue;
      const row = sealedSpelling(state, spellings) ?? environmentSpelling(env, spellings) ?? reference;
      const key = workloadIdentityUse(principal, credentialReady(state, env, spellings, sealedReady)).keyIgnored;
      const pool = workloadIdentityUse(principal, reads.pooledReferences?.has(reference) === true).keyIgnored;
      if (!key && !pool) continue;
      const found = { by: credential, what: key && pool ? 'key and key pool' : key ? 'key' : 'key pool' } as const;
      ignored.set(row, found);
      warnings.set(row, ignoredCredentialWarning(found));
    }
    if (exchange === 'aws-web-identity' && state.compiledAuthoring !== undefined) {
      for (const { name, kind, providers } of compiledCredentials(state.compiledAuthoring, { optionalCompanions: true })) {
        if ((kind !== 'companion' && kind !== 'bearer-token') || !providers.includes(providerId)) continue;
        if (!credentialReady(state, env, [name], sealedReady)) continue;
        const found = { by: credential, what: 'key' } as const;
        ignored.set(name, found);
        warnings.set(name, ignoredCredentialWarning(found));
      }
    }
    const provider = displayNames.get(providerId) ?? providerId;
    const stored = sealedSpelling(state, [credential]) !== undefined;
    let text: string | undefined;
    try { text = stored ? (sealedReady(state, credential) ? reads.unseal?.(state, credential) : undefined) : env[credential]; } catch { text = undefined; }
    if (stored && text === undefined && reads.unseal !== undefined) {
      warnings.set(credential, `${credential} is stored, but this gateway cannot open it, so requests to ${provider} fail. Save it again, or remove ${credential} to use a key.`);
      continue;
    }
    const refusal = text === undefined ? undefined : workloadIdentityRefusal(sources, { exchange, reference: credential }, text);
    if (refusal === undefined) continue;
    warnings.set(credential, refusal === 'invalid'
      ? `${credential} is not a valid workload identity principal, so requests to ${provider} fail. Correct it, or remove ${credential} to use a key.`
      : `${credential} names an identity source that TOKEDEX_IDENTITY_SOURCES does not bind to it, so requests to ${provider} fail. Bind that source to ${credential}, or remove ${credential} to use a key.`);
  }
  return { warnings, ignored };
}

/**
 * Every credential warning, each once, as the gateway logs them at startup:
 * an ignored key's sentence after its name, a principal's own as it is.
 */
export function credentialWarnings(state: StoreState, env: EnvSource, reads: CredentialBindingReads = {}): readonly string[] {
  const { warnings, ignored } = workloadIdentityFindings(state, env, reads);
  return [...warnings].map(([name, warning]) => (ignored.has(name) ? `${name}: ${warning}` : warning));
}

function credentialProvider(id: string, displayNames: ReadonlyMap<string, string>): CredentialProvider {
  const descriptor = (PROVIDER_DESCRIPTORS as Readonly<Record<string, ProviderDescriptor | undefined>>)[id];
  return { id, displayName: displayNames.get(id) ?? id, apiKeyUrl: descriptor?.apiKeyUrl ?? null };
}

/** A provider's display name as the Providers page shows it: the stored catalogue's, else its id. */
export function providerDisplayNames(state: StoreState): (providerId: string) => string {
  const names = catalogueDisplayNames(state);
  return (providerId) => names.get(providerId) ?? providerId;
}

/**
 * Provider display names from the stored catalogue's `providers[]`. Read
 * structurally rather than by parsing the whole catalogue: this runs on every
 * Providers page poll, and a malformed entry only costs its pretty name.
 */
function catalogueDisplayNames(state: StoreState): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  const catalogue = state.compiledAuthoring?.catalogue;
  if (catalogue === null || typeof catalogue !== 'object') return names;
  const providers = (catalogue as { readonly providers?: unknown }).providers;
  if (!Array.isArray(providers)) return names;
  for (const provider of providers as readonly unknown[]) {
    if (provider === null || typeof provider !== 'object') continue;
    const { providerId, displayName } = provider as { readonly providerId?: unknown; readonly displayName?: unknown };
    if (typeof providerId === 'string' && typeof displayName === 'string' && displayName !== '') names.set(providerId, displayName);
  }
  return names;
}

/** The same references and supported aliases used during compiled execution. */
function credentialReferences(state: StoreState): ReadonlyArray<CredentialReference> {
  const references = new Map<string, { reference: string; spellings: readonly string[]; providers: Set<string> }>();
  const add = (reference: string, spellings: readonly string[], providerId: string): void => {
    if (reference === '') return;
    const existing = references.get(reference);
    // Several deployments may share one binding; the row should name them all.
    if (existing !== undefined) {
      existing.providers.add(providerId);
      return;
    }
    references.set(reference, { reference, spellings, providers: new Set([providerId]) });
  };

  {
    // A compiled store with no authoring closure is a static installed
    // authority the control plane cannot enumerate from state. In that case
    // only stored credential names are reported.
    const authoring = state.compiledAuthoring;
    if (authoring === undefined) return [];
    for (const tenant of narrowTenantConfiguration(authoring.tenantConfiguration).providerTenants) {
      if (tenant.credentialResolverRef.kind !== 'environment') continue;
      const reference = tenant.credentialResolverRef.reference;
      add(reference, credentialSpellings(tenant.providerId, reference), tenant.providerId);
    }
    return [...references.values()].map((r) => ({ ...r, providers: [...r.providers].sort() }));
  }

}
