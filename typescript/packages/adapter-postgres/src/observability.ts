// The observability stores on Postgres: the write store the drain feeds and
// the read model the API queries. The schema is the embedded SQLite one
// collapsed to its final shape; the queries keep the same semantics (trace
// upsert rules, keyset order, whole-scope summaries, capture gating) so the
// ports conformance run holds this backend to the in-memory reference.

import { sql, type Kysely, type RawBuilder, type SelectQueryBuilder } from 'kysely';
import type {
  RequestSummary,
  SpanDetail,
  TokenTotals,
  TraceDetail,
  TraceEventDetail,
  TraceSummary,
  UsageGroupBy,
  UsageRollupRow,
} from '@tokedex/gateway-dashboard/observability';
import {
  GROUP_ALL,
  GROUP_UNASSIGNED,
  GROUP_UNATTRIBUTED,
  UNPRICED_CALLS_SQL,
  assertSpanCosts,
  assertStoredCallShape,
  callRowFromSpanRow,
  coverageFromRow,
  nullableNumberColumn,
  numberColumn,
  parseJsonColumn,
  responseTimeMs,
  spanRowFromCall,
  errorCauseFromRow,
  traceRowFromCall,
  tagsColumn,
  tokenTotalsFromRow,
  unpricedCallsFromRow,
  type ObservabilityAttributionReadModel,
  type ObservabilityReadModel,
  type ObservabilityWriteStore,
  type RetentionBounds,
  type StoreStats,
  type StoredCall,
  type TraceFilters,
  type UsageSeriesInterval,
} from '@tokedex/ports';
import type { Database, SpanTable, TraceTable } from './schema.js';

const TOKEN_SUMS = sql`sum(input_tokens) as input_tokens, sum(output_tokens) as output_tokens, sum(total_tokens) as total_tokens, sum(cached_input_tokens) as cached_input_tokens, sum(cache_creation_input_tokens) as cache_creation_input_tokens, sum(reasoning_output_tokens) as reasoning_output_tokens, sum(cost_usd) as cost_usd`;

function like(value: string): string {
  return `%${value.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

type TraceQuery = SelectQueryBuilder<Database, 'aa_traces', object>;

// The fields of a trace that follow the spans it holds: its status, times and
// project. Each write settles them, so a span that is replaced or moves to
// another trace leaves nothing of its own behind; a scoped read checks a
// session's row against them, so one some other writer left stale is not
// listed (see TraceFilters).
const FROM_SPANS = {
  status: sql<string>`CASE WHEN EXISTS (SELECT 1 FROM aa_spans s WHERE s.trace_id = aa_traces.id AND s.status = 'error') THEN 'error' ELSE 'ok' END`,
  started_at: sql<string>`(SELECT MIN(s.started_at) FROM aa_spans s WHERE s.trace_id = aa_traces.id)`,
  ended_at: sql<string | null>`(SELECT MAX(s.ended_at) FROM aa_spans s WHERE s.trace_id = aa_traces.id)`,
  project_id: sql<string | null>`(SELECT s.project_id FROM aa_spans s WHERE s.trace_id = aa_traces.id AND s.project_id IS NOT NULL ORDER BY s.started_at, s.id LIMIT 1)`,
  project_name: sql<string | null>`(SELECT s.project_name FROM aa_spans s WHERE s.trace_id = aa_traces.id AND s.project_name IS NOT NULL ORDER BY s.started_at, s.id LIMIT 1)`,
};
const TRACE_FIELDS_AGREE = sql<boolean>`(aa_traces.status = ${FROM_SPANS.status} AND aa_traces.started_at IS NOT DISTINCT FROM ${FROM_SPANS.started_at} AND aa_traces.ended_at IS NOT DISTINCT FROM ${FROM_SPANS.ended_at} AND aa_traces.project_id IS NOT DISTINCT FROM ${FROM_SPANS.project_id} AND aa_traces.project_name IS NOT DISTINCT FROM ${FROM_SPANS.project_name})`;
type SpanQuery = SelectQueryBuilder<Database, 'aa_spans', object>;

// Filters expressed against the traces table: provider and model match any
// span in the trace, tag any of the trace's tags, search a case-insensitive
// substring over identity fields and any span's provider or model.
function applyTraceFilters(query: TraceQuery, filters: TraceFilters): TraceQuery {
  let q = query;
  if (filters.since !== null) q = q.where('aa_traces.started_at', '>=', filters.since);
  if (filters.until !== null) q = q.where('aa_traces.started_at', '<=', filters.until);
  if (filters.status !== null) q = q.where('aa_traces.status', '=', filters.status);
  if (filters.agent !== null) q = q.where('aa_traces.agent_name', '=', filters.agent);
  if (filters.project !== null) q = q.where('aa_traces.project_id', '=', filters.project);
  if (filters.provider !== null) {
    const provider = filters.provider;
    q = q.where((eb) => eb.exists(eb.selectFrom('aa_spans').select('id').whereRef('aa_spans.trace_id', '=', 'aa_traces.id').where('aa_spans.provider', '=', provider)));
  }
  if (filters.model !== null) {
    const model = filters.model;
    q = q.where((eb) => eb.exists(eb.selectFrom('aa_spans').select('id').whereRef('aa_spans.trace_id', '=', 'aa_traces.id').where((span) => span.or([span('aa_spans.model', '=', model), span('aa_spans.requested_model', '=', model)]))));
  }
  if (filters.tag !== null) q = q.where(sql<boolean>`aa_traces.tags_json ? ${filters.tag}`);
  if (filters.requestId != null) {
    const requestId = filters.requestId;
    q = q.where((eb) => eb.exists(eb.selectFrom('aa_spans').select('id').whereRef('aa_spans.trace_id', '=', 'aa_traces.id').where('aa_spans.id', '=', requestId)));
  }
  // One principal's calls only, and a row that agrees with them (see
  // TraceFilters), whoever wrote them.
  if (filters.sessions === 'sourced') q = q.where(sql<boolean>`(aa_traces.session_source IS NOT NULL AND aa_traces.session_principal IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aa_spans s WHERE s.trace_id = aa_traces.id AND (COALESCE(s.key_id, '') || '|' || COALESCE(s.user_id, '') || '|' || COALESCE(s.workspace_id, '')) IS DISTINCT FROM aa_traces.session_principal) AND ${TRACE_FIELDS_AGREE})`);
  if (filters.sessions === 'grouped') q = q.where(sql<boolean>`(aa_traces.session_source IS NOT NULL OR (SELECT COUNT(*) FROM aa_spans s WHERE s.trace_id = aa_traces.id) > 1)`);
  if (filters.search !== null) {
    const pattern = like(filters.search);
    q = q.where(
      sql<boolean>`(aa_traces.id ILIKE ${pattern} ESCAPE '\\' OR aa_traces.client_trajectory_id ILIKE ${pattern} ESCAPE '\\' OR aa_traces.title ILIKE ${pattern} ESCAPE '\\' OR aa_traces.agent_name ILIKE ${pattern} ESCAPE '\\' OR aa_traces.project_id ILIKE ${pattern} ESCAPE '\\' OR aa_traces.project_name ILIKE ${pattern} ESCAPE '\\' OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(aa_traces.tags_json) t WHERE t ILIKE ${pattern} ESCAPE '\\') OR EXISTS (SELECT 1 FROM aa_spans s WHERE s.trace_id = aa_traces.id AND (s.provider ILIKE ${pattern} ESCAPE '\\' OR s.model ILIKE ${pattern} ESCAPE '\\')))`
    );
  }
  // A trace matches when one of its spans carries the attribution.
  const attribution = attributionPredicate(filters, 's');
  if (attribution !== null) q = q.where(sql<boolean>`EXISTS (SELECT 1 FROM aa_spans s WHERE s.trace_id = aa_traces.id AND ${attribution})`);
  return q;
}

function applySpanFilters(query: SpanQuery, filters: TraceFilters): SpanQuery {
  let q = query;
  if (filters.since !== null) q = q.where('aa_spans.started_at', '>=', filters.since);
  if (filters.until !== null) q = q.where('aa_spans.started_at', '<=', filters.until);
  if (filters.status !== null) q = q.where('aa_spans.status', '=', filters.status);
  if (filters.agent !== null) q = q.where('aa_spans.agent_name', '=', filters.agent);
  if (filters.project !== null) q = q.where('aa_spans.project_id', '=', filters.project);
  if (filters.provider !== null) q = q.where('aa_spans.provider', '=', filters.provider);
  if (filters.model !== null) q = q.where((eb) => eb.or([eb('aa_spans.model', '=', filters.model), eb('aa_spans.requested_model', '=', filters.model)]));
  if (filters.tag !== null) q = q.where(sql<boolean>`aa_spans.tags_json ? ${filters.tag}`);
  if (filters.requestId != null) q = q.where('aa_spans.id', '=', filters.requestId);
  if (filters.search !== null) {
    const pattern = like(filters.search);
    q = q.where(
      sql<boolean>`(aa_spans.trace_id ILIKE ${pattern} ESCAPE '\\' OR aa_spans.model ILIKE ${pattern} ESCAPE '\\' OR aa_spans.agent_name ILIKE ${pattern} ESCAPE '\\' OR aa_spans.provider ILIKE ${pattern} ESCAPE '\\' OR aa_spans.project_id ILIKE ${pattern} ESCAPE '\\' OR aa_spans.project_name ILIKE ${pattern} ESCAPE '\\' OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(aa_spans.tags_json) t WHERE t ILIKE ${pattern} ESCAPE '\\'))`
    );
  }
  const attribution = attributionPredicate(filters, 'aa_spans');
  if (attribution !== null) q = q.where(attribution);
  return q;
}

// The attribution filters against one span. A scope reaches a span whose key,
// user or workspace is in its lists, so a scope with every list empty reaches
// nothing rather than everything.
function attributionPredicate(filters: TraceFilters, span: 'aa_spans' | 's'): RawBuilder<boolean> | null {
  const column = (name: string) => sql.ref(`${span}.${name}`);
  const clauses: RawBuilder<unknown>[] = [];
  for (const [name, value] of [['key_id', filters.keyId], ['user_id', filters.userId], ['workspace_id', filters.workspaceId]] as const) {
    if (value !== undefined && value !== null) clauses.push(sql`${column(name)} = ${value}`);
  }
  const scope = filters.scope ?? null;
  if (scope !== null) {
    const reach = ([['key_id', scope.keyIds], ['user_id', scope.userIds], ['workspace_id', scope.workspaceIds]] as const)
      .filter(([, ids]) => ids.length > 0)
      .map(([name, ids]) => sql`${column(name)} IN (${sql.join(ids)})`);
    clauses.push(reach.length === 0 ? sql`FALSE` : sql`(${sql.join(reach, sql` OR `)})`);
  }
  return clauses.length === 0 ? null : sql<boolean>`${sql.join(clauses, sql` AND `)}`;
}

interface TraceAgg {
  readonly callCount: number;
  readonly providers: ReadonlyArray<string>;
  readonly toolCalls: number;
  readonly errors: number;
  readonly totals: TokenTotals;
}

async function aggregateSpans(db: Kysely<Database>, traceIds: ReadonlyArray<string>): Promise<Map<string, TraceAgg>> {
  const out = new Map<string, TraceAgg>();
  if (traceIds.length === 0) return out;
  const rows = await sql<Record<string, unknown>>`SELECT trace_id, COUNT(*) AS call_count, string_agg(DISTINCT provider, ',') AS providers, SUM(tool_calls) AS tool_calls, SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errors, ${TOKEN_SUMS} FROM aa_spans WHERE trace_id IN (${sql.join(traceIds)}) GROUP BY trace_id`.execute(db);
  for (const row of rows.rows) {
    const providersRaw = typeof row['providers'] === 'string' ? row['providers'] : '';
    out.set(String(row['trace_id']), {
      callCount: numberColumn(row['call_count']),
      providers: providersRaw === '' ? [] : [...new Set(providersRaw.split(','))].sort(),
      toolCalls: numberColumn(row['tool_calls']),
      errors: numberColumn(row['errors']),
      totals: tokenTotalsFromRow(row),
    });
  }
  return out;
}

function toTraceSummary(row: TraceTable, agg: TraceAgg | undefined): TraceSummary {
  const totals = agg?.totals ?? tokenTotalsFromRow({});
  return {
    ...totals,
    id: row.id,
    traceId: row.otel_trace_id,
    title: row.title,
    status: row.status,
    agentName: row.agent_name,
    projectId: row.project_id,
    projectName: row.project_name,
    endpoint: row.endpoint,
    providers: agg?.providers ?? [],
    keyHash: row.key_hash,
    keyLabel: row.key_label,
    tags: tagsColumn(row.tags_json),
    startedAt: row.started_at,
    endedAt: row.ended_at,
    responseTimeMs: responseTimeMs(row.started_at, row.ended_at),
    callCount: agg?.callCount ?? 0,
    toolCalls: agg?.toolCalls ?? 0,
    errors: agg?.errors ?? 0,
    ...(row.session_source === null ? {} : { sessionSource: row.session_source }),
    ...(row.client_trajectory_id === null ? {} : { clientTrajectoryId: row.client_trajectory_id }),
  };
}

function toSpanDetail(row: SpanTable, serverCapture: boolean): SpanDetail {
  const kind: string = row.kind;
  if (kind !== 'provider_call' && kind !== 'gateway_request_outcome') throw new Error('invalid stored observability span kind');
  const rowCapture = row.capture_text === 1;
  const gate = serverCapture && rowCapture;
  const error =
    row.status === 'error'
      ? {
          httpStatus: row.error_http_status === null ? null : numberColumn(row.error_http_status),
          code: row.error_code,
          type: row.error_type,
          retryable: row.error_retryable === null ? null : row.error_retryable === 1,
          ...(gate && row.error_message !== null ? { message: row.error_message } : {}),
          ...errorCauseFromRow(row),
        }
      : null;
  return {
    ...tokenTotalsFromRow(row as unknown as Record<string, unknown>),
    id: row.id,
    trajectoryId: row.trace_id,
    ...(kind === 'provider_call' ? {} : { kind: 'gateway_request_outcome' as const }),
    provider: row.provider,
    model: row.model,
    ...(row.requested_model === null ? {} : { requestedModel: row.requested_model }),
    agentName: row.agent_name,
    endpoint: row.endpoint,
    status: row.status,
    keyHash: row.key_hash,
    keyLabel: row.key_label,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    durationMs: row.duration_ms === null ? null : numberColumn(row.duration_ms),
    finishReason: row.finish_reason,
    reportedUsage: {
      inputTokens: nullableNumberColumn(row.input_tokens),
      outputTokens: nullableNumberColumn(row.output_tokens),
      totalTokens: nullableNumberColumn(row.total_tokens),
      cachedInputTokens: nullableNumberColumn(row.cached_input_tokens),
      cacheCreationInputTokens: nullableNumberColumn(row.cache_creation_input_tokens),
      reasoningOutputTokens: nullableNumberColumn(row.reasoning_output_tokens),
      costUsd: nullableNumberColumn(row.cost_usd),
    },
    tags: tagsColumn(row.tags_json),
    requestSummary: row.request_shape_json === null ? null : (parseJsonColumn(row.request_shape_json) as RequestSummary),
    error,
    captureText: rowCapture,
    ...(row.tool_call_names_json === null ? {} : { toolCallNames: tagsColumn(row.tool_call_names_json) }),
    ...(gate && row.request_json !== null ? { request: parseJsonColumn(row.request_json) } : {}),
    ...(gate && row.response_json !== null ? { response: parseJsonColumn(row.response_json) } : {}),
  };
}

export function createPostgresObservabilityWriteStore(db: Kysely<Database>): ObservabilityWriteStore {
  let lastPrunedAt: string | null = null;

  // Postgres binds one parameter per list element and refuses a statement
  // with more than 65,535 of them, so a large retention pass deletes in
  // chunks; each chunk is its own statement inside the caller's transaction.
  const DELETE_CHUNK = 1_000;
  async function deleteTraces(trx: Kysely<Database>, ids: ReadonlyArray<string>): Promise<number> {
    for (let start = 0; start < ids.length; start += DELETE_CHUNK) {
      const chunk = ids.slice(start, start + DELETE_CHUNK);
      await trx.deleteFrom('aa_trace_events').where('trace_id', 'in', chunk).execute();
      await trx.deleteFrom('aa_spans').where('trace_id', 'in', chunk).execute();
      await trx.deleteFrom('aa_traces').where('id', 'in', chunk).execute();
    }
    return ids.length;
  }

  // On-disk size, for the status report: heap, indexes and TOAST.
  async function storageBytes(): Promise<number> {
    const row = await sql<{ bytes: string | number }>`SELECT pg_total_relation_size('aa_traces') + pg_total_relation_size('aa_spans') + pg_total_relation_size('aa_trace_events') AS bytes`.execute(db);
    return numberColumn(row.rows[0]?.bytes);
  }

  // Bytes held by live rows, for the byte budget: the on-disk size does not
  // shrink when rows are deleted (plain VACUUM only returns trailing pages),
  // so a budget loop driven by it would delete until nothing is left.
  async function liveBytes(): Promise<number> {
    const row = await sql<{ bytes: string | number }>`SELECT
      (SELECT COALESCE(SUM(pg_column_size(t.*)), 0) FROM aa_traces t)
      + (SELECT COALESCE(SUM(pg_column_size(s.*)), 0) FROM aa_spans s)
      + (SELECT COALESCE(SUM(pg_column_size(e.*)), 0) FROM aa_trace_events e) AS bytes`.execute(db);
    return numberColumn(row.rows[0]?.bytes);
  }

  return {
    async fillCosts(costs) {
      assertSpanCosts(costs);
      let changed = 0;
      for (let start = 0; start < costs.length; start += DELETE_CHUNK) {
        const values = sql.join(costs.slice(start, start + DELETE_CHUNK).map((cost) => sql`(${cost.requestId}, ${cost.costUsd}::double precision)`));
        const result = await sql`UPDATE aa_spans AS s SET cost_usd = v.cost
          FROM (VALUES ${values}) AS v(id, cost)
          WHERE s.id = v.id AND s.kind = 'provider_call' AND s.total_tokens IS NOT NULL AND s.cost_usd IS NULL`.execute(db);
        changed += Number(result.numAffectedRows ?? 0n);
      }
      return changed;
    },
    async recordBatch(calls) {
      if (calls.length === 0) return;
      for (const call of calls) assertStoredCallShape(call);
      await db.transaction().execute(async (trx) => {
        for (const call of calls) {
          // A trace's session fields are set only when it is created (see TraceSummary).
          await trx
            .insertInto('aa_traces')
            .values(traceRowFromCall(call))
            .onConflict((conflict) =>
              conflict.column('id').doUpdateSet({
                otel_trace_id: sql`COALESCE(aa_traces.otel_trace_id, excluded.otel_trace_id)`,
                project_id: sql`COALESCE(aa_traces.project_id, excluded.project_id)`,
                project_name: sql`COALESCE(aa_traces.project_name, excluded.project_name)`,
                started_at: sql`LEAST(aa_traces.started_at, excluded.started_at)`,
                ended_at: sql`CASE WHEN aa_traces.ended_at IS NULL THEN excluded.ended_at WHEN excluded.ended_at IS NULL THEN aa_traces.ended_at ELSE GREATEST(aa_traces.ended_at, excluded.ended_at) END`,
                status: sql`CASE WHEN excluded.status = 'error' THEN 'error' ELSE aa_traces.status END`,
                capture_text: sql`CASE WHEN excluded.capture_text = 1 THEN 1 ELSE aa_traces.capture_text END`,
              })
            )
            .execute();
          const previous = await trx.selectFrom('aa_spans').select('trace_id').where('id', '=', call.requestId).executeTakeFirst();
          const span = spanRowFromCall(call);
          const { id: _id, ...spanUpdate } = span;
          await trx
            .insertInto('aa_spans')
            .values(span)
            .onConflict((conflict) => conflict.column('id').doUpdateSet(spanUpdate))
            .execute();
          await trx.deleteFrom('aa_trace_events').where('span_id', '=', call.requestId).execute();
          if (call.events.length > 0) {
            await trx
              .insertInto('aa_trace_events')
              .values(call.events.map((event) => ({ span_id: call.requestId, trace_id: call.trajectoryId, at: event.at, stage: event.stage, provider: event.provider, model: event.model, data_json: event.dataJson })))
              .execute();
          }
          // The trace's status, times and project follow the spans it now
          // holds, so a failover's recovered attempt, which replaces the failed
          // one, clears the error, and a span that moves out leaves none of its own.
          for (const traceId of new Set([call.trajectoryId, ...(previous === undefined ? [] : [previous.trace_id])])) {
            await trx.updateTable('aa_traces').set({ status: FROM_SPANS.status }).where('id', '=', traceId).execute();
            await trx
              .updateTable('aa_traces')
              .set({ started_at: FROM_SPANS.started_at, ended_at: FROM_SPANS.ended_at, project_id: FROM_SPANS.project_id, project_name: FROM_SPANS.project_name })
              .where('id', '=', traceId)
              .where(sql<boolean>`EXISTS (SELECT 1 FROM aa_spans s WHERE s.trace_id = aa_traces.id)`)
              .execute();
          }
        }
      });
    },
    async stats(): Promise<StoreStats> {
      const traceAgg = await db
        .selectFrom('aa_traces')
        .select((eb) => [eb.fn.countAll().as('n'), eb.fn.min('started_at').as('oldest'), eb.fn.max('started_at').as('newest')])
        .executeTakeFirstOrThrow();
      const spanAgg = await db.selectFrom('aa_spans').select((eb) => eb.fn.countAll().as('n')).executeTakeFirstOrThrow();
      return {
        traces: numberColumn(traceAgg.n),
        spans: numberColumn(spanAgg.n),
        oldestStartedAt: traceAgg.oldest ?? null,
        newestStartedAt: traceAgg.newest ?? null,
        storageBytes: await storageBytes(),
        lastPrunedAt,
      };
    },
    async prune(now: Date, bounds: RetentionBounds): Promise<number> {
      let deleted = 0;
      if (bounds.maxAgeSeconds !== null && bounds.maxAgeSeconds > 0) {
        const cutoff = new Date(now.getTime() - bounds.maxAgeSeconds * 1000).toISOString();
        const ids = (await db.selectFrom('aa_traces').select('id').where('started_at', '<', cutoff).execute()).map((row) => row.id);
        deleted += await db.transaction().execute((trx) => deleteTraces(trx, ids));
      }
      if (bounds.maxTraces !== null && bounds.maxTraces >= 0) {
        const ids = (await db.selectFrom('aa_traces').select('id').orderBy('started_at', 'desc').orderBy('id', 'desc').offset(bounds.maxTraces).limit(1_000_000).execute()).map((row) => row.id);
        deleted += await db.transaction().execute((trx) => deleteTraces(trx, ids));
      }
      if (bounds.maxBytes !== null && bounds.maxBytes > 0) {
        let trimmed = false;
        for (let guard = 0; guard < 10_000; guard += 1) {
          if ((await liveBytes()) <= bounds.maxBytes) break;
          const remaining = numberColumn((await db.selectFrom('aa_traces').select((eb) => eb.fn.countAll().as('n')).executeTakeFirstOrThrow()).n);
          if (remaining <= 1) break;
          const ids = (await db.selectFrom('aa_traces').select('id').orderBy('started_at', 'asc').orderBy('id', 'asc').limit(Math.max(1, Math.ceil(remaining / 10))).execute()).map((row) => row.id);
          const removed = await db.transaction().execute((trx) => deleteTraces(trx, ids));
          if (removed === 0) break;
          deleted += removed;
          trimmed = true;
        }
        // Give the space back to the table once, after the loop: the loop's
        // own decision no longer depends on the file size.
        if (trimmed) await sql`VACUUM (ANALYZE) aa_spans`.execute(db).catch(() => undefined);
      }
      lastPrunedAt = now.toISOString();
      return deleted;
    },
    close() {
      // The pool belongs to the database handle.
    },
  };
}

// The group key of a span. An outcome has no provider or model, so a series
// (which counts refusals) files it under `unknown`; the rollup reads provider
// calls only. `key` prefers the attributed key id, which a span recorded
// without user management never carries, so its grouping is the label-or-hash
// one it always was. `user` and `workspace` name an attributed span without
// one `__unassigned__`, and a span recorded without attribution
// `__unattributed__`; they compare by code point, as every other backend
// does, where the older groups keep the database collation they have always
// sorted by.
const GROUP_EXPR: Readonly<Record<UsageGroupBy, RawBuilder<unknown>>> = {
  agent: sql`COALESCE(NULLIF(aa_spans.agent_name, ''), 'unknown')`,
  model: sql`COALESCE(aa_spans.model, 'unknown')`,
  provider: sql`COALESCE(aa_spans.provider, 'unknown')`,
  key: sql`COALESCE(NULLIF(aa_spans.key_id, ''), NULLIF(aa_spans.key_label, ''), NULLIF(aa_spans.key_hash, ''), 'unknown')`,
  tag: sql`tag.value`,
  project: sql`COALESCE(NULLIF(aa_spans.project_id, ''), 'unknown')`,
  user: attributionGroup('user_id'),
  workspace: attributionGroup('workspace_id'),
};

function attributionGroup(name: 'user_id' | 'workspace_id'): RawBuilder<unknown> {
  const column = sql.ref(`aa_spans.${name}`);
  return sql`(CASE WHEN ${column} IS NOT NULL AND ${column} <> '' THEN ${column} WHEN aa_spans.principal_kind IS NOT NULL THEN ${sql.lit(GROUP_UNASSIGNED)} ELSE ${sql.lit(GROUP_UNATTRIBUTED)} END) COLLATE "C"`;
}

function groupSource(groupBy: UsageGroupBy | null): RawBuilder<unknown> {
  return groupBy === 'tag' ? sql`aa_spans, jsonb_array_elements_text(aa_spans.tags_json) AS tag(value)` : sql`aa_spans`;
}

// Coverage counts provider calls only; a refusal is `rejected`, and its null
// usage leaves the token sums unchanged.
const COVERAGE_SUMS = sql`SUM(CASE WHEN aa_spans.kind = 'provider_call' THEN 1 ELSE 0 END) AS calls, SUM(CASE WHEN aa_spans.kind = 'provider_call' AND aa_spans.total_tokens IS NOT NULL THEN 1 ELSE 0 END) AS usage_reported, SUM(CASE WHEN aa_spans.kind = 'provider_call' AND aa_spans.cost_usd IS NOT NULL THEN 1 ELSE 0 END) AS cost_reported, SUM(CASE WHEN aa_spans.kind = 'provider_call' AND aa_spans.status = 'error' THEN 1 ELSE 0 END) AS errored`;

// UTC buckets by ISO-string prefix, exactly as the ports' `seriesBucket`.
const SERIES_BUCKET: Readonly<Record<UsageSeriesInterval, RawBuilder<unknown>>> = {
  minute: sql`substring(aa_spans.started_at from 1 for 16) || ':00.000Z'`,
  hour: sql`substring(aa_spans.started_at from 1 for 13) || ':00:00.000Z'`,
  day: sql`substring(aa_spans.started_at from 1 for 10) || 'T00:00:00.000Z'`,
};

export function createPostgresObservabilityReadModel(db: Kysely<Database>): ObservabilityReadModel & ObservabilityAttributionReadModel {
  return {
    async listTraces(query) {
      let base = applyTraceFilters(db.selectFrom('aa_traces'), query.filters);
      if (query.after !== null) {
        const { startedAt, id } = query.after;
        base = base.where((eb) => eb.or([eb('aa_traces.started_at', '<', startedAt), eb.and([eb('aa_traces.started_at', '=', startedAt), eb('aa_traces.id', '<', id)])]));
      }
      const rows = (await base.selectAll().orderBy('aa_traces.started_at', 'desc').orderBy('aa_traces.id', 'desc').limit(query.limit + 1).execute()) as TraceTable[];
      const hasMore = rows.length > query.limit;
      const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
      // The page's span aggregate, the trace aggregate and the token sums
      // are independent reads over the same filtered set.
      const scope = applyTraceFilters(db.selectFrom('aa_traces'), query.filters);
      const [agg, traceAgg, sums] = await Promise.all([
        aggregateSpans(db, pageRows.map((row) => row.id)),
        scope
          .select((eb) => [eb.fn.countAll().as('trajectories'), sql<number>`COALESCE(SUM(CASE WHEN aa_traces.status = 'error' THEN 1 ELSE 0 END), 0)`.as('error_trajectories')])
          .executeTakeFirstOrThrow() as Promise<Record<string, unknown>>,
        // The token sums need their own select shape, so they run as raw SQL.
        sql<Record<string, unknown>>`SELECT COUNT(*) AS spans, ${TOKEN_SUMS}, ${sql.raw(UNPRICED_CALLS_SQL)} FROM aa_spans WHERE trace_id IN (${scope.select('aa_traces.id')})`.execute(db).then((result) => result.rows[0] ?? {}),
      ]);
      return {
        data: pageRows.map((row) => toTraceSummary(row, agg.get(row.id))),
        hasMore,
        summary: {
          ...tokenTotalsFromRow(sums),
          trajectories: numberColumn(traceAgg['trajectories']),
          errorTrajectories: numberColumn(traceAgg['error_trajectories']),
          spans: numberColumn(sums['spans']),
          unpricedCalls: unpricedCallsFromRow(sums),
        },
      };
    },
    async getTraceDetail(id, captureText): Promise<TraceDetail | undefined> {
      // All four reads are keyed by the trace id and independent.
      const [trace, aggregates, spans, events] = await Promise.all([
        db.selectFrom('aa_traces').selectAll().where('id', '=', id).executeTakeFirst() as Promise<TraceTable | undefined>,
        aggregateSpans(db, [id]),
        db.selectFrom('aa_spans').selectAll().where('trace_id', '=', id).orderBy('started_at', 'asc').orderBy('id', 'asc').execute() as Promise<SpanTable[]>,
        db.selectFrom('aa_trace_events').selectAll().where('trace_id', '=', id).orderBy('at', 'asc').orderBy('id', 'asc').execute(),
      ]);
      if (trace === undefined) return undefined;
      const agg = aggregates.get(id);
      return {
        ...toTraceSummary(trace, agg),
        captureText: trace.capture_text === 1,
        calls: spans.map((row) => toSpanDetail(row, captureText)),
        events: events.map((row): TraceEventDetail => {
          const gate = captureText && row.data_json !== null;
          return {
            id: numberColumn(row.id),
            requestId: row.span_id,
            at: row.at,
            stage: row.stage,
            provider: row.provider,
            model: row.model,
            ...(gate ? { data: parseJsonColumn(row.data_json ?? '') } : {}),
          };
        }),
      };
    },
    async usageRollup(groupBy, filters) {
      const filtered = applySpanFilters(db.selectFrom('aa_spans'), filters).where('aa_spans.kind', '=', 'provider_call').select('aa_spans.id');
      const rows = (await sql<Record<string, unknown>>`SELECT ${GROUP_EXPR[groupBy]} AS name, COUNT(*) AS calls, ${TOKEN_SUMS}, ${sql.raw(UNPRICED_CALLS_SQL)} FROM ${groupSource(groupBy)} WHERE aa_spans.id IN (${filtered}) GROUP BY name ORDER BY calls DESC, name ASC`.execute(db)).rows;
      const data: UsageRollupRow[] = rows.map((row) => ({ ...tokenTotalsFromRow(row), name: String(row['name']), calls: numberColumn(row['calls']), unpricedCalls: unpricedCallsFromRow(row) }));
      const summaryRow = (await sql<Record<string, unknown>>`SELECT COUNT(*) AS calls, ${TOKEN_SUMS}, ${sql.raw(UNPRICED_CALLS_SQL)} FROM aa_spans WHERE aa_spans.id IN (${filtered})`.execute(db)).rows[0] ?? {};
      return { data, summary: { ...tokenTotalsFromRow(summaryRow), calls: numberColumn(summaryRow['calls']), unpricedCalls: unpricedCallsFromRow(summaryRow) } };
    },
    async usageSeries(query) {
      const bucket = SERIES_BUCKET[query.interval];
      if (bucket === undefined) throw new Error(`unknown usage series interval "${String(query.interval)}"`);
      const filtered = applySpanFilters(db.selectFrom('aa_spans'), query.filters).select('aa_spans.id');
      const cells = sql`${COVERAGE_SUMS}, SUM(CASE WHEN aa_spans.kind = 'gateway_request_outcome' THEN 1 ELSE 0 END) AS rejected, ${TOKEN_SUMS}`;
      // Sparse: only the (bucket, group) cells that hold a span, ordered by
      // code point as the reference orders them.
      const groupBy = query.groupBy;
      const rows = (groupBy === null
        ? await sql<Record<string, unknown>>`SELECT (${bucket}) COLLATE "C" AS bucket, ${cells} FROM aa_spans WHERE aa_spans.id IN (${filtered}) GROUP BY bucket ORDER BY bucket`.execute(db)
        : await sql<Record<string, unknown>>`SELECT (${bucket}) COLLATE "C" AS bucket, (${GROUP_EXPR[groupBy]}) COLLATE "C" AS name, ${cells} FROM ${groupSource(groupBy)} WHERE aa_spans.id IN (${filtered}) GROUP BY bucket, name ORDER BY bucket, name`.execute(db)
      ).rows;
      return rows.map((row) => ({
        ...tokenTotalsFromRow(row),
        ...coverageFromRow(row),
        bucket: String(row['bucket']),
        name: groupBy === null ? GROUP_ALL : String(row['name']),
        rejected: numberColumn(row['rejected']),
      }));
    },
    async listCalls(query) {
      let matching = applySpanFilters(db.selectFrom('aa_spans'), query.filters);
      if (query.kind !== null) matching = matching.where('aa_spans.kind', '=', query.kind);
      let page = matching;
      if (query.after !== null) {
        const { startedAt, id } = query.after;
        page = page.where((eb) => eb.or([eb('aa_spans.started_at', '<', startedAt), eb.and([eb('aa_spans.started_at', '=', startedAt), eb('aa_spans.id', '<', id)])]));
      }
      // limit + 1 detects a further page without a count query; the summary
      // covers every matching provider call.
      const providerCalls = matching.where('aa_spans.kind', '=', 'provider_call').select('aa_spans.id');
      const outcomes = matching.where('aa_spans.kind', '=', 'gateway_request_outcome').select((eb) => eb.fn.countAll().as('n'));
      const [rows, summaryRow, refusedRow] = await Promise.all([
        page.selectAll().orderBy('aa_spans.started_at', 'desc').orderBy('aa_spans.id', 'desc').limit(query.limit + 1).execute() as Promise<Record<string, unknown>[]>,
        sql<Record<string, unknown>>`SELECT ${COVERAGE_SUMS}, ${TOKEN_SUMS} FROM aa_spans WHERE aa_spans.id IN (${providerCalls})`.execute(db).then((result) => result.rows[0] ?? {}),
        outcomes.executeTakeFirst(),
      ]);
      const hasMore = rows.length > query.limit;
      const coverage = coverageFromRow(summaryRow);
      return {
        data: (hasMore ? rows.slice(0, query.limit) : rows).map(callRowFromSpanRow),
        hasMore,
        summary: { ...tokenTotalsFromRow(summaryRow), calls: coverage.calls, coverage, refused: numberColumn(refusedRow?.n) },
      };
    },
  };
}
