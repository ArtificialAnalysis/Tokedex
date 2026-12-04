import { initializeAdminState } from './admin-lifecycle.js';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished, test } from 'vitest';
import { createInMemoryAuditJournal } from '@tokedex/ports';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { mintVirtualKey } from '../auth/virtual-key-verifier.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { verifyAdminPublication } from './admin-configuration.js';
import { resolveAdminState } from './admin-lifecycle.js';
import { createSplitConfigStore } from '../config/split-store.js';
import { unchangedStoreStateGuard } from '../config/store.js';
import { createTestFileStore } from '../config/file-store.fixtures.js';
import { nextStoreState, type StoreState } from '../config/store-state.js';
import type { Backends } from '../runtime/backends.js';
import { testEnv } from '../test-env.fixtures.js';
import { runAdminCommand } from './admin-command.js';
import { defaultTestAuthority } from './installed-authority.fixtures.js';

const env = testEnv();
const installed = defaultTestAuthority();

function initialState(): StoreState {
  return initializeAdminState({
    config: { server: { port: 4567, masterKeyVerifier: computeMasterKeyVerifier('admin-command-test', env) } },
  }, installed);
}

function requestedEvents(journal: ReturnType<typeof createInMemoryAuditJournal>) {
  return journal.readAll().then((entries) => entries
    .map((entry) => entry.record as Record<string, any>)
    .filter((event) => event.eventType === 'control.change.requested'));
}

test('catalogue replacement audits its actual changed fields and rejects concurrent publication', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'aa-admin-command-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  const journal = createInMemoryAuditJournal();
  const store = createTestFileStore(path, env, installed);
  await store.write(initialState());
  const current = (await store.read())!;
  const replacementBackends = { configStore: store, contract: { configShared: false }, journalDir: join(dir, 'events'), auditJournal: journal } as unknown as Backends;
  const raw = await readFile(path, 'utf8');
  const eventCount = (await journal.readAll()).length;
  const preview = JSON.parse(await runAdminCommand(['preview'], replacementBackends, env, installed));
  assert.equal(preview.kind, 'catalogue-replacement.v1');
  assert.equal(await readFile(path, 'utf8'), raw, 'preview never writes');
  assert.equal((await journal.readAll()).length, eventCount, 'preview emits no mutation events');
  for (const flag of ['--remove-source-edit', '--remove-address', '--remove-model-group', '--remove-model-group-edit']) {
    await assert.rejects(runAdminCommand(['preview', flag, 'unused'], replacementBackends, env, installed), /unknown or duplicate catalogue option/);
  }
  await assert.rejects(runAdminCommand(['reset-preview'], replacementBackends, env, installed), /unknown catalogue command/);
  await assert.rejects(runAdminCommand(['apply'], replacementBackends, env, installed), /catalogue apply requires --acknowledge <reviewDigest>/);
  assert.equal(await readFile(path, 'utf8'), raw, 'an apply without the review digest writes nothing');
  await runAdminCommand(['apply', '--acknowledge', preview.reviewDigest], replacementBackends, env, installed);
  const applyRequest = (await requestedEvents(journal)).at(-1)!;
  assert.equal(applyRequest.resource.id, 'catalogue.update');
  assert.deepEqual(applyRequest.data.changedFields, ['compiledAuthoring']);
  assert.deepEqual((await store.read())?.config, current.config, 'replacement preserves gateway settings and key scopes');
  const baseline = (await store.read())!;
  const concurrent = nextStoreState(baseline, { ...baseline });
  const raced = { ...replacementBackends, configStore: { ...store, async write(candidate: StoreState, options: Parameters<typeof store.write>[1]) {
    const other = createTestFileStore(path, env, installed);
    await other.read();
    await other.write(concurrent, { guard: unchangedStoreStateGuard(baseline) });
    await store.write(candidate, options);
  } } };
  const again = JSON.parse(await runAdminCommand(['preview'], raced, env, installed)) as { reviewDigest: string };
  await assert.rejects(runAdminCommand(['apply', '--acknowledge', again.reviewDigest], raced, env, installed), /configuration documents changed|durable state changed/);
  assert.deepEqual(await store.read(), concurrent, 'the concurrent durable winner is preserved');
  assert.ok((await journal.readAll()).some((entry) => {
    const event = entry.record as Record<string, any>;
    return event.eventType === 'control.change.completed' && event.data.outcome === 'failed';
  }), 'refused publication is audited');
});
