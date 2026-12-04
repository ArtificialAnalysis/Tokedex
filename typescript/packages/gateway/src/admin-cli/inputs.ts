// Operator inputs read only on real execution, never during --dry-run: a
// credential from a protected file or redirected stdin, and a JSON body file.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, statSync, type Stats } from 'node:fs';
import { dirname, join, parse, resolve } from 'node:path';
import { AdminCliError, usageError } from './errors.js';

const CREDENTIAL_LIMIT = 8192;
// The credential, one final CRLF, and one more byte to detect overflow.
const READ_LIMIT = CREDENTIAL_LIMIT + 2;
const BODY_LIMIT = 1024 * 1024;
const STDIN_TIMEOUT_MS = 3000;

function unsafe(): AdminCliError {
  return new AdminCliError(2, 'INPUT_UNSAFE', 'The credential file is not safely protected.',
    'Use an owner-owned regular file of mode 0600 with one link, in directories no other user can write; symlinks are refused. Permissions are never repaired.');
}

function unavailable(): AdminCliError {
  return usageError('The credential input file is unavailable.', 'Supply a readable owner-only regular file, not a symlink.');
}

function uid(): number {
  if (process.getuid === undefined || !constants.O_NOFOLLOW || !constants.O_DIRECTORY) throw new AdminCliError(7, 'INPUT_PLATFORM',
    'Protected credential files need POSIX ownership and no-follow support.', 'Use --value-stdin on this platform.');
  return process.getuid();
}

const same = (a: Stats, b: Stats): boolean => a.dev === b.dev && a.ino === b.ino;

function protectedFile(info: Stats, owner: number): void {
  if (!info.isFile() || info.uid !== owner || (info.mode & 0o7777) !== 0o600 || info.nlink !== 1) throw unsafe();
}

/** Every ancestor exists, is a directory owned by this user or root, and is not writable by others unless root-owned and sticky. */
function safeDirectories(path: string, owner: number): void {
  let current = parse(path).root;
  for (const part of path.slice(current.length).split('/').filter(Boolean)) {
    current = join(current, part);
    let info: Stats;
    try { info = lstatSync(current); } catch { throw unavailable(); }
    if (!info.isDirectory() || (info.uid !== owner && info.uid !== 0)) throw unsafe();
    if ((info.mode & 0o022) !== 0 && !(info.uid === 0 && (info.mode & 0o1000) !== 0)) throw unsafe();
    let fd: number;
    try { fd = openSync(current, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); } catch { throw unsafe(); }
    try { if (!same(info, fstatSync(fd))) throw unsafe(); } finally { closeSync(fd); }
  }
}

function readProtectedFile(path: string): string {
  const owner = uid();
  const absolute = resolve(path);
  safeDirectories(dirname(absolute), owner);
  let info: Stats;
  try { info = lstatSync(absolute); } catch { throw unavailable(); }
  protectedFile(info, owner);
  let fd: number;
  try { fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { throw unsafe(); }
  try {
    const opened = fstatSync(fd);
    protectedFile(opened, owner);
    if (!same(info, opened) || opened.size > READ_LIMIT) throw unsafe();
    const bytes = Buffer.alloc(READ_LIMIT + 1);
    let size = 0;
    for (;;) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      size += count;
      if (size > READ_LIMIT) throw unsafe();
      if (count === 0) break;
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
  } catch (error) {
    if (error instanceof AdminCliError) throw error;
    throw unsafe();
  } finally {
    closeSync(fd);
  }
}

function stdinError(): AdminCliError {
  return usageError('Redirected stdin did not supply a credential.',
    'Pipe or redirect one credential of at most 8192 bytes into --value-stdin; a terminal is never read.');
}

function readStdin(stdin: NodeJS.ReadStream): Promise<string> {
  if (stdin.isTTY === true) return Promise.reject(stdinError());
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const cleanup = () => {
      clearTimeout(timer);
      stdin.pause();
      stdin.off('data', data);
      stdin.off('end', end);
      stdin.off('error', failed);
    };
    const failed = () => { cleanup(); reject(stdinError()); };
    const data = (chunk: Buffer | string) => {
      size += Buffer.byteLength(chunk);
      if (size > READ_LIMIT) failed();
      else chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    };
    const end = () => {
      cleanup();
      try { resolvePromise(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); } catch { reject(stdinError()); }
    };
    const timer = setTimeout(failed, STDIN_TIMEOUT_MS);
    stdin.on('data', data);
    stdin.once('end', end);
    stdin.once('error', failed);
    stdin.resume();
  });
}

/** One credential from exactly one of a protected file or redirected stdin, validated as `PUT /control/keys/:name` takes it. */
export async function readCredential(file: string | undefined, stdin: NodeJS.ReadStream, name: string): Promise<string> {
  const raw = file === undefined ? await readStdin(stdin) : readProtectedFile(file);
  const value = raw.replace(/\r?\n$/u, '');
  if (value.length === 0 || Buffer.byteLength(value) > CREDENTIAL_LIMIT || (/[\s\x00-\x1f\x7f]/u.test(value) && !jsonObjectCredential(value))) throw usageError(
    'Invalid provider credential input.',
    'Supply one nonempty UTF-8 credential of at most 8192 bytes, without whitespace unless it is one JSON object such as a service-account key, from a protected file or redirected stdin.');
  if (name.includes(value)) throw usageError('A credential binding name must not contain the credential.');
  return value;
}

/**
 * One JSON object, such as a service-account key, whose interior may hold JSON whitespace (its private key does even when
 * compacted), with none around it and no other whitespace or control character. The keys.set operation then refuses it
 * unless the catalogue reads the binding as JSON.
 */
function jsonObjectCredential(value: string): boolean {
  if (value !== value.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|[^\S \t\n\r]/u.test(value)) return false;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
  } catch { return false; }
}

/** A JSON body file: regular, UTF-8 and at most 1 MiB. Its content is checked by the operation. */
export function readBody(path: string): string {
  try {
    const info = statSync(path);
    if (!info.isFile() || info.size > BODY_LIMIT) throw new Error('unsupported');
    const bytes = readFileSync(path);
    if (bytes.length > BODY_LIMIT) throw new Error('unsupported');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw usageError('The --body-file is unreadable, not a regular file, not UTF-8 or larger than 1 MiB.', 'Name a regular UTF-8 JSON file of at most 1 MiB.');
  }
}
