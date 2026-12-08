import { readSealedCompiledConfiguration } from './sealed-compiled-configuration.js';
import type { UpstreamCapabilityAuthority } from './upstream-capabilities.js';

/** Worker bundles consume build-validated authority, but still verify its sealed bytes. */
export function validateRuntimeCompiledConfiguration(input: unknown, _authority: UpstreamCapabilityAuthority) {
  return readSealedCompiledConfiguration(input);
}
