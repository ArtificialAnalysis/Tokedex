import { assertArtifactDigest } from './artifact-digests.js';
import type { JsonValue } from './canonical-json.js';
import { CompiledProviderConfigurationSchema } from './schemas.js';
import { assertSecretFreeArtifact } from './secret-safety.js';
import type { UpstreamCapabilityAuthority } from './upstream-capabilities.js';

/** Worker bundles consume build-validated authority, but still verify its sealed bytes. */
export function validateRuntimeCompiledConfiguration(input: unknown, _authority: UpstreamCapabilityAuthority) {
  const compiled = CompiledProviderConfigurationSchema.parse(input);
  assertArtifactDigest('compiled-provider-configuration.v1', compiled);
  assertSecretFreeArtifact(compiled as unknown as JsonValue);
  return compiled;
}
