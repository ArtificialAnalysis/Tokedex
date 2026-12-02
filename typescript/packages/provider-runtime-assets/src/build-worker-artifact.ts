import { precomputeCompiledGroups } from '@tokedex/engine/internal/build-validated-groups';
import type { CatalogueRuntime } from '@tokedex/provider-configuration/catalogue-file';
import { createRuntimeComposition } from './runtime-composition.js';
import { packWorkerArtifact } from './worker-artifact-data.js';

/** The caller first validates every sealed section and deterministic compiler output. */
export function buildValidatedWorkerArtifact(runtime: CatalogueRuntime) {
  return packWorkerArtifact({
    runtime: { compiled: runtime.compiled, registries: runtime.registries,
      ...(runtime.modelMetadata === undefined ? {} : { modelMetadata: runtime.modelMetadata }) },
    groups: precomputeCompiledGroups(runtime.compiled, createRuntimeComposition(runtime)),
  });
}
