// Each catalogue provider's display name, as the Models page names the
// providers that serve a model. Like a Model's added day it is a sealed
// catalogue fact, read from the authoring catalogue a served authority was
// compiled from.

import type { CatalogueArtifact } from '@tokedex/provider-configuration';

/** Each catalogue provider's `displayName`, by provider id. */
export type ProviderNameIndex = Readonly<Record<string, string>>;

/** A frozen index of the catalogue's provider names. */
export function providerNameIndex(catalogue: Pick<CatalogueArtifact, 'providers'>): ProviderNameIndex {
  const index: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const provider of catalogue.providers) index[provider.providerId] = provider.displayName;
  return Object.freeze(index);
}
