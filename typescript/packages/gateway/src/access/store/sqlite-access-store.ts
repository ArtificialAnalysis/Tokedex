// The embedded access store: `<storeDir>/access.sqlite` beside `config.json`,
// so per-HOME isolation keeps two gateways on one machine apart. It is the
// SQLite twin of the Postgres adapter (adapter-postgres/src/access-store.ts):
// the same tables and CHECK constraints, `timestamptz` and `jsonb` as TEXT, and
// the same row mapping from `@tokedex/ports`, so both pass one conformance
// suite.
//
// Every method's work is synchronous (`DatabaseSync`), so within a process a
// commit can never interleave with another call; across processes (a CLI verb
// beside the server) `BEGIN IMMEDIATE` takes the write lock up front and
// `busy_timeout` waits for it, so the revision a commit was planned on is
// checked under that lock. A lock still held after that, or a file the
// store cannot read or write, is `AccessStoreUnavailableError`, as a lost
// connection is on Postgres. `synchronous = FULL`: a revocation must survive
// a power cut, not only a crash.

import { randomUUID } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  AccessRecordConflictError,
  AccessStoreUnavailableError,
  AccessUniqueConflictError,
  DEFAULT_ACCESS_CHANGE_LOG_RETENTION,
  TEXT_ROW_CODEC,
  ACCESS_KEY_NAMESPACE,
  accessChangeRefs,
  accessEntityRowValues,
  accessKeyRowValues,
  accessSecretRowValues,
  assertAccessEntityQuery,
  assertAccessKeyIds,
  assertAccessNonce,
  assertAccessTarget,
  assertAccessTimestamp,
  assertAccessWriteBatch,
  assertChangeLogRetention,
  assertCommitPlannedOn,
  assertEphemeralDraftShape,
  assertEphemeralDraftTarget,
  assertKeyUsageEntries,
  assertLimit,
  assertNamespaces,
  changeLogCovers,
  entityRecordId,
  ephemeralFromRow,
  ephemeralRowValues,
  foldAccessChanges,
  parseAccessChangeRefs,
  storedAccessKeyFromRow,
  storedEntityFromRow,
  type AccessChangeLogRetention,
  type AccessKeyRowValues,
  type AccessSecretRowValues,
  type AccessStore,
  type AccessStoreRevision,
  type EntityRef,
  type EphemeralDraft,
  type EphemeralStore,
  type KeyUsageStore,
  type RowAsRead,
  type StoredAccessKey,
  type StoredEntity,
} from '@tokedex/ports';
import { describeError } from '../contract/http.js';
import { assertNamespacedSqliteSchemaCurrent, runNamespacedSqliteMigrations, type SqliteMigration } from '../../sqlite/namespaced-migrations.js';
import { openOwnerOnlyDatabase } from '../../sqlite/owner-only-database.js';
import { sqliteTransaction } from '../../sqlite/transaction.js';
import { sqliteReachable } from '../../sqlite/unavailable.js';

// SQLite has no timestamp type: the GLOB keeps every stored instant in the one
// ISO shape whose text order is time order, which the queries rely on, and
// year 0000 is refused as a Postgres timestamptz refuses it.
const ISO = "'[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'";
const iso = (column: string) => `CHECK (${column} GLOB ${ISO} AND substr(${column}, 1, 4) <> '0000')`;
const json = (column: string, type: 'object' | 'array') => `CHECK (json_valid(${column}) AND json_type(${column}) = '${type}')`;

/** The `access` namespace's history. Never edit a shipped entry; append. */
export const ACCESS_SQLITE_MIGRATIONS: readonly SqliteMigration[] = [
  {
    name: '0001_access_store',
    statements: [
      `CREATE TABLE aa_access_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        store_id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 0)
      ) STRICT`,
      `CREATE TABLE aa_access_keys (
        key_id TEXT PRIMARY KEY,
        key_type TEXT NOT NULL CHECK (key_type IN ('inference', 'management')),
        name TEXT NOT NULL,
        description TEXT,
        status TEXT NOT NULL CHECK (status IN ('active', 'disabled', 'revoked')),
        owner_kind TEXT NOT NULL CHECK (owner_kind IN ('personal', 'service', 'none')),
        owner_user_id TEXT,
        workspace_id TEXT,
        created_at TEXT NOT NULL ${iso('created_at')},
        created_by_kind TEXT NOT NULL,
        created_by_id TEXT,
        updated_at TEXT NOT NULL ${iso('updated_at')},
        expires_at TEXT ${iso('expires_at')},
        disabled_at TEXT ${iso('disabled_at')},
        revoked_at TEXT ${iso('revoked_at')},
        revoked_reason TEXT,
        allowed_models TEXT ${json('allowed_models', 'array')},
        grants TEXT CHECK (json_valid(grants)),
        preset TEXT,
        limits TEXT NOT NULL ${json('limits', 'object')},
        tags TEXT NOT NULL ${json('tags', 'array')},
        extensions TEXT NOT NULL ${json('extensions', 'object')},
        held_by TEXT ${json('held_by', 'object')},
        record_revision INTEGER NOT NULL CHECK (record_revision >= 1),
        CHECK ((key_type = 'management') = (grants IS NOT NULL)),
        CHECK (key_type = 'inference' OR allowed_models IS NULL),
        CHECK (status <> 'revoked' OR revoked_at IS NOT NULL)
      ) STRICT`,
      `CREATE TABLE aa_access_key_secrets (
        key_id TEXT NOT NULL REFERENCES aa_access_keys (key_id) ON DELETE CASCADE,
        generation INTEGER NOT NULL CHECK (generation >= 0),
        format TEXT NOT NULL CHECK (format IN ('v2', 'v1')),
        verifier TEXT CHECK (verifier IS NULL OR substr(verifier, 1, 6) = 'hmac1:'),
        created_at TEXT NOT NULL ${iso('created_at')},
        not_after TEXT ${iso('not_after')},
        retired_at TEXT ${iso('retired_at')},
        PRIMARY KEY (key_id, generation)
      ) STRICT`,
      `CREATE TABLE aa_access_entities (
        namespace TEXT NOT NULL,
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        unique_key TEXT,
        parent_id TEXT,
        status TEXT,
        body TEXT NOT NULL ${json('body', 'object')},
        record_revision INTEGER NOT NULL CHECK (record_revision >= 1),
        created_at TEXT NOT NULL ${iso('created_at')},
        updated_at TEXT NOT NULL ${iso('updated_at')},
        deleted_at TEXT ${iso('deleted_at')},
        PRIMARY KEY (namespace, kind, id)
      ) STRICT`,
      'CREATE UNIQUE INDEX aa_access_entities_unique ON aa_access_entities (namespace, kind, unique_key) WHERE unique_key IS NOT NULL AND deleted_at IS NULL',
      'CREATE INDEX aa_access_entities_parent ON aa_access_entities (namespace, kind, parent_id, id) WHERE parent_id IS NOT NULL',
      `CREATE TABLE aa_access_changes (
        revision INTEGER PRIMARY KEY CHECK (revision >= 1),
        nonce TEXT NOT NULL UNIQUE,
        committed_at TEXT NOT NULL ${iso('committed_at')},
        entries TEXT NOT NULL ${json('entries', 'array')}
      ) STRICT`,
      `CREATE TABLE aa_access_key_usage (
        key_id TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation >= 0),
        last_used_at TEXT NOT NULL ${iso('last_used_at')},
        PRIMARY KEY (key_id, generation)
      ) STRICT`,
      `CREATE TABLE aa_access_ephemeral (
        namespace TEXT NOT NULL,
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        parent_id TEXT,
        body TEXT NOT NULL ${json('body', 'object')},
        expires_at TEXT NOT NULL ${iso('expires_at')},
        version INTEGER NOT NULL CHECK (version >= 1),
        PRIMARY KEY (namespace, kind, id)
      ) STRICT`,
      'CREATE INDEX aa_access_ephemeral_expiry ON aa_access_ephemeral (expires_at)',
      'CREATE INDEX aa_access_ephemeral_parent ON aa_access_ephemeral (namespace, kind, parent_id, id) WHERE parent_id IS NOT NULL',
    ],
  },
  {
    name: '0002_key_provider_limits',
    statements: [
      `ALTER TABLE aa_access_keys ADD COLUMN allowed_providers TEXT ${json('allowed_providers', 'array')} CHECK (key_type = 'inference' OR allowed_providers IS NULL)`,
    ],
  },
];

export interface SqliteAccessStoreOptions {
  /** A file path, or `:memory:`. */
  readonly path: string;
  /** The store clock: change-log age, and ephemeral liveness for the calls that take no `now`. */
  readonly now?: () => number;
  readonly changeLogRetention?: AccessChangeLogRetention;
  /** Open an existing store to read only: no file, migration or metadata is written, and a schema that is not current is refused. */
  readonly readOnly?: true;
}

type Row = Record<string, unknown>;

// Each statement is compiled once per connection and reused, as the spend
// ledger's are: the ephemeral reads behind every signed-in request, the usage
// touch and a commit's per-op writes would otherwise recompile on every call.
// The SQL is fixed text, so the cache holds one entry per statement here.
const statements = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

function prepare(handle: DatabaseSync, sql: string): StatementSync {
  let cache = statements.get(handle);
  if (cache === undefined) {
    cache = new Map();
    statements.set(handle, cache);
  }
  let statement = cache.get(sql);
  if (statement === undefined) {
    statement = handle.prepare(sql);
    cache.set(sql, statement);
  }
  return statement;
}

/**
 * The meta singleton, created when the file is first opened. It is re-created
 * only while the store holds no record: beside surviving records a new row
 * would restart revisions under the retained change log.
 */
function createMeta(handle: DatabaseSync): void {
  prepare(handle, `INSERT OR IGNORE INTO aa_access_meta (id, store_id, revision)
    SELECT 1, ?, 0
    WHERE NOT EXISTS (SELECT 1 FROM aa_access_keys) AND NOT EXISTS (SELECT 1 FROM aa_access_entities) AND NOT EXISTS (SELECT 1 FROM aa_access_changes)`)
    .run(randomUUID());
}

const KEY_COLUMNS = [
  'key_id', 'key_type', 'name', 'description', 'status', 'owner_kind', 'owner_user_id', 'workspace_id', 'created_at',
  'created_by_kind', 'created_by_id', 'updated_at', 'expires_at', 'disabled_at', 'revoked_at', 'revoked_reason', 'allowed_models',
  'allowed_providers', 'grants', 'preset', 'limits', 'tags', 'extensions', 'held_by', 'record_revision',
] as const satisfies readonly (keyof AccessKeyRowValues)[];
const SECRET_COLUMNS = ['key_id', 'generation', 'format', 'verifier', 'created_at', 'not_after', 'retired_at'] as const satisfies readonly (keyof AccessSecretRowValues)[];
const ENTITY_COLUMNS = ['namespace', 'kind', 'id', 'unique_key', 'parent_id', 'status', 'body', 'record_revision', 'created_at', 'updated_at', 'deleted_at'] as const;
const EPHEMERAL_COLUMNS = ['namespace', 'kind', 'id', 'parent_id', 'body', 'expires_at', 'version'] as const;

const insertSql = (table: string, columns: readonly string[]) => `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map((column) => `$${column}`).join(', ')})`;
const assignments = (columns: readonly string[]) => columns.map((column) => `${column} = $${column}`).join(', ');

export async function openSqliteAccessStore(options: SqliteAccessStoreOptions): Promise<AccessStore> {
  const now = options.now ?? Date.now;
  const retention = options.changeLogRetention ?? DEFAULT_ACCESS_CHANGE_LOG_RETENTION;
  assertChangeLogRetention(retention);
  let db: DatabaseSync;
  try {
    db = await openOwnerOnlyDatabase({
      path: options.path,
      synchronous: 'FULL',
      ...(options.readOnly === true ? { readOnly: true } : {}),
      initialize: (handle) => {
        if (options.readOnly === true) {
          assertNamespacedSqliteSchemaCurrent(handle, 'access', ACCESS_SQLITE_MIGRATIONS);
          return;
        }
        runNamespacedSqliteMigrations(handle, 'access', ACCESS_SQLITE_MIGRATIONS, now);
        createMeta(handle);
      },
    });
  } catch (error) {
    throw new AccessStoreUnavailableError(`access store at ${options.path} could not be opened: ${describeError(error)}`, { cause: error });
  }
  let closed = false;
  const unavailable = (cause: unknown) => new AccessStoreUnavailableError(`access store at ${options.path} is unavailable`, { cause });

  /** Every public call: refused once closed, a file the store cannot use reported as unavailable. */
  function use<T>(run: (handle: DatabaseSync) => T): T {
    if (closed) throw new AccessStoreUnavailableError('access store is closed');
    return sqliteReachable(() => run(db), unavailable);
  }

  function transaction<T>(mode: 'IMMEDIATE' | 'DEFERRED', run: (handle: DatabaseSync) => T): T {
    return use((handle) => sqliteTransaction(handle, mode, run));
  }

  function selectMeta(handle: DatabaseSync): Row | undefined {
    return prepare(handle, 'SELECT store_id, revision FROM aa_access_meta WHERE id = 1').get() as Row | undefined;
  }

  function readMeta(handle: DatabaseSync): AccessStoreRevision {
    let row = selectMeta(handle);
    if (row === undefined) {
      createMeta(handle);
      row = selectMeta(handle);
    }
    if (row === undefined) throw new AccessStoreUnavailableError(`access store at ${options.path} holds records but no metadata row; it was changed outside the gateway`);
    return { storeId: String(row['store_id']), revision: Number(row['revision']) };
  }

  /** Keys by id, in the order asked, each with its secrets. */
  function readKeys(handle: DatabaseSync, keyIds: readonly string[]): StoredAccessKey[] {
    if (keyIds.length === 0) return [];
    const ids = JSON.stringify(keyIds);
    const rows = prepare(handle, 'SELECT * FROM aa_access_keys WHERE key_id IN (SELECT value FROM json_each(?))').all(ids) as Row[];
    const secrets = prepare(handle, 'SELECT * FROM aa_access_key_secrets WHERE key_id IN (SELECT value FROM json_each(?)) ORDER BY key_id, generation').all(ids) as Row[];
    const byKey = new Map<string, Row[]>();
    for (const secret of secrets) byKey.set(String(secret['key_id']), [...(byKey.get(String(secret['key_id'])) ?? []), secret]);
    const keys = new Map(rows.map((row) => [String(row['key_id']), storedAccessKeyFromRow(row as RowAsRead<AccessKeyRowValues>, (byKey.get(String(row['key_id'])) ?? []) as RowAsRead<AccessSecretRowValues>[], TEXT_ROW_CODEC)]));
    return keyIds.flatMap((keyId) => keys.get(keyId) ?? []);
  }

  function readEntity(handle: DatabaseSync, ref: EntityRef): StoredEntity | undefined {
    const row = prepare(handle, 'SELECT * FROM aa_access_entities WHERE namespace = ? AND kind = ? AND id = ?').get(ref.namespace, ref.kind, ref.id) as Row | undefined;
    return row === undefined ? undefined : storedEntityFromRow(row as RowAsRead<ReturnType<typeof accessEntityRowValues>>, TEXT_ROW_CODEC);
  }

  function recordRevision(handle: DatabaseSync, sql: string, ...params: string[]): number | undefined {
    const row = prepare(handle, sql).get(...params) as Row | undefined;
    return row === undefined ? undefined : Number(row['record_revision']);
  }

  function liveEphemeralVersion(handle: DatabaseSync, namespace: string, kind: string, id: string, at: string, expectedExpiresAt?: string): number | undefined {
    const expiry = expectedExpiresAt ?? null;
    const row = prepare(handle, 'SELECT version FROM aa_access_ephemeral WHERE namespace = ? AND kind = ? AND id = ? AND expires_at > ? AND (? IS NULL OR expires_at = ?)').get(namespace, kind, id, at, expiry, expiry) as Row | undefined;
    return row === undefined ? undefined : Number(row['version']);
  }

  /** Insert, or overwrite whatever row holds the id, at `version`. */
  function writeEphemeral(handle: DatabaseSync, draft: EphemeralDraft, version: number): void {
    prepare(handle, `${insertSql('aa_access_ephemeral', EPHEMERAL_COLUMNS)}
      ON CONFLICT (namespace, kind, id) DO UPDATE SET parent_id = excluded.parent_id, body = excluded.body, expires_at = excluded.expires_at, version = excluded.version`)
      .run({ ...ephemeralRowValues(draft, version) });
  }

  function storedEphemeralVersion(handle: DatabaseSync, namespace: string, kind: string, id: string): number {
    const row = prepare(handle, 'SELECT version FROM aa_access_ephemeral WHERE namespace = ? AND kind = ? AND id = ?').get(namespace, kind, id) as Row | undefined;
    return row === undefined ? 0 : Number(row['version']);
  }

  const storeClock = () => new Date(now()).toISOString();
  // What was written, as a read would return it: never the caller's objects.
  const copyEphemeral = (draft: EphemeralDraft, version: number) => ephemeralFromRow(ephemeralRowValues(draft, version), TEXT_ROW_CODEC);

  const usage: KeyUsageStore = {
    async touch(entries) {
      assertKeyUsageEntries(entries);
      transaction('IMMEDIATE', (handle) => {
        // A late touch for a purged or unknown key is dropped rather than
        // leaving a usage row no key owns.
        const statement = prepare(handle, `INSERT INTO aa_access_key_usage (key_id, generation, last_used_at)
          SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM aa_access_keys WHERE key_id = ?)
          ON CONFLICT (key_id, generation) DO UPDATE SET last_used_at = max(last_used_at, excluded.last_used_at)`);
        for (const entry of entries) statement.run(entry.keyId, entry.generation, entry.lastUsedAt, entry.keyId);
      });
    },
    async read(keyIds) {
      assertAccessKeyIds(keyIds);
      const rows = use((handle) => prepare(handle, 'SELECT key_id, generation, last_used_at FROM aa_access_key_usage WHERE key_id IN (SELECT value FROM json_each(?)) ORDER BY key_id, generation')
        .all(JSON.stringify(keyIds)) as Row[]);
      const result = new Map<string, { generation: number; lastUsedAt: string }[]>();
      for (const row of rows) {
        const keyId = String(row['key_id']);
        result.set(keyId, [...(result.get(keyId) ?? []), { generation: Number(row['generation']), lastUsedAt: String(row['last_used_at']) }]);
      }
      return result;
    },
  };

  const ephemeral: EphemeralStore = {
    async get(namespace, kind, id, at) {
      assertAccessTarget(namespace, kind, id);
      assertAccessTimestamp(at, 'now');
      const row = use((handle) => prepare(handle, 'SELECT * FROM aa_access_ephemeral WHERE namespace = ? AND kind = ? AND id = ? AND expires_at > ?').get(namespace, kind, id, at) as Row | undefined);
      return row === undefined ? undefined : ephemeralFromRow(row as RowAsRead<ReturnType<typeof ephemeralRowValues>>, TEXT_ROW_CODEC);
    },
    async put(draft) {
      assertEphemeralDraftShape(draft);
      const version = transaction('IMMEDIATE', (handle) => {
        const next = storedEphemeralVersion(handle, draft.namespace, draft.kind, draft.id) + 1;
        writeEphemeral(handle, draft, next);
        return next;
      });
      return copyEphemeral(draft, version);
    },
    async putIfAbsent(draft) {
      assertEphemeralDraftShape(draft);
      const version = transaction('IMMEDIATE', (handle) => {
        if (liveEphemeralVersion(handle, draft.namespace, draft.kind, draft.id, storeClock()) !== undefined) return undefined;
        const next = storedEphemeralVersion(handle, draft.namespace, draft.kind, draft.id) + 1;
        writeEphemeral(handle, draft, next);
        return next;
      });
      return version === undefined ? undefined : copyEphemeral(draft, version);
    },
    async compareAndSet(namespace, kind, id, expectedVersion, next, expectedExpiresAt) {
      assertAccessTarget(namespace, kind, id);
      if (next !== null) assertEphemeralDraftTarget(next, namespace, kind, id);
      if (expectedExpiresAt !== undefined) assertAccessTimestamp(expectedExpiresAt, 'expectedExpiresAt');
      return transaction('IMMEDIATE', (handle) => {
        if (liveEphemeralVersion(handle, namespace, kind, id, storeClock(), expectedExpiresAt) !== expectedVersion) return false;
        if (next === null) prepare(handle, 'DELETE FROM aa_access_ephemeral WHERE namespace = ? AND kind = ? AND id = ?').run(namespace, kind, id);
        else writeEphemeral(handle, next, expectedVersion + 1);
        return true;
      });
    },
    async replace(namespace, kind, oldId, expectedVersion, next) {
      assertAccessTarget(namespace, kind, oldId);
      assertEphemeralDraftTarget(next, namespace, kind);
      return transaction('IMMEDIATE', (handle) => {
        const at = storeClock();
        if (liveEphemeralVersion(handle, namespace, kind, oldId, at) !== expectedVersion) return false;
        if (next.id === oldId) {
          writeEphemeral(handle, next, expectedVersion + 1);
          return true;
        }
        if (liveEphemeralVersion(handle, namespace, kind, next.id, at) !== undefined) return false;
        prepare(handle, 'DELETE FROM aa_access_ephemeral WHERE namespace = ? AND kind = ? AND id = ?').run(namespace, kind, oldId);
        writeEphemeral(handle, next, storedEphemeralVersion(handle, namespace, kind, next.id) + 1);
        return true;
      });
    },
    async listByParent(namespace, kind, parentId, at, limit) {
      assertAccessTarget(namespace, kind, parentId, 'parentId');
      assertAccessTimestamp(at, 'now');
      assertLimit(limit);
      const rows = use((handle) => prepare(handle, 'SELECT * FROM aa_access_ephemeral WHERE namespace = ? AND kind = ? AND parent_id = ? AND expires_at > ? ORDER BY id LIMIT ?')
        .all(namespace, kind, parentId, at, limit) as Row[]);
      return rows.map((row) => ephemeralFromRow(row as RowAsRead<ReturnType<typeof ephemeralRowValues>>, TEXT_ROW_CODEC));
    },
    async deleteByParent(namespace, kind, parentId) {
      assertAccessTarget(namespace, kind, parentId, 'parentId');
      return use((handle) => Number(prepare(handle, 'DELETE FROM aa_access_ephemeral WHERE namespace = ? AND kind = ? AND parent_id = ?').run(namespace, kind, parentId).changes));
    },
    async pruneExpired(at, limit) {
      assertAccessTimestamp(at, 'now');
      assertLimit(limit);
      return use((handle) => Number(prepare(handle, `DELETE FROM aa_access_ephemeral WHERE rowid IN (
        SELECT rowid FROM aa_access_ephemeral WHERE expires_at <= ? ORDER BY expires_at LIMIT ?)`).run(at, limit).changes));
    },
  };

  return {
    location: options.path,
    async revision() {
      return use(readMeta);
    },
    async load({ namespaces }) {
      assertNamespaces(namespaces);
      return transaction('DEFERRED', (handle) => {
        const meta = readMeta(handle);
        const keyIds = namespaces.includes(ACCESS_KEY_NAMESPACE)
          ? (prepare(handle, 'SELECT key_id FROM aa_access_keys ORDER BY key_id').all() as Row[]).map((row) => String(row['key_id']))
          : [];
        const entities = (prepare(handle, 'SELECT * FROM aa_access_entities WHERE namespace IN (SELECT value FROM json_each(?)) ORDER BY namespace, kind, id')
          .all(JSON.stringify(namespaces)) as Row[]).map((row) => storedEntityFromRow(row as RowAsRead<ReturnType<typeof accessEntityRowValues>>, TEXT_ROW_CODEC));
        return { storeId: meta.storeId, revision: meta.revision, keys: readKeys(handle, keyIds), entities };
      });
    },
    async entityNamespaces() {
      return use((handle) => (prepare(handle, 'SELECT DISTINCT namespace FROM aa_access_entities ORDER BY namespace').all() as Row[]).map((row) => String(row['namespace'])));
    },
    async changesSince(since, { namespaces }) {
      assertNamespaces(namespaces);
      return transaction('DEFERRED', (handle) => {
        const { revision } = readMeta(handle);
        const oldest = (prepare(handle, 'SELECT min(revision) AS oldest FROM aa_access_changes').get() as Row)['oldest'];
        if (!changeLogCovers(since, revision, oldest === null ? undefined : Number(oldest))) return { reset: true } as const;
        const entries = (prepare(handle, 'SELECT entries FROM aa_access_changes WHERE revision > ? ORDER BY revision').all(since) as Row[])
          .map((row) => parseAccessChangeRefs(row['entries']));
        const folded = foldAccessChanges(entries, namespaces);
        return {
          revision,
          keys: readKeys(handle, folded.keys),
          entities: folded.entities.flatMap((ref) => readEntity(handle, ref) ?? []),
          purgedKeys: folded.purgedKeys,
          purgedEntities: folded.purgedEntities,
        };
      });
    },
    async committed(nonce) {
      assertAccessNonce(nonce);
      return use((handle) => prepare(handle, 'SELECT 1 FROM aa_access_changes WHERE nonce = ?').get(nonce) !== undefined);
    },
    async commit(nonce, ops, commitOptions) {
      assertAccessWriteBatch(nonce, ops, commitOptions);
      return transaction('IMMEDIATE', (handle) => {
        // Before any op writes: a missing meta row is re-created only while the store is empty.
        assertCommitPlannedOn(commitOptions, readMeta(handle));
        if (prepare(handle, 'SELECT 1 FROM aa_access_changes WHERE nonce = ?').get(nonce) !== undefined) {
          throw new AccessRecordConflictError(`nonce:${nonce}`, 'a commit with this nonce already landed');
        }
        const recordRevisions = new Map<string, number>();
        for (const op of ops) {
          if (op.op === 'put_key' || op.op === 'purge_key') {
            const keyId = op.op === 'put_key' ? op.key.keyId : op.keyId;
            const before = recordRevision(handle, 'SELECT record_revision FROM aa_access_keys WHERE key_id = ?', keyId);
            if (op.expectedRevision === null ? before !== undefined : before !== op.expectedRevision) throw new AccessRecordConflictError(keyId);
            if (op.op === 'purge_key') {
              // Secrets go by the foreign key's cascade.
              prepare(handle, 'DELETE FROM aa_access_keys WHERE key_id = ?').run(keyId);
              prepare(handle, 'DELETE FROM aa_access_key_usage WHERE key_id = ?').run(keyId);
              recordRevisions.delete(keyId);
              continue;
            }
            const row = accessKeyRowValues(op.key, (before ?? 0) + 1);
            if (before === undefined) prepare(handle, insertSql('aa_access_keys', KEY_COLUMNS)).run({ ...row });
            else prepare(handle, `UPDATE aa_access_keys SET ${assignments(KEY_COLUMNS.slice(1))} WHERE key_id = $key_id`).run({ ...row });
            prepare(handle, 'DELETE FROM aa_access_key_secrets WHERE key_id = ?').run(keyId);
            const insertSecret = prepare(handle, insertSql('aa_access_key_secrets', SECRET_COLUMNS));
            for (const secret of accessSecretRowValues(op.key)) insertSecret.run({ ...secret });
            recordRevisions.set(keyId, row.record_revision);
            continue;
          }
          const ref: EntityRef = op.op === 'put_entity' ? op.entity : op;
          const id = entityRecordId(ref);
          const before = recordRevision(handle, 'SELECT record_revision FROM aa_access_entities WHERE namespace = ? AND kind = ? AND id = ?', ref.namespace, ref.kind, ref.id);
          if (op.expectedRevision === null ? before !== undefined : before !== op.expectedRevision) throw new AccessRecordConflictError(id);
          if (op.op === 'purge_entity') {
            prepare(handle, 'DELETE FROM aa_access_entities WHERE namespace = ? AND kind = ? AND id = ?').run(ref.namespace, ref.kind, ref.id);
            recordRevisions.delete(id);
            continue;
          }
          const { entity } = op;
          if (entity.uniqueKey !== null && entity.deletedAt === null) {
            const holder = prepare(handle, 'SELECT 1 FROM aa_access_entities WHERE namespace = ? AND kind = ? AND unique_key = ? AND deleted_at IS NULL AND id <> ?')
              .get(entity.namespace, entity.kind, entity.uniqueKey, entity.id);
            if (holder !== undefined) throw new AccessUniqueConflictError(entity.namespace, entity.kind, entity.uniqueKey);
          }
          const row = accessEntityRowValues(entity, (before ?? 0) + 1);
          if (before === undefined) prepare(handle, insertSql('aa_access_entities', ENTITY_COLUMNS)).run({ ...row });
          else prepare(handle, `UPDATE aa_access_entities SET ${assignments(ENTITY_COLUMNS.slice(3))} WHERE namespace = $namespace AND kind = $kind AND id = $id`).run({ ...row });
          recordRevisions.set(id, row.record_revision);
        }
        prepare(handle, 'UPDATE aa_access_meta SET revision = revision + 1 WHERE id = 1').run();
        const { storeId, revision } = readMeta(handle);
        const committedAt = now();
        prepare(handle, 'INSERT INTO aa_access_changes (revision, nonce, committed_at, entries) VALUES (?, ?, ?, ?)')
          .run(revision, nonce, new Date(committedAt).toISOString(), JSON.stringify(accessChangeRefs(ops)));
        // Drop a prefix only, so the retained log stays contiguous.
        prepare(handle, `DELETE FROM aa_access_changes WHERE revision <= (
          SELECT max(revision) FROM aa_access_changes WHERE revision <= ? AND committed_at < ?)`)
          .run(revision - retention.minEntries, new Date(committedAt - retention.maxAgeMs).toISOString());
        return { storeId, revision, recordRevisions };
      });
    },
    async getKey(keyId) {
      assertAccessKeyIds([keyId]);
      return transaction('DEFERRED', (handle) => readKeys(handle, [keyId])[0]);
    },
    async getEntity(namespace, kind, id) {
      assertAccessTarget(namespace, kind, id);
      return use((handle) => readEntity(handle, { namespace, kind, id }));
    },
    async listEntities(namespace, kind, query) {
      assertAccessEntityQuery(namespace, kind, query);
      const rows = use((handle) => prepare(handle, `SELECT * FROM aa_access_entities WHERE namespace = $namespace AND kind = $kind AND deleted_at IS NULL
        AND ($parentId IS NULL OR parent_id = $parentId) AND ($status IS NULL OR status = $status) AND ($afterId IS NULL OR id > $afterId)
        ORDER BY id LIMIT $limit`).all({ namespace, kind, parentId: query.parentId ?? null, status: query.status ?? null, afterId: query.afterId ?? null, limit: query.limit }) as Row[]);
      return rows.map((row) => storedEntityFromRow(row as RowAsRead<ReturnType<typeof accessEntityRowValues>>, TEXT_ROW_CODEC));
    },
    usage,
    ephemeral,
    async close() {
      if (closed) return;
      closed = true;
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        // best-effort; the WAL is replayed on the next open either way
      }
      db.close();
    },
  };
}
