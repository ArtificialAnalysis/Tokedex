import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';

import { computeMasterKeyVerifier, verifyMasterKey } from '../auth/master-key.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import { createTestFileStore } from '../config/file-store.fixtures.js';
import { testEnv } from '../test-env.fixtures.js';
import { adoptSuppliedMasterKey, formatMasterKeyAdoptedNotice } from './master-key-adopt.js';
import { MASTER_KEY_ENV } from './master-key-provisioning.js';
import { createControlCoordinatorFromEnv } from './mutation-coordinator.js';

const OLD_KEY = 'OLD-MASTER-SENTINEL-a1b2c3-0123456789';
const NEW_KEY = 'my-own-chosen-master-key_any.text!works';

async function withStore(run: (setup: { directory: string; env: (key?: string) => Record<string, string>; store: ReturnType<typeof createTestFileStore> }) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'aa-adopt-'));
  const base = testEnv({ TOKEDEX_CONTROL_JOURNAL_DIR: join(directory, 'events') });
  const env = (key?: string) => (key === undefined ? base : { ...base, [MASTER_KEY_ENV]: key });
  try {
    await run({ directory, env, store: createTestFileStore(join(directory, 'config.json'), base) });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function adopt(store: ReturnType<typeof createTestFileStore>, env: Record<string, string>) {
  return adoptSuppliedMasterKey({ store, env, installed: defaultTestAuthority(), openCoordinator: () => createControlCoordinatorFromEnv(env, store.location) });
}

function seeded(env: Record<string, string>) {
  return initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(OLD_KEY, env) } } }, defaultTestAuthority());
}

describe('adopting a changed TOKEDEX_MASTER_KEY at start-up', () => {
  it('makes a new value of any text the master key, audited as a rotation, and the old key stops working', async () => {
    await withStore(async ({ directory, env, store }) => {
      await store.write(seeded(env()));
      assert.equal(await adopt(store, env(NEW_KEY)), true);
      const after = await store.read();
      assert.ok(after !== undefined);
      assert.equal(verifyMasterKey(NEW_KEY, after.config.server.masterKeyVerifier, env()), true);
      assert.equal(verifyMasterKey(OLD_KEY, after.config.server.masterKeyVerifier, env()), false);
      const journal = await Promise.all((await readdir(join(directory, 'events'), { recursive: true })).map((name) => readFile(join(directory, 'events', name), 'utf8').catch(() => '')));
      assert.ok(journal.join('\n').includes('master_key.rotate'), 'the change is in the audit journal');
      assert.equal(journal.join('\n').includes(NEW_KEY), false, 'the key itself is never journalled');
    });
  });

  it('leaves the store alone when the value is the key already in force, or unset', async () => {
    await withStore(async ({ env, store }) => {
      await store.write(seeded(env()));
      const before = await store.read();
      assert.equal(await adopt(store, env(OLD_KEY)), false);
      assert.equal(await adopt(store, env()), false);
      assert.equal(await adopt(store, env('   ')), false);
      assert.deepEqual(await store.read(), before);
    });
  });

  it('does nothing before a store exists: first-run provisioning owns that key', async () => {
    await withStore(async ({ directory, env, store }) => {
      assert.equal(await adopt(store, env(NEW_KEY)), false);
      assert.deepEqual(await readdir(directory), [], 'no store and no events are created');
    });
  });

  it('refuses a new key under 32 characters, or with a space or comma, and keeps the old one', async () => {
    await withStore(async ({ env, store }) => {
      await store.write(seeded(env()));
      await assert.rejects(() => adopt(store, env('too-short')), /at least 32 characters/);
      await assert.rejects(() => adopt(store, env('a key with spaces in it that is long enough')), /visible ASCII characters, excluding comma/);
      await assert.rejects(() => adopt(store, env('a-key,with-a-comma-that-is-long-enough-too')), /visible ASCII characters, excluding comma/);
      const after = await store.read();
      assert.ok(after !== undefined);
      assert.equal(verifyMasterKey(OLD_KEY, after.config.server.masterKeyVerifier, env()), true);
    });
  });

  it('says what changed without the key', () => {
    assert.match(formatMasterKeyAdoptedNotice(), /TOKEDEX_MASTER_KEY changed, so it is now the master key\. The previous key no longer signs in\./);
  });
});
