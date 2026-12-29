import { fixtureCapabilityAuthority, validateFixtureCompiled as validateCompiledProviderConfiguration } from '../../provider-configuration/src/compiled-validation.fixtures.js';
import { isDeepStrictEqual } from 'node:util';

import { type CompiledProviderConfiguration, type UpstreamCapabilityAuthority } from '@tokedex/provider-configuration';
import { admitCompiledGroups, type AdmittedCompiledGroupPlan, type CompileCompiledGroupsOptions } from './loading/group-loading.js';

function deepFreeze<Value>(value: Value): Value {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

const validatedDocuments = new WeakMap<object, UpstreamCapabilityAuthority>();
const RECENT_LIMIT = 4;
const recent = new Map<unknown, { readonly authority: UpstreamCapabilityAuthority; readonly input: unknown; readonly validated: CompiledProviderConfiguration }>();

function validatedAndFrozen(input: unknown, authority: UpstreamCapabilityAuthority): CompiledProviderConfiguration {
  const validated = deepFreeze(validateCompiledProviderConfiguration(input, authority));
  validatedDocuments.set(validated, authority);
  return validated;
}

/**
 * The engine validator for tests. Every document it returns is frozen, so
 * handing one back to it (as the engine does between its two admissions) cannot
 * carry an edit past validation. A fresh copy equal field for field to one of
 * the last few documents it validated gets that result; anything else, an
 * edited copy under the same digest included, is validated in full.
 */
export const reviewedValidator = Object.freeze({
  validate(input: unknown, authority = fixtureCapabilityAuthority(input)): CompiledProviderConfiguration {
    if (typeof input === 'object' && input !== null && validatedDocuments.get(input) === authority) return input as CompiledProviderConfiguration;
    const key = (input as { contentDigest?: unknown } | null)?.contentDigest;
    const hit = recent.get(key);
    if (hit !== undefined && hit.authority === authority && isDeepStrictEqual(input, hit.input)) return hit.validated;
    const snapshot = deepFreeze(structuredClone(input));
    const validated = validatedAndFrozen(input, authority);
    recent.delete(key);
    recent.set(key, { input: snapshot, validated, authority });
    if (recent.size > RECENT_LIMIT) recent.delete(recent.keys().next().value);
    return validated;
  },
});

/**
 * Admits a compiled document through `reviewedValidator` and the caller's
 * registries and model metadata, each frozen as the installed composition's
 * are. The caller builds them from its own catalogue read, so a shipped read
 * stays in the test that makes it.
 */
export function admitWithReviewedValidator(
  compiled: unknown,
  registrations: Required<Omit<CompileCompiledGroupsOptions, 'validator' | 'admittedPlan'>>,
): AdmittedCompiledGroupPlan {
  return admitCompiledGroups(compiled, {
    adapters: Object.freeze(registrations.adapters),
    behaviors: Object.freeze(registrations.behaviors),
    projections: Object.freeze(registrations.projections),
    routingStrategies: Object.freeze(registrations.routingStrategies),
    modelGroupStrategies: Object.freeze(registrations.modelGroupStrategies),
    modelMetadata: Object.freeze(registrations.modelMetadata),
    validator: reviewedValidator,
  });
}
