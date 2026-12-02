// The KMS port.
//
// This is the ONLY seam between the envelope core and a key-management service.
// The contract is in spec/credential-envelopes.md. The AWS adapter maps
// one-to-one: `generateDataKey` is `GenerateDataKey` (mint + wrap in one call,
// EncryptionContext = the map below) and `unwrapDataKey` is `Decrypt` with the
// same context. A local-KMS or in-memory implementation satisfies the same
// contract, so nothing above this line knows which one it is talking to.

import type { EnvelopeAad } from './aad.js';

export interface GeneratedDataKey {
  /**
   * The freshly minted DEK, 256 bits.
   *
   * `Uint8Array` mirrors what a KMS returns on the wire. A `CryptoKey` is
   * accepted for implementations that can hand back a non-extractable key
   * (nothing to zero, nothing to leak) — the core imports the former and uses
   * the latter directly. Either way this value must never be logged, stored, or
   * serialized: the caller is expected to have handed it straight to `seal`.
   */
  readonly plaintextKey: CryptoKey | Uint8Array;
  /** `Encrypt_KEK(DEK)` — ciphertext, safe to store beside the record. */
  readonly wrappedKey: Uint8Array;
  /** Which key wrapped it (an AWS key ARN in the KMS implementation). */
  readonly kekId: string;
  /** Which rotation generation of that key — drives the lazy re-wrap walk. */
  readonly kekVersion: number;
}

export interface KeyWrapper {
  /**
   * Mint a fresh 256-bit DEK and return it both in plaintext (for immediate,
   * in-memory use) and wrapped under the KEK.
   *
   * The implementation MUST bind its own kekId/kekVersion into the encryption
   * context it actually wraps under — use `withKekIdentity(encryptionContext,
   * kekId, kekVersion)` — and report the same values back, so that an envelope
   * cannot later lie about which key wrapped it.
   */
  generateDataKey(encryptionContext: Record<string, string>): Promise<GeneratedDataKey>;

  /**
   * Unwrap a stored DEK. The context arrives fully formed (AAD fields PLUS the
   * kek identity the envelope claims) and MUST be used verbatim: any difference
   * from the wrap-time context — a swapped row, a forged version — has to fail.
   */
  unwrapDataKey(wrapped: Uint8Array, encryptionContext: Record<string, string>): Promise<Uint8Array>;

  /**
   * Move an already-wrapped DEK onto the CURRENT KEK generation — the rotation
   * walk's primitive. Optional because a wrapper that never rotates does not need
   * it; `rewrapEnvelope` rejects with `RewrapUnsupportedError` when it is absent.
   *
   * `sourceContext` is the context the DEK was wrapped under (AAD fields + the
   * KEK identity the envelope claims). `baseContext` is the AAD-derived context
   * WITHOUT any KEK identity; the implementation stamps its own current identity
   * onto it with `withKekIdentity` and reports back what it used.
   *
   * Modelled on AWS KMS `ReEncrypt`, which decrypts under the source key and
   * re-encrypts under the destination key inside the HSM — so on that
   * implementation the plaintext DEK never leaves the KMS during a rotation.
   */
  rewrapDataKey?(
    wrapped: Uint8Array,
    sourceContext: Record<string, string>,
    baseContext: Record<string, string>
  ): Promise<RewrappedDataKey>;
}

export interface RewrappedDataKey {
  readonly wrappedKey: Uint8Array;
  readonly kekId: string;
  readonly kekVersion: number;
}

/** Convenience for callers that hold an `EnvelopeAad` rather than a raw map. */
export type EncryptionContextFor = (aad: EnvelopeAad) => Record<string, string>;
