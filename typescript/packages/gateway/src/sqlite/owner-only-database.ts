// Embedded SQLite files hold credentials' verifiers and spend, so they are
// owner-only: the directory 0700 before the file exists, and the file with its
// WAL and SHM sidecars clamped to 0600 on every open.

import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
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
