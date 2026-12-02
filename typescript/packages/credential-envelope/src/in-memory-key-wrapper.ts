// A KeyWrapper for tests and local development.
//
// It stands in for AWS KMS, so it has to reproduce the two KMS behaviours the
// security properties actually rest on:
//
//   1. ENCRYPTION CONTEXT IS BINDING. A DEK wrapped under one context cannot be
//      unwrapped under another. Implemented by deriving the wrapping key from
//      HKDF(KEK generation, info = canonical context) AND passing the same bytes
//      as AES-GCM additional data — either one alone would do; both make the
//      failure unambiguous.
//   2. ROTATION RETAINS OLD GENERATIONS. `rotateKek()` mints a new generation and
//      bumps the version, but every previous generation stays available for
//      unwrap, exactly as a KMS keeps old backing keys for decrypt. That is what
//      lets a not-yet-rewrapped envelope keep opening during a rotation walk.
//
// NOT FOR PRODUCTION: the KEK lives in this process's heap. There is no HSM, no
// IAM policy on the unwrap, and no audit trail — the three things that make the
// real KMS worth calling.

import { canonicalizeEncryptionContext, withKekIdentity, KEK_ID_CONTEXT_KEY, KEK_VERSION_CONTEXT_KEY } from './aad.js';
import { DataKeyNotAuthenticError } from './errors.js';
import type { GeneratedDataKey, KeyWrapper, RewrappedDataKey } from './key-wrapper.js';
import { DEK_BYTES } from './envelope.js';
import { asBufferSource, concatBytes, randomBytes, subtle, utf8, zeroize } from './webcrypto.js';

const KEK_BYTES = 32;
const WRAP_NONCE_BYTES = 12;
const FIRST_VERSION = 1;

export interface InMemoryKeyWrapperOptions {
  /** Stable identity for this "key". Rotation bumps the version, never the id — as with a KMS key ARN. */
  readonly kekId?: string;
  /**
   * DEVELOPMENT ONLY. Derive the KEK generations deterministically from this
   * seed instead of minting random ones, so a process restart can still open
   * envelopes written by the previous run (a `wrangler dev` reload, a local
   * spike against a persisted D1 file). Without it the KEK dies with the
   * process and yesterday's rows are permanently unopenable — correct for a
   * test double, useless for a local demo.
   *
   * A seeded KEK is by definition reproducible by anyone holding the seed, so
   * this must never carry a real credential. Production custody is a KMS.
   */
  readonly devSeed?: Uint8Array;
}

export class InMemoryKeyWrapper implements KeyWrapper {
  /** Key material per generation. Populated eagerly when random, lazily when seeded. */
  readonly #generations = new Map<number, Uint8Array>();
  /** Which generations exist at all — the seeded mode derives their bytes on demand. */
  readonly #versions = new Set<number>([FIRST_VERSION]);
  readonly #kekId: string;
  readonly #devSeed: Uint8Array | undefined;
  #currentVersion = FIRST_VERSION;

  constructor(options: InMemoryKeyWrapperOptions = {}) {
    this.#kekId = options.kekId ?? `urn:tokedex:in-memory-kek:${bytesToHex(randomBytes(8))}`;
    this.#devSeed = options.devSeed;
    if (this.#devSeed === undefined) this.#generations.set(FIRST_VERSION, randomBytes(KEK_BYTES));
  }

  /**
   * Key material for one generation. Seeded mode derives it as
   * `SHA-256(seed || "tokedex/in-memory-kek/vN")` and caches it, so the same
   * seed reproduces the same generations in the same order across restarts.
   */
  async #generation(version: number): Promise<Uint8Array> {
    const cached = this.#generations.get(version);
    if (cached !== undefined) return cached;
    if (!this.#versions.has(version) || this.#devSeed === undefined) {
      throw new Error(`Unknown KEK version ${version}.`);
    }
    const derived = new Uint8Array(
      await subtle().digest('SHA-256', asBufferSource(concatBytes(this.#devSeed, utf8(`tokedex/in-memory-kek/v${version}`))))
    );
    this.#generations.set(version, derived);
    return derived;
  }

  get kekId(): string {
    return this.#kekId;
  }

  get kekVersion(): number {
    return this.#currentVersion;
  }

  /** Mint the next KEK generation, keeping every older one available for unwrap. */
  rotateKek(): number {
    this.#currentVersion += 1;
    this.#versions.add(this.#currentVersion);
    if (this.#devSeed === undefined) this.#generations.set(this.#currentVersion, randomBytes(KEK_BYTES));
    return this.#currentVersion;
  }

  async generateDataKey(encryptionContext: Record<string, string>): Promise<GeneratedDataKey> {
    const context = withKekIdentity(encryptionContext, this.#kekId, this.#currentVersion);
    const dek = randomBytes(DEK_BYTES);
    const wrappedKey = await this.#wrap(dek, context, this.#currentVersion);
    return { plaintextKey: dek, wrappedKey, kekId: this.#kekId, kekVersion: this.#currentVersion };
  }

  async unwrapDataKey(wrapped: Uint8Array, encryptionContext: Record<string, string>): Promise<Uint8Array> {
    // The context is used VERBATIM (the port's contract): the caller built it
    // from what the envelope claims, so a forged kekVersion selects a generation
    // whose derived key cannot open this blob — and a forged kekId is rejected
    // outright, the way KMS refuses a blob minted by a different key.
    const claimedKekId = encryptionContext[KEK_ID_CONTEXT_KEY];
    if (claimedKekId !== this.#kekId) {
      throw new DataKeyNotAuthenticError(`Wrapped key claims KEK ${JSON.stringify(claimedKekId)}, which this wrapper does not hold.`);
    }
    const claimedVersion = Number(encryptionContext[KEK_VERSION_CONTEXT_KEY]);
    if (!this.#versions.has(claimedVersion)) {
      throw new DataKeyNotAuthenticError(`Unknown KEK version ${JSON.stringify(encryptionContext[KEK_VERSION_CONTEXT_KEY])}.`);
    }
    if (wrapped.length <= WRAP_NONCE_BYTES) throw new DataKeyNotAuthenticError('Wrapped data key is truncated.');
    const generation = await this.#generation(claimedVersion);

    const info = canonicalizeEncryptionContext(encryptionContext);
    const wrappingKey = await deriveWrappingKey(generation, info, ['decrypt']);
    const nonce = wrapped.subarray(0, WRAP_NONCE_BYTES);
    const body = wrapped.subarray(WRAP_NONCE_BYTES);
    let dek: Uint8Array;
    try {
      dek = new Uint8Array(
        await subtle().decrypt({ name: 'AES-GCM', iv: asBufferSource(nonce), additionalData: asBufferSource(info) }, wrappingKey, asBufferSource(body))
      );
    } catch (cause) {
      // Wrapped under a different context (another tenant, another binding,
      // another KEK generation) or simply corrupted — either way, not authentic.
      throw new DataKeyNotAuthenticError('Wrapped data key failed authentication under this encryption context.', { cause });
    }
    if (dek.length !== DEK_BYTES) {
      zeroize(dek);
      throw new DataKeyNotAuthenticError('Unwrapped data key has the wrong length.');
    }
    return dek;
  }

  async rewrapDataKey(
    wrapped: Uint8Array,
    sourceContext: Record<string, string>,
    baseContext: Record<string, string>
  ): Promise<RewrappedDataKey> {
    const dek = await this.unwrapDataKey(wrapped, sourceContext);
    try {
      const destinationContext = withKekIdentity(baseContext, this.#kekId, this.#currentVersion);
      const wrappedKey = await this.#wrap(dek, destinationContext, this.#currentVersion);
      return { wrappedKey, kekId: this.#kekId, kekVersion: this.#currentVersion };
    } finally {
      // A real KMS does this move inside the HSM; here the plaintext DEK is in
      // our heap for the duration, so drop it as promptly as JS allows.
      zeroize(dek);
    }
  }

  async #wrap(dek: Uint8Array, context: Record<string, string>, version: number): Promise<Uint8Array> {
    const generation = await this.#generation(version);
    const info = canonicalizeEncryptionContext(context);
    const wrappingKey = await deriveWrappingKey(generation, info, ['encrypt']);
    const nonce = randomBytes(WRAP_NONCE_BYTES);
    const body = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv: asBufferSource(nonce), additionalData: asBufferSource(info) }, wrappingKey, asBufferSource(dek)));
    return concatBytes(nonce, body);
  }
}

/**
 * One wrapping key per (KEK generation, encryption context). HKDF is the right
 * tool: the context is not secret and not uniformly random, so it belongs in
 * `info`, not in the key material. Empty salt is fine — the IKM is already 256
 * uniformly random bits.
 */
async function deriveWrappingKey(generation: Uint8Array, info: Uint8Array, usages: ReadonlyArray<KeyUsage>): Promise<CryptoKey> {
  const ikm = await subtle().importKey('raw', asBufferSource(generation), 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: asBufferSource(info) },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    [...usages]
  );
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}
