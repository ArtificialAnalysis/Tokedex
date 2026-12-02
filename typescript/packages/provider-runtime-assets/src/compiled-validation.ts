import { createUpstreamCapabilityAuthority, type UpstreamCapabilityAuthority } from '@tokedex/provider-configuration';
import { getInstalledRuntime } from './installed-runtime.js';
import { validateCompiledProviderConfiguration } from "@tokedex/provider-configuration/compiler";

let authority: UpstreamCapabilityAuthority | undefined;

/** Exact standalone compiled-authority validation shared by every host entry. */
export function validateCompiledAuthority(input: unknown) {
  const runtime = getInstalledRuntime();
  // Build-time validation proved this authority against its installed registries;
  // runtime admission checks its sealed bytes before publishing this frozen object.
  if (input === runtime.compiled) return runtime.compiled;
  return validateCompiledProviderConfiguration(
    input,
    authority ??= createUpstreamCapabilityAuthority(runtime.registries.behaviorContract, { adapterRegistry: runtime.registries.adapter }),
  );
}
