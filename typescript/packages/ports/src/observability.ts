// The observability ports: a WRITE store fed by the in-process drain (one
// batch of completed calls at a time) and a READ model the `/observability/v1`
// API queries. The two are split because a shared backend serves them from
// different connections and different query shapes, and because the read
// side speaks the dashboard's wire DTOs while the write side speaks the
// storage record. The reference implementation below keeps both in memory
// and is the semantics every adapter's conformance run is held to.

// The dashboard DTOs below are referenced by type only. They are a
// devDependency, not a dependency: a dependency would pull the dashboard into
// the managed Worker's packed graph, and a registry peer breaks the gateway
// image's production install (the dashboard is not published). A consumer
// that type-checks this package's declarations installs
// @tokedex/gateway-dashboard alongside it.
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

import { PUBLIC_ERROR_CODES, PUBLIC_ERRORS } from '@tokedex/engine';

// --- storage records ---------------------------------------------------------

export type CallStatus = 'ok' | 'error';

/** Untrusted client model text: strip controls, then keep at most 128 Unicode code points, locally only. */
export function sanitizeRequestedModel(value: string | null | undefined): string | null {
  const clean = value?.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '');
  return clean ? Array.from(clean).slice(0, 128).join('') : null;
}

export interface StoredUsage {
  /** Null means the provider did not report this value; it is never a zero estimate. */
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly cacheCreationInputTokens: number | null;
  readonly reasoningOutputTokens: number | null;
  readonly costUsd: number | null;
}

/** A provider call's cost in USD, by its span (request) id. */
export interface SpanCost {
  readonly requestId: string;
  readonly costUsd: number;
}

/** Refuses a cost no store keeps: a span id that is not text, or a cost that is not a finite non-negative number. */
export function assertSpanCosts(costs: ReadonlyArray<SpanCost>): void {
  for (const cost of costs) {
    if (typeof cost.requestId !== 'string' || cost.requestId === '' || !Number.isFinite(cost.costUsd) || cost.costUsd < 0) {
      throw new TypeError('a span cost names its request id and a non-negative USD amount');
    }
  }
}

export interface StoredRequestShape {
  readonly messageCount: number;
  readonly hasTools: boolean;
  readonly hasImages: boolean;
  readonly hasReasoning: boolean;
  readonly toolCount: number;
}

export interface StoredError {
  readonly httpStatus: number | null;
  readonly code: string | null;
  readonly type: string | null;
  readonly retryable: boolean | null;
  /** Freeform text; null unless capture is on for this call. */
  readonly message: string | null;
  /**
   * Set only on a gateway `internal_error`, and never text the error carried:
   * the thrown value's class, its first in-repo stack frame as `file:function`,
   * and a hash of the class and its top three in-repo frames.
   */
  readonly causeClass?: string;
  readonly check?: string;
  readonly fingerprint?: string;
}

export interface StoredTraceEvent {
  readonly at: string;
  readonly stage: string;
  readonly provider: string;
  readonly model: string;
  readonly dataJson: string | null;
}

/**
 * Who a call was attributed to, from the authenticated inference key (never
 * from request headers): the key's owner kind, where `none` is an unowned key.
 */
export type SpanPrincipalKind = 'personal' | 'service' | 'none';

export const SPAN_PRINCIPAL_KINDS: readonly SpanPrincipalKind[] = ['personal', 'service', 'none'];

/** Group names that are never an id. */
export const GROUP_UNASSIGNED = '__unassigned__';
export const GROUP_UNATTRIBUTED = '__unattributed__';
export const GROUP_OTHER = '__other__';
export const GROUP_ALL = '__all__';

/** One fully-formed, allowlist-applied call ready to persist. */
export interface StoredCall {
  /**
   * Provider calls are the historical/default row. Gateway request outcomes
   * represent a rejection before a provider identity was safely admitted.
   */
  readonly kind?: 'provider_call' | 'gateway_request_outcome';
  readonly requestId: string;
  readonly trajectoryId: string;
  readonly otelTraceId: string | null;
  readonly title: string;
  readonly endpoint: string;
  readonly agentName: string | null;
  readonly projectId: string | null;
  readonly projectName: string | null;
  /** Null only for `gateway_request_outcome`; never replaced with a sentinel. */
  readonly provider: string | null;
  /** Null only for `gateway_request_outcome`; never replaced with a sentinel. */
  readonly model: string | null;
  /** Local-only client text on a model_not_found refusal; never a served identity. */
  readonly requestedModel?: string | null;
  readonly status: CallStatus;
  readonly keyHash: string | null;
  readonly keyLabel: string | null;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly durationMs: number | null;
  readonly finishReason: string | null;
  readonly usage: StoredUsage;
  readonly requestShape: StoredRequestShape | null;
  readonly toolCalls: number;
  readonly toolCallNames: ReadonlyArray<string>;
  readonly tags: ReadonlyArray<string>;
  readonly error: StoredError | null;
  readonly captureText: boolean;
  readonly requestJson: string | null;
  readonly responseJson: string | null;
  readonly events: ReadonlyArray<StoredTraceEvent>;
  /**
   * Attribution, set only with user management on (absent or null reads as
   * null): the authenticated key's public id, its owner principal, its
   * container and owner kind. Allowed on both span kinds; a pre-auth outcome
   * has none. Never taken from an OTLP payload.
   */
  readonly keyId?: string | null;
  readonly userId?: string | null;
  readonly workspaceId?: string | null;
  readonly principalKind?: SpanPrincipalKind | null;
  /**
   * The session the call belongs to, set when its trace is one the gateway
   * grouped: where the grouping came from (`header` for `x-tokedex-trajectory-id`,
   * `claude-code`, `codex`, or `otlp` for an ingested span) and the id the
   * client gave it. Only the call that creates a trace sets them, and the
   * trace keeps that call's principal as the session's: a trace recorded
   * without a session, such as one from before sessions, can hold other
   * principals' calls and never becomes one.
   */
  readonly sessionSource?: string | null;
  readonly clientTrajectoryId?: string | null;
}

// Every public code the self-host gateway answers with, except a key's own
// state refusals, which are recorded as the permission denial they are.
const GATEWAY_OUTCOME_STATUS_BY_CODE: ReadonlyMap<string, number> = new Map(
  PUBLIC_ERROR_CODES
    .filter((code) => (PUBLIC_ERRORS[code].hosts as readonly string[]).includes('gateway') && !code.startsWith('key_'))
    .map((code) => [code, PUBLIC_ERRORS[code].status]),
);

/** The closed public code/status pairs a new compiled gateway outcome may record. */
export function isGatewayOutcomeStatusCode(status: number, code: string): boolean {
  return GATEWAY_OUTCOME_STATUS_BY_CODE.get(code) === status;
}

/**
 * Codes gateways recorded on outcomes before the public error registry, with
 * their statuses. Stores keep such rows and readers show them as recorded; no
 * new outcome may use them, and a row is never relabelled, because one old
 * code stands for several of today's.
 */
export const LEGACY_GATEWAY_OUTCOME_CODES: Readonly<Record<string, number>> = Object.freeze({
  authentication_failed: 401,
  payload_too_large: 413,
  unavailable: 503,
  timeout: 504,
});

function assertAttributionShape(call: StoredCall): void {
  const keyId = call.keyId ?? null;
  const principalKind = call.principalKind ?? null;
  if (principalKind !== null && !SPAN_PRINCIPAL_KINDS.includes(principalKind)) throw new Error('unknown attribution principal kind');
  if (keyId === null) {
    if ((call.userId ?? null) !== null || (call.workspaceId ?? null) !== null || principalKind !== null) {
      throw new Error('attribution without a key id');
    }
    return;
  }
  if (principalKind === null) throw new Error('an attributed call names its principal kind');
}

/** Shared write-boundary invariant for all observability backends. */
export function assertStoredCallShape(call: StoredCall): void {
  assertAttributionShape(call);
  const kind = call.kind ?? 'provider_call';
  if (call.requestedModel != null && (kind !== 'gateway_request_outcome' || call.error?.code !== 'model_not_found' || call.error.httpStatus !== 404)) {
    throw new Error('requestedModel belongs only to a model_not_found gateway_request_outcome');
  }
  if (kind === 'provider_call') {
    if (call.provider === null || call.provider === '' || call.model === null || call.model === '') {
      throw new Error('provider_call requires provider and model');
    }
    return;
  }
  if (kind !== 'gateway_request_outcome') throw new Error('unknown observability span kind');
  const usage = call.usage;
  const hasUsage = usage.inputTokens !== null || usage.outputTokens !== null || usage.totalTokens !== null ||
    usage.cachedInputTokens !== null || usage.cacheCreationInputTokens !== null ||
    usage.reasoningOutputTokens !== null || usage.costUsd !== null;
  if (
    call.provider !== null || call.model !== null || call.status !== 'error' || call.error === null ||
    call.error.httpStatus === null || call.error.code === null || call.error.type !== 'compiled_gateway' || call.error.message !== null ||
    call.finishReason !== null || hasUsage || call.toolCalls !== 0 || call.toolCallNames.length !== 0 ||
    call.requestShape !== null || call.captureText || call.requestJson !== null || call.responseJson !== null ||
    call.events.length !== 0
  ) throw new Error('gateway_request_outcome must remain providerless and usage-free');
  if (!isGatewayOutcomeStatusCode(call.error.httpStatus, call.error.code)) {
    throw new Error('gateway_request_outcome must record a current public error code and its status');
  }
}

export interface StoreStats {
  readonly traces: number;
  readonly spans: number;
  readonly oldestStartedAt: string | null;
  readonly newestStartedAt: string | null;
  readonly storageBytes: number;
  readonly lastPrunedAt: string | null;
}

export interface IngestHealth {
  readonly queueDepth: number;
  readonly queueCapacity: number;
  readonly droppedSinceStart: number;
  readonly degraded: boolean;
  readonly lastErrorAt: string | null;
}

export interface RetentionBounds {
  readonly maxAgeSeconds: number | null;
  readonly maxBytes: number | null;
  readonly maxTraces: number | null;
}

// --- ports -------------------------------------------------------------------

export interface ObservabilityWriteStore {
  /** Persist a batch of calls atomically. Throws only on a genuine store failure. */
  recordBatch(calls: ReadonlyArray<StoredCall>): void | Promise<void>;
  /**
   * The cost of calls priced after they were made (`SpendStore.reprice`):
   * each named provider call whose usage was reported and whose cost was
   * unknown gets it. Returns how many spans changed.
   */
  fillCosts(costs: ReadonlyArray<SpanCost>): number | Promise<number>;
  stats(): StoreStats | Promise<StoreStats>;
  /** Age, count and byte retention under an injectable clock; returns traces deleted. */
  prune(now: Date, bounds: RetentionBounds): number | Promise<number>;
  close(): void | Promise<void>;
}

/**
 * A scoped principal's reach: a span is visible when any list holds its key,
 * user or workspace. Every list empty matches nothing.
 */
export interface AttributionScope {
  readonly keyIds: readonly string[];
  readonly userIds: readonly string[];
  readonly workspaceIds: readonly string[];
}

/**
 * AND-combined filters shared by the trace list, the usage rollup, the series
 * and the call list; null (or absent) filters are not applied. The attribution
 * filters match a span's attribution; on a trace, they match when any of its
 * spans does.
 */
export interface TraceFilters {
  readonly since: string | null;
  readonly until: string | null;
  readonly status: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly agent: string | null;
  readonly project: string | null;
  readonly tag: string | null;
  readonly search: string | null;
  /** One call, by the request id its response returned (exact). A trace matches when it holds it. */
  readonly requestId?: string | null;
  /**
   * Traces only: `grouped` keeps sessions (a grouped trace, or one of more
   * than one call); `sourced` keeps only traces the gateway grouped whose
   * calls are all the principal's (key, owner and workspace) that started the
   * session, and whose status, times and project agree with those calls. The
   * session's client id, title, tags and key label are that principal's, so
   * every field a listed session shows is. A session can hold another
   * principal's call, or keep fields one left, only if something else wrote it
   * there, such as an older gateway still running, which takes a raw
   * trajectory id; this is checked on read, so no writer, in either order, and
   * no call moving out, can make one listable to a scoped reader.
   */
  readonly sessions?: 'grouped' | 'sourced' | null;
  readonly keyId?: string | null;
  readonly userId?: string | null;
  readonly workspaceId?: string | null;
  readonly scope?: AttributionScope | null;
}

/** A keyset position in the (startedAt DESC, id DESC) trace order. */
export interface TraceListPosition {
  readonly startedAt: string;
  readonly id: string;
}

export interface TraceListQuery {
  readonly filters: TraceFilters;
  /** Return traces strictly after this position in list order. */
  readonly after: TraceListPosition | null;
  readonly limit: number;
}

export interface TraceListPage {
  readonly data: ReadonlyArray<TraceSummary>;
  readonly hasMore: boolean;
  /** Whole-scope aggregates over every matching trace, not only the page. */
  readonly summary: TraceScopeSummary;
}

export interface UsageRollup {
  readonly data: ReadonlyArray<UsageRollupRow>;
  readonly summary: UsageScopeSummary;
}

export interface ObservabilityReadModel {
  listTraces(query: TraceListQuery): Promise<TraceListPage>;
  getTraceDetail(id: string, captureText: boolean): Promise<TraceDetail | undefined>;
  usageRollup(groupBy: UsageGroupBy, filters: TraceFilters): Promise<UsageRollup>;
}

/** UTC buckets, as ISO-string prefixes, so every backend buckets identically. */
export type UsageSeriesInterval = 'minute' | 'hour' | 'day';

/** Provider-call coverage: how many calls reported usage and cost, and how many errored. */
export interface UsageCoverage {
  readonly calls: number;
  readonly usageReported: number;
  readonly costReported: number;
  readonly errored: number;
}

/** One (bucket, group) cell: provider-call totals and coverage, plus gateway refusals. */
export interface UsageSeriesRow extends TokenTotals, UsageCoverage {
  /** Bucket start, canonical UTC ISO. */
  readonly bucket: string;
  /** Group key; `__all__` without a group-by. */
  readonly name: string;
  /** Gateway request outcomes (refusals) in the cell. */
  readonly rejected: number;
}

export interface UsageSeriesQuery {
  readonly filters: TraceFilters;
  readonly interval: UsageSeriesInterval;
  readonly groupBy: UsageGroupBy | null;
}

/** One span as the call list shows it: never an error message or captured text. */
export interface CallRow extends TokenTotals {
  readonly id: string;
  readonly trajectoryId: string;
  readonly kind: 'provider_call' | 'gateway_request_outcome';
  readonly endpoint: string;
  readonly provider: string | null;
  readonly model: string | null;
  readonly requestedModel?: string;
  readonly status: CallStatus;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly durationMs: number | null;
  readonly finishReason: string | null;
  /** Present exactly when `status` is `error`, as on the span detail. */
  readonly error: { readonly httpStatus: number | null; readonly code: string | null; readonly type: string | null; readonly retryable: boolean | null; readonly causeClass?: string; readonly check?: string; readonly fingerprint?: string } | null;
  readonly keyId: string | null;
  readonly userId: string | null;
  readonly workspaceId: string | null;
  readonly principalKind: SpanPrincipalKind | null;
  readonly usageReported: boolean;
  readonly costReported: boolean;
  readonly tags: ReadonlyArray<string>;
}

export interface CallListQuery {
  readonly filters: TraceFilters;
  readonly kind: CallRow['kind'] | null;
  /** Return calls strictly after this position in (startedAt DESC, id DESC) order. */
  readonly after: TraceListPosition | null;
  readonly limit: number;
}

export interface CallListPage {
  readonly data: ReadonlyArray<CallRow>;
  readonly hasMore: boolean;
  /** Provider calls only, over every matching call, and how many matching requests were refused. */
  readonly summary: UsageScopeSummary & { readonly coverage: UsageCoverage; readonly refused: number };
}

/**
 * The attributed reads user management adds. Every backend implements it once
 * its span table carries the attribution columns; the in-memory reference
 * below is its semantics.
 */
export interface ObservabilityAttributionReadModel {
  usageSeries(query: UsageSeriesQuery): Promise<ReadonlyArray<UsageSeriesRow>>;
  listCalls(query: CallListQuery): Promise<CallListPage>;
}

export const EMPTY_TRACE_FILTERS: TraceFilters = {
  since: null,
  until: null,
  status: null,
  provider: null,
  model: null,
  agent: null,
  project: null,
  tag: null,
  search: null,
};

// --- reference implementation -----------------------------------------------

interface TraceRow {
  readonly id: string;
  otelTraceId: string | null;
  readonly title: string;
  status: string;
  readonly agentName: string | null;
  projectId: string | null;
  projectName: string | null;
  readonly endpoint: string | null;
  readonly keyHash: string | null;
  readonly keyLabel: string | null;
  startedAt: string;
  endedAt: string | null;
  readonly tags: ReadonlyArray<string>;
  captureText: boolean;
  sessionSource: string | null;
  clientTrajectoryId: string | null;
  sessionPrincipal: string | null;
}

interface EventRow extends StoredTraceEvent {
  readonly id: number;
  readonly spanId: string;
  readonly traceId: string;
}

function contains(haystack: string | null, needle: string): boolean {
  return haystack !== null && haystack.toLowerCase().includes(needle.toLowerCase());
}

/** A call's attribution, absent fields read as null. */
function attributionOf(call: StoredCall): { readonly keyId: string | null; readonly userId: string | null; readonly workspaceId: string | null; readonly principalKind: SpanPrincipalKind | null } {
  return { keyId: call.keyId ?? null, userId: call.userId ?? null, workspaceId: call.workspaceId ?? null, principalKind: call.principalKind ?? null };
}

function filtersByAttribution(filters: TraceFilters): boolean {
  return (filters.keyId ?? null) !== null || (filters.userId ?? null) !== null || (filters.workspaceId ?? null) !== null || (filters.scope ?? null) !== null;
}

/**
 * The fields of a trace that follow the spans it holds, sorted by start: its
 * status, times and project. Each write settles them, so a span that is
 * replaced or moves to another trace leaves nothing of its own behind; a
 * scoped read checks a session's row against them, so one some other writer
 * left stale is not listed (see TraceFilters).
 */
function fieldsFromSpans(held: readonly StoredCall[]): { readonly status: string; readonly startedAt: string | undefined; readonly endedAt: string | null; readonly projectId: string | null; readonly projectName: string | null } {
  const ends = held.flatMap((span) => (span.endedAt === null ? [] : [span.endedAt])).sort();
  return {
    status: held.some((span) => span.status === 'error') ? 'error' : 'ok',
    startedAt: held[0]?.startedAt,
    endedAt: ends.at(-1) ?? null,
    projectId: held.find((span) => span.projectId !== null)?.projectId ?? null,
    projectName: held.find((span) => span.projectName !== null)?.projectName ?? null,
  };
}

function agreesWithSpans(trace: TraceRow, held: readonly StoredCall[]): boolean {
  const fields = fieldsFromSpans(held);
  return trace.status === fields.status && trace.startedAt === fields.startedAt && trace.endedAt === fields.endedAt && trace.projectId === fields.projectId && trace.projectName === fields.projectName;
}

// One principal's calls share one key, owner and workspace. The SQL backends
// build the same string from a span's columns.
function principalKey(call: StoredCall): string {
  const attribution = attributionOf(call);
  return [attribution.keyId ?? '', attribution.userId ?? '', attribution.workspaceId ?? ''].join('|');
}

/** The principal whose session a call starts, when the gateway grouped it. */
function sessionPrincipalOf(call: StoredCall): string | null {
  return (call.sessionSource ?? null) === null ? null : principalKey(call);
}

function attributionMatches(call: StoredCall, filters: TraceFilters): boolean {
  const attribution = attributionOf(call);
  if ((filters.keyId ?? null) !== null && attribution.keyId !== filters.keyId) return false;
  if ((filters.userId ?? null) !== null && attribution.userId !== filters.userId) return false;
  if ((filters.workspaceId ?? null) !== null && attribution.workspaceId !== filters.workspaceId) return false;
  const scope = filters.scope ?? null;
  if (scope !== null) {
    const inScope =
      (attribution.keyId !== null && scope.keyIds.includes(attribution.keyId)) ||
      (attribution.userId !== null && scope.userIds.includes(attribution.userId)) ||
      (attribution.workspaceId !== null && scope.workspaceIds.includes(attribution.workspaceId));
    if (!inScope) return false;
  }
  return true;
}

/** The attribution group of a call: its id, `__unassigned__` when attributed without one, `__unattributed__` when not attributed. */
function attributionGroup(id: string | null, principalKind: SpanPrincipalKind | null): string {
  if (id !== null && id !== '') return id;
  return principalKind !== null ? GROUP_UNASSIGNED : GROUP_UNATTRIBUTED;
}

const SERIES_PREFIX: Readonly<Record<UsageSeriesInterval, { readonly length: number; readonly suffix: string }>> = {
  minute: { length: 16, suffix: ':00.000Z' },
  hour: { length: 13, suffix: ':00:00.000Z' },
  day: { length: 10, suffix: 'T00:00:00.000Z' },
};

/** The UTC bucket start of a canonical ISO timestamp. */
export function seriesBucket(startedAt: string, interval: UsageSeriesInterval): string {
  const { length, suffix } = SERIES_PREFIX[interval];
  return `${startedAt.slice(0, length)}${suffix}`;
}

function coverageOf(calls: ReadonlyArray<StoredCall>): UsageCoverage {
  const providerCalls = calls.filter((call) => call.kind !== 'gateway_request_outcome');
  return {
    calls: providerCalls.length,
    usageReported: providerCalls.filter((call) => call.usage.totalTokens !== null).length,
    costReported: providerCalls.filter((call) => call.usage.costUsd !== null).length,
    errored: providerCalls.filter((call) => call.status === 'error').length,
  };
}

function inWindow(startedAt: string, since: string | null, until: string | null): boolean {
  if (since !== null && startedAt < since) return false;
  if (until !== null && startedAt > until) return false;
  return true;
}

function sumTotals(calls: ReadonlyArray<StoredCall>): TokenTotals {
  const totals = {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
  };
  for (const call of calls) {
    totals.inputTokens += call.usage.inputTokens ?? 0;
    totals.outputTokens += call.usage.outputTokens ?? 0;
    totals.cachedInputTokens += call.usage.cachedInputTokens ?? 0;
    totals.cacheCreationInputTokens += call.usage.cacheCreationInputTokens ?? 0;
    totals.reasoningOutputTokens += call.usage.reasoningOutputTokens ?? 0;
    totals.totalTokens += call.usage.totalTokens ?? 0;
    totals.costUsd += call.usage.costUsd ?? 0;
  }
  return {
    ...totals,
    nonCachedInputTokens: Math.max(totals.inputTokens - totals.cachedInputTokens - totals.cacheCreationInputTokens, 0),
  };
}

/**
 * The trace row both SQL backends upsert for a call, column for column; each
 * merges it into an existing trace by its own conflict rules.
 */
export function traceRowFromCall(call: StoredCall) {
  return {
    id: call.trajectoryId,
    otel_trace_id: call.otelTraceId,
    title: call.title,
    status: call.status,
    agent_name: call.agentName,
    project_id: call.projectId,
    project_name: call.projectName,
    endpoint: call.endpoint,
    key_hash: call.keyHash,
    key_label: call.keyLabel,
    started_at: call.startedAt,
    ended_at: call.endedAt,
    tags_json: JSON.stringify(call.tags),
    capture_text: call.captureText ? 1 : 0,
    session_source: call.sessionSource ?? null,
    client_trajectory_id: call.clientTrajectoryId ?? null,
    session_principal: sessionPrincipalOf(call),
  };
}

/**
 * The span row both SQL backends write for a call, column for column, so the
 * embedded store and Postgres cannot drift in how a call is persisted.
 */
export function spanRowFromCall(call: StoredCall) {
  const kind = call.kind ?? 'provider_call';
  return {
    id: call.requestId,
    trace_id: call.trajectoryId,
    kind,
    provider: call.provider,
    model: call.model,
    requested_model: sanitizeRequestedModel(call.requestedModel),
    agent_name: call.agentName,
    project_id: call.projectId,
    project_name: call.projectName,
    endpoint: call.endpoint,
    status: call.status,
    key_hash: call.keyHash,
    key_label: call.keyLabel,
    started_at: call.startedAt,
    ended_at: call.endedAt,
    duration_ms: call.durationMs,
    finish_reason: call.finishReason,
    input_tokens: call.usage.inputTokens,
    output_tokens: call.usage.outputTokens,
    total_tokens: call.usage.totalTokens,
    cached_input_tokens: call.usage.cachedInputTokens,
    cache_creation_input_tokens: call.usage.cacheCreationInputTokens,
    reasoning_output_tokens: call.usage.reasoningOutputTokens,
    cost_usd: call.usage.costUsd,
    tool_calls: call.toolCalls,
    tool_call_names_json: kind === 'gateway_request_outcome' ? null : JSON.stringify(call.toolCallNames),
    request_shape_json: call.requestShape === null ? null : JSON.stringify(call.requestShape),
    tags_json: JSON.stringify(call.tags),
    error_message: call.error === null ? null : call.error.message,
    error_type: call.error === null ? null : call.error.type,
    error_http_status: call.error === null ? null : call.error.httpStatus,
    error_code: call.error === null ? null : call.error.code,
    error_retryable: call.error === null || call.error.retryable === null ? null : call.error.retryable ? 1 : 0,
    error_cause_class: call.error?.causeClass ?? null,
    error_check: call.error?.check ?? null,
    error_fingerprint: call.error?.fingerprint ?? null,
    capture_text: call.captureText ? 1 : 0,
    request_json: call.requestJson,
    response_json: call.responseJson,
    key_id: call.keyId ?? null,
    user_id: call.userId ?? null,
    workspace_id: call.workspaceId ?? null,
    principal_kind: call.principalKind ?? null,
  };
}

// Row-to-wire helpers every read model shares, so the token arithmetic and
// the lenient JSON reads cannot drift between backends.

/** Calls that recorded usage but no cost; a cost total over them is partial. */
export function countUnpricedCalls(calls: ReadonlyArray<StoredCall>): number {
  return calls.filter((call) => call.usage.totalTokens !== null && call.usage.costUsd === null).length;
}

/** The SQL aggregate `countUnpricedCalls` mirrors, read back by `unpricedCallsFromRow`. */
export const UNPRICED_CALLS_SQL = 'SUM(CASE WHEN total_tokens IS NOT NULL AND cost_usd IS NULL THEN 1 ELSE 0 END) AS unpriced_calls';

export function unpricedCallsFromRow(row: Record<string, unknown>): number {
  return numberColumn(row['unpriced_calls']);
}

/** A numeric column as a number: Postgres returns SUM and COUNT as strings or bigints. */
export function numberColumn(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string' || typeof value === 'bigint') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

/** Flat token columns (a span row or a `SUM(...) AS <col>` aggregate row) as wire totals. */
export function tokenTotalsFromRow(row: Record<string, unknown>): TokenTotals {
  const inputTokens = numberColumn(row['input_tokens']);
  const cachedInputTokens = numberColumn(row['cached_input_tokens']);
  const cacheCreationInputTokens = numberColumn(row['cache_creation_input_tokens']);
  return {
    inputTokens,
    outputTokens: numberColumn(row['output_tokens']),
    nonCachedInputTokens: Math.max(inputTokens - cachedInputTokens - cacheCreationInputTokens, 0),
    cachedInputTokens,
    cacheCreationInputTokens,
    reasoningOutputTokens: numberColumn(row['reasoning_output_tokens']),
    totalTokens: numberColumn(row['total_tokens']),
    costUsd: numberColumn(row['cost_usd']),
  };
}

export function responseTimeMs(startedAt: string, endedAt: string | null): number | null {
  if (endedAt === null) return null;
  const start = Date.parse(startedAt);
  const end = Date.parse(endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(end - start, 0);
}

/** A JSON column read leniently: an unparsable value is returned as it is. */
export function parseJsonColumn(value: unknown): unknown {
  if (typeof value !== 'string') return value === null ? undefined : value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export function nullableNumberColumn(value: unknown): number | null {
  return value === null || value === undefined ? null : numberColumn(value);
}

/** A tags column, JSON text in SQLite and parsed `jsonb` in Postgres; anything but an array reads as no tags. */
export function tagsColumn(value: unknown): ReadonlyArray<string> {
  const parsed = parseJsonColumn(value);
  return Array.isArray(parsed) ? parsed.filter((tag): tag is string => typeof tag === 'string') : [];
}

/** The `calls`, `usage_reported`, `cost_reported` and `errored` sums of a coverage aggregate row. */
export function coverageFromRow(row: Record<string, unknown>): UsageCoverage {
  return {
    calls: numberColumn(row['calls']),
    usageReported: numberColumn(row['usage_reported']),
    costReported: numberColumn(row['cost_reported']),
    errored: numberColumn(row['errored']),
  };
}

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function principalKindColumn(value: unknown): SpanPrincipalKind | null {
  if (value === null || value === undefined) return null;
  const kind = SPAN_PRINCIPAL_KINDS.find((candidate) => candidate === value);
  if (kind === undefined) throw new Error('invalid stored attribution principal kind');
  return kind;
}

/** A stored error's cause fields, each only when recorded. */
export function storedErrorCause(error: StoredError | null): { causeClass?: string; check?: string; fingerprint?: string } {
  return {
    ...(error?.causeClass === undefined ? {} : { causeClass: error.causeClass }),
    ...(error?.check === undefined ? {} : { check: error.check }),
    ...(error?.fingerprint === undefined ? {} : { fingerprint: error.fingerprint }),
  };
}

/** The cause columns of a span row (as `spanRowFromCall` writes them), each only when set. */
export function errorCauseFromRow(row: { readonly error_cause_class?: unknown; readonly error_check?: unknown; readonly error_fingerprint?: unknown }): { causeClass?: string; check?: string; fingerprint?: string } {
  return {
    ...(typeof row.error_cause_class === 'string' ? { causeClass: row.error_cause_class } : {}),
    ...(typeof row.error_check === 'string' ? { check: row.error_check } : {}),
    ...(typeof row.error_fingerprint === 'string' ? { fingerprint: row.error_fingerprint } : {}),
  };
}

/**
 * A span row (the columns `spanRowFromCall` writes) as the call list shows it:
 * the structured error signal only, never its message or any captured text.
 */
export function callRowFromSpanRow(row: Record<string, unknown>): CallRow {
  const kind = row['kind'];
  if (kind !== 'provider_call' && kind !== 'gateway_request_outcome') throw new Error('invalid stored observability span kind');
  const status = row['status'];
  if (status !== 'ok' && status !== 'error') throw new Error('invalid stored observability call status');
  return {
    ...tokenTotalsFromRow(row),
    id: String(row['id']),
    trajectoryId: String(row['trace_id']),
    kind,
    endpoint: String(row['endpoint']),
    provider: nullableString(row['provider']),
    model: nullableString(row['model']),
    ...(row['requested_model'] == null ? {} : { requestedModel: sanitizeRequestedModel(String(row['requested_model'])) ?? '' }),
    status,
    startedAt: String(row['started_at']),
    endedAt: nullableString(row['ended_at']),
    durationMs: nullableNumberColumn(row['duration_ms']),
    finishReason: nullableString(row['finish_reason']),
    error:
      status === 'error'
        ? {
            httpStatus: nullableNumberColumn(row['error_http_status']),
            code: nullableString(row['error_code']),
            type: nullableString(row['error_type']),
            retryable: row['error_retryable'] === null ? null : row['error_retryable'] === 1,
            ...errorCauseFromRow(row),
          }
        : null,
    keyId: nullableString(row['key_id']),
    userId: nullableString(row['user_id']),
    workspaceId: nullableString(row['workspace_id']),
    principalKind: principalKindColumn(row['principal_kind']),
    usageReported: row['total_tokens'] !== null,
    costReported: row['cost_usd'] !== null,
    tags: tagsColumn(row['tags_json']),
  };
}

/** A connection URL with its credentials blanked, for banners and logs. */
export function redactUrl(url: string, fallback: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return fallback;
  }
}

/** The list order: startedAt DESC, then id DESC. */
export function compareTraceOrder(left: { startedAt: string; id: string }, right: { startedAt: string; id: string }): number {
  if (left.startedAt !== right.startedAt) return left.startedAt < right.startedAt ? 1 : -1;
  if (left.id !== right.id) return left.id < right.id ? 1 : -1;
  return 0;
}

/**
 * The reference observability store. Traces are upserted from calls the way
 * the SQLite store's upsert does (earliest start, latest end, sticky error
 * status, sticky capture flag, first non-null identity), spans are replaced
 * by request id, and events accumulate per span.
 */
export function createInMemoryObservabilityStore(): ObservabilityWriteStore &
  ObservabilityReadModel &
  ObservabilityAttributionReadModel & { readonly calls: () => ReadonlyArray<StoredCall> } {
  const traces = new Map<string, TraceRow>();
  const spans = new Map<string, StoredCall>();
  const events: EventRow[] = [];
  let nextEventId = 0;
  let lastPrunedAt: string | null = null;

  function upsertTrace(call: StoredCall): void {
    const existing = traces.get(call.trajectoryId);
    if (existing === undefined) {
      traces.set(call.trajectoryId, {
        id: call.trajectoryId,
        otelTraceId: call.otelTraceId,
        title: call.title,
        status: call.status,
        agentName: call.agentName,
        projectId: call.projectId,
        projectName: call.projectName,
        endpoint: call.endpoint,
        keyHash: call.keyHash,
        keyLabel: call.keyLabel,
        startedAt: call.startedAt,
        endedAt: call.endedAt,
        tags: [...call.tags],
        captureText: call.captureText,
        sessionSource: call.sessionSource ?? null,
        clientTrajectoryId: call.clientTrajectoryId ?? null,
        sessionPrincipal: sessionPrincipalOf(call),
      });
      return;
    }
    existing.otelTraceId ??= call.otelTraceId;
    existing.projectId ??= call.projectId;
    existing.projectName ??= call.projectName;
    if (call.startedAt < existing.startedAt) existing.startedAt = call.startedAt;
    if (existing.endedAt === null) existing.endedAt = call.endedAt;
    else if (call.endedAt !== null && call.endedAt > existing.endedAt) existing.endedAt = call.endedAt;
    if (call.status === 'error') existing.status = 'error';
    if (call.captureText) existing.captureText = true;
  }

  function spansOf(traceId: string): StoredCall[] {
    return [...spans.values()]
      .filter((call) => call.trajectoryId === traceId)
      .sort((left, right) => (left.startedAt === right.startedAt ? (left.requestId < right.requestId ? -1 : 1) : left.startedAt < right.startedAt ? -1 : 1));
  }

  function traceMatches(trace: TraceRow, filters: TraceFilters): boolean {
    if (!inWindow(trace.startedAt, filters.since, filters.until)) return false;
    if (filters.status !== null && trace.status !== filters.status) return false;
    if (filters.agent !== null && trace.agentName !== filters.agent) return false;
    if (filters.project !== null && trace.projectId !== filters.project) return false;
    const traceSpans = spansOf(trace.id);
    if (filtersByAttribution(filters) && !traceSpans.some((span) => attributionMatches(span, filters))) return false;
    if (filters.provider !== null && !traceSpans.some((span) => span.provider === filters.provider)) return false;
    if (filters.model !== null && !traceSpans.some((span) => (span.model ?? span.requestedModel) === filters.model)) return false;
    if (filters.tag !== null && !trace.tags.includes(filters.tag)) return false;
    if (filters.requestId != null && !traceSpans.some((span) => span.requestId === filters.requestId)) return false;
    if (filters.sessions === 'sourced' && (trace.sessionSource === null || trace.sessionPrincipal === null || traceSpans.some((span) => principalKey(span) !== trace.sessionPrincipal) || !agreesWithSpans(trace, traceSpans))) return false;
    if (filters.sessions === 'grouped' && trace.sessionSource === null && traceSpans.length < 2) return false;
    if (filters.search !== null) {
      const needle = filters.search;
      const hit =
        contains(trace.id, needle) ||
        contains(trace.clientTrajectoryId, needle) ||
        contains(trace.title, needle) ||
        contains(trace.agentName, needle) ||
        contains(trace.projectId, needle) ||
        contains(trace.projectName, needle) ||
        trace.tags.some((tag) => contains(tag, needle)) ||
        traceSpans.some((span) => contains(span.provider, needle) || contains(span.model, needle));
      if (!hit) return false;
    }
    return true;
  }

  function spanMatches(span: StoredCall, filters: TraceFilters): boolean {
    if (!inWindow(span.startedAt, filters.since, filters.until)) return false;
    if (!attributionMatches(span, filters)) return false;
    if (filters.status !== null && span.status !== filters.status) return false;
    if (filters.agent !== null && span.agentName !== filters.agent) return false;
    if (filters.project !== null && span.projectId !== filters.project) return false;
    if (filters.provider !== null && span.provider !== filters.provider) return false;
    if (filters.model !== null && (span.model ?? span.requestedModel) !== filters.model) return false;
    if (filters.tag !== null && !span.tags.includes(filters.tag)) return false;
    if (filters.requestId != null && span.requestId !== filters.requestId) return false;
    if (filters.search !== null) {
      const needle = filters.search;
      const hit =
        contains(span.trajectoryId, needle) ||
        contains(span.model, needle) ||
        contains(span.agentName, needle) ||
        contains(span.provider, needle) ||
        contains(span.projectId, needle) ||
        contains(span.projectName, needle) ||
        span.tags.some((tag) => contains(tag, needle));
      if (!hit) return false;
    }
    return true;
  }

  function summarize(trace: TraceRow): TraceSummary {
    const traceSpans = spansOf(trace.id);
    return {
      ...(sumTotals(traceSpans)),
      id: trace.id,
      traceId: trace.otelTraceId,
      title: trace.title,
      status: trace.status,
      agentName: trace.agentName,
      projectId: trace.projectId,
      projectName: trace.projectName,
      endpoint: trace.endpoint,
      providers: [...new Set(traceSpans.flatMap((span) => span.provider === null ? [] : [span.provider]))].sort(),
      keyHash: trace.keyHash,
      keyLabel: trace.keyLabel,
      tags: [...trace.tags],
      startedAt: trace.startedAt,
      endedAt: trace.endedAt,
      responseTimeMs: responseTimeMs(trace.startedAt, trace.endedAt),
      callCount: traceSpans.length,
      toolCalls: traceSpans.reduce((sum, span) => sum + span.toolCalls, 0),
      errors: traceSpans.filter((span) => span.status === 'error').length,
      ...(trace.sessionSource === null ? {} : { sessionSource: trace.sessionSource }),
      ...(trace.clientTrajectoryId === null ? {} : { clientTrajectoryId: trace.clientTrajectoryId }),
    };
  }

  function spanDetail(span: StoredCall, serverCapture: boolean): SpanDetail {
    const gate = serverCapture && span.captureText;
    const error =
      span.status === 'error'
        ? {
            httpStatus: span.error?.httpStatus ?? null,
            code: span.error?.code ?? null,
            type: span.error?.type ?? null,
            retryable: span.error?.retryable ?? null,
            ...(gate && span.error?.message != null ? { message: span.error.message } : {}),
            ...storedErrorCause(span.error),
          }
        : null;
    return {
      ...sumTotals([span]),
      id: span.requestId,
      trajectoryId: span.trajectoryId,
      ...(span.kind === undefined || span.kind === 'provider_call' ? {} : { kind: 'gateway_request_outcome' as const }),
      provider: span.provider,
      model: span.model,
      ...(span.requestedModel == null ? {} : { requestedModel: span.requestedModel }),
      agentName: span.agentName,
      endpoint: span.endpoint,
      status: span.status,
      keyHash: span.keyHash,
      keyLabel: span.keyLabel,
      startedAt: span.startedAt,
      endedAt: span.endedAt,
      durationMs: span.durationMs,
      finishReason: span.finishReason,
      reportedUsage: {
        inputTokens: span.usage.inputTokens,
        outputTokens: span.usage.outputTokens,
        totalTokens: span.usage.totalTokens,
        cachedInputTokens: span.usage.cachedInputTokens,
        cacheCreationInputTokens: span.usage.cacheCreationInputTokens,
        reasoningOutputTokens: span.usage.reasoningOutputTokens,
        costUsd: span.usage.costUsd,
      },
      tags: [...span.tags],
      requestSummary: span.requestShape === null ? null : (span.requestShape as RequestSummary),
      error,
      captureText: span.captureText,
      toolCallNames: [...span.toolCallNames],
      ...(gate && span.requestJson !== null ? { request: parseJsonColumn(span.requestJson) } : {}),
      ...(gate && span.responseJson !== null ? { response: parseJsonColumn(span.responseJson) } : {}),
    };
  }

  function eventDetail(event: EventRow, serverCapture: boolean): TraceEventDetail {
    const gate = serverCapture && event.dataJson !== null;
    return {
      id: event.id,
      requestId: event.spanId,
      at: event.at,
      stage: event.stage,
      provider: event.provider,
      model: event.model,
      ...(gate ? { data: parseJsonColumn(event.dataJson) } : {}),
    };
  }

  function deleteTrace(id: string): void {
    traces.delete(id);
    for (const [requestId, span] of spans) if (span.trajectoryId === id) spans.delete(requestId);
    for (let index = events.length - 1; index >= 0; index -= 1) if (events[index]!.traceId === id) events.splice(index, 1);
  }

  function orderedTraces(): TraceRow[] {
    return [...traces.values()].sort(compareTraceOrder);
  }

  function storageBytes(): number {
    return [...spans.values()].reduce((sum, span) => sum + JSON.stringify(span).length, 0) + [...traces.values()].reduce((sum, trace) => sum + JSON.stringify(trace).length, 0);
  }

  return {
    calls: () => [...spans.values()],
    recordBatch(calls) {
      for (const input of calls) {
        assertStoredCallShape(input);
        const requestedModel = sanitizeRequestedModel(input.requestedModel);
        const call = input.requestedModel === undefined ? input : { ...input, requestedModel };
        upsertTrace(call);
        const previous = spans.get(call.requestId);
        spans.set(call.requestId, call);
        // A re-recorded span replaces the earlier one whole, and its trace's
        // status, times and project follow the spans it now holds.
        for (const traceId of new Set([call.trajectoryId, ...(previous === undefined ? [] : [previous.trajectoryId])])) {
          const trace = traces.get(traceId);
          const held = spansOf(traceId);
          if (trace === undefined) continue;
          const fields = fieldsFromSpans(held);
          trace.status = fields.status;
          if (held.length > 0) Object.assign(trace, { startedAt: fields.startedAt, endedAt: fields.endedAt, projectId: fields.projectId, projectName: fields.projectName });
        }
        for (let index = events.length - 1; index >= 0; index -= 1) if (events[index]!.spanId === call.requestId) events.splice(index, 1);
        for (const event of call.events) {
          nextEventId += 1;
          events.push({ ...event, id: nextEventId, spanId: call.requestId, traceId: call.trajectoryId });
        }
      }
    },
    fillCosts(costs) {
      assertSpanCosts(costs);
      let changed = 0;
      for (const { requestId, costUsd } of costs) {
        const span = spans.get(requestId);
        if (span === undefined || (span.kind !== undefined && span.kind !== 'provider_call') || span.usage.totalTokens === null || span.usage.costUsd !== null) continue;
        spans.set(requestId, { ...span, usage: { ...span.usage, costUsd } });
        changed += 1;
      }
      return changed;
    },
    stats() {
      const ordered = orderedTraces();
      return {
        traces: traces.size,
        spans: spans.size,
        oldestStartedAt: ordered.length === 0 ? null : ordered[ordered.length - 1]!.startedAt,
        newestStartedAt: ordered.length === 0 ? null : ordered[0]!.startedAt,
        storageBytes: storageBytes(),
        lastPrunedAt,
      };
    },
    prune(now, bounds) {
      let deleted = 0;
      if (bounds.maxAgeSeconds !== null && bounds.maxAgeSeconds > 0) {
        const cutoff = new Date(now.getTime() - bounds.maxAgeSeconds * 1000).toISOString();
        for (const trace of [...traces.values()]) {
          if (trace.startedAt < cutoff) {
            deleteTrace(trace.id);
            deleted += 1;
          }
        }
      }
      if (bounds.maxTraces !== null && bounds.maxTraces >= 0) {
        for (const trace of orderedTraces().slice(bounds.maxTraces)) {
          deleteTrace(trace.id);
          deleted += 1;
        }
      }
      if (bounds.maxBytes !== null && bounds.maxBytes > 0) {
        while (storageBytes() > bounds.maxBytes && traces.size > 1) {
          const oldest = orderedTraces().at(-1)!;
          deleteTrace(oldest.id);
          deleted += 1;
        }
      }
      lastPrunedAt = now.toISOString();
      return deleted;
    },
    close() {
      // Nothing to release.
    },
    async listTraces(query) {
      const matching = orderedTraces().filter((trace) => traceMatches(trace, query.filters));
      const page = (query.after === null ? matching : matching.filter((trace) => compareTraceOrder(trace, query.after!) > 0)).slice(0, query.limit + 1);
      const hasMore = page.length > query.limit;
      const rows = hasMore ? page.slice(0, query.limit) : page;
      const matchingSpans = matching.flatMap((trace) => spansOf(trace.id));
      return {
        data: rows.map(summarize),
        hasMore,
        summary: {
          ...(sumTotals(matchingSpans)),
          trajectories: matching.length,
          errorTrajectories: matching.filter((trace) => trace.status === 'error').length,
          spans: matchingSpans.length,
          unpricedCalls: countUnpricedCalls(matchingSpans),
        },
      };
    },
    async getTraceDetail(id, captureText) {
      const trace = traces.get(id);
      if (trace === undefined) return undefined;
      const traceEvents = events
        .filter((event) => event.traceId === id)
        .sort((left, right) => (left.at === right.at ? left.id - right.id : left.at < right.at ? -1 : 1));
      return {
        ...summarize(trace),
        captureText: trace.captureText,
        calls: spansOf(id).map((span) => spanDetail(span, captureText)),
        events: traceEvents.map((event) => eventDetail(event, captureText)),
      };
    },
    async usageRollup(groupBy, filters) {
      // A providerless gateway rejection is request observability, not an LLM
      // call. It stays visible in trace details but never inflates usage.
      const matching = [...spans.values()].filter((span) => span.kind !== 'gateway_request_outcome' && spanMatches(span, filters));
      const groups = new Map<string, StoredCall[]>();
      const keysOf = (span: StoredCall): string[] => {
        switch (groupBy) {
          case 'agent':
            return [span.agentName === null || span.agentName === '' ? 'unknown' : span.agentName];
          case 'model':
            return span.model === null ? [] : [span.model];
          case 'provider':
            return span.provider === null ? [] : [span.provider];
          case 'key':
            return [groupKey(span)];
          case 'tag':
            return [...span.tags];
          case 'project':
            return [span.projectId === null || span.projectId === '' ? 'unknown' : span.projectId];
          case 'user':
            return [attributionGroup(attributionOf(span).userId, attributionOf(span).principalKind)];
          case 'workspace':
            return [attributionGroup(attributionOf(span).workspaceId, attributionOf(span).principalKind)];
          default:
            return ['unknown'];
        }
      };
      for (const span of matching) {
        for (const key of keysOf(span)) {
          const group = groups.get(key) ?? [];
          group.push(span);
          groups.set(key, group);
        }
      }
      const data: UsageRollupRow[] = [...groups.entries()]
        .map(([name, group]) => ({ ...sumTotals(group), name, calls: group.length, unpricedCalls: countUnpricedCalls(group) }))
        .sort((left, right) => (left.calls === right.calls ? (left.name < right.name ? -1 : 1) : right.calls - left.calls));
      return { data, summary: { ...(sumTotals(matching)), calls: matching.length, unpricedCalls: countUnpricedCalls(matching) } };
    },
    async usageSeries(query) {
      // Both kinds: refusals count as `rejected`, and their null usage leaves
      // the token sums unchanged.
      const matching = [...spans.values()].filter((span) => spanMatches(span, query.filters));
      const cells = new Map<string, { readonly bucket: string; readonly name: string; readonly calls: StoredCall[] }>();
      for (const span of matching) {
        const bucket = seriesBucket(span.startedAt, query.interval);
        const names = query.groupBy === null ? [GROUP_ALL] : seriesGroupKeys(span, query.groupBy);
        for (const name of names) {
          const key = JSON.stringify([bucket, name]);
          const cell = cells.get(key) ?? { bucket, name, calls: [] };
          cell.calls.push(span);
          cells.set(key, cell);
        }
      }
      return [...cells.values()]
        .map((cell): UsageSeriesRow => {
          const providerCalls = cell.calls.filter((call) => call.kind !== 'gateway_request_outcome');
          return { ...sumTotals(providerCalls), ...coverageOf(cell.calls), bucket: cell.bucket, name: cell.name, rejected: cell.calls.length - providerCalls.length };
        })
        .sort((left, right) => (left.bucket === right.bucket ? (left.name < right.name ? -1 : left.name > right.name ? 1 : 0) : left.bucket < right.bucket ? -1 : 1));
    },
    async listCalls(query) {
      const matching = [...spans.values()]
        .filter((span) => spanMatches(span, query.filters) && (query.kind === null || (span.kind ?? 'provider_call') === query.kind))
        .map((span) => ({ span, position: { startedAt: span.startedAt, id: span.requestId } }))
        .sort((left, right) => compareTraceOrder(left.position, right.position));
      const after = query.after;
      const page = (after === null ? matching : matching.filter((entry) => compareTraceOrder(entry.position, after) > 0)).slice(0, query.limit + 1);
      const hasMore = page.length > query.limit;
      const rows = hasMore ? page.slice(0, query.limit) : page;
      const providerCalls = matching.map((entry) => entry.span).filter((span) => span.kind !== 'gateway_request_outcome');
      return {
        data: rows.map((entry) => callRow(entry.span)),
        hasMore,
        summary: { ...sumTotals(providerCalls), calls: providerCalls.length, coverage: coverageOf(providerCalls), refused: matching.length - providerCalls.length },
      };
    },
  };
}

/** The rollup's key group: key id first, then label, then hash. */
function groupKey(span: StoredCall): string {
  const keyId = attributionOf(span).keyId;
  if (keyId !== null && keyId !== '') return keyId;
  if (span.keyLabel !== null && span.keyLabel !== '') return span.keyLabel;
  return span.keyHash !== null && span.keyHash !== '' ? span.keyHash : 'unknown';
}

function seriesGroupKeys(span: StoredCall, groupBy: UsageGroupBy): readonly string[] {
  const attribution = attributionOf(span);
  switch (groupBy) {
    case 'agent':
      return [span.agentName === null || span.agentName === '' ? 'unknown' : span.agentName];
    case 'model':
      return [span.model ?? 'unknown'];
    case 'provider':
      return [span.provider ?? 'unknown'];
    case 'key':
      return [groupKey(span)];
    case 'tag':
      return [...span.tags];
    case 'project':
      return [span.projectId === null || span.projectId === '' ? 'unknown' : span.projectId];
    case 'user':
      return [attributionGroup(attribution.userId, attribution.principalKind)];
    case 'workspace':
      return [attributionGroup(attribution.workspaceId, attribution.principalKind)];
  }
}

function callRow(span: StoredCall): CallRow {
  const attribution = attributionOf(span);
  return {
    ...sumTotals([span]),
    id: span.requestId,
    trajectoryId: span.trajectoryId,
    kind: span.kind ?? 'provider_call',
    endpoint: span.endpoint,
    provider: span.provider,
    model: span.model,
    ...(span.requestedModel == null ? {} : { requestedModel: span.requestedModel }),
    status: span.status,
    startedAt: span.startedAt,
    endedAt: span.endedAt,
    durationMs: span.durationMs,
    finishReason: span.finishReason,
    // The status decides, as in the span detail: a stored row cannot tell an
    // absent error from one whose every field is null.
    error:
      span.status === 'error'
        ? { httpStatus: span.error?.httpStatus ?? null, code: span.error?.code ?? null, type: span.error?.type ?? null, retryable: span.error?.retryable ?? null, ...storedErrorCause(span.error) }
        : null,
    ...attribution,
    usageReported: span.usage.totalTokens !== null,
    costReported: span.usage.costUsd !== null,
    tags: [...span.tags],
  };
}
