// Envelope encryption — the credential store path and lease path, minus the I/O.
//
// One fresh 256-bit DEK per record limits exposure to one credential; see
// spec/credential-envelopes.md. AES-256-GCM with a fresh 12-byte nonce, the
// five AAD fields welded into the ciphertext, the same five plus the KEK
// identity welded into the DEK wrap. Nothing here touches a database, a network,
// or a file: seal in, envelope out — so "no partial writes on failure" is
// structural rather than something callers have to remember.

import {
  assertAadEquals,
  canonicalizeAad,
  encryptionContextFromAad,
  validateAad,
  withKekIdentity,
  type EnvelopeAad,
} from './aad.js';
import { base64ToBytes, bytesToBase64 } from './base64.js';
import {
  isDataKeyNotAuthenticError,
  EnvelopeAadMismatchError,
  EnvelopeDecryptionError,
  EnvelopeSchemaError,
  KeyWrapperError,
  RewrapUnsupportedError,
} from './errors.js';
import type { KeyWrapper } from './key-wrapper.js';
import { asBufferSource, randomBytes, subtle, zeroize } from './webcrypto.js';

export const ENVELOPE_SCHEMA_VERSION = 1;
export const ENVELOPE_ALGORITHM = 'AES-256-GCM';
export const DEK_BYTES = 32; // 256-bit
export const NONCE_BYTES = 12; // GCM's nominal IV size — never reused, per-record DEKs make reuse moot

/**
 * The in-memory envelope. Mirrors spec/credential-envelopes.md's stored form, except
 * that the three opaque blobs are bytes rather than base64 — base64 belongs to
 * the storage boundary (`serializeEnvelope`), not to the type you hold in RAM.
 *
 * Deliberately absent: the plaintext credential, the raw DEK, and any
 * operational field. Deliberately NOT given a `toJSON`/`toString`: nothing on
 * this type is secret, but adding stringification hooks to crypto types is how
 * secret-adjacent objects end up in logs, so the package declines the habit.
 */
export interface Envelope {
  readonly schemaVersion: number;
  readonly ciphertext: Uint8Array;
  readonly nonce: Uint8Array;
  readonly algorithm: typeof ENVELOPE_ALGORITHM;
  readonly wrappedDek: Uint8Array;
  readonly kekId: string;
  readonly kekVersion: number;
  readonly aad: EnvelopeAad;
  readonly createdAt: string;
  /** Set by `rewrapEnvelope` when a KEK rotation re-wraps the DEK; null until then. */
  readonly rewrappedAt: string | null;
}

/** The stored form in spec/credential-envelopes.md: base64 blobs for JSON columns. */
export interface StoredEnvelope {
  readonly schemaVersion: number;
  readonly ciphertext: string;
  readonly nonce: string;
  readonly algorithm: string;
  readonly wrappedDek: string;
  readonly kekId: string;
  readonly kekVersion: number;
  readonly aad: EnvelopeAad;
  readonly createdAt: string;
  readonly rewrappedAt: string | null;
}

/**
 * Encrypt one credential.
 *
 * `secret` is the caller's plaintext (a provider API key). It is read once and
 * never retained; the caller owns zeroing its own copy. On ANY failure — wrapper
 * unreachable, denied, bad input — this rejects and no envelope exists, so there
 * is nothing half-written to clean up.
 */
export async function sealEnvelope(secret: Uint8Array, aad: EnvelopeAad, wrapper: KeyWrapper): Promise<Envelope> {
  const validated = validateAad(aad);
  assertSchemaVersion(validated.schemaVersion);
  if (!(secret instanceof Uint8Array)) throw new EnvelopeSchemaError('secret must be a Uint8Array.');

  const generated = await callWrapper(() => wrapper.generateDataKey(encryptionContextFromAad(validated)), 'mint a data key');
  const kekId = assertNonEmptyString(generated.kekId, 'kekId');
  const kekVersion = assertVersion(generated.kekVersion, 'kekVersion');

  let dekBytes: Uint8Array | undefined;
  try {
    const dek = await importDek(generated.plaintextKey, ['encrypt']);
    dekBytes = dek.rawBytes;
    const nonce = randomBytes(NONCE_BYTES);
    const ciphertext = new Uint8Array(
      await subtle().encrypt({ name: 'AES-GCM', iv: asBufferSource(nonce), additionalData: asBufferSource(canonicalizeAad(validated)) }, dek.key, asBufferSource(secret))
    );
    return {
      schemaVersion: ENVELOPE_SCHEMA_VERSION,
      ciphertext,
      nonce,
      algorithm: ENVELOPE_ALGORITHM,
      wrappedDek: generated.wrappedKey,
      kekId,
      kekVersion,
      aad: validated,
      createdAt: new Date().toISOString(),
      rewrappedAt: null,
    };
  } finally {
    // Best-effort erasure of the plaintext DEK the wrapper handed us; see
    // `zeroize` for what that does and does not promise.
    zeroize(dekBytes);
  }
}

/**
 * Decrypt one credential. `expectedAad` is the identity the CALLER believes this
 * row has (reconstructed from its own columns) — not the identity the envelope
 * asserts. The two are compared before any crypto runs, and the same bytes then
 * have to satisfy AES-GCM, so a rewritten `aad` block fails just as hard as a
 * swapped ciphertext.
 */
export async function openEnvelope(envelope: Envelope, expectedAad: EnvelopeAad, wrapper: KeyWrapper): Promise<Uint8Array> {
  const validated = validateAad(expectedAad);
  assertEnvelopeShape(envelope);
  // ORDER IS LOAD-BEARING: shape and AAD are checked BEFORE the wrapper is
  // touched, so a mismatch costs ZERO KMS calls. Two consequences worth keeping:
  // the KMS cannot be used as a tampering oracle (probing rows generates no
  // Decrypt calls to observe, and no CloudTrail noise to hide in), and a probe
  // costs the operator nothing in spend or rate limit. Do not "optimise" this by
  // unwrapping first — a failed decrypt would be the same answer at a price.
  assertAadEquals(envelope.aad, validated, (field, expected, actual) => new EnvelopeAadMismatchError(field, expected, actual));

  // The context is built from what the envelope CLAIMS its wrapping key is, so a
  // forged kekId/kekVersion asks the KMS to unwrap under a context the wrap was
  // never made under.
  const context = withKekIdentity(encryptionContextFromAad(validated), envelope.kekId, envelope.kekVersion);
  const dekBytes = await callWrapper(() => wrapper.unwrapDataKey(envelope.wrappedDek, context), 'unwrap the data key');
  try {
    const dek = await importDek(dekBytes, ['decrypt']);
    const plaintext = await subtle().decrypt(
      { name: 'AES-GCM', iv: asBufferSource(envelope.nonce), additionalData: asBufferSource(canonicalizeAad(validated)) },
      dek.key,
      asBufferSource(envelope.ciphertext)
    );
    return new Uint8Array(plaintext);
  } catch (cause) {
    if (cause instanceof EnvelopeSchemaError) throw cause;
    throw new EnvelopeDecryptionError(undefined, { cause });
  } finally {
    zeroize(dekBytes);
  }
}

/**
 * KEK rotation, the cheap way: move the wrapped DEK from the key the envelope
 * names onto the wrapper's CURRENT key, then update two fields plus
 * `rewrappedAt`. The credential ciphertext and nonce are carried across
 * byte-identically — that is what makes the rotation walk
 * (`WHERE kek_version < ?`) a metadata update instead of a re-encrypt of every
 * customer credential.
 *
 * The DEK moves through `rewrapDataKey`, not through unwrap-then-wrap here, so
 * on a real KMS the plaintext DEK never crosses back into our process during a
 * rotation, and the credential plaintext is never involved at all.
 */
export async function rewrapEnvelope(envelope: Envelope, wrapper: KeyWrapper): Promise<Envelope> {
  assertEnvelopeShape(envelope);
  const validated = validateAad(envelope.aad);
  if (wrapper.rewrapDataKey === undefined) {
    throw new RewrapUnsupportedError();
  }
  const sourceContext = withKekIdentity(encryptionContextFromAad(validated), envelope.kekId, envelope.kekVersion);
  const baseContext = encryptionContextFromAad(validated);
  const rewrapped = await callWrapper(
    () => wrapper.rewrapDataKey!(envelope.wrappedDek, sourceContext, baseContext),
    're-wrap the data key onto the current KEK'
  );
  const next: Envelope = {
    ...envelope,
    wrappedDek: rewrapped.wrappedKey,
    kekId: assertNonEmptyString(rewrapped.kekId, 'kekId'),
    kekVersion: assertVersion(rewrapped.kekVersion, 'kekVersion'),
    rewrappedAt: new Date().toISOString(),
  };
  assertCiphertextUnchanged(envelope, next);
  return next;
}

/**
 * A re-wrap that altered the credential ciphertext would mean the rotation walk
 * is quietly re-encrypting data — a correctness and cost bug, and a sign the
 * wrapper is doing something other than what it claims. Cheap to check, so check.
 */
function assertCiphertextUnchanged(before: Envelope, after: Envelope): void {
  const same =
    before.ciphertext === after.ciphertext ||
    (before.ciphertext.length === after.ciphertext.length && before.ciphertext.every((byte, index) => byte === after.ciphertext[index]));
  const sameNonce =
    before.nonce === after.nonce ||
    (before.nonce.length === after.nonce.length && before.nonce.every((byte, index) => byte === after.nonce[index]));
  if (!same || !sameNonce) {
    throw new EnvelopeSchemaError('Re-wrap must not alter the credential ciphertext or nonce.');
  }
}

// --- storage boundary --------------------------------------------------------

export function serializeEnvelope(envelope: Envelope): StoredEnvelope {
  assertEnvelopeShape(envelope);
  return {
    schemaVersion: envelope.schemaVersion,
    ciphertext: bytesToBase64(envelope.ciphertext),
    nonce: bytesToBase64(envelope.nonce),
    algorithm: envelope.algorithm,
    wrappedDek: bytesToBase64(envelope.wrappedDek),
    kekId: envelope.kekId,
    kekVersion: envelope.kekVersion,
    aad: envelope.aad,
    createdAt: envelope.createdAt,
    rewrappedAt: envelope.rewrappedAt,
  };
}

export function deserializeEnvelope(stored: StoredEnvelope): Envelope {
  if (typeof stored !== 'object' || stored === null) throw new EnvelopeSchemaError('Stored envelope must be an object.');
  const envelope: Envelope = {
    schemaVersion: stored.schemaVersion,
    ciphertext: base64ToBytes(stored.ciphertext, 'ciphertext'),
    nonce: base64ToBytes(stored.nonce, 'nonce'),
    algorithm: ENVELOPE_ALGORITHM,
    wrappedDek: base64ToBytes(stored.wrappedDek, 'wrappedDek'),
    kekId: stored.kekId,
    kekVersion: stored.kekVersion,
    aad: validateAad(stored.aad),
    createdAt: stored.createdAt,
    rewrappedAt: stored.rewrappedAt ?? null,
  };
  if (stored.algorithm !== ENVELOPE_ALGORITHM) {
    throw new EnvelopeSchemaError(`Unsupported envelope algorithm ${JSON.stringify(stored.algorithm)}; expected ${ENVELOPE_ALGORITHM}.`);
  }
  assertEnvelopeShape(envelope);
  return envelope;
}

// --- internals ---------------------------------------------------------------

function assertEnvelopeShape(envelope: Envelope): void {
  if (typeof envelope !== 'object' || envelope === null) throw new EnvelopeSchemaError('Envelope must be an object.');
  assertSchemaVersion(envelope.schemaVersion);
  if (envelope.algorithm !== ENVELOPE_ALGORITHM) {
    throw new EnvelopeSchemaError(`Unsupported envelope algorithm ${JSON.stringify(envelope.algorithm)}; expected ${ENVELOPE_ALGORITHM}.`);
  }
  assertBytes(envelope.ciphertext, 'ciphertext');
  assertBytes(envelope.nonce, 'nonce');
  assertBytes(envelope.wrappedDek, 'wrappedDek');
  if (envelope.nonce.length !== NONCE_BYTES) {
    throw new EnvelopeSchemaError(`Envelope nonce must be ${NONCE_BYTES} bytes, got ${envelope.nonce.length}.`);
  }
  assertNonEmptyString(envelope.kekId, 'kekId');
  assertVersion(envelope.kekVersion, 'kekVersion');
  if (typeof envelope.createdAt !== 'string' || envelope.createdAt === '') {
    throw new EnvelopeSchemaError('Envelope createdAt must be a non-empty ISO-8601 string.');
  }
  if (envelope.rewrappedAt !== null && typeof envelope.rewrappedAt !== 'string') {
    throw new EnvelopeSchemaError('Envelope rewrappedAt must be an ISO-8601 string or null.');
  }
  const aad = validateAad(envelope.aad);
  if (aad.schemaVersion !== envelope.schemaVersion) {
    throw new EnvelopeSchemaError(`Envelope schemaVersion ${envelope.schemaVersion} disagrees with its AAD schemaVersion ${aad.schemaVersion}.`);
  }
}

function assertSchemaVersion(version: unknown): void {
  if (version !== ENVELOPE_SCHEMA_VERSION) {
    throw new EnvelopeSchemaError(`Unsupported envelope schemaVersion ${JSON.stringify(version)}; this build understands ${ENVELOPE_SCHEMA_VERSION}.`);
  }
}

function assertBytes(value: unknown, field: string): void {
  if (!(value instanceof Uint8Array) || value.length === 0) throw new EnvelopeSchemaError(`Envelope ${field} must be a non-empty Uint8Array.`);
}

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value === '') throw new EnvelopeSchemaError(`Envelope ${field} must be a non-empty string.`);
  return value;
}

function assertVersion(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new EnvelopeSchemaError(`Envelope ${field} must be a non-negative safe integer.`);
  }
  return value;
}

/**
 * Every call into the port is funnelled through here so the caller can tell the
 * two failure stories apart: "the KMS is down" (`KeyWrapperError` — retry, fail
 * closed, serve from a warm lease) and "this wrapped DEK is not authentic under
 * its claimed identity" (`DataKeyNotAuthenticError` — never retry, raise an
 * alarm). The latter is passed through unchanged; anything else is transport.
 */
async function callWrapper<T>(operation: () => Promise<T>, description: string): Promise<T> {
  try {
    return await operation();
  } catch (cause) {
    if (isDataKeyNotAuthenticError(cause)) throw cause;
    throw new KeyWrapperError(description, { cause });
  }
}

interface ImportedDek {
  readonly key: CryptoKey;
  /** Present only when the wrapper handed back raw bytes we are able to zero. */
  readonly rawBytes: Uint8Array | undefined;
}

async function importDek(material: CryptoKey | Uint8Array, usages: ReadonlyArray<KeyUsage>): Promise<ImportedDek> {
  if (material instanceof Uint8Array) {
    if (material.length !== DEK_BYTES) {
      throw new EnvelopeSchemaError(`Data key must be ${DEK_BYTES} bytes (AES-256), got ${material.length}.`);
    }
    const key = await subtle().importKey('raw', asBufferSource(material), { name: 'AES-GCM' }, false, [...usages]);
    return { key, rawBytes: material };
  }
  return { key: material, rawBytes: undefined };
}
