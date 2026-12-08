// Spend a gateway served while its spend store refused writes is still
// counted after the gateway restarts, so a budget it exhausted stays
// exhausted. The settlements wait in the ledger's queue, are kept on disk
// when a write fails and at shutdown, and are written by the next start
// before it reads the counters; a start that cannot write them refuses to
// serve rather than serve a budget without them.
//
// Here the store is Postgres, made to refuse writes as the field would: a
// trigger in this test's own schema refuses inserts into aa_spend_settlements
// with SQLSTATE 53100 (disk_full), as a full volume would. The embedded
// SQLite cases are in unwritten-spend-restart.test.ts.

import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, it } from 'vitest';
import { ENV } from './limits.fixtures.js';
import { gateway, kept, messages, provision, usd, type Gateway } from './unwritten-spend-restart.fixtures.js';

const DATABASE_URL = process.env.TOKEDEX_TEST_DATABASE_URL;

describe('spend served while the store refuses writes, across a restart (Postgres)', () => {
  const schema = `aa_unwritten_${randomBytes(6).toString('hex')}`;
  const unkeptSchema = `${schema}_unkept`;
  const root = mkdtempSync(join(tmpdir(), 'aa-unwritten-restart-pg-'));
  const spill = join(root, 'spend-unwritten');
  const env = {
    ...ENV,
    TOKEDEX_DATABASE_URL: DATABASE_URL ?? '',
    TOKEDEX_DATABASE_SCHEMA: schema,
    TOKEDEX_FINGERPRINT_KEY: 'f'.repeat(64),
    TOKEDEX_KEK_DIR: join(root, 'kek'),
    TOKEDEX_SPEND_SPILL_DIR: spill,
    TOKEDEX_OBSERVABILITY: '0',
  };

  afterAll(async () => {
    rmSync(root, { recursive: true, force: true });
    const { sql } = await import('kysely');
    const postgres = await import('@tokedex/adapter-postgres');
    const database = postgres.createPostgresDatabase({ url: DATABASE_URL ?? '', schema: 'public' });
    for (const each of [schema, unkeptSchema]) await sql`DROP SCHEMA IF EXISTS ${sql.id(each)} CASCADE`.execute(database.db);
    await database.close();
  });

  /** A full volume, as Postgres reports it: every insert into the settlements table fails with 53100. */
  async function diskFull(on: boolean, inSchema = schema): Promise<void> {
    const { sql } = await import('kysely');
    const postgres = await import('@tokedex/adapter-postgres');
    const database = postgres.createPostgresDatabase({ url: DATABASE_URL ?? '', schema: inSchema });
    try {
      if (on) {
        await sql`CREATE OR REPLACE FUNCTION aa_test_disk_full() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'could not extend file: No space left on device' USING ERRCODE = '53100'; END $$`.execute(database.db);
        await sql`CREATE TRIGGER aa_test_disk_full BEFORE INSERT ON aa_spend_settlements FOR EACH ROW EXECUTE FUNCTION aa_test_disk_full()`.execute(database.db);
      } else {
        await sql`DROP TRIGGER IF EXISTS aa_test_disk_full ON aa_spend_settlements`.execute(database.db);
      }
    } finally {
      await database.close();
    }
  }

  /** Calls until the budget refuses, at most four, returning each status. */
  async function spendDown(served: Gateway, token: string): Promise<number[]> {
    const statuses: number[] = [];
    for (let index = 0; index < 4; index += 1) {
      const status = await served.request(token);
      statuses.push(status);
      if (status !== 200) break;
    }
    return statuses;
  }

  it('does not serve a spent $40 budget again by restarting while writes fail', async () => {
    const first = await gateway(env, { first: true });
    const { keyId, token } = await provision(first.runtime, 40);
    const scope = { kind: 'key' as const, id: keyId };
    await diskFull(true);
    try {
      // Reads still work, so the replica keeps enforcing from its own view.
      assert.deepEqual(await spendDown(first, token), [200, 200, 402]);
      await first.close();
      assert.ok(kept(spill).length > 0, 'kept on disk');
      await assert.rejects(gateway(env), /could not be written to the spend ledger/, 'a restart while writes fail refuses to serve the budget afresh');
    } finally {
      await diskFull(false);
    }

    const next = await gateway(env);
    try {
      assert.equal(next.runtime.limits.ledger.spent(scope, 'total', Date.now()), usd(40), 'both calls are still counted');
      assert.equal((await next.runtime.spend.settlements({ scope, limit: 10 })).length, 2);
      assert.deepEqual(await spendDown(next, token), [402]);
      assert.deepEqual(kept(spill), []);
    } finally {
      await next.close();
    }
  });

  it('fails the shutdown when spend the store would not take can be kept nowhere either', async () => {
    const blocked = join(root, 'not-a-directory');
    writeFileSync(blocked, '');
    const unkeepable = { ...env, TOKEDEX_DATABASE_SCHEMA: unkeptSchema, TOKEDEX_SPEND_SPILL_DIR: join(blocked, 'spend-unwritten') };
    const first = await gateway(unkeepable, { first: true });
    const { token } = await provision(first.runtime);
    await diskFull(true, unkeptSchema);
    try {
      assert.equal(await first.request(token), 200);
      await first.runtime.limits.ledger.flush();
      assert.ok(first.warnings.some((message) => message.includes('could not be kept in')), first.warnings.join('\n'));
      // What SIGTERM turns into a non-zero exit.
      await assert.rejects(first.close(), (error: unknown) => messages(error).some((message) => /1 spend settlements could not be written before shutdown .* so their spend is lost/.test(message)));
    } finally {
      await diskFull(false, unkeptSchema);
    }
  });
});
