// The SQLite READ MODEL for the `/observability/v1/*` API (DASH2): hand-written
// queries against the private store schema (sqlite-store.ts), mapping rows onto
// the versioned wire DTOs (`@tokedex/gateway-dashboard/observability`). It
// implements the `ObservabilityReadModel` port; the router owns the opaque
// cursor and hands the read model a decoded keyset position.
//
// Two invariants enforced here:
//   - TEXT IS GATED. `request` / `response` / `error.payload` / event `data`
//     appear ONLY when the server text-capture switch is on AND the owning row's
//     `captureText` is true — checked at read time, so flipping the switch off
//     hides previously-captured text immediately.
//   - SCOPE SUMMARY IS WHOLE-SCOPE. The `summary` block aggregates over EVERY
//     matching row (all filters), not just the returned page/rows, so stat tiles
//     stay correct under cursor capping.

import type {
  RequestSummary,
  SpanDetail,
  TokenTotals,
  TraceDetail,
  TraceEventDetail,
  TraceScopeSummary,
  TraceSummary,
  UsageGroupBy,
  UsageRollupRow,
  UsageScopeSummary,
} from '@tokedex/gateway-dashboard/observability';
import {
  GROUP_ALL,
  GROUP_UNASSIGNED,
  GROUP_UNATTRIBUTED,
  type CallListPage,
  type CallListQuery,
  type ObservabilityAttributionReadModel,
  type ObservabilityReadModel,
  type TraceFilters,
  type TraceListPage,
  type TraceListQuery,
  type UsageRollup,
  type UsageSeriesInterval,
  type UsageSeriesQuery,
  type UsageSeriesRow,
  callRowFromSpanRow,
  coverageFromRow,
  errorCauseFromRow,
  nullableNumberColumn,
  numberColumn,
  parseJsonColumn,
  responseTimeMs,
  tagsColumn,
  tokenTotalsFromRow,
  UNPRICED_CALLS_SQL,
  unpricedCallsFromRow,
} from '@tokedex/ports';
import type { DatabaseSync } from 'node:sqlite';
import { TRACE_FIELDS_AGREE_SQL } from '../store/trace-fields-sql.js';

export type { TraceFilters } from '@tokedex/ports';

interface WhereClause {
  readonly sql: string; // '' or 'WHERE ...'
  // Bound values for the clause — always SQL scalars, so they satisfy
  // node:sqlite's `SQLInputValue` when spread into `.all()` / `.get()`.
  readonly params: ReadonlyArray<string | number>;
}

function likeParam(value: string): string {
  // Escape LIKE wildcards so a user's literal % / _ isn't treated as a pattern.
  return `%${value.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

// Filters expressed against the `traces` table (trace-scoped). provider/model
// match ANY span in the trace; tag matches any of the trace's tags; search is a
// substring over title / agent / any span model.
// A span's principal: its key, owner and workspace, as the trace's
// `session_principal` holds it. A `sourced` session holds only the calls of the
// principal that started it, and its row agrees with them (see TraceFilters),
// whoever wrote them.
const PRINCIPAL_SQL = "COALESCE(s.key_id, '') || '|' || COALESCE(s.user_id, '') || '|' || COALESCE(s.workspace_id, '')";

function traceWhere(filters: TraceFilters): WhereClause {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (filters.since !== null) { clauses.push('traces.started_at >= ?'); params.push(filters.since); }
  if (filters.until !== null) { clauses.push('traces.started_at <= ?'); params.push(filters.until); }
  if (filters.status !== null) { clauses.push('traces.status = ?'); params.push(filters.status); }
  if (filters.agent !== null) { clauses.push('traces.agent_name = ?'); params.push(filters.agent); }
  if (filters.project !== null) { clauses.push('traces.project_id = ?'); params.push(filters.project); }
  if (filters.provider !== null) { clauses.push('EXISTS (SELECT 1 FROM spans s WHERE s.trace_id = traces.id AND s.provider = ?)'); params.push(filters.provider); }
  if (filters.model !== null) { clauses.push('EXISTS (SELECT 1 FROM spans s WHERE s.trace_id = traces.id AND (s.model = ? OR s.requested_model = ?))'); params.push(filters.model, filters.model); }
  if (filters.tag !== null) { clauses.push('EXISTS (SELECT 1 FROM json_each(traces.tags_json) WHERE value = ?)'); params.push(filters.tag); }
  if (filters.requestId != null) { clauses.push('EXISTS (SELECT 1 FROM spans s WHERE s.trace_id = traces.id AND s.id = ?)'); params.push(filters.requestId); }
  if (filters.sessions === 'sourced') clauses.push(`traces.session_source IS NOT NULL AND traces.session_principal IS NOT NULL AND NOT EXISTS (SELECT 1 FROM spans s WHERE s.trace_id = traces.id AND (${PRINCIPAL_SQL}) IS NOT traces.session_principal) AND ${TRACE_FIELDS_AGREE_SQL}`);
  if (filters.sessions === 'grouped') clauses.push('(traces.session_source IS NOT NULL OR (SELECT COUNT(*) FROM spans s WHERE s.trace_id = traces.id) > 1)');
  if (filters.search !== null) {
    // Broad substring search mirroring the console box's advertised scope
    // ("traces, projects, tags, providers"). Matched fields: trajectory id and
    // the id its client gave a session, title, agent name, project id/name, any
    // tag, and any span's provider/model. The id match is what makes the "View
    // trace in Observability" deep-link (q=<trajectoryId>) resolve. Never
    // matches captured prompt text.
    const like = likeParam(filters.search);
    clauses.push(
      "(traces.id LIKE ? ESCAPE '\\' OR traces.client_trajectory_id LIKE ? ESCAPE '\\' OR traces.title LIKE ? ESCAPE '\\' OR traces.agent_name LIKE ? ESCAPE '\\'" +
        " OR traces.project_id LIKE ? ESCAPE '\\' OR traces.project_name LIKE ? ESCAPE '\\'" +
        " OR EXISTS (SELECT 1 FROM json_each(traces.tags_json) WHERE value LIKE ? ESCAPE '\\')" +
        " OR EXISTS (SELECT 1 FROM spans s WHERE s.trace_id = traces.id AND (s.provider LIKE ? ESCAPE '\\' OR s.model LIKE ? ESCAPE '\\')))"
    );
    params.push(like, like, like, like, like, like, like, like, like);
  }
  // A trace matches when one of its spans carries the attribution.
  const attribution = attributionWhere(filters, 's');
  if (attribution.clauses.length > 0) {
    clauses.push(`EXISTS (SELECT 1 FROM spans s WHERE s.trace_id = traces.id AND ${attribution.clauses.join(' AND ')})`);
    params.push(...attribution.params);
  }
  return { sql: clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`, params };
}

// Filters expressed against the `spans` table (call-scoped) for /usage, where
// every dimension is a span attribute.
function spanWhere(filters: TraceFilters): WhereClause {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (filters.since !== null) { clauses.push('spans.started_at >= ?'); params.push(filters.since); }
  if (filters.until !== null) { clauses.push('spans.started_at <= ?'); params.push(filters.until); }
  if (filters.status !== null) { clauses.push('spans.status = ?'); params.push(filters.status); }
  if (filters.agent !== null) { clauses.push('spans.agent_name = ?'); params.push(filters.agent); }
  if (filters.project !== null) { clauses.push('spans.project_id = ?'); params.push(filters.project); }
  if (filters.provider !== null) { clauses.push('spans.provider = ?'); params.push(filters.provider); }
  if (filters.model !== null) { clauses.push('(spans.model = ? OR spans.requested_model = ?)'); params.push(filters.model, filters.model); }
  if (filters.tag !== null) { clauses.push('EXISTS (SELECT 1 FROM json_each(spans.tags_json) WHERE value = ?)'); params.push(filters.tag); }
  if (filters.requestId != null) { clauses.push('spans.id = ?'); params.push(filters.requestId); }
  if (filters.search !== null) {
    // Same broadened scope as the trace list, expressed against span columns
    // (a span carries its own trajectory id, provider, model, agent, project,
    // and tags) so /usage search stays consistent with /traces search.
    const like = likeParam(filters.search);
    clauses.push(
      "(spans.trace_id LIKE ? ESCAPE '\\' OR spans.model LIKE ? ESCAPE '\\' OR spans.agent_name LIKE ? ESCAPE '\\' OR spans.provider LIKE ? ESCAPE '\\'" +
        " OR spans.project_id LIKE ? ESCAPE '\\' OR spans.project_name LIKE ? ESCAPE '\\'" +
        " OR EXISTS (SELECT 1 FROM json_each(spans.tags_json) WHERE value LIKE ? ESCAPE '\\'))"
    );
    params.push(like, like, like, like, like, like, like);
  }
  const attribution = attributionWhere(filters, 'spans');
  clauses.push(...attribution.clauses);
  params.push(...attribution.params);
  return { sql: clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`, params };
}

// The attribution filters against one span. A scope reaches a span whose key,
// user or workspace is in its lists, so a scope with every list empty reaches
// nothing rather than everything.
function attributionWhere(filters: TraceFilters, span: string): { readonly clauses: ReadonlyArray<string>; readonly params: ReadonlyArray<string> } {
  const clauses: string[] = [];
  const params: string[] = [];
  for (const [column, value] of [['key_id', filters.keyId], ['user_id', filters.userId], ['workspace_id', filters.workspaceId]] as const) {
    if (value === undefined || value === null) continue;
    clauses.push(`${span}.${column} = ?`);
    params.push(value);
  }
  const scope = filters.scope ?? null;
  if (scope !== null) {
    const reach: string[] = [];
    for (const [column, ids] of [['key_id', scope.keyIds], ['user_id', scope.userIds], ['workspace_id', scope.workspaceIds]] as const) {
      if (ids.length === 0) continue;
      reach.push(`${span}.${column} IN (${ids.map(() => '?').join(',')})`);
      params.push(...ids);
    }
    clauses.push(reach.length === 0 ? '0' : `(${reach.join(' OR ')})`);
  }
  return { clauses, params };
}

function withClause(where: WhereClause, clause: string, params: ReadonlyArray<string | number> = []): WhereClause {
  return { sql: where.sql === '' ? `WHERE ${clause}` : `${where.sql} AND ${clause}`, params: [...where.params, ...params] };
}

const TOKEN_SUMS =
  'SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens, SUM(total_tokens) AS total_tokens, ' +
  'SUM(cached_input_tokens) AS cached_input_tokens, SUM(cache_creation_input_tokens) AS cache_creation_input_tokens, ' +
  'SUM(reasoning_output_tokens) AS reasoning_output_tokens, SUM(cost_usd) AS cost_usd';

interface TraceAgg {
  readonly callCount: number;
  readonly providers: ReadonlyArray<string>;
  readonly toolCalls: number;
  readonly errors: number;
  readonly totals: TokenTotals;
}

// Per-trace span aggregation (call count, distinct providers, tool-call metric,
// span-error count, token sums) for a set of trace ids.
function aggregateSpans(db: DatabaseSync, traceIds: ReadonlyArray<string>): Map<string, TraceAgg> {
  const out = new Map<string, TraceAgg>();
  if (traceIds.length === 0) return out;
  const placeholders = traceIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT trace_id, COUNT(*) AS call_count, group_concat(DISTINCT provider) AS providers,
        SUM(tool_calls) AS tool_calls, SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errors, ${TOKEN_SUMS}
       FROM spans WHERE trace_id IN (${placeholders}) GROUP BY trace_id`
    )
    .all(...traceIds) as Array<Record<string, unknown>>;
  for (const row of rows) {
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


function toTraceSummary(row: Record<string, unknown>, agg: TraceAgg | undefined): TraceSummary {
  const startedAt = String(row['started_at']);
  const endedAt = row['ended_at'] === null ? null : String(row['ended_at']);
  const totals = agg?.totals ?? tokenTotalsFromRow({});
  return {
    ...totals,
    id: String(row['id']),
    traceId: row['otel_trace_id'] === null ? null : String(row['otel_trace_id']),
    title: String(row['title']),
    status: String(row['status']),
    agentName: row['agent_name'] === null ? null : String(row['agent_name']),
    // Project identity — always emitted (null when the trace had no scope) so a
    // current gateway is distinguishable from an older one that omits the fields.
    projectId: row['project_id'] === undefined || row['project_id'] === null ? null : String(row['project_id']),
    projectName: row['project_name'] === undefined || row['project_name'] === null ? null : String(row['project_name']),
    endpoint: row['endpoint'] === null ? null : String(row['endpoint']),
    providers: agg?.providers ?? [],
    keyHash: row['key_hash'] === null ? null : String(row['key_hash']),
    keyLabel: row['key_label'] === null ? null : String(row['key_label']),
    tags: tagsColumn(row['tags_json']),
    startedAt,
    endedAt,
    responseTimeMs: responseTimeMs(startedAt, endedAt),
    callCount: agg?.callCount ?? 0,
    toolCalls: agg?.toolCalls ?? 0,
    errors: agg?.errors ?? 0,
    ...(typeof row['session_source'] === 'string' ? { sessionSource: row['session_source'] } : {}),
    ...(typeof row['client_trajectory_id'] === 'string' ? { clientTrajectoryId: row['client_trajectory_id'] } : {}),
  };
}


const TRACE_COLUMNS = 'id, otel_trace_id, title, status, agent_name, project_id, project_name, endpoint, key_hash, key_label, started_at, ended_at, tags_json, capture_text, session_source, client_trajectory_id';

function listTraces(db: DatabaseSync, query: TraceListQuery): TraceListPage {
  const { filters, limit } = query;
  const where = traceWhere(filters);

  const pageParams = [...where.params];
  let keyset = '';
  if (query.after !== null) {
    keyset = `${where.sql === '' ? 'WHERE' : 'AND'} (traces.started_at < ? OR (traces.started_at = ? AND traces.id < ?))`;
    pageParams.push(query.after.startedAt, query.after.startedAt, query.after.id);
  }

  // limit + 1 to detect a further page without a second count query.
  const rows = db
    .prepare(`SELECT ${TRACE_COLUMNS} FROM traces ${where.sql} ${keyset} ORDER BY traces.started_at DESC, traces.id DESC LIMIT ?`)
    .all(...pageParams, limit + 1) as Array<Record<string, unknown>>;

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const agg = aggregateSpans(db, pageRows.map((r) => String(r['id'])));
  const data = pageRows.map((row) => toTraceSummary(row, agg.get(String(row['id']))));

  return { data, hasMore, summary: traceScopeSummary(db, where) };
}

// Whole-scope stat tiles: trajectory count + error count over matching traces,
// span count + token sums over their spans.
function traceScopeSummary(db: DatabaseSync, where: WhereClause): TraceScopeSummary {
  const traceAgg = db
    .prepare(`SELECT COUNT(*) AS trajectories, COALESCE(SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END), 0) AS error_trajectories FROM traces ${where.sql}`)
    .get(...where.params) as Record<string, unknown>;
  const spanAgg = db
    .prepare(`SELECT COUNT(*) AS spans, ${TOKEN_SUMS}, ${UNPRICED_CALLS_SQL} FROM spans WHERE trace_id IN (SELECT traces.id FROM traces ${where.sql})`)
    .get(...where.params) as Record<string, unknown>;
  return {
    ...tokenTotalsFromRow(spanAgg),
    trajectories: numberColumn(traceAgg['trajectories']),
    errorTrajectories: numberColumn(traceAgg['error_trajectories']),
    spans: numberColumn(spanAgg['spans']),
    unpricedCalls: unpricedCallsFromRow(spanAgg),
  };
}

function getTraceDetail(db: DatabaseSync, id: string, captureText: boolean): TraceDetail | undefined {
  const trace = db.prepare(`SELECT ${TRACE_COLUMNS} FROM traces WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
  if (trace === undefined) return undefined;
  const agg = aggregateSpans(db, [id]).get(id);
  const summary = toTraceSummary(trace, agg);
  const spanRows = db.prepare('SELECT * FROM spans WHERE trace_id = ? ORDER BY started_at ASC, id ASC').all(id) as Array<Record<string, unknown>>;
  const eventRows = db.prepare('SELECT * FROM trace_events WHERE trace_id = ? ORDER BY at ASC, id ASC').all(id) as Array<Record<string, unknown>>;
  return {
    ...summary,
    captureText: trace['capture_text'] === 1,
    calls: spanRows.map((row) => toSpanDetail(row, captureText)),
    events: eventRows.map((row) => toTraceEvent(row, captureText)),
  };
}

function toSpanDetail(row: Record<string, unknown>, serverCapture: boolean): SpanDetail {
  const kind = row['kind'];
  if (kind !== undefined && kind !== 'provider_call' && kind !== 'gateway_request_outcome') {
    throw new Error('invalid stored observability span kind');
  }
  const rowCapture = row['capture_text'] === 1;
  const gate = serverCapture && rowCapture; // text present only under BOTH switches
  const requestSummary = row['request_shape_json'] === null ? null : (parseJsonColumn(row['request_shape_json']) as RequestSummary);
  // Bounded error (F2): the STRUCTURED signal is always returned when the span
  // errored; the freeform `message` rides the capture gate exactly like text.
  const error =
    row['status'] === 'error'
      ? {
          httpStatus: row['error_http_status'] === null ? null : numberColumn(row['error_http_status']),
          code: row['error_code'] === null ? null : String(row['error_code']),
          type: row['error_type'] === null ? null : String(row['error_type']),
          retryable: row['error_retryable'] === null ? null : row['error_retryable'] === 1,
          ...(gate && row['error_message'] !== null ? { message: String(row['error_message']) } : {}),
          ...errorCauseFromRow(row),
        }
      : null;
  return {
    ...tokenTotalsFromRow(row),
    id: String(row['id']),
    trajectoryId: String(row['trace_id']),
    ...(kind === undefined || kind === 'provider_call' ? {} : { kind: 'gateway_request_outcome' as const }),
    provider: row['provider'] === null ? null : String(row['provider']),
    model: row['model'] === null ? null : String(row['model']),
    ...(row['requested_model'] == null ? {} : { requestedModel: String(row['requested_model']) }),
    agentName: row['agent_name'] === null ? null : String(row['agent_name']),
    endpoint: String(row['endpoint']),
    status: String(row['status']),
    keyHash: row['key_hash'] === null ? null : String(row['key_hash']),
    keyLabel: row['key_label'] === null ? null : String(row['key_label']),
    startedAt: String(row['started_at']),
    endedAt: row['ended_at'] === null ? null : String(row['ended_at']),
    durationMs: row['duration_ms'] === null ? null : numberColumn(row['duration_ms']),
    finishReason: row['finish_reason'] === null ? null : String(row['finish_reason']),
    reportedUsage: {
      inputTokens: nullableNumberColumn(row['input_tokens']),
      outputTokens: nullableNumberColumn(row['output_tokens']),
      totalTokens: nullableNumberColumn(row['total_tokens']),
      cachedInputTokens: nullableNumberColumn(row['cached_input_tokens']),
      cacheCreationInputTokens: nullableNumberColumn(row['cache_creation_input_tokens']),
      reasoningOutputTokens: nullableNumberColumn(row['reasoning_output_tokens']),
      costUsd: nullableNumberColumn(row['cost_usd']),
    },
    tags: tagsColumn(row['tags_json']),
    requestSummary,
    error,
    captureText: rowCapture,
    // Emitted tool-call NAMES — identifiers, NOT gated. Present (possibly empty)
    // on a current row; NULL on a pre-v4 row, where we omit the field so the UI
    // falls back to its counts-only display.
    ...(row['tool_call_names_json'] === null || row['tool_call_names_json'] === undefined
      ? {}
      : { toolCallNames: tagsColumn(row['tool_call_names_json']) }),
    ...(gate && row['request_json'] !== null ? { request: parseJsonColumn(row['request_json']) } : {}),
    ...(gate && row['response_json'] !== null ? { response: parseJsonColumn(row['response_json']) } : {}),
  };
}

function toTraceEvent(row: Record<string, unknown>, serverCapture: boolean): TraceEventDetail {
  // `data_json` is non-null only when the call was captured; still re-gate on the
  // current server switch so flipping it off hides prior text at read time.
  const gate = serverCapture && row['data_json'] !== null;
  return {
    id: numberColumn(row['id']),
    requestId: String(row['span_id']),
    at: String(row['at']),
    stage: String(row['stage']),
    provider: String(row['provider']),
    model: String(row['model']),
    ...(gate ? { data: parseJsonColumn(row['data_json']) } : {}),
  };
}

// The group key of a span. An outcome has no provider or model, so a series
// (which counts refusals) files it under `unknown`; the rollup reads provider
// calls only. `key` prefers the attributed key id, which a span recorded
// without user management never carries, so its grouping is the label-or-hash
// one it always was. `user` and `workspace` name an attributed span without
// one `__unassigned__`, and a span recorded without attribution
// `__unattributed__`.
const GROUP_EXPR: Readonly<Record<UsageGroupBy, string>> = {
  agent: "COALESCE(NULLIF(spans.agent_name, ''), 'unknown')",
  model: "COALESCE(spans.model, 'unknown')",
  provider: "COALESCE(spans.provider, 'unknown')",
  key: "COALESCE(NULLIF(spans.key_id, ''), NULLIF(spans.key_label, ''), NULLIF(spans.key_hash, ''), 'unknown')",
  tag: 'je.value',
  project: "COALESCE(NULLIF(spans.project_id, ''), 'unknown')",
  user: attributionGroup('spans.user_id'),
  workspace: attributionGroup('spans.workspace_id'),
};

function attributionGroup(column: string): string {
  return `CASE WHEN ${column} IS NOT NULL AND ${column} <> '' THEN ${column} WHEN spans.principal_kind IS NOT NULL THEN '${GROUP_UNASSIGNED}' ELSE '${GROUP_UNATTRIBUTED}' END`;
}

function groupSource(groupBy: UsageGroupBy | null): string {
  return groupBy === 'tag' ? 'spans, json_each(spans.tags_json) je' : 'spans';
}

function usageRollup(db: DatabaseSync, groupBy: UsageGroupBy, filters: TraceFilters): UsageRollup {
  const providerCalls = withClause(spanWhere(filters), "spans.kind = 'provider_call'");
  const rows = db
    .prepare(`SELECT ${GROUP_EXPR[groupBy]} AS name, COUNT(*) AS calls, ${TOKEN_SUMS}, ${UNPRICED_CALLS_SQL} FROM ${groupSource(groupBy)} ${providerCalls.sql} GROUP BY name ORDER BY calls DESC, name ASC`)
    .all(...providerCalls.params) as Array<Record<string, unknown>>;

  const data: UsageRollupRow[] = rows.map((row) => ({ ...tokenTotalsFromRow(row), name: String(row['name']), calls: numberColumn(row['calls']), unpricedCalls: unpricedCallsFromRow(row) }));

  const summaryRow = db.prepare(`SELECT COUNT(*) AS calls, ${TOKEN_SUMS}, ${UNPRICED_CALLS_SQL} FROM spans ${providerCalls.sql}`).get(...providerCalls.params) as Record<string, unknown>;
  const summary: UsageScopeSummary = { ...tokenTotalsFromRow(summaryRow), calls: numberColumn(summaryRow['calls']), unpricedCalls: unpricedCallsFromRow(summaryRow) };
  return { data, summary };
}

// Coverage counts provider calls only; a refusal is `rejected`, and its null
// usage leaves the token sums unchanged.
const COVERAGE_SUMS =
  "SUM(CASE WHEN spans.kind = 'provider_call' THEN 1 ELSE 0 END) AS calls, " +
  "SUM(CASE WHEN spans.kind = 'provider_call' AND spans.total_tokens IS NOT NULL THEN 1 ELSE 0 END) AS usage_reported, " +
  "SUM(CASE WHEN spans.kind = 'provider_call' AND spans.cost_usd IS NOT NULL THEN 1 ELSE 0 END) AS cost_reported, " +
  "SUM(CASE WHEN spans.kind = 'provider_call' AND spans.status = 'error' THEN 1 ELSE 0 END) AS errored";

// UTC buckets by ISO-string prefix, exactly as the ports' `seriesBucket`.
const SERIES_BUCKET: Readonly<Record<UsageSeriesInterval, string>> = {
  minute: "substr(spans.started_at, 1, 16) || ':00.000Z'",
  hour: "substr(spans.started_at, 1, 13) || ':00:00.000Z'",
  day: "substr(spans.started_at, 1, 10) || 'T00:00:00.000Z'",
};

function usageSeries(db: DatabaseSync, query: UsageSeriesQuery): ReadonlyArray<UsageSeriesRow> {
  const bucket = SERIES_BUCKET[query.interval];
  if (bucket === undefined) throw new Error(`unknown usage series interval "${String(query.interval)}"`);
  const where = spanWhere(query.filters);
  const name = query.groupBy === null ? `'${GROUP_ALL}'` : GROUP_EXPR[query.groupBy];
  // Sparse: only the (bucket, group) cells that hold a span. The binary
  // collation orders names by code point, as the reference does.
  const rows = db
    .prepare(
      `SELECT ${bucket} AS bucket, ${name} AS name, ${COVERAGE_SUMS}, SUM(CASE WHEN spans.kind = 'gateway_request_outcome' THEN 1 ELSE 0 END) AS rejected, ${TOKEN_SUMS}
       FROM ${groupSource(query.groupBy)} ${where.sql} GROUP BY bucket, name ORDER BY bucket ASC, name ASC`
    )
    .all(...where.params) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    ...tokenTotalsFromRow(row),
    ...coverageFromRow(row),
    bucket: String(row['bucket']),
    name: String(row['name']),
    rejected: numberColumn(row['rejected']),
  }));
}

function listCalls(db: DatabaseSync, query: CallListQuery): CallListPage {
  const matching = query.kind === null ? spanWhere(query.filters) : withClause(spanWhere(query.filters), 'spans.kind = ?', [query.kind]);
  const after = query.after;
  const page = after === null
    ? matching
    : withClause(matching, '(spans.started_at < ? OR (spans.started_at = ? AND spans.id < ?))', [after.startedAt, after.startedAt, after.id]);
  // limit + 1 detects a further page without a count query.
  const rows = db
    .prepare(`SELECT * FROM spans ${page.sql} ORDER BY spans.started_at DESC, spans.id DESC LIMIT ?`)
    .all(...page.params, query.limit + 1) as Array<Record<string, unknown>>;
  const hasMore = rows.length > query.limit;
  const providerCalls = withClause(matching, "spans.kind = 'provider_call'");
  const summaryRow = db.prepare(`SELECT ${COVERAGE_SUMS}, ${TOKEN_SUMS} FROM spans ${providerCalls.sql}`).get(...providerCalls.params) as Record<string, unknown>;
  const outcomes = withClause(matching, "spans.kind = 'gateway_request_outcome'");
  const refused = numberColumn((db.prepare(`SELECT COUNT(*) AS n FROM spans ${outcomes.sql}`).get(...outcomes.params) as Record<string, unknown>)['n']);
  const coverage = coverageFromRow(summaryRow);
  return {
    data: (hasMore ? rows.slice(0, query.limit) : rows).map(callRowFromSpanRow),
    hasMore,
    summary: { ...tokenTotalsFromRow(summaryRow), calls: coverage.calls, coverage, refused },
  };
}

/** The read model over a live SQLite handle. Synchronous underneath; the port is asynchronous. */
export function createSqliteReadModel(db: DatabaseSync): ObservabilityReadModel & ObservabilityAttributionReadModel {
  return {
    async listTraces(query) {
      return listTraces(db, query);
    },
    async getTraceDetail(id, captureText) {
      return getTraceDetail(db, id, captureText);
    },
    async usageRollup(groupBy, filters) {
      return usageRollup(db, groupBy, filters);
    },
    async usageSeries(query) {
      return usageSeries(db, query);
    },
    async listCalls(query) {
      return listCalls(db, query);
    },
  };
}
