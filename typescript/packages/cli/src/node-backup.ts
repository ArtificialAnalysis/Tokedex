import {
  chmodSync, closeSync, constants, copyFileSync, fsyncSync, fstatSync, lstatSync, mkdirSync,
  mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync,
} from 'node:fs';
import { join, relative, sep } from 'node:path';
import { directories } from './profiles.js';

// Use the same exclusive sentinels as local startup, config publication and
// master-key rotation. Never break a pre-existing lock or copy one into a backup.
const locks = ['state-keys.lock', 'config.json.lock', 'master-key.lock'];

function inspect(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (Number(stat.uid) !== process.getuid?.() || (stat.mode & 0o022n)
    || !(stat.isDirectory() || (stat.isFile() && stat.nlink === 1n))) throw new Error('Unsafe storage');
  return stat;
}

// A clean local shutdown clears the control journal's owner. A second writer
// (even a stale marker) is never ours to reclaim during an upgrade.
function checkJournal(source: string) {
  const events = join(source, 'events');
  const manifest = join(events, 'manifest.json');
  if (!inspect(events).isDirectory() || !inspect(manifest).isFile()) throw new Error('Invalid control journal');
  const record: unknown = JSON.parse(readFileSync(manifest, 'utf8'));
  if (typeof record !== 'object' || !record || !('owner' in record) || record.owner !== null) {
    throw new Error('The control journal has not been released');
  }
}

function syncPath(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

// Check every entry again after the last copy. A later write to an earlier
// file does not update its parent directory and can otherwise mix generations.
function snapshot(source: string, cache: string, checkOwnership: () => void) {
  checkOwnership();
  const entries = new Map<string, ReturnType<typeof inspect>>();
  function copy(from: string, to: string) {
    const stat = inspect(from);
    entries.set(from, stat);
    if (stat.isDirectory()) {
      mkdirSync(to, { mode: 0o700 });
      for (const name of readdirSync(from)) {
        if (from !== source || !locks.includes(name)) copy(join(from, name), join(to, name));
      }
    } else {
      copyFileSync(from, to, constants.COPYFILE_EXCL);
      chmodSync(to, 0o600);
    }
    syncPath(to);
    // The root changes ctime on publication. Track its children across the rename.
    if (to !== staging) entries.set(to, inspect(to));
  }
  function verify(root: string) {
    checkOwnership();
    for (const [path, before] of entries) {
      const after = inspect(path.startsWith(staging + sep) ? join(root, relative(staging, path)) : path);
      if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs || before.size !== after.size) {
        throw new Error('Storage changed');
      }
    }
  }
  const directory = mkdtempSync(join(cache, 'backup-'));
  const staging = join(directory, '.incomplete');
  const backup = join(directory, 'store');
  try {
    copy(source, staging);
    verify(staging);
    renameSync(staging, backup);
    entries.set(backup, inspect(backup));
    syncPath(directory);
    syncPath(cache);
    return { backup, verify: () => verify(backup) };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

/** Call only after a clean shutdown. Hold through the last catalogue check,
 * the snapshot and the handoff to the chosen executable. */
export async function lockNodeStore(home: string) {
  const source = join(home, '.tokedex');
  const cache = join(home, '.tokedex-runtime');
  if (!directories(source, false) || !directories(cache, true)) throw new Error('Unsafe storage');
  const held: (() => void)[] = [];
  const claims: (() => void)[] = [];
  function checkOwnership() {
    for (const claim of claims) claim();
    checkJournal(source);
  }
  function release() {
    const failures: unknown[] = [];
    for (const close of held.splice(0).reverse()) {
      try { close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new Error('Could not release the local store');
  }
  try {
    for (const name of locks) {
      const path = join(source, name);
      const fd = openSync(path, 'wx', 0o600);
      const claim = () => {
        const saved = fstatSync(fd, { bigint: true });
        const current = inspect(path);
        if (saved.ino !== current.ino || saved.dev !== current.dev) throw new Error('Storage lock replaced');
      };
      claims.push(claim);
      held.push(() => {
        try {
          claim();
          unlinkSync(path);
        } finally { closeSync(fd); }
      });
    }
    // The access and observability stores have independent SQLite writers.
    // Reserve their write slots without changing any rows. A competing write
    // or a malformed database must prevent the switch.
    checkOwnership();
    const names = readdirSync(source);
    for (const name of ['access.sqlite', 'observability.sqlite']) {
      // SQLite may open sidecars as soon as we start a transaction.
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        if (names.includes(name + suffix) && !inspect(join(source, name + suffix)).isFile()) throw new Error('Invalid local database');
      }
      if (!names.includes(name)) continue;
      const path = join(source, name);
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(path);
      held.push(() => db.close());
      db.exec('BEGIN IMMEDIATE');
    }
    return { snapshot: () => snapshot(source, cache, checkOwnership), release };
  } catch (error) {
    release();
    throw error;
  }
}
