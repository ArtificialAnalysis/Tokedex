// The embedded spend-alert store. Like the spend ledger it shares
// `access.sqlite` with the access store, as the `alerts` migration namespace
// there, on its own connection with `synchronous = NORMAL`: an alert or an
// outcome lost to a power cut is detected or sent again, never a revocation
// undone.
//
// It is the twin of the Postgres store (adapter-postgres/src/
// spend-alert-store.ts): the same tables, columns and CHECK constraints, with
// INTEGER for its bigint, smallint and boolean and TEXT for its jsonb, and the
// same checks, transitions and row mapping from `@tokedex/ports`.
//
// Every write is synchronous from `BEGIN` to `COMMIT`, with no await inside:
// the request path's ledger writes this file on another connection, and a
// transaction left open across an await would make that write wait out
// `busy_timeout` on the event loop it needs to finish. A caller with many
// writes to make yields between them. An idle outbox is found by a read
// first, so the dispatcher's poll takes no write lock when there is nothing
// it could send or give up. Every read on a poll or a page is an index search
// bounded by what it returns, not a walk of everything kept: an inbox page
// walks at most `SPEND_ALERT_LIST_SCAN` rows and may answer short, with a
// cursor to go on from.
//
// The clock is the injected `now`, because the embedded gateway is the
// file's one writer. For the same reason a delivery left `sending` by a
// process that stopped is put back when the store opens, rather than left to
// wait out its lease: due again at once, or failed as `interrupted` when that
// send was its last attempt.

import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  SPEND_ALERT_COLUMNS,
  SPEND_ALERT_DELIVERY_COLUMNS,
  SPEND_ALERT_MARK_COLUMNS,
  SPEND_ALERT_PREFILTER_COLUMNS,
  SpendAlertStoreUnavailableError,
  assertSpendAlertClaimRequest,
  assertSpendAlertCompletion,
  assertSpendAlertDeliveryQuery,
  assertSpendAlertDraft,
  assertSpendAlertGetQuery,
  assertSpendAlertListQuery,
  assertSpendAlertMarkRead,
  assertSpendAlertPruneRequest,
  assertSpendAlertWindowStarts,
  completeSpendAlertDelivery,
  decodeSpendAlertCursor,
  encodeSpendAlertCursor,
  pendingSpendAlertDelivery,
  planSpendAlertCrossing,
  readerSpendAlert,
  spendAlertDeliveriesAt,
  spendAlertDeliveryFromRow,
  spendAlertDeliveryRowValues,
  spendAlertFromRow,
  spendAlertGiveUps,
  spendAlertMarkFromRow,
  spendAlertMarkRowValues,
  spendAlertOf,
  spendAlertRowValues,
  spendAlertSeen,
  type ClaimedSpendAlertDelivery,
  type RowAsRead,
  type SpendAlert,
  type SpendAlertChannelKind,
  type SpendAlertDeliveryRowValues,
  type SpendAlertGiveUp,
  type SpendAlertMarkRowValues,
  type SpendAlertPrefilter,
  type SpendAlertPrefilterClause,
  type SpendAlertRowValues,
  type SpendAlertStore,
} from '@tokedex/ports';
import { describeError } from '../contract/http.js';
import { rebuildTable, runNamespacedSqliteMigrations, shippedStatement, type SqliteMigration } from '../../sqlite/namespaced-migrations.js';
import { openOwnerOnlyDatabase } from '../../sqlite/owner-only-database.js';
import { sqliteTransaction } from '../../sqlite/transaction.js';
import { sqliteReachable } from '../../sqlite/unavailable.js';

const json = (column: string, type: 'object' | 'array') => `CHECK (json_valid(${column}) AND json_type(${column}) = '${type}')`;

const SPEND_ALERTS: SqliteMigration = {
  name: '0001_spend_alerts',
  statements: [
    // The dedup authority. No foreign key: a `total` window's marks outlive
    // the alerts they raised, which are pruned by age. `spent_nano_usd` is
    // the spend of the crossing that made the mark, or last alerted at it.
    `CREATE TABLE aa_alert_marks (
      budget_id TEXT NOT NULL,
      scope_kind TEXT NOT NULL CHECK (scope_kind IN ('key', 'user', 'workspace', 'org')),
      scope_id TEXT NOT NULL,
      window_start INTEGER NOT NULL CHECK (window_start >= 0),
      threshold INTEGER NOT NULL CHECK (threshold BETWEEN 1 AND 100),
      spent_nano_usd INTEGER NOT NULL CHECK (spent_nano_usd >= 0),
      window_end INTEGER,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (budget_id, scope_kind, scope_id, window_start, threshold)
    ) STRICT, WITHOUT ROWID`,
    'CREATE INDEX aa_alert_marks_start ON aa_alert_marks (window_start)',
    'CREATE INDEX aa_alert_marks_end ON aa_alert_marks (window_end) WHERE window_end IS NOT NULL',
    `CREATE TABLE aa_alerts (
      alert_id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      observed_at INTEGER NOT NULL,
      detected_by TEXT NOT NULL,
      budget_id TEXT NOT NULL,
      budget_window TEXT NOT NULL CHECK (budget_window IN ('day', 'week', 'month', 'total')),
      window_start INTEGER NOT NULL CHECK (window_start >= 0),
      window_end INTEGER,
      scope_kind TEXT NOT NULL CHECK (scope_kind IN ('key', 'user', 'workspace', 'org')),
      scope_id TEXT NOT NULL,
      threshold INTEGER NOT NULL CHECK (threshold BETWEEN 1 AND 100),
      crossed TEXT NOT NULL ${json('crossed', 'array')},
      budget_thresholds TEXT NOT NULL ${json('budget_thresholds', 'array')},
      spent_nano_usd INTEGER NOT NULL CHECK (spent_nano_usd >= 0),
      limit_nano_usd INTEGER NOT NULL CHECK (limit_nano_usd > 0),
      exhausted INTEGER NOT NULL CHECK (exhausted IN (0, 1)),
      applies_via TEXT NOT NULL CHECK (applies_via IN ('explicit', 'default')),
      target_kind TEXT NOT NULL CHECK (target_kind IN ('org', 'workspace', 'key', 'each')),
      target TEXT NOT NULL ${json('target', 'object')},
      workspace_id TEXT,
      budget_workspace_id TEXT,
      key_owner_user_id TEXT,
      names TEXT NOT NULL ${json('names', 'object')},
      CHECK ((budget_window = 'total') = (window_end IS NULL))
    ) STRICT`,
    'CREATE INDEX aa_alerts_recent ON aa_alerts (created_at DESC, alert_id DESC)',
    'CREATE INDEX aa_alerts_workspace ON aa_alerts (workspace_id, created_at DESC) WHERE workspace_id IS NOT NULL',
    'CREATE INDEX aa_alerts_budget_workspace ON aa_alerts (budget_workspace_id, created_at DESC) WHERE budget_workspace_id IS NOT NULL',
    'CREATE INDEX aa_alerts_key_owner ON aa_alerts (key_owner_user_id, created_at DESC) WHERE key_owner_user_id IS NOT NULL',
    // `next_attempt_at` is when a pending row is due, or when a sending row's
    // lease runs out. `last_error` has no CHECK: its codes are the port's
    // closed list, and a code added later then needs no table rebuild here.
    `CREATE TABLE aa_alert_deliveries (
      delivery_id TEXT PRIMARY KEY,
      alert_id TEXT NOT NULL REFERENCES aa_alerts (alert_id) ON DELETE CASCADE,
      channel_id TEXT NOT NULL,
      channel_kind TEXT NOT NULL CHECK (channel_kind IN ('email', 'slack')),
      recipient_kind TEXT NOT NULL CHECK (recipient_kind IN ('user', 'address', 'endpoint')),
      recipient TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'skipped', 'cancelled')),
      attempts INTEGER NOT NULL CHECK (attempts >= 0),
      max_attempts INTEGER NOT NULL CHECK (max_attempts BETWEEN 1 AND 20),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      next_attempt_at INTEGER NOT NULL,
      claim_owner TEXT,
      claim_token TEXT,
      last_error TEXT,
      last_status INTEGER CHECK (last_status BETWEEN 100 AND 999),
      finished_at INTEGER,
      CHECK ((channel_kind = 'slack') = (recipient_kind = 'endpoint')),
      CHECK ((status = 'sending') = (claim_token IS NOT NULL)),
      CHECK ((status IN ('pending', 'sending')) = (finished_at IS NULL)),
      UNIQUE (alert_id, channel_id, recipient)
    ) STRICT`,
    "CREATE INDEX aa_alert_deliveries_due ON aa_alert_deliveries (next_attempt_at, delivery_id) WHERE status IN ('pending', 'sending')",
    "CREATE INDEX aa_alert_deliveries_open ON aa_alert_deliveries (created_at) WHERE status IN ('pending', 'sending')",
    'CREATE INDEX aa_alert_deliveries_channel ON aa_alert_deliveries (channel_id, created_at DESC, delivery_id DESC)',
    `CREATE TABLE aa_alert_reads (
      reader_id TEXT NOT NULL,
      alert_id TEXT NOT NULL REFERENCES aa_alerts (alert_id) ON DELETE CASCADE,
      read_at INTEGER NOT NULL,
      PRIMARY KEY (reader_id, alert_id)
    ) STRICT, WITHOUT ROWID`,
    'CREATE INDEX aa_alert_reads_alert ON aa_alert_reads (alert_id)',
    `CREATE TABLE aa_alert_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      installed_at INTEGER NOT NULL
    ) STRICT`,
  ],
};

const SCOPE_KINDS_0001 = "CHECK (scope_kind IN ('key', 'user', 'workspace', 'org'))";
const SCOPE_KINDS_0002 = "CHECK (scope_kind IN ('key', 'member', 'user', 'workspace', 'org'))";
const TARGET_KINDS_0001 = "CHECK (target_kind IN ('org', 'workspace', 'key', 'each'))";
const TARGET_KINDS_0002 = "CHECK (target_kind IN ('org', 'workspace', 'key', 'each', 'user'))";
const SCOPE_KINDS_0003 = "CHECK (scope_kind IN ('key', 'member', 'user', 'workspace', 'org', 'model'))";
const TARGET_KINDS_0003 = "CHECK (target_kind IN ('org', 'workspace', 'key', 'each', 'user', 'model'))";

const shipped = (opening: string): string => shippedStatement(SPEND_ALERTS, opening);

/**
 * `aa_alerts` admitting the scope and target kinds the checks name, rows
 * kept, as shipped otherwise. Its deliveries and
 * reads reference it with `ON DELETE CASCADE`, and foreign keys are on, so
 * dropping it would empty them: they are copied first into tables that
 * reference the new one, then the old three are dropped, children first, and
 * the new ones renamed into place, which carries the references with them.
 */
function alertsAdmitting(scopeKinds: string, targetKinds: string): readonly string[] {
  const renamed = (statement: string, from: string, to: string): string => statement.replace(`CREATE TABLE ${from} (`, `CREATE TABLE ${to} (`);
  const children = ['aa_alert_deliveries', 'aa_alert_reads'] as const;
  return [
    renamed(shipped('CREATE TABLE aa_alerts (').replace(SCOPE_KINDS_0001, scopeKinds).replace(TARGET_KINDS_0001, targetKinds), 'aa_alerts', 'aa_alerts_next'),
    'INSERT INTO aa_alerts_next SELECT * FROM aa_alerts',
    ...children.flatMap((table) => [
      renamed(shipped(`CREATE TABLE ${table} (`), table, `${table}_next`).replace('REFERENCES aa_alerts (alert_id)', 'REFERENCES aa_alerts_next (alert_id)'),
      `INSERT INTO ${table}_next SELECT * FROM ${table}`,
    ]),
    ...children.map((table) => `DROP TABLE ${table}`),
    'DROP TABLE aa_alerts',
    'ALTER TABLE aa_alerts_next RENAME TO aa_alerts',
    ...children.map((table) => `ALTER TABLE ${table}_next RENAME TO ${table}`),
    ...SPEND_ALERTS.statements.filter((statement) => /^CREATE INDEX aa_alert(s|_deliveries|_reads)_/.test(statement)),
  ];
}

/** The marks and alerts, admitting the scope and target kinds the checks name. */
function alertTablesAdmitting(scopeKinds: string, targetKinds: string): readonly string[] {
  return [
    ...rebuildTable('aa_alert_marks', shipped('CREATE TABLE aa_alert_marks (').replace(SCOPE_KINDS_0001, scopeKinds), [
      shipped('CREATE INDEX aa_alert_marks_start '),
      shipped('CREATE INDEX aa_alert_marks_end '),
    ]),
    ...alertsAdmitting(scopeKinds, targetKinds),
  ];
}

/** The `alerts` namespace's history. Never edit a shipped entry; append. */
export const SPEND_ALERT_SQLITE_MIGRATIONS: readonly SqliteMigration[] = [
  SPEND_ALERTS,
  // A person's budget (target `user`), and the `member` scope it reads within a workspace.
  { name: '0002_person_budgets', statements: alertTablesAdmitting(SCOPE_KINDS_0002, TARGET_KINDS_0002) },
  // A model's budget (target `model`), and the `model` scope it reads.
  { name: '0003_model_budgets', statements: alertTablesAdmitting(SCOPE_KINDS_0003, TARGET_KINDS_0003) },
];

export interface SqliteSpendAlertStoreOptions {
  /** The access store's file (`accessStorePath`), or `:memory:`. */
  readonly path: string;
  /** The store clock, epoch ms: every stored time, lease and age. */
  readonly now?: () => number;
}

type Row = Record<string, unknown>;

/** Rows one give-up statement ends, and how many such statements one claim runs at most. */
const SWEEP_BATCH = 500;
const SWEEP_ROUNDS = 20;

/** Fixed identifiers only. */
function insertSql(table: string, columns: readonly string[]): string {
  return `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map((column) => `$${column}`).join(', ')})`;
}

/**
 * Most stored rows one `listAlerts` call walks, matching or not. Each call
 * runs on the event loop the request path shares, so it stops there and
 * answers a page of what matched with a cursor after the last row it walked;
 * the inbox pages on, letting requests in between.
 */
export const SPEND_ALERT_LIST_SCAN = 1_000;

const PREFILTER_FIELDS = Object.keys(SPEND_ALERT_PREFILTER_COLUMNS) as readonly (keyof SpendAlertPrefilterClause)[];

/**
 * The prefilter as SQL over `a` and the parameters it binds: each list is
 * read once for the statement (`IN` over `json_each` of its own parameter),
 * never once per row. A clause admits a row when each field it names lists
 * the row's column, a prefilter when any of its clauses does. Fixed
 * identifiers only.
 */
function prefilterSql(prefilter: SpendAlertPrefilter | undefined, parameters: Record<string, string>): string {
  if (prefilter === undefined) return '1';
  if (prefilter.length === 0) return '0';
  const clauses = prefilter.map((clause, index) => {
    const terms = PREFILTER_FIELDS.flatMap((field) => {
      const list = clause[field];
      if (list === undefined) return [];
      const name = `p${index}_${field}`;
      parameters[name] = JSON.stringify(list);
      return [`a.${SPEND_ALERT_PREFILTER_COLUMNS[field]} IN (SELECT value FROM json_each($${name}))`];
    });
    return terms.length === 0 ? '1' : `(${terms.join(' AND ')})`;
  });
  return `(${clauses.join(' OR ')})`;
}

/**
 * The newest rows after the cursor, at most `$scan` of them, walked on the
 * recent index; an unread page walks only the rows inside the horizon, as a
 * range of that index, since no older row reads as unread. Fixed identifiers only.
 */
function examinedSql(query: { readonly cursor: boolean; readonly unreadOnly: boolean }): string {
  const bounds = [
    ...(query.cursor ? ['created_at <= $afterCreatedAt', '(created_at < $afterCreatedAt OR alert_id < $afterId)'] : []),
    ...(query.unreadOnly ? ['created_at >= $unreadSince'] : []),
  ];
  return `SELECT alert_id, created_at FROM aa_alerts INDEXED BY aa_alerts_recent
    ${bounds.length === 0 ? '' : `WHERE ${bounds.join(' AND ')}`}
    ORDER BY created_at DESC, alert_id DESC`;
}

/**
 * One inbox page: of the rows `examinedSql` walks, those the prefilter admits
 * (and, for an unread page, the reader has not read), newest first. The walk
 * drives the join (`CROSS JOIN` keeps SQLite from starting at the prefilter's
 * indexes instead, which would visit every row the reader is admitted to in
 * the whole retention), so a reader who may see few alerts costs a call no
 * more than one who may see them all.
 */
export function listAlertsSql(query: { readonly prefilter?: SpendAlertPrefilter; readonly cursor: boolean; readonly unreadOnly: boolean }): { readonly sql: string; readonly parameters: Readonly<Record<string, string>> } {
  const parameters: Record<string, string> = {};
  const sql = `WITH examined AS (${examinedSql(query)} LIMIT $scan)
    SELECT a.*, r.read_at FROM examined AS e
    CROSS JOIN aa_alerts AS a ON a.alert_id = e.alert_id
    LEFT JOIN aa_alert_reads AS r ON r.alert_id = e.alert_id AND r.reader_id = $reader
    WHERE ${prefilterSql(query.prefilter, parameters)}${query.unreadOnly ? ' AND r.read_at IS NULL' : ''}
    ORDER BY e.created_at DESC, e.alert_id DESC
    LIMIT $limit`;
  return { sql, parameters };
}

/** The last row a full scan walks, if the walk was full: where the next call resumes. */
export function listScanEndSql(query: { readonly cursor: boolean; readonly unreadOnly: boolean }): string {
  return `${examinedSql(query)} LIMIT 1 OFFSET $scan - 1`;
}

// Each statement below repeats its partial index's `status IN ('pending',
// 'sending')` word for word, so SQLite can prove the index covers it and
// searches the open rows instead of scanning every delivery kept.

/** A due row of a kind the claimer sends: what a claim acts on. */
export const DUE_PROBE_SQL = `SELECT 1 FROM aa_alert_deliveries
  WHERE status IN ('pending', 'sending') AND next_attempt_at <= $at AND channel_kind IN (SELECT value FROM json_each($kinds))
  LIMIT 1`;

const EXPIRED_ROWS = `status IN ('pending', 'sending') AND status = 'pending' AND created_at <= $agedBefore`;
const INTERRUPTED_ROWS = `status IN ('pending', 'sending') AND status = 'sending' AND next_attempt_at <= $at AND (created_at <= $agedBefore OR attempts >= max_attempts)`;

/** A pending row past the give-up age, of any kind. */
export const EXPIRED_PROBE_SQL = `SELECT 1 FROM aa_alert_deliveries WHERE ${EXPIRED_ROWS} LIMIT 1`;
/** A send whose lease lapsed at its last attempt or past the give-up age, of any kind. */
export const INTERRUPTED_PROBE_SQL = `SELECT 1 FROM aa_alert_deliveries WHERE ${INTERRUPTED_ROWS} LIMIT 1`;

// The give-up sweep, whatever kinds a claimer sends, a batch at a time: a
// pending row past the age expires; a send whose lease lapsed is cut off when
// it was at the age or at its last attempt. Each says which rows it ended.
const giveUpSql = (error: 'expired' | 'interrupted', rows: string) => `UPDATE aa_alert_deliveries
  SET status = 'failed', last_error = '${error}', claim_owner = NULL, claim_token = NULL, updated_at = $at, finished_at = $at
  WHERE delivery_id IN (SELECT delivery_id FROM aa_alert_deliveries WHERE ${rows} LIMIT $batch)
  RETURNING channel_id, channel_kind`;
export const EXPIRE_SQL = giveUpSql('expired', EXPIRED_ROWS);
export const INTERRUPT_SQL = giveUpSql('interrupted', INTERRUPTED_ROWS);

// Due rows of the claimer's kinds, ranked per channel; a channel is given at
// most its cap less the rows of it the claimer still holds.
export const CLAIMABLE_SQL = `SELECT delivery_id FROM (
    SELECT delivery_id, channel_id, next_attempt_at, ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY next_attempt_at, delivery_id) AS channel_rank
    FROM aa_alert_deliveries
    WHERE status IN ('pending', 'sending') AND next_attempt_at <= $at AND attempts < max_attempts AND created_at > $agedBefore
      AND channel_kind IN (SELECT value FROM json_each($kinds))
  )
  WHERE channel_rank + COALESCE((SELECT held.value FROM json_each($held) AS held WHERE held.key = channel_id), 0) <= $perChannelLimit
  ORDER BY next_attempt_at, delivery_id
  LIMIT $limit`;

/**
 * A page of deliveries, newest first: one alert's (a thousand at most) through
 * the unique index that leads with its id, one channel's through the channel
 * index. With both, the alert's index is kept to (`+` keeps SQLite off the
 * channel's, which could walk every row of a busy channel). A listing of
 * every delivery, which only tests ask for, sorts the table. Fixed
 * identifiers only.
 */
export function deliveriesSql(query: { readonly alertId: boolean; readonly channelId: boolean; readonly cursor: boolean }): string {
  const where = [
    ...(query.alertId ? ['alert_id = $alertId'] : []),
    ...(query.channelId ? [query.alertId ? '+channel_id = $channelId' : 'channel_id = $channelId'] : []),
    ...(query.cursor ? ['created_at <= $afterCreatedAt', '(created_at < $afterCreatedAt OR delivery_id < $afterId)'] : []),
  ];
  return `SELECT * FROM aa_alert_deliveries${query.channelId && !query.alertId ? ' INDEXED BY aa_alert_deliveries_channel' : ''}
    ${where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`}
    ORDER BY created_at DESC, delivery_id DESC
    LIMIT $limit`;
}

const MARK_KEY = 'budget_id, scope_kind, scope_id, window_start, threshold';
const GROUP = 'budget_id = $budgetId AND scope_kind = $scopeKind AND scope_id = $scopeId AND window_start = $windowStart';

// One kind each, deleted by key a batch at a time: marks have no rowid, and
// SQLite as shipped has no `DELETE ... LIMIT`. An alert's deliveries and read
// state go with it through their foreign keys.
const PRUNE_ALERTS_SQL = 'DELETE FROM aa_alerts WHERE alert_id IN (SELECT alert_id FROM aa_alerts WHERE created_at < $before ORDER BY created_at LIMIT $limit)';
const PRUNE_ENDED_MARKS_SQL = `DELETE FROM aa_alert_marks WHERE (${MARK_KEY}) IN (
  SELECT ${MARK_KEY} FROM aa_alert_marks WHERE window_end IS NOT NULL AND window_end < $before LIMIT $limit)`;
const PRUNE_ORPHANED_MARKS_SQL = `DELETE FROM aa_alert_marks WHERE (${MARK_KEY}) IN (
  SELECT ${MARK_KEY} FROM aa_alert_marks
  WHERE window_end IS NULL AND created_at < $before AND budget_id NOT IN (SELECT value FROM json_each($live)) LIMIT $limit)`;

const parseJson = (value: unknown) => JSON.parse(value as string) as unknown;
const alertFrom = (row: Row): SpendAlert => spendAlertFromRow(row as RowAsRead<SpendAlertRowValues>, parseJson);
const deliveryFrom = (row: Row) => spendAlertDeliveryFromRow(row as RowAsRead<SpendAlertDeliveryRowValues>);
const yieldToRequests = () => new Promise<void>((resolve) => setImmediate(resolve));

/** SQLITE_CONSTRAINT_PRIMARYKEY and SQLITE_CONSTRAINT_UNIQUE: an id a crossing would insert is taken. */
function isTakenId(error: unknown): boolean {
  const { code, errcode } = (typeof error === 'object' && error !== null ? error : {}) as { code?: unknown; errcode?: unknown };
  return code === 'ERR_SQLITE_ERROR' && (errcode === 1555 || errcode === 2067);
}

/**
 * Put back what a stopped process left sending: a send at its last attempt
 * was cut off, as a lapsed lease would be; any other is due again at once.
 */
function releaseAbandonedClaims(db: DatabaseSync, at: number): void {
  db.prepare(`UPDATE aa_alert_deliveries SET status = 'failed', last_error = 'interrupted', claim_owner = NULL, claim_token = NULL, updated_at = $at, finished_at = $at
    WHERE status = 'sending' AND attempts >= max_attempts`).run({ at });
  db.prepare(`UPDATE aa_alert_deliveries SET status = 'pending', claim_owner = NULL, claim_token = NULL, updated_at = $at, next_attempt_at = $at
    WHERE status = 'sending'`).run({ at });
}

export async function openSqliteSpendAlertStore(options: SqliteSpendAlertStoreOptions): Promise<SpendAlertStore> {
  const now = options.now ?? Date.now;
  let db: DatabaseSync;
  try {
    db = await openOwnerOnlyDatabase({
      path: options.path,
      synchronous: 'NORMAL',
      initialize: (handle) => {
        runNamespacedSqliteMigrations(handle, 'alerts', SPEND_ALERT_SQLITE_MIGRATIONS, now);
        sqliteTransaction(handle, 'IMMEDIATE', () => {
          const at = now();
          // The first open records when the store was installed; no window
          // that ended before then is ever judged.
          handle.prepare('INSERT OR IGNORE INTO aa_alert_meta (id, installed_at) VALUES (1, ?)').run(at);
          releaseAbandonedClaims(handle, at);
        });
      },
    });
  } catch (error) {
    throw new SpendAlertStoreUnavailableError(`spend alert store at ${options.path} could not be opened: ${describeError(error)}`, { cause: error });
  }
  let closed = false;
  const unavailable = (cause: unknown) => new SpendAlertStoreUnavailableError(`spend alert store at ${options.path} is unavailable`, { cause });
  const insertMark = db.prepare(insertSql('aa_alert_marks', SPEND_ALERT_MARK_COLUMNS));
  const insertAlert = db.prepare(insertSql('aa_alerts', SPEND_ALERT_COLUMNS));
  const insertDelivery = db.prepare(insertSql('aa_alert_deliveries', SPEND_ALERT_DELIVERY_COLUMNS));

  /** First in every public call, before its request is checked, as the reference does. */
  function ensureOpen(): void {
    if (closed) throw new SpendAlertStoreUnavailableError('spend alert store is closed');
  }

  /** A file the store cannot use, or a write lock held past `busy_timeout`, is reported as unavailable. */
  function use<T>(run: (handle: DatabaseSync) => T): T {
    return sqliteReachable(() => run(db), unavailable);
  }

  function transaction<T>(run: (handle: DatabaseSync) => T): T {
    return use((handle) => sqliteTransaction(handle, 'IMMEDIATE', run));
  }

  return {
    location: options.path,
    async recordCrossing(draft) {
      ensureOpen();
      assertSpendAlertDraft(draft);
      try {
        return transaction((handle) => {
          const at = now();
          const group = { budgetId: draft.budgetId, scopeKind: draft.scope.kind, scopeId: draft.scope.id, windowStart: draft.windowStart };
          const earlier = (handle.prepare(`SELECT threshold, spent_nano_usd FROM aa_alert_marks WHERE ${GROUP} ORDER BY threshold`).all(group) as Row[])
            .map((row) => ({ threshold: Number(row['threshold']), spentNanoUsd: Number(row['spent_nano_usd']) }));
          const plan = planSpendAlertCrossing(draft, earlier);
          const marked = [...earlier.map((mark) => mark.threshold), ...plan.fresh].sort((left, right) => left - right);
          for (const threshold of plan.fresh) insertMark.run({ ...spendAlertMarkRowValues(draft, threshold, at, plan.freshNanoUsd) });
          if (plan.crossed.length === 0) return { marked, seenNanoUsd: plan.seenNanoUsd };
          handle.prepare(`UPDATE aa_alert_marks SET spent_nano_usd = max(spent_nano_usd, $spent)
            WHERE ${GROUP} AND threshold IN (SELECT value FROM json_each($renewed))`).run({ ...group, spent: spendAlertSeen(draft), renewed: JSON.stringify(plan.renewed) });
          const alert = spendAlertOf(draft, { crossed: plan.crossed, createdAt: at });
          insertAlert.run({ ...spendAlertRowValues(alert) });
          for (const delivery of spendAlertDeliveriesAt(draft, alert.threshold)) insertDelivery.run({ ...spendAlertDeliveryRowValues(pendingSpendAlertDelivery(alert, delivery)) });
          return { alert, marked, seenNanoUsd: plan.seenNanoUsd };
        });
      } catch (error) {
        // The rollback took the crossing's marks with it, as the reference refuses it whole.
        if (isTakenId(error)) throw new TypeError('alertId or a deliveryId is already recorded');
        throw error;
      }
    },
    async marks(windowStarts) {
      ensureOpen();
      assertSpendAlertWindowStarts(windowStarts);
      const rows = use((handle) => handle.prepare(`SELECT ${MARK_KEY}, spent_nano_usd FROM aa_alert_marks
        WHERE window_start IN (SELECT value FROM json_each(?))
        ORDER BY ${MARK_KEY}`).all(JSON.stringify(windowStarts)) as Row[]);
      return rows.map((row) => spendAlertMarkFromRow(row as RowAsRead<SpendAlertMarkRowValues>));
    },
    async listAlerts(query) {
      ensureOpen();
      assertSpendAlertListQuery(query);
      const at = now();
      const after = query.cursor === undefined ? undefined : decodeSpendAlertCursor(query.cursor);
      const shape = { cursor: after !== undefined, unreadOnly: query.unreadOnly === true };
      const bounds = {
        scan: SPEND_ALERT_LIST_SCAN,
        ...(after === undefined ? {} : { afterCreatedAt: after.createdAt, afterId: after.id }),
        ...(shape.unreadOnly ? { unreadSince: at - query.unreadHorizonMs } : {}),
      };
      const { sql, parameters } = listAlertsSql({ ...shape, ...(query.prefilter === undefined ? {} : { prefilter: query.prefilter }) });
      const { rows, end } = use((handle) => {
        // One row past the page says whether another page exists.
        const page = handle.prepare(sql).all({ ...parameters, ...bounds, reader: query.readerId, limit: query.limit + 1 }) as Row[];
        // A short page may be one that stopped at its walk's end.
        const last = page.length > query.limit ? undefined : handle.prepare(listScanEndSql(shape)).get(bounds) as Row | undefined;
        return { rows: page, end: last };
      });
      const alerts = rows.slice(0, query.limit).map((row) => readerSpendAlert(alertFrom(row), row['read_at'] === null ? null : Number(row['read_at']), at, query.unreadHorizonMs));
      if (rows.length > query.limit) {
        const last = alerts[alerts.length - 1]!;
        return { alerts, nextCursor: encodeSpendAlertCursor({ createdAt: last.createdAt, id: last.alertId }) };
      }
      return end === undefined ? { alerts } : { alerts, nextCursor: encodeSpendAlertCursor({ createdAt: Number(end['created_at']), id: String(end['alert_id']) }) };
    },
    async getAlerts(query) {
      ensureOpen();
      assertSpendAlertGetQuery(query);
      const at = now();
      const rows = use((handle) => handle.prepare(`SELECT a.*, r.read_at FROM aa_alerts AS a
        LEFT JOIN aa_alert_reads AS r ON r.alert_id = a.alert_id AND r.reader_id = $reader
        WHERE a.alert_id IN (SELECT value FROM json_each($ids))
        ORDER BY a.created_at DESC, a.alert_id DESC`).all({ reader: query.readerId, ids: JSON.stringify(query.alertIds) }) as Row[]);
      return rows.map((row) => readerSpendAlert(alertFrom(row), row['read_at'] === null ? null : Number(row['read_at']), at, query.unreadHorizonMs));
    },
    async markRead(readerId, alertIds) {
      ensureOpen();
      assertSpendAlertMarkRead(readerId, alertIds);
      // Only alerts that exist are read; unknown and pruned ids are ignored.
      return use((handle) => Number(handle.prepare(`INSERT INTO aa_alert_reads (reader_id, alert_id, read_at)
        SELECT $reader, alert_id, $at FROM aa_alerts WHERE alert_id IN (SELECT value FROM json_each($ids))
        ON CONFLICT (reader_id, alert_id) DO NOTHING`).run({ reader: readerId, at: now(), ids: JSON.stringify(alertIds) }).changes));
    },
    async claimDeliveries(request) {
      ensureOpen();
      assertSpendAlertClaimRequest(request);
      const at = now();
      const agedBefore = at - request.giveUpAfterMs;
      const kinds = JSON.stringify(request.kinds);
      const ended: Pick<SpendAlertGiveUp, 'channelId' | 'channelKind' | 'error'>[] = [];
      // Read first, without the write lock: whether anything is to be given up, and whether anything is due.
      const sweeps = [[EXPIRED_PROBE_SQL, { agedBefore }, EXPIRE_SQL, 'expired'], [INTERRUPTED_PROBE_SQL, { at, agedBefore }, INTERRUPT_SQL, 'interrupted']] as const;
      for (const [probe, bounds, sweep, error] of sweeps) {
        if (use((handle) => handle.prepare(probe).get(bounds)) === undefined) continue;
        for (let round = 1; ; round += 1) {
          const rows = use((handle) => handle.prepare(sweep).all({ at, agedBefore, batch: SWEEP_BATCH }) as Row[]);
          for (const row of rows) ended.push({ channelId: String(row['channel_id']), channelKind: String(row['channel_kind']) as SpendAlertChannelKind, error });
          if (rows.length < SWEEP_BATCH || round === SWEEP_ROUNDS) break;
          await yieldToRequests();
          ensureOpen();
        }
      }
      const gaveUp = spendAlertGiveUps(ended);
      if (use((handle) => handle.prepare(DUE_PROBE_SQL).get({ at, kinds })) === undefined) return { claimed: [], gaveUp };
      const claimed = transaction((handle): ClaimedSpendAlertDelivery[] => {
        const ids = (handle.prepare(CLAIMABLE_SQL).all({
          at, agedBefore, kinds, held: JSON.stringify(request.heldPerChannel ?? {}), perChannelLimit: request.perChannelLimit, limit: request.limit,
        }) as Row[]).map((row) => String(row['delivery_id']));
        if (ids.length === 0) return [];
        const claim = handle.prepare(`UPDATE aa_alert_deliveries
          SET status = 'sending', attempts = attempts + 1, claim_owner = $owner, claim_token = $token, next_attempt_at = $leaseEnd, updated_at = $at
          WHERE delivery_id = $id RETURNING *`);
        const claimed = ids.map((id) => claim.get({ id, owner: request.owner, token: randomUUID(), leaseEnd: at + request.leaseMs, at }) as Row);
        const alerts = new Map((handle.prepare('SELECT * FROM aa_alerts WHERE alert_id IN (SELECT value FROM json_each(?))')
          .all(JSON.stringify([...new Set(claimed.map((row) => String(row['alert_id'])))])) as Row[]).map((row) => [String(row['alert_id']), alertFrom(row)]));
        return claimed.map((row) => ({ delivery: deliveryFrom(row), alert: alerts.get(String(row['alert_id']))!, token: String(row['claim_token']) }));
      });
      return { claimed, gaveUp };
    },
    async completeDelivery(claim, outcome) {
      ensureOpen();
      assertSpendAlertCompletion(claim, outcome);
      return transaction((handle) => {
        const row = handle.prepare(`SELECT * FROM aa_alert_deliveries WHERE delivery_id = ? AND claim_token = ? AND status = 'sending'`).get(claim.deliveryId, claim.token) as Row | undefined;
        if (row === undefined) return false;
        const next = completeSpendAlertDelivery(deliveryFrom(row), outcome, now());
        handle.prepare(`UPDATE aa_alert_deliveries SET status = $status, attempts = $attempts, claim_owner = NULL, claim_token = NULL,
            updated_at = $updatedAt, next_attempt_at = $nextAttemptAt, finished_at = $finishedAt, last_error = $lastError, last_status = $lastStatus
          WHERE delivery_id = $id`).run({
          id: claim.deliveryId, status: next.status, attempts: next.attempts, updatedAt: next.updatedAt, nextAttemptAt: next.nextAttemptAt,
          finishedAt: next.finishedAt, lastError: next.lastError, lastStatus: next.lastStatus,
        });
        return true;
      });
    },
    async listDeliveries(query) {
      ensureOpen();
      assertSpendAlertDeliveryQuery(query);
      const after = query.cursor === undefined ? undefined : decodeSpendAlertCursor(query.cursor);
      const statement = deliveriesSql({ alertId: query.alertId !== undefined, channelId: query.channelId !== undefined, cursor: after !== undefined });
      const rows = use((handle) => handle.prepare(statement).all({
        ...(query.alertId === undefined ? {} : { alertId: query.alertId }),
        ...(query.channelId === undefined ? {} : { channelId: query.channelId }),
        ...(after === undefined ? {} : { afterCreatedAt: after.createdAt, afterId: after.id }),
        limit: query.limit + 1,
      }) as Row[]);
      const deliveries = rows.slice(0, query.limit).map(deliveryFrom);
      if (rows.length <= query.limit) return { deliveries };
      const last = deliveries[deliveries.length - 1]!;
      return { deliveries, nextCursor: encodeSpendAlertCursor({ createdAt: last.createdAt, id: last.deliveryId }) };
    },
    async meta() {
      ensureOpen();
      const row = use((handle) => {
        const read = () => handle.prepare('SELECT installed_at FROM aa_alert_meta WHERE id = 1').get() as Row | undefined;
        // Written at the first open; one emptied since starts again from now,
        // which only narrows which ended windows are judged.
        if (read() === undefined) handle.prepare('INSERT OR IGNORE INTO aa_alert_meta (id, installed_at) VALUES (1, ?)').run(now());
        return read()!;
      });
      return { installedAt: Number(row['installed_at']) };
    },
    async prune(request) {
      ensureOpen();
      assertSpendAlertPruneRequest(request);
      const steps = [
        [PRUNE_ALERTS_SQL, { before: request.alertsCreatedBefore, limit: request.limit }],
        [PRUNE_ENDED_MARKS_SQL, { before: request.marksWindowEndedBefore, limit: request.limit }],
        [PRUNE_ORPHANED_MARKS_SQL, { live: JSON.stringify(request.liveBudgetIds), before: request.orphanedMarksCreatedBefore, limit: request.limit }],
      ] as const;
      let removed = 0;
      for (const [statement, parameters] of steps) {
        removed += use((handle) => Number(handle.prepare(statement).run(parameters).changes));
        await yieldToRequests();
        // Closed while yielding: shutting down, not a failed prune.
        if (closed) break;
      }
      return removed;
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
