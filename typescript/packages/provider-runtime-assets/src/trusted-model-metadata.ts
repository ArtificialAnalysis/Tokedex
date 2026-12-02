import type { TrustedModelMetadata } from '@tokedex/provider-configuration';
import { indexModelMetadata, validateModelMetadataArtifact, type ModelMetadataIndex } from '@tokedex/provider-configuration/model-metadata';
import { getInstalledRuntime } from './installed-runtime.js';

function freeze<Value>(value: Value): Value {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/** Hosts read prices and quality scores only through the installed reviewed artifact. */
export function createTrustedModelMetadata(snapshot: unknown): ModelMetadataIndex & TrustedModelMetadata {
  const installed = getInstalledRuntime().modelMetadata;
  const reviewed = validateModelMetadataArtifact(snapshot);
  if (reviewed.contentDigest !== installed.contentDigest) {
    throw new Error('installed model metadata is not the reviewed model metadata');
  }
  return Object.freeze(indexModelMetadata(freeze(structuredClone(reviewed))) satisfies TrustedModelMetadata);
}
