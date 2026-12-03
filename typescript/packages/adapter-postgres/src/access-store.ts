// The access store on Postgres, for replicas sharing one database. It is the
// twin of the embedded SQLite store (gateway/src/access/store/
// sqlite-access-store.ts): the same tables and CHECK constraints, with
// `timestamptz` and `jsonb` for SQLite's TEXT, and the same row mapping from
// `@tokedex/ports`, so both pass one conformance suite.
//
// A commit locks the single `aa_access_meta` row `FOR UPDATE` first, which
// serialises every commit across replicas (admin frequency, so the lock is
// cheap) and gives each exactly the next revision. Under that lock the
// revision the batch was planned on, when it names one, is checked against
// the row, every named record's revision is read in one pass, and each op's
// expectation is checked, in op order, before its write; the partial
// unique index turns a live unique-key clash into 23505, reported as
// `AccessUniqueConflictError`. Every value is a bound parameter; the only SQL
// text is fixed identifiers. Id columns use the "C" collation so key order is
// byte order, as in SQLite and the in-memory reference.

import { randomUUID } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import {
  ACCESS_KEY_NAMESPACE,
  AccessRecordConflictError,
  AccessStoreUnavailableError,
  AccessUniqueConflictError,
  DEFAULT_ACCESS_CHANGE_LOG_RETENTION,
  TEXT_ROW_CODEC,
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
  type AccessJson,
  type AccessRowCodec,
  type AccessStore,
  type AccessStoreRevision,
  type AccessWriteOp,
  type EntityRef,
  type EphemeralDraft,
  type EphemeralRecord,
  type EphemeralStore,
  type KeyUsageStore,
  type RowAsRead,
  type StoredAccessKey,
  type StoredEntity,
} from '@tokedex/ports';
import { executeStatements, type NamespacedMigrations } from './namespaced-migrations.js';
import type { Database } from './schema.js';
import { reachable } from './unavailable.js';

const ACCESS_STORE_DDL: readonly string[] = [
  `CREATE TABLE aa_access_meta (
    id smallint PRIMARY KEY CHECK (id = 1),
    store_id text NOT NULL,
    revision bigint NOT NULL CHECK (revision >= 0)
  )`,
  `CREATE TABLE aa_access_keys (
    key_id text COLLATE "C" PRIMARY KEY,
    key_type text NOT NULL CHECK (key_type IN ('inference', 'management')),
    name text NOT NULL,
    description text,
    status text NOT NULL CHECK (status IN ('active', 'disabled', 'revoked')),
    owner_kind text NOT NULL CHECK (owner_kind IN ('personal', 'service', 'none')),
    owner_user_id text,
    workspace_id text,
    created_at timestamptz NOT NULL,
    created_by_kind text NOT NULL,
    created_by_id text,
    updated_at timestamptz NOT NULL,
    expires_at timestamptz,
    disabled_at timestamptz,
    revoked_at timestamptz,
    revoked_reason text,
    allowed_models jsonb CHECK (jsonb_typeof(allowed_models) = 'array'),
    grants jsonb,
    preset text,
    limits jsonb NOT NULL CHECK (jsonb_typeof(limits) = 'object'),
    tags jsonb NOT NULL CHECK (jsonb_typeof(tags) = 'array'),
    extensions jsonb NOT NULL CHECK (jsonb_typeof(extensions) = 'object'),
    held_by jsonb CHECK (jsonb_typeof(held_by) = 'object'),
    record_revision bigint NOT NULL CHECK (record_revision >= 1),
    CHECK ((key_type = 'management') = (grants IS NOT NULL)),
    CHECK (key_type = 'inference' OR allowed_models IS NULL),
    CHECK (status <> 'revoked' OR revoked_at IS NOT NULL)
  )`,
  `CREATE TABLE aa_access_key_secrets (
    key_id text COLLATE "C" NOT NULL REFERENCES aa_access_keys (key_id) ON DELETE CASCADE,
    generation integer NOT NULL CHECK (generation >= 0),
    format text NOT NULL CHECK (format IN ('v2', 'v1')),
    verifier text CHECK (verifier IS NULL OR substr(verifier, 1, 6) = 'hmac1:'),
    created_at timestamptz NOT NULL,
    not_after timestamptz,
    retired_at timestamptz,
    PRIMARY KEY (key_id, generation)
  )`,
  `CREATE TABLE aa_access_entities (
    namespace text COLLATE "C" NOT NULL,
    kind text COLLATE "C" NOT NULL,
    id text COLLATE "C" NOT NULL,
    unique_key text,
    parent_id text,
    status text,
    body jsonb NOT NULL CHECK (jsonb_typeof(body) = 'object'),
    record_revision bigint NOT NULL CHECK (record_revision >= 1),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    deleted_at timestamptz,
    PRIMARY KEY (namespace, kind, id)
  )`,
  'CREATE UNIQUE INDEX aa_access_entities_unique ON aa_access_entities (namespace, kind, unique_key) WHERE unique_key IS NOT NULL AND deleted_at IS NULL',
  'CREATE INDEX aa_access_entities_parent ON aa_access_entities (namespace, kind, parent_id, id) WHERE parent_id IS NOT NULL',
  `CREATE TABLE aa_access_changes (
    revision bigint PRIMARY KEY CHECK (revision >= 1),
    nonce text NOT NULL UNIQUE,
    committed_at timestamptz NOT NULL,
    entries jsonb NOT NULL CHECK (jsonb_typeof(entries) = 'array')
  )`,
  `CREATE TABLE aa_access_key_usage (
    key_id text COLLATE "C" NOT NULL,
    generation integer NOT NULL CHECK (generation >= 0),
    last_used_at timestamptz NOT NULL,
    PRIMARY KEY (key_id, generation)
  )`,
  `CREATE TABLE aa_access_ephemeral (
    namespace text COLLATE "C" NOT NULL,
    kind text COLLATE "C" NOT NULL,
    id text COLLATE "C" NOT NULL,
    parent_id text COLLATE "C",
    body jsonb NOT NULL CHECK (jsonb_typeof(body) = 'object'),
    expires_at timestamptz NOT NULL,
    version bigint NOT NULL CHECK (version >= 1),
    PRIMARY KEY (namespace, kind, id)
  )`,
  'CREATE INDEX aa_access_ephemeral_expiry ON aa_access_ephemeral (expires_at)',
  'CREATE INDEX aa_access_ephemeral_parent ON aa_access_ephemeral (namespace, kind, parent_id, id) WHERE parent_id IS NOT NULL',
];

/** The `access` namespace, run by the composition root after the main list. */
export const ACCESS_STORE_MIGRATIONS: NamespacedMigrations = {
  namespace: 'access',
  migrations: {
    '0001_access_store': {
      up: (db) => executeStatements(db, ACCESS_STORE_DDL),
      async down(db) {
        for (const table of ['aa_access_ephemeral', 'aa_access_key_usage', 'aa_access_changes', 'aa_access_entities', 'aa_access_key_secrets', 'aa_access_keys', 'aa_access_meta']) {
          await db.schema.dropTable(table).ifExists().execute();
        }
      },
    },
    '0002_key_provider_limits': {
      up: (db) => executeStatements(db, ["ALTER TABLE aa_access_keys ADD COLUMN allowed_providers jsonb CHECK (jsonb_typeof(allowed_providers) = 'array') CHECK (key_type = 'inference' OR allowed_providers IS NULL)"]),
      down: (db) => executeStatements(db, ['ALTER TABLE aa_access_keys DROP COLUMN allowed_providers']),
    },
  },
};

export interface PostgresAccessStoreOptions {
  /** The database summary, for messages. */
  readonly location: string;
  /** The store clock: change-log age, and ephemeral liveness for the calls that take no `now`. */
  readonly now?: () => number;
  readonly changeLogRetention?: AccessChangeLogRetention;
}

// pg hands back jsonb parsed and timestamptz as a `Date`.
const PG_ROW_CODEC: AccessRowCodec = {
  json: (value) => value as AccessJson,
  time: (value) => (value instanceof Date ? value : new Date(String(value))).toISOString(),
};

type Executor = Kysely<Database> | Transaction<Database>;
type Row = Record<string, unknown>;

function isUniqueViolation(error: unknown, constraint: string): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505' && (error as { constraint?: unknown }).constraint === constraint;
}

/** Refs grouped by (namespace, kind), each group one indexed `id = ANY` query. */
function groupByKind(refs: readonly EntityRef[]): Iterable<{ readonly namespace: string; readonly kind: string; readonly ids: string[] }> {
  const groups = new Map<string, { namespace: string; kind: string; ids: string[] }>();
  for (const ref of refs) {
    const group = groups.get(`${ref.namespace}/${ref.kind}`) ?? { namespace: ref.namespace, kind: ref.kind, ids: [] };
    group.ids.push(ref.id);
    groups.set(`${ref.namespace}/${ref.kind}`, group);
  }
  return groups.values();
}

/**
 * The stored revision of every record a commit's ops name, keys by key id and
 * entities by record id; a record absent from its map does not exist. One
 * query for the keys and one per entity kind, however many ops there are.
 */
async function readRecordRevisions(trx: Transaction<Database>, ops: readonly AccessWriteOp[]): Promise<{ keys: Map<string, number>; entities: Map<string, number> }> {
  const keyIds: string[] = [];
  const refs: EntityRef[] = [];
  for (const op of ops) {
    if (op.op === 'put_key') keyIds.push(op.key.keyId);
    else if (op.op === 'purge_key') keyIds.push(op.keyId);
    else refs.push(op.op === 'put_entity' ? op.entity : op);
  }
  const keys = new Map<string, number>();
  if (keyIds.length > 0) {
    const { rows } = await sql<{ key_id: string; record_revision: string }>`SELECT key_id, record_revision FROM aa_access_keys WHERE key_id = ANY(${keyIds}::text[])`.execute(trx);
    for (const row of rows) keys.set(row.key_id, Number(row.record_revision));
  }
  const entities = new Map<string, number>();
  for (const group of groupByKind(refs)) {
    const { rows } = await sql<{ id: string; record_revision: string }>`SELECT id, record_revision FROM aa_access_entities
      WHERE namespace = ${group.namespace} AND kind = ${group.kind} AND id = ANY(${group.ids}::text[])`.execute(trx);
    for (const row of rows) entities.set(entityRecordId({ namespace: group.namespace, kind: group.kind, id: row.id }), Number(row.record_revision));
  }
  return { keys, entities };
}

// Bound parameters per INSERT stay under Postgres's 65,535 at seven per secret row.
const SECRET_INSERT_CHUNK = 1_000;

// Thrown inside a transaction to roll it back when an ephemeral rotation
// finds its new id taken; the caller answers false.
class RotationRefused extends Error {}

export function createPostgresAccessStore(db: Kysely<Database>, options: PostgresAccessStoreOptions): AccessStore {
  const now = options.now ?? Date.now;
  const retention = options.changeLogRetention ?? DEFAULT_ACCESS_CHANGE_LOG_RETENTION;
  assertChangeLogRetention(retention);
  const location = `${options.location} access store`;
  let closed = false;
  let metaReady: Promise<void> | undefined;

  const unavailable = (cause: unknown) => new AccessStoreUnavailableError(`access store at ${location} is unreachable`, { cause });
  const metaMissing = () => new AccessStoreUnavailableError(`access store at ${location} holds records but no metadata row; it was changed outside the gateway`);

  // The singleton row is created on first use rather than by the migration,
  // so a store whose tables were all emptied (by an operator, or a test) comes
  // back as a new one. Beside surviving records it is never re-created: a new
  // row would restart revisions under the retained change log, so those calls
  // fail closed instead.
  function createMeta(executor: Executor): Promise<unknown> {
    return sql`INSERT INTO aa_access_meta (id, store_id, revision)
      SELECT 1, ${randomUUID()}, 0
      WHERE NOT EXISTS (SELECT 1 FROM aa_access_keys) AND NOT EXISTS (SELECT 1 FROM aa_access_entities) AND NOT EXISTS (SELECT 1 FROM aa_access_changes)
      ON CONFLICT (id) DO NOTHING`.execute(executor);
  }

  // Once per instance, outside any transaction, so replicas booting together
  // on a fresh database race only on this autocommit insert.
  function ensureMeta(): Promise<void> {
    metaReady ??= createMeta(db).then(() => undefined, (error: unknown) => {
      metaReady = undefined;
      throw error;
    });
    return metaReady;
  }

  /** Every public call: refused once closed, the meta row present, a lost connection reported as unavailable. */
  function call<T>(run: () => Promise<T>): Promise<T> {
    if (closed) return Promise.reject(new AccessStoreUnavailableError('access store is closed'));
    return reachable(async () => {
      await ensureMeta();
      return run();
    }, unavailable);
  }

  /** The meta row, re-created if it vanished while the store was empty; `lock` holds it for the rest of the transaction. */
  async function selectMeta(executor: Executor, lock: boolean): Promise<Row> {
    const select = () => sql<Row>`SELECT store_id, revision FROM aa_access_meta WHERE id = 1 ${lock ? sql`FOR UPDATE` : sql``}`.execute(executor);
    let { rows } = await select();
    if (rows[0] === undefined) {
      await createMeta(executor);
      ({ rows } = await select());
    }
    if (rows[0] === undefined) throw metaMissing();
    return rows[0];
  }

  function metaRevision(row: Row): AccessStoreRevision {
    return { storeId: String(row['store_id']), revision: Number(row['revision']) };
  }

  async function readMeta(executor: Executor): Promise<AccessStoreRevision> {
    return metaRevision(await selectMeta(executor, false));
  }

  /** Keys by id, in the order asked, each with its secrets in generation order. */
  async function readKeys(executor: Executor, keyIds: readonly string[]): Promise<StoredAccessKey[]> {
    if (keyIds.length === 0) return [];
    const ids = [...keyIds];
    const { rows } = await sql<Row>`SELECT * FROM aa_access_keys WHERE key_id = ANY(${ids}::text[])`.execute(executor);
    const { rows: secrets } = await sql<Row>`SELECT * FROM aa_access_key_secrets WHERE key_id = ANY(${ids}::text[]) ORDER BY key_id, generation`.execute(executor);
    const byKey = new Map<string, Row[]>();
    for (const secret of secrets) byKey.set(String(secret['key_id']), [...(byKey.get(String(secret['key_id'])) ?? []), secret]);
    const keys = new Map(rows.map((row) => [String(row['key_id']), storedAccessKeyFromRow(row as RowAsRead<ReturnType<typeof accessKeyRowValues>>, (byKey.get(String(row['key_id'])) ?? []) as RowAsRead<ReturnType<typeof accessSecretRowValues>[number]>[], PG_ROW_CODEC)]));
    return keyIds.flatMap((keyId) => keys.get(keyId) ?? []);
  }

  const entityFrom = (row: Row): StoredEntity => storedEntityFromRow(row as RowAsRead<ReturnType<typeof accessEntityRowValues>>, PG_ROW_CODEC);
  const ephemeralFrom = (row: Row): EphemeralRecord => ephemeralFromRow(row as RowAsRead<ReturnType<typeof ephemeralRowValues>>, PG_ROW_CODEC);

  /** Entities by ref, in the order asked; one indexed query per (namespace, kind). */
  async function readEntities(executor: Executor, refs: readonly EntityRef[]): Promise<StoredEntity[]> {
    const found = new Map<string, StoredEntity>();
    for (const group of groupByKind(refs)) {
      const { rows } = await sql<Row>`SELECT * FROM aa_access_entities WHERE namespace = ${group.namespace} AND kind = ${group.kind} AND id = ANY(${group.ids}::text[])`.execute(executor);
      for (const row of rows) {
        const entity = entityFrom(row);
        found.set(entityRecordId(entity), entity);
      }
    }
    return refs.flatMap((ref) => found.get(entityRecordId(ref)) ?? []);
  }

  const storeClock = () => new Date(now()).toISOString();
  // What was written, as a read would return it: never the caller's objects.
  const copyEphemeral = (draft: EphemeralDraft, version: number): EphemeralRecord => ephemeralFromRow(ephemeralRowValues(draft, version), TEXT_ROW_CODEC);

  /** Insert the draft, or take over the row holding its id when `onlyExpired` allows; the version written, or undefined. */
  async function upsertEphemeral(executor: Executor, draft: EphemeralDraft, onlyExpired: boolean): Promise<number | undefined> {
    const row = ephemeralRowValues(draft, 1);
    const { rows } = await sql<{ version: string }>`INSERT INTO aa_access_ephemeral AS e (namespace, kind, id, parent_id, body, expires_at, version)
      VALUES (${row.namespace}, ${row.kind}, ${row.id}, ${row.parent_id}, ${row.body}::jsonb, ${row.expires_at}, 1)
      ON CONFLICT (namespace, kind, id) DO UPDATE SET parent_id = EXCLUDED.parent_id, body = EXCLUDED.body, expires_at = EXCLUDED.expires_at, version = e.version + 1
      ${onlyExpired ? sql`WHERE e.expires_at <= ${storeClock()}` : sql``}
      RETURNING version`.execute(executor);
    return rows[0] === undefined ? undefined : Number(rows[0].version);
  }

  const usage: KeyUsageStore = {
    async touch(entries) {
      assertKeyUsageEntries(entries);
      // One row per (key, generation) with the latest instant, in key order:
      // an upsert may not touch a row twice, and a fixed order keeps two
      // replicas' touches from deadlocking.
      const latest = new Map<string, { keyId: string; generation: number; lastUsedAt: string }>();
      for (const entry of entries) {
        const id = `${entry.keyId}\u0000${entry.generation}`;
        const previous = latest.get(id);
        if (previous === undefined || entry.lastUsedAt > previous.lastUsedAt) latest.set(id, { keyId: entry.keyId, generation: entry.generation, lastUsedAt: entry.lastUsedAt });
      }
      const rows = [...latest.values()].sort((left, right) => (left.keyId < right.keyId ? -1 : left.keyId > right.keyId ? 1 : left.generation - right.generation));
      return call(async () => {
        if (rows.length === 0) return;
        // A late touch for a purged or unknown key is dropped rather than
        // leaving a usage row no key owns.
        await sql`INSERT INTO aa_access_key_usage (key_id, generation, last_used_at)
          SELECT u.key_id, u.generation, u.last_used_at
          FROM unnest(${rows.map((row) => row.keyId)}::text[], ${rows.map((row) => row.generation)}::integer[], ${rows.map((row) => row.lastUsedAt)}::timestamptz[]) WITH ORDINALITY AS u(key_id, generation, last_used_at, position)
          WHERE EXISTS (SELECT 1 FROM aa_access_keys k WHERE k.key_id = u.key_id)
          ORDER BY u.position
          ON CONFLICT (key_id, generation) DO UPDATE SET last_used_at = GREATEST(aa_access_key_usage.last_used_at, EXCLUDED.last_used_at)`.execute(db);
      });
    },
    async read(keyIds) {
      assertAccessKeyIds(keyIds);
      return call(async () => {
        const { rows } = await sql<Row>`SELECT key_id, generation, last_used_at FROM aa_access_key_usage WHERE key_id = ANY(${[...keyIds]}::text[]) ORDER BY key_id, generation`.execute(db);
        const result = new Map<string, { generation: number; lastUsedAt: string }[]>();
        for (const row of rows) {
          const keyId = String(row['key_id']);
          result.set(keyId, [...(result.get(keyId) ?? []), { generation: Number(row['generation']), lastUsedAt: PG_ROW_CODEC.time(row['last_used_at']) }]);
        }
        return result;
      });
    },
  };

  const ephemeral: EphemeralStore = {
    async get(namespace, kind, id, at) {
      assertAccessTarget(namespace, kind, id);
      assertAccessTimestamp(at, 'now');
      return call(async () => {
        const { rows } = await sql<Row>`SELECT * FROM aa_access_ephemeral WHERE namespace = ${namespace} AND kind = ${kind} AND id = ${id} AND expires_at > ${at}`.execute(db);
        return rows[0] === undefined ? undefined : ephemeralFrom(rows[0]);
      });
    },
    async put(draft) {
      assertEphemeralDraftShape(draft);
      return call(async () => copyEphemeral(draft, (await upsertEphemeral(db, draft, false))!));
    },
    async putIfAbsent(draft) {
      assertEphemeralDraftShape(draft);
      return call(async () => {
        const version = await upsertEphemeral(db, draft, true);
        return version === undefined ? undefined : copyEphemeral(draft, version);
      });
    },
    async compareAndSet(namespace, kind, id, expectedVersion, next, expectedExpiresAt) {
      assertAccessTarget(namespace, kind, id);
      if (next !== null) assertEphemeralDraftTarget(next, namespace, kind, id);
      if (expectedExpiresAt !== undefined) assertAccessTimestamp(expectedExpiresAt, 'expectedExpiresAt');
      return call(async () => {
        const guard = sql`namespace = ${namespace} AND kind = ${kind} AND id = ${id} AND version = ${expectedVersion} AND expires_at > ${storeClock()}
          ${expectedExpiresAt === undefined ? sql`` : sql`AND expires_at = ${expectedExpiresAt}`}`;
        if (next === null) return (await sql`DELETE FROM aa_access_ephemeral WHERE ${guard}`.execute(db)).numAffectedRows === 1n;
        const row = ephemeralRowValues(next, expectedVersion + 1);
        const result = await sql`UPDATE aa_access_ephemeral SET parent_id = ${row.parent_id}, body = ${row.body}::jsonb, expires_at = ${row.expires_at}, version = ${row.version}
          WHERE ${guard}`.execute(db);
        return result.numAffectedRows === 1n;
      });
    },
    async replace(namespace, kind, oldId, expectedVersion, next) {
      assertAccessTarget(namespace, kind, oldId);
      assertEphemeralDraftTarget(next, namespace, kind);
      return call(async () => {
        try {
          return await db.transaction().execute(async (trx) => {
            const deleted = await sql`DELETE FROM aa_access_ephemeral
              WHERE namespace = ${namespace} AND kind = ${kind} AND id = ${oldId} AND version = ${expectedVersion} AND expires_at > ${storeClock()}`.execute(trx);
            if (deleted.numAffectedRows !== 1n) return false;
            if (next.id === oldId) {
              const row = ephemeralRowValues(next, expectedVersion + 1);
              await sql`INSERT INTO aa_access_ephemeral (namespace, kind, id, parent_id, body, expires_at, version)
                VALUES (${row.namespace}, ${row.kind}, ${row.id}, ${row.parent_id}, ${row.body}::jsonb, ${row.expires_at}, ${row.version})`.execute(trx);
              return true;
            }
            if ((await upsertEphemeral(trx, next, true)) === undefined) throw new RotationRefused();
            return true;
          });
        } catch (error) {
          if (error instanceof RotationRefused) return false;
          throw error;
        }
      });
    },
    async listByParent(namespace, kind, parentId, at, limit) {
      assertAccessTarget(namespace, kind, parentId, 'parentId');
      assertAccessTimestamp(at, 'now');
      assertLimit(limit);
      return call(async () => {
        const { rows } = await sql<Row>`SELECT * FROM aa_access_ephemeral
          WHERE namespace = ${namespace} AND kind = ${kind} AND parent_id = ${parentId} AND expires_at > ${at} ORDER BY id LIMIT ${limit}`.execute(db);
        return rows.map(ephemeralFrom);
      });
    },
    async deleteByParent(namespace, kind, parentId) {
      assertAccessTarget(namespace, kind, parentId, 'parentId');
      return call(async () => Number((await sql`DELETE FROM aa_access_ephemeral WHERE namespace = ${namespace} AND kind = ${kind} AND parent_id = ${parentId}`.execute(db)).numAffectedRows ?? 0n));
    },
    async pruneExpired(at, limit) {
      assertAccessTimestamp(at, 'now');
      assertLimit(limit);
      return call(async () => Number((await sql`DELETE FROM aa_access_ephemeral WHERE (namespace, kind, id) IN (
        SELECT namespace, kind, id FROM aa_access_ephemeral WHERE expires_at <= ${at} ORDER BY expires_at LIMIT ${limit})`.execute(db)).numAffectedRows ?? 0n));
    },
  };

  return {
    location,
    async revision() {
      return call(() => readMeta(db));
    },
    async load({ namespaces }) {
      assertNamespaces(namespaces);
      return call(() => db.transaction().setIsolationLevel('repeatable read').execute(async (trx) => {
        const meta = await readMeta(trx);
        const keyIds = namespaces.includes(ACCESS_KEY_NAMESPACE)
          ? (await sql<{ key_id: string }>`SELECT key_id FROM aa_access_keys ORDER BY key_id`.execute(trx)).rows.map((row) => row.key_id)
          : [];
        const { rows } = await sql<Row>`SELECT * FROM aa_access_entities WHERE namespace = ANY(${[...namespaces]}::text[]) ORDER BY namespace, kind, id`.execute(trx);
        return { storeId: meta.storeId, revision: meta.revision, keys: await readKeys(trx, keyIds), entities: rows.map(entityFrom) };
      }));
    },
    async entityNamespaces() {
      return call(async () => (await sql<{ namespace: string }>`SELECT DISTINCT namespace FROM aa_access_entities ORDER BY namespace`.execute(db)).rows.map((row) => row.namespace));
    },
    async changesSince(since, { namespaces }) {
      assertNamespaces(namespaces);
      return call(() => db.transaction().setIsolationLevel('repeatable read').execute(async (trx) => {
        const { revision } = await readMeta(trx);
        const oldest = (await sql<{ oldest: string | null }>`SELECT min(revision) AS oldest FROM aa_access_changes`.execute(trx)).rows[0]?.oldest ?? null;
        if (!changeLogCovers(since, revision, oldest === null ? undefined : Number(oldest))) return { reset: true } as const;
        const { rows } = await sql<{ entries: unknown }>`SELECT entries FROM aa_access_changes WHERE revision > ${since} ORDER BY revision`.execute(trx);
        const folded = foldAccessChanges(rows.map((row) => parseAccessChangeRefs(row.entries)), namespaces);
        return {
          revision,
          keys: await readKeys(trx, folded.keys),
          entities: await readEntities(trx, folded.entities),
          purgedKeys: folded.purgedKeys,
          purgedEntities: folded.purgedEntities,
        };
      }));
    },
    async committed(nonce) {
      assertAccessNonce(nonce);
      return call(async () => (await sql`SELECT 1 FROM aa_access_changes WHERE nonce = ${nonce}`.execute(db)).rows.length > 0);
    },
    async commit(nonce, ops, options) {
      assertAccessWriteBatch(nonce, ops, options);
      return call(() => db.transaction().execute(async (trx) => {
        // Under the lock, so no other commit lands between this check and this commit.
        assertCommitPlannedOn(options, metaRevision(await selectMeta(trx, true)));
        if ((await sql`SELECT 1 FROM aa_access_changes WHERE nonce = ${nonce}`.execute(trx)).rows.length > 0) {
          throw new AccessRecordConflictError(`nonce:${nonce}`, 'a commit with this nonce already landed');
        }
        // Read once under the meta lock, then kept current as each op writes,
        // so an op sees what the ops before it in this commit left.
        const current = await readRecordRevisions(trx, ops);
        // A key's secrets are written once, after every op, from its last put.
        const secretsByKey = new Map<string, ReturnType<typeof accessSecretRowValues>>();
        const recordRevisions = new Map<string, number>();
        for (const op of ops) {
          if (op.op === 'put_key' || op.op === 'purge_key') {
            const keyId = op.op === 'put_key' ? op.key.keyId : op.keyId;
            const before = current.keys.get(keyId);
            if (op.expectedRevision === null ? before !== undefined : before !== op.expectedRevision) throw new AccessRecordConflictError(keyId);
            if (op.op === 'purge_key') {
              // Secrets go by the foreign key's cascade.
              await trx.deleteFrom('aa_access_keys').where('key_id', '=', keyId).execute();
              await trx.deleteFrom('aa_access_key_usage').where('key_id', '=', keyId).execute();
              current.keys.delete(keyId);
              secretsByKey.delete(keyId);
              recordRevisions.delete(keyId);
              continue;
            }
            const row = accessKeyRowValues(op.key, (before ?? 0) + 1);
            if (before === undefined) await trx.insertInto('aa_access_keys').values(row).execute();
            else {
              const { key_id: _, ...changes } = row;
              await trx.updateTable('aa_access_keys').set(changes).where('key_id', '=', keyId).execute();
            }
            current.keys.set(keyId, row.record_revision);
            secretsByKey.set(keyId, accessSecretRowValues(op.key));
            recordRevisions.set(keyId, row.record_revision);
            continue;
          }
          const ref: EntityRef = op.op === 'put_entity' ? op.entity : op;
          const id = entityRecordId(ref);
          const before = current.entities.get(id);
          if (op.expectedRevision === null ? before !== undefined : before !== op.expectedRevision) throw new AccessRecordConflictError(id);
          if (op.op === 'purge_entity') {
            await trx.deleteFrom('aa_access_entities').where('namespace', '=', ref.namespace).where('kind', '=', ref.kind).where('id', '=', ref.id).execute();
            current.entities.delete(id);
            recordRevisions.delete(id);
            continue;
          }
          const row = accessEntityRowValues(op.entity, (before ?? 0) + 1);
          try {
            if (before === undefined) await trx.insertInto('aa_access_entities').values(row).execute();
            else {
              const { namespace: _n, kind: _k, id: _i, ...changes } = row;
              await trx.updateTable('aa_access_entities').set(changes).where('namespace', '=', ref.namespace).where('kind', '=', ref.kind).where('id', '=', ref.id).execute();
            }
          } catch (error) {
            if (isUniqueViolation(error, 'aa_access_entities_unique')) throw new AccessUniqueConflictError(op.entity.namespace, op.entity.kind, op.entity.uniqueKey ?? '');
            throw error;
          }
          current.entities.set(id, row.record_revision);
          recordRevisions.set(id, row.record_revision);
        }
        if (secretsByKey.size > 0) {
          await sql`DELETE FROM aa_access_key_secrets WHERE key_id = ANY(${[...secretsByKey.keys()]}::text[])`.execute(trx);
          const secrets = [...secretsByKey.values()].flat();
          for (let start = 0; start < secrets.length; start += SECRET_INSERT_CHUNK) {
            await trx.insertInto('aa_access_key_secrets').values(secrets.slice(start, start + SECRET_INSERT_CHUNK)).execute();
          }
        }
        const { rows } = await sql<{ store_id: string; revision: string }>`UPDATE aa_access_meta SET revision = revision + 1 WHERE id = 1 RETURNING store_id, revision`.execute(trx);
        const storeId = rows[0]!.store_id;
        const revision = Number(rows[0]!.revision);
        const committedAt = now();
        await sql`INSERT INTO aa_access_changes (revision, nonce, committed_at, entries)
          VALUES (${revision}, ${nonce}, ${new Date(committedAt).toISOString()}, ${JSON.stringify(accessChangeRefs(ops))}::jsonb)`.execute(trx);
        // Drop a prefix only, so the retained log stays contiguous.
        await sql`DELETE FROM aa_access_changes WHERE revision <= (
          SELECT max(revision) FROM aa_access_changes WHERE revision <= ${revision - retention.minEntries} AND committed_at < ${new Date(committedAt - retention.maxAgeMs).toISOString()})`.execute(trx);
        return { storeId, revision, recordRevisions };
      }));
    },
    async getKey(keyId) {
      assertAccessKeyIds([keyId]);
      return call(() => db.transaction().setIsolationLevel('repeatable read').execute(async (trx) => (await readKeys(trx, [keyId]))[0]));
    },
    async getEntity(namespace, kind, id) {
      assertAccessTarget(namespace, kind, id);
      return call(async () => (await readEntities(db, [{ namespace, kind, id }]))[0]);
    },
    async listEntities(namespace, kind, query) {
      assertAccessEntityQuery(namespace, kind, query);
      return call(async () => {
        const { rows } = await sql<Row>`SELECT * FROM aa_access_entities
          WHERE namespace = ${namespace} AND kind = ${kind} AND deleted_at IS NULL
            ${query.parentId === undefined ? sql`` : sql`AND parent_id = ${query.parentId}`}
            ${query.status === undefined ? sql`` : sql`AND status = ${query.status}`}
            ${query.afterId === undefined ? sql`` : sql`AND id > ${query.afterId}`}
          ORDER BY id LIMIT ${query.limit}`.execute(db);
        return rows.map(entityFrom);
      });
    },
    usage,
    ephemeral,
    async close() {
      // The database handle belongs to the composition root, which drains it.
      closed = true;
    },
  };
}
