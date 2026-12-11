// A keyless start with TOKEDEX_MASTER_KEY_SAVE=off reads the verifier root once and pins it. A restore that moves the
// root away at that read stops the start; once read, the pinned root keeps checking the master key; and no later
// lookup creates a replacement.

import assert from 'node:assert/strict';
import type * as NodeFs from 'node:fs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import { computeMasterKeyVerifier, verifyMasterKey } from '../auth/master-key.js';
import { resetVerifierRootForTests, verifierRoot } from '../auth/verifier-root.js';
import { testEnv } from '../test-env.fixtures.js';
import { pinKeylessVerifierRoot, prepareGatewayStateKeys } from './master-key-initialization.js';

const MASTER_KEY = 'keyless-master-key-with-enough-characters';

const moveAtRead = vi.hoisted(() => ({ from: undefined as string | undefined, to: '' }));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof NodeFs>();
  const readFileSync = ((path: Parameters<typeof fs.readFileSync>[0], ...rest: unknown[]) => {
    if (moveAtRead.from !== undefined && String(path) === moveAtRead.from) {
      fs.renameSync(moveAtRead.from, moveAtRead.to);
      moveAtRead.from = undefined;
    }
    return (fs.readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof fs.readFileSync;
  return { ...fs, readFileSync, default: { ...fs, readFileSync } };
});

describe('a keyless start with TOKEDEX_MASTER_KEY_SAVE=off', () => {
  const ROOT = 'b'.repeat(64);
  let directory: string;
  let rootFile: string;
  let moved: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'tokedex-keyless-root-'));
    rootFile = join(directory, 'auth', 'verifier-root.key');
    moved = join(directory, 'verifier-root.key.moved');
    mkdirSync(join(directory, 'auth'), { recursive: true, mode: 0o700 });
    writeFileSync(rootFile, ROOT, { mode: 0o600 });
  });
  afterEach(() => {
    moveAtRead.from = undefined;
    resetVerifierRootForTests();
    rmSync(directory, { recursive: true, force: true });
  });
  const keylessEnv = (extra: Record<string, string> = {}) => {
    const env: Record<string, string | undefined> = {
      ...testEnv({ TOKEDEX_MASTER_KEY_SAVE: 'off', ...extra }), TOKEDEX_VERIFIER_ROOT_DIR: join(directory, 'auth'),
    };
    delete env['TOKEDEX_VERIFIER_ROOT'];
    delete env['TOKEDEX_MASTER_KEY'];
    return env;
  };

  it('refuses when the verifier root moves away at its one read, and creates no replacement', () => {
    const env = keylessEnv();
    Object.assign(moveAtRead, { from: rootFile, to: moved });
    // Startup pins the root, and the server later resolves it from the same environment.
    assert.throws(() => { pinKeylessVerifierRoot(env); verifierRoot(env); }, /the verifier root is missing/u);
    assert.equal(existsSync(rootFile), false);
    assert.equal(readFileSync(moved, 'utf8'), ROOT);
  });

  it('keeps checking the master key under the root it read after the file moves away, and creates no replacement', () => {
    const verifier = computeMasterKeyVerifier(MASTER_KEY, { TOKEDEX_VERIFIER_ROOT: ROOT });
    const env = keylessEnv();
    pinKeylessVerifierRoot(env);
    renameSync(rootFile, moved);
    assert.equal(verifyMasterKey(MASTER_KEY, verifier, env), true);
    assert.equal(verifyMasterKey('another-master-key-with-enough-characters', verifier, env), false);
    assert.equal(existsSync(rootFile), false);
  });

  it('gives the restore guidance when a shared store\'s root moves away at its read', () => {
    const env = keylessEnv({ TOKEDEX_DATABASE_URL: 'postgres://database.invalid/test' });
    Object.assign(moveAtRead, { from: rootFile, to: moved });
    prepareGatewayStateKeys(env, directory);
    assert.equal(env['TOKEDEX_VERIFIER_ROOT'], undefined);
    assert.throws(() => pinKeylessVerifierRoot(env), /the verifier root is missing.*restore verifier-root\.key/u);
    assert.equal(existsSync(rootFile), false);
  });
});
