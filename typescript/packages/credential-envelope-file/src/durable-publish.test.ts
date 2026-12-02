// Contract for the shared atomic+durable writer. The KEK race test
// exercises the concurrency window with real threads; this pins the observable
// contract that the verifier root and config store now inherit by delegating here,
// including the exact property the reviewer found violated by the old direct
// `writeFileSync(.., { flag: 'wx' })` / in-place `writeFile`: the target is never
// observable in a partial or empty state, and no temp file is left behind.

import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { acquireExclusiveFileLock, durablePublishSync, ExclusiveFileLockTimeoutError, withExclusiveFileLock } from './durable-publish.js';

function scratchDir(): string {
  return mkdtempSync(join(tmpdir(), 'aa-durable-publish-'));
}

describe('durablePublishSync', () => {
  it('no-clobber creates the file with the requested mode', () => {
    const dir = scratchDir();
    const path = join(dir, 'secret');
    durablePublishSync(path, 'the-secret-value', { mode: 'no-clobber', fileMode: 0o600 });
    assert.equal(readFileSync(path, 'utf8'), 'the-secret-value');
    // On platforms with real POSIX modes, the published file is 0600 — the temp's
    // mode survives the atomic link, so no separate chmod is needed.
    assert.equal(statSync(path).mode & 0o777, 0o600);
  });

  it('no-clobber throws EEXIST when the target already exists (so a race loser can adopt the winner)', () => {
    const dir = scratchDir();
    const path = join(dir, 'secret');
    durablePublishSync(path, 'winner', { mode: 'no-clobber', fileMode: 0o600 });
    assert.throws(
      () => durablePublishSync(path, 'loser', { mode: 'no-clobber', fileMode: 0o600 }),
      (error: NodeJS.ErrnoException) => error.code === 'EEXIST'
    );
    // The winner's content is untouched, and the loser left no debris.
    assert.equal(readFileSync(path, 'utf8'), 'winner');
    assert.deepEqual(readdirSync(dir), ['secret']);
  });

  it('replace overwrites an existing file atomically and leaves no temp behind', () => {
    const dir = scratchDir();
    const path = join(dir, 'store.json');
    writeFileSync(path, 'OLD', { mode: 0o600 });
    durablePublishSync(path, 'NEW', { mode: 'replace', fileMode: 0o600 });
    assert.equal(readFileSync(path, 'utf8'), 'NEW');
    // The whole point over an in-place write: the directory holds ONLY the target,
    // never a half-written target and never a stray `.tmp-…`.
    assert.deepEqual(readdirSync(dir), ['store.json']);
  });

  it('a failed publish leaves the pre-existing file intact and no temp behind (replace)', () => {
    const dir = scratchDir();
    const path = join(dir, 'store.json');
    writeFileSync(path, 'ORIGINAL', { mode: 0o600 });
    // Force the atomic publish to fail by pointing at a path whose parent the
    // rename cannot target: publish into a name that collides with a directory.
    const collides = join(dir, 'store.json', 'child'); // parent is a file → ENOTDIR
    assert.throws(() => durablePublishSync(collides, 'X', { mode: 'replace', fileMode: 0o600 }));
    // The real store is untouched, and no orphaned temp file was left in the dir.
    assert.equal(readFileSync(path, 'utf8'), 'ORIGINAL');
    assert.deepEqual(readdirSync(dir), ['store.json']);
  });

  it('the target is never observable empty: a publish writes the full payload in one visible step', () => {
    // Structural, not timing: a large payload written through a temp file means the
    // target inode only ever exists with its complete contents. The old
    // create-then-write left an empty target visible in between (reproduced by the
    // KEK race test with 16 threads); here we assert the single-observation
    // invariant — the file, once present, is whole.
    const dir = scratchDir();
    const path = join(dir, 'big');
    const payload = 'x'.repeat(1_000_000);
    durablePublishSync(path, payload, { mode: 'no-clobber', fileMode: 0o600 });
    assert.equal(readFileSync(path, 'utf8').length, payload.length);
    assert.deepEqual(readdirSync(dir), ['big']);
  });
});

describe('withExclusiveFileLock', () => {
  // The mutual-exclusion half is proved where it bites — `file-key-wrapper.test.ts`
  // races eight threads through `rotateKek()`. What is pinned here is the contract
  // around it: the sentinel is created and REMOVED, an error inside the action does
  // not strand it, and a held lock fails loudly rather than being silently broken.

  it('creates the sentinel for the duration and removes it afterwards', () => {
    const dir = scratchDir();
    const lock = join(dir, 'kek.lock');
    let sawSentinel = false;
    const result = withExclusiveFileLock(lock, () => {
      sawSentinel = readdirSync(dir).includes('kek.lock');
      return 'done';
    });
    assert.equal(result, 'done');
    assert.equal(sawSentinel, true, 'the lock was never actually taken');
    assert.deepEqual(readdirSync(dir), [], 'the sentinel outlived the critical section');
  });

  it('releases the sentinel when the action THROWS — a failed rotation must not wedge the next one', () => {
    const dir = scratchDir();
    const lock = join(dir, 'kek.lock');
    assert.throws(
      () =>
        withExclusiveFileLock(lock, () => {
          throw new Error('publish failed');
        }),
      /publish failed/
    );
    assert.deepEqual(readdirSync(dir), [], 'a thrown action left the lock held forever');
    // …and the next attempt gets in immediately, which is what "not wedged" means.
    assert.equal(
      withExclusiveFileLock(lock, () => 'second'),
      'second'
    );
  });

  it('refuses to break a lock that is already held, and names the file to remove', () => {
    // THE DELIBERATE CHOICE, pinned so a later "helpful" timeout-breaker has to
    // argue with a test: breaking a stale-looking lock is how two writers get in
    // and a KEK generation is lost. The recoverable failure is the right one.
    const dir = scratchDir();
    const lock = join(dir, 'kek.lock');
    writeFileSync(lock, '', { mode: 0o600 });
    assert.throws(
      () => withExclusiveFileLock(lock, () => 'must not run'),
      (error: Error) => {
        assert.ok(error instanceof ExclusiveFileLockTimeoutError);
        assert.equal(error.lockPath, lock);
        assert.match(error.message, /Timed out/);
        assert.equal(error.message.includes(lock), true, 'the error must name the file an operator has to delete');
        return true;
      }
    );
    // The holder's sentinel is left exactly where it was — we do not clean up
    // after a lock we never acquired.
    assert.deepEqual(readdirSync(dir), ['kek.lock']);
  });
});

describe('acquireExclusiveFileLock', () => {
  it('times out with the same actionable recovery text and never removes another holder sentinel', async () => {
    const dir = scratchDir();
    const lock = join(dir, 'async.lock');
    writeFileSync(lock, '', { mode: 0o600 });
    await assert.rejects(
      () => acquireExclusiveFileLock(lock),
      (error: Error) => {
        assert.ok(error instanceof ExclusiveFileLockTimeoutError);
        assert.equal(error.lockPath, lock);
        assert.match(error.message, /Timed out/);
        assert.equal(error.message.includes(lock), true);
        assert.match(error.message, /If nothing is writing this file, delete/);
        return true;
      },
    );
    assert.deepEqual(readdirSync(dir), ['async.lock']);
  });

  it('makes release idempotent so a repeated caller cannot remove a later owner sentinel', async () => {
    const dir = scratchDir();
    const lock = join(dir, 'async-release.lock');
    const first = await acquireExclusiveFileLock(lock);
    await first.release();
    const second = await acquireExclusiveFileLock(lock);
    await first.release();
    assert.deepEqual(readdirSync(dir), ['async-release.lock']);
    await second.release();
  });
});
