import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { onTestFinished, test } from 'vitest';
import { sql } from 'kysely';
import { createPostgresDatabase, createPostgresConfigDocumentPairStore, runMigrations } from '@tokedex/adapter-postgres';
import { sealArtifact } from '@tokedex/provider-configuration';
import { authoringDigest, createAdminConfiguration, operatorRoutedGroups } from '../compiled/admin-configuration.js';
import { createAdminAddressManager } from '../compiled/admin-addresses.js';
import { createInMemoryAuditJournal } from '@tokedex/ports';
import { createSplitConfigStore } from './split-store.js';
import { initialStoreState, nextStoreState } from './store-state.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { testEnv } from '../test-env.fixtures.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { startStandaloneServer } from '../runtime/standalone.js';
import type { Backends } from '../runtime/backends.js';
import { workspacesComposition } from '../access/access.fixtures.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';

const url = process.env.TOKEDEX_TEST_DATABASE_URL;
for (const kind of ['unparseable', 'digest', 'seal'] as const) {
  test(`two Postgres replicas rebuild a ${kind} catalogue once, leaving the operator row unchanged`,
    async (t) => {
      const schema = `catalogue_pair_${randomUUID().replaceAll('-', '')}`;
      const database = createPostgresDatabase({ url: url!, schema });
      const replica = createPostgresDatabase({ url: url!, schema });
      onTestFinished(async () => {
        await replica.close();
        await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(database.db);
        await database.close();
      });
      await runMigrations(database.db, schema, 'auto');
      const installed = defaultTestAuthority();
      const env = testEnv({ TOKEDEX_OBSERVABILITY: '0' });
      const pair = createPostgresConfigDocumentPairStore(database.db, { location: database.location });
      const warnings: string[] = [];
      const store = createSplitConfigStore(pair, env, installed, (message) => warnings.push(message));
      await store.createIfAbsent(initialStoreState(initializeAdminState({ config: { server: { port: 0,
        masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', env) } }, credentialVersions: { RETAINED: 9 } }, installed)));
      const operatorRow = () => database.db.selectFrom('aa_config_documents').selectAll().where('name', '=', 'gateway').executeTakeFirstOrThrow();
      const before = await operatorRow();
      const damaged = JSON.parse((await database.db.selectFrom('aa_config_documents').select('document').where('name', '=', 'gateway.catalogue').executeTakeFirstOrThrow()).document);
      if (kind === 'digest') damaged.digest = `sha256:${'0'.repeat(64)}`;
      if (kind === 'seal') {
        damaged.authoring.adapterRegistry.manifests[0].operations[0].degradationRules[0].when.semanticFeatureId = 'operational.retired-feature';
        damaged.digest = authoringDigest(damaged.authoring);
      }
      const bad = kind === 'unparseable' ? '{ synthetic truncated catalogue\n' : JSON.stringify(damaged);
      await database.db.updateTable('aa_config_documents').set({ document: bad }).where('name', '=', 'gateway.catalogue').execute();
      const stores = [store, createSplitConfigStore(createPostgresConfigDocumentPairStore(replica.db, { location: replica.location }), env, installed, (message) => warnings.push(message))];
      const servers = await Promise.all(stores.map((current) => startStandaloneServer({ store: current, compiled: installed, baseEnv: env,
        custody: testCredentialCustody(), userManagement: workspacesComposition(), dataPlane: { warn: (message) => warnings.push(message) }, manualPolls: true,
        backends: { contract: { configShared: true, configPollIntervalMs: 2_000, continuationTtlMs: 60_000 },
          auditJournal: createInMemoryAuditJournal(), journalDir: '/synthetic/events' } as unknown as Backends,
      })));
      onTestFinished(async () => { await Promise.all(servers.map((server) => server.close())); });
      const hash = createHash('sha256').update(bad).digest('hex');
      const backupName = `gateway.catalogue.unreadable-${hash.slice(0, 16)}`;
      const backup = await database.db.selectFrom('aa_config_documents').selectAll().where('name', '=', backupName).executeTakeFirstOrThrow();
      assert.equal(backup.document, bad);
      assert.deepEqual(await operatorRow(), before);
      assert.equal(warnings.filter((warning) => warning.startsWith('{') && JSON.parse(warning).event === 'catalogue_rebuilt').length, 1);
      const states = await Promise.all(stores.map((current) => current.read()));
      assert.deepEqual(states[0], states[1]);
      assert.equal(states[0]?.catalogueRecovery?.backup, backupName);
      assert.equal(states[0]?.catalogueRecovery?.reason, kind === 'unparseable' ? kind : 'seal mismatch');
      const catalogue = await database.db.selectFrom('aa_config_documents').selectAll().where('name', '=', 'gateway.catalogue').executeTakeFirstOrThrow();
      await database.db.updateTable('aa_config_documents').set({ document: bad }).where('name', '=', 'gateway.catalogue').execute();
      await store.readAtStartup();
      assert.deepEqual(await database.db.selectFrom('aa_config_documents').selectAll().where('name', '=', backupName).executeTakeFirstOrThrow(), backup,
        'identical backup insert leaves every column untouched');
      await database.db.updateTable('aa_config_documents').set({ document: 'different bytes' }).where('name', '=', backupName).execute();
      await database.db.updateTable('aa_config_documents').set({ document: bad }).where('name', '=', 'gateway.catalogue').execute();
      await assert.rejects(store.readAtStartup(), /backup collision/);
      assert.equal((await database.db.selectFrom('aa_config_documents').select('document').where('name', '=', 'gateway.catalogue').executeTakeFirstOrThrow()).document, bad);
      assert.deepEqual(await operatorRow(), before);
      assert.notEqual(catalogue.document, bad);
    });
}


test('Postgres pair reads do not wait for another replica holding the publication lock',
  async (t) => {
    const schema = `catalogue_read_${randomUUID().replaceAll('-', '')}`;
    const database = createPostgresDatabase({ url: url!, schema });
    const locker = createPostgresDatabase({ url: url!, schema });
    onTestFinished(async () => {
      await locker.close();
      await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(database.db);
      await database.close();
    });
    await runMigrations(database.db, schema, 'auto');
    const pair = createPostgresConfigDocumentPairStore(database.db, { location: database.location });
    const bytes = { operator: 'synthetic-operator', catalogue: 'synthetic-catalogue' };
    await pair.transaction(() => ({ ...bytes, result: undefined }));
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let announce = () => {};
    const acquired = new Promise<void>((resolve) => { announce = resolve; });
    const locked = locker.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext('gateway'))`.execute(trx);
      announce();
      await gate;
    });
    await acquired;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const read = await Promise.race([pair.read(), new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('pair read waited for the publication lock')), 2_000);
      })]);
      assert.deepEqual(read, bytes);
    } finally {
      clearTimeout(timer);
      release();
      await locked;
    }
  });

test('an out-of-sync Postgres catalogue stays byte-identical on read and startup until catalogue rebuild backs it up',
  async (t) => {
    const schema = `catalogue_newer_${randomUUID().replaceAll('-', '')}`;
    const database = createPostgresDatabase({ url: url!, schema });
    onTestFinished(async () => {
      await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(database.db);
      await database.close();
    });
    await runMigrations(database.db, schema, 'auto');
    const installed = defaultTestAuthority();
    const env = testEnv();
    const pair = createPostgresConfigDocumentPairStore(database.db, { location: database.location });
    const older = createSplitConfigStore(pair, env, installed);
    await older.createIfAbsent(initialStoreState(initializeAdminState({ config: { server: { port: 0,
      masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', env) } } }, installed)));
    const catalogue = JSON.parse((await pair.read()).catalogue!);
    const { revision: _revision, contentDigest: _digest, ...registry } = catalogue.authoring.adapterRegistry;
    catalogue.authoring.adapterRegistry = sealArtifact('adapter-registry-snapshot.v1', {
      ...registry, revisionInputs: { authorityRevision: 'synthetic-newer-binary' },
    });
    catalogue.digest = authoringDigest(catalogue.authoring);
    await database.db.updateTable('aa_config_documents').set({ document: JSON.stringify(catalogue) }).where('name', '=', 'gateway.catalogue').execute();
    const before = await database.db.selectFrom('aa_config_documents').selectAll().orderBy('name').execute();
    const bytes = JSON.stringify(catalogue);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const outOfSync = (error: Error) => {
      for (const line of ["The stored catalogue and this gateway's catalogue are out of sync", `Stored catalogue: ${pair.catalogueLocation}`,
        `Stored catalogue revision: ${catalogue.digest}`, `File digest for rebuild: ${digest}`,
        'Keys, users and settings are safe; nothing was changed.', 'catalogue status --json',
        `cli.js catalogue rebuild --acknowledge ${digest}`, 'upgrade this gateway or restore a backup instead']) {
        assert.ok(error.message.includes(line), `missing ${JSON.stringify(line)} in ${error.message}`);
      }
      return true;
    };
    await assert.rejects(older.read(), outOfSync);
    await assert.rejects(older.readAtStartup(), outOfSync);
    assert.ok(await older.revision());
    assert.deepEqual(await database.db.selectFrom('aa_config_documents').selectAll().orderBy('name').execute(), before);

    const operator = (await pair.read()).operator;
    const { recovery } = await (await older.prepareCatalogueRebuild(digest)).persist();
    const backupName = `gateway.catalogue.unreadable-${digest.slice(0, 16)}`;
    assert.deepEqual({ hash: recovery.hash, backup: recovery.backup, reason: recovery.reason }, { hash: digest, backup: backupName, reason: 'schema' });
    const backup = await database.db.selectFrom('aa_config_documents').select('document').where('name', '=', backupName).executeTakeFirstOrThrow();
    assert.equal(backup.document, bytes);
    assert.equal((await pair.read()).operator, operator);
    const restarted = (await createSplitConfigStore(pair, env, installed).readAtStartup())!;
    assert.deepEqual(restarted.catalogueRecovery, recovery);
    assert.deepEqual(restarted.catalogueAuthoring, installed.authoring);
  });

test('a provider order saved through one Postgres replica is read by the other from the operator row, and clearing it removes it', async () => {
  const schema = `provider_order_${randomUUID().replaceAll('-', '')}`;
  const database = createPostgresDatabase({ url: url!, schema });
  const replica = createPostgresDatabase({ url: url!, schema });
  onTestFinished(async () => {
    await replica.close();
    await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(database.db);
    await database.close();
  });
  await runMigrations(database.db, schema, 'auto');
  const installed = defaultTestAuthority();
  const env = testEnv({ TOKEDEX_OBSERVABILITY: '0' });
  const [writer, reader] = [database, replica].map((current) => createSplitConfigStore(createPostgresConfigDocumentPairStore(current.db, { location: current.location }), env, installed));
  await writer!.createIfAbsent(initialStoreState(initializeAdminState({ config: { server: { port: 0,
    masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', env) } } }, installed)));
  // Any Group several providers serve, by trait.
  const compiled = createAdminConfiguration(installed.authoring).compiled;
  const providerOf = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment.providerId]));
  const providersOf = (deploymentIds: readonly string[]) => [...new Set(deploymentIds.map((id) => providerOf.get(id)!))];
  const group = compiled.deploymentGroups.find((row) => row.enabled && providersOf(row.deploymentIds).length >= 2);
  assert.ok(group, 'a Group several providers serve');
  const providers = providersOf(group.deploymentIds);
  const providerOrder = [providers.at(-1)!];
  const row = (name: string) => database.db.selectFrom('aa_config_documents').selectAll().where('name', '=', name).executeTakeFirstOrThrow();
  const catalogue = await row('gateway.catalogue');
  const manager = createAdminAddressManager(installed);
  const before = (await writer!.read())!;
  await writer!.write(nextStoreState(before, manager.editSource(before, group.groupId, { routing: { providerOrder } })));
  // The other replica reads the operator's order from the shared operator row; the catalogue row is untouched.
  const read = (await reader!.read())!;
  assert.deepEqual(read.adminConfiguration!.aliases.sourceEdits[group.groupId], { routing: { providerOrder } });
  assert.deepEqual((JSON.parse((await row('gateway')).document) as { adminConfiguration: { aliases: { sourceEdits: unknown } } }).adminConfiguration.aliases.sourceEdits,
    { [group.groupId]: { routing: { providerOrder } } });
  assert.deepEqual(await row('gateway.catalogue'), catalogue);
  assert.deepEqual(operatorRoutedGroups(installed.authoring, read.adminConfiguration!.aliases), [{ groupId: group.groupId, defaultProviderOrder: providers }]);
  // Cleared from that replica, the first reads no order.
  await reader!.write(nextStoreState(read, manager.editSource(read, group.groupId, { routing: null })));
  const cleared = (await writer!.read())!;
  assert.equal(cleared.adminConfiguration!.aliases.sourceEdits[group.groupId], undefined);
  assert.deepEqual(operatorRoutedGroups(installed.authoring, cleared.adminConfiguration!.aliases), []);
});
