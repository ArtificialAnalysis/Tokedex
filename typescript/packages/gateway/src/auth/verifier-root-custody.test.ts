// VERIFIER-ROOT FILE CUSTODY — the permission half.
//
// `verifier-root-normalization.test.ts` owns what the root's CONTENTS may be.
// This owns what its MODE must be, which is a separate property and was the one
// that only held on the path that created the file.
//
// WHY IT MATTERS MORE HERE THAN FOR THE KEK. The KEK opens stored credentials;
// this key CHECKS them. Anyone who can read `verifier-root.key` can compute a
// verifier for a token of their choosing and mint themselves a virtual key this
// gateway accepts — no stored row needs to be touched. A `0644` root is a
// complete authentication bypass for every local user.

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readdirSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';

import { ensureVerifierRootIn, readVerifierRootIn, VERIFIER_ROOT_FILE } from './verifier-root.js';

/** Running as root defeats a permission test; skip rather than pass vacuously. */
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

function rootDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `verifier-root-custody-${label}-`));
}

describe('verifier root: custody permissions', () => {

  it.skipIf(isRoot ? 'running as root' : false)('TIGHTENS a too-open directory and file on REOPEN, and returns the SAME root', () => {
    // The reproduction: a root that was restored from a backup, unpacked from an
    // archive or copied by an operator arrives with whatever mode it had, and
    // nothing re-applied `0600` because the create path was the only place that
    // ever did. Tightening must not disturb the key — every stored verifier in
    // the install was computed under it.
    const dir = rootDir('reopen');
    const created = ensureVerifierRootIn(dir);
    const path = join(dir, VERIFIER_ROOT_FILE);
    chmodSync(dir, 0o755);
    chmodSync(path, 0o644);

    assert.equal(ensureVerifierRootIn(dir), created, 'tightening must not change the root');
    assert.equal(statSync(dir).mode & 0o777, 0o700, 'a world-readable auth directory survived a reopen');
    assert.equal(statSync(path).mode & 0o777, 0o600, 'a world-readable verifier root survived a reopen');
  });

  it.skipIf(isRoot ? 'running as root' : false)('the read-only reader tightens a too-open root the same way, and never creates one', () => {
    const empty = rootDir('read-empty');
    assert.equal(readVerifierRootIn(empty), undefined);
    assert.deepEqual(readdirSync(empty), [], 'reading never mints a root');
    assert.equal(readVerifierRootIn(join(empty, 'missing')), undefined);
    assert.equal(existsSync(join(empty, 'missing')), false, 'reading never creates the directory');

    const dir = rootDir('read');
    const created = ensureVerifierRootIn(dir);
    const path = join(dir, VERIFIER_ROOT_FILE);
    chmodSync(dir, 0o755);
    chmodSync(path, 0o644);
    assert.equal(readVerifierRootIn(dir), created);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(path).mode & 0o777, 0o600);
  });

  it.skipIf(isRoot || !existsSync('/etc/hosts') || (statSync('/etc/hosts').mode & 0o044) === 0 ? 'needs a world-readable file this user does not own' : false)('the read-only reader refuses a root it cannot tighten', () => {
    // A key file this process may read but not chmod stands in for a read-only mount.
    const dir = rootDir('untightenable');
    symlinkSync('/etc/hosts', join(dir, VERIFIER_ROOT_FILE));
    assert.throws(() => readVerifierRootIn(dir), /Could not restrict permissions/);
  });

  it.skipIf(isRoot ? 'running as root' : false)('leaves an ALREADY-tighter mode alone', () => {
    // "Tighten" means tighten. An operator who locked the root down to 0400 must
    // not have that loosened back to 0600 by a boot.
    const dir = rootDir('tighter');
    ensureVerifierRootIn(dir);
    const path = join(dir, VERIFIER_ROOT_FILE);
    chmodSync(path, 0o400);
    try {
      ensureVerifierRootIn(dir);
      assert.equal(statSync(path).mode & 0o777, 0o400);
    } finally {
      chmodSync(path, 0o600);
    }
  });
});
