import { assertArtifactDigest } from './artifact-digests.js';
import type { JsonValue } from './canonical-json.js';
import { CompiledProviderConfigurationSchema, type CompiledProviderConfiguration } from './schemas.js';
import { assertSecretFreeArtifact } from './secret-safety.js';

/**
 * Read a compiled document on its own seal: its schema, its content digest
 * recomputed from its content, and that it carries no secret. This detects a
 * changed or corrupted document and proves nothing about its semantics, so it
 * serves only bytes a build already validated in full.
 */
export function readSealedCompiledConfiguration(input: unknown): CompiledProviderConfiguration {
  const compiled = CompiledProviderConfigurationSchema.parse(input);
  assertArtifactDigest('compiled-provider-configuration.v1', compiled);
  assertSecretFreeArtifact(compiled as unknown as JsonValue);
  return compiled;
}
