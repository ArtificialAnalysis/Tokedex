import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';

import { computeMasterKeyVerifier, verifyMasterKey } from '../auth/master-key.js';
import { createTestFileStore } from '../config/file-store.fixtures.js';
import type { StoreState } from '../config/store-state.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { testEnv } from '../test-env.fixtures.js';
import { setObservabilityEnabled } from './operations.js';
import { commitOfflineMutation } from './offline-audit.js';
import { MASTER_KEY_ENV } from './master-key-provisioning.js';
import { runMasterKeyRotate } from './master-key-rotate.js';
import { runMasterKeyRotateOrchestration } from './master-key-rotate-orchestration.js';
import { createControlCoordinatorFromEnv } from './mutation-coordinator.js';
import type { PromptIo } from './wizard.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';

const OLD_KEY = 'OLD-MASTER-SENTINEL-a1b2c3-0123456789';
const NEW_KEY = 'NEW-MASTER-SENTINEL-d4e5f6-0123456789';

const neverAsk: PromptIo = {
  ask: async (question) => assert.fail(`unexpected prompt: ${question}`),
  askHidden: async (question) => assert.fail(`unexpected hidden prompt: ${question}`),
};

function seededState(env: Readonly<Record<string, string | undefined>>): StoreState {
  return initializeAdminState({
    config: {
      server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(OLD_KEY, env) },
    },
  }, defaultTestAuthority());
}

describe('master-key rotate orchestration', () => {
  it('refuses a store without admin configuration before resolving a replacement key or publishing', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aa-rotate-no-admin-'));
    const env = testEnv({ [MASTER_KEY_ENV]: NEW_KEY, TOKEDEX_CONTROL_JOURNAL_DIR: join(directory, 'events') });
    const path = join(directory, 'config.json');
    const { adminConfiguration: _admin, ...state } = seededState(env);
    const store = { ...createTestFileStore(path, env), read: async () => state };
    let rotateCalls = 0;
    let committed = false;
    try {
      await writeFile(store.location, 'synthetic store bytes');
      const before = await readFile(store.location);
      await assert.rejects(
        () => runMasterKeyRotateOrchestration({
          store,
          env,
          installed: defaultTestAuthority(),
          openCoordinator: () => createControlCoordinatorFromEnv(env, store.location),
          rotate: (working) => {
            rotateCalls += 1;
            return runMasterKeyRotate(neverAsk, working, {
              env, interactive: false,
              generate: () => assert.fail('the supplied key must avoid generation'),
              print: (line) => assert.fail(`the supplied key must not print: ${line}`),
            });
          },
          committed: () => { committed = true; },
        }),
        { code: 'Configuration', message: /has no admin configuration/ },
      );
      assert.equal(rotateCalls, 0, 'refusal must precede replacement-key preparation');
      assert.equal(committed, false, 'refusal must not report a committed rotation');
      assert.deepEqual(await readFile(store.location), before, 'refusal must preserve the exact store bytes');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('reads its working state only after ownership, preserving one intervening audited mutation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aa-rotate-order-'));
    const env = testEnv({ [MASTER_KEY_ENV]: NEW_KEY, TOKEDEX_CONTROL_JOURNAL_DIR: join(directory, 'events') });
    const store = createTestFileStore(join(directory, 'config.json'), env);
    let seamCalls = 0;
    let committed = false;
    try {
      await store.write(seededState(env));

      const rotation = await runMasterKeyRotateOrchestration({
        store,
        env,
        installed: defaultTestAuthority(),
        // This loader is the exact seam between the existence read and the
        // rotation coordinator's ownership acquisition. Its write uses the
        // same audited next-generation/CAS path as a real CLI mutation.
        openCoordinator: async () => {
          seamCalls += 1;
          assert.equal(seamCalls, 1, 'the interleaving seam must run exactly once');
          const writer = createControlCoordinatorFromEnv(env, store.location);
          try {
            const before = await store.read();
            assert.ok(before !== undefined, 'the existence read must have found a store before the seam runs');
            const next = setObservabilityEnabled(before, true);
            await commitOfflineMutation({
              coordinator: writer,
              store,
              nextState: next,
              source: 'control_cli',
              persistence: { kind: 'snapshot-replace', beforeState: before },
              audit: { action: 'observability.enable', resource: { type: 'server_settings', id: 'server.observability' }, changedFields: ['observabilityEnabled'] },
            });
          } finally {
            await writer.close();
          }
          return createControlCoordinatorFromEnv(env, store.location);
        },
        rotate: (state) => runMasterKeyRotate(neverAsk, state, {
          env,
          interactive: false,
          generate: () => assert.fail('the supplied key must avoid generation'),
          print: (line) => assert.fail(`the supplied key must not print: ${line}`),
        }),
        committed: () => { committed = true; },
      });

      assert.equal(seamCalls, 1);
      assert.equal(committed, true, 'a successful rotation must reach its committed callback');
      const after = await store.read();
      assert.ok(after !== undefined);
      assert.equal(after.storeGeneration, 2, 'the real intervening mutation and rotation each advance generation');
      assert.equal(after.config.server.observability?.enabled, true, 'the intervening write must survive rotation');
      assert.equal(verifyMasterKey(NEW_KEY, after.config.server.masterKeyVerifier, env), true, 'the new key must authenticate');
      assert.equal(verifyMasterKey(OLD_KEY, after.config.server.masterKeyVerifier, env), false, 'the old key must no longer authenticate');
      assert.equal(rotation.nextState.config.server.masterKeyVerifier, after.config.server.masterKeyVerifier);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses an absent store before opening a coordinator or creating events', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aa-rotate-absent-'));
    const env = testEnv({ [MASTER_KEY_ENV]: NEW_KEY, TOKEDEX_CONTROL_JOURNAL_DIR: join(directory, 'events') });
    const store = createTestFileStore(join(directory, 'config.json'), env);
    try {
      await assert.rejects(
        () => runMasterKeyRotateOrchestration({
          store,
          env,
          installed: defaultTestAuthority(),
          openCoordinator: () => assert.fail('an absent store must not acquire ownership'),
          rotate: () => assert.fail('an absent store must not prepare a rotation'),
          committed: () => assert.fail('an absent store must not report success'),
        }),
        /no config store found/
      );
      assert.deepEqual(await readdir(directory), [], 'a refused rotation must not create an events directory');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
