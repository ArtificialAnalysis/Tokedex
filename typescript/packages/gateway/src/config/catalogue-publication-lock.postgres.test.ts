// A catalogue publication on Postgres holds API key writes off while it re-reads the key scopes: an
// access-store commit cannot insert or advance the metadata row until the publication commits.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterAll, test } from 'vitest';
import { sql } from 'kysely';
import { createPostgresConfigDocumentPairStore, createPostgresDatabase } from '@tokedex/adapter-postgres';
import { createInMemoryAuditJournal, type LockedAccessKeyScope } from '@tokedex/ports';
import { conformanceKey, conformanceKeyId } from '@tokedex/ports/conformance';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { defaultTestAuthority, testAuthorityOver } from '../compiled/installed-authority.fixtures.js';
import { createControlCoordinatorFromEnv } from '../control-plane/mutation-coordinator.js';
import { readCatalogueForStartup } from '../runtime/catalogue-recovery.js';
import { catalogueKeyScopesOf, readCatalogueKeyScopes } from './catalogue-key-scopes.js';
import { models, without } from './catalogue-upgrade.fixtures.js';
import { TenantConfigurationSchema } from '@tokedex/provider-configuration';
import { createBackendsFromEnv } from '../runtime/backends.js';
import { testEnv } from '../test-env.fixtures.js';

const url = process.env.TOKEDEX_TEST_DATABASE_URL;
const schema = `catalogue_publication_lock_${randomUUID().replaceAll('-', '')}`;
const env = testEnv({ TOKEDEX_DATABASE_URL: url!, TOKEDEX_DATABASE_SCHEMA: schema, TOKEDEX_FINGERPRINT_KEY: 'f'.repeat(64), TOKEDEX_OBSERVABILITY: '0', TOKEDEX_KEK_DIR: '/synthetic/shared-kek' });
// One connection: a key read off the publication's own transaction would wait for it forever.
const publisher = createPostgresDatabase({ url: url!, schema, poolMax: 1 });
const keyWriter = createPostgresDatabase({ url: url!, schema });
afterAll(async () => {
  await publisher.close();
  await keyWriter.close();
  const admin = createPostgresDatabase({ url: url!, schema: 'public' });
  try { await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(admin.db); } finally { await admin.close(); }
});

/** A model-scoped, a provider-only, an unscoped and a revoked scoped key, lists out of order: what the review reads. */
async function seedKeys(backends: Awaited<ReturnType<typeof createBackendsFromEnv>>, model: string): Promise<void> {
  const { store } = await backends.openAccess();
  await store.commit('seed-keys', [
    conformanceKey({ keyId: conformanceKeyId(1), allowedModels: [model, 'synthetic/absent'], allowedProviders: null }),
    conformanceKey({ keyId: conformanceKeyId(2), allowedModels: null, allowedProviders: ['synthetic-b', 'synthetic-a'] }),
    conformanceKey({ keyId: conformanceKeyId(3) }),
    conformanceKey({ keyId: conformanceKeyId(4), status: 'revoked', revokedAt: '2026-01-02T00:00:00.000Z', allowedModels: [model] }),
  ].map((key) => ({ op: 'put_key' as const, key, expectedRevision: null })));
}

/** Whether an access-store commit could write the metadata row now, without waiting. */
const keyWriteBlocked = () => keyWriter.db.transaction().execute(async (trx) => {
  try { await sql`LOCK TABLE aa_access_meta IN ROW EXCLUSIVE MODE NOWAIT`.execute(trx); return false; }
  catch (error) { if ((error as { code?: string }).code === '55P03') return true; throw error; }
});

test('a catalogue publication on Postgres holds access-store commits off while it re-reads the key scopes', async () => {
  const backends = await createBackendsFromEnv(env, { installed: defaultTestAuthority(), migrate: 'auto' });
  await seedKeys(backends, 'synthetic/model');
  const reviewed = await readCatalogueKeyScopes(() => backends.openAccessForReview());
  await backends.close();
  assert.equal(Array.isArray(reviewed) && reviewed.length, 2, 'the review sees the model-scoped and the provider-only key');
  const documents = createPostgresConfigDocumentPairStore(publisher.db, { location: 'synthetic', lockedAccess: true });
  assert.equal(await keyWriteBlocked(), false, 'nothing holds key writes before the publication');
  let blockedDuring: boolean | undefined;
  let keys: unknown;
  await documents.transaction(() => ({ result: undefined }), { underAccessLock: async (lockedKeys) => {
    blockedDuring = await keyWriteBlocked();
    keys = await lockedKeys!();
  } });
  assert.equal(blockedDuring, true, 'a key write waits while the publication re-reads the scopes');
  assert.deepEqual(catalogueKeyScopesOf(keys as never), reviewed, 'the locked read gives the scopes the review read from load()');
  assert.equal(await keyWriteBlocked(), false, 'and proceeds once it commits');
  // A store not told the access store is in its database takes no lock and offers no locked read.
  let offered: unknown = 'not called';
  await createPostgresConfigDocumentPairStore(publisher.db, { location: 'synthetic' }).transaction(() => ({ result: undefined }),
    { underAccessLock: async (lockedKeys) => { offered = lockedKeys; } });
  assert.equal(offered, undefined);
});

test('startup adopts an upgrade over one database connection: the publication reads key scopes through its own transaction', async () => {
  const oneConnection = { ...env, TOKEDEX_DATABASE_SCHEMA: `${schema}_one`, TOKEDEX_DATABASE_POOL_MAX: '1' };
  const { full, single } = models();
  const older = testAuthorityOver(without(full, [single.groupId]));
  const newer = testAuthorityOver(full, undefined, [older.authoring]);
  const seed = await createBackendsFromEnv(oneConnection, { installed: older, migrate: 'auto' });
  // Scoped keys whose access the upgrade keeps: their scopes must read the same under the lock, or it never publishes.
  await seedKeys(seed, TenantConfigurationSchema.parse(older.authoring.tenantConfiguration).deploymentGroups[0]!.publicModelId);
  await seed.configStore.write(initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', oneConnection) } } }, older));
  await seed.close();
  const backends = await createBackendsFromEnv(oneConnection, { installed: newer, migrate: 'off' });
  try {
    const store = backends.configStore;
    const state = await readCatalogueForStartup(store, () => createControlCoordinatorFromEnv(oneConnection, store.location, { journal: createInMemoryAuditJournal() }),
      () => readCatalogueKeyScopes(() => backends.openAccessForReview()));
    assert.equal(state!.catalogueReports!.at(-1)!.verdict, 'automatic', 'adopted, where a second connection for the re-read would wait forever');
  } finally {
    await backends.close();
    const admin = createPostgresDatabase({ url: url!, schema: 'public' });
    try { await sql`DROP SCHEMA IF EXISTS ${sql.id(`${schema}_one`)} CASCADE`.execute(admin.db); } finally { await admin.close(); }
  }
});

test('under a repeatable-read session default, the publication reads the key change its access lock waited for', async () => {
  const rrSchema = `${schema}_rr`;
  const seed = await createBackendsFromEnv({ ...env, TOKEDEX_DATABASE_SCHEMA: rrSchema }, { installed: defaultTestAuthority(), migrate: 'auto' });
  await seedKeys(seed, 'synthetic/model');
  await seed.close();
  const repeatableRead = new URL(url!);
  repeatableRead.searchParams.set('options', '-c default_transaction_isolation=repeatable\\ read');
  const publisherRr = createPostgresDatabase({ url: repeatableRead.toString(), schema: rrSchema, poolMax: 1 });
  const writer = createPostgresDatabase({ url: url!, schema: rrSchema });
  try {
    const level = await sql<{ default_transaction_isolation: string }>`SHOW default_transaction_isolation`.execute(publisherRr.db);
    assert.equal(level.rows[0]!.default_transaction_isolation, 'repeatable read');
    const documents = createPostgresConfigDocumentPairStore(publisherRr.db, { location: 'synthetic', lockedAccess: true });
    let keys: readonly LockedAccessKeyScope[] = [];
    let settled: Promise<unknown> = Promise.resolve();
    await writer.db.transaction().execute(async (trx) => {
      // A key write in flight holds the metadata row, so the publication starts, then waits on its SHARE lock.
      await sql`UPDATE aa_access_meta SET revision = revision + 1`.execute(trx);
      await sql`UPDATE aa_access_keys SET allowed_models = ${JSON.stringify(['synthetic/changed'])}::jsonb WHERE key_id = ${conformanceKeyId(1)}`.execute(trx);
      settled = documents.transaction(() => ({ result: undefined }), { underAccessLock: async (lockedKeys) => { keys = await lockedKeys!(); } })
        .then(() => undefined, (error: unknown) => error);
      for (let attempt = 0; ; attempt += 1) {
        const waiting = await sql<{ n: string }>`SELECT count(*) AS n FROM pg_locks WHERE relation = 'aa_access_meta'::regclass AND NOT granted`.execute(writer.db);
        if (Number(waiting.rows[0]!.n) > 0) break;
        assert.ok(attempt < 500, 'the publication never waited on the access lock');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    });
    assert.equal(await settled, undefined);
    assert.deepEqual(keys.find((key) => key.keyId === conformanceKeyId(1))?.allowedModels, ['synthetic/changed'],
      'a snapshot taken before the lock would still show the old scope');
  } finally {
    await publisherRr.close();
    await writer.close();
    const admin = createPostgresDatabase({ url: url!, schema: 'public' });
    try { await sql`DROP SCHEMA IF EXISTS ${sql.id(rrSchema)} CASCADE`.execute(admin.db); } finally { await admin.close(); }
  }
});
