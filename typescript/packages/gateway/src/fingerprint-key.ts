// The install-local HMAC fingerprint key.
//
// WHY THIS EXISTS. Telemetry records the calling key's "label and hash (never
// the raw key)" and the redaction contract additionally
// forbids "an unsalted token hash". A bare `sha256(secret)` prefix satisfies the
// first rule and violates the second: it is OFFLINE VERIFIABLE. Anyone holding a
// telemetry export plus a candidate key can confirm the match locally, and two
// exports from different installs correlate on the same value. So every
// fingerprint runs through HMAC-SHA256 under a random key that never leaves the
// host — same secret, same install ⇒ same fingerprint; same secret, different
// install ⇒ unrelated fingerprints; no fingerprint is checkable without the key.
//
// ONE KEY PER INSTALL. This is deliberately the SAME `fingerprint.key` file the
// control-event journal already keeps beside the config store
// (`control-plane/journal/control-event-journal.ts`, which now loads it through
// `ensureFingerprintKeyIn` here). Whichever subsystem starts first creates it;
// the other reads it. There is no second key file and no second custody story.
//
// CUSTODY. 32 random bytes, hex, in a `0600` file inside a `0700` directory —
// the journal's original custody pattern, unchanged.

import { createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { defaultStorePath } from './config/store-path.js';

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

export const FINGERPRINT_KEY_FILE = 'fingerprint.key';

// Explicit key material. Set this to pin one fingerprint namespace across a
// fleet of replicas (so the same virtual key fingerprints identically on every
// node) — or, in tests, to keep the suite off the real state directory.
export const FINGERPRINT_KEY_ENV = 'TOKEDEX_FINGERPRINT_KEY';

// Where the journal keeps its key. Same override the mutation coordinator honors,
// so pointing the journal elsewhere moves the shared key with it.
const JOURNAL_DIR_ENV = 'TOKEDEX_CONTROL_JOURNAL_DIR';

/**
 * Load-or-create the install-local HMAC key in `dir`, returning it as hex.
 * Idempotent and safe to call from either subsystem in either order: the first
 * caller writes the key, every later caller reads the same bytes back.
 */
export function ensureFingerprintKeyIn(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  const path = join(dir, FINGERPRINT_KEY_FILE);
  try {
    const existing = readFileSync(path, 'utf8').trim();
    if (existing !== '') return existing;
  } catch {
    // Not there yet — fall through and create it.
  }
  const created = randomBytes(32).toString('hex');
  writeFileSync(path, created, { mode: FILE_MODE });
  return created;
}

/** The default install state directory for the shared key: `<configDir>/events`. */
export function defaultFingerprintKeyDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const override = env[JOURNAL_DIR_ENV];
  if (override !== undefined && override !== '') return override;
  return join(dirname(defaultStorePath()), 'events');
}

let cachedKey: string | undefined;
let warnedEphemeral = false;

/**
 * The process-wide install fingerprint key: the `TOKEDEX_FINGERPRINT_KEY`
 * override if set, else the shared `fingerprint.key` file.
 *
 * If the state directory is unwritable (read-only rootfs, no `$HOME`) we fall
 * back to a RANDOM PER-PROCESS key — never to an unkeyed digest. Fingerprints
 * then stop being stable across restarts, which is a usability loss; emitting an
 * offline-verifiable hash of a live API key would be a security loss.
 */
export function installFingerprintKey(env: Readonly<Record<string, string | undefined>> = process.env): string {
  if (cachedKey !== undefined) return cachedKey;
  const override = env[FINGERPRINT_KEY_ENV];
  if (override !== undefined && override.trim() !== '') {
    cachedKey = override.trim();
    return cachedKey;
  }
  try {
    cachedKey = ensureFingerprintKeyIn(defaultFingerprintKeyDir(env));
  } catch (error) {
    if (!warnedEphemeral) {
      warnedEphemeral = true;
      console.warn(
        `[tokedex] could not persist ${FINGERPRINT_KEY_FILE}; using a per-process fingerprint key ` +
          `(telemetry key hashes will not be stable across restarts). Set ${FINGERPRINT_KEY_ENV} to pin one.`,
        error
      );
    }
    cachedKey = randomBytes(32).toString('hex');
  }
  return cachedKey;
}

/**
 * Keyed, non-reversible fingerprint of `value`, hex, truncated to `bytes` bytes
 * (`bytes * 2` hex chars). Truncation is fine here: the HMAC key — not the
 * output length — is what makes the value unverifiable offline.
 */
export function fingerprintWithInstallKey(value: string, bytes?: number): string {
  const hex = createHmac('sha256', installFingerprintKey()).update(value).digest('hex');
  return bytes === undefined ? hex : hex.slice(0, bytes * 2);
}

/** Test hook: drop the cached key so the next call re-resolves from the environment. */
export function resetInstallFingerprintKeyForTests(): void {
  cachedKey = undefined;
  warnedEphemeral = false;
}
