// How one credential binding is located: the names it may be held under, and
// which source answers first.
//
// These three are the resolution the gateway EXECUTES with — see
// `createCompiledGatewayDepsFromStore`, whose availability gate notes that a
// Group must never be discoverable under a spelling the call would not find.
// They live here rather than beside that composition because the control plane
// reports the same answer to the dashboard's Providers page, and two copies of
// this precedence would be free to disagree about which credential a request
// actually uses.

import { PROVIDER_DESCRIPTORS, type EnvSource, type ProviderDescriptor } from '@tokedex/engine';
import { workloadIdentityPrincipalSet } from '@tokedex/core/provider-utils';
import type { StoreState } from './store-state.js';

/**
 * The environment names one binding may be held under.
 *
 * Aliases are alternate spellings OF A PROVIDER'S DEFAULT NAME — google's key
 * under `GOOGLE_AI_API_KEY` rather than `GEMINI_API_KEY` — so they are offered
 * only to a binding that IS that default. A tenant that bound its own name gets
 * that name alone: silently reaching for a different variable would present an
 * upstream a credential the operator never bound to it.
 */
export function credentialSpellings(providerId: string, reference: string): readonly string[] {
  const descriptor = (PROVIDER_DESCRIPTORS as Readonly<Record<string, ProviderDescriptor | undefined>>)[providerId];
  if (descriptor?.defaultEnvVar !== reference) return [reference];
  return [reference, ...(descriptor.defaultEnvVarAliases ?? [])];
}

/** The stored spelling, which takes precedence over the ambient environment. */
export function sealedSpelling(state: StoreState, names: readonly string[]): string | undefined {
  return names.find((name) => state.sealedKeys?.[name] !== undefined);
}

/** The first spelling the environment holds a non-empty value for. */
export function environmentSpelling(env: EnvSource, names: readonly string[]): string | undefined {
  return names.find((name) => {
    const value = env[name];
    return typeof value === 'string' && value.length > 0;
  });
}

/**
 * Whether a credential is set as execution reads it: a stored spelling that custody
 * has ready, or, when none is stored, a non-empty environment value. A stored
 * value that is not ready never falls back to the environment.
 */
export function credentialReady(state: StoreState, env: EnvSource, names: readonly string[], sealedReady?: (state: StoreState, name: string) => boolean): boolean {
  const sealed = sealedSpelling(state, names);
  return sealed !== undefined ? sealedReady?.(state, sealed) ?? false : environmentSpelling(env, names) !== undefined;
}

/**
 * Whether a workload identity principal is set: stored, even where custody
 * cannot read it, or else a non-empty environment value
 * (`workloadIdentityPrincipalSet`). A stored principal custody cannot read
 * still wins over the key, and its Provider fails.
 */
export function principalSet(state: StoreState, env: EnvSource, name: string): boolean {
  return sealedSpelling(state, [name]) !== undefined || workloadIdentityPrincipalSet(env[name]);
}
