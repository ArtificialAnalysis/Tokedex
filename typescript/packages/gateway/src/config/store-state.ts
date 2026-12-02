import type { StoredEnvelope } from '@tokedex/credential-envelope';
import { randomUUID } from 'node:crypto';
import type { GatewayConfig } from './types.js';
import type { CompiledGatewayAuthoring } from '../compiled/authoring.js';
import type { AdminConfiguration } from '../compiled/admin-configuration.js';
import type { CatalogueUpgradeReport } from '@tokedex/gateway-dashboard/client';

/** Durable ownership is independent of editable custom-model declarations. */
export interface QualificationClaim {
  readonly publicModelId: string;
  readonly provider?: string;
  readonly runId: string;
  readonly ownerNonce: string;
  readonly revision: string;
  readonly credentialBinding: string;
  readonly deadline: number;
  readonly keyId: string;
}

export interface CatalogueRecovery {
  readonly hash: string;
  readonly backup: string | null;
  readonly timestamp: string;
  /** Unknown and obsolete envelope versions are classified as schema failures. */
  readonly reason: 'unparseable' | 'seal mismatch' | 'schema' | 'installed upgrade';
}

// The mutable-store unit of persistence. `config` is the same `GatewayConfig`
// the declarative file uses (one schema); the credential maps hold provider
// secrets keyed by the credential NAME that compiled provider tenants reference —
// kept OUT of `GatewayConfig` so the config stays secret-light and the
// embeddable data-plane API (which takes a plain `GatewayConfig` + injected
// env) is unchanged.
export interface StoreState {
  /**
   * Monotonic identity for the whole mutable document.
   *
   * This deliberately says nothing about the document's contents: values such
   * as credentials, envelopes and verifiers must never become audit or CAS
   * inputs.  It is incremented exactly once by the shared candidate helper for
   * every successful replacement.  Historical documents omit the field and
   * therefore normalize to generation zero.
   */
  readonly storeGeneration?: number;

  /**
   * Opaque identity of this exact publication.
   *
   * A generation orders replacements but does not identify a candidate: two
   * concurrent writers can both derive distinct generation N+1 candidates
   * from generation N.  This nonce is minted with the candidate before its
   * audit intent is recorded, then persisted unchanged, so recovery can prove
   * only an exact winner. It is random metadata, never a content fingerprint.
   */
  readonly storePublicationId?: string;
  /** Generated effective source closure; adminConfiguration is the editable intent. */
  readonly compiledAuthoring?: CompiledGatewayAuthoring;
  /** Sparse gateway-only administration intent for the reviewed compiled authority. */
  readonly adminConfiguration?: AdminConfiguration;
  /** Reviewed defaults in the separate catalogue document, before operator intent. */
  readonly catalogueAuthoring?: CompiledGatewayAuthoring;
  readonly catalogueRecovery?: CatalogueRecovery;
  readonly catalogueReports?: readonly CatalogueUpgradeReport[];
  readonly qualificationClaims?: readonly QualificationClaim[];
  readonly config: GatewayConfig;

  /**
   * Provider credentials AT REST, as file-KEK envelopes.
   *
   * Keyed by the env-var binding name that compiled provider tenants reference.
   * That name is bound into each envelope's AAD (`credentialAad`), so a row moved to a different key
   * fails to authenticate rather than opening under the wrong name. The KEK that
   * opens these lives in a separate `0600` file chosen by the custody tier
   * (`control-plane/kek-custody.ts`), never in this file.
   *
   * OPTIONAL because a store written before this landed has no such field, and
   * because an install with no BYOK credentials should not carry an empty object
   * around. Absent and `{}` mean the same thing.
   */
  readonly sealedKeys?: Readonly<Record<string, StoredEnvelope>>;

  /**
   * The AUTHORITATIVE credential version per binding name.
   *
   * WHY IT IS A COLUMN AND NOT A FIELD OF THE ENVELOPE. `credentialVersion` is
   * bound into every envelope's AAD precisely so a RETIRED envelope cannot be
   * dropped back into a binding that has moved past it. That only works if the
   * expected version is reconstructed from something the attacker does not
   * supply — and an envelope supplies its own AAD block. Reading the version out
   * of the envelope would authenticate it against itself, which is what
   * `credentialAad` did while it returned a hard-coded 1: every envelope ever
   * sealed for a binding shared one AAD, so an old one opened exactly as well as
   * the current one, contradicting the anti-resurrection property
   * specified in `spec/credential-envelopes.md`.
   *
   * MONOTONE PER NAME, and never reset — not even by deleting the binding.
   * Resetting on delete would let delete → re-create hand a retired envelope a
   * version it matches again.
   *
   * OPTIONAL, and ABSENT MEANS 1, because a store written before this landed has
   * its rows sealed under the hard-coded 1 and no map at all. Any other default
   * would make every pre-existing credential unopenable on upgrade.
   */
  readonly credentialVersions?: Readonly<Record<string, number>>;
}

export const INITIAL_STORE_GENERATION = 0;
const STORE_PUBLICATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The persisted generation, with an absent historical field meaning zero. */
export function storeGenerationOf(state: Pick<StoreState, 'storeGeneration'>): number {
  return state.storeGeneration ?? INITIAL_STORE_GENERATION;
}

/** True only for a nonce minted by the shared state-candidate helpers. */
export function isStorePublicationId(value: unknown): value is string {
  return typeof value === 'string' && STORE_PUBLICATION_ID.test(value);
}

/** Build a first durable document with generation zero and a unique identity. */
export function initialStoreState(next: StoreState): StoreState {
  const { storeGeneration: _generation, storePublicationId: _publicationId, ...rest } = next;
  return { ...rest, storeGeneration: INITIAL_STORE_GENERATION, storePublicationId: randomUUID() };
}

/**
 * Build the only valid whole-state replacement candidate for a snapshot.
 *
 * Keeping this beside the state shape prevents individual writers from
 * hand-authoring generations or accidentally preserving the generation from a
 * stale snapshot.  The durable store checks the resulting successor under its
 * own lock/transaction before publication.
 */
export function nextStoreState(before: StoreState, next: StoreState, publicationId: string = randomUUID()): StoreState {
  const generation = storeGenerationOf(before);
  if (!Number.isSafeInteger(generation) || generation < INITIAL_STORE_GENERATION) {
    throw new Error('store generation must be a non-negative safe integer');
  }
  if (generation === Number.MAX_SAFE_INTEGER) {
    throw new Error('store generation cannot advance past the maximum safe integer');
  }
  const { storeGeneration: _generation, storePublicationId: _publicationId, ...rest } = next;
  if (!isStorePublicationId(publicationId)) throw new Error('store publication identity is invalid');
  return { ...rest, storeGeneration: generation + 1, storePublicationId: publicationId };
}

/**
 * The secret-free identity that travels in new audit intents and recovery
 * records.  It is opaque by design: it binds a whole durable replacement
 * without fingerprinting credentials, ciphertexts, verifiers, or their names.
 */
export function storeRevisionIdentity(state: StoreState): string {
  const id = state.storePublicationId;
  return id === undefined
    ? `store-state.legacy:${storeGenerationOf(state)}`
    : `store-state.v2:${storeGenerationOf(state)}:${id}`;
}
