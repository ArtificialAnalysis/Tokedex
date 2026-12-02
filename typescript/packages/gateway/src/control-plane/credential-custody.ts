// BYOK PROVIDER CREDENTIALS AT REST — the seam that turns `PUT /control/keys/:name`
// from a plaintext write into a file-KEK envelope.
//
// WHAT THIS CLOSES. Until now the boot banner printed `BYOK key custody: file`
// and named a `0600` KEK file (cli.ts → `resolveKekCustody`) while `setKey`
// wrote the raw provider key into `StoreState.keys` in the very same directory.
// The tier ladder was real; nothing used it. An operator read a
// security claim their credential did not have. This module is the use.
//
// ─────────────────────────────────────────────────────────────────────────────
// THE MODE-SCOPED DECISION: OSS RESOLVES AT BOOT.
//
// The credential architecture describes a data plane that
// ASKS and a control plane that DECRYPTS, handing back a short-lived lease. That
// shape is what the MANAGED (split-cell) deployment needs.
//
// OSS SELF-HOSTED IS DELIBERATELY NOT THAT, AND THIS IS THE STATEMENT OF IT:
// stored credentials are opened at startup/refresh and held in process memory for the
// lifetime of the process. The reasoning, so a later reader does not mistake
// this for an oversight:
//
//   1. OSS runs control plane and data plane in ONE process, sharing one heap.
//      A lease that expires in five minutes still lives in the same memory the
//      "long-lived" copy would — there is no cell boundary for the bounded
//      lifetime to protect, so it buys nothing here.
//   2. The file tier's own threat model (credential-envelope-file) already
//      states it does NOT defend against an attacker who can read this process
//      or this filesystem as this user. A lease does not change that line.
//   3. `createGatewayController().build()` is synchronous and hands the data
//      plane a plain-object `EnvSource`. Boot-time resolution keeps it that way;
//      the lazy path would make every provider-key read async through the hot
//      path for a property OSS cannot cash in.
//
// THIS IS NOT A DEAD END. The managed lease is ADDITIVE: it arrives with the
// control/data split, where `resolve()` below becomes a call across the cell
// boundary instead of a map lookup. Until then, "resolve at boot" is the honest
// implementation of the property OSS can actually hold: THE RAW CREDENTIAL IS
// NEVER AT REST. It is on disk only as an envelope; the KEK that opens it is a
// separate `0600` file; and a process restart re-derives it from both.
//
// WHAT IS DELIBERATELY NOT CLAIMED: the plaintext lives in a JS string in this
// process's heap, which cannot be zeroed. Anyone who can read that heap has the
// credential. That is the same line the file tier draws, restated rather than
// papered over.
// ─────────────────────────────────────────────────────────────────────────────
//
// NEVER `new FileKeyWrapper` DIRECTLY. Everything goes through
// `createKekKeyWrapper(env)` so the tier ladder, its `(default)` reporting and
// its hard errors govern this path too. Constructing the wrapper here would
// silently pin OSS to the file tier even for an operator who configured `kms`.

import { FileKekUnavailableError } from '@tokedex/credential-envelope-file';
import {
  deserializeEnvelope,
  openEnvelope,
  sealEnvelope,
  serializeEnvelope,
  ENVELOPE_SCHEMA_VERSION,
  type EnvelopeAad,
  type KeyWrapper,
  type StoredEnvelope,
} from '@tokedex/credential-envelope';
import { GatewayError } from '@tokedex/engine';
import type { StoreState } from '../config/store-state.js';
import { createKekKeyWrapper, type Env } from './kek-custody.js';
import { credentialVersionOf, nextCredentialVersion } from './operations.js';

/**
 * The tenant this envelope belongs to. OSS is single-tenant by construction, so
 * the value is a constant — but the FIELD is still bound into every envelope,
 * because it is the field that stops a managed row and an OSS row from opening
 * against each other if the two ever meet.
 */
export const OSS_TENANT_ID = 'oss-single-tenant';

/**
 * The provider slot a store-level credential occupies.
 *
 * `StoreState.keys` is keyed by an ENV-VAR BINDING name, not by a provider: one
 * binding can back several compiled deployments across providers. So the slot is
 * the binding mechanism itself, and the per-credential identity rides in
 * `credentialBindingId` (which IS the map key). Constant, not empty — `validateAad`
 * rejects an empty string, and a placeholder that varies per row would make the
 * AAD unreconstructable at open time.
 */
export const ENV_BINDING_PROVIDER_SLOT = 'gateway/env-binding';

/**
 * The identity every stored credential is welded to.
 *
 * RECONSTRUCTED, NEVER READ BACK. `openEnvelope` compares this against the AAD
 * the envelope carries, so the caller must derive it from its own columns — here,
 * from the map key. An envelope moved to a different binding name therefore fails
 * to authenticate instead of opening under the wrong name.
 */
export function credentialAad(bindingName: string, credentialVersion: number): EnvelopeAad {
  return {
    tenantId: OSS_TENANT_ID,
    credentialBindingId: bindingName,
    providerSlot: ENV_BINDING_PROVIDER_SLOT,
    credentialVersion,
    schemaVersion: ENVELOPE_SCHEMA_VERSION,
  };
}

/**
 * A sealed credential that is NOT YET LIVE.
 *
 * WHY SEALING AND CACHING ARE TWO STEPS. `seal()` used to install the new
 * plaintext into the resolved cache immediately, which put the cache AHEAD of
 * disk for the whole prepare → persist → activate window. When persistence
 * failed on a REPLACEMENT, disk and the controller kept the old envelope while
 * the cache held the rejected value — and the next unrelated mutation rebuilt
 * the data plane from the old persisted state while resolving the new cached
 * plaintext, presenting a credential that was never committed to a real
 * upstream. The cache must not lead the commit.
 *
 * WHY IT IS STAGED RATHER THAN SIMPLY DEFERRED. `commit` PREPARES the candidate
 * state before persisting it, and preparing builds the data-plane handler, which
 * resolves every sealed row. A brand-new binding therefore has to be resolvable
 * BEFORE the commit that makes it durable, or creating a credential would fail
 * its own validation gate. So the plaintext is staged, and — this is the part
 * that makes the staging safe — a staged value answers ONLY for a state that
 * actually carries ITS envelope. The candidate being prepared does; the state
 * any other mutation is built from does not, because the failed envelope never
 * reached the controller. The window in which a rejected value is reachable is
 * therefore empty rather than merely short, with no dependence on mutations
 * being serialised.
 */
export interface StagedCredential {
  /** The STORED (base64) form, to be written into `StoreState.sealedKeys`. */
  readonly stored: StoredEnvelope;
  /**
   * The version this envelope was sealed under. It MUST be written
   * into `StoreState.credentialVersions` alongside `stored` — `setSealedKey`
   * takes both in one pure step for exactly that reason. Carried on the handle
   * rather than recomputed by the caller so the number bound into the AAD and the
   * number recorded in the column cannot drift apart.
   */
  readonly credentialVersion: number;
  /**
   * Promote the plaintext into the resolved cache. Call ONLY after the commit
   * that made `stored` durable has succeeded — the call IS the caller's
   * statement that exactly this envelope is what the store kept. Idempotent; a
   * no-op once this candidate has been discarded or its binding forgotten, and
   * it never regresses a promotion from a HIGHER credential version, so commits
   * arriving out of order (a conflict retry landing around an earlier write)
   * leave the cache on the newest durable value.
   */
  commit(): void;
  /** Drop it, leaving the cache exactly as it was before `seal`. */
  discard(): void;
}

export interface CredentialCustody {
  /**
   * Seal a raw provider credential. Returns a STAGED credential: the envelope to
   * persist, the version it is sealed under, and the `commit`/`discard` pair the
   * caller must use to tell custody whether the write survived. See
   * `StagedCredential` — the plaintext is deliberately NOT cached here.
   *
   * `state` is the state the write is being applied TO. It is what decides the
   * next credential version, which is a property of the binding's
   * history rather than of the value being sealed.
   */
  seal(state: StoreState, name: string, value: string): Promise<StagedCredential>;
  /**
   * Open every sealed row in `state` into the in-process cache. Called ONCE at
   * boot — see the header. Fail-closed: a row that will not open is a startup
   * error, never a silently-missing binding.
   */
  prime(state: StoreState): Promise<void>;
  /**
   * The plaintext bindings `state`'s sealed rows resolve to. SYNCHRONOUS by
   * design: `createGatewayController().build()` is sync and this is what it
   * layers over `process.env`.
   *
   * Fail-closed: a sealed row with no primed plaintext throws rather than
   * resolving to an absent binding, because an absent binding degrades into
   * "the ambient environment answered instead" — which is exactly how a gateway
   * ends up presenting the wrong key to an upstream.
   */
  resolve(state: StoreState): Readonly<Record<string, string>>;
  /**
   * Resolve one sealed binding without materializing every plaintext binding.
   *
   * Callers must first establish that `state.sealedKeys` contains `name`.
   * A missing primed value still fails closed; it must never fall back to the
   * ambient environment.
   */
  resolveBinding(state: StoreState, name: string): string;
  /** Whether the exact current sealed envelope has a staged or committed cache entry. */
  isBindingReady(state: StoreState, name: string): boolean;
  /** Drop a removed binding's cached plaintext. */
  forget(name: string): void;
}

export interface CredentialCustodyOptions {
  /**
   * How the KEK is obtained. Defaults to `createKekKeyWrapper` — the tier
   * ladder. Injected only by tests, which use an `InMemoryKeyWrapper` so a unit
   * test does not mint a `0600` file in someone's home directory.
   */
  readonly keyWrapper?: () => KeyWrapper;
}

/**
 * Build the custody seam for an environment.
 *
 * The wrapper is created LAZILY, on first use, and reused after that. Two
 * reasons, both load-bearing:
 *   - `createKekKeyWrapper` does I/O (it creates or reads the KEK file), and
 *     `kek-custody.ts` promises that an install which never stores a provider
 *     key never has a KEK file created for it. Constructing eagerly would break
 *     that promise for every gateway that boots.
 *   - `FileKeyWrapper` holds the loaded generations, so one instance per process
 *     is both cheaper and the thing that makes a rotation coherent.
 */
export function createCredentialCustody(env: Env, options: CredentialCustodyOptions = {}): CredentialCustody {
  const makeWrapper = options.keyWrapper ?? ((): KeyWrapper => createKekKeyWrapper(env));
  /**
   * COMMITTED plaintext: a row that is durable and live, tagged with the
   * version it was committed (or primed) under. The tag is what keeps the cache
   * pointed at the NEWEST durable write when commits arrive out of order — a
   * commit for version N must not overwrite one for N+1 that a conflict retry
   * has already landed.
   */
  const plaintext = new Map<string, Map<string, {
    readonly value: string;
    readonly credentialVersion: number;
    readonly identity: string;
  }>>();
  // Retain a small number of admitted snapshots per binding so an in-flight
  // handler can finish against the credential snapshot it was built with, but
  // refresh polling cannot grow plaintext retention without bound.
  const MAX_CACHED_SNAPSHOTS_PER_BINDING = 4;
  /**
   * STAGED plaintext: sealed, not yet committed. Keyed by binding name, then by
   * COMPLETE ENVELOPE IDENTITY — ciphertext is not enough. The envelope's nonce,
   * wrapped DEK, KEK identity, AAD, and lifecycle metadata are all part of the
   * stored record that a row presents. A candidate stays staged until ITS OWN
   * handle commits or discards it (or the binding is forgotten): a later seal of
   * the same binding does NOT evict it, because concurrent sets each need their
   * candidate resolvable while their commits are in flight, and the handle whose
   * envelope actually became durable must still be able to promote. Which
   * envelope that is, custody cannot know — the caller's commit/discard says so.
   */
  const staged = new Map<string, Map<string, {
    readonly value: string;
    readonly credentialVersion: number;
    readonly identity: string;
  }>>();
  let wrapper: KeyWrapper | undefined;

  function keyWrapper(): KeyWrapper {
    // Establishment failures are re-raised as Configuration errors so they read
    // as "fix your setup", not "the server is broken" — and are NEVER caught to
    // substitute a plaintext write. There is no fallback arm here on purpose:
    // the whole point of the tier is that an unavailable KEK stops the write.
    if (wrapper === undefined) wrapper = makeWrapper();
    return wrapper;
  }

  function envelopeIdentity(stored: StoredEnvelope, credentialVersion: number): string {
    // `resolveBinding` must remain synchronous, so it cannot re-open a record
    // before every lookup. Instead it grants a cached plaintext only when the
    // caller presents the exact complete stored record which was sealed or fully
    // authenticated by `prime`. This deliberately treats a legitimate re-wrap
    // (same ciphertext/version, new wrapped DEK and KEK metadata) as a distinct
    // snapshot until `prime` admits that rewrapped record.
    // Build the schema's known fields in a fixed order. `canonicalStringify`
    // preserves object insertion order, which would make an equivalent JSON
    // store row fail closed solely because a serializer reordered its fields.
    // `resolveBinding` also handles malformed unprimed rows by failing closed;
    // do not let a missing nested AAD turn that deliberate Configuration error
    // into an incidental TypeError before the cache miss is reported.
    const aad = stored.aad as Partial<EnvelopeAad> | undefined;
    return JSON.stringify({
      credentialVersion,
      schemaVersion: stored.schemaVersion,
      ciphertext: stored.ciphertext,
      nonce: stored.nonce,
      algorithm: stored.algorithm,
      wrappedDek: stored.wrappedDek,
      kekId: stored.kekId,
      kekVersion: stored.kekVersion,
      aad: {
        tenantId: aad?.tenantId,
        credentialBindingId: aad?.credentialBindingId,
        providerSlot: aad?.providerSlot,
        credentialVersion: aad?.credentialVersion,
        schemaVersion: aad?.schemaVersion,
      },
      createdAt: stored.createdAt,
      rewrappedAt: stored.rewrappedAt,
    });
  }

  function immutableStoredEnvelope(stored: StoredEnvelope): StoredEnvelope {
    // Do not retain a caller-owned store object across `await` or hand it back
    // as a mutable staging capability. The clone includes every stored field and
    // the nested AAD, then is frozen so a handle's identity cannot change between
    // seal, prepare, persistence, and promotion.
    return Object.freeze({
      schemaVersion: stored.schemaVersion,
      ciphertext: stored.ciphertext,
      nonce: stored.nonce,
      algorithm: stored.algorithm,
      wrappedDek: stored.wrappedDek,
      kekId: stored.kekId,
      kekVersion: stored.kekVersion,
      aad: Object.freeze({ ...stored.aad }),
      createdAt: stored.createdAt,
      rewrappedAt: stored.rewrappedAt,
    });
  }

  function cache(name: string, entry: { readonly value: string; readonly credentialVersion: number; readonly identity: string }): void {
    const entries = plaintext.get(name) ?? new Map<string, typeof entry>();
    const key = entry.identity;
    entries.delete(key);
    entries.set(key, entry);
    while (entries.size > MAX_CACHED_SNAPSHOTS_PER_BINDING) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
    plaintext.set(name, entries);
  }

  return {
    async seal(state, name, value) {
      // ADVANCE the version on every write. This is the whole
      // anti-resurrection mechanism: the previous envelope was sealed under
      // version N, this one under N+1, and the store now expects N+1 — so the
      // retired envelope's AAD no longer matches and it cannot be dropped back
      // into the row.
      const credentialVersion = nextCredentialVersion(state, name);
      const envelope = await guardCustody(
        () => sealEnvelope(new TextEncoder().encode(value), credentialAad(name, credentialVersion), keyWrapper()),
        `seal the credential "${name}"`
      );
      const stored = immutableStoredEnvelope(serializeEnvelope(envelope));
      const candidates = staged.get(name) ?? new Map<string, {
        readonly value: string;
        readonly credentialVersion: number;
        readonly identity: string;
      }>();
      const identity = envelopeIdentity(stored, credentialVersion);
      candidates.set(identity, { value, credentialVersion, identity });
      staged.set(name, candidates);
      // The ownership guard: once this candidate has been discarded — or its
      // binding forgotten — this handle speaks for nothing. A commit then must
      // not promote a value nothing is storing, and a deleted binding must not
      // be resurrected by a late commit.
      const unstage = (): boolean => {
        const pending = staged.get(name);
        if (pending === undefined || !pending.delete(identity)) return false;
        if (pending.size === 0) staged.delete(name);
        return true;
      };
      return {
        stored,
        credentialVersion,
        commit() {
          if (!unstage()) return;
          cache(name, { value, credentialVersion, identity });
        },
        discard() {
          unstage();
        },
      };
    },

    async prime(state) {
      // Open and validate the COMPLETE snapshot before changing the live cache.
      // A failed second row, or a refresh abandoned after reading an older
      // revision, must never make one newly opened credential observable to an
      // older compiled handler.
      //
      // Capture EVERY row and its expected version before the first unwrap
      // awaits. Capturing one row at a time would still allow a later row (or
      // its version column) to be rewritten while the first unwrap is pending,
      // which is a mixed-time snapshot even though publication is atomic.
      const snapshot = Object.entries(state.sealedKeys ?? {}).map(([name, row]) => {
        const credentialVersion = credentialVersionOf(state, name);
        const stored = immutableStoredEnvelope(row);
        return { name, credentialVersion, stored, identity: envelopeIdentity(stored, credentialVersion) };
      });
      const candidate = new Map<string, {
        readonly value: string;
        readonly credentialVersion: number;
        readonly identity: string;
      }>();
      for (const { name, credentialVersion, stored, identity } of snapshot) {
        const opened = await guardCustody(
          // The expected version comes from the STORE's column, never from the
          // envelope being opened — an envelope carries its own AAD block, so
          // reading the version out of it would authenticate it against itself.
          async () => openEnvelope(deserializeEnvelope(stored), credentialAad(name, credentialVersion), keyWrapper()),
          `open the stored credential "${name}"`
        );
        candidate.set(name, { value: new TextDecoder().decode(opened), credentialVersion, identity });
      }
      for (const [name, entry] of candidate) cache(name, entry);
    },

    resolve(state) {
      const out: Record<string, string> = {};
      for (const name of Object.keys(state.sealedKeys ?? {})) out[name] = resolveBinding(state, name);
      return out;
    },

    resolveBinding,

    isBindingReady,

    forget(name) {
      plaintext.delete(name);
      // A staged seal for a binding that has just been deleted has nothing left
      // to commit into; dropping it here means no handle can resurrect it.
      staged.delete(name);
    },
  };

  function resolveBinding(state: StoreState, name: string): string {
    const sealed = state.sealedKeys?.[name];
    if (sealed === undefined) {
      throw new GatewayError('Configuration', `the credential binding "${name}" is not sealed in the store`);
    }
    // A STAGED value answers only for the state that carries ITS envelope —
    // the candidate mid-commit, never a state rebuilt from what is durable.
    // The key is a canonical complete stored-envelope identity, not reference
    // identity and not merely ciphertext: a metadata rewrite cannot borrow the
    // plaintext that was authenticated for a different record.
    const credentialVersion = credentialVersionOf(state, name);
    const identity = envelopeIdentity(sealed, credentialVersion);
    const pending = staged.get(name)?.get(identity);
    const committed = plaintext.get(name)?.get(identity);
    const value = pending?.credentialVersion === credentialVersion
      ? pending.value
      : committed?.value;
    if (value === undefined) {
      throw new GatewayError(
        'Configuration',
        `the credential binding "${name}" is sealed in the store but was never opened into this process. ` +
          'Refusing to resolve it from the ambient environment instead — an unnoticed fallback to a ' +
          'different credential is worse than a hard failure.'
      );
    }
    return value;
  }

  function isBindingReady(state: StoreState, name: string): boolean {
    const sealed = state.sealedKeys?.[name];
    if (sealed === undefined) return false;
    const credentialVersion = credentialVersionOf(state, name);
    const identity = envelopeIdentity(sealed, credentialVersion);
    const pending = staged.get(name)?.get(identity);
    const committed = plaintext.get(name)?.get(identity);
    const cached = pending?.credentialVersion === credentialVersion ? pending : committed;
    // Readiness is a non-decrypting cache check. A cached empty value is not
    // callable: resolver consumers reject it, so exposing it as ready would
    // list an unavailable deployment and defer failure until after routing.
    return cached?.credentialVersion === credentialVersion && cached.value.length > 0;
  }
}

/**
 * Every failure on this path is fatal to the operation that caused it, and the
 * message names the tier rather than the crypto. The one thing this must never
 * do is swallow an error and let the caller store a raw value — so there is no
 * recovery arm, only a clearer error.
 */
async function guardCustody<T>(operation: () => Promise<T>, description: string): Promise<T> {
  try {
    return await operation();
  } catch (cause) {
    if (cause instanceof FileKekUnavailableError) {
      throw new GatewayError(
        'Configuration',
        `BYOK key custody is unavailable, so the gateway cannot ${description}. ` +
          `It will NOT fall back to storing the credential in plaintext. Cause: ${cause.message}`
      );
    }
    if (cause instanceof GatewayError) throw cause;
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new GatewayError('Configuration', `Failed to ${description} under the configured BYOK key custody tier: ${message}`);
  }
}
