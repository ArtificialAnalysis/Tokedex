// KEK custody in a LOCAL FILE — the zero-config OSS default.
//
// WHY THIS EXISTS. Virtual keys already need no key-management service: they are
// verifier-stored under a local `verifier-root.key`. Only BYOK provider keys need
// a reversible envelope, so only they need something to hold a KEK — and until
// this file there were exactly two holders: AWS KMS (needs an account, a key, and
// IAM) and `InMemoryKeyWrapper` (whose own header says NOT FOR PRODUCTION,
// because every stored envelope becomes undecryptable the moment the process
// restarts). A self-hoster who wanted BYOK to survive a restart therefore had to
// bring a KMS. That was an unintended adoption tax; this closes it.
//
// ────────────────────────────────────────────────────────────────────────────
// THREAT MODEL — STATED, NOT IMPLIED. THIS IS THE LOAD-BEARING PART OF THE FILE.
//
// The KEK is 32 random bytes sitting in a `0600` file inside a `0700` directory,
// beside the database whose rows it opens. So:
//
//   IT DEFENDS AGAINST — and these are most real breaches:
//     · a stolen or dumped database (`.sql`, a `d1 export`, a pilfered `.db`)
//     · a leaked backup or a volume/disk snapshot restored elsewhere
//     · a config file, a row, or an envelope pasted into an issue or a chat
//     · credentials that reach logs, traces, or an error body
//     · anyone who reaches the storage layer WITHOUT reaching the filesystem
//       (SQL injection, an over-broad read replica, a misconfigured bucket)
//
//   IT DOES NOT DEFEND AGAINST:
//     · an attacker who can read the filesystem as the user running the gateway.
//       If they can read the DB, they can read the key file next to it. There is
//       no HSM here, no second factor, and no way to pretend otherwise.
//     · a root-level compromise, a stolen laptop with an unencrypted disk, or a
//       process memory dump.
//
// That is a real, useful tier — the majority of credential disclosures are a
// copied database, not a filesystem foothold — and it is only honest BECAUSE it
// is labelled. Shipping it while saying "encrypted at rest" full stop would not
// be. `passphrase` (key never on disk), `keychain` (OS-guarded), and `kms` (key
// never leaves the HSM) are the tiers above it; the resolved tier is printed at
// startup so an operator always knows which one they are on.
// ────────────────────────────────────────────────────────────────────────────
//
// CUSTODY SHAPE — COPIED DELIBERATELY FROM `gateway/src/auth/verifier-root.ts`:
// 32 random bytes, hex, `0600` file in a `0700` dir, load-or-create on first use,
// and NO EPHEMERAL FALLBACK. A KEK file that cannot be established — unwritable
// directory, unreadable file, malformed contents — is a HARD ERROR. The reason is
// the same one recorded there and sharper here: a per-process fallback KEK means
// every envelope written during that window is sealed under a key that ceases to
// exist at shutdown, and every envelope written before it stops opening. The
// install would look healthy while destroying credentials. Refusing to start is
// the loud, correct failure.
//
// A malformed file is NEVER overwritten, for the same reason `verifier-root.key`
// is not: whatever is in there may be the only thing that can open the stored
// rows. Stop and let a human look.
//
// ONE DIFFERENCE FROM THE VERIFIER ROOT: this key rotates. The file holds a map
// of GENERATIONS and every past generation is retained for unwrap, mirroring
// `InMemoryKeyWrapper.rotateKek()` and a real KMS keeping old backing keys for
// Decrypt — that retention is what lets a not-yet-rewrapped row keep opening
// while a rotation walk is halfway through.

import { randomBytes as nodeRandomBytes } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { durablePublishSync, restrictSecretPath, withExclusiveFileLock, type PublishMode } from './durable-publish.js';

import {
  canonicalizeEncryptionContext,
  withKekIdentity,
  DataKeyNotAuthenticError,
  DEK_BYTES,
  KEK_ID_CONTEXT_KEY,
  KEK_VERSION_CONTEXT_KEY,
  type GeneratedDataKey,
  type KeyWrapper,
  type RewrappedDataKey,
} from '@tokedex/credential-envelope';

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const KEK_BYTES = 32;
const WRAP_NONCE_BYTES = 12;
const FIRST_VERSION = 1;
const HEX_32_BYTES = /^[0-9a-f]{64}$/;

/** Default file name inside the custody directory. */
export const KEK_FILE_NAME = 'credential-kek.json';

/**
 * Suffix of the sentinel that serialises rotation. It lives beside
 * the KEK so the lock and the thing it guards share a directory and a filesystem
 * — a lock on a different volume is not a lock. It holds no data.
 */
const ROTATION_LOCK_SUFFIX = '.rotate-lock';

/**
 * Format tag written into the file and checked on load.
 *
 * It is a version, not decoration: the generation map is on-disk key material
 * whose layout can never change silently. A future v2 must be recognised and
 * either migrated deliberately or refused — not misread as a v1 and used to
 * derive the wrong wrapping keys.
 */
export const KEK_FILE_FORMAT = 'tokedex/credential-envelope/file-kek/v1';

/**
 * Custody could not be established. ALWAYS fatal — see the header: there is no
 * degraded mode, because every degraded mode loses credentials.
 */
export class FileKekUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(
      `${message} The local-file KEK is required to seal or open any BYOK credential; ` +
        `refusing to continue rather than fall back to a per-process key that would ` +
        `orphan every envelope written under it.`,
      options
    );
    this.name = 'FileKekUnavailableError';
  }
}

export interface FileKeyWrapperOptions {
  /** Directory holding the KEK file. Created `0700` if absent. */
  readonly dir: string;
  /** File name inside `dir`. Defaults to `credential-kek.json`. */
  readonly fileName?: string;
  /**
   * Identity stamped into the file WHEN IT IS FIRST CREATED, and from then on
   * read back from it rather than re-derived. It is written into every envelope
   * and into every encryption context, so it has to keep meaning the same key
   * forever — the same rule as an AWS key ARN. Omitted, a random one is minted.
   */
  readonly kekId?: string;
}

interface KekFileContents {
  readonly format: string;
  readonly kekId: string;
  readonly currentVersion: number;
  /** Version number (as a decimal string key) → 32 bytes of hex. */
  readonly generations: Readonly<Record<string, string>>;
}

export class FileKeyWrapper implements KeyWrapper {
  readonly #path: string;
  readonly #kekId: string;
  readonly #generations = new Map<number, Uint8Array>();
  #currentVersion: number;

  /**
   * Load-or-create, EAGERLY. Custody problems surface when the wrapper is built
   * — at control-plane startup — rather than on the first credential write, when
   * the operator is furthest from the cause and a request is already in flight.
   */
  constructor(options: FileKeyWrapperOptions) {
    this.#path = join(options.dir, options.fileName ?? KEK_FILE_NAME);
    const contents = loadOrCreate(options.dir, this.#path, options.kekId);
    this.#kekId = contents.kekId;
    this.#currentVersion = contents.currentVersion;
    for (const [version, hex] of Object.entries(contents.generations)) {
      this.#generations.set(Number(version), hexToBytes(hex));
    }
  }

  /** Where custody actually lives — for the startup line and for error text. */
  get path(): string {
    return this.#path;
  }

  get kekId(): string {
    return this.#kekId;
  }

  get kekVersion(): number {
    return this.#currentVersion;
  }

  /** Every generation this wrapper can still unwrap under, ascending. */
  get kekVersions(): ReadonlyArray<number> {
    return [...this.#generations.keys()].sort((left, right) => left - right);
  }

  /**
   * Mint the next generation and persist it, KEEPING every older one.
   *
   * Persisted before it is used, and published through a synced temp file (see
   * `publish`), so a crash mid-rotation leaves either the old file or the new
   * one — never a truncated file that has lost the generation the stored rows
   * were sealed under. Losing a generation is unrecoverable data loss, not an
   * inconvenience.
   *
   * ── NEVER WRITE A MAP COMPUTED FROM THIS PROCESS'S VIEW. ───────
   *
   * The atomic publish above makes each write whole; it does NOT make the
   * read-modify-write whole. This wrapper's `#generations` is a snapshot taken
   * when it was constructed, and a second holder of the same file — another
   * gateway process, a CLI verb, a rotation walk — may have rotated since. Both
   * would compute the same "next" version from the same stale N, both would
   * publish a well-formed file, and the second `rename` would DELETE the first's
   * key material. Every row sealed under it becomes permanently undecryptable.
   *
   * So the whole sequence runs under a cross-process lock (see
   * `withExclusiveFileLock` for why an O_EXCL sentinel and not a timeout-broken
   * one), and inside it the ON-DISK file is re-read and treated as the truth:
   *   1. RELOAD — whatever is there now, not what we remember.
   *   2. MERGE — the union of disk and this process's set, so a generation that
   *      only we hold (an earlier crash between our publish and someone else's)
   *      is restored rather than dropped.
   *   3. ADVANCE past the HIGHEST version in the merged set, not past ours, so
   *      the number we mint cannot already be in use.
   *   4. PUBLISH atomically, then adopt the merge into memory.
   *
   * There is no retry loop and no CAS: the lock makes the read-modify-write
   * exclusive, so there is no concurrent change left to detect.
   */
  rotateKek(): number {
    return withExclusiveFileLock(`${this.#path}${ROTATION_LOCK_SUFFIX}`, () => {
      const onDisk = parseKekFile(readFileSyncOrThrow(this.#path), this.#path);
      if (onDisk.kekId !== this.#kekId) {
        // Custody was REPLACED underneath us — a restored backup, a different
        // install's file copied in. Rotating would staple a generation onto a key
        // whose identity our envelopes do not name. Stop and let a human look.
        throw new FileKekUnavailableError(
          `The KEK file ${this.#path} now holds a different key identity than the one this process loaded, ` +
            `so its generations are not ours to extend.`
        );
      }

      const merged = new Map<number, Uint8Array>();
      // Disk first, and disk WINS a collision: it is what every other holder is
      // reading. A collision can only arise from a pre-fix orphaning, where one
      // of the two is already lost; preferring the shared view keeps the file
      // consistent with what other processes have, and our own copy stays
      // openable in `#generations` for this process's lifetime.
      for (const [version, hex] of Object.entries(onDisk.generations)) merged.set(Number(version), hexToBytes(hex));
      for (const [version, bytes] of this.#generations) if (!merged.has(version)) merged.set(version, bytes);

      const next = Math.max(...merged.keys()) + 1;
      const material = randomKekBytes();
      merged.set(next, material);

      const generations: Record<string, string> = {};
      for (const [version, bytes] of [...merged].sort(([left], [right]) => left - right)) generations[String(version)] = bytesToHex(bytes);
      writeAtomically(this.#path, { format: KEK_FILE_FORMAT, kekId: this.#kekId, currentVersion: next, generations });

      this.#generations.clear();
      for (const [version, bytes] of merged) this.#generations.set(version, bytes);
      this.#currentVersion = next;
      return next;
    });
  }

  async generateDataKey(encryptionContext: Record<string, string>): Promise<GeneratedDataKey> {
    const context = withKekIdentity(encryptionContext, this.#kekId, this.#currentVersion);
    const dek = randomDekBytes();
    const wrappedKey = await this.#wrap(dek, context, this.#currentVersion);
    return { plaintextKey: dek, wrappedKey, kekId: this.#kekId, kekVersion: this.#currentVersion };
  }

  async unwrapDataKey(wrapped: Uint8Array, encryptionContext: Record<string, string>): Promise<Uint8Array> {
    // The context is used VERBATIM — the port's contract. The caller built it
    // from what the envelope CLAIMS, so a forged kekVersion selects a generation
    // whose derived key cannot open this blob, and a forged kekId is refused
    // outright the way KMS refuses a blob minted under a different key.
    const claimedKekId = encryptionContext[KEK_ID_CONTEXT_KEY];
    if (claimedKekId !== this.#kekId) {
      throw new DataKeyNotAuthenticError(`Wrapped key claims KEK ${JSON.stringify(claimedKekId)}, which this wrapper does not hold.`);
    }
    const claimedVersion = Number(encryptionContext[KEK_VERSION_CONTEXT_KEY]);
    const generation = this.#generations.get(claimedVersion);
    if (generation === undefined) {
      throw new DataKeyNotAuthenticError(`Unknown KEK version ${JSON.stringify(encryptionContext[KEK_VERSION_CONTEXT_KEY])}.`);
    }
    if (wrapped.length <= WRAP_NONCE_BYTES) throw new DataKeyNotAuthenticError('Wrapped data key is truncated.');

    const info = canonicalizeEncryptionContext(encryptionContext);
    const wrappingKey = await deriveWrappingKey(generation, info, ['decrypt']);
    const nonce = wrapped.subarray(0, WRAP_NONCE_BYTES);
    const body = wrapped.subarray(WRAP_NONCE_BYTES);
    let dek: Uint8Array;
    try {
      dek = new Uint8Array(
        await subtle().decrypt(
          { name: 'AES-GCM', iv: asBufferSource(nonce), additionalData: asBufferSource(info) },
          wrappingKey,
          asBufferSource(body)
        )
      );
    } catch (cause) {
      // Wrapped under a different context (another tenant, another binding,
      // another generation) or simply corrupted — either way, not authentic.
      throw new DataKeyNotAuthenticError('Wrapped data key failed authentication under this encryption context.', { cause });
    }
    if (dek.length !== DEK_BYTES) {
      dek.fill(0);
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
      // A real KMS does this move inside the HSM. Here the plaintext DEK is in
      // our heap for the duration, so drop it as promptly as JS allows.
      dek.fill(0);
    }
  }

  async #wrap(dek: Uint8Array, context: Record<string, string>, version: number): Promise<Uint8Array> {
    const generation = this.#generations.get(version);
    if (generation === undefined) throw new FileKekUnavailableError(`KEK generation ${version} is not loaded from ${this.#path}.`);
    const info = canonicalizeEncryptionContext(context);
    const wrappingKey = await deriveWrappingKey(generation, info, ['encrypt']);
    const nonce = new Uint8Array(nodeRandomBytes(WRAP_NONCE_BYTES));
    const body = new Uint8Array(
      await subtle().encrypt({ name: 'AES-GCM', iv: asBufferSource(nonce), additionalData: asBufferSource(info) }, wrappingKey, asBufferSource(dek))
    );
    const out = new Uint8Array(nonce.length + body.length);
    out.set(nonce, 0);
    out.set(body, nonce.length);
    return out;
  }
}

// --- custody -----------------------------------------------------------------

function loadOrCreate(dir: string, path: string, kekId: string | undefined): KekFileContents {
  try {
    mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  } catch (error) {
    throw new FileKekUnavailableError(`Could not create the KEK directory ${dir}.`, { cause: error });
  }

  // The directory's mode is checked whether or not it already existed:
  // `mkdirSync(.., { recursive: true, mode })` does NOT apply `mode` to a
  // directory that is already there, and is subject to the umask when it does
  // create one. See `restrictSecretPath`.
  restrictCustodyPath(dir, DIR_MODE);

  let raw: string | undefined;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    // ENOENT is the only tolerated read failure — it means "first run". EACCES,
    // EISDIR, EIO and friends mean custody exists and we cannot reach it, which
    // is exactly the case that must NOT quietly mint a second KEK on top of it.
    if (!isNotFound(error)) throw new FileKekUnavailableError(`Could not read the KEK file ${path}.`, { cause: error });
  }

  if (raw !== undefined) {
    // AFTER the read, deliberately: tightening first would turn a deliberately
    // unreadable (`0000`) file into a readable one, silently repairing the very
    // state the "custody exists and we cannot reach it" arm above must report.
    restrictCustodyPath(path, FILE_MODE);
    return parseKekFile(raw, path);
  }

  const created: KekFileContents = {
    format: KEK_FILE_FORMAT,
    kekId: kekId ?? `urn:tokedex:file-kek:${bytesToHex(new Uint8Array(nodeRandomBytes(8)))}`,
    currentVersion: FIRST_VERSION,
    generations: { [String(FIRST_VERSION)]: bytesToHex(randomKekBytes()) },
  };
  try {
    publish(path, serialize(created), 'no-clobber');
  } catch (error) {
    if (isAlreadyExists(error)) {
      // Lost the creation race — adopt the winner's key rather than its loser's.
      // The winner's file is COMPLETE by construction (see `publish`), so this
      // read cannot observe a half-written one.
      return parseKekFile(readFileSyncOrThrow(path), path);
    }
    throw new FileKekUnavailableError(`Could not write the KEK file ${path}.`, { cause: error });
  }
  return created;
}

/**
 * Verify-and-tighten a custody path, re-raising as the hard custody error this
 * package promises. `restrictSecretPath` is the shared implementation (the
 * verifier root uses it too); this only decides which error an operator sees.
 */
function restrictCustodyPath(path: string, allowed: number): void {
  try {
    restrictSecretPath(path, allowed);
  } catch (error) {
    throw new FileKekUnavailableError(`Could not restrict permissions on ${path}.`, { cause: error });
  }
}

function readFileSyncOrThrow(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    throw new FileKekUnavailableError(`Could not read the KEK file ${path}.`, { cause: error });
  }
}

/**
 * Strict validation. Every rejection below is a file we refuse to guess about,
 * because guessing means deriving a wrapping key from something other than the
 * bytes the stored rows were sealed under — which fails later, in the dark, as
 * "your credentials are corrupt" instead of here as "your KEK file is wrong".
 */
function parseKekFile(raw: string, path: string): KekFileContents {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new FileKekUnavailableError(`The KEK file ${path} is not valid JSON. It was NOT overwritten — it may be the only key that opens the stored credentials.`, {
      cause: error,
    });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new FileKekUnavailableError(`The KEK file ${path} does not contain a JSON object.`);
  }
  const candidate = parsed as Record<string, unknown>;
  if (candidate['format'] !== KEK_FILE_FORMAT) {
    throw new FileKekUnavailableError(`The KEK file ${path} has format ${JSON.stringify(candidate['format'])}, expected ${JSON.stringify(KEK_FILE_FORMAT)}.`);
  }
  const kekId = candidate['kekId'];
  if (typeof kekId !== 'string' || kekId.trim() === '') {
    throw new FileKekUnavailableError(`The KEK file ${path} has no usable "kekId".`);
  }
  const currentVersion = candidate['currentVersion'];
  if (typeof currentVersion !== 'number' || !Number.isSafeInteger(currentVersion) || currentVersion < FIRST_VERSION) {
    throw new FileKekUnavailableError(`The KEK file ${path} has a malformed "currentVersion".`);
  }
  const generations = candidate['generations'];
  if (typeof generations !== 'object' || generations === null || Array.isArray(generations)) {
    throw new FileKekUnavailableError(`The KEK file ${path} has no "generations" map.`);
  }
  const entries = Object.entries(generations as Record<string, unknown>);
  if (entries.length === 0) throw new FileKekUnavailableError(`The KEK file ${path} holds no KEK generations.`);
  const validated: Record<string, string> = {};
  for (const [version, material] of entries) {
    if (!/^[1-9][0-9]*$/.test(version)) {
      throw new FileKekUnavailableError(`The KEK file ${path} has a non-numeric generation key ${JSON.stringify(version)}.`);
    }
    // Never echo the value: it is key material. The version is enough to locate it.
    if (typeof material !== 'string' || !HEX_32_BYTES.test(material)) {
      throw new FileKekUnavailableError(`Generation ${version} in the KEK file ${path} is not a 256-bit hex key.`);
    }
    validated[version] = material;
  }
  if (validated[String(currentVersion)] === undefined) {
    throw new FileKekUnavailableError(`The KEK file ${path} names current generation ${currentVersion}, which it does not contain.`);
  }
  return { format: KEK_FILE_FORMAT, kekId, currentVersion, generations: validated };
}

function serialize(contents: KekFileContents): string {
  return `${JSON.stringify(contents, null, 2)}\n`;
}

// The KEK publishes through the shared atomic+durable writer, so
// the verifier root, the config store, and this file all use ONE implementation
// of the temp-file → fsync → atomic-link/rename → dir-fsync sequence rather than a
// hand-copied durability routine per site. `no-clobber` links (fails EEXIST on a
// creation race so two boots cannot publish different KEKs); `replace` renames a
// file whose old contents the caller has already read (rotation). The full
// rationale — why first-run creation is not `writeFileSync(.., { flag: 'wx' })` —
// lives in `durable-publish.ts`.
function publish(path: string, contents: string, mode: PublishMode): void {
  durablePublishSync(path, contents, { mode, fileMode: FILE_MODE });
}

/**
 * Replace the KEK file atomically. A truncated rewrite during rotation would
 * drop the generations the existing rows were sealed under, which is permanent
 * credential loss.
 */
function writeAtomically(path: string, contents: KekFileContents): void {
  try {
    publish(path, serialize(contents), 'replace');
  } catch (error) {
    throw new FileKekUnavailableError(`Could not rotate the KEK file ${path}.`, { cause: error });
  }
}

// --- crypto ------------------------------------------------------------------
//
// Byte-for-byte the scheme `InMemoryKeyWrapper` uses, and deliberately so: that
// wrapper is the reference for the two properties the security rests on
// (encryption context is BINDING; rotation RETAINS old generations), and the
// transplant battery in this package's tests re-proves both here. The context is
// bound twice — through HKDF `info` AND as AES-GCM additional data — so a
// mismatch is unambiguous rather than merely likely.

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

function subtle(): SubtleCrypto {
  const candidate = (globalThis as { crypto?: Crypto }).crypto;
  if (candidate === undefined || candidate.subtle === undefined) {
    throw new FileKekUnavailableError('WebCrypto (globalThis.crypto.subtle) is unavailable.');
  }
  return candidate.subtle;
}

function asBufferSource(bytes: Uint8Array): BufferSource {
  return bytes as unknown as BufferSource;
}

function randomKekBytes(): Uint8Array {
  return new Uint8Array(nodeRandomBytes(KEK_BYTES));
}

function randomDekBytes(): Uint8Array {
  return new Uint8Array(nodeRandomBytes(DEK_BYTES));
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let index = 0; index < out.length; index += 1) out[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return out;
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ENOENT';
}

function isAlreadyExists(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'EEXIST';
}
