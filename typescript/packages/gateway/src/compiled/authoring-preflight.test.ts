import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { computeMasterKeyVerifier, verifyMasterKey } from '../auth/master-key.js';
import type { StoreState } from '../config/store-state.js';
import { testEnv } from '../test-env.fixtures.js';
import { assertStoredAuthoringIntegrity } from './authoring.js';
import { assertStoredAuthoringPersistable } from './authoring-preflight.js';
import { runLocal } from './built-cli.fixtures.js';
import { createInstalledCompiledGatewayAuthority } from './installed-authority.js';
import { preRetentionAuthoring } from './pre-retention-authoring.fixtures.js';

test('local master-key rotation refuses an old combined store before revealing a replacement', async () => {
  const home = await mkdtemp(join(tmpdir(), 'aa-authoring-preflight-'));
  const env = testEnv({ HOME: home, USERPROFILE: home,
    TOKEDEX_FINGERPRINT_KEY: 'f'.repeat(64), TOKEDEX_OBSERVABILITY: 'off',
    TOKEDEX_CONTROL_JOURNAL_MODE: 'local-required', TOKEDEX_MASTER_KEY: 'synthetic-unrevealed-replacement' });
  const authoring = preRetentionAuthoring(createInstalledCompiledGatewayAuthority().authoring);
  const state: StoreState = { compiledAuthoring: authoring,  
    config: {
      server: { port: 4567, masterKeyVerifier: computeMasterKeyVerifier('synthetic-current-master', env) } } };
  const path = join(home, '.tokedex', 'config.json');
  const original = JSON.stringify(state);
  try {
    assert.doesNotThrow(() => assertStoredAuthoringIntegrity(authoring), 'fixture must reach persistability rather than fail integrity parsing');
    assert.throws(() => assertStoredAuthoringPersistable(state, path, 'the current master key remains in force'), /cannot be persisted by this build.*No store write was made.*current master key remains in force/);
    await mkdir(join(home, '.tokedex'));
    await writeFile(path, original, { mode: 0o600 });
    await assert.rejects(runLocal('master-key.rotate', { store: path }, env), (error: unknown) => {
      const { kind, message: output } = error as { kind: string; message: string };
      assert.equal(kind, 'Configuration');
      assert.match(output, /operator configuration must use gateway-operator-config\.v1/);
      assert.doesNotMatch(output, /synthetic-unrevealed-replacement|Master key rotated/);
      return true;
    });
    assert.equal(await readFile(path, 'utf8'), original);
    assert.equal(verifyMasterKey('synthetic-current-master', JSON.parse(await readFile(path, 'utf8')).config.server.masterKeyVerifier, env), true);
  } finally { await rm(home, { recursive: true, force: true }); }
});
