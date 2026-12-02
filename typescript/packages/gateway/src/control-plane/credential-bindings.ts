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
import { credentialSpellings, environmentSpelling, sealedSpelling } from '../config/credential-spellings.js';
import { narrowTenantConfiguration } from '../compiled/group-authoring.js';
import type { StoreState } from '../config/store-state.js';
import { providerConfigurations, readProviderSetting } from './provider-configuration.js';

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
  readonly fieldOnly?: true;
  readonly setting?: { readonly label: string; readonly value: string | null };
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
export function listCredentialBindings(state: StoreState, env: EnvSource, unseal?: (state: StoreState, name: string) => string): ReadonlyArray<CredentialBinding> {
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

  const displayNames = catalogueDisplayNames(state);
  return [...bindings.entries()]
    .map(([name, { source, providers }]): CredentialBinding => {
      const sorted = [...providers].sort();
      const configuration = configurations.get(name);
      const setting = settings.get(name);
      return { name, source, providers: sorted, providerInfo: sorted.map((id) => credentialProvider(id, displayNames)),
        ...(configuration === undefined ? {} : { configuration }),
        ...(fields.has(name) && !primaryNames.has(name) ? { fieldOnly: true } : {}),
        ...(setting === undefined ? {} : { setting }),
      };
    })
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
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
