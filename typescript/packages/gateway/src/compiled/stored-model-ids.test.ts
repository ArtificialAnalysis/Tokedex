import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { createTestFileStore } from '../config/file-store.fixtures.js';
import type { StoreState } from '../config/store-state.js';
import { testEnv } from '../test-env.fixtures.js';
import { initializeAdminState } from './admin-lifecycle.js';
import { defaultTestAuthority } from './installed-authority.fixtures.js';

const env = testEnv();

// Loading preserves invalid custom intent for diagnostics/removal; reviewed
// authority and aliases retain their own integrity checks.
async function readWith(change: (adminConfiguration: Record<string, any>) => void): Promise<StoreState | undefined> {
  const dir = await mkdtemp(join(tmpdir(), 'aa-stored-model-ids-'));
  const path = join(dir, 'config.json');
  try {
    await createTestFileStore(path, env).createIfAbsent(initializeAdminState({
      config: { server: { port: 4567, masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', env) } },
    }, defaultTestAuthority()));
    const saved = JSON.parse(await readFile(path, 'utf8')) as { adminConfiguration: Record<string, any> };
    change(saved.adminConfiguration);
    const original = JSON.stringify(saved);
    await writeFile(path, original);
    const store = createTestFileStore(path, env);
    const catalogue = await readFile(store.catalogueLocation, 'utf8');
    try {
      return await store.read();
    } finally {
      assert.equal(await readFile(path, 'utf8'), original);
      assert.equal(await readFile(store.catalogueLocation, 'utf8'), catalogue);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const customModel = (overrides: Record<string, unknown>) => ({
  publicModelId: 'my-qwen', baseUrl: 'https://vllm.example.test', upstreamModelId: 'Qwen/Qwen2.5-7B-Instruct', protocol: 'openai.chat-completions', listed: true, ...overrides,
});


test('a stored invalid custom entry remains readable and unchanged beside a valid declaration', async () => {
  const entries = [customModel({ publicModelId: ' my-qwen' }), null, 7,
    customModel({ upstreamModelId: 'llama\u20113' }), customModel({ publicModelId: 'valid-peer' })];
  const read = await readWith((admin) => { admin['customModels'] = entries; });
  assert.deepEqual(read?.adminConfiguration?.customModels, entries);
  assert.ok(read?.compiledAuthoring, 'reviewed authority still loads');
});

test('a stored address with a refused public model id makes the store unreadable', async () => {
  await assert.rejects(
    readWith((admin) => { admin['aliases'].addresses = { 'openai.chat-completions': { '\u200bteam-model': { target: null, replaces: null } } }; }),
    /admin configuration address must not contain invisible characters/u,
  );
});
