import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, it } from 'vitest';
import { SPEND_COUNTER_COLUMNS, SpendStoreUnavailableError, spendCounterDeltaRowValues, spendDeltas } from '@tokedex/ports';
import { conformanceAttempt, describeSpendStoreConformance } from '@tokedex/ports/conformance';
import { loadDatabaseSync } from '../../sqlite/load-database-sync.js';
import { runNamespacedSqliteMigrations } from '../../sqlite/namespaced-migrations.js';
import { SPEND_PRUNE_BATCH, SPEND_SQLITE_MIGRATIONS, openSqliteSpendStore, scopedSettlementsSql } from './sqlite-spend-store.js';

const root = mkdtempSync(join(tmpdir(), 'aa-spend-store-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let files = 0;
const freshPath = () => join(root, `store-${(files += 1)}`, 'access.sqlite');

describeSpendStoreConformance('sqlite', async () => openSqliteSpendStore({ path: freshPath() }));

describe('sqlite spend store', () => {
  it('upgrades old settlement rows and round-trips provider key identity without changing counters', async () => {
    const path = freshPath();
    mkdirSync(dirname(path), { recursive: true });
    const DatabaseSync = await loadDatabaseSync();
    const old = new DatabaseSync(path);
    runNamespacedSqliteMigrations(old, 'limits', SPEND_SQLITE_MIGRATIONS.slice(0, 3));
    old.prepare(`INSERT INTO aa_spend_settlements (settlement_id, kind, admitted_at, settled_at, scopes, cost_nano_usd, pricing)
      VALUES ('old:1', 'attempt', 1, 2, '[{"kind":"workspace","id":"workspace-one"}]', 250, 'priced')`).run();
    old.prepare(`INSERT INTO aa_spend_settlement_scopes (scope_kind, scope_id, settled_at, settlement_id)
      VALUES ('workspace', 'workspace-one', 2, 'old:1')`).run();
    for (const delta of spendDeltas([conformanceAttempt('old:1', { admittedAt: 1, settledAt: 2, costNanoUsd: 250, scopes: [{ kind: 'workspace', id: 'workspace-one' }] })]).counters) {
      const row = spendCounterDeltaRowValues(delta, 2);
      old.prepare(`INSERT INTO aa_spend_counters (${SPEND_COUNTER_COLUMNS.join(', ')}) VALUES (${SPEND_COUNTER_COLUMNS.map(() => '?').join(', ')})`)
        .run(...SPEND_COUNTER_COLUMNS.map((column) => row[column]));
    }
    old.close();
    const store = await openSqliteSpendStore({ path });
    const entry = conformanceAttempt('new:1', { providerKey: { id: 'entry-one', slot: 'provider-slot', origin: 'workspace' } });
    try {
      assert.equal((await store.settlements({ limit: 10 }))[0]?.providerKey, undefined);
      assert.deepEqual((await store.counters({ scopeKind: 'workspace', window: 'total', from: 0, to: 0 })).map((row) => [row.scope.id, row.spentNanoUsd, row.calls]), [['workspace-one', 250, 1]]);
      assert.equal((await store.settlements({ scope: { kind: 'workspace', id: 'workspace-one' }, limit: 10 }))[0]?.settlementId, 'old:1');
      await store.apply([entry]);
      assert.deepEqual((await store.settlements({ limit: 10 })).find((row) => row.settlementId === 'new:1'), entry);
      assert.deepEqual(await store.apply([entry]), { applied: [], counters: [] });
      assert.deepEqual((await store.counters({ scopeKind: 'org', window: 'total', from: 0, to: 0 })).map((row) => [row.spentNanoUsd, row.calls]), [[entry.costNanoUsd, 1]]);
    } finally {
      await store.close();
    }
    const reopened = await openSqliteSpendStore({ path });
    try {
      assert.deepEqual((await reopened.settlements({ limit: 10 })).find((row) => row.settlementId === 'new:1'), entry);
    } finally {
      await reopened.close();
    }
  });


  it('upgrades a ledger made before the member scope, keeping what it counted', async () => {
    const path = freshPath();
    mkdirSync(dirname(path), { recursive: true });
    const DatabaseSync = await loadDatabaseSync();
    const old = new DatabaseSync(path);
    runNamespacedSqliteMigrations(old, 'limits', SPEND_SQLITE_MIGRATIONS.slice(0, 1));
    // Counters as the first schema holds them, written before the upgrade.
    const insert = old.prepare(`INSERT INTO aa_spend_counters (${SPEND_COUNTER_COLUMNS.join(', ')}) VALUES (${SPEND_COUNTER_COLUMNS.map(() => '?').join(', ')})`);
    for (const delta of spendDeltas([conformanceAttempt('req_1:0', { costNanoUsd: 250 })]).counters) {
      const row = spendCounterDeltaRowValues(delta, 1) as unknown as Record<string, string | number | null>;
      insert.run(...SPEND_COUNTER_COLUMNS.map((column) => row[column] ?? null));
    }
    old.close();
    const upgraded = await openSqliteSpendStore({ path });
    try {
      assert.deepEqual((await upgraded.counters({ scopeKind: 'org', window: 'total', from: 0, to: 0 })).map((row) => row.spentNanoUsd), [250]);
      const member = { kind: 'member' as const, id: 'ws_1:usr_1' };
      await upgraded.apply([conformanceAttempt('req_2:0', { costNanoUsd: 100, scopes: [member] })]);
      assert.deepEqual((await upgraded.counters({ scopeKind: 'member', window: 'total', from: 0, to: 0 })).map((row) => [row.scope, row.spentNanoUsd]), [[member, 100]]);
      assert.deepEqual((await upgraded.settlements({ scope: member, limit: 10 })).map((row) => row.settlementId), ['req_2:0']);
    } finally {
      await upgraded.close();
    }
  });

  it('upgrades a ledger made before the model scope, keeping what it counted, a person\'s spend in a workspace included', async () => {
    const path = freshPath();
    mkdirSync(dirname(path), { recursive: true });
    const DatabaseSync = await loadDatabaseSync();
    const old = new DatabaseSync(path);
    runNamespacedSqliteMigrations(old, 'limits', SPEND_SQLITE_MIGRATIONS.slice(0, 2));
    const member = { kind: 'member' as const, id: 'ws_1:usr_1' };
    const insert = old.prepare(`INSERT INTO aa_spend_counters (${SPEND_COUNTER_COLUMNS.join(', ')}) VALUES (${SPEND_COUNTER_COLUMNS.map(() => '?').join(', ')})`);
    for (const delta of spendDeltas([conformanceAttempt('req_1:0', { costNanoUsd: 250, scopes: [member, { kind: 'org', id: 'org_default' }] })]).counters) {
      const row = spendCounterDeltaRowValues(delta, 1) as unknown as Record<string, string | number | null>;
      insert.run(...SPEND_COUNTER_COLUMNS.map((column) => row[column] ?? null));
    }
    old.close();
    const upgraded = await openSqliteSpendStore({ path });
    try {
      assert.deepEqual((await upgraded.counters({ scopeKind: 'member', window: 'total', from: 0, to: 0 })).map((row) => [row.scope, row.spentNanoUsd]), [[member, 250]]);
      const model = { kind: 'model' as const, id: 'ws_1:acme/lark-2:preview' };
      await upgraded.apply([conformanceAttempt('req_2:0', { costNanoUsd: 100, scopes: [model] })]);
      assert.deepEqual((await upgraded.counters({ scopeKind: 'model', window: 'total', from: 0, to: 0 })).map((row) => [row.scope, row.spentNanoUsd]), [[model, 100]]);
      assert.deepEqual((await upgraded.settlements({ scope: model, limit: 10 })).map((row) => row.settlementId), ['req_2:0']);
    } finally {
      await upgraded.close();
    }
  });

  it('keeps settled spend across a restart, and still charges each id once', async () => {
    const path = freshPath();
    const first = await openSqliteSpendStore({ path });
    await first.apply([conformanceAttempt('req_1:0', { costNanoUsd: 250 })]);
    await first.close();
    const second = await openSqliteSpendStore({ path });
    try {
      assert.deepEqual(await second.apply([conformanceAttempt('req_1:0', { costNanoUsd: 250 })]), { applied: [], counters: [] });
      assert.deepEqual((await second.counters({ scopeKind: 'org', window: 'total', from: 0, to: 0 })).map((row) => row.spentNanoUsd), [250]);
    } finally {
      await second.close();
    }
  });

  it('holds the settlement CHECK constraints against a direct write', async () => {
    const path = freshPath();
    await (await openSqliteSpendStore({ path })).close();
    const DatabaseSync = await loadDatabaseSync();
    const db = new DatabaseSync(path);
    const insert = (kind: string, cost: number, pricing = 'priced', scopes = '[]') => db.prepare(`INSERT INTO aa_spend_settlements
      (settlement_id, kind, admitted_at, settled_at, scopes, cost_nano_usd, pricing) VALUES (?, ?, 0, 0, ?, ?, ?)`).run(`${kind}:${cost}:${pricing}`, kind, scopes, cost, pricing);
    try {
      insert('adjustment', -5);
      assert.throws(() => insert('attempt', -5), /CHECK constraint failed/);
      assert.throws(() => insert('attempt', 5, 'free'), /CHECK constraint failed/);
      assert.throws(() => insert('attempt', 6, 'priced', '{}'), /CHECK constraint failed/);
    } finally {
      db.close();
    }
  });


  it('reads one scope\'s settlements as a range of that scope alone, however large the ledger', async () => {
    const path = freshPath();
    const store = await openSqliteSpendStore({ path });
    try {
      const mine = { kind: 'user' as const, id: 'usr_mine' };
      const others = Array.from({ length: 5_000 }, (_, index) => conformanceAttempt(`other:${index}`, {
        settledAt: 10_000 + index,
        scopes: [{ kind: 'key', id: `key_${index % 50}` }, { kind: 'user', id: `usr_${index % 40}` }, { kind: 'org', id: 'org_default' }],
      }));
      await store.apply(others);
      await store.apply([30, 10, 20].map((at) => conformanceAttempt(`mine:${at}`, { settledAt: 10_000 + at, scopes: [{ kind: 'key', id: 'key_mine' }, mine, { kind: 'org', id: 'org_default' }] })));
      assert.deepEqual((await store.settlements({ scope: mine, limit: 10 })).map((entry) => entry.settlementId), ['mine:10', 'mine:20', 'mine:30']);
      assert.deepEqual((await store.settlements({ scope: mine, since: 10_015, limit: 1 })).map((entry) => entry.settlementId), ['mine:20']);
      assert.deepEqual(await store.settlements({ scope: { kind: 'key', id: 'key_never_spent' }, limit: 10 }), []);
    } finally {
      await store.close();
    }
    // The plan: a search of the scope's own index rows, each joined by primary
    // key, never a scan of the settlements (or of their scopes' JSON).
    const DatabaseSync = await loadDatabaseSync();
    const db = new DatabaseSync(path);
    try {
      for (const filter of [{}, { since: 1 }, { requestId: 'req_1' }, { since: 1, requestId: 'req_1' }]) {
        const plan = (db.prepare(`EXPLAIN QUERY PLAN ${scopedSettlementsSql(filter)}`).all({ scopeKind: 'user', scopeId: 'usr_mine', limit: 10, ...('since' in filter ? { since: 1 } : {}), ...('requestId' in filter ? { requestId: 'req_1' } : {}) }) as { detail: string }[]).map((row) => row.detail);
        assert.ok(plan.some((detail) => /^SEARCH scope USING PRIMARY KEY \(scope_kind=\? AND scope_id=\?/.test(detail)), `${JSON.stringify(filter)}: ${plan.join(' | ')}`);
        assert.ok(plan.every((detail) => !detail.startsWith('SCAN') && !detail.includes('TEMP B-TREE')), `${JSON.stringify(filter)}: ${plan.join(' | ')}`);
      }
    } finally {
      db.close();
    }
  });

  it('prunes a backlog larger than one batch, letting other work in between batches', async () => {
    const store = await openSqliteSpendStore({ path: ':memory:' });
    try {
      const count = SPEND_PRUNE_BATCH + SPEND_PRUNE_BATCH / 2;
      await store.apply(Array.from({ length: count }, (_, index) => conformanceAttempt(`old:${index}`, { admittedAt: 0, settledAt: 1 + index })));
      await store.apply([conformanceAttempt('kept:0', { admittedAt: 0, settledAt: count + 10 })]);
      let ranBetween = false;
      const pruning = store.prune({ settlementsBefore: count + 5, unpricedSettlementsBefore: count + 5, dayCountersBefore: 0 });
      setImmediate(() => {
        ranBetween = true;
      });
      await pruning;
      assert.ok(ranBetween, 'a callback queued after the prune began ran before it finished');
      assert.deepEqual((await store.settlements({ limit: count + 10 })).map((entry) => entry.settlementId), ['kept:0']);
      for (const scope of conformanceAttempt('x').scopes) {
        assert.deepEqual((await store.settlements({ scope, limit: count + 10 })).map((entry) => entry.settlementId), ['kept:0'], `${scope.kind} index rows`);
      }
    } finally {
      await store.close();
    }
  });

  it('reports an unopenable path as the ledger being unavailable', async () => {
    const blocker = join(root, 'not-a-directory');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(blocker, 'x');
    await assert.rejects(openSqliteSpendStore({ path: join(blocker, 'access.sqlite') }), (error: unknown) => {
      assert.ok(error instanceof SpendStoreUnavailableError);
      assert.match(error.message, /could not be opened: ./, 'the message says why');
      assert.ok(error.message.includes((error.cause as Error).message));
      return true;
    });
  });
});
