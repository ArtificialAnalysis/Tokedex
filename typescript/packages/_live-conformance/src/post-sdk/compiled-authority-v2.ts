import { validateCompiledAuthority } from '@tokedex/provider-runtime-assets/compiled-authority';
import { validateCompiledProviderConfiguration, type CompiledProviderConfiguration, type UpstreamCapabilityAuthority } from '@tokedex/provider-configuration';
import { deepFreeze } from '../framework/deep-freeze.js';

const INSTALLED = Symbol('installed capability authority');
const admitted = new WeakMap<object, UpstreamCapabilityAuthority | typeof INSTALLED>();

/**
 * The compiled authority, validated against the installed capability authority
 * or the one given. A post-SDK run hands one document to every seam and each
 * seam admits it again. What this returns is a private, deep-frozen copy, so
 * handing it back under the same authority cannot carry an edit past
 * validation and it is returned as it is; anything else, an equal or edited
 * copy included, is validated in full.
 */
export function admitCompiledAuthorityV2(input: unknown, authority?: UpstreamCapabilityAuthority): CompiledProviderConfiguration {
  const key = authority ?? INSTALLED;
  if (typeof input === 'object' && input !== null && admitted.get(input) === key) return input as CompiledProviderConfiguration;
  const validated = authority === undefined ? validateCompiledAuthority(input) : validateCompiledProviderConfiguration(input, authority);
  const compiled = deepFreeze(structuredClone(validated));
  admitted.set(compiled, key);
  return compiled;
}
