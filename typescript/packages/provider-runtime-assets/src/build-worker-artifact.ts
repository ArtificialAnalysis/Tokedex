import { precomputeCompiledGroups } from '@tokedex/engine/internal/build-validated-groups';
import type { CatalogueRuntime } from '@tokedex/provider-configuration/catalogue-file';
import { createRuntimeComposition } from './runtime-composition.js';
import { sealBuildValidatedAuthority, type BuildValidatedAuthority } from './build-validated-authority.js';
import { packWorkerArtifact, restoreWorkerArtifact, type PackedWorkerArtifact } from './worker-artifact-data.js';

/** The caller first validates every sealed section and deterministic compiler output. */
export function buildValidatedWorkerArtifact(runtime: CatalogueRuntime) {
  return packWorkerArtifact({
    runtime: { compiled: runtime.compiled, registries: runtime.registries,
      ...(runtime.modelMetadata === undefined ? {} : { modelMetadata: runtime.modelMetadata }) },
    groups: precomputeCompiledGroups(runtime.compiled, createRuntimeComposition(runtime)),
  });
}

/**
 * The record of a full build for the Node entry, carrying the Group index the
 * Worker artifact was packed with. The caller has validated every sealed
 * section and proved that the authoring compiles to `runtime.compiled`.
 */
export function buildValidatedAuthority(runtime: CatalogueRuntime, artifact: PackedWorkerArtifact): BuildValidatedAuthority {
  return sealBuildValidatedAuthority({
    compiledContentDigest: runtime.compiled.contentDigest,
    ...(runtime.modelMetadata === undefined ? {} : { modelMetadataContentDigest: runtime.modelMetadata.contentDigest }),
    groups: restoreWorkerArtifact(artifact).groups,
  });
}
