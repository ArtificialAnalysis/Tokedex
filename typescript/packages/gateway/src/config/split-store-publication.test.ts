import assert from 'node:assert/strict';
import { onTestFinished, test } from 'vitest';
import type { TestContext } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createInMemoryAuditJournal } from '@tokedex/ports';
import { createFileDocumentPairStore } from './file-document-pair.js';
import { createSplitConfigStore } from './split-store.js';
import { initialStoreState, nextStoreState } from './store-state.js';
import { unchangedStoreStateGuard } from './store.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { testEnv } from '../test-env.fixtures.js';
import { startStandaloneServer } from '../runtime/standalone.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import type { Backends } from '../runtime/backends.js';
import { workspacesComposition } from '../access/access.fixtures.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';

async function fixture(t: TestContext) {
  const dir = await mkdtemp('/tmp/catalogue-publication-');
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const env = testEnv({ TOKEDEX_OBSERVABILITY: '0' });
  const installed = defaultTestAuthority();
  const pair = createFileDocumentPairStore(`${dir}/config.json`);
  const store = createSplitConfigStore(pair, env, installed);
  await store.createIfAbsent(initialStoreState(initializeAdminState({ config: {
    server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', env) },
  } }, installed)));
  return { store, pair, env, installed };
}

test('operator publications support consecutive guarded writes without rereading', async (t) => {
  const { store, pair } = await fixture(t);
  const catalogue = await readFile(pair.catalogueLocation, 'utf8');
  const baseline = (await store.read())!;
  const first = nextStoreState(baseline, { ...baseline, config: { ...baseline.config, upstreamErrorMessages: true } });
  await store.write(first, { guard: unchangedStoreStateGuard(baseline) });
  const second = nextStoreState(first, { ...first, config: { ...first.config, upstreamErrorMessages: false } });
  await store.write(second, { guard: unchangedStoreStateGuard(first) });
  assert.equal((await store.read())?.storePublicationId, second.storePublicationId);
  assert.equal(await readFile(pair.catalogueLocation, 'utf8'), catalogue);
});

test('file-backed HTTP control plane commits two operator writes without a poll or restart', async (t) => {
  const { store, pair, env, installed } = await fixture(t);
  const catalogue = await readFile(pair.catalogueLocation, 'utf8');
  const server = await startStandaloneServer({ store, baseEnv: env, compiled: installed, custody: testCredentialCustody(),
    userManagement: workspacesComposition(),
    backends: { contract: { configShared: false, configPollIntervalMs: 0, continuationTtlMs: 60_000 },
      auditJournal: createInMemoryAuditJournal(), journalDir: '/synthetic/events' } as unknown as Backends,
  });
  onTestFinished(() => server.close());
  const request = (enabled: boolean) => fetch(`http://127.0.0.1:${server.port}/control/observability`, { method: 'PUT',
    headers: { authorization: 'Bearer synthetic-master', 'content-type': 'application/json' }, body: JSON.stringify({ enabled }),
  });
  assert.equal((await request(false)).status, 200);
  assert.equal((await store.read())?.config.server.observability?.enabled, false);
  assert.equal((await request(true)).status, 200);
  assert.equal((await store.read())?.config.server.observability?.enabled, true);
  assert.equal(await readFile(pair.catalogueLocation, 'utf8'), catalogue);
});
