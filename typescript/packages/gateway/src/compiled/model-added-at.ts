// The day each reviewed catalogue Model was first added, as the Models page
// marks recently added models with it. It is a sealed catalogue fact: the
// gateway reads it from the authoring catalogue a served authority was
// compiled from and never computes or keeps one of its own.

import type { CatalogueArtifact, CompiledProviderConfiguration } from '@tokedex/provider-configuration';

/** Each dated catalogue Model's `addedAt` (`YYYY-MM-DD`), by Model id. A Model the catalogue does not date is absent. */
export type ModelAddedAtIndex = Readonly<Record<string, string>>;

/** A frozen index of the catalogue's dated Models. */
export function modelAddedAtIndex(catalogue: Pick<CatalogueArtifact, 'models'>): ModelAddedAtIndex {
  const index: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const model of catalogue.models) {
    if (model.addedAt !== undefined) index[model.modelId] = model.addedAt;
  }
  return Object.freeze(index);
}

/**
 * Each Group's added day, through the one canonical Model all its deployments
 * serve. A Group whose Model the index does not date has none.
 */
export function groupAddedAt(input: unknown, index: ModelAddedAtIndex | undefined): ReadonlyMap<string, string> {
  const groups = (input as Partial<Pick<CompiledProviderConfiguration, 'deploymentGroups'>> | null)?.deploymentGroups;
  if (index === undefined || !Array.isArray(groups)) return new Map();
  return new Map(groups.flatMap((group) => {
    const day = Object.hasOwn(index, group.canonicalModelId) ? index[group.canonicalModelId] : undefined;
    return day === undefined ? [] : [[group.groupId, day] as const];
  }));
}
