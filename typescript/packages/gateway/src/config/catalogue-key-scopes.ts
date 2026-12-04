// The model scopes of every API key a catalogue upgrade could take a model
// from. In store mode keys live in the access store, not the operator
// document, so the review reads them from there. A key whose expiry can still
// be extended, or which can be re-enabled, keeps its scope: only a revoked key
// is left out.
import type { AccessStore, LockedAccessKeyScope } from '@tokedex/ports';
import { ACCESS_NAMESPACES } from '../access/snapshot-builder.js';

/** A key's id, and the model ids and providers its explicit scope names; null for no limit. Never key material. */
export interface CatalogueKeyScope {
  readonly keyId: string;
  readonly allowedModels: readonly string[] | null;
  readonly providers: readonly string[] | null;
}

/** The scopes, or `unavailable` when an access store is configured but cannot be read. */
export type CatalogueKeyScopes = readonly CatalogueKeyScope[] | 'unavailable';

/**
 * Every configured gateway has an access store: store mode creates it on first
 * start, so a missing or unreadable one is `unavailable`, and the upgrade stops
 * for review. `open` must not write; see `Backends.openAccessForReview`.
 */
export async function readCatalogueKeyScopes(open: () => Promise<{ readonly store: Pick<AccessStore, 'load'>; close?(): Promise<void> }>): Promise<CatalogueKeyScopes> {
  try {
    const opened = await open();
    let keys;
    try { ({ keys } = await opened.store.load({ namespaces: ACCESS_NAMESPACES })); }
    finally { await opened.close?.(); }
    return catalogueKeyScopesOf(keys);
  } catch {
    return 'unavailable';
  }
}

/** The scopes of the keys an upgrade could take a model from: every scoped inference key not revoked, by id. */
export function catalogueKeyScopesOf(keys: readonly LockedAccessKeyScope[]): readonly CatalogueKeyScope[] {
  return keys.filter((key) => key.type === 'inference' && key.status !== 'revoked' && (key.allowedModels !== null || key.allowedProviders !== null))
    .map((key) => ({ keyId: key.keyId, allowedModels: key.allowedModels === null ? null : [...key.allowedModels].sort(),
      providers: key.allowedProviders === null ? null : [...key.allowedProviders].sort() }))
    .sort((left, right) => left.keyId.localeCompare(right.keyId));
}
