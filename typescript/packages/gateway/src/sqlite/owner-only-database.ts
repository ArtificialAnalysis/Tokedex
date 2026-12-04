// Embedded SQLite files hold credentials' verifiers and spend, so they are
// owner-only: the directory 0700 before the file exists, and the file with its
// WAL and SHM sidecars clamped to 0600 on every open.

import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { loadDatabaseSync } from './load-database-sync.js';

export const SQLITE_DIR_MODE = 0o700;
export const SQLITE_FILE_MODE = 0o600;

// Re-assert owner-only perms on create AND reopen. mkdir's mode is umask-masked
// and `chmod`'s create-time mode doesn't cover pre-existing files, so we clamp
// the dir (0700) and the DB file + WAL/SHM sidecars (0600) unconditionally every
// open.
export function enforceOwnerOnlyPerms(path: string, dir: string): void {
  try {
    chmodSync(dir, SQLITE_DIR_MODE);
  } catch {
    // best-effort (e.g. non-POSIX filesystem)
  }
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    try {
      chmodSync(file, SQLITE_FILE_MODE);
    } catch {
      // sidecars may not exist yet; the main file always does post-open
    }
  }
}

export interface OwnerOnlyDatabaseOptions {
  /** A file path, or `:memory:`. */
  readonly path: string;
  /**
   * `FULL` for authority a power cut must not roll back (a revocation);
   * `NORMAL` where WAL's process-crash durability is enough (the spend ledger).
   */
  readonly synchronous: 'FULL' | 'NORMAL';
  /** Schema set-up, run before the perms clamp so the sidecars it creates are covered. */
  readonly initialize: (db: DatabaseSync) => void;
  /**
   * Open an existing file without writing to it or its directory: a missing
   * file is refused, nothing is created or clamped, and `initialize` may only
   * read. For a review that must leave the store as it found it.
   */
  readonly readOnly?: true;
}

/**
 * Open (creating if needed) a WAL database that waits up to 2 s for another
 * process's write lock and enforces foreign keys. A failure closes the handle,
 * so the caller can inspect or repair the file without a leaked lock.
 */
export async function openOwnerOnlyDatabase(options: OwnerOnlyDatabaseOptions): Promise<DatabaseSync> {
  const DatabaseSyncCtor = await loadDatabaseSync();
  const inMemory = options.path === ':memory:';
  const dir = dirname(options.path);
  if (options.readOnly === true) {
    if (inMemory || !existsSync(options.path)) throw new Error(`no database at ${options.path}`);
    // Without a -wal file the main file holds every commit, so it is read as immutable: no locks, no sidecars.
    // With one, opening the store could create its -shm (or both sidecars, if the writer closes first), so the
    // database and its log are copied to a private directory and the copy is read; the store is never opened.
    const snapshot = existsSync(`${options.path}-wal`) ? walSnapshot(options.path) : undefined;
    let db: DatabaseSync;
    try {
      db = snapshot === undefined ? new DatabaseSyncCtor(immutableUrl(options.path), { readOnly: true }) : new DatabaseSyncCtor(snapshot.path);
    } catch (error) {
      snapshot?.remove();
      throw error;
    }
    if (snapshot !== undefined) {
      const close = db.close.bind(db);
      db.close = () => { try { close(); } finally { snapshot.remove(); } };
    }
    try {
      db.exec('PRAGMA busy_timeout = 2000');
      options.initialize(db);
    } catch (error) {
      db.close();
      throw error;
    }
    return db;
  }
  if (!inMemory) mkdirSync(dir, { recursive: true, mode: SQLITE_DIR_MODE });
  const db = new DatabaseSyncCtor(options.path);
  try {
    // The wait first: switching a new file to WAL takes an exclusive lock, and
    // a CLI verb opening the file beside the server must wait for it, not fail.
    db.exec('PRAGMA busy_timeout = 2000');
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(`PRAGMA synchronous = ${options.synchronous}`);
    options.initialize(db);
  } catch (error) {
    db.close();
    throw error;
  }
  if (!inMemory) enforceOwnerOnlyPerms(options.path, dir);
  return db;
}

/**
 * A private copy of a database and its write-ahead log. A copy taken while either file changed is taken once
 * more, then refused: the two would not be from one moment.
 */
function walSnapshot(path: string): { readonly path: string; readonly remove: () => void } {
  const files = [path, `${path}-wal`];
  const versions = () => files.map((file) => { const { size, mtimeNs } = statSync(file, { bigint: true }); return `${size}:${mtimeNs}`; }).join(' ');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const dir = mkdtempSync(join(tmpdir(), 'tokedex-sqlite-read-'));
    chmodSync(dir, SQLITE_DIR_MODE);
    const copy = join(dir, basename(path));
    const remove = () => rmSync(dir, { recursive: true, force: true });
    try {
      const before = versions();
      copyFileSync(path, copy);
      copyFileSync(`${path}-wal`, `${copy}-wal`);
      if (versions() === before) return { path: copy, remove };
    } catch (error) {
      remove();
      throw error;
    }
    remove();
  }
  throw new Error(`${path} changed while it was copied for reading`);
}

function immutableUrl(path: string): URL {
  const url = pathToFileURL(resolve(path));
  url.searchParams.set('immutable', '1');
  return url;
}
