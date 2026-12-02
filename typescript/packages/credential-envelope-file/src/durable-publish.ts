// Atomic, durable publication of a secret file — extracted from the KEK writer
// so every secret-bearing file uses ONE implementation rather
// than a hand-copied durability routine per site (the cross-language-copy defect,
// one level down). The verifier root, the config store, and the KEK all publish
// through here.
//
// THE CONTRACT, and why each step is load-bearing:
//
//   1. Write to a TEMP file, not the target. `writeFileSync(path, ..)` — even with
//      `flag: 'wx'` — CREATES the final inode and THEN writes it. A concurrent
//      reader in that window sees a file that EXISTS and is EMPTY, and a healthy
//      install fails with "this file is corrupt". Measured (16 threads, ~1 in 10)
//      for the KEK; the same shape exists for any create-then-write secret file.
//   2. Loop the write: `write(2)` may be short, and a secret file that lost its
//      tail publishes as valid-looking, unusable material.
//   3. `fsync` the file BEFORE publishing: the publish step is atomic, but an
//      unflushed write is not on disk, and a crash between them loses the content
//      while leaving the (published) name — the store persists but its root does
//      not, and every verifier under it becomes uncheckable.
//   4. Publish in ONE step: `link` for no-clobber creation (fails EEXIST rather
//      than clobbering — two racing creators must not each publish a different
//      secret, leaving the loser unable to read the winner's data), `rename` for a
//      replace that has already read what it overwrites (rotation, store rewrite).
//   5. `fsync` the DIRECTORY: the atomic publish updates a directory entry, which
//      is itself only durable after the parent dir is synced.

import { chmodSync, closeSync, fsyncSync, linkSync, openSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

/** How a fully-written temp file becomes the target. */
export type PublishMode =
  /** Refuse to replace an existing file — first-run creation. Throws EEXIST if
   *  the target already exists, so the caller can adopt the winner of a race. */
  | 'no-clobber'
  /** Replace whatever is there — a rewrite that has already read the old file. */
  | 'replace';

export interface DurablePublishOptions {
  readonly mode: PublishMode;
  /** File permission bits for the created file (e.g. 0o600). */
  readonly fileMode: number;
}

/**
 * A bounded attempt to acquire an exclusive file-lock sentinel did not succeed.
 *
 * The path is intentionally retained for local synchronous consumers such as
 * KEK rotation and CLI commands: they are the operator-facing recovery point
 * and can name the sentinel to inspect. Gateways must translate this type to
 * their own path-free public error before returning it to a client.
 */
export class ExclusiveFileLockTimeoutError extends Error {
  readonly lockPath: string;

  constructor(lockPath: string) {
    super(
      `Timed out after ${(LOCK_ATTEMPTS * LOCK_BACKOFF_MS) / 1000}s waiting for the lock file ${lockPath}. ` +
        `Another process is holding it, or a process that crashed mid-write left it behind. ` +
        `If nothing is writing this file, delete ${lockPath} and retry — it is a lock, it holds no data.`
    );
    this.name = 'ExclusiveFileLockTimeoutError';
    this.lockPath = lockPath;
  }
}

/**
 * Write `contents` to `path` atomically and durably. On `no-clobber`, throws the
 * raw `fs` error (EEXIST included) so the caller can distinguish a lost creation
 * race from a real failure. Never leaves a partial file at `path`, and never a
 * stray temp file on the happy path.
 */
export function durablePublishSync(path: string, contents: string, options: DurablePublishOptions): void {
  const suffix = randomBytes(4).toString('hex');
  const temporary = `${path}.tmp-${process.pid}-${suffix}`;
  try {
    const fd = openSync(temporary, 'wx', options.fileMode);
    try {
      const payload = Buffer.from(contents, 'utf8');
      let written = 0;
      while (written < payload.length) written += writeSync(fd, payload, written, payload.length - written);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    removeQuietly(temporary);
    throw error;
  }

  let published = false;
  try {
    if (options.mode === 'no-clobber') linkSync(temporary, path);
    else renameSync(temporary, path);
    published = true;
  } finally {
    // `link` leaves the temp name behind on success; `rename` consumes it. Either
    // way the directory must not keep stray secret material.
    if (options.mode === 'no-clobber' || !published) removeQuietly(temporary);
  }

  syncDir(dirname(path));
}

/**
 * Verify — and if necessary TIGHTEN — the permission bits of a secret path.
 *
 * THE DEFECT THIS CLOSES. `0700`/`0600` used to be applied only where a path was
 * CREATED. Custody that arrives any other way — restored from a backup, unpacked
 * from an archive, materialised by config management, copied by an operator,
 * inherited through a permissive umask on a pre-existing directory — kept
 * whatever mode it came with. A `0644` KEK beside a `0755` directory means every
 * local user can read the key that opens the credential rows, which is precisely
 * the protection this tier claims to provide, ineffective for exactly the
 * installs (restored, provisioned) most likely to be production ones.
 *
 * TIGHTEN, DON'T MERELY REFUSE — the decision, recorded. Hard-failing on a
 * too-open file was the alternative and matches the surrounding fail-closed
 * posture, but it turns an upgrade into an outage for every install whose mode
 * drifted, with the only remedy a `chmod` the process could equally well have
 * performed itself. Tightening is idempotent, leaves the same end state, and is
 * still fail-closed where it counts: if the mode is STILL too open after the
 * attempt, that is a hard error, because at that point the filesystem cannot
 * express the protection the tier is advertising and pretending otherwise is the
 * dishonesty this package's threat model exists to avoid.
 *
 * WHAT IT CANNOT UNDO: anything that already read the file while it was open.
 * Tightening closes the exposure going forward; it is not a reason to skip
 * rotating a key that was world-readable on a shared host.
 *
 * "Tighten" means tighten. A mode STRICTER than `allowed` (an operator who set
 * `0400`) is left exactly as it is.
 */
export function restrictSecretPath(path: string, allowed: number): void {
  const tooOpen = (): number => (statSync(path).mode & 0o777) & ~allowed;
  if (tooOpen() === 0) return;
  chmodSync(path, allowed);
  const remaining = tooOpen();
  if (remaining !== 0) {
    throw new Error(
      `${path} still permits ${formatMode(remaining)} after tightening it to ${formatMode(allowed)}. ` +
        `Secret material must not be readable beyond its owner; this filesystem appears unable to express that.`
    );
  }
}

function formatMode(mode: number): string {
  return `0${mode.toString(8).padStart(3, '0')}`;
}

/**
 * Serialise a READ-MODIFY-WRITE over a published file.
 *
 * `durablePublishSync` makes one write atomic. It does NOT make "read the file,
 * compute a new value from it, write it back" atomic — and for the KEK generation
 * map that sequence is where credentials die: two holders that both read version
 * N each publish their own N+1, the second `rename` wins, and every row sealed
 * under the loser's generation is permanently unopenable. Atomicity of the write
 * cannot help, because both writes were individually well-formed.
 *
 * WHY AN O_EXCL SENTINEL, and not something cleverer — the design decision the
 * Python and Rust ports should copy verbatim:
 *
 *   · It must be CROSS-PROCESS. A gateway, a CLI verb and a rotation walk are
 *     three processes over one directory, so an in-process mutex proves nothing.
 *   · `O_EXCL` create is the one mutual-exclusion primitive every POSIX
 *     filesystem, every runtime and all three of our languages already have
 *     (`openSync(.., 'wx')`, `os.open(.., O_CREAT|O_EXCL)`,
 *     `OpenOptions::create_new`). `flock(2)` is not in Node's core `fs`, so
 *     choosing it would mean a native dependency in the one package that must
 *     stay installable everywhere.
 *   · An advisory lock cannot be a CAS on the file itself: `rename` always
 *     clobbers, and the no-clobber `link` path cannot replace an existing file.
 *     There is no compare-and-swap syscall to reach for.
 *
 * STALE LOCKS FAIL LOUD, DELIBERATELY. A process killed mid-rotation leaves the
 * sentinel behind, and this waits a bounded time and then THROWS, naming the
 * file. The tempting alternative — treat a lock older than N seconds as dead and
 * break it — trades a visible, one-command recovery (`rm` the sentinel) for an
 * invisible one: a rotation that pauses for longer than the timeout (a loaded
 * host, a stopped process, a slow disk) has its lock stolen and we are back to
 * two writers and a lost generation. The failure this exists to prevent is
 * unrecoverable; the failure it can cause is a rotation an operator must retry.
 *
 * The lock is only ever held across a rotation — a read, a merge and one publish
 * — so the bounded wait below is orders of magnitude above the real hold time.
 */
export function withExclusiveFileLock<T>(lockPath: string, action: () => T): T {
  let fd: number | undefined;
  for (let attempt = 0; attempt < LOCK_ATTEMPTS && fd === undefined; attempt += 1) {
    try {
      fd = openSync(lockPath, 'wx', LOCK_FILE_MODE);
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
      if (attempt + 1 < LOCK_ATTEMPTS) sleepSync(LOCK_BACKOFF_MS);
    }
  }
  if (fd === undefined) {
    throw lockTimeoutError(lockPath);
  }
  try {
    return action();
  } finally {
    closeSync(fd);
    removeQuietly(lockPath);
  }
}

/**
 * Acquire the same cross-process sentinel as {@link withExclusiveFileLock}, but
 * yield the Node event loop while another writer owns it. The returned handle
 * deliberately has no callback: gateway publication must keep its
 * read/check/publish section synchronous, and an async callback would reopen
 * the interleaving window the lock exists to close.
 *
 * The synchronous helper remains the KEK API because constructors and
 * synchronous CLI paths cannot await acquisition.
 */
export async function acquireExclusiveFileLock(lockPath: string): Promise<ExclusiveFileLock> {
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    try {
      const handle = await open(lockPath, 'wx', LOCK_FILE_MODE);
      let released = false;
      return {
        async release(): Promise<void> {
          if (released) return;
          released = true;
          try {
            await handle.close();
          } finally {
            await removeQuietlyAsync(lockPath);
          }
        },
      };
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
      if (attempt + 1 < LOCK_ATTEMPTS) await sleep(LOCK_BACKOFF_MS);
    }
  }
  throw lockTimeoutError(lockPath);
}

/** A held file-lock sentinel. Release it after the synchronous critical section. */
export interface ExclusiveFileLock {
  release(): Promise<void>;
}

/** ~2s total. Far above a rotation's real hold time (a read, a merge, one publish). */
const LOCK_ATTEMPTS = 200;
const LOCK_BACKOFF_MS = 10;
const LOCK_FILE_MODE = 0o600;

function lockTimeoutError(lockPath: string): ExclusiveFileLockTimeoutError {
  return new ExclusiveFileLockTimeoutError(lockPath);
}

/**
 * Block this thread. `rotateKek` is synchronous — it is called from a constructor
 * path and from CLI verbs — so an async wait is not available to it, and making
 * it async would push `await` through every KeyWrapper construction site for a
 * pause that only happens when two rotations genuinely collide.
 */
function sleepSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function isAlreadyExists(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'EEXIST';
}

/** fsync a directory so a just-published entry is durable. Best effort: not every
 *  platform lets you open a directory for fsync. */
export function syncDir(directory: string): void {
  try {
    const dirFd = openSync(directory, 'r');
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    // Nothing actionable — the file contents are already synced and published.
  }
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Best effort; the real failure is the one being thrown.
  }
}

async function removeQuietlyAsync(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    // Best effort; the real failure is the one being thrown.
  }
}
