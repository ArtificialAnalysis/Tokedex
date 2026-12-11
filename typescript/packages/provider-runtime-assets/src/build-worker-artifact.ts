import { precomputeCompiledGroups, precomputeInstalledRouters, restoreBuildValidatedCompiledGroups, type InstalledRouterAuthority } from '@tokedex/engine/internal/build-validated-groups';
import type { CatalogueRuntime } from '@tokedex/provider-configuration/catalogue-file';
import { createBuildValidatedRuntimeComposition, createRuntimeComposition } from './runtime-composition.js';
import { sealBuildValidatedAuthority, type BuildValidatedAuthority } from './build-validated-authority.js';
import { packWorkerArtifact, restoreWorkerArtifact, type PackedWorkerArtifact } from './worker-artifact-data.js';

/**
 * The caller first validates every sealed section and deterministic compiler output, and the
 * router authority's digests and links. With routers, their admission is precomputed over the
 * Group index exactly as the Worker restores it, so its first request ranks nothing.
 */
export function buildValidatedWorkerArtifact(runtime: CatalogueRuntime, routers?: InstalledRouterAuthority & { readonly contentDigest: string }) {
  const data = {
    runtime: { compiled: runtime.compiled, registries: runtime.registries,
      ...(runtime.modelMetadata === undefined ? {} : { modelMetadata: runtime.modelMetadata }) },
    groups: precomputeCompiledGroups(runtime.compiled, createRuntimeComposition(runtime)),
  };
  const packed = packWorkerArtifact(data);
  if (routers === undefined) return packed;
  const shipped = restoreWorkerArtifact(JSON.parse(JSON.stringify(packed)) as PackedWorkerArtifact);
  const base = restoreBuildValidatedCompiledGroups(shipped.runtime.compiled, shipped.groups, createBuildValidatedRuntimeComposition(shipped.runtime));
  return packWorkerArtifact({ ...data,
    routers: precomputeInstalledRouters(base, routers.facts.revisionInputs.catalogueRevision, routers, routers.contentDigest) });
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
