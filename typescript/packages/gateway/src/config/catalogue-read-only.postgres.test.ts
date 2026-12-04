// catalogue preview and status only read: on Postgres they open no audit journal, so they insert no
// journal row and prune no event, even one past retention.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterAll, test } from 'vitest';
import { sql } from 'kysely';
import { createPostgresDatabase } from '@tokedex/adapter-postgres';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { runCatalogueCommand } from '../compiled/admin-command.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import { createBackendsFromEnv } from '../runtime/backends.js';
import { testEnv } from '../test-env.fixtures.js';

const url = process.env.TOKEDEX_TEST_DATABASE_URL;
const schema = `catalogue_read_only_${randomUUID().replaceAll('-', '')}`;
const env = testEnv({ TOKEDEX_DATABASE_URL: url!, TOKEDEX_DATABASE_SCHEMA: schema, TOKEDEX_FINGERPRINT_KEY: 'f'.repeat(64), TOKEDEX_OBSERVABILITY: '0', TOKEDEX_KEK_DIR: '/synthetic/shared-kek' });
const database = createPostgresDatabase({ url: url!, schema });
afterAll(async () => {
  await database.close();
  const admin = createPostgresDatabase({ url: url!, schema: 'public' });
  try { await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(admin.db); } finally { await admin.close(); }
});

const journalRows = async () => ({
  journals: (await sql`SELECT * FROM aa_journals ORDER BY name`.execute(database.db)).rows,
  events: (await sql`SELECT * FROM aa_control_events ORDER BY journal_name, sequence`.execute(database.db)).rows,
});

test('catalogue preview and status on Postgres open no audit journal: no journal row, no prune', async () => {
  const installed = defaultTestAuthority();
  const seed = await createBackendsFromEnv(env, { installed, migrate: 'auto' });
  await seed.configStore.write(initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', env) } } }, installed));
  await seed.auditJournal!.append({ eventType: 'synthetic.old-event' });
  await seed.close();
  // Past any retention: a prune would delete it.
  await sql`UPDATE aa_control_events SET recorded_at = '2000-01-01T00:00:00Z'`.execute(database.db);
  const before = await journalRows();
  assert.equal(before.events.length, 1);

  for (const command of ['preview', 'status']) {
    JSON.parse(await runCatalogueCommand([command], env, () => undefined, installed, 'off'));
    assert.deepEqual(await journalRows(), before, `catalogue ${command} leaves the journal tables as they were`);
  }
  // The same open for a write prunes, so the comparison above would see one.
  await (await createBackendsFromEnv(env, { installed, migrate: 'off' })).close();
  assert.equal((await journalRows()).events.length, 0);
});
