// The spend-alert store on Postgres, for replicas sharing one database. It is
// the twin of the embedded SQLite store (gateway/src/access/store/
// sqlite-spend-alert-store.ts): the same tables and CHECK constraints, with
// `jsonb` and `boolean` for SQLite's TEXT and INTEGER, and the same checks,
// transitions and row mapping from `@tokedex/ports`, so both pass one
// conformance suite.
//
// Every stored time is the database clock, read once per write so the rows
// of one crossing or one claim share it, and a lease one replica takes is
// judged by another without trusting either's clock.
//
// A crossing takes a transaction-scoped advisory lock on its (budget, scope,
// window start) before it reads the group's marks, so replicas racing on one
// counter mark each threshold once and agree on which of them alerts, even
// when they hold different thresholds for the budget. It waits for that lock
// at most `lock_timeout`, so a group stuck behind a stalled replica costs the
// evaluator that group for one pass, not every group after it; and a
// transaction whose client stalls is ended by
// `idle_in_transaction_session_timeout`, which releases the lock.
//
// A claim first reads, outside any transaction, whether anything is stale or
// due, so an idle outbox costs every replica's poll one read and no write.
// It then gives up stale rows a batch at a time, counting what it gave up for
// the claimer to report, then ranks due rows per channel and locks the first
// of them `FOR UPDATE SKIP LOCKED`, so concurrent claimers take disjoint sets
// and one slow channel cannot fill a claim, nor, with what the claimer says
// it still holds, a claimer's slots. A completion reads its row under the
// lock and writes what the ports' shared transition makes of it, fenced by
// the claim's token.

import { sql, type Kysely, type RawBuilder, type Transaction } from 'kysely';
import {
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
  type RecordCrossingResult,
  type RowAsRead,
  type SpendAlert,
  type SpendAlertChannelKind,
  type SpendAlertDeliveryRowValues,
  type SpendAlertGiveUp,
  type SpendAlertDraft,
  type SpendAlertMarkRowValues,
  type SpendAlertPrefilter,
  type SpendAlertPrefilterClause,
  type SpendAlertRowValues,
  type SpendAlertStore,
} from '@tokedex/ports';
import { DB_CLOCK_MS, retryingConflicts, sqlState } from './contended-writes.js';
import { executeStatements, replaceInCheck, type NamespacedMigrations } from './namespaced-migrations.js';
import type { Database } from './schema.js';
import { reachable } from './unavailable.js';

const SPEND_ALERT_STORE_DDL: readonly string[] = [
  // The dedup authority. No foreign key: a `total` window's marks outlive
  // the alerts they raised, which are pruned by age. `spent_nano_usd` is the
  // spend of the crossing that made the mark, or last alerted at it.
  `CREATE TABLE aa_alert_marks (
    budget_id text COLLATE "C" NOT NULL,
    scope_kind text COLLATE "C" NOT NULL CHECK (scope_kind IN ('key', 'user', 'workspace', 'org')),
    scope_id text COLLATE "C" NOT NULL,
    window_start bigint NOT NULL CHECK (window_start >= 0),
    threshold smallint NOT NULL CHECK (threshold BETWEEN 1 AND 100),
    spent_nano_usd bigint NOT NULL CHECK (spent_nano_usd >= 0),
    window_end bigint,
    created_at bigint NOT NULL,
    PRIMARY KEY (budget_id, scope_kind, scope_id, window_start, threshold)
  )`,
  'CREATE INDEX aa_alert_marks_start ON aa_alert_marks (window_start)',
  'CREATE INDEX aa_alert_marks_end ON aa_alert_marks (window_end) WHERE window_end IS NOT NULL',
  `CREATE TABLE aa_alerts (
    alert_id text COLLATE "C" PRIMARY KEY,
    created_at bigint NOT NULL,
    observed_at bigint NOT NULL,
    detected_by text NOT NULL,
    budget_id text COLLATE "C" NOT NULL,
    budget_window text COLLATE "C" NOT NULL CHECK (budget_window IN ('day', 'week', 'month', 'total')),
    window_start bigint NOT NULL CHECK (window_start >= 0),
    window_end bigint,
    scope_kind text COLLATE "C" NOT NULL CHECK (scope_kind IN ('key', 'user', 'workspace', 'org')),
    scope_id text COLLATE "C" NOT NULL,
    threshold smallint NOT NULL CHECK (threshold BETWEEN 1 AND 100),
    crossed jsonb NOT NULL CHECK (jsonb_typeof(crossed) = 'array'),
    budget_thresholds jsonb NOT NULL CHECK (jsonb_typeof(budget_thresholds) = 'array'),
    spent_nano_usd bigint NOT NULL CHECK (spent_nano_usd >= 0),
    limit_nano_usd bigint NOT NULL CHECK (limit_nano_usd > 0),
    exhausted boolean NOT NULL,
    applies_via text COLLATE "C" NOT NULL CHECK (applies_via IN ('explicit', 'default')),
    target_kind text COLLATE "C" NOT NULL CHECK (target_kind IN ('org', 'workspace', 'key', 'each')),
    target jsonb NOT NULL CHECK (jsonb_typeof(target) = 'object'),
    workspace_id text COLLATE "C",
    budget_workspace_id text COLLATE "C",
    key_owner_user_id text COLLATE "C",
    names jsonb NOT NULL CHECK (jsonb_typeof(names) = 'object'),
    CHECK ((budget_window = 'total') = (window_end IS NULL))
  )`,
  'CREATE INDEX aa_alerts_recent ON aa_alerts (created_at DESC, alert_id DESC)',
  'CREATE INDEX aa_alerts_workspace ON aa_alerts (workspace_id, created_at DESC) WHERE workspace_id IS NOT NULL',
  'CREATE INDEX aa_alerts_budget_workspace ON aa_alerts (budget_workspace_id, created_at DESC) WHERE budget_workspace_id IS NOT NULL',
  'CREATE INDEX aa_alerts_key_owner ON aa_alerts (key_owner_user_id, created_at DESC) WHERE key_owner_user_id IS NOT NULL',
  // `next_attempt_at` is when a pending row is due, or when a sending row's
  // lease runs out. `last_error` has no CHECK: its codes are the port's
  // closed list, and a code added later then needs no table rebuild in the
  // SQLite twin.
  `CREATE TABLE aa_alert_deliveries (
    delivery_id text COLLATE "C" PRIMARY KEY,
    alert_id text COLLATE "C" NOT NULL REFERENCES aa_alerts (alert_id) ON DELETE CASCADE,
    channel_id text COLLATE "C" NOT NULL,
    channel_kind text COLLATE "C" NOT NULL CHECK (channel_kind IN ('email', 'slack')),
    recipient_kind text COLLATE "C" NOT NULL CHECK (recipient_kind IN ('user', 'address', 'endpoint')),
    recipient text COLLATE "C" NOT NULL,
    status text COLLATE "C" NOT NULL CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'skipped', 'cancelled')),
    attempts integer NOT NULL CHECK (attempts >= 0),
    max_attempts integer NOT NULL CHECK (max_attempts BETWEEN 1 AND 20),
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    next_attempt_at bigint NOT NULL,
    claim_owner text,
    claim_token text,
    last_error text COLLATE "C",
    last_status integer CHECK (last_status BETWEEN 100 AND 999),
    finished_at bigint,
    CHECK ((channel_kind = 'slack') = (recipient_kind = 'endpoint')),
    CHECK ((status = 'sending') = (claim_token IS NOT NULL)),
    CHECK ((status IN ('pending', 'sending')) = (finished_at IS NULL)),
    UNIQUE (alert_id, channel_id, recipient)
  )`,
  "CREATE INDEX aa_alert_deliveries_due ON aa_alert_deliveries (next_attempt_at, delivery_id) WHERE status IN ('pending', 'sending')",
  "CREATE INDEX aa_alert_deliveries_open ON aa_alert_deliveries (created_at) WHERE status IN ('pending', 'sending')",
  'CREATE INDEX aa_alert_deliveries_channel ON aa_alert_deliveries (channel_id, created_at DESC, delivery_id DESC)',
  `CREATE TABLE aa_alert_reads (
    reader_id text COLLATE "C" NOT NULL,
    alert_id text COLLATE "C" NOT NULL REFERENCES aa_alerts (alert_id) ON DELETE CASCADE,
    read_at bigint NOT NULL,
    PRIMARY KEY (reader_id, alert_id)
  )`,
  'CREATE INDEX aa_alert_reads_alert ON aa_alert_reads (alert_id)',
  `CREATE TABLE aa_alert_meta (
    id smallint PRIMARY KEY CHECK (id = 1),
    installed_at bigint NOT NULL
  )`,
];

type Row = Record<string, unknown>;

/** The install time, on the database clock; kept when it is already there. */
function insertInstalledAt<DB>(db: Kysely<DB>): Promise<unknown> {
  return sql`INSERT INTO aa_alert_meta (id, installed_at) VALUES (1, ${DB_CLOCK_MS}) ON CONFLICT (id) DO NOTHING`.execute(db);
}

/**
 * The `alerts` namespace, run by the composition root after the main list.
 * The migration records when it ran: no window that ended before then is
 * ever judged, so upgrading never replays a history of crossings.
 */
export const SPEND_ALERT_STORE_MIGRATIONS: NamespacedMigrations = {
  namespace: 'alerts',
  migrations: {
    '0001_spend_alerts': {
      async up(db) {
        await executeStatements(db, SPEND_ALERT_STORE_DDL);
        await insertInstalledAt(db);
      },
      async down(db) {
        for (const table of ['aa_alert_meta', 'aa_alert_reads', 'aa_alert_deliveries', 'aa_alerts', 'aa_alert_marks']) {
          await db.schema.dropTable(table).ifExists().execute();
        }
      },
    },
    // A person's budget (target `user`), and the `member` scope it reads within a workspace.
    '0002_person_budgets': {
      up: (db) => executeStatements(db, [
        replaceInCheck('aa_alert_marks', 'scope_kind', ['key', 'member', 'user', 'workspace', 'org']),
        replaceInCheck('aa_alerts', 'scope_kind', ['key', 'member', 'user', 'workspace', 'org']),
        replaceInCheck('aa_alerts', 'target_kind', ['org', 'workspace', 'key', 'each', 'user']),
      ]),
      async down(db) {
        await sql`DELETE FROM aa_alert_marks WHERE scope_kind = 'member'`.execute(db);
        await sql`DELETE FROM aa_alerts WHERE scope_kind = 'member' OR target_kind = 'user'`.execute(db);
        await executeStatements(db, [
          replaceInCheck('aa_alert_marks', 'scope_kind', ['key', 'user', 'workspace', 'org']),
          replaceInCheck('aa_alerts', 'scope_kind', ['key', 'user', 'workspace', 'org']),
          replaceInCheck('aa_alerts', 'target_kind', ['org', 'workspace', 'key', 'each']),
        ]);
      },
    },
    // A model's budget (target `model`), and the `model` scope it reads.
    '0003_model_budgets': {
      up: (db) => executeStatements(db, [
        replaceInCheck('aa_alert_marks', 'scope_kind', ['key', 'member', 'user', 'workspace', 'org', 'model']),
        replaceInCheck('aa_alerts', 'scope_kind', ['key', 'member', 'user', 'workspace', 'org', 'model']),
        replaceInCheck('aa_alerts', 'target_kind', ['org', 'workspace', 'key', 'each', 'user', 'model']),
      ]),
      async down(db) {
        await sql`DELETE FROM aa_alert_marks WHERE scope_kind = 'model'`.execute(db);
        await sql`DELETE FROM aa_alerts WHERE scope_kind = 'model' OR target_kind = 'model'`.execute(db);
        await executeStatements(db, [
          replaceInCheck('aa_alert_marks', 'scope_kind', ['key', 'member', 'user', 'workspace', 'org']),
          replaceInCheck('aa_alerts', 'scope_kind', ['key', 'member', 'user', 'workspace', 'org']),
          replaceInCheck('aa_alerts', 'target_kind', ['org', 'workspace', 'key', 'each', 'user']),
        ]);
      },
    },
  },
};

export interface PostgresSpendAlertStoreOptions {
  /** The database summary, for messages. */
  readonly location: string;
}

/** Rows one give-up statement ends, and how many such statements one claim runs at most. */
const SWEEP_BATCH = 500;
const SWEEP_ROUNDS = 20;

// The longest a crossing waits for its group's lock, and for its own client
// between statements, before Postgres gives up on it.
const CROSSING_LOCK_TIMEOUT = '5s';
const CROSSING_IDLE_TIMEOUT = '15s';

// The constraint a taken id trips, as the in-memory reference refuses it.
const TAKEN_IDS = new Set(['aa_alerts_pkey', 'aa_alert_deliveries_pkey']);

const PREFILTER_FIELDS = Object.keys(SPEND_ALERT_PREFILTER_COLUMNS) as readonly (keyof SpendAlertPrefilterClause)[];

const identity = (value: unknown) => value;
const alertFrom = (row: Row): SpendAlert => spendAlertFromRow(row as RowAsRead<SpendAlertRowValues>, identity);
const deliveryFrom = (row: Row) => spendAlertDeliveryFromRow(row as RowAsRead<SpendAlertDeliveryRowValues>);

async function clockOf(trx: Transaction<Database>): Promise<number> {
  const { rows } = await sql<{ now: string }>`SELECT ${DB_CLOCK_MS} AS now`.execute(trx);
  return Number(rows[0]!.now);
}

/**
 * What a crossing's advisory lock is taken on: its (budget, scope, window
 * start). Two groups whose text hashes alike only share a lock.
 */
export function crossingLockKey(draft: Pick<SpendAlertDraft, 'budgetId' | 'scope' | 'windowStart'>): string {
  return `tokedex spend alert marks ${draft.budgetId} ${draft.scope.kind} ${draft.scope.id} ${draft.windowStart}`;
}

/** A clause's fields all apply; any clause admits a row; none admits nothing. Fixed identifiers only. */
function prefilterSql(prefilter: SpendAlertPrefilter | undefined): RawBuilder<unknown> {
  if (prefilter === undefined) return sql`TRUE`;
  if (prefilter.length === 0) return sql`FALSE`;
  const clauses = prefilter.map((clause) => {
    const terms = PREFILTER_FIELDS.flatMap((field) => {
      const list = clause[field] as readonly string[] | undefined;
      return list === undefined ? [] : [sql`${sql.ref(`a.${SPEND_ALERT_PREFILTER_COLUMNS[field]}`)} = ANY(${[...list]}::text[])`];
    });
    return terms.length === 0 ? sql`TRUE` : sql`(${sql.join(terms, sql` AND `)})`;
  });
  return sql`(${sql.join(clauses, sql` OR `)})`;
}

/** Newest first, after the cursor's row when there is one. Fixed identifiers only. */
function afterCursor(createdAt: string, id: string, cursor: string | undefined): RawBuilder<unknown> {
  if (cursor === undefined) return sql`TRUE`;
  const after = decodeSpendAlertCursor(cursor);
  return sql`(${sql.ref(createdAt)}, ${sql.ref(id)}) < (${after.createdAt}::bigint, ${after.id})`;
}

export function createPostgresSpendAlertStore(db: Kysely<Database>, options: PostgresSpendAlertStoreOptions): SpendAlertStore {
  const location = `${options.location} spend alerts`;
  let closed = false;
  const unavailable = (cause: unknown) => new SpendAlertStoreUnavailableError(`spend alert store at ${location} is unreachable`, { cause });

  /** First in every public call, before its request is checked, as the reference does. */
  function ensureOpen(): void {
    if (closed) throw new SpendAlertStoreUnavailableError('spend alert store is closed');
  }

  /** A lost connection is reported as the store being unavailable. */
  function call<T>(run: () => Promise<T>): Promise<T> {
    return reachable(run, unavailable);
  }

  async function recordOnce(draft: SpendAlertDraft): Promise<RecordCrossingResult> {
    return db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('lock_timeout', ${CROSSING_LOCK_TIMEOUT}, true), set_config('idle_in_transaction_session_timeout', ${CROSSING_IDLE_TIMEOUT}, true)`.execute(trx);
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${crossingLockKey(draft)}, 0))`.execute(trx);
      // Read after the lock, so every crossing that held it before has committed
      // and is seen; the clock in the same statement, as an aggregate always answers one row.
      const group = sql`budget_id = ${draft.budgetId} AND scope_kind = ${draft.scope.kind} AND scope_id = ${draft.scope.id} AND window_start = ${draft.windowStart}`;
      const { rows } = await sql<{ now: string; marks: { threshold: number; spent: string }[] }>`SELECT ${DB_CLOCK_MS} AS now,
          COALESCE(jsonb_agg(jsonb_build_object('threshold', threshold, 'spent', spent_nano_usd::text) ORDER BY threshold), '[]') AS marks
        FROM aa_alert_marks WHERE ${group}`.execute(trx);
      const at = Number(rows[0]!.now);
      const earlier = rows[0]!.marks.map((mark) => ({ threshold: Number(mark.threshold), spentNanoUsd: Number(mark.spent) }));
      const plan = planSpendAlertCrossing(draft, earlier);
      const marked = [...earlier.map((mark) => mark.threshold), ...plan.fresh].sort((left, right) => left - right);
      if (plan.fresh.length > 0) await trx.insertInto('aa_alert_marks').values(plan.fresh.map((threshold): SpendAlertMarkRowValues => spendAlertMarkRowValues(draft, threshold, at, plan.freshNanoUsd))).execute();
      if (plan.crossed.length === 0) return { marked, seenNanoUsd: plan.seenNanoUsd };
      if (plan.renewed.length > 0) {
        await sql`UPDATE aa_alert_marks SET spent_nano_usd = GREATEST(spent_nano_usd, ${spendAlertSeen(draft)}::bigint)
          WHERE ${group} AND threshold = ANY(${[...plan.renewed]}::smallint[])`.execute(trx);
      }
      const alert = spendAlertOf(draft, { crossed: plan.crossed, createdAt: at });
      await trx.insertInto('aa_alerts').values(spendAlertRowValues(alert)).execute();
      const deliveries = spendAlertDeliveriesAt(draft, alert.threshold).map((delivery) => spendAlertDeliveryRowValues(pendingSpendAlertDelivery(alert, delivery)));
      if (deliveries.length > 0) await trx.insertInto('aa_alert_deliveries').values(deliveries).execute();
      return { alert, marked, seenNanoUsd: plan.seenNanoUsd };
    });
  }

  /** One batch of the give-up sweep, whatever kinds a claimer sends; the rows it ended. */
  async function sweepOnce(giveUpAfterMs: number): Promise<readonly Pick<SpendAlertGiveUp, 'channelId' | 'channelKind' | 'error'>[]> {
    const { rows } = await sql<Row>`WITH clock AS MATERIALIZED (SELECT ${DB_CLOCK_MS} AS now),
      stale AS (
        SELECT d.delivery_id FROM aa_alert_deliveries d CROSS JOIN clock
        WHERE (d.status = 'pending' AND d.created_at <= clock.now - ${giveUpAfterMs}::bigint)
          OR (d.status = 'sending' AND d.next_attempt_at <= clock.now
            AND (d.created_at <= clock.now - ${giveUpAfterMs}::bigint OR d.attempts >= d.max_attempts))
        LIMIT ${SWEEP_BATCH}
        FOR UPDATE OF d SKIP LOCKED
      )
      UPDATE aa_alert_deliveries d SET status = 'failed', claim_owner = NULL, claim_token = NULL,
        last_error = CASE WHEN d.status = 'sending' THEN 'interrupted' ELSE 'expired' END,
        updated_at = clock.now, finished_at = clock.now
      FROM stale CROSS JOIN clock
      WHERE d.delivery_id = stale.delivery_id
      RETURNING d.channel_id, d.channel_kind, d.last_error`.execute(db);
    return rows.map((row) => ({ channelId: String(row['channel_id']), channelKind: String(row['channel_kind']) as SpendAlertChannelKind, error: String(row['last_error']) as SpendAlertGiveUp['error'] }));
  }

  return {
    location,
    async recordCrossing(draft) {
      ensureOpen();
      assertSpendAlertDraft(draft);
      return call(async () => {
        try {
          return await retryingConflicts(() => recordOnce(draft));
        } catch (error) {
          if (sqlState(error) === '23505' && TAKEN_IDS.has(String((error as { constraint?: unknown }).constraint))) {
            throw new TypeError('alertId or a deliveryId is already recorded');
          }
          throw error;
        }
      });
    },
    async marks(windowStarts) {
      ensureOpen();
      assertSpendAlertWindowStarts(windowStarts);
      return call(async () => {
        if (windowStarts.length === 0) return [];
        const { rows } = await sql<Row>`SELECT budget_id, scope_kind, scope_id, window_start, threshold, spent_nano_usd FROM aa_alert_marks
          WHERE window_start = ANY(${[...windowStarts]}::bigint[])
          ORDER BY budget_id, scope_kind, scope_id, window_start, threshold`.execute(db);
        return rows.map((row) => spendAlertMarkFromRow(row as RowAsRead<SpendAlertMarkRowValues>));
      });
    },
    async listAlerts(query) {
      ensureOpen();
      assertSpendAlertListQuery(query);
      return call(async () => {
        const unread = query.unreadOnly === true ? sql`r.read_at IS NULL AND a.created_at >= clock.now - ${query.unreadHorizonMs}::bigint` : sql`TRUE`;
        const { rows } = await sql<Row>`WITH clock AS MATERIALIZED (SELECT ${DB_CLOCK_MS} AS now)
          SELECT a.*, r.read_at, clock.now AS listed_at
          FROM aa_alerts a CROSS JOIN clock
          LEFT JOIN aa_alert_reads r ON r.alert_id = a.alert_id AND r.reader_id = ${query.readerId}
          WHERE ${prefilterSql(query.prefilter)} AND ${unread} AND ${afterCursor('a.created_at', 'a.alert_id', query.cursor)}
          ORDER BY a.created_at DESC, a.alert_id DESC
          LIMIT ${query.limit + 1}`.execute(db);
        const alerts = rows.slice(0, query.limit).map((row) => readerSpendAlert(alertFrom(row), row['read_at'] === null ? null : Number(row['read_at']), Number(row['listed_at']), query.unreadHorizonMs));
        if (rows.length <= query.limit) return { alerts };
        const last = alerts[alerts.length - 1]!;
        return { alerts, nextCursor: encodeSpendAlertCursor({ createdAt: last.createdAt, id: last.alertId }) };
      });
    },
    async getAlerts(query) {
      ensureOpen();
      assertSpendAlertGetQuery(query);
      return call(async () => {
        if (query.alertIds.length === 0) return [];
        const { rows } = await sql<Row>`WITH clock AS MATERIALIZED (SELECT ${DB_CLOCK_MS} AS now)
          SELECT a.*, r.read_at, clock.now AS listed_at
          FROM aa_alerts a CROSS JOIN clock
          LEFT JOIN aa_alert_reads r ON r.alert_id = a.alert_id AND r.reader_id = ${query.readerId}
          WHERE a.alert_id = ANY(${[...new Set(query.alertIds)]}::text[])
          ORDER BY a.created_at DESC, a.alert_id DESC`.execute(db);
        return rows.map((row) => readerSpendAlert(alertFrom(row), row['read_at'] === null ? null : Number(row['read_at']), Number(row['listed_at']), query.unreadHorizonMs));
      });
    },
    async markRead(readerId, alertIds) {
      ensureOpen();
      assertSpendAlertMarkRead(readerId, alertIds);
      return call(async () => {
        if (alertIds.length === 0) return 0;
        // Only alerts that exist are read. One pruned between this statement's
        // read and its insert trips the foreign key; the next attempt no longer
        // sees it, so it reads as unknown, as any other pruned id does.
        const insert = () => sql`WITH clock AS MATERIALIZED (SELECT ${DB_CLOCK_MS} AS now)
          INSERT INTO aa_alert_reads (reader_id, alert_id, read_at)
          SELECT ${readerId}, a.alert_id, clock.now FROM aa_alerts a CROSS JOIN clock
          WHERE a.alert_id = ANY(${[...new Set(alertIds)]}::text[])
          ORDER BY a.alert_id
          ON CONFLICT (reader_id, alert_id) DO NOTHING`.execute(db);
        const result = await retryingConflicts(insert, (error) => sqlState(error) === '23503');
        return Number(result.numAffectedRows ?? 0n);
      });
    },
    async claimDeliveries(request) {
      ensureOpen();
      assertSpendAlertClaimRequest(request);
      return call(async () => {
        // Read first, outside any transaction: an idle outbox costs a poll one read and no write.
        const { rows: probed } = await sql<{ stale: boolean; due: boolean }>`WITH clock AS MATERIALIZED (SELECT ${DB_CLOCK_MS} AS now)
          SELECT EXISTS (
              SELECT 1 FROM aa_alert_deliveries d WHERE d.status IN ('pending', 'sending')
                AND ((d.status = 'pending' AND d.created_at <= clock.now - ${request.giveUpAfterMs}::bigint)
                  OR (d.status = 'sending' AND d.next_attempt_at <= clock.now
                    AND (d.created_at <= clock.now - ${request.giveUpAfterMs}::bigint OR d.attempts >= d.max_attempts)))
            ) AS stale,
            EXISTS (
              SELECT 1 FROM aa_alert_deliveries d WHERE d.status IN ('pending', 'sending')
                AND d.next_attempt_at <= clock.now AND d.channel_kind = ANY(${[...request.kinds]}::text[])
            ) AS due
          FROM clock`.execute(db);
        const { stale, due } = probed[0]!;
        const ended: Pick<SpendAlertGiveUp, 'channelId' | 'channelKind' | 'error'>[] = [];
        for (let round = 0; stale && round < SWEEP_ROUNDS; round += 1) {
          const batch = await sweepOnce(request.giveUpAfterMs);
          ended.push(...batch);
          if (batch.length < SWEEP_BATCH) break;
        }
        const gaveUp = spendAlertGiveUps(ended);
        if (!due) return { claimed: [], gaveUp };
        const claimed = await retryingConflicts(() => db.transaction().execute(async (trx): Promise<ClaimedSpendAlertDelivery[]> => {
          const at = await clockOf(trx);
          const claimable = sql`d.status IN ('pending', 'sending') AND d.next_attempt_at <= ${at} AND d.attempts < d.max_attempts
            AND d.created_at > ${at - request.giveUpAfterMs} AND d.channel_kind = ANY(${[...request.kinds]}::text[])`;
          // The rank is taken before the lock (Postgres locks no rows of a query
          // that ranks them), and each row is judged again as it is locked.
          const { rows } = await sql<Row>`WITH ranked AS (
              SELECT d.delivery_id, d.channel_id, ROW_NUMBER() OVER (PARTITION BY d.channel_id ORDER BY d.next_attempt_at, d.delivery_id) AS channel_rank
              FROM aa_alert_deliveries d WHERE ${claimable}
            ),
            picked AS (
              SELECT d.delivery_id, d.next_attempt_at AS due_at FROM aa_alert_deliveries d
              WHERE d.delivery_id IN (
                  SELECT delivery_id FROM ranked
                  WHERE channel_rank + COALESCE((${JSON.stringify(request.heldPerChannel ?? {})}::jsonb ->> channel_id)::integer, 0) <= ${request.perChannelLimit}
                ) AND ${claimable}
              ORDER BY d.next_attempt_at, d.delivery_id
              LIMIT ${request.limit}
              FOR UPDATE OF d SKIP LOCKED
            )
            UPDATE aa_alert_deliveries d SET status = 'sending', attempts = d.attempts + 1, claim_owner = ${request.owner},
              claim_token = gen_random_uuid()::text, next_attempt_at = ${at + request.leaseMs}, updated_at = ${at}
            FROM picked WHERE d.delivery_id = picked.delivery_id
            RETURNING d.*, picked.due_at`.execute(trx);
          if (rows.length === 0) return [];
          const ordered = rows.sort((left, right) => Number(left['due_at']) - Number(right['due_at']) || (String(left['delivery_id']) < String(right['delivery_id']) ? -1 : 1));
          const alertIds = [...new Set(ordered.map((row) => String(row['alert_id'])))];
          const { rows: alertRows } = await sql<Row>`SELECT * FROM aa_alerts WHERE alert_id = ANY(${alertIds}::text[])`.execute(trx);
          const alerts = new Map(alertRows.map((row) => [String(row['alert_id']), alertFrom(row)]));
          return ordered.map((row) => ({ delivery: deliveryFrom(row), alert: alerts.get(String(row['alert_id']))!, token: String(row['claim_token']) }));
        }));
        return { claimed, gaveUp };
      });
    },
    async completeDelivery(claim, outcome) {
      ensureOpen();
      assertSpendAlertCompletion(claim, outcome);
      return call(() => retryingConflicts(() => db.transaction().execute(async (trx) => {
        const { rows } = await sql<Row>`SELECT * FROM aa_alert_deliveries
          WHERE delivery_id = ${claim.deliveryId} AND claim_token = ${claim.token} AND status = 'sending'
          FOR UPDATE`.execute(trx);
        if (rows[0] === undefined) return false;
        const next = completeSpendAlertDelivery(deliveryFrom(rows[0]), outcome, await clockOf(trx));
        await sql`UPDATE aa_alert_deliveries SET status = ${next.status}, attempts = ${next.attempts}, claim_owner = NULL, claim_token = NULL,
            updated_at = ${next.updatedAt}, next_attempt_at = ${next.nextAttemptAt}, finished_at = ${next.finishedAt},
            last_error = ${next.lastError}, last_status = ${next.lastStatus}
          WHERE delivery_id = ${claim.deliveryId}`.execute(trx);
        return true;
      })));
    },
    async listDeliveries(query) {
      ensureOpen();
      assertSpendAlertDeliveryQuery(query);
      return call(async () => {
        const { rows } = await sql<Row>`SELECT * FROM aa_alert_deliveries d
          WHERE ${query.alertId === undefined ? sql`TRUE` : sql`d.alert_id = ${query.alertId}`}
            AND ${query.channelId === undefined ? sql`TRUE` : sql`d.channel_id = ${query.channelId}`}
            AND ${afterCursor('d.created_at', 'd.delivery_id', query.cursor)}
          ORDER BY d.created_at DESC, d.delivery_id DESC
          LIMIT ${query.limit + 1}`.execute(db);
        const deliveries = rows.slice(0, query.limit).map(deliveryFrom);
        if (rows.length <= query.limit) return { deliveries };
        const last = deliveries[deliveries.length - 1]!;
        return { deliveries, nextCursor: encodeSpendAlertCursor({ createdAt: last.createdAt, id: last.deliveryId }) };
      });
    },
    async meta() {
      ensureOpen();
      return call(async () => {
        const read = () => sql<{ installed_at: string }>`SELECT installed_at FROM aa_alert_meta WHERE id = 1`.execute(db);
        let { rows } = await read();
        // Written by the migration; one emptied since starts again from now,
        // which only narrows which ended windows are judged.
        if (rows[0] === undefined) {
          await insertInstalledAt(db);
          ({ rows } = await read());
        }
        return { installedAt: Number(rows[0]!.installed_at) };
      });
    },
    async prune(request) {
      ensureOpen();
      assertSpendAlertPruneRequest(request);
      // Each kind is its own statement and batch, and rows another replica's
      // prune holds are skipped rather than waited on. An alert's deliveries
      // and read state go with it.
      const steps = [
        sql`DELETE FROM aa_alerts WHERE alert_id IN (SELECT alert_id FROM aa_alerts WHERE created_at < ${request.alertsCreatedBefore}
          ORDER BY created_at LIMIT ${request.limit} FOR UPDATE SKIP LOCKED)`,
        sql`DELETE FROM aa_alert_marks WHERE (budget_id, scope_kind, scope_id, window_start, threshold) IN (
          SELECT budget_id, scope_kind, scope_id, window_start, threshold FROM aa_alert_marks
          WHERE window_end IS NOT NULL AND window_end < ${request.marksWindowEndedBefore} LIMIT ${request.limit} FOR UPDATE SKIP LOCKED)`,
        sql`DELETE FROM aa_alert_marks WHERE (budget_id, scope_kind, scope_id, window_start, threshold) IN (
          SELECT budget_id, scope_kind, scope_id, window_start, threshold FROM aa_alert_marks
          WHERE window_end IS NULL AND created_at < ${request.orphanedMarksCreatedBefore} AND NOT (budget_id = ANY(${[...request.liveBudgetIds]}::text[]))
          LIMIT ${request.limit} FOR UPDATE SKIP LOCKED)`,
      ];
      let removed = 0;
      for (const statement of steps) {
        removed += await call(async () => Number((await statement.execute(db)).numAffectedRows ?? 0n));
        // Closed between statements: shutting down, not a failed prune.
        if (closed) break;
      }
      return removed;
    },
    async close() {
      // The database handle belongs to the composition root, which drains it.
      closed = true;
    },
  };
}
