// The password PEPPER: an HMAC key every password is keyed with before it is
// hashed, so a copy of the access store alone (a backup, a replica's disk) is
// not enough to test guesses against its hashes.
//
// It is its OWN file, `password-pepper.key`, beside the verifier root and
// never derived from it. The verifier root decides whether a bearer token is
// accepted; the pepper protects passwords. Deriving one from the other would
// tie them together, so rotating the root after a token-verifier leak would
// silently destroy every password on an install with no mail server to
// recover through. Same custody as the root: 32
// random bytes, hex, `0600` in a `0700` directory, load-or-create, and a hard
// error rather than an ephemeral fallback, because a pepper that changes at
// restart turns every password into a wrong one.
//
// It is VERSIONED. Each line of the file is `<version>:<64 hex>`; the highest
// version peppers new hashes, and every version listed still verifies the
// hashes made under it (the PHC string records which, as `v=`). Rotating is
// adding a line: each user moves to the new version at their next sign-in,
// and an old line is removed once nobody's hash names it.
//
// The access store remembers which key each version is (`pepper-binding.ts`),
// so a pepper lost for good is replaced under a NEW version: once the store
// holds a password, a different key under a recorded version refuses the boot.
//
// `TOKEDEX_PASSWORD_PEPPER` supplies the same thing explicitly (a bare hex
// key is version 1, or the file's `<version>:<hex>` lines separated by commas),
// for replicas that must agree and for tests that stay off the disk.

import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GatewayError, type EnvSource } from '@tokedex/engine';
import { durablePublishSync, restrictSecretPath } from '@tokedex/credential-envelope-file';
import { defaultVerifierRootDir } from '../../auth/verifier-root.js';
import { describeError } from '../contract/http.js';

export const PASSWORD_PEPPER_ENV = 'TOKEDEX_PASSWORD_PEPPER';
export const PASSWORD_PEPPER_FILE = 'password-pepper.key';

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const KEY_PATTERN = /^[0-9a-f]{64}$/;
const MAX_VERSION = 9999;

export interface PepperRing {
  /** The version new hashes are made under. */
  readonly current: number;
  /** Every version that still verifies, ascending. */
  readonly versions: readonly number[];
  /** Where it was read from, for messages: the variable's name or the file's path. */
  readonly source: string;
  key(version: number): Buffer | undefined;
}

function unavailable(message: string, cause?: unknown): GatewayError {
  const said = cause === undefined ? message : `${message.replace(/\.$/, '')}: ${describeError(cause)}.`;
  const error = new GatewayError(
    'Configuration',
    `${said} The password pepper keys every stored password; refusing to continue rather than make every password wrong. Set ${PASSWORD_PEPPER_ENV} to supply it explicitly.`,
  );
  if (cause !== undefined) (error as { cause?: unknown }).cause = cause;
  return error;
}

/** Parse `<version>:<hex>` entries (or one bare hex key, version 1). Never echoes key material. */
export function parsePepperRing(raw: string, source: string): PepperRing {
  const text = raw.trim();
  const keys = new Map<number, Buffer>();
  if (KEY_PATTERN.test(text)) {
    keys.set(1, Buffer.from(text, 'hex'));
  } else {
    const entries = text.split(/[\n,]/).map((entry) => entry.trim()).filter((entry) => entry !== '');
    for (const [index, entry] of entries.entries()) {
      const match = /^(\d{1,4}):([0-9a-f]{64})$/.exec(entry);
      const version = match === null ? Number.NaN : Number(match[1]);
      if (match === null || !Number.isInteger(version) || version < 1 || version > MAX_VERSION) {
        throw unavailable(`${source} entry ${index + 1} is not <version>:<64 lower-case hex characters>.`);
      }
      if (keys.has(version)) throw unavailable(`${source} lists pepper version ${version} twice.`);
      keys.set(version, Buffer.from(match[2]!, 'hex'));
    }
  }
  if (keys.size === 0) throw unavailable(`${source} holds no pepper.`);
  const versions = [...keys.keys()].sort((a, b) => a - b);
  return { current: versions[versions.length - 1]!, versions, source, key: (version) => keys.get(version) };
}

function restrict(path: string, mode: number): void {
  try {
    restrictSecretPath(path, mode);
  } catch (error) {
    throw unavailable(`Could not restrict permissions on ${path}.`, error);
  }
}

/**
 * Load-or-create the pepper file in `dir`. With `create: false` (the store
 * already holds passwords) a missing file is a boot error: a new pepper would
 * turn every stored password into a wrong one, silently, which is exactly
 * what a container recreated without its pepper would otherwise do.
 */
export function ensurePepperIn(dir: string, create = true): PepperRing {
  try {
    mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  } catch (error) {
    throw unavailable(`Could not create ${dir}.`, error);
  }
  restrict(dir, DIR_MODE);
  const path = join(dir, PASSWORD_PEPPER_FILE);
  let existing: string | undefined;
  try {
    existing = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') throw unavailable(`Could not read ${path}.`, error);
  }
  if (existing !== undefined && existing.trim() !== '') {
    // After the read, as for the verifier root: an unreadable file is a
    // custody failure to report, not a mode to repair.
    restrict(path, FILE_MODE);
    return parsePepperRing(existing, path);
  }
  if (!create) {
    throw new GatewayError(
      'Configuration',
      `${path} does not exist, but the access store holds passwords made under a pepper; a new one would make every one of them wrong. ` +
        `Restore ${PASSWORD_PEPPER_FILE} to that directory (from the volume or backup it was on), or set ${PASSWORD_PEPPER_ENV} to the pepper the passwords were made with. ` +
        `If it is lost for good, set ${PASSWORD_PEPPER_ENV} to a new pepper under a new version, above every one it had: 2:<64 hex characters> (openssl rand -hex 32) if it was never rotated. ` +
        `A new pepper under version 1 is refused while the access store remembers the lost one. Every password then stops working, and each person needs a reset link from the master key's session.`,
    );
  }
  const created = `1:${randomBytes(32).toString('hex')}\n`;
  try {
    durablePublishSync(path, created, { mode: 'no-clobber', fileMode: FILE_MODE });
  } catch (error) {
    if ((error as { code?: string }).code === 'EEXIST') return parsePepperRing(readFileSync(path, 'utf8'), path);
    throw unavailable(`Could not write ${path}.`, error);
  }
  return parsePepperRing(created, path);
}

/**
 * The pepper for this env: the explicit override, or the file beside the
 * verifier root, created only when `create` allows (see `ensurePepperIn`).
 */
export function passwordPepper(env: EnvSource, options: { readonly create?: boolean } = {}): PepperRing {
  const override = env[PASSWORD_PEPPER_ENV];
  if (override !== undefined && override.trim() !== '') return parsePepperRing(override, PASSWORD_PEPPER_ENV);
  return ensurePepperIn(defaultVerifierRootDir(env), options.create ?? true);
}
