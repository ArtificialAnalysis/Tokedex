import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { durablePublishSync, restrictSecretPath, withExclusiveFileLock } from '@tokedex/credential-envelope-file';
import { GatewayError } from '@tokedex/engine';
import { verifyMasterKey } from '../auth/master-key.js';
import { ensureVerifierRootIn, VERIFIER_ROOT_DIR_ENV, VERIFIER_ROOT_ENV, VERIFIER_ROOT_FILE } from '../auth/verifier-root.js';
import { defaultStorePath } from '../config/store-path.js';
import { ensureFingerprintKeyIn, FINGERPRINT_KEY_ENV, FINGERPRINT_KEY_FILE } from '../fingerprint-key.js';
import { assertSuppliedMasterKeyShape, MASTER_KEY_ENV, resolveBootstrapMasterKey, type Env } from './master-key-provisioning.js';

export const GATEWAY_STATE_DIR_ENV = 'TOKEDEX_STATE_DIR';
export const MASTER_KEY_FILE = 'master-key';

/** Resolve the directory shared by local gateway state and its saved master key. */
export function resolveGatewayStateDirectory(env: Env = process.env): string {
  const directory = env[GATEWAY_STATE_DIR_ENV]?.trim() || dirname(defaultStorePath());
  if (!isAbsolute(directory)) throw new GatewayError('Configuration', `${GATEWAY_STATE_DIR_ENV} must be an absolute path.`);
  return directory;
}

/** Resolve state-key locations without opening or creating any state. */
export function configureGatewayStatePaths(env: Record<string, string | undefined>, stateDirectory = resolveGatewayStateDirectory(env)): void {
  if (!isAbsolute(stateDirectory)) throw new GatewayError('Configuration', `${GATEWAY_STATE_DIR_ENV} must be an absolute path.`);
  if (!env.TOKEDEX_CONTROL_JOURNAL_DIR?.trim()) env.TOKEDEX_CONTROL_JOURNAL_DIR = join(stateDirectory, 'events');
  if (!env[VERIFIER_ROOT_DIR_ENV]?.trim()) env[VERIFIER_ROOT_DIR_ENV] = join(stateDirectory, 'auth');
  if (!env.TOKEDEX_DATABASE_URL?.trim() && !env.TOKEDEX_KEK_DIR?.trim()) env.TOKEDEX_KEK_DIR = join(stateDirectory, 'auth');
}

/** How the state directory is tightened. The defaults act on the real filesystem and process. */
export interface StateDirectoryAccess {
  /** Verify and tighten a path's mode; `restrictSecretPath` when omitted. */
  readonly restrict?: (path: string, allowed: number) => void;
  /** The user id that owns a path. */
  readonly owner?: (path: string) => number;
  /** This process's effective user id, or undefined where the platform has none. */
  readonly effectiveUser?: () => number | undefined;
  /** Where an accepted directory is reported; `console.warn` when omitted. */
  readonly warn?: (message: string) => void;
}

const reportedStateDirectories = new Set<string>();

/**
 * Make the state directory owner-only, or accept one that belongs to another user.
 *
 * Only a directory's owner may change its mode. The root of a mounted volume
 * often belongs to root: a Kubernetes claim keeps a root-owned root whether or
 * not the kubelet applies `fsGroup`, and so does a bind-mounted host directory.
 * Refusing to start there protects nothing, because the secrets do not depend
 * on this directory's mode. The saved master key is a 0600 file, and the
 * verifier root, key-encryption key and fingerprint key live in 0700
 * directories the gateway creates. Each of those is still tightened or refused
 * on every open, which also refuses one that another user planted: this process
 * cannot tighten a path it does not own, and cannot read an owner-only one.
 *
 * A directory this process owns is still tightened, and still refused when its
 * mode cannot be tightened. What a directory owned by someone else gives up is
 * hiding its file names, and keeping another local user who can write to it
 * from removing or renaming its entries. Inside a container that mounts the
 * volume alone there is no such user.
 */
function restrictStateDirectory(directory: string, access: StateDirectoryAccess = {}): void {
  try {
    (access.restrict ?? restrictSecretPath)(directory, 0o700);
    return;
  } catch (error) {
    if (!isNotPermitted(error)) throw error;
    const user = (access.effectiveUser ?? (() => process.geteuid?.()))();
    const owner = (access.owner ?? ((path: string) => statSync(path).uid))(directory);
    if (user === undefined || owner === user) throw error;
    if (reportedStateDirectories.has(directory)) return;
    reportedStateDirectories.add(directory);
    (access.warn ?? ((message: string) => console.warn(message)))(
      `[tokedex] The state directory ${directory} belongs to user ${owner}, so the gateway (user ${user}) cannot make it owner-only. ` +
      'Starting anyway: the secrets inside stay owner-only, as 0600 files and 0700 directories that the gateway checks on every start. ' +
      `To make the directory itself private, change its owner to user ${user}.`);
  }
}

function isNotPermitted(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'EPERM';
}

/** Set state-key locations and load shared keys before opening the gateway backends. */
export function prepareGatewayStateKeys(
  env: Record<string, string | undefined>,
  stateDirectory = resolveGatewayStateDirectory(env),
  access: StateDirectoryAccess = {},
): void {
  configureGatewayStatePaths(env, stateDirectory);
  if (!env.TOKEDEX_DATABASE_URL?.trim()) return;
  mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
  restrictStateDirectory(stateDirectory, access);
  const fingerprintDirectory = env.TOKEDEX_CONTROL_JOURNAL_DIR?.trim() || join(stateDirectory, 'events');
  const verifierDirectory = env[VERIFIER_ROOT_DIR_ENV]?.trim() || join(stateDirectory, 'auth');
  withExclusiveFileLock(join(stateDirectory, 'state-keys.lock'), () => {
    if (!env[FINGERPRINT_KEY_ENV]?.trim()) env[FINGERPRINT_KEY_ENV] = ensureFingerprintKeyIn(fingerprintDirectory);
    if (!env[VERIFIER_ROOT_ENV]?.trim()) env[VERIFIER_ROOT_ENV] = ensureVerifierRootIn(verifierDirectory);
  });
}

/**
 * The read-only counterpart of `prepareGatewayStateKeys`, for a command that writes nothing: it sets the state paths
 * and, with a shared database, reads key files that already exist, creating no directory, file or lock. A key that
 * neither the environment nor a file holds stays unset, and opening the database then says which one is missing.
 */
export function readGatewayStateKeys(env: Record<string, string | undefined>, stateDirectory = resolveGatewayStateDirectory(env)): void {
  configureGatewayStatePaths(env, stateDirectory);
  if (!env.TOKEDEX_DATABASE_URL?.trim()) return;
  const existing = (path: string) => {
    try { return readFileSync(path, 'utf8').trim() || undefined; } catch { return undefined; }
  };
  if (!env[FINGERPRINT_KEY_ENV]?.trim()) {
    const key = existing(join(env.TOKEDEX_CONTROL_JOURNAL_DIR!, FINGERPRINT_KEY_FILE));
    if (key !== undefined) env[FINGERPRINT_KEY_ENV] = key;
  }
  if (!env[VERIFIER_ROOT_ENV]?.trim()) {
    const root = existing(join(env[VERIFIER_ROOT_DIR_ENV]!, VERIFIER_ROOT_FILE));
    if (root !== undefined) env[VERIFIER_ROOT_ENV] = root;
  }
}

export interface InitializedMasterKey {
  readonly masterKey: string;
  readonly source: 'environment' | 'saved' | 'generated';
  /** Absolute path to the owner-readable UTF-8 file where this key is saved. */
  readonly location: string;
  /** Only an explicitly supplied key may replace an existing store's verifier. */
  readonly supplied: boolean;
}

export interface MasterKeyInitializationOptions {
  readonly env: Env;
  readonly stateDirectory?: string;
  readonly existingStore?: {
    /** Credential-free description of the existing store. */
    readonly location: string;
    readonly masterKeyVerifier: string | undefined;
  };
  readonly stateDirectoryAccess?: StateDirectoryAccess;
}

/** Resolve the master key, saving fresh keys and deferring existing-store replacements until commit. */
export function prepareGatewayMasterKey(options: MasterKeyInitializationOptions): InitializedMasterKey {
  const { env, existingStore } = options;
  const directory = resolveGatewayStateDirectory({ ...env, [GATEWAY_STATE_DIR_ENV]: options.stateDirectory ?? env[GATEWAY_STATE_DIR_ENV] });
  const location = join(directory, MASTER_KEY_FILE);
  const explicit = env[MASTER_KEY_ENV]?.trim();
  // Validate explicit input before creating a directory or touching an existing key.
  const suppliedKey = explicit ? validatedKey(explicit, env) : undefined;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  restrictStateDirectory(directory, options.stateDirectoryAccess);
  return withExclusiveFileLock(`${location}.lock`, () => {
    if (suppliedKey !== undefined) {
      if (existingStore === undefined) durablePublishSync(location, suppliedKey, { mode: 'replace', fileMode: 0o600 });
      return { masterKey: suppliedKey, source: 'environment', location, supplied: true };
    }
    const saved = readSavedKey(location);
    if (saved !== undefined) {
      const masterKey = validatedKey(saved, env);
      if (existingStore !== undefined && !verifyMasterKey(masterKey, existingStore.masterKeyVerifier, env)) {
        throw new GatewayError('Configuration',
          `The saved master key at ${location} does not match the gateway store at ${existingStore.location}. ` +
          `Restore its matching master-key file or supply ${MASTER_KEY_ENV} explicitly to rotate the sign-in key.`);
      }
      restrictSecretPath(location, 0o600);
      return { masterKey, source: 'saved', location, supplied: false };
    }
    if (existingStore !== undefined) {
      throw new GatewayError('Configuration',
        `Found an existing gateway store at ${existingStore.location}, but no saved master key at ${location}. ` +
        `Restore its master-key file or supply the existing ${MASTER_KEY_ENV}. ` +
        'Supplying a different master key rotates the sign-in key.');
    }
    const masterKey = randomBytes(32).toString('hex');
    durablePublishSync(location, masterKey, { mode: 'replace', fileMode: 0o600 });
    return { masterKey, source: 'generated', location, supplied: false };
  });
}

/** Save a supplied key only after the gateway successfully adopts its verifier. */
export function persistGatewayMasterKey(prepared: InitializedMasterKey): void {
  if (!prepared.supplied) return;
  try {
    withExclusiveFileLock(`${prepared.location}.lock`, () => {
      if (readSavedKey(prepared.location) === prepared.masterKey) {
        restrictSecretPath(prepared.location, 0o600);
        return;
      }
      durablePublishSync(prepared.location, prepared.masterKey, { mode: 'replace', fileMode: 0o600 });
    });
  } catch {
    throw new GatewayError('Configuration',
      `The gateway adopted the supplied master key, but its saved file at ${prepared.location} could not be updated. ` +
      `Supply ${MASTER_KEY_ENV} again on the next start to save it.`);
  }
}

/** Update a quick-start installation's saved key after its verifier rotates successfully. */
export function updateSavedGatewayMasterKey(masterKey: string, env: Env, stateDirectory: string): void {
  const location = join(stateDirectory, MASTER_KEY_FILE);
  try {
    if (readSavedKey(location) === undefined) return;
    const validated = validatedKey(masterKey, env);
    withExclusiveFileLock(`${location}.lock`, () => {
      if (readSavedKey(location) === undefined) return;
      durablePublishSync(location, validated, { mode: 'replace', fileMode: 0o600 });
    });
  } catch {
    throw new GatewayError('Configuration',
      `The master key rotated, but its saved file at ${location} could not be updated. ` +
      `Supply the new ${MASTER_KEY_ENV} on the next start to save it before starting the gateway.`);
  }
}

function validatedKey(masterKey: string, env: Env): string {
  if (!masterKey.trim()) throw new GatewayError('Configuration', 'The saved master-key file is empty. Restore it or supply TOKEDEX_MASTER_KEY.');
  const supplied = { ...env, [MASTER_KEY_ENV]: masterKey };
  assertSuppliedMasterKeyShape(supplied);
  return resolveBootstrapMasterKey(supplied, {
    interactive: false,
    purpose: 'first-run',
    generate: () => { throw new Error('A supplied master key does not require generation.'); },
  }).masterKey;
}

function readSavedKey(location: string): string | undefined {
  try {
    return readFileSync(location, 'utf8').trim();
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}
