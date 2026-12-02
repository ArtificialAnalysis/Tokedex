// Replicas of one Postgres ledger keep the spend the database would not take
// in one directory they share. A replica that crashes during an outage loses
// nothing it already tried to write: the next replica to start writes it. A
// replica starting while another still runs may write the other's kept spend
// early, which charges nothing twice when its owner writes it too. Each
// ledger here has its own backends (its own pool) over one random schema; the
// database refuses writes the way a full volume does, through a trigger.

import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import type { SpendScope, SpendSettlement, SpendStore } from '@tokedex/ports';
import type { Backends } from '../runtime/backends.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import { openSpendLedger, type SpendLedger } from './ledger.js';
import { ENV, T0 } from './limits.fixtures.js';

const DATABASE_URL = process.env.TOKEDEX_TEST_DATABASE_URL;

describe('unwritten spend shared by Postgres replicas', () => {
  const schema = `aa_unwritten_${randomBytes(6).toString('hex')}`;
  const root = mkdtempSync(join(tmpdir(), 'aa-unwritten-replicas-'));
  const opened: Backends[] = [];
  let runs = 0;

  async function replicaStore(): Promise<SpendStore> {
    const { createBackendsFromEnv } = await import('../runtime/backends.js');
    const backends = await createBackendsFromEnv({
      ...ENV,
      TOKEDEX_DATABASE_URL: DATABASE_URL ?? '',
      TOKEDEX_DATABASE_SCHEMA: schema,
      TOKEDEX_FINGERPRINT_KEY: 'f'.repeat(64),
      TOKEDEX_KEK_DIR: join(root, 'kek'),
      TOKEDEX_OBSERVABILITY: '0',
    }, { warn: () => undefined, installed: defaultTestAuthority() });
    opened.push(backends);
    return (await backends.openAccess()).spend;
  }

  /** A full volume, as Postgres reports it: every insert into the settlements table fails with 53100. */
  async function diskFull(on: boolean): Promise<void> {
    const { sql } = await import('kysely');
    const postgres = await import('@tokedex/adapter-postgres');
    const database = postgres.createPostgresDatabase({ url: DATABASE_URL ?? '', schema });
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

  let stores: SpendStore[];
  /** The id the database holds for itself, which every replica reads alike. */
  let storeId: string;
  beforeAll(async () => {
    stores = [await replicaStore(), await replicaStore(), await replicaStore()];
    ({ storeId } = await (await opened[0]!.openAccess()).store.revision());
  });

  afterAll(async () => {
    await diskFull(false).catch(() => undefined);
    for (const backends of opened) await backends.close();
    rmSync(root, { recursive: true, force: true });
    const { sql } = await import('kysely');
    const postgres = await import('@tokedex/adapter-postgres');
    const database = postgres.createPostgresDatabase({ url: DATABASE_URL ?? '', schema: 'public' });
    await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(database.db);
    await database.close();
  });

  const open = (store: SpendStore, dir: string): Promise<SpendLedger> => openSpendLedger({ store, mode: 'shared', now: () => T0, spill: { dir, storeId }, warn: () => undefined });
  const kept = (dir: string) => readdirSync(dir).filter((name) => name.endsWith('.jsonl'));
  const settlement = (id: string, scope: SpendScope, cost: number): SpendSettlement => ({ settlementId: id, kind: 'attempt', admittedAt: T0, settledAt: T0, scopes: [scope], costNanoUsd: cost, pricing: 'priced' });
  const stored = async (scope: SpendScope) => (await stores[0]!.counters({ scopeKind: scope.kind, window: 'total', from: 0, to: 0, scopeIds: [scope.id] }))[0]?.spentNanoUsd ?? 0;

  it('writes what a crashed replica kept, once, even while that replica still runs', async () => {
    const dir = join(root, `spill-${(runs += 1)}`);
    const scope: SpendScope = { kind: 'key', id: `K${runs}` };
    const [storeA, storeB] = stores as [SpendStore, SpendStore];
    const a = await open(storeA, dir);
    await diskFull(true);
    try {
      a.settle(settlement(`${scope.id}:a1`, scope, 7));
      a.settle(settlement(`${scope.id}:a2`, scope, 5));
      // Past the shared ledger's flush delay, so its own timer has tried and failed too.
      await new Promise((resolve) => setTimeout(resolve, 100));
      await a.flush();
      assert.equal(a.health().pending, 2);
      assert.ok(kept(dir).length > 0, 'kept as soon as the write failed');
      // Replica A stops here as a crash would: no close, no last flush.
    } finally {
      await diskFull(false);
    }

    const b = await open(storeB, dir);
    assert.equal(b.spent(scope, 'total', T0), 12, 'the next replica to start counts it');
    assert.deepEqual(kept(dir), []);
    // Had A only stalled, its own write now applies nothing new.
    await a.flush();
    await a.refresh({ full: true });
    assert.deepEqual([a.health().pending, a.spent(scope, 'total', T0), await stored(scope)], [0, 12, 12], 'charged once');
    await Promise.all([a.close(), b.close()]);
  });

  it('writes what every replica kept during an outage when the next one starts', async () => {
    const dir = join(root, `spill-${(runs += 1)}`);
    const scope: SpendScope = { kind: 'workspace', id: `ws_${runs}` };
    const [storeA, storeB, storeC] = stores as [SpendStore, SpendStore, SpendStore];
    const [a, b] = [await open(storeA, dir), await open(storeB, dir)];
    await diskFull(true);
    try {
      a.settle(settlement(`${scope.id}:a1`, scope, 3));
      b.settle(settlement(`${scope.id}:b1`, scope, 4));
      b.settle(settlement(`${scope.id}:a1`, scope, 3));
      await Promise.all([a.close(), b.close()]);
      assert.equal(kept(dir).length, 2, 'one file each, under names of their own');
    } finally {
      await diskFull(false);
    }
    const c = await open(storeC, dir);
    assert.deepEqual([c.spent(scope, 'total', T0), await stored(scope)], [7, 7], 'a settlement both kept is charged once');
    assert.deepEqual(kept(dir), []);
    await c.close();
  });
});
