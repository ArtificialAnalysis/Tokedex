import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { bearerToken, canonicalOrigin } from './connection.js';
import type { Environment } from './connection.js';
import { CliError, usageError } from './errors.js';
import { maskOutput } from './output-mask.js';

export interface BearerProfile {
  version: 1;
  kind: 'bearer';
  origin: string;
  token: string;
  /** Set when browser sign-in minted this token for this profile alone, so logout and a new sign-in revoke it. */
  browserSignIn?: { keyId: string };
}
export interface QualificationProfile {
  version: 1;
  kind: 'qualification-device';
  origin: string;
  token: string;
}
type CredentialProfile = BearerProfile | QualificationProfile;

function unsafe(): CliError {
  return new CliError(1, 'PROFILE_UNSAFE', 'Local credential storage is not safely protected.',
    'Use owner-owned directories and regular files, directory mode 0700 and file mode 0600; remove symlinks, hard links or unsafe writable ancestors manually. Existing permissions are never repaired automatically.');
}
function ioError(): CliError {
  return new CliError(1, 'PROFILE_IO', 'Unable to access protected local credential storage.',
    'Check local filesystem access and available space. No credential or filesystem path is displayed.');
}
function uid(): number {
  if (!process.getuid || !constants.O_NOFOLLOW || !constants.O_DIRECTORY) throw new CliError(7, 'PROFILE_PLATFORM',
    'Protected profiles require POSIX ownership and no-follow filesystem support.', 'Use ephemeral TOKEDEX_TOKEN with an explicit host on this platform.');
  return process.getuid();
}
function optionalStat(path: string): Stats | undefined {
  try { return lstatSync(path); } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw ioError();
  }
}
function protectedFile(stat: Stats): void {
  if (!stat.isFile() || stat.uid !== uid() || (stat.mode & 0o7777) !== 0o600 || stat.nlink !== 1) throw unsafe();
}
function sameFile(before: Stats, after: Stats): boolean { return before.dev === after.dev && before.ino === after.ino; }

/** Walk without following symlinks. Shared sticky, root-owned ancestors such as /tmp are safe parents, not custody. */
export function directories(path: string, privateLeaf: boolean): boolean {
  const owner = uid();
  let current = parse(path).root;
  for (const part of path.slice(current.length).split('/').filter(Boolean)) {
    current = join(current, part);
    const stat = optionalStat(current);
    if (!stat) return false;
    if (!stat.isDirectory() || (stat.uid !== owner && stat.uid !== 0)) throw unsafe();
    if (current === path && privateLeaf) {
      if (stat.uid !== owner || (stat.mode & 0o7777) !== 0o700) throw unsafe();
    } else if ((stat.mode & 0o022) && !(stat.uid === 0 && (stat.mode & 0o1000))) throw unsafe();
    let fd: number;
    try { fd = openSync(current, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); }
    catch { throw unsafe(); }
    try { if (!sameFile(stat, fstatSync(fd))) throw unsafe(); } finally { closeSync(fd); }
  }
  return true;
}

function missingRoot(): CliError {
  return new CliError(1, 'PROFILE_ROOT_MISSING', 'The required profile root does not exist.',
    'Create the required directory manually or set XDG_CONFIG_HOME to an existing absolute directory. When XDG_CONFIG_HOME is unset, HOME must already exist; only its .config directory may be created.');
}

function root(env: Environment, required = false): string | undefined {
  const parent = env.XDG_CONFIG_HOME ?? (env.HOME ? join(env.HOME, '.config') : undefined);
  if (parent === undefined && !required) return undefined;
  if (!parent || !isAbsolute(parent) || parent.includes('\0')) throw usageError('An absolute profile parent is required.',
    'Set XDG_CONFIG_HOME to an absolute directory, or set HOME to an absolute home directory.');
  const existingRoot = env.XDG_CONFIG_HOME !== undefined ? resolve(parent) : resolve(env.HOME!);
  if (!directories(existingRoot, false)) throw missingRoot();
  return resolve(parent, 'tokedex');
}

function makeDirectory(path: string): boolean {
  try { mkdirSync(path, { mode: 0o700 }); return true; } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw ioError();
  }
}

function readProtected(path: string, limit: number): string | undefined {
  const stat = optionalStat(path);
  if (!stat) return undefined;
  protectedFile(stat);
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { throw unsafe(); }
  try {
    const opened = fstatSync(fd); protectedFile(opened);
    if (!sameFile(stat, opened) || opened.size > limit) throw unsafe();
    const bytes = Buffer.alloc(limit + 1);
    let size = 0;
    for (;;) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      size += count;
      if (size > limit) throw unsafe();
      if (count === 0) break;
    }
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)); }
    catch { throw unsafe(); }
  } finally { closeSync(fd); }
}

/** A gateway key id: public, short and printable. */
export function browserKeyId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
}

function profileAt(directory: string, name: string): CredentialProfile | undefined {
  const text = readProtected(join(directory, `${name}.json`), 32 * 1024);
  if (text === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw unsafe();
    const data = value as Record<string, unknown>;
    const fields = Object.keys(data).sort().join(',');
    const signIn = data.browserSignIn;
    if ((fields !== 'kind,origin,token,version' && !(fields === 'browserSignIn,kind,origin,token,version' && data.kind === 'bearer')) ||
      data.version !== 1 || !['bearer', 'qualification-device'].includes(String(data.kind)) || canonicalOrigin(data.origin) !== data.origin) throw unsafe();
    if (signIn !== undefined && (!signIn || typeof signIn !== 'object' || Array.isArray(signIn) || Object.keys(signIn).join(',') !== 'keyId' ||
      !browserKeyId((signIn as Record<string, unknown>).keyId))) throw unsafe();
    const origin = canonicalOrigin(data.origin); const token = bearerToken(data.token);
    if (data.kind === 'qualification-device' && !/^[a-f0-9]{24}\.[A-Za-z0-9_-]{43}$/u.test(token)) throw unsafe();
    if (origin.includes(token) || name.includes(token)) throw unsafe();
    if (signIn !== undefined) return { version: 1, kind: 'bearer', origin, token, browserSignIn: { keyId: (signIn as { keyId: string }).keyId } };
    return { version: 1, kind: data.kind as CredentialProfile['kind'], origin, token };
  } catch {
    throw new CliError(1, 'PROFILE_INVALID', 'The selected local bearer profile is invalid or unsupported.',
      'Inspect or remove the local profile safely, then log in again. Password and session profiles are not supported by this CLI.');
  }
}

export function readProfile(env: Environment, name: string): BearerProfile | undefined {
  const directory = root(env);
  if (!directory || !directories(directory, true)) return undefined;
  const profile = profileAt(directory, name);
  if (profile !== undefined && profile.kind !== 'bearer') throw new CliError(3, 'CREDENTIAL_KIND', 'A qualification device session cannot authorize bearer commands.', 'Select a bearer profile for this command.');
  return profile;
}

/** Separate, typed custody; these credentials never enter bearerConnection. */
export function readQualificationProfile(env: Environment, name: string): QualificationProfile | undefined {
  const directory = root(env);
  if (!directory || !directories(directory, true)) return undefined;
  // '~' cannot occur in a public profile name, including its lock namespace.
  const profile = profileAt(directory, `~qualification-${name}`);
  if (profile !== undefined && profile.kind !== 'qualification-device') throw new CliError(3, 'CREDENTIAL_KIND', 'Qualification requires browser human approval, not a bearer key.', 'Run models custom qualify again: it opens dashboard approval.');
  return profile;
}

export function saveQualificationProfile(env: Environment, name: string, profile: QualificationProfile): void {
  saveCredentialProfile(env, `~qualification-${name}`, profile);
}

export function readTokenFile(path: string): string {
  const absolute = resolve(path);
  directories(dirname(absolute), false);
  const text = readProtected(absolute, 8194);
  if (text === undefined) throw usageError('The credential input file is unavailable.', 'Supply a readable owner-only regular file, not a symlink.');
  return text;
}

/**
 * Why a --token-file parent was refused. A symbolic link is blamed only when every directory above it passes the
 * checks `directories` applies and so does the link's real directory, which is then suggested; both paths are shown
 * only when the masker leaves them unchanged with the bearer as a known secret. Otherwise its directories are unsafe.
 */
function tokenFileRefusal(parent: string, file: string, token: string | undefined): CliError {
  const unprotected = () => new CliError(1, 'TOKEN_FILE_UNAVAILABLE', 'The --token-file directory is not safely protected.',
    'Use a directory you own, or a root-owned sticky one such as /tmp, that no other user can write to, below directories with the same protection. Existing permissions are never repaired automatically.');
  let current = parse(parent).root;
  for (const part of parent.slice(current.length).split('/').filter(Boolean)) {
    current = join(current, part);
    let link: boolean;
    try { link = lstatSync(current).isSymbolicLink(); } catch { return unprotected(); }
    if (!link) continue;
    let real: string;
    try {
      if (!directories(dirname(current), false)) return unprotected();
      real = realpathSync(parent);
      if (!directories(real, false)) return unprotected();
    } catch { return unprotected(); }
    const suggested = join(real, basename(file));
    const shown = (text: string) => maskOutput(text, token === undefined ? [] : [token]) === text;
    if (!shown(current) || !shown(suggested)) return new CliError(1, 'TOKEN_FILE_UNAVAILABLE',
      'The --token-file path was refused because one of its directories is a symbolic link.',
      'Pass the path with every symbolic link resolved, such as the realpath of its directory; token files are never created through a symbolic link. The path is not displayed because it could hold a credential.');
    return new CliError(1, 'TOKEN_FILE_UNAVAILABLE', `The --token-file path was refused because ${current} is a symbolic link.`,
      `Use ${suggested} instead; token files are never created through a symbolic link.`);
  }
  return unprotected();
}

/** Reserve a new protected destination before minting; never overwrite or follow a link. `token` is the bearer, never shown. */
export function reserveTokenFile(path: string, token?: string) {
  const absolute = resolve(path);
  const parent = dirname(absolute);
  let safe: boolean;
  try { safe = directories(parent, false); }
  catch (error: unknown) { throw error instanceof CliError && error.code === 'PROFILE_UNSAFE' ? tokenFileRefusal(parent, absolute, token) : error; }
  if (!safe) throw ioError();
  let fd: number;
  try { fd = openSync(absolute, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600); }
  catch { throw new CliError(1, 'TOKEN_FILE_UNAVAILABLE', 'The new credential destination is unavailable.',
    'Choose a new file in an existing safely owned directory. Existing files and symlinks are never overwritten.'); }
  const owned = fstatSync(fd);
  try { protectedFile(owned); }
  catch (error: unknown) {
    closeSync(fd);
    const current = optionalStat(absolute);
    if (current && sameFile(owned, current) && current.size === 0) unlinkSync(absolute);
    throw error;
  }
  let expectedSize = 0;
  let complete = false;
  return {
    deliver: (token: string) => {
      const content = `${token}\n`;
      expectedSize = Buffer.byteLength(content, 'utf8');
      protectedFile(fstatSync(fd));
      const current = optionalStat(absolute);
      if (!current || !sameFile(owned, current) || !directories(parent, false)) throw unsafe();
      protectedFile(current);
      writeFileSync(fd, content, 'utf8');
      complete = true;
      fsyncSync(fd);
      syncDirectory(parent);
    },
    close: () => {
      let opened: Stats | undefined;
      try { if (!complete) opened = fstatSync(fd); } finally { closeSync(fd); }
      // Remove only positively incomplete custody on our original inode. A
      // complete write remains private custody even if write/fsync confirmation
      // failed; a replacement path is never ours to delete.
      if (opened && sameFile(owned, opened) && (expectedSize === 0 ? opened.size === 0 : opened.size < expectedSize)) {
        const current = optionalStat(absolute);
        if (current && sameFile(owned, current) && current.size === opened.size) {
          protectedFile(current);
          unlinkSync(absolute);
        }
      }
    },
  };
}

/** One file per profile avoids cross-profile read/modify/write loss; locks fail closed and are never stolen. */
function update<T>(env: Environment, name: string, create: boolean,
  apply: (directory: string, current: CredentialProfile | undefined, markCommitted: () => void) => T): T {
  const directory = root(env, true)!;
  const parent = dirname(directory);
  try {
    if (!directories(parent, false)) {
      if (env.XDG_CONFIG_HOME !== undefined) throw missingRoot();
      if (!create) throw missingProfile();
      makeDirectory(parent);
      if (!directories(parent, false)) throw ioError();
    }
    // Default-root writes always persist the .config entry, including after interrupted initialization.
    if (env.XDG_CONFIG_HOME === undefined) syncDirectory(dirname(parent));
    if (!directories(directory, true)) {
      if (!create) throw missingProfile();
      makeDirectory(directory);
      if (!directories(directory, true)) throw ioError();
    }
    // Explicit-root writes never sync above XDG_CONFIG_HOME; default-root writes never sync above HOME.
    syncDirectory(parent);
    syncDirectory(directory);
  } catch (error: unknown) { throw error instanceof CliError ? error : ioError(); }
  const lock = join(directory, `${name}.lock`);
  let fd: number;
  try { fd = openSync(lock, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600); }
  catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw ioError();
    const held = optionalStat(lock); if (held) protectedFile(held);
    throw new CliError(6, 'PROFILE_LOCKED', 'The selected local profile is locked.',
      'Wait for its writer to finish. If a process crashed, inspect and remove only its abandoned nonsecret lock before retrying. Locks are never reclaimed automatically.');
  }
  let owned: Stats | undefined;
  let committed = false;
  let outcome: { ok: true; value: T } | { ok: false; error: CliError };
  try {
    owned = fstatSync(fd);
    protectedFile(owned);
    outcome = { ok: true, value: apply(directory, profileAt(directory, name), () => { committed = true; }) };
  } catch (error: unknown) { outcome = { ok: false, error: error instanceof CliError ? error : ioError() }; }
  const cleanupFailed = cleanupLock(fd, lock, owned);
  const cleanupFix = 'Lock cleanup could not be confirmed. Inspect the selected profile and any abandoned nonsecret lock; remove the lock only after confirming no writer is active.';
  if (!outcome.ok) {
    if (cleanupFailed) throw new CliError(outcome.error.exitCode, outcome.error.code, outcome.error.hint, `${outcome.error.fix} ${cleanupFix}`);
    throw outcome.error;
  }
  if (cleanupFailed) throw new CliError(1, committed ? 'PROFILE_COMMITTED_CLEANUP_FAILED' : 'PROFILE_IO',
    committed ? 'The local profile change committed, but lock cleanup failed.' : 'Local profile cleanup failed before publication.', cleanupFix);
  return outcome.value;
}

function cleanupLock(fd: number, lock: string, owned: Stats | undefined): boolean {
  let failed = false;
  try { closeSync(fd); } catch { failed = true; }
  // A close error must not prevent independent identity checking and safe unlink.
  try {
    const remaining = optionalStat(lock);
    if (!owned || !remaining || !sameFile(owned, remaining)) failed = true;
    else unlinkSync(lock);
  } catch { failed = true; }
  return failed;
}

export function saveProfile(env: Environment, name: string, profile: BearerProfile): void {
  saveCredentialProfile(env, name, profile);
}

function saveCredentialProfile(env: Environment, name: string, profile: CredentialProfile): void {
  update(env, name, true, (directory, _current, markCommitted) => {
    const temporary = join(directory, `.${name}.${randomUUID()}.tmp`);
    let created = false;
    try {
      const fd = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      created = true;
      try {
        protectedFile(fstatSync(fd));
        writeFileSync(fd, `${JSON.stringify(profile)}\n`, 'utf8'); fsyncSync(fd);
      } finally { closeSync(fd); }
      directories(directory, true);
      renameSync(temporary, join(directory, `${name}.json`));
      markCommitted();
      created = false;
      syncCommitted(directory);
    } finally { if (created) unlinkSync(temporary); }
  });
}

export function missingProfile(): CliError {
  return new CliError(5, 'PROFILE_NOT_FOUND', 'The selected local bearer profile does not exist.',
    'Select an existing profile or sign in with auth login.');
}

export function removeProfile(env: Environment, name: string, check: (profile: CredentialProfile) => void): CredentialProfile {
  return update(env, name, false, (directory, profile, markCommitted) => {
    if (!profile) throw missingProfile();
    check(profile);
    unlinkSync(join(directory, `${name}.json`));
    markCommitted();
    syncCommitted(directory);
    return profile;
  });
}

function syncCommitted(directory: string): void {
  try {
    syncDirectory(directory);
  } catch {
    // Publication is the commit point; never claim rollback after it succeeded.
    throw new CliError(1, 'PROFILE_COMMIT_UNCERTAIN', 'The local profile change committed but durability could not be confirmed.',
      'Inspect the selected local profile before retrying; do not assume the old custody was restored. No remote revocation was attempted.');
  }
}

function syncDirectory(directory: string): void {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

// When tdx last printed each gateway's upgrade notice: not a credential, so it is
// never locked, and only written where a protected profile directory already exists.
const NOTICE_STAMPS = '~update-notices.json';

export function readNoticeStamps(env: Environment): Record<string, number> {
  try {
    const directory = root(env);
    if (!directory || !directories(directory, true)) return {};
    const value: unknown = JSON.parse(readProtected(join(directory, NOTICE_STAMPS), 64 * 1024) ?? '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, number] => Number.isFinite(entry[1])));
  } catch { return {}; }
}

/** Whether the stamps were saved. */
export function writeNoticeStamps(env: Environment, stamps: Readonly<Record<string, number>>): boolean {
  try {
    const directory = root(env);
    if (!directory || !directories(directory, true)) return false;
    const temporary = join(directory, `.${NOTICE_STAMPS}.${randomUUID()}.tmp`);
    const fd = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, `${JSON.stringify(stamps)}\n`, 'utf8'); } finally { closeSync(fd); }
    try { renameSync(temporary, join(directory, NOTICE_STAMPS)); } catch { unlinkSync(temporary); return false; }
    return true;
  } catch { return false; }
}
