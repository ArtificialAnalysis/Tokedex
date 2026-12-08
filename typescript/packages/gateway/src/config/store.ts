import type { CatalogueKeyScopes } from './catalogue-key-scopes.js';
import { isDeepStrictEqual } from 'node:util';
import type { ConfigStore as PortConfigStore, ConfigStoreWriteGuard, ConfigStoreWriteOptions } from '@tokedex/ports';
import { GatewayError } from '@tokedex/engine';
import type { StoreState } from './store-state.js';
import type { CompiledGatewayAuthoring } from '../compiled/authoring.js';
import type { PreparedCatalogueRebuild, PreparedCatalogueRestore, CatalogueReplacement, PreparedCatalogueUpgrade, CatalogueStartupInspection, CatalogueStartupDecision } from './split-store.js';

export { CredentialVersionRegressionError, StoreGenerationConflictError, createStoreDocumentCodec } from './store-document.js';

/**
 * A precondition checked against durable state at publish time; throwing aborts
 * publication. The split store owns the critical section. A caller guard
 * composes on top of the store's credential-version floor.
 * `undefined` means no document exists yet.
 */
export type StoreWriteGuard = ConfigStoreWriteGuard<StoreState>;
export interface StoreWriteOptions extends ConfigStoreWriteOptions<StoreState> {
  /**
   * The effective detached router plan digest an operator settings-only write
   * approves. The split store publishes it with the settings only when it is
   * exactly the plan those settings produce.
   */
  readonly approvedDetachedPlan?: string;
}

/**
 * A safe whole-document compare-and-swap guard for a state derived from a
 * previously read snapshot.  It intentionally reports no field or value from
 * either document: both can contain credential envelopes and legacy secrets.
 */
export function unchangedStoreStateGuard(expected: StoreState): StoreWriteGuard {
  return (durable) => {
    if (!isDeepStrictEqual(durable, expected)) {
      // A snapshot can differ at the same generation (for example at a legacy
      // or exact-recovery boundary), so do not invent generation details here.
      // The documents can contain credential envelopes and legacy secrets; the
      // client gets a stable recovery action without learning either document.
      throw new GatewayError(
        'Conflict',
        'durable state changed after it was read. Nothing was changed — reload the current state and rerun the mutation.'
      );
    }
  };
}

/** State persistence used by runtime and control-plane mutations. */
export interface StateStore extends PortConfigStore<StoreState> {
  write(state: StoreState, options?: StoreWriteOptions): Promise<void>;
  readAtStartup?(adopt?: (upgrade: PreparedCatalogueUpgrade) => Promise<StoreState>, keyScopes?: () => Promise<CatalogueKeyScopes>): Promise<StoreState | undefined>;
  /** Read-only installed-lineage classification, shared by boot and catalogue status. */
  /** With key scopes, a known predecessor is reviewed as startup reviews it and refused when its verdict is not automatic. */
  inspectCatalogueStartup?(keyScopes?: CatalogueKeyScopes): Promise<CatalogueStartupInspection | undefined>;
  /** What startup would do with the stored documents, decided as `readAtStartup` decides it, writing nothing. */
  decideCatalogueStartup?(keyScopes: () => Promise<CatalogueKeyScopes>): Promise<CatalogueStartupDecision>;
  /** Independently validated operator bind setting and master key verifier, without loading catalogue or credentials. */
  readStartupServer?(): Promise<{ readonly port: number; readonly masterKeyVerifier: string }>;
}

/** Catalogue commands require a store that prepares document replacement. */
export interface ConfigStore extends StateStore {
  readonly catalogueLocation: string;
  prepareCatalogueReplacement(keyScopes: CatalogueKeyScopes, authoring?: CompiledGatewayAuthoring, approval?: string, readAccessScopes?: () => Promise<CatalogueKeyScopes>): Promise<CatalogueReplacement>;
  /** Plans replacement of an unreadable catalogue; only persist backs up and writes the acknowledged bytes. */
  prepareCatalogueRebuild(acknowledgment: string): Promise<PreparedCatalogueRebuild>;
  /** The SHA-256 of the stored catalogue bytes, which catalogue restore takes as its acknowledgment. */
  storedCatalogueHash?(): Promise<string | undefined>;
  /** Put a saved catalogue backup back, keeping the current catalogue as a backup; `acknowledgment` is the current catalogue's digest. */
  prepareCatalogueRestore(backup: string, acknowledgment: string): Promise<PreparedCatalogueRestore>;
}

export { defaultStorePath } from './store-path.js';
