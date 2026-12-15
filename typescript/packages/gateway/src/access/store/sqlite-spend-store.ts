// The embedded spend ledger. It shares `access.sqlite` with the access store
// (its tables are the `limits` migration namespace there) rather than taking a
// file of its own: User Management state is one file to back up, move or
// delete per install, and one set of owner-only perms. It opens its own
// connection with `synchronous = NORMAL`, because WAL already survives a
// process crash and a settlement lost to a power cut is one call's charge,
// while an access commit (a revocation) gets `FULL`.
//
// `apply` is synchronous inside: `DatabaseSync` commits before it returns, so
// the gateway ledger can treat the embedded store as authoritative with no
// pending queue. It runs inside `settle` for every attempt, so its statements
// are prepared once at open, and each counter is one upsert that adds in SQL,
// saturating as `@tokedex/ports` defines, and returns its post-value. A
// write lock held past `busy_timeout`, or a file the ledger cannot use, is
// `SpendStoreUnavailableError`.

import type { DatabaseSync } from 'node:sqlite';
import {
  SPEND_COUNTER_COLUMNS,
  SPEND_COUNTER_LIMIT,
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
  decodeSpendQueryCursor,
  distinctReprices,
  distinctSettlements,
  encodeSpendQueryCursor,
  isUnpricedAttempt,
  spendCounterDeltaRowValues,
  spendCounterFromRow,
  spendDeltas,
  spendFloorCrossing,
  spendModelCounterDeltaRowValues,
  spendModelCounterFromRow,
  spendRepriceDeltas,
  spendSettlementFromRow,
  spendSettlementRowValues,
  spendUnpricedGroupFromRow,
  type RowAsRead,
  type SpendCounter,
  type SpendCounterDelta,
  type SpendCounterRowValues,
  type SpendModelCounterRowValues,
  type SpendSettlementRowValues,
  type SpendSettlement,
  type SpendStore,
  type SpendUnpricedGroupRowValues,
} from '@tokedex/ports';
import { describeError } from '../contract/http.js';
import { rebuildTable, runNamespacedSqliteMigrations, shippedStatement, type SqliteMigration } from '../../sqlite/namespaced-migrations.js';
import { openOwnerOnlyDatabase } from '../../sqlite/owner-only-database.js';
import { sqliteTransaction } from '../../sqlite/transaction.js';
import { sqliteReachable } from '../../sqlite/unavailable.js';

const json = (column: string, type: 'object' | 'array') => `CHECK (json_valid(${column}) AND json_type(${column}) = '${type}')`;
const tokenColumns = SPEND_TOKEN_COLUMNS.map((column) => `${column} INTEGER NOT NULL CHECK (${column} >= 0),`).join('\n        ');

const SPEND_LEDGER: SqliteMigration = {
  name: '0001_spend_ledger',
  statements: [
    `CREATE TABLE aa_spend_counters (
      scope_kind TEXT NOT NULL CHECK (scope_kind IN ('key', 'user', 'workspace', 'org')),
      scope_id TEXT NOT NULL,
      window_kind TEXT NOT NULL CHECK (window_kind IN ('day', 'week', 'month', 'total')),
      window_start INTEGER NOT NULL,
      spent_nano_usd INTEGER NOT NULL,
      calls INTEGER NOT NULL CHECK (calls >= 0),
      unpriced_calls INTEGER NOT NULL CHECK (unpriced_calls >= 0),
      estimated_calls INTEGER NOT NULL CHECK (estimated_calls >= 0),
      ${tokenColumns}
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (scope_kind, scope_id, window_kind, window_start)
    ) STRICT, WITHOUT ROWID`,
    'CREATE INDEX aa_spend_counters_updated ON aa_spend_counters (updated_at)',
    `CREATE TABLE aa_spend_model_counters (
      scope_kind TEXT NOT NULL CHECK (scope_kind IN ('key', 'user', 'workspace', 'org')),
      scope_id TEXT NOT NULL,
      day INTEGER NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      spent_nano_usd INTEGER NOT NULL,
      calls INTEGER NOT NULL CHECK (calls >= 0),
      ${tokenColumns}
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (scope_kind, scope_id, day, provider, model)
    ) STRICT, WITHOUT ROWID`,
    `CREATE TABLE aa_spend_settlements (
      settlement_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('attempt', 'adjustment')),
      request_id TEXT,
      admitted_at INTEGER NOT NULL,
      settled_at INTEGER NOT NULL,
      scopes TEXT NOT NULL ${json('scopes', 'array')},
      windows TEXT ${json('windows', 'array')},
      cost_nano_usd INTEGER NOT NULL,
      pricing TEXT NOT NULL CHECK (pricing IN ('provider_reported', 'priced', 'estimated', 'unpriced', 'none')),
      provider TEXT,
      model TEXT,
      deployment_id TEXT,
      price_source TEXT,
      price_version TEXT,
      usage TEXT ${json('usage', 'object')},
      reason_code TEXT CHECK (reason_code IN ('correction', 'grant', 'refund')),
      CHECK (kind = 'adjustment' OR cost_nano_usd >= 0)
    ) STRICT`,
    'CREATE INDEX aa_spend_settlements_settled ON aa_spend_settlements (settled_at)',
    'CREATE INDEX aa_spend_settlements_request ON aa_spend_settlements (request_id) WHERE request_id IS NOT NULL',
    // A member can ask for their own settlements, so a scoped read must not
    // walk every settlement in retention, parsing each row's scopes on the
    // event loop. One row per (scope, settlement), keyed in the read's
    // order, makes it a range read of that scope's rows alone.
    `CREATE TABLE aa_spend_settlement_scopes (
      scope_kind TEXT NOT NULL CHECK (scope_kind IN ('key', 'user', 'workspace', 'org')),
      scope_id TEXT NOT NULL,
      settled_at INTEGER NOT NULL,
      settlement_id TEXT NOT NULL,
      PRIMARY KEY (scope_kind, scope_id, settled_at, settlement_id)
    ) STRICT, WITHOUT ROWID`,
    'CREATE INDEX aa_spend_settlement_scopes_settled ON aa_spend_settlement_scopes (settled_at)',
  ],
};

/** An attempt `reprice` may still price: the `0005_reprice` index's predicate, which every unpriced read repeats so the index serves it. */
export const UNPRICED_ATTEMPT = "kind = 'attempt' AND pricing = 'unpriced' AND provider IS NOT NULL AND model IS NOT NULL";

const SCOPE_KINDS_0001 = "CHECK (scope_kind IN ('key', 'user', 'workspace', 'org'))";
const SCOPE_KINDS_0002 = "CHECK (scope_kind IN ('key', 'member', 'user', 'workspace', 'org'))";
const SCOPE_KINDS_0003 = "CHECK (scope_kind IN ('key', 'member', 'user', 'workspace', 'org', 'model'))";

/** A scope-keyed table of the ledger, as shipped, admitting the scope kinds `check` names. */
function withScopeKinds(check: string, table: string, indexes: readonly string[]): readonly string[] {
  return rebuildTable(table, shippedStatement(SPEND_LEDGER, `CREATE TABLE ${table} (`).replace(SCOPE_KINDS_0001, check), indexes.map((opening) => shippedStatement(SPEND_LEDGER, opening)));
}

/** Every scope-keyed table of the ledger, admitting the scope kinds `check` names. */
function scopedTablesAdmitting(check: string): readonly string[] {
  return [
    ...withScopeKinds(check, 'aa_spend_counters', ['CREATE INDEX aa_spend_counters_updated ']),
    ...withScopeKinds(check, 'aa_spend_model_counters', []),
    ...withScopeKinds(check, 'aa_spend_settlement_scopes', ['CREATE INDEX aa_spend_settlement_scopes_settled ']),
  ];
}

/** The `limits` namespace's history. Never edit a shipped entry; append. */
export const SPEND_SQLITE_MIGRATIONS: readonly SqliteMigration[] = [
  SPEND_LEDGER,
  // A person's spend in one workspace (`member`), which a person's budget within a workspace reads.
  { name: '0002_member_scope', statements: scopedTablesAdmitting(SCOPE_KINDS_0002) },
  // One model's spend, in a workspace or across the organisation (`model`), which a model's budget reads.
  { name: '0003_model_scope', statements: scopedTablesAdmitting(SCOPE_KINDS_0003) },
  { name: '0004_provider_key', statements: [
    'ALTER TABLE aa_spend_settlements ADD COLUMN provider_key TEXT CHECK (provider_key IS NULL OR json_valid(provider_key))',
  ] },
  // An unpriced attempt keeps what a later price reads, and records when one priced it.
  { name: '0005_reprice', statements: [
    `ALTER TABLE aa_spend_settlements ADD COLUMN usage_detail TEXT CHECK (usage_detail IS NULL OR (json_valid(usage_detail) AND json_type(usage_detail) = 'object'))`,
    'ALTER TABLE aa_spend_settlements ADD COLUMN repriced_at INTEGER',
    "CREATE INDEX aa_spend_settlements_unpriced ON aa_spend_settlements (provider, model, settlement_id) WHERE kind = 'attempt' AND pricing = 'unpriced' AND provider IS NOT NULL AND model IS NOT NULL",
  ] },
];

/**
 * A scoped settlements read: that scope's index rows in the read's order,
 * each joined to its settlement by primary key, so it touches at most
 * `limit` rows past `since` whatever else the ledger holds. Fixed identifiers only.
 */
export function scopedSettlementsSql(filter: { readonly requestId?: string; readonly since?: number }): string {
  return `SELECT settlement.* FROM aa_spend_settlement_scopes AS scope
    JOIN aa_spend_settlements AS settlement ON settlement.settlement_id = scope.settlement_id
    WHERE scope.scope_kind = $scopeKind AND scope.scope_id = $scopeId
      ${filter.since === undefined ? '' : 'AND scope.settled_at >= $since'}
      ${filter.requestId === undefined ? '' : 'AND settlement.request_id = $requestId'}
    ORDER BY scope.settled_at, scope.settlement_id
    LIMIT $limit`;
}

export interface SqliteSpendStoreOptions {
  /** The access store's file (`accessStorePath`), or `:memory:`. */
  readonly path: string;
  /** The store clock, epoch ms: counters' `updatedAt` and the `changedSince` cursor. */
  readonly now?: () => number;
}

type Row = Record<string, unknown>;

const SETTLEMENT_COLUMNS = [
  'settlement_id', 'kind', 'request_id', 'admitted_at', 'settled_at', 'scopes', 'windows', 'cost_nano_usd', 'pricing',
  'provider', 'model', 'deployment_id', 'price_source', 'price_version', 'usage', 'usage_detail', 'reason_code', 'provider_key', 'repriced_at',
] as const satisfies readonly (keyof SpendSettlementRowValues)[];

/**
 * Insert the delta row, or add its amounts to the stored row's, saturating at
 * the counter limit, and return the post-value. Both addends are within the
 * limit, so the sum is exact in SQLite's 64-bit integers. Fixed identifiers only.
 */
function counterUpsertSql(table: string, columns: readonly string[], keyColumns: number): string {
  const add = (column: string) => `${column} = min(max(${column} + excluded.${column}, -${SPEND_COUNTER_LIMIT}), ${SPEND_COUNTER_LIMIT})`;
  return `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map((column) => `$${column}`).join(', ')})
    ON CONFLICT (${columns.slice(0, keyColumns).join(', ')}) DO UPDATE SET ${columns.slice(keyColumns).map((column) => (column === 'updated_at' ? 'updated_at = excluded.updated_at' : add(column))).join(', ')}
    RETURNING *`;
}

/** The most rows one prune statement deletes before the ledger lets requests in. */
export const SPEND_PRUNE_BATCH = 1000;

/**
 * Delete up to `$limit` of `table`'s rows matching `where`, by primary key:
 * the scope and counter tables have no rowid, and SQLite as shipped has no
 * `DELETE ... LIMIT`. Fixed identifiers only.
 */
function pruneBatchSql(table: string, key: string, where: string): string {
  return `DELETE FROM ${table} WHERE (${key}) IN (SELECT ${key} FROM ${table} WHERE ${where} LIMIT $limit)`;
}

const counterFrom = (row: object) => spendCounterFromRow(row as RowAsRead<SpendCounterRowValues>);
const parseJson = (value: unknown) => JSON.parse(value as string) as unknown;

export async function openSqliteSpendStore(options: SqliteSpendStoreOptions): Promise<SpendStore> {
  const now = options.now ?? Date.now;
  let db: DatabaseSync;
  try {
    db = await openOwnerOnlyDatabase({
      path: options.path,
      synchronous: 'NORMAL',
      initialize: (handle) => void runNamespacedSqliteMigrations(handle, 'limits', SPEND_SQLITE_MIGRATIONS, now),
    });
  } catch (error) {
    throw new SpendStoreUnavailableError(`spend ledger at ${options.path} could not be opened: ${describeError(error)}`, { cause: error });
  }
  let closed = false;
  const unavailable = (cause: unknown) => new SpendStoreUnavailableError(`spend ledger at ${options.path} is unavailable`, { cause });
  const insertSettlement = db.prepare(`INSERT INTO aa_spend_settlements (${SETTLEMENT_COLUMNS.join(', ')}) VALUES (${SETTLEMENT_COLUMNS.map((column) => `$${column}`).join(', ')})
    ON CONFLICT (settlement_id) DO NOTHING`);
  const upsertCounter = db.prepare(counterUpsertSql('aa_spend_counters', SPEND_COUNTER_COLUMNS, 4));
  const upsertModelCounter = db.prepare(counterUpsertSql('aa_spend_model_counters', SPEND_MODEL_COUNTER_COLUMNS, 5));
  const insertScope = db.prepare(`INSERT OR IGNORE INTO aa_spend_settlement_scopes (scope_kind, scope_id, settled_at, settlement_id) VALUES (?, ?, ?, ?)`);
  const selectSpent = db.prepare('SELECT spent_nano_usd FROM aa_spend_counters WHERE scope_kind = ? AND scope_id = ? AND window_kind = ? AND window_start = ?');
  const selectSettlement = db.prepare('SELECT * FROM aa_spend_settlements WHERE settlement_id = ?');
  const priceSettlement = db.prepare(`UPDATE aa_spend_settlements
    SET cost_nano_usd = $cost, pricing = $pricing, price_source = $priceSource, price_version = $priceVersion, repriced_at = $repricedAt
    WHERE settlement_id = $settlementId AND ${UNPRICED_ATTEMPT}`);
  // Only a counter the store still holds moves: a pruned day stays pruned.
  const priceCounter = db.prepare(`UPDATE aa_spend_counters
    SET spent_nano_usd = min(max(spent_nano_usd + $spent, -${SPEND_COUNTER_LIMIT}), ${SPEND_COUNTER_LIMIT}),
      unpriced_calls = max(unpriced_calls + $unpriced, 0),
      estimated_calls = min(estimated_calls + $estimated, ${SPEND_COUNTER_LIMIT}),
      updated_at = $updatedAt
    WHERE scope_kind = $scopeKind AND scope_id = $scopeId AND window_kind = $window AND window_start = $windowStart
    RETURNING *`);
  const priceModelCounter = db.prepare(`UPDATE aa_spend_model_counters
    SET spent_nano_usd = min(max(spent_nano_usd + $spent, -${SPEND_COUNTER_LIMIT}), ${SPEND_COUNTER_LIMIT}), updated_at = $updatedAt
    WHERE scope_kind = $scopeKind AND scope_id = $scopeId AND day = $day AND provider = $provider AND model = $model`);

  /** Every public call: refused once closed, a file the ledger cannot use reported as unavailable. */
  function use<T>(run: (handle: DatabaseSync) => T): T {
    if (closed) throw new SpendStoreUnavailableError('spend store is closed');
    return sqliteReachable(() => run(db), unavailable);
  }

  function transaction<T>(run: (handle: DatabaseSync) => T): T {
    return use((handle) => sqliteTransaction(handle, 'IMMEDIATE', run));
  }

  return {
    location: options.path,
    async apply(entries, applyOptions) {
      for (const entry of entries) assertSpendSettlementShape(entry);
      assertSpendApplyOptions(applyOptions);
      return transaction(() => {
        const fresh = distinctSettlements(entries).filter((entry) => Number(insertSettlement.run({ ...spendSettlementRowValues(entry) }).changes) === 1);
        for (const entry of fresh) for (const scope of entry.scopes) insertScope.run(scope.kind, scope.id, entry.settledAt, entry.settlementId);
        const deltas = spendDeltas(fresh);
        if (applyOptions?.floorNanoUsd !== undefined) {
          // Read inside the write transaction, which holds the file's write
          // lock, and refused by throwing, which rolls the settlements back.
          const held = (delta: SpendCounterDelta) => Number((selectSpent.get(delta.scope.kind, delta.scope.id, delta.window, delta.windowStart) as Row | undefined)?.['spent_nano_usd'] ?? 0);
          const crossed = spendFloorCrossing(deltas.counters, held, applyOptions.floorNanoUsd);
          if (crossed !== undefined) throw crossed;
        }
        const updatedAt = now();
        const counters = deltas.counters.map((delta): SpendCounter => counterFrom(upsertCounter.get({ ...spendCounterDeltaRowValues(delta, updatedAt) }) as Row));
        for (const delta of deltas.modelCounters) upsertModelCounter.run({ ...spendModelCounterDeltaRowValues(delta, updatedAt) });
        return { applied: fresh.map((entry) => entry.settlementId), counters };
      });
    },
    async changedSince(cursor, windows) {
      assertChangedSinceRequest(cursor, windows);
      return use((handle) => {
        const readAt = now();
        const rows = handle.prepare(`SELECT * FROM aa_spend_counters
        WHERE ($cursor IS NULL OR updated_at >= $cursor)
          AND (window_kind, window_start) IN (SELECT json_extract(value, '$.window'), json_extract(value, '$.windowStart') FROM json_each($windows))
        ORDER BY scope_kind, scope_id, window_kind, window_start`)
        .all({ cursor: cursor ?? null, windows: JSON.stringify(windows.map((entry) => ({ window: entry.window, windowStart: entry.windowStart }))) }) as Row[];
        return { counters: rows.map(counterFrom), cursor: readAt };
      });
    },
    async query(query) {
      assertSpendCounterQuery(query);
      const spentDesc = query.orderBy === 'spent_desc';
      const after = query.cursor === undefined ? undefined : decodeSpendQueryCursor(query.cursor);
      const keyset = after === undefined ? '1'
        : spentDesc ? '(spent_nano_usd < $spent OR (spent_nano_usd = $spent AND (scope_kind, scope_id, window_start) > ($afterKind, $afterId, $afterStart)))'
        : '(scope_kind, scope_id, window_start) > ($afterKind, $afterId, $afterStart)';
      const sql = `SELECT * FROM aa_spend_counters
        WHERE window_kind = $window AND window_start >= $from AND window_start <= $to
          AND ($scopeKind IS NULL OR scope_kind = $scopeKind)
          AND ($scopes IS NULL OR (scope_kind, scope_id) IN (SELECT json_extract(value, '$.kind'), json_extract(value, '$.id') FROM json_each($scopes)))
          AND ${keyset}
        ORDER BY ${spentDesc ? 'spent_nano_usd DESC, ' : ''}scope_kind, scope_id, window_start
        LIMIT $limit`;
      const rows = (use((handle) => handle.prepare(sql).all({
        window: query.window,
        from: query.windowStartFrom,
        to: query.windowStartTo,
        scopeKind: query.scopeKind ?? null,
        scopes: query.scopes === undefined ? null : JSON.stringify(query.scopes.map((scope) => ({ kind: scope.kind, id: scope.id }))),
        ...(after === undefined ? {} : { afterKind: after.scopeKind, afterId: after.scopeId, afterStart: after.windowStart, ...(spentDesc ? { spent: after.spentNanoUsd } : {}) }),
        // One row past the page says whether another page exists.
        limit: query.limit === undefined ? -1 : query.limit + 1,
      })) as Row[]).map(counterFrom);
      if (query.limit === undefined || rows.length <= query.limit) return { counters: rows };
      const page = rows.slice(0, query.limit);
      return { counters: page, nextCursor: encodeSpendQueryCursor(page[page.length - 1]!) };
    },
    async counters(request) {
      assertSpendCountersRequest(request);
      const rows = use((handle) => handle.prepare(`SELECT * FROM aa_spend_counters
        WHERE scope_kind = $scopeKind AND window_kind = $window AND window_start >= $from AND window_start <= $to
          AND ($scopeIds IS NULL OR scope_id IN (SELECT value FROM json_each($scopeIds)))
        ORDER BY scope_id, window_start`)
        .all({ scopeKind: request.scopeKind, window: request.window, from: request.from, to: request.to, scopeIds: request.scopeIds === undefined ? null : JSON.stringify(request.scopeIds) }) as Row[]);
      return rows.map(counterFrom);
    },
    async modelCounters(request) {
      assertSpendModelCountersRequest(request);
      const rows = use((handle) => handle.prepare(`SELECT * FROM aa_spend_model_counters
        WHERE scope_kind = $scopeKind AND day >= $fromDay AND day <= $toDay
          AND ($scopeIds IS NULL OR scope_id IN (SELECT value FROM json_each($scopeIds)))
        ORDER BY scope_id, day, provider, model`)
        .all({ scopeKind: request.scopeKind, fromDay: request.fromDay, toDay: request.toDay, scopeIds: request.scopeIds === undefined ? null : JSON.stringify(request.scopeIds) }) as Row[]);
      return rows.map((row) => spendModelCounterFromRow(row as RowAsRead<SpendModelCounterRowValues>));
    },
    async settlements(filter) {
      assertSettlementFilter(filter);
      if (filter.scope !== undefined) {
        const scope = filter.scope;
        const scoped = use((handle) => handle.prepare(scopedSettlementsSql(filter))
          .all({ scopeKind: scope.kind, scopeId: scope.id, limit: filter.limit, ...(filter.since === undefined ? {} : { since: filter.since }), ...(filter.requestId === undefined ? {} : { requestId: filter.requestId }) }) as Row[]);
        return scoped.map((row) => spendSettlementFromRow(row as RowAsRead<SpendSettlementRowValues>, parseJson));
      }
      const rows = use((handle) => handle.prepare(`SELECT * FROM aa_spend_settlements
        WHERE ($requestId IS NULL OR request_id = $requestId)
          AND ($since IS NULL OR settled_at >= $since)
        ORDER BY settled_at, settlement_id
        LIMIT $limit`)
        .all({ requestId: filter.requestId ?? null, since: filter.since ?? null, limit: filter.limit }) as Row[]);
      return rows.map((row) => spendSettlementFromRow(row as RowAsRead<SpendSettlementRowValues>, parseJson));
    },
    async unpricedUsage(query) {
      assertSpendUnpricedQuery(query);
      const token = (field: string, column: string) => `COALESCE(SUM(json_extract(usage, '$.${field}')), 0) AS ${column}`;
      const rows = use((handle) => handle.prepare(`SELECT provider, model, deployment_id, json_extract(usage_detail, '$.providerApiId') AS provider_api_id, COUNT(*) AS calls,
          usage IS NOT NULL AS has_usage,
          coalesce((SELECT group_concat(key ORDER BY key) FROM json_each(usage_detail, '$.toolCalls') WHERE value > 0), '') AS tools,
          SUM(CASE WHEN json_extract(usage_detail, '$.estimated') = 1 THEN 1 ELSE 0 END) AS estimated_calls,
          ${token('inputTokens', 'input_tokens')}, ${token('outputTokens', 'output_tokens')}, ${token('cachedInputTokens', 'cached_input_tokens')},
          ${token('cacheCreationInputTokens', 'cache_creation_input_tokens')}, ${token('reasoningOutputTokens', 'reasoning_output_tokens')},
          SUM((SELECT CASE WHEN SUM(json_extract(bucket.value, '$.tokens')) = json_extract(usage, '$.cacheCreationInputTokens')
            THEN SUM(CASE WHEN json_extract(bucket.value, '$.ttlSeconds') >= 3600 THEN json_extract(bucket.value, '$.tokens') ELSE 0 END)
            ELSE 0 END
            FROM json_each(usage_detail, '$.cacheCreationByTtl') AS bucket)) AS cache_creation_long_input_tokens,
          MIN(settled_at) AS first_settled_at, MAX(settled_at) AS last_settled_at
        FROM aa_spend_settlements
        WHERE ${UNPRICED_ATTEMPT}
          AND ($since IS NULL OR settled_at >= $since) AND ($provider IS NULL OR provider = $provider) AND ($model IS NULL OR model = $model)
        GROUP BY provider, model, deployment_id, provider_api_id, has_usage, tools
        ORDER BY provider, model, deployment_id, provider_api_id, has_usage, tools`)
        .all({ since: query.since ?? null, provider: query.provider ?? null, model: query.model ?? null }) as Row[]);
      return rows.map((row) => spendUnpricedGroupFromRow(row as RowAsRead<SpendUnpricedGroupRowValues>));
    },
    async unpricedSettlements(query) {
      assertSpendUnpricedSettlementsQuery(query);
      const rows = use((handle) => handle.prepare(`SELECT * FROM aa_spend_settlements
        WHERE ${UNPRICED_ATTEMPT} AND provider = $provider AND model = $model AND ($after IS NULL OR settlement_id > $after)
        ORDER BY settlement_id
        LIMIT $limit`)
        .all({ provider: query.provider, model: query.model, after: query.after ?? null, limit: query.limit }) as Row[]);
      return rows.map((row) => spendSettlementFromRow(row as RowAsRead<SpendSettlementRowValues>, parseJson));
    },
    async reprice(entries) {
      for (const entry of entries) assertSpendReprice(entry);
      return transaction(() => {
        const priced = distinctReprices(entries).flatMap((entry) => {
          const row = selectSettlement.get(entry.settlementId) as Row | undefined;
          const settlement = row === undefined ? undefined : spendSettlementFromRow(row as RowAsRead<SpendSettlementRowValues>, parseJson);
          return settlement === undefined || !isUnpricedAttempt(settlement) ? [] : [{ settlement, ...entry }];
        });
        const updatedAt = now();
        const repriced = priced.map(({ settlement, costNanoUsd, pricing, priceSource, priceVersion }): SpendSettlement => {
          priceSettlement.run({ settlementId: settlement.settlementId, cost: costNanoUsd, pricing, priceSource, priceVersion, repricedAt: updatedAt });
          return { ...settlement, costNanoUsd, pricing, priceSource, priceVersion, repricedAt: updatedAt };
        });
        const deltas = spendRepriceDeltas(priced);
        const counters = deltas.counters.flatMap((delta): SpendCounter[] => {
          const row = priceCounter.get({ spent: delta.spentNanoUsd, unpriced: delta.unpricedCalls, estimated: delta.estimatedCalls, updatedAt,
            scopeKind: delta.scope.kind, scopeId: delta.scope.id, window: delta.window, windowStart: delta.windowStart }) as Row | undefined;
          return row === undefined ? [] : [counterFrom(row)];
        });
        for (const delta of deltas.modelCounters) {
          priceModelCounter.run({ spent: delta.spentNanoUsd, updatedAt, scopeKind: delta.scope.kind, scopeId: delta.scope.id, day: delta.day, provider: delta.provider, model: delta.model });
        }
        return { repriced, counters };
      });
    },
    async prune(cutoffs) {
      assertSpendPruneCutoffs(cutoffs);
      // An hour's settlements and their scope rows in one synchronous delete
      // held every request on the event loop for as long; a batch at a time,
      // yielding between batches, lets them in. Settlements go before their
      // scope rows: a scope row left behind joins to nothing, so no read sees
      // half a pruned settlement.
      // An unpriced attempt is kept longer, so a price set later still finds
      // it; a scope row goes once its settlement has.
      const steps = [
        [pruneBatchSql('aa_spend_settlements', 'settlement_id', `settled_at < $before AND NOT (${UNPRICED_ATTEMPT} AND settled_at >= $unpricedBefore)`),
          { before: cutoffs.settlementsBefore, unpricedBefore: cutoffs.unpricedSettlementsBefore }],
        [pruneBatchSql('aa_spend_settlement_scopes', 'scope_kind, scope_id, settled_at, settlement_id',
          'settled_at < $before AND NOT EXISTS (SELECT 1 FROM aa_spend_settlements AS kept WHERE kept.settlement_id = aa_spend_settlement_scopes.settlement_id)'),
          { before: cutoffs.settlementsBefore }],
        [pruneBatchSql('aa_spend_counters', 'scope_kind, scope_id, window_kind, window_start', "window_kind = 'day' AND window_start < $before"), { before: cutoffs.dayCountersBefore }],
        [pruneBatchSql('aa_spend_model_counters', 'scope_kind, scope_id, day, provider, model', 'day < $before'), { before: cutoffs.dayCountersBefore }],
      ] as const;
      for (const [statement, bounds] of steps) {
        for (;;) {
          const deleted = use((handle) => Number(handle.prepare(statement).run({ ...bounds, limit: SPEND_PRUNE_BATCH }).changes));
          if (deleted < SPEND_PRUNE_BATCH) break;
          await new Promise<void>((resolve) => setImmediate(resolve));
          // Closed while yielding: shutting down, not a failed prune.
          if (closed) return;
        }
      }
    },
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
