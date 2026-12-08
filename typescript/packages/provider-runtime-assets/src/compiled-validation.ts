import { createUpstreamCapabilityAuthority, type UpstreamCapabilityAuthority } from '@tokedex/provider-configuration';
import { getInstalledRuntime } from './installed-runtime.js';
import { validateCompiledProviderConfiguration } from "@tokedex/provider-configuration/compiler";

let authority: UpstreamCapabilityAuthority | undefined;

/** Exact standalone compiled-authority validation shared by every host entry. */
export function validateCompiledAuthority(input: unknown) {
  const runtime = getInstalledRuntime();
  // The installed document was proved against its installed registries before this
  // frozen object was published: by the package build when its record names these
  // bytes, whose seal the first read verified, and by that first read otherwise.
  if (input === runtime.compiled) return runtime.compiled;
  return validateCompiledProviderConfiguration(
    input,
    authority ??= createUpstreamCapabilityAuthority(runtime.registries.behaviorContract, { adapterRegistry: runtime.registries.adapter }),
  );
}
