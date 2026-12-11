import { afterAll, beforeAll, describe, it, onTestFinished, vi } from 'vitest';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { testEnv } from '../test-env.fixtures.js';
import type { StoreState } from '../config/store-state.js';
import { accessStoresOf, createBackendsFromEnv, resolveBackendsContract, type Backends } from './backends.js';
import { initializeAdminState, prepareAdminUpdate } from '../compiled/admin-lifecycle.js';
import { authoringDigest, createAdminConfiguration } from '../compiled/admin-configuration.js';
import { sealArtifact } from '@tokedex/provider-configuration';
import { nextStoreState } from '../config/store-state.js';
import { createSplitConfigStore } from '../config/split-store.js';
import { startStandaloneServer } from './standalone.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { runAdminCommand } from '../compiled/admin-command.js';
import { reviewedSourceGroup, defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import { createTestFileStore } from '../config/file-store.fixtures.js';
import { loadDatabaseSync } from '../sqlite/load-database-sync.js';
import { runNamespacedSqliteMigrations } from '../sqlite/namespaced-migrations.js';
import { InMemoryKeyWrapper } from '@tokedex/credential-envelope';
import type { SpendAlert } from '@tokedex/ports';
import { MASTER } from '../access/access.fixtures.js';
import { newEntityId } from '../access/contract/index.js';
import { bootAccessAuthority, startAccessRuntime, type AccessRuntime } from '../access/runtime.js';
import { slackHookUrl, slackMessageOf, startSlackMock } from '../access/alerts/alerts.fixtures.js';
import { alertSecretSlot, sealAlertField } from '../access/alerts/channel-secrets.js';
import { readSpendAlertsConfig } from '../access/alerts/config.js';
import { createSpendAlertsPlane, type SpendAlertsPlane } from '../access/alerts/plane.js';

// The env contract is pure and validated before anything opens; the embedded
// mode opens against a temp directory; the database and Redis modes run only
// against real services named by TOKEDEX_TEST_DATABASE_URL and
// TOKEDEX_TEST_REDIS_URL.

const SHARED = {
  TOKEDEX_FINGERPRINT_KEY: 'f'.repeat(64),
  TOKEDEX_VERIFIER_ROOT: 'a'.repeat(64),
  TOKEDEX_KEK_DIR: '/var/lib/tokedex/kek',
};

describe('backends contract', () => {

  it('reads the continuation ceilings and keeps them behind a shared store', () => {
    const capped = resolveBackendsContract({
      TOKEDEX_CONTINUATION_MAX_RECORDS: '4096',
      TOKEDEX_CONTINUATION_MAX_RECORDS_PER_OWNER: '256',
      TOKEDEX_CONTINUATION_MAX_BYTES: '1048576',
      TOKEDEX_CONTINUATION_MAX_BYTES_PER_OWNER: '65536',
    }, { storePath: '/tmp/aa/config.json' });
    assert.deepEqual(capped.continuationCapacity, { maxRecords: 4_096, maxRecordsPerOwner: 256, maxBytes: 1_048_576, maxBytesPerOwner: 65_536 });
    assert.deepEqual(resolveBackendsContract({}, { storePath: '/tmp/aa/config.json' }).continuationCapacity, {});
    assert.throws(() => resolveBackendsContract({ TOKEDEX_CONTINUATION_MAX_RECORDS_PER_OWNER: '0' }), /must be a positive integer/);
    // The Postgres and Redis stores carry their own capacity ledger, so the
    // ceilings apply there too and are no longer reported as ignored.
    const shared = resolveBackendsContract({ TOKEDEX_REDIS_URL: 'redis://cache:6379', TOKEDEX_CONTINUATION_MAX_RECORDS_PER_OWNER: '256' });
    assert.equal(shared.continuationCapacity.maxRecordsPerOwner, 256);
    assert.ok(!shared.ignored.includes('TOKEDEX_CONTINUATION_MAX_RECORDS_PER_OWNER'));
  });



  it('refuses a database whose replicas would never poll each other', () => {
    // Unpolled, a key disabled or revoked on one replica would keep working on the others until they restart or write.
    assert.throws(() => resolveBackendsContract({ TOKEDEX_DATABASE_URL: 'postgres://db/aa', TOKEDEX_CONFIG_POLL_INTERVAL_MS: '0', ...SHARED }), {
      name: 'GatewayError',
      kind: 'Configuration',
      message: /TOKEDEX_DATABASE_URL is set, so TOKEDEX_CONFIG_POLL_INTERVAL_MS must be positive/,
    });
    const polled = resolveBackendsContract({ TOKEDEX_DATABASE_URL: 'postgres://db/aa', TOKEDEX_CONFIG_POLL_INTERVAL_MS: '250', ...SHARED });
    assert.deepEqual([polled.configShared, polled.configPollIntervalMs], [true, 250]);
    assert.equal(resolveBackendsContract({ TOKEDEX_DATABASE_URL: 'postgres://db/aa', ...SHARED }).configPollIntervalMs, 2_000);
    // Without a database nothing is shared, so the interval has no effect.
    const embedded = resolveBackendsContract({ TOKEDEX_CONFIG_POLL_INTERVAL_MS: '0' }, { storePath: '/tmp/aa/config.json' });
    assert.deepEqual([embedded.configShared, embedded.ignored], [false, ['TOKEDEX_CONFIG_POLL_INTERVAL_MS']]);
  });

  it('refuses a poll interval too long for a timer, which Node would run every millisecond instead', () => {
    assert.throws(() => resolveBackendsContract({ TOKEDEX_DATABASE_URL: 'postgres://db/aa', TOKEDEX_CONFIG_POLL_INTERVAL_MS: '2147483648', ...SHARED }), {
      name: 'GatewayError',
      kind: 'Configuration',
      message: /TOKEDEX_CONFIG_POLL_INTERVAL_MS must be at most 2147483647/,
    });
    assert.equal(resolveBackendsContract({ TOKEDEX_DATABASE_URL: 'postgres://db/aa', TOKEDEX_CONFIG_POLL_INTERVAL_MS: '2147483647', ...SHARED }).configPollIntervalMs, 2_147_483_647);
  });


  it('describes the redis-only and combined modes', () => {
    const redisOnly = resolveBackendsContract({ TOKEDEX_REDIS_URL: 'redis://cache:6379', TOKEDEX_HEALTH_SYNC_INTERVAL_MS: '500' });
    assert.equal(redisOnly.mode, 'redis');
    assert.equal(redisOnly.healthSyncIntervalMs, 500);
    assert.ok(redisOnly.cautions.some((caution) => /stay local files/.test(caution)));
    const both = resolveBackendsContract({ TOKEDEX_DATABASE_URL: 'postgresql://db/aa', TOKEDEX_REDIS_URL: 'rediss://cache', TOKEDEX_REPLICA_ID: 'pod-1', ...SHARED });
    assert.equal(both.mode, 'postgres+redis');
    assert.equal(both.replicaId, 'pod-1');
    // Shared state is fully configured, so the only caution left is the
    // capability the shared continuation stores do not carry.
    assert.deepEqual(both.cautions, [
      'shared continuation store: public tool replay custody is unavailable; it stays per replica only on the file backend',
    ]);
  });

  it('refuses malformed values loudly', () => {
    assert.throws(() => resolveBackendsContract({ TOKEDEX_DATABASE_URL: 'mysql://db/aa', ...SHARED }), /must use postgres:/);
    assert.throws(() => resolveBackendsContract({ TOKEDEX_REDIS_URL: 'not a url' }), /must be a URL/);
    assert.throws(() => resolveBackendsContract({ TOKEDEX_DATABASE_URL: 'postgres://db/aa', TOKEDEX_DATABASE_MIGRATE: 'yes', ...SHARED }), /must be auto, check or off/);
    assert.throws(() => resolveBackendsContract({ TOKEDEX_CONTINUATION_TTL_SECONDS: '-1' }), /non-negative integer/);
  });
});

describe('a backend open that fails part way', () => {
  // A Redis client on a refused loopback port fails its ping and then
  // reconnects for ever unless it is closed; no Redis server is involved.
  it('closes what it opened and rethrows, so a short-lived process exits', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'aa-backends-partial-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const source = `import { createBackendsFromEnv } from ${JSON.stringify(new URL('./backends.ts', import.meta.url).href)};
try { await createBackendsFromEnv(process.env, { storePath: ${JSON.stringify(join(root, 'config.json'))}, warn: () => {} }); console.log('opened'); }
catch (error) { console.log(JSON.stringify({ refused: error.name })); }`;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], {
      env: { PATH: process.env.PATH ?? '', HOME: root, TOKEDEX_REDIS_URL: 'redis://127.0.0.1:1' },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    const exited = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(false); }, 30_000);
      child.once('exit', () => { clearTimeout(timer); resolve(true); });
    });
    assert.equal(exited, true, `the process stayed alive after the open failed: ${stdout}`);
    assert.deepEqual(JSON.parse(stdout.trim()), { refused: 'MaxRetriesPerRequestError' }, 'the original error propagates');
  });
});

describe('embedded backends', () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'aa-backends-'));
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('refuses a TOKEDEX_MASTER_KEY_SAVE that is not on or off before it opens a store', async () => {
    const directory = join(root, 'unreadable-save-switch');
    await assert.rejects(createBackendsFromEnv(testEnv({ TOKEDEX_MASTER_KEY_SAVE: 'maybe' }), { storePath: join(directory, 'config.json'), warn: () => undefined }),
      /TOKEDEX_MASTER_KEY_SAVE must be on or off/u);
    await assert.rejects(stat(directory), { code: 'ENOENT' });
  });

  it('opens the file store, the access store, local blobs and in-memory queue with no drivers', async () => {
    const warnings: string[] = [];
    const env = testEnv({ TOKEDEX_DATABASE_POOL_MAX: '3' });
    const backends = await createBackendsFromEnv(env, { storePath: join(root, 'config.json'), warn: (message) => warnings.push(message), installed: defaultTestAuthority() });
    try {
      assert.equal(backends.mode, 'embedded');
      assert.deepEqual(await backends.readiness(), []);
      assert.equal(backends.auditJournal, undefined);
      assert.equal(backends.observability, undefined);
      assert.equal(backends.healthReplication, undefined);
      assert.equal(backends.journalDir, join(root, 'events'));
      assert.match(warnings[0] ?? '', /TOKEDEX_DATABASE_POOL_MAX is set but has no effect/);
      const state: StoreState = {
        config: {  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('m', env) } },
      };
      assert.equal(await backends.configStore.createIfAbsent(state), true);
      assert.equal(await backends.configStore.createIfAbsent(state), false);
      assert.equal(typeof (await backends.configStore.revision()), 'string');
      await backends.blobStore.put('k/v', new Uint8Array([1]));
      assert.deepEqual(await backends.blobStore.list(), ['k/v']);
      assert.ok(backends.describe().some((line) => line.startsWith('config store: file ')));
      // User management's stores sit beside the config store, opened on first use.
      assert.ok(!backends.describe().some((line) => line.startsWith('access store:')));
      const opened = await backends.openAccess();
      assert.equal(opened.backend, 'sqlite');
      for (const store of ['access store', 'spend ledger', 'spend alerts']) assert.ok(backends.describe().includes(`${store}: sqlite ${join(root, 'access.sqlite')}`), store);
      assert.ok((await opened.alerts.meta()).installedAt > 0, 'the alert store shares the file');
      assert.equal((await accessStoresOf(backends)).spendSpillDir, join(root, 'spend-unwritten'));
      assert.ok(backends.describe().includes(`unwritten spend: ${join(root, 'spend-unwritten')}`));
      assert.deepEqual(await backends.migrate('auto'), { applied: [], pending: [] });
    } finally {
      await backends.close();
    }
  });

  it('initializes absent state, applies a readable predecessor and requires backed-up rebuild for obsolete bytes', async () => {
    const dir = await mkdtemp(join(root, 'catalogue-'));
    const path = join(dir, 'config.json');
    const cataloguePath = join(dir, 'catalogue.json');
    const installed = defaultTestAuthority();
    const env = testEnv({ TOKEDEX_CONTROL_JOURNAL_MODE: 'local-required' });
    const backends = await createBackendsFromEnv(env, { storePath: path, warn: () => undefined, installed });
    const command = (...args: string[]) => runAdminCommand(args, backends, env, installed);
    try {
      assert.equal(await backends.configStore.readAtStartup!(), undefined);
      for (const verb of ['preview', 'apply']) await assert.rejects(command(verb), /no saved operator configuration/);
      await assert.rejects(stat(path), { code: 'ENOENT' });
      await assert.rejects(stat(cataloguePath), { code: 'ENOENT' });
      assert.equal(await backends.configStore.createIfAbsent(initializeAdminState({
        config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', env) } }, 
      }, installed)), true);
      const operator = await readFile(path, 'utf8');
      const earlier = JSON.parse(await readFile(cataloguePath, 'utf8'));
      const { revision: _revision, contentDigest: _digest, ...tenant } = earlier.authoring.tenantConfiguration;
      tenant.deploymentGroups[0].discovery.listed = !tenant.deploymentGroups[0].discovery.listed;
      earlier.authoring.tenantConfiguration = sealArtifact('tenant-configuration.v1', tenant);
      earlier.digest = authoringDigest(earlier.authoring);
      assert.notEqual(earlier.digest, authoringDigest(installed.authoring));
      const readableBytes = JSON.stringify(earlier);
      await writeFile(cataloguePath, readableBytes);
      const preview = JSON.parse(await command('preview'));
      assert.equal(preview.previousCatalogueRevision, createHash('sha256').update(readableBytes).digest('hex'));
      assert.equal(preview.candidateDigest, authoringDigest(installed.authoring));
      await command('apply', '--acknowledge', preview.reviewDigest);
      assert.deepEqual((await backends.configStore.read())!.catalogueAuthoring, installed.authoring);
      assert.equal(await readFile(path, 'utf8'), operator);
      const obsolete = JSON.stringify({ schemaVersion: 'obsolete', authoring: { unknownField: 'retired' } });
      await writeFile(cataloguePath, obsolete);
      const digest = createHash('sha256').update(obsolete).digest('hex');
      const backup = `${cataloguePath}.unreadable-${digest.slice(0, 16)}`;
      for (const verb of ['preview', 'apply']) {
        await assert.rejects(command(verb), new RegExp(`catalogue rebuild --acknowledge ${digest}`));
        assert.equal(await readFile(cataloguePath, 'utf8'), obsolete);
        assert.equal(await readFile(path, 'utf8'), operator);
        await assert.rejects(stat(backup), { code: 'ENOENT' });
      }
      const rebuilt = JSON.parse(await command('rebuild', '--acknowledge', digest));
      assert.equal(rebuilt.recovery.hash, digest);
      assert.equal(rebuilt.recovery.backup, backup);
      assert.equal(await readFile(backup, 'utf8'), obsolete);
      assert.equal(await readFile(path, 'utf8'), operator);
      assert.deepEqual((await backends.configStore.read())!.catalogueAuthoring, installed.authoring);
    } finally { await backends.close(); }
  });

  it('tries a failed access store again, closes one that opens after close, and logs a close that fails', async () => {
    const dir = await mkdtemp(join(root, 'lifecycle-'));
    const blocked = join(dir, 'blocked');
    await writeFile(blocked, 'not a directory');
    const warnings: string[] = [];
    const env = testEnv({ TOKEDEX_ACCESS_STORE_PATH: join(blocked, 'access.sqlite') });
    const backends = await createBackendsFromEnv(env, { storePath: join(dir, 'config.json'), warn: (message) => warnings.push(message), installed: defaultTestAuthority() });
    try {
      await assert.rejects(backends.openAccess(), /could not be opened/);
      // The failure is not remembered: once the path is usable, the next call opens it.
      await rm(blocked);
      await mkdir(blocked);
      const opened = await backends.openAccess();
      assert.equal(await backends.openAccess(), opened, 'one pair of stores, however often asked');
      const close = opened.store.close.bind(opened.store);
      opened.store.close = async () => {
        await close();
        throw new Error('disk went away');
      };
    } finally {
      await backends.close();
    }
    assert.deepEqual(warnings.filter((line) => /did not close cleanly/.test(line)), ['[tokedex] a backend did not close cleanly: disk went away']);

    // A store that refuses to open after the others did hands none of them out.
    const newer = await createBackendsFromEnv(testEnv({ TOKEDEX_ACCESS_STORE_PATH: join(dir, 'newer.sqlite') }), { storePath: join(dir, 'newer.json'), warn: () => undefined });
    try {
      const DatabaseSync = await loadDatabaseSync();
      const file = new DatabaseSync(join(dir, 'newer.sqlite'));
      runNamespacedSqliteMigrations(file, 'alerts', [{ name: '9999_from_a_newer_gateway', statements: [] }]);
      file.close();
      await assert.rejects(newer.openAccess(), /alerts schema is newer than this gateway/);
      assert.ok(!newer.describe().some((line) => /^(access store|spend ledger|spend alerts):/.test(line)));
      const cleared = new DatabaseSync(join(dir, 'newer.sqlite'));
      cleared.prepare("DELETE FROM aa_migrations WHERE namespace = 'alerts'").run();
      cleared.close();
      assert.equal((await newer.openAccess()).backend, 'sqlite', 'and the next try opens all three');
    } finally {
      await newer.close();
    }

    // A close that runs while the stores open leaves none of them open.
    const late = await createBackendsFromEnv(testEnv({ TOKEDEX_ACCESS_STORE_PATH: join(dir, 'late.sqlite') }), { storePath: join(dir, 'late.json'), warn: () => undefined, installed: defaultTestAuthority() });
    const opening = late.openAccess();
    await late.close();
    await assert.rejects(opening, /closed while the access store was opening/);
    assert.ok(!late.describe().some((line) => line.startsWith('access store:')));
  });
});

const DATABASE_URL = process.env.TOKEDEX_TEST_DATABASE_URL;
const REDIS_URL = process.env.TOKEDEX_TEST_REDIS_URL;

describe('shared backends', () => {
  it('applies Postgres audit retention at startup and while replicas are idle', async () => {
    const schema = `aa_audit_retention_${Date.now().toString(36)}`;
    const env = testEnv({ ...SHARED, TOKEDEX_DATABASE_URL: DATABASE_URL ?? '', TOKEDEX_DATABASE_SCHEMA: schema });
    const boundedEnv = { ...env, TOKEDEX_CONTROL_JOURNAL_MAX_AGE_SECONDS: '2', TOKEDEX_CONTROL_JOURNAL_MAX_EVENTS: '2' };
    let now = Date.now();
    const options = { now: () => now, installed: defaultTestAuthority(), warn: () => undefined };
    let before: Backends | undefined;
    let after: Backends | undefined;
    try {
      before = await createBackendsFromEnv(env, options);
      await before.auditJournal!.append({ eventType: 'synthetic-expired' });
      now += 3_000;
      for (const eventType of ['synthetic-first', 'synthetic-second', 'synthetic-third']) {
        await before.auditJournal!.append({ eventType });
      }
      await before.close();
      before = undefined;

      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      after = await createBackendsFromEnv(boundedEnv, options);
      const journal = after.auditJournal!;
      assert.deepEqual((await journal.readAll()).map((entry) => entry.sequence), [3, 4]);

      const prune = vi.spyOn(journal, 'prune');
      assert.equal((await journal.append({ eventType: 'synthetic-next' })).sequence, 5);
      await vi.advanceTimersByTimeAsync(2_000);
      assert.equal(prune.mock.calls.length, 1);
      await prune.mock.results[0]!.value;
      assert.deepEqual((await journal.readAll()).map((entry) => entry.sequence), [4, 5]);

      now += 3_000;
      await vi.advanceTimersByTimeAsync(2_000);
      assert.equal(prune.mock.calls.length, 2);
      await prune.mock.results[1]!.value;
      assert.deepEqual(await journal.readAll(), []);
      assert.equal((await journal.append({ eventType: 'synthetic-after-sweep' })).sequence, 6);

      await after.close();
      after = undefined;
      await vi.advanceTimersByTimeAsync(2_000);
      assert.equal(prune.mock.calls.length, 2, 'closing the backend stops retention before releasing its pool');
    } finally {
      await after?.close();
      vi.useRealTimers();
      await before?.close();
      const { sql } = await import('kysely');
      const { createPostgresDatabase } = await import('@tokedex/adapter-postgres');
      const database = createPostgresDatabase({ url: DATABASE_URL ?? '', schema: 'public' });
      try {
        await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(database.db);
      } finally {
        await database.close();
      }
    }
  });

  it('open Postgres and Redis backends from the contract', async (t) => {
    const env = testEnv({
      TOKEDEX_DATABASE_URL: DATABASE_URL ?? '',
      TOKEDEX_DATABASE_SCHEMA: `aa_backends_${Date.now().toString(36)}`,
      TOKEDEX_REDIS_URL: REDIS_URL ?? '',
      TOKEDEX_REDIS_KEY_PREFIX: `aa-backends-test-${Date.now().toString(36)}:`,
      TOKEDEX_FINGERPRINT_KEY: 'f'.repeat(64),
      TOKEDEX_KEK_DIR: '/tmp/aa-kek',
    });
    const installed = defaultTestAuthority();
    const backends = await createBackendsFromEnv(env, { warn: () => undefined, installed });
    try {
      assert.equal(backends.mode, 'postgres+redis');
      assert.deepEqual(await backends.readiness(), []);
      assert.notEqual(backends.auditJournal, undefined);
      assert.notEqual(backends.observability, undefined);
      assert.notEqual(backends.healthReplication, undefined);
      const access = await backends.openAccess();
      assert.equal(access.backend, 'postgres');
      assert.ok((await access.alerts.meta()).installedAt > 0);
      assert.ok(backends.describe().includes('spend alerts: postgres (migrations: 3 applied, 0 pending)'));
      assert.equal(await backends.configStore.read(), undefined);
      const initial = initializeAdminState({
        config: { server: { port: 4567, masterKeyVerifier: computeMasterKeyVerifier('synthetic-shared-admin', env) } },
      }, installed);
      await backends.configStore.write(initial);
      const durable = (await backends.configStore.read())!;
      const { adminConfiguration: _removed, ...downgrade } = durable;
      await assert.rejects(backends.configStore.write(nextStoreState(durable, downgrade)), /admin|downgrade/i);
      assert.deepEqual(await backends.configStore.read(), durable);
      const { sql: query } = await import('kysely');
      const postgresPair = await import('@tokedex/adapter-postgres');
      const pairDatabase = postgresPair.createPostgresDatabase({ url: DATABASE_URL ?? '', schema: env['TOKEDEX_DATABASE_SCHEMA']! });
      onTestFinished(() => pairDatabase.close());
      const operatorRow = () => pairDatabase.db.selectFrom('aa_config_documents').selectAll().where('name', '=', 'gateway').executeTakeFirstOrThrow();
      const originalOperator = await operatorRow();
      const disabled = createAdminConfiguration(installed.authoring, {
        sourceEdits: { [reviewedSourceGroup(installed, 'openai.responses').groupId]: { enabled: false } }, addresses: {},
      });
      const update = prepareAdminUpdate(durable, { authoring: disabled.compiledAuthoring, admit: installed.admit });
      assert.equal(update.review.compatible, false);
      const accepted = nextStoreState(durable, update.candidate);
      await backends.configStore.write(accepted);
      assert.deepEqual(await backends.configStore.read(), accepted, 'Postgres commits exactly the accepted admin publication');
      assert.deepEqual(await operatorRow(), originalOperator, 'catalogue publication leaves all operator row columns untouched');
      const preview = JSON.parse(await runAdminCommand(['preview'], backends, env, installed));
      assert.equal(preview.requiresAcknowledgment, undefined);
      await runAdminCommand(['apply', '--acknowledge', preview.reviewDigest], backends, env, installed);
      assert.deepEqual(await operatorRow(), originalOperator, 'readable catalogue apply leaves all operator row columns untouched');
      const obsolete = JSON.stringify({ schemaVersion: 'obsolete', authoring: { unknownField: 'retired' } });
      await query`UPDATE aa_config_documents SET document = ${obsolete} WHERE name = 'gateway.catalogue'`.execute(pairDatabase.db);
      const catalogueRow = () => pairDatabase.db.selectFrom('aa_config_documents').selectAll().where('name', '=', 'gateway.catalogue').executeTakeFirstOrThrow();
      const originalCatalogue = await catalogueRow();
      const digest = createHash('sha256').update(obsolete).digest('hex');
      const backupName = `gateway.catalogue.unreadable-${digest.slice(0, 16)}`;
      for (const verb of ['preview', 'apply']) {
        await assert.rejects(runAdminCommand([verb], backends, env, installed), new RegExp(`catalogue rebuild --acknowledge ${digest}`));
        assert.deepEqual(await catalogueRow(), originalCatalogue);
        assert.deepEqual(await operatorRow(), originalOperator);
        assert.equal(await pairDatabase.db.selectFrom('aa_config_documents').select('document').where('name', '=', backupName).executeTakeFirst(), undefined);
      }
      const recovery = JSON.parse(await runAdminCommand(['rebuild', '--acknowledge', digest], backends, env, installed)).recovery;
      assert.equal(recovery.hash, digest);
      assert.equal(recovery.backup, backupName);
      assert.equal((await pairDatabase.db.selectFrom('aa_config_documents').select('document').where('name', '=', backupName).executeTakeFirstOrThrow()).document, obsolete);
      assert.deepEqual(await operatorRow(), originalOperator, 'acknowledged rebuild leaves every operator row column untouched');
      await query`DELETE FROM aa_config_documents WHERE name = 'gateway.catalogue'`.execute(pairDatabase.db);
      await assert.rejects(backends.configStore.read(), /unreadable catalogue/);
      const rebuilt = (await backends.configStore.readAtStartup!())!;
      assert.deepEqual(await operatorRow(), originalOperator, 'catalogue recreation leaves all operator row columns untouched');
      assert.equal(rebuilt.adminConfiguration?.publication.baselineDigest, durable.adminConfiguration?.publication.baselineDigest);
      const pending = prepareAdminUpdate(rebuilt, { authoring: disabled.compiledAuthoring, admit: installed.admit });
      const pendingAccepted = nextStoreState(rebuilt, pending.candidate);
      await backends.configStore.write(pendingAccepted);
      const raceBaseline = nextStoreState(pendingAccepted, { ...pendingAccepted, config: { ...pendingAccepted.config, server: { ...pendingAccepted.config.server, port: 0 } } });
      await backends.configStore.write(raceBaseline);
      const beforeRaceOperator = await operatorRow();
      const beforeRaceCatalogue = await catalogueRow();
      const sourceDigest = authoringDigest(disabled.compiledAuthoring);
      const targetDigest = authoringDigest(installed.authoring);
      const split = createSplitConfigStore(postgresPair.createPostgresConfigDocumentPairStore(pairDatabase.db, { location: pairDatabase.location }), env, {
        authoring: installed.authoring, admit: installed.admit,
        cataloguePredecessors: { target: targetDigest, predecessors: [{ digest: sourceDigest }] },
      }, () => {});
      let arrivals = 0;
      let commits = 0;
      let release!: () => void;
      const both = new Promise<void>((resolve) => { release = resolve; });
      const raceStore = { ...split, async readAtStartup(adopt?: Parameters<typeof split.readAtStartup>[0], keyScopes?: Parameters<typeof split.readAtStartup>[1]) {
        assert.ok(adopt, 'startup adoption must use the real audit coordinator');
        return split.readAtStartup((upgrade) => adopt({ ...upgrade, async persist() {
          arrivals++;
          if (arrivals === 2) release();
          await both;
          const state = await upgrade.persist();
          commits++;
          return state;
        } }), keyScopes);
      } };
      const userManagement = await accessStoresOf(backends);
      const launch = () => startStandaloneServer({ store: raceStore, baseEnv: { ...env, TOKEDEX_OBSERVABILITY: '0' },
         compiled: installed, custody: testCredentialCustody(), userManagement, backends, manualPolls: true,
      });
      const replicas = await Promise.all([launch(), launch()]);
      try {
        assert.equal(arrivals, 2);
        assert.equal(commits, 1, 'Postgres locks permit only one startup catalogue winner');
        const upgraded = (await backends.configStore.read())!;
        assert.equal(upgraded.storeGeneration, raceBaseline.storeGeneration! + 1);
        assert.deepEqual(await operatorRow(), beforeRaceOperator, 'startup adoption preserves every operator row column');
        assert.equal(upgraded.catalogueReports?.length, 1, 'only the winning upgrade creates a report');
        const report = upgraded.catalogueReports![0]!;
        assert.equal(report.source, sourceDigest);
        assert.equal(report.target, targetDigest);
        assert.equal(report.id, upgraded.storePublicationId);
        assert.equal(report.acknowledgedAt, null);
        assert.equal(report.backup, `gateway.catalogue.replaced-${createHash('sha256').update(beforeRaceCatalogue.document).digest('hex').slice(0, 16)}`);
        const backup = await pairDatabase.db.selectFrom('aa_config_documents').select('document').where('name', '=', report.backup).executeTakeFirstOrThrow();
        assert.equal(backup.document, beforeRaceCatalogue.document, 'the winning upgrade backs up the exact predecessor text');
        for (const replica of replicas) {
          const minted = await fetch(`http://127.0.0.1:${replica.port}/control/v1/inference-keys`, {
            method: 'POST',
            headers: { authorization: 'Bearer synthetic-shared-admin', 'content-type': 'application/json' },
            body: JSON.stringify({ name: `replica-${replica.port}`, allowedModels: null }),
          });
          assert.equal(minted.status, 201, await minted.clone().text());
          const { token } = (await minted.json()) as { token: string };
          const response = await fetch(`http://127.0.0.1:${replica.port}/v1/models`, { headers: { authorization: `Bearer ${token}` } });
          assert.equal(response.status, 200, 'both replicas serve after one wins the PostgreSQL startup CAS');
        }
      } finally { await Promise.all(replicas.map((replica) => replica.close())); }
      const status = await backends.migrate('check');
      assert.deepEqual(status.pending, []);
      assert.ok(backends.describe().some((line) => line.startsWith('config store: postgres ')));
    } finally {
      const { sql } = await import('kysely');
      const postgres = await import('@tokedex/adapter-postgres');
      const database = postgres.createPostgresDatabase({ url: DATABASE_URL ?? '', schema: 'public' });
      await sql`DROP SCHEMA IF EXISTS ${sql.id(env['TOKEDEX_DATABASE_SCHEMA'] ?? '')} CASCADE`.execute(database.db);
      await database.close();
      await backends.close();
    }
  });

  // Two replicas over one schema, each with its own pools, ledger, model and
  // alert plane, as two gateway processes would have: every threshold is
  // raised once however both race, every delivery reaches Slack once however
  // both deliver, a delivery a dead replica holds is taken over once its
  // lease runs out, and a restarted replica raises nothing again.
  it('raises each threshold once and sends each delivery once across two replicas', async () => {
    const schema = `aa_alerts_${Date.now().toString(36)}`;
    const env = testEnv({
      ...SHARED,
      TOKEDEX_DATABASE_URL: DATABASE_URL ?? '',
      TOKEDEX_DATABASE_SCHEMA: schema,
      TOKEDEX_REDIS_URL: REDIS_URL ?? '',
      TOKEDEX_REDIS_KEY_PREFIX: `aa-alerts-test-${Date.now().toString(36)}:`,
      TOKEDEX_KEK_DIR: '/tmp/aa-kek',
    });
    const usd = 1_000_000_000;
    const slack = startSlackMock();
    const wrapper = new InMemoryKeyWrapper();
    const config = readSpendAlertsConfig({});
    const opened: { close(): Promise<void> }[] = [];
    const planes: SpendAlertsPlane[] = [];
    interface Replica {
      readonly runtime: AccessRuntime;
      readonly stores: Awaited<ReturnType<typeof accessStoresOf>>;
      plane: SpendAlertsPlane;
    }
    const planeFor = (name: string, replica: Pick<Replica, 'runtime' | 'stores'>): SpendAlertsPlane => remember(createSpendAlertsPlane({
      service: replica.runtime.service,
      store: replica.stores.alerts,
      ledger: replica.runtime.limits.ledger,
      spend: replica.runtime.spend,
      propagationBoundMs: replica.runtime.propagationBoundMs,
      config,
      env,
      publicUrl: undefined,
      now: Date.now,
      warn: () => undefined,
      options: {
        replicaId: name,
        keyWrapper: () => wrapper,
        lease: { leaseMs: 1_500, marginMs: 200 },
        slackDispatcher: slack.dispatcher,
        slackTimeouts: { totalMs: 800 },
        random: () => 0.5,
      },
    }));
    const remember = (plane: SpendAlertsPlane): SpendAlertsPlane => {
      planes.push(plane);
      return plane;
    };
    const replica = async (name: string): Promise<Replica> => {
      const backends = await createBackendsFromEnv(env, { warn: () => undefined });
      opened.push(backends);
      const stores = await accessStoresOf(backends);
      const boot = await bootAccessAuthority(stores, Date.now(), { env, warn: () => undefined });
      const runtime = await startAccessRuntime(boot, { env, shared: true, pollIntervalMs: 2_000, manualPolls: true, warn: () => undefined });
      opened.unshift(runtime);
      return { runtime, stores, plane: planeFor(name, { runtime, stores }) };
    };
    try {
      const a = await replica('replica-a');
      const b = await replica('replica-b');
      // A Slack channel and a budget, written on one replica and read by the other.
      const channelId = newEntityId('ach');
      const versions = { channelId, destinationVersion: 1 };
      const secrets = { url: await sealAlertField(() => wrapper, alertSecretSlot(versions), slackHookUrl(), () => undefined) };
      await a.runtime.service.mutate(MASTER, {
        action: 'alert_channel.create',
        resource: { type: 'alert_channel', id: channelId },
        plan: (tx) => tx.alertChannels.create({
          ...versions, kind: 'slack', name: 'Ops', enabled: true, filter: { minThreshold: 1, workspaceIds: null, perKeyDefaults: false },
          destinationSetBy: { kind: 'master_key', id: null }, slack: null,
        }, secrets),
      });
      for (const window of ['month', 'week'] as const) {
        await a.runtime.service.mutate(MASTER, {
          action: 'budget.create',
          resource: { type: 'budget', id: 'bud_pending' },
          plan: (tx) => tx.budgets.put({ target: { kind: 'org' }, window, limitNanoUsd: 10 * usd, unknownPrice: 'block', alertThresholds: window === 'month' ? [50, 75, 90] : [50], note: null }, { policy: true }),
        });
      }
      await b.runtime.replication!.poll();
      assert.equal(b.runtime.service.model().limitsRecords.alertChannels.length, 1);

      // The month budget only, at first: the week one is spent past later.
      const settle = async (cost: number): Promise<void> => {
        a.runtime.limits.ledger.settle({ settlementId: `alerts-${randomSuffix()}`, kind: 'attempt', admittedAt: Date.now(), settledAt: Date.now(), scopes: [{ kind: 'org', id: 'org_default' }], costNanoUsd: cost * usd, pricing: 'priced', windows: ['month'] });
        await a.runtime.limits.ledger.flush();
        await b.runtime.limits.ledger.refresh();
      };
      const both = async (): Promise<number> => (await Promise.all([a.plane.evaluateNow(), b.plane.evaluateNow()])).reduce((sum, pass) => sum + pass.alerts, 0);
      await settle(6);
      assert.equal(await both(), 1, '50% once, whichever replica saw it first');
      await settle(3.5);
      assert.equal(await both(), 1, 'a jump past 75 and 90 is one alert, never split between racers');
      const alerts = async (): Promise<readonly SpendAlert[]> => (await a.stores.alerts.listAlerts({ readerId: 'master', unreadHorizonMs: 0, limit: 100 })).alerts;
      assert.deepEqual((await alerts()).flatMap((alert) => alert.crossed).sort(), [50, 75, 90]);

      // Both deliver at once: each delivery reaches Slack once, and each says which alert it is.
      const delivered = await Promise.all([a.plane.deliverNow(), b.plane.deliverNow()]);
      assert.equal(delivered[0] + delivered[1], 2);
      const said = slack.received.map((post) => slackMessageOf(post).text).sort();
      assert.deepEqual(said, ['Budget alert: the whole gateway reached 50% of its monthly budget', 'Budget alert: the whole gateway reached 90% of its monthly budget']);

      // A replica claims the week budget's delivery and dies holding it.
      a.runtime.limits.ledger.settle({ settlementId: `alerts-${randomSuffix()}`, kind: 'attempt', admittedAt: Date.now(), settledAt: Date.now(), scopes: [{ kind: 'org', id: 'org_default' }], costNanoUsd: 6 * usd, pricing: 'priced', windows: ['week'] });
      await a.runtime.limits.ledger.flush();
      assert.equal((await a.plane.evaluateNow()).alerts, 1);
      const [held] = (await a.stores.alerts.claimDeliveries({ owner: 'replica-that-dies', kinds: ['slack'], limit: 10, perChannelLimit: 10, leaseMs: 1_500, giveUpAfterMs: 86_400_000 })).claimed;
      assert.ok(held !== undefined);
      assert.equal(await b.plane.deliverNow(), 0, 'a held lease is left alone');
      await new Promise((resolve) => setTimeout(resolve, 1_700));
      assert.equal(await b.plane.deliverNow(), 1);
      const [taken] = (await b.stores.alerts.listDeliveries({ alertId: held.alert.alertId, limit: 10 })).deliveries;
      assert.deepEqual([taken?.status, taken?.attempts], ['sent', 2]);
      assert.equal(slack.received.filter((post) => slackMessageOf(post).text.includes('weekly budget')).length, 1);

      // A restarted replica, its cache empty, raises nothing it raised before.
      await a.plane.close();
      a.plane = planeFor('replica-a', a);
      assert.equal((await a.plane.evaluateNow()).alerts, 0);
      assert.equal((await alerts()).length, 3);
    } finally {
      for (const plane of planes) await plane.close();
      for (const resource of opened) await resource.close();
      await slack.close();
      const { sql } = await import('kysely');
      const postgres = await import('@tokedex/adapter-postgres');
      const database = postgres.createPostgresDatabase({ url: DATABASE_URL ?? '', schema: 'public' });
      await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(database.db);
      await database.close();
    }
  });
});

let suffix = 0;
function randomSuffix(): string {
  suffix += 1;
  return `${Date.now().toString(36)}-${suffix}`;
}
