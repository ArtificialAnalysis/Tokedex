import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { loadDatabaseSync } from './load-database-sync.js';
import { runNamespacedSqliteMigrations, type SqliteMigration } from './namespaced-migrations.js';

// One file carries several owners' histories (`access` and `limits`), so a
// runner bug here either re-runs DDL or strands one owner's schema behind
// another's.

async function memory(): Promise<DatabaseSync> {
  const DatabaseSync = await loadDatabaseSync();
  return new DatabaseSync(':memory:');
}

const history = (db: DatabaseSync) => db.prepare('SELECT namespace, name FROM aa_migrations ORDER BY namespace, name').all().map((row) => ({ ...row }));
const tables = (db: DatabaseSync) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 't_%' ORDER BY name").all().map((row) => row['name']);

const A: readonly SqliteMigration[] = [
  { name: '0001_first', statements: ['CREATE TABLE t_a1 (x INTEGER) STRICT'] },
  { name: '0002_second', statements: ['CREATE TABLE t_a2 (x INTEGER) STRICT'] },
];

describe('namespaced sqlite migrations', () => {
  it('apply each pending migration once, in order, per namespace', async () => {
    const db = await memory();
    assert.deepEqual(runNamespacedSqliteMigrations(db, 'access', A.slice(0, 1)), ['0001_first']);
    assert.deepEqual(runNamespacedSqliteMigrations(db, 'access', A), ['0002_second']);
    assert.deepEqual(runNamespacedSqliteMigrations(db, 'access', A), []);
    assert.deepEqual(runNamespacedSqliteMigrations(db, 'limits', [{ name: '0001_first', statements: ['CREATE TABLE t_l1 (x INTEGER) STRICT'] }]), ['0001_first']);
    assert.deepEqual(history(db), [
      { namespace: 'access', name: '0001_first' },
      { namespace: 'access', name: '0002_second' },
      { namespace: 'limits', name: '0001_first' },
    ]);
    assert.deepEqual(tables(db), ['t_a1', 't_a2', 't_l1']);
    db.close();
  });


  it('refuse a history this code does not know or a list out of order', async () => {
    const db = await memory();
    runNamespacedSqliteMigrations(db, 'access', A);
    assert.throws(() => runNamespacedSqliteMigrations(db, 'access', A.slice(0, 1)), /newer than this gateway: unknown migration\(s\) 0002_second/);
    const gap = await memory();
    runNamespacedSqliteMigrations(gap, 'access', A.slice(1));
    assert.throws(() => runNamespacedSqliteMigrations(gap, 'access', A), /skips a migration/);
    assert.throws(() => runNamespacedSqliteMigrations(gap, 'access', [...A].reverse()), /strictly increasing name order/);
    assert.throws(() => runNamespacedSqliteMigrations(gap, 'Access', A), /invalid migration namespace/);
    db.close();
    gap.close();
  });
});
