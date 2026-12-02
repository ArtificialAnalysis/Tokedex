import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, it } from 'vitest';
import { AccessStoreUnavailableError, DEFAULT_ACCESS_CHANGE_LOG_RETENTION } from '@tokedex/ports';
import { conformanceEntity, conformanceKey, describeAccessStoreConformance } from '@tokedex/ports/conformance';
import { loadDatabaseSync } from '../../sqlite/load-database-sync.js';
import { runNamespacedSqliteMigrations } from '../../sqlite/namespaced-migrations.js';
import { ACCESS_SQLITE_MIGRATIONS, openSqliteAccessStore } from './sqlite-access-store.js';

const root = mkdtempSync(join(tmpdir(), 'aa-access-store-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let files = 0;
const freshPath = () => join(root, `store-${(files += 1)}`, 'access.sqlite');

describeAccessStoreConformance('sqlite', async (options) => openSqliteAccessStore({ path: freshPath(), ...options }));

describe('sqlite access store', () => {
  it('upgrades existing keys to All providers and persists a selected scope through restart', async () => {
    const path = join(root, 'before-provider-limits.sqlite');
    const DatabaseSync = await loadDatabaseSync();
    const db = new DatabaseSync(path);
    runNamespacedSqliteMigrations(db, 'access', ACCESS_SQLITE_MIGRATIONS.slice(0, 1));
    const original = conformanceKey();
    db.prepare('INSERT INTO aa_access_meta (id, store_id, revision) VALUES (1, ?, 1)').run('fixture-store');
    db.prepare(`INSERT INTO aa_access_keys (key_id, key_type, name, status, owner_kind, created_at, created_by_kind, updated_at, limits, tags, extensions, record_revision)
      VALUES (?, 'inference', 'old key', 'active', 'none', ?, 'master_key', ?, '{}', '[]', '{}', 1)`).run(original.keyId, original.createdAt, original.updatedAt);
    db.close();
    const upgraded = await openSqliteAccessStore({ path });
    const legacy = (await upgraded.getKey(original.keyId))!;
    assert.equal(legacy.allowedProviders, null);
    const { recordRevision, ...draft } = legacy;
    await upgraded.commit('select-providers', [{ op: 'put_key', key: { ...draft, allowedProviders: ['fixture-a'] }, expectedRevision: recordRevision }]);
    await upgraded.close();
    const reopened = await openSqliteAccessStore({ path });
    try {
      assert.deepEqual((await reopened.getKey(original.keyId))?.allowedProviders, ['fixture-a']);
    } finally {
      await reopened.close();
    }
  });


  it('survives a restart: records, revision, store id, last use and sessions', async () => {
    const path = freshPath();
    const first = await openSqliteAccessStore({ path });
    const key = conformanceKey();
    await first.commit('n1', [{ op: 'put_key', key, expectedRevision: null }, { op: 'put_entity', entity: conformanceEntity(), expectedRevision: null }]);
    await first.usage.touch([{ keyId: key.keyId, generation: 0, lastUsedAt: '2026-03-02T00:00:00.000Z' }]);
    await first.ephemeral.put({ namespace: 'identity', kind: 'session', id: 'ses_1', parentId: 'usr_1', body: {}, expiresAt: '2099-01-01T00:00:00.000Z' });
    const before = await first.revision();
    await first.close();

    const second = await openSqliteAccessStore({ path });
    try {
      assert.deepEqual(await second.revision(), before);
      assert.deepEqual(await second.getKey(key.keyId), { ...key, recordRevision: 1 });
      assert.equal(await second.committed('n1'), true);
      assert.deepEqual([...(await second.usage.read([key.keyId]))], [[key.keyId, [{ generation: 0, lastUsedAt: '2026-03-02T00:00:00.000Z' }]]]);
      assert.equal((await second.ephemeral.get('identity', 'session', 'ses_1', '2026-03-01T00:00:00.000Z'))?.version, 1);
    } finally {
      await second.close();
    }
  });

  it.skipIf(process.platform === 'win32' ? 'POSIX modes only' : false)('keeps the file and its directory owner-only', async () => {
    const path = freshPath();
    const store = await openSqliteAccessStore({ path });
    await store.commit('n1', [{ op: 'put_key', key: conformanceKey(), expectedRevision: null }]);
    try {
      assert.equal(statSync(join(path, '..')).mode & 0o777, 0o700);
      assert.equal(statSync(path).mode & 0o777, 0o600);
    } finally {
      await store.close();
    }
  });

  it('lets two handles on one file follow each other through the change log', async () => {
    const path = freshPath();
    const a = await openSqliteAccessStore({ path });
    const b = await openSqliteAccessStore({ path });
    try {
      assert.equal((await a.revision()).storeId, (await b.revision()).storeId);
      await a.commit('from-a', [{ op: 'put_key', key: conformanceKey(), expectedRevision: null }]);
      const seen = await b.changesSince(0, { namespaces: ['access'] });
      assert.ok(!('reset' in seen));
      assert.deepEqual(seen.keys.map((key) => key.keyId), [conformanceKey().keyId]);
      await assert.rejects(b.commit('from-b', [{ op: 'put_key', key: conformanceKey(), expectedRevision: null }]), /changed concurrently/);
    } finally {
      await a.close();
      await b.close();
    }
  });


  it('refuses to open a file whose access history is newer than this gateway', async () => {
    const path = freshPath();
    await (await openSqliteAccessStore({ path })).close();
    const DatabaseSync = await loadDatabaseSync();
    const db = new DatabaseSync(path);
    db.prepare("INSERT INTO aa_migrations (namespace, name, applied_at) VALUES ('access', '9999_from_the_future', '2026-01-01T00:00:00.000Z')").run();
    db.close();
    await assert.rejects(openSqliteAccessStore({ path }), (error: unknown) => {
      assert.ok(error instanceof AccessStoreUnavailableError);
      assert.match(String((error.cause as Error).message), /newer than this gateway: unknown migration\(s\) 9999_from_the_future/);
      assert.match(error.message, /could not be opened: .*newer than this gateway: unknown migration\(s\) 9999_from_the_future/, 'the message carries its cause');
      return true;
    });
  });

  it('holds the same CHECK constraints as the Postgres tables against a direct write', async () => {
    const path = freshPath();
    await (await openSqliteAccessStore({ path, changeLogRetention: DEFAULT_ACCESS_CHANGE_LOG_RETENTION })).close();
    const DatabaseSync = await loadDatabaseSync();
    const db = new DatabaseSync(path);
    db.exec('PRAGMA foreign_keys = ON');
    const key = (overrides: string) => `INSERT INTO aa_access_keys (key_id, key_type, name, status, owner_kind, created_at, created_by_kind, updated_at, limits, tags, extensions, record_revision, grants, allowed_models, revoked_at)
      VALUES ${overrides}`;
    try {
      const T = "'2026-03-01T00:00:00.000Z'";
      db.exec(key(`('ok', 'inference', 'n', 'active', 'none', ${T}, 'user', ${T}, '{}', '[]', '{}', 1, NULL, NULL, NULL)`));
      for (const bad of [
        `('a', 'inference', 'n', 'active', 'none', ${T}, 'user', ${T}, '{}', '[]', '{}', 1, '[]', NULL, NULL)`,
        `('b', 'management', 'n', 'active', 'none', ${T}, 'user', ${T}, '{}', '[]', '{}', 1, '[]', '[]', NULL)`,
        `('c', 'inference', 'n', 'revoked', 'none', ${T}, 'user', ${T}, '{}', '[]', '{}', 1, NULL, NULL, NULL)`,
        `('d', 'inference', 'n', 'paused', 'none', ${T}, 'user', ${T}, '{}', '[]', '{}', 1, NULL, NULL, NULL)`,
        `('e', 'inference', 'n', 'active', 'none', '2026-03-01 00:00:00', 'user', ${T}, '{}', '[]', '{}', 1, NULL, NULL, NULL)`,
        `('e0', 'inference', 'n', 'active', 'none', '0000-03-01T00:00:00.000Z', 'user', ${T}, '{}', '[]', '{}', 1, NULL, NULL, NULL)`,
        `('f', 'inference', 'n', 'active', 'none', ${T}, 'user', ${T}, '[]', '[]', '{}', 1, NULL, NULL, NULL)`,
        `('g', 'inference', 'n', 'active', 'none', ${T}, 'user', ${T}, '{}', '[]', '{}', 0, NULL, NULL, NULL)`,
      ]) assert.throws(() => db.exec(key(bad)), /constraint failed/, bad);
      assert.throws(() => db.exec(`INSERT INTO aa_access_key_secrets (key_id, generation, format, verifier, created_at) VALUES ('ok', 0, 'v2', 'HMAC1:x', ${T})`), /CHECK constraint failed/);
      assert.throws(() => db.exec(`INSERT INTO aa_access_key_secrets (key_id, generation, format, verifier, created_at) VALUES ('missing', 0, 'v2', NULL, ${T})`), /FOREIGN KEY constraint failed/);
      db.exec(`INSERT INTO aa_access_entities (namespace, kind, id, unique_key, body, record_revision, created_at, updated_at) VALUES ('identity', 'user', 'u1', 'k', '{}', 1, ${T}, ${T})`);
      assert.throws(() => db.exec(`INSERT INTO aa_access_entities (namespace, kind, id, unique_key, body, record_revision, created_at, updated_at) VALUES ('identity', 'user', 'u2', 'k', '{}', 1, ${T}, ${T})`), /UNIQUE constraint failed/);
      db.exec(`INSERT INTO aa_access_entities (namespace, kind, id, unique_key, body, record_revision, created_at, updated_at, deleted_at) VALUES ('identity', 'user', 'u3', 'k', '{}', 1, ${T}, ${T}, ${T})`);
    } finally {
      db.close();
    }
  });

  it('reports a write lock held past busy_timeout as the store being unavailable', async () => {
    const path = freshPath();
    const store = await openSqliteAccessStore({ path });
    const DatabaseSync = await loadDatabaseSync();
    const other = new DatabaseSync(path);
    try {
      other.exec('BEGIN IMMEDIATE');
      await assert.rejects(store.commit('blocked', [{ op: 'put_key', key: conformanceKey(), expectedRevision: null }]), (error: unknown) => {
        assert.ok(error instanceof AccessStoreUnavailableError);
        assert.equal((error.cause as { errcode?: number }).errcode, 5, 'SQLITE_BUSY');
        return true;
      });
      other.exec('ROLLBACK');
      assert.equal((await store.commit('unblocked', [{ op: 'put_key', key: conformanceKey(), expectedRevision: null }])).revision, 1);
    } finally {
      other.close();
      await store.close();
    }
  });

  it('re-creates a lost metadata row only while the store holds no record', async () => {
    const path = freshPath();
    const store = await openSqliteAccessStore({ path });
    const DatabaseSync = await loadDatabaseSync();
    const other = new DatabaseSync(path);
    try {
      const { storeId } = await store.revision();
      other.exec('DELETE FROM aa_access_meta');
      const fresh = await store.revision();
      assert.notEqual(fresh.storeId, storeId, 'an emptied store comes back as a new one');
      await store.commit('n1', [{ op: 'put_key', key: conformanceKey(), expectedRevision: null }]);
      other.exec('DELETE FROM aa_access_meta');
      await assert.rejects(store.revision(), /holds records but no metadata row/);
      await assert.rejects(store.commit('n2', [{ op: 'put_entity', entity: conformanceEntity(), expectedRevision: null }]), AccessStoreUnavailableError);
      assert.equal(other.prepare('SELECT count(*) AS n FROM aa_access_entities').get()?.['n'], 0, 'nothing was written');
    } finally {
      other.close();
      await store.close();
    }
  });

});
