// The spend ledger on Postgres, for replicas sharing one database. It is the
// twin of the embedded SQLite ledger (gateway/src/access/store/
// sqlite-spend-store.ts), with the arithmetic from `@tokedex/ports`.
//
// A batch applies in one transaction: settlement ids are claimed with
// `ON CONFLICT DO NOTHING`, and only the ids this call inserted move counters,
// so two replicas flushing the same settlement charge it once. Rows are
// written in primary-key order, which gives every applier the same lock order
// (a deadlock or serialization failure is still retried). Counters are added
// to in SQL, saturating at the limit `@tokedex/ports` defines, and come back
// `RETURNING` their post-values. `updated_at` is the database clock, so a
// replica's `changedSince` cursor is immune to replica clock skew. A call with
// a floor first gives each counter it moves a row, at 0 where it had none,
// then locks them (`FOR UPDATE`, in that same order) and reads them, so a
// second credit racing on another replica, or another writer creating one of
// those counters, commits first and the call is judged on its post-value.

import { sql, type Kysely, type RawBuilder } from 'kysely';
import {
  SPEND_COUNTER_AMOUNT_COLUMNS,
  SPEND_COUNTER_COLUMNS,
  SPEND_COUNTER_LIMIT,
  SPEND_MODEL_COUNTER_AMOUNT_COLUMNS,
  SPEND_MODEL_COUNTER_COLUMNS,
  SPEND_TOKEN_COLUMNS,
  SpendStoreUnavailableError,
  assertChangedSinceRequest,
  assertSettlementFilter,
  assertSpendApplyOptions,
  assertSpendCounterQuery,
  assertSpendCountersRequest,
  assertSpendModelCountersRequest,
  assertSpendPruneCutoffs,
  assertSpendReprice,
  assertSpendSettlementShape,
  assertSpendUnpricedQuery,
  assertSpendUnpricedSettlementsQuery,
  compareSpendCounterKeys,
  decodeSpendQueryCursor,
  distinctReprices,
  distinctSettlements,
  encodeSpendQueryCursor,
  spendCounterDeltaRowValues,
  spendCounterFromRow,
  spendCounterId,
  spendDeltas,
  spendFloorCrossing,
  spendModelCounterDeltaRowValues,
  spendModelCounterFromRow,
  spendRepriceDeltas,
  spendSettlementFromRow,
  spendSettlementRowValues,
  spendUnpricedGroupFromRow,
  type RowAsRead,
  type SpendApplyOptions,
  type SpendApplyResult,
  type SpendCounter,
  type SpendCounterRowValues,
  type SpendModelCounterRowValues,
  type SpendReprice,
  type SpendRepriceResult,
  type SpendSettlement,
  type SpendSettlementRowValues,
  type SpendStore,
  type SpendUnpricedGroupRowValues,
} from '@tokedex/ports';
import { DB_CLOCK_MS, retryingConflicts } from './contended-writes.js';
import { executeStatements, replaceInCheck, type NamespacedMigrations } from './namespaced-migrations.js';
import type { Database } from './schema.js';
import { reachable } from './unavailable.js';

const tokenDdl = SPEND_TOKEN_COLUMNS.map((column) => `${column} bigint NOT NULL CHECK (${column} >= 0),`).join('\n    ');

const SPEND_STORE_DDL: readonly string[] = [
  `CREATE TABLE aa_spend_counters (
    scope_kind text COLLATE "C" NOT NULL CHECK (scope_kind IN ('key', 'user', 'workspace', 'org')),
    scope_id text COLLATE "C" NOT NULL,
    window_kind text COLLATE "C" NOT NULL CHECK (window_kind IN ('day', 'week', 'month', 'total')),
    window_start bigint NOT NULL,
    spent_nano_usd bigint NOT NULL,
    calls bigint NOT NULL CHECK (calls >= 0),
    unpriced_calls bigint NOT NULL CHECK (unpriced_calls >= 0),
    estimated_calls bigint NOT NULL CHECK (estimated_calls >= 0),
    ${tokenDdl}
    updated_at bigint NOT NULL,
    PRIMARY KEY (scope_kind, scope_id, window_kind, window_start)
  )`,
  'CREATE INDEX aa_spend_counters_updated ON aa_spend_counters (updated_at)',
  `CREATE TABLE aa_spend_model_counters (
    scope_kind text COLLATE "C" NOT NULL CHECK (scope_kind IN ('key', 'user', 'workspace', 'org')),
    scope_id text COLLATE "C" NOT NULL,
    day bigint NOT NULL,
    provider text COLLATE "C" NOT NULL,
    model text COLLATE "C" NOT NULL,
    spent_nano_usd bigint NOT NULL,
    calls bigint NOT NULL CHECK (calls >= 0),
    ${tokenDdl}
    updated_at bigint NOT NULL,
    PRIMARY KEY (scope_kind, scope_id, day, provider, model)
  )`,
  `CREATE TABLE aa_spend_settlements (
    settlement_id text COLLATE "C" PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN ('attempt', 'adjustment')),
    request_id text,
    admitted_at bigint NOT NULL,
    settled_at bigint NOT NULL,
    scopes jsonb NOT NULL CHECK (jsonb_typeof(scopes) = 'array'),
    windows jsonb CHECK (jsonb_typeof(windows) = 'array'),
    cost_nano_usd bigint NOT NULL,
    pricing text NOT NULL CHECK (pricing IN ('provider_reported', 'priced', 'estimated', 'unpriced', 'none')),
    provider text,
    model text,
    deployment_id text,
    price_source text,
    price_version text,
    usage jsonb CHECK (jsonb_typeof(usage) = 'object'),
    reason_code text CHECK (reason_code IN ('correction', 'grant', 'refund')),
    CHECK (kind = 'adjustment' OR cost_nano_usd >= 0)
  )`,
  'CREATE INDEX aa_spend_settlements_settled ON aa_spend_settlements (settled_at)',
  'CREATE INDEX aa_spend_settlements_request ON aa_spend_settlements (request_id) WHERE request_id IS NOT NULL',
  // A member can ask for their own settlements, so a scoped read must not
  // match against every settlement in retention. One row per (scope,
  // settlement), keyed in the read's order, makes it a range read of that
  // scope's rows alone, as in the SQLite ledger.
  `CREATE TABLE aa_spend_settlement_scopes (
    scope_kind text COLLATE "C" NOT NULL CHECK (scope_kind IN ('key', 'user', 'workspace', 'org')),
    scope_id text COLLATE "C" NOT NULL,
    settled_at bigint NOT NULL,
    settlement_id text COLLATE "C" NOT NULL,
    PRIMARY KEY (scope_kind, scope_id, settled_at, settlement_id)
  )`,
  'CREATE INDEX aa_spend_settlement_scopes_settled ON aa_spend_settlement_scopes (settled_at)',
];

/** The tables keyed by a spend scope. */
const SCOPED_TABLES = ['aa_spend_counters', 'aa_spend_model_counters', 'aa_spend_settlement_scopes'] as const;

/** The `limits` namespace, run by the composition root after the main list. */
export const SPEND_STORE_MIGRATIONS: NamespacedMigrations = {
  namespace: 'limits',
  migrations: {
    '0001_spend_ledger': {
      up: (db) => executeStatements(db, SPEND_STORE_DDL),
      async down(db) {
        for (const table of ['aa_spend_settlement_scopes', 'aa_spend_settlements', 'aa_spend_model_counters', 'aa_spend_counters']) {
          await db.schema.dropTable(table).ifExists().execute();
        }
      },
    },
    // A person's spend in one workspace (`member`), which a person's budget
    // within a workspace reads.
    '0002_member_scope': {
      up: (db) => executeStatements(db, SCOPED_TABLES.map((table) => replaceInCheck(table, 'scope_kind', ['key', 'member', 'user', 'workspace', 'org']))),
      async down(db) {
        for (const table of SCOPED_TABLES) await sql.raw(`DELETE FROM ${table} WHERE scope_kind = 'member'`).execute(db);
        await executeStatements(db, SCOPED_TABLES.map((table) => replaceInCheck(table, 'scope_kind', ['key', 'user', 'workspace', 'org'])));
      },
    },
    // One model's spend, in a workspace or across the organisation (`model`), which a model's budget reads.
    '0003_model_scope': {
      up: (db) => executeStatements(db, SCOPED_TABLES.map((table) => replaceInCheck(table, 'scope_kind', ['key', 'member', 'user', 'workspace', 'org', 'model']))),
      async down(db) {
        for (const table of SCOPED_TABLES) await sql.raw(`DELETE FROM ${table} WHERE scope_kind = 'model'`).execute(db);
        await executeStatements(db, SCOPED_TABLES.map((table) => replaceInCheck(table, 'scope_kind', ['key', 'member', 'user', 'workspace', 'org'])));
      },
    },
    '0004_provider_key': {
      up: (db) => executeStatements(db, ['ALTER TABLE aa_spend_settlements ADD COLUMN provider_key jsonb']),
    },
    // An unpriced attempt keeps what a later price reads, and records when one priced it.
    '0005_reprice': {
      up: (db) => executeStatements(db, [
        "ALTER TABLE aa_spend_settlements ADD COLUMN usage_detail jsonb CHECK (usage_detail IS NULL OR jsonb_typeof(usage_detail) = 'object')",
        'ALTER TABLE aa_spend_settlements ADD COLUMN repriced_at bigint',
        "CREATE INDEX aa_spend_settlements_unpriced ON aa_spend_settlements (provider, model, settlement_id) WHERE kind = 'attempt' AND pricing = 'unpriced' AND provider IS NOT NULL AND model IS NOT NULL",
      ]),
      down: (db) => executeStatements(db, [
        'DROP INDEX IF EXISTS aa_spend_settlements_unpriced',
        'ALTER TABLE aa_spend_settlements DROP COLUMN IF EXISTS repriced_at',
        'ALTER TABLE aa_spend_settlements DROP COLUMN IF EXISTS usage_detail',
      ]),
    },
  },
};

/** An attempt `reprice` may still price: the `0005_reprice` index's predicate, which every unpriced read repeats so the index serves it. */
const UNPRICED_ATTEMPT = sql.raw("kind = 'attempt' AND pricing = 'unpriced' AND provider IS NOT NULL AND model IS NOT NULL");

export interface PostgresSpendStoreOptions {
  /** The database summary, for messages. */
  readonly location: string;
}

type Row = Record<string, unknown>;

// A batch this size stays well under pg's 65535 bind parameters (16 per row).
const CHUNK = 1_000;
/** A counter row's amounts, all 0: the row a floored call reads a counter it creates as. */
const ZERO_AMOUNTS: Readonly<Record<string, number>> = Object.fromEntries(SPEND_COUNTER_AMOUNT_COLUMNS.map((column) => [column, 0]));

function chunks<T>(items: readonly T[]): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += CHUNK) result.push(items.slice(index, index + CHUNK));
  return result;
}

/** Multi-row VALUES, every value bound, `updated_at` from the database clock. */
function valuesList(rows: readonly object[], columns: readonly string[]) {
  return sql.join(rows.map((row) => sql`(${sql.join(columns.map((column) => (column === 'updated_at' ? DB_CLOCK_MS : (row as Row)[column])))})`));
}

/**
 * The conflict branch of a counter upsert: every amount adds, saturating at the
 * counter limit, and the clock moves. Both addends are within the limit, so the
 * sum is exact in `bigint`. Fixed identifiers and a code constant only.
 */
function addTo(columns: readonly string[]) {
  const limit = String(SPEND_COUNTER_LIMIT);
  return sql.raw(['updated_at = EXCLUDED.updated_at', ...columns.map((column) => `${column} = LEAST(GREATEST(t.${column} + EXCLUDED.${column}, -${limit}), ${limit})`)].join(', '));
}

/** The most rows one prune statement deletes. */
export const SPEND_PRUNE_BATCH = 1_000;

/** Delete up to a batch of `table`'s rows matching `where`, by primary key. Fixed identifiers only. */
function pruneBatch(table: string, key: string, where: RawBuilder<unknown>) {
  return sql`DELETE FROM ${sql.raw(table)} WHERE (${sql.raw(key)}) IN (SELECT ${sql.raw(key)} FROM ${sql.raw(table)} WHERE ${where} LIMIT ${SPEND_PRUNE_BATCH})`;
}

export function createPostgresSpendStore(db: Kysely<Database>, options: PostgresSpendStoreOptions): SpendStore {
  const location = `${options.location} spend ledger`;
  let closed = false;
  const unavailable = (cause: unknown) => new SpendStoreUnavailableError(`spend ledger at ${location} is unreachable`, { cause });

  function call<T>(run: () => Promise<T>): Promise<T> {
    if (closed) return Promise.reject(new SpendStoreUnavailableError('spend store is closed'));
    return reachable(run, unavailable);
  }

  async function applyOnce(entries: readonly SpendSettlement[], options: SpendApplyOptions | undefined): Promise<SpendApplyResult> {
    return db.transaction().execute(async (trx) => {
      const ordered = [...entries].sort((left, right) => (left.settlementId < right.settlementId ? -1 : left.settlementId > right.settlementId ? 1 : 0));
      const inserted = new Set<string>();
      for (const chunk of chunks(ordered)) {
        const rows = await trx.insertInto('aa_spend_settlements').values(chunk.map((entry) => spendSettlementRowValues(entry)))
          .onConflict((conflict) => conflict.column('settlement_id').doNothing())
          .returning('settlement_id')
          .execute();
        for (const row of rows) inserted.add(row.settlement_id);
      }
      const fresh = entries.filter((entry) => inserted.has(entry.settlementId));
      const scopes = fresh.flatMap((entry) => entry.scopes.map((scope) => sql`(${scope.kind}, ${scope.id}, ${entry.settledAt}, ${entry.settlementId})`));
      for (const chunk of chunks(scopes)) {
        await sql`INSERT INTO aa_spend_settlement_scopes (scope_kind, scope_id, settled_at, settlement_id) VALUES ${sql.join(chunk)} ON CONFLICT DO NOTHING`.execute(trx);
      }
      const deltas = spendDeltas(fresh);
      const floor = options?.floorNanoUsd;
      if (floor !== undefined && deltas.counters.length > 0) {
        // `FOR UPDATE` locks only rows that exist, and a writer creating a
        // counter meanwhile would land between this read and the upsert. So
        // each counter gets its row first: this insert waits for any such
        // writer to commit, and the floor is judged on the value the upsert
        // then adds to. Refused, the transaction takes these rows with it.
        for (const chunk of chunks(deltas.counters)) {
          await sql`INSERT INTO aa_spend_counters (${sql.raw(SPEND_COUNTER_COLUMNS.join(', '))})
            VALUES ${valuesList(chunk.map((delta) => ({ ...spendCounterDeltaRowValues(delta, 0), ...ZERO_AMOUNTS })), SPEND_COUNTER_COLUMNS)}
            ON CONFLICT DO NOTHING`.execute(trx);
        }
        const held = new Map<string, number>();
        for (const chunk of chunks(deltas.counters)) {
          const keys = sql.join(chunk.map((delta) => sql`(${delta.scope.kind}, ${delta.scope.id}, ${delta.window}, ${delta.windowStart}::bigint)`));
          const { rows } = await sql<Row>`SELECT * FROM aa_spend_counters
            WHERE (scope_kind, scope_id, window_kind, window_start) IN (${keys})
            ORDER BY scope_kind, scope_id, window_kind, window_start
            FOR UPDATE`.execute(trx);
          for (const row of rows) {
            const counter = spendCounterFromRow(row as RowAsRead<SpendCounterRowValues>);
            held.set(spendCounterId(counter), counter.spentNanoUsd);
          }
        }
        // Thrown inside the transaction, so the settlements claimed above roll back with it.
        const crossed = spendFloorCrossing(deltas.counters, (delta) => held.get(spendCounterId(delta)) ?? 0, floor);
        if (crossed !== undefined) throw crossed;
      }
      const counters: SpendCounter[] = [];
      for (const chunk of chunks(deltas.counters)) {
        const { rows } = await sql<Row>`INSERT INTO aa_spend_counters AS t (${sql.raw(SPEND_COUNTER_COLUMNS.join(', '))})
          VALUES ${valuesList(chunk.map((delta) => spendCounterDeltaRowValues(delta, 0)), SPEND_COUNTER_COLUMNS)}
          ON CONFLICT (scope_kind, scope_id, window_kind, window_start) DO UPDATE SET ${addTo(SPEND_COUNTER_AMOUNT_COLUMNS)}
          RETURNING *`.execute(trx);
        for (const row of rows) counters.push(spendCounterFromRow(row as RowAsRead<SpendCounterRowValues>));
      }
      for (const chunk of chunks(deltas.modelCounters)) {
        await sql`INSERT INTO aa_spend_model_counters AS t (${sql.raw(SPEND_MODEL_COUNTER_COLUMNS.join(', '))})
          VALUES ${valuesList(chunk.map((delta) => spendModelCounterDeltaRowValues(delta, 0)), SPEND_MODEL_COUNTER_COLUMNS)}
          ON CONFLICT (scope_kind, scope_id, day, provider, model) DO UPDATE SET ${addTo(SPEND_MODEL_COUNTER_AMOUNT_COLUMNS)}`.execute(trx);
      }
      return { applied: fresh.map((entry) => entry.settlementId), counters: counters.sort(compareSpendCounterKeys) };
    });
  }

  async function repriceOnce(entries: readonly SpendReprice[]): Promise<SpendRepriceResult> {
    return db.transaction().execute(async (trx) => {
      const ordered = [...entries].sort((left, right) => (left.settlementId < right.settlementId ? -1 : left.settlementId > right.settlementId ? 1 : 0));
      // Locked in id order, like an apply's inserts, so a concurrent reprice of
      // the same call waits here and then finds it priced.
      const held = new Map<string, SpendSettlement>();
      for (const chunk of chunks(ordered)) {
        const { rows } = await sql<Row>`SELECT * FROM aa_spend_settlements
          WHERE settlement_id = ANY(${chunk.map((entry) => entry.settlementId)}::text[]) AND ${UNPRICED_ATTEMPT}
          ORDER BY settlement_id
          FOR UPDATE`.execute(trx);
        for (const row of rows) held.set(String(row['settlement_id']), spendSettlementFromRow(row as RowAsRead<SpendSettlementRowValues>, (value) => value));
      }
      const priced = ordered.flatMap((entry) => {
        const settlement = held.get(entry.settlementId);
        return settlement === undefined ? [] : [{ settlement, ...entry }];
      });
      if (priced.length === 0) return { repriced: [], counters: [] };
      const clock = await sql<{ now: string }>`SELECT ${DB_CLOCK_MS} AS now`.execute(trx);
      const repricedAt = Number(clock.rows[0]!.now);
      for (const chunk of chunks(priced)) {
        const values = sql.join(chunk.map((entry) => sql`(${entry.settlement.settlementId}, ${entry.costNanoUsd}::bigint, ${entry.pricing}, ${entry.priceSource}, ${entry.priceVersion})`));
        await sql`UPDATE aa_spend_settlements AS s
          SET cost_nano_usd = v.cost, pricing = v.pricing, price_source = v.source, price_version = v.version, repriced_at = ${repricedAt}
          FROM (VALUES ${values}) AS v(id, cost, pricing, source, version)
          WHERE s.settlement_id = v.id`.execute(trx);
      }
      const deltas = spendRepriceDeltas(priced);
      const limit = String(SPEND_COUNTER_LIMIT);
      const counters: SpendCounter[] = [];
      // Only a counter the store still holds moves (a pruned day stays pruned),
      // each locked in primary-key order first, the order an apply takes them.
      for (const chunk of chunks(deltas.counters)) {
        const keys = sql.join(chunk.map((delta) => sql`(${delta.scope.kind}, ${delta.scope.id}, ${delta.window}, ${delta.windowStart}::bigint)`));
        await sql`SELECT 1 FROM aa_spend_counters WHERE (scope_kind, scope_id, window_kind, window_start) IN (${keys})
          ORDER BY scope_kind, scope_id, window_kind, window_start FOR UPDATE`.execute(trx);
        const values = sql.join(chunk.map((delta) => sql`(${delta.scope.kind}, ${delta.scope.id}, ${delta.window}, ${delta.windowStart}::bigint, ${delta.spentNanoUsd}::bigint, ${delta.unpricedCalls}::bigint, ${delta.estimatedCalls}::bigint)`));
        const { rows } = await sql<Row>`UPDATE aa_spend_counters AS t
          SET spent_nano_usd = LEAST(GREATEST(t.spent_nano_usd + v.spent, -${sql.raw(limit)}), ${sql.raw(limit)}),
            unpriced_calls = GREATEST(t.unpriced_calls + v.unpriced, 0),
            estimated_calls = LEAST(t.estimated_calls + v.estimated, ${sql.raw(limit)}),
            updated_at = ${DB_CLOCK_MS}
          FROM (VALUES ${values}) AS v(scope_kind, scope_id, window_kind, window_start, spent, unpriced, estimated)
          WHERE t.scope_kind = v.scope_kind AND t.scope_id = v.scope_id AND t.window_kind = v.window_kind AND t.window_start = v.window_start
          RETURNING t.*`.execute(trx);
        for (const row of rows) counters.push(spendCounterFromRow(row as RowAsRead<SpendCounterRowValues>));
      }
      for (const chunk of chunks(deltas.modelCounters)) {
        const keys = sql.join(chunk.map((delta) => sql`(${delta.scope.kind}, ${delta.scope.id}, ${delta.day}::bigint, ${delta.provider}, ${delta.model})`));
        await sql`SELECT 1 FROM aa_spend_model_counters WHERE (scope_kind, scope_id, day, provider, model) IN (${keys})
          ORDER BY scope_kind, scope_id, day, provider, model FOR UPDATE`.execute(trx);
        const values = sql.join(chunk.map((delta) => sql`(${delta.scope.kind}, ${delta.scope.id}, ${delta.day}::bigint, ${delta.provider}, ${delta.model}, ${delta.spentNanoUsd}::bigint)`));
        await sql`UPDATE aa_spend_model_counters AS t
          SET spent_nano_usd = LEAST(GREATEST(t.spent_nano_usd + v.spent, -${sql.raw(limit)}), ${sql.raw(limit)}), updated_at = ${DB_CLOCK_MS}
          FROM (VALUES ${values}) AS v(scope_kind, scope_id, day, provider, model, spent)
          WHERE t.scope_kind = v.scope_kind AND t.scope_id = v.scope_id AND t.day = v.day AND t.provider = v.provider AND t.model = v.model`.execute(trx);
      }
      return {
        repriced: priced.map(({ settlement, costNanoUsd, pricing, priceSource, priceVersion }) => ({ ...settlement, costNanoUsd, pricing, priceSource, priceVersion, repricedAt })),
        counters: counters.sort(compareSpendCounterKeys),
      };
    });
  }

  return {
    location,
    async apply(entries, applyOptions) {
      for (const entry of entries) assertSpendSettlementShape(entry);
      assertSpendApplyOptions(applyOptions);
      const distinct = distinctSettlements(entries);
      return call(async () => (distinct.length === 0 ? { applied: [], counters: [] } : retryingConflicts(() => applyOnce(distinct, applyOptions))));
    },
    async changedSince(cursor, windows) {
      assertChangedSinceRequest(cursor, windows);
      return call(async () => {
        if (windows.length === 0) {
          const { rows } = await sql<{ now: string }>`SELECT ${DB_CLOCK_MS} AS now`.execute(db);
          return { counters: [], cursor: Number(rows[0]!.now) };
        }
        const followed = sql.join(windows.map((entry) => sql`(window_kind = ${entry.window} AND window_start = ${entry.windowStart})`), sql` OR `);
        const { rows } = await sql<Row>`SELECT * FROM aa_spend_counters
          WHERE ${cursor === undefined ? sql`TRUE` : sql`updated_at >= ${cursor}`} AND (${followed})
          ORDER BY scope_kind, scope_id, window_kind, window_start`.execute(db);
        // Read after the rows, so the cursor is at or after every change reported.
        const clock = await sql<{ now: string }>`SELECT ${DB_CLOCK_MS} AS now`.execute(db);
        return { counters: rows.map((row) => spendCounterFromRow(row as RowAsRead<SpendCounterRowValues>)), cursor: Number(clock.rows[0]!.now) };
      });
    },
    async query(query) {
      assertSpendCounterQuery(query);
      const spentDesc = query.orderBy === 'spent_desc';
      const after = query.cursor === undefined ? undefined : decodeSpendQueryCursor(query.cursor);
      return call(async () => {
        const position = sql`(scope_kind, scope_id, window_start) > (${after?.scopeKind ?? ''}, ${after?.scopeId ?? ''}, ${after?.windowStart ?? 0})`;
        const keyset = after === undefined ? sql`TRUE`
          : spentDesc ? sql`(spent_nano_usd < ${after.spentNanoUsd} OR (spent_nano_usd = ${after.spentNanoUsd} AND ${position}))`
          : position;
        const scopes = query.scopes === undefined ? sql`TRUE`
          : query.scopes.length === 0 ? sql`FALSE`
          : sql`(${sql.join(query.scopes.map((scope) => sql`(scope_kind = ${scope.kind} AND scope_id = ${scope.id})`), sql` OR `)})`;
        const { rows } = await sql<Row>`SELECT * FROM aa_spend_counters
          WHERE window_kind = ${query.window} AND window_start >= ${query.windowStartFrom} AND window_start <= ${query.windowStartTo}
            AND ${query.scopeKind === undefined ? sql`TRUE` : sql`scope_kind = ${query.scopeKind}`}
            AND ${scopes} AND ${keyset}
          ORDER BY ${spentDesc ? sql`spent_nano_usd DESC, ` : sql``}scope_kind, scope_id, window_start
          ${query.limit === undefined ? sql`` : sql`LIMIT ${query.limit + 1}`}`.execute(db);
        const counters = rows.map((row) => spendCounterFromRow(row as RowAsRead<SpendCounterRowValues>));
        if (query.limit === undefined || counters.length <= query.limit) return { counters };
        const page = counters.slice(0, query.limit);
        return { counters: page, nextCursor: encodeSpendQueryCursor(page[page.length - 1]!) };
      });
    },
    async counters(request) {
      assertSpendCountersRequest(request);
      return call(async () => {
        const { rows } = await sql<Row>`SELECT * FROM aa_spend_counters
          WHERE scope_kind = ${request.scopeKind} AND window_kind = ${request.window} AND window_start >= ${request.from} AND window_start <= ${request.to}
            ${request.scopeIds === undefined ? sql`` : sql`AND scope_id = ANY(${[...request.scopeIds]}::text[])`}
          ORDER BY scope_id, window_start`.execute(db);
        return rows.map((row) => spendCounterFromRow(row as RowAsRead<SpendCounterRowValues>));
      });
    },
    async modelCounters(request) {
      assertSpendModelCountersRequest(request);
      return call(async () => {
        const { rows } = await sql<Row>`SELECT * FROM aa_spend_model_counters
          WHERE scope_kind = ${request.scopeKind} AND day >= ${request.fromDay} AND day <= ${request.toDay}
            ${request.scopeIds === undefined ? sql`` : sql`AND scope_id = ANY(${[...request.scopeIds]}::text[])`}
          ORDER BY scope_id, day, provider, model`.execute(db);
        return rows.map((row) => spendModelCounterFromRow(row as RowAsRead<SpendModelCounterRowValues>));
      });
    },
    async settlements(filter) {
      assertSettlementFilter(filter);
      return call(async () => {
        const { rows } = await (filter.scope === undefined
          ? sql<Row>`SELECT * FROM aa_spend_settlements
            WHERE ${filter.requestId === undefined ? sql`TRUE` : sql`request_id = ${filter.requestId}`}
              AND ${filter.since === undefined ? sql`TRUE` : sql`settled_at >= ${filter.since}`}
            ORDER BY settled_at, settlement_id
            LIMIT ${filter.limit}`
          : sql<Row>`SELECT settlement.* FROM aa_spend_settlement_scopes AS scope
            JOIN aa_spend_settlements AS settlement ON settlement.settlement_id = scope.settlement_id
            WHERE scope.scope_kind = ${filter.scope.kind} AND scope.scope_id = ${filter.scope.id}
              AND ${filter.since === undefined ? sql`TRUE` : sql`scope.settled_at >= ${filter.since}`}
              AND ${filter.requestId === undefined ? sql`TRUE` : sql`settlement.request_id = ${filter.requestId}`}
            ORDER BY scope.settled_at, scope.settlement_id
            LIMIT ${filter.limit}`).execute(db);
        return rows.map((row) => spendSettlementFromRow(row as RowAsRead<SpendSettlementRowValues>, (value) => value));
      });
    },
    async unpricedUsage(query) {
      assertSpendUnpricedQuery(query);
      return call(async () => {
        const token = (field: string, column: string) => sql`COALESCE(sum((usage->>${field})::bigint), 0) AS ${sql.raw(column)}`;
        const { rows } = await sql<Row>`SELECT provider, model, deployment_id, usage_detail->>'providerApiId' AS provider_api_id, count(*) AS calls,
            usage IS NOT NULL AS has_usage,
            coalesce((SELECT string_agg(key, ',' ORDER BY key COLLATE "C") FROM jsonb_each_text(usage_detail->'toolCalls') WHERE value::bigint > 0), '') COLLATE "C" AS tools,
            count(*) FILTER (WHERE usage_detail->>'estimated' = 'true') AS estimated_calls,
            ${token('inputTokens', 'input_tokens')}, ${token('outputTokens', 'output_tokens')}, ${token('cachedInputTokens', 'cached_input_tokens')},
            ${token('cacheCreationInputTokens', 'cache_creation_input_tokens')}, ${token('reasoningOutputTokens', 'reasoning_output_tokens')},
            sum((SELECT CASE WHEN sum((bucket->>'tokens')::bigint) = (usage->>'cacheCreationInputTokens')::bigint
              THEN coalesce(sum((bucket->>'tokens')::bigint) FILTER (WHERE (bucket->>'ttlSeconds')::bigint >= 3600), 0)
              ELSE 0 END
              FROM jsonb_array_elements(usage_detail->'cacheCreationByTtl') AS bucket)) AS cache_creation_long_input_tokens,
            min(settled_at) AS first_settled_at, max(settled_at) AS last_settled_at
          FROM aa_spend_settlements
          WHERE ${UNPRICED_ATTEMPT}
            AND ${query.since === undefined ? sql`TRUE` : sql`settled_at >= ${query.since}`}
            AND ${query.provider === undefined ? sql`TRUE` : sql`provider = ${query.provider}`}
            AND ${query.model === undefined ? sql`TRUE` : sql`model = ${query.model}`}
          GROUP BY provider, model, deployment_id, (usage_detail->>'providerApiId'), has_usage, tools
          ORDER BY provider COLLATE "C", model COLLATE "C", deployment_id COLLATE "C" NULLS FIRST, (usage_detail->>'providerApiId') COLLATE "C" NULLS FIRST, has_usage, tools`.execute(db);
        return rows.map((row) => spendUnpricedGroupFromRow(row as RowAsRead<SpendUnpricedGroupRowValues>));
      });
    },
    async unpricedSettlements(query) {
      assertSpendUnpricedSettlementsQuery(query);
      return call(async () => {
        const { rows } = await sql<Row>`SELECT * FROM aa_spend_settlements
          WHERE ${UNPRICED_ATTEMPT} AND provider = ${query.provider} AND model = ${query.model}
            AND ${query.after === undefined ? sql`TRUE` : sql`settlement_id > ${query.after}`}
          ORDER BY settlement_id
          LIMIT ${query.limit}`.execute(db);
        return rows.map((row) => spendSettlementFromRow(row as RowAsRead<SpendSettlementRowValues>, (value) => value));
      });
    },
    async reprice(entries) {
      for (const entry of entries) assertSpendReprice(entry);
      const distinct = distinctReprices(entries);
      return call(async () => (distinct.length === 0 ? { repriced: [], counters: [] } : retryingConflicts(() => repriceOnce(distinct))));
    },
    async prune(cutoffs) {
      assertSpendPruneCutoffs(cutoffs);
      // A batch at a time, each its own statement, so an hour's settlements
      // are never one long transaction every replica's pruner queues behind.
      // Settlements go before their scope rows: a scope row left behind joins
      // to nothing, so no read sees half a pruned settlement. An unpriced
      // attempt is kept longer, so a price set later still finds it, and a
      // scope row goes once its settlement has.
      const steps = [
        pruneBatch('aa_spend_settlements', 'settlement_id',
          sql`settled_at < ${cutoffs.settlementsBefore} AND NOT (${UNPRICED_ATTEMPT} AND settled_at >= ${cutoffs.unpricedSettlementsBefore})`),
        pruneBatch('aa_spend_settlement_scopes', 'scope_kind, scope_id, settled_at, settlement_id',
          sql`settled_at < ${cutoffs.settlementsBefore} AND NOT EXISTS (SELECT 1 FROM aa_spend_settlements AS kept WHERE kept.settlement_id = aa_spend_settlement_scopes.settlement_id)`),
        pruneBatch('aa_spend_counters', 'scope_kind, scope_id, window_kind, window_start', sql`window_kind = 'day' AND window_start < ${cutoffs.dayCountersBefore}`),
        pruneBatch('aa_spend_model_counters', 'scope_kind, scope_id, day, provider, model', sql`day < ${cutoffs.dayCountersBefore}`),
      ];
      for (const statement of steps) {
        let deleted: number;
        do {
          deleted = await call(async () => Number((await statement.execute(db)).numAffectedRows ?? 0n));
          // Closed between batches: shutting down, not a failed prune.
          if (closed) return;
        } while (deleted >= SPEND_PRUNE_BATCH);
      }
    },
    async close() {
      // The database handle belongs to the composition root, which drains it.
      closed = true;
    },
  };
}
