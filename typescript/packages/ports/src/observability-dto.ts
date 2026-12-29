// DASH0 — versioned read-API DTOs for the gateway's embedded observability
// store (`/observability/v1/*`). These are the wire contracts the gateway
// server PRODUCES and the browser dashboard PARSES. They live in this package,
// beside the read-model port that returns them, so the gateway, the storage
// adapters and the dashboard all import them from their owner
// (`@tokedex/ports/observability-dto`) and none of them depends on the
// dashboard to read them.
//
// This module is TYPE-ONLY: it exports no runtime values, so it is fully erased
// by tsc, and the package exports it with a `types` condition only. That keeps
// it safe to `import type` from the dashboard's verbatim-served client module
// (which may never carry a runtime import of a sibling — see its client.ts
// header).
//
// FIELD NAMES were taken 1:1 from the since-removed standalone console's shapes
// (`TrajectoryView` / `TraceCall` / `TraceEventView` / `UsageGroup` /
// `ObservabilityTotals`). These are still a NEW, VERSIONED,
// SECRET-FREE contract — the only deliberate divergences from the console shapes
// are:
//   - Secret-free: never a raw key — only `keyHash` / `keyLabel`.
//   - Text-gated: no prompt/completion/tool text in ANY list DTO; the text
//     fields on detail DTOs (`request` / `response` / `error` payload /
//     `TraceEventDetail.data`) are present ONLY when the owning row's
//     `captureText` is true AND the server text-capture switch is on — else
//     absent entirely. `requestSummary` is non-text metadata and is ALWAYS
//     present.
//   - Projects: `projectId` / `projectName` (from x-tokedex-project-id /
//     x-tokedex-project-name, or mirrored OTLP `tokedex.project.*` attrs) are
//     ADDITIVE-OPTIONAL on TraceSummary/TraceDetail — present (possibly null)
//     on a current gateway, absent from an older one — powering the console's
//     project scope dropdown + the `project` usage rollup dimension.
//   - Additive-only within v1: consumers ignore unknown fields; new fields are
//     optional/defaulted. A breaking change mints `v2` + a new route prefix.

// The single pinned schema version for every DTO below.
export type ObservabilityApiVersion = 'v1';

// --- list envelope + cursor -------------------------------------------------

// The pinned list envelope: `{ object: "list", data, page }`, matching the
// control-plane list style. Concrete endpoint responses (`TraceListResponse`,
// `UsageRollupResponse`) extend this with a scope-wide `summary` block.
export interface ObservabilityList<T> {
  readonly object: 'list';
  readonly data: ReadonlyArray<T>;
  readonly page: ObservabilityPage;
}

// Opaque, keyset-based pagination. `next` is a base64url token the client echoes
// back verbatim as `?cursor=`; it is NOT an offset and carries no meaning to the
// client. `null` means no further pages (equivalently `hasMore === false`). See
// the DASH0 contract doc for cursor stability under retention pruning.
export interface ObservabilityPage {
  readonly next: string | null;
  readonly hasMore: boolean;
  readonly limit: number;
}

// Token + cost accounting, flat, mirroring the console's `UsageGroup` /
// `TraceCall` / `ObservabilityTotals` fields. `cacheCreationInputTokens` ==
// "cache write"; `nonCachedInputTokens` is derived (max(input − cached −
// cacheCreation, 0)) and clamped at source. Reused by summary/rollup shapes.
export interface TokenTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly nonCachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationInputTokens: number;
  readonly reasoningOutputTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number;
}

// --- traces -----------------------------------------------------------------

// One row in the trace list (`GET /observability/v1/traces`). A "trace" is the
// console's trajectory. `id` = the store's trace id; `traceId` = the upstream
// OTLP trace id when correlated (same meaning as `TrajectoryView.traceId`). Flat
// token fields, no text.
export interface TraceSummary extends TokenTotals {
  readonly id: string;
  readonly traceId: string | null;
  readonly title: string;
  readonly status: string;
  readonly agentName: string | null;
  // Project identity for the project scope dropdown + `project` usage rollup.
  // ADDITIVE-OPTIONAL: present (possibly null) on a current gateway, absent from
  // an older one. `projectId` is the filter/group key; `projectName` is display.
  readonly projectId?: string | null;
  readonly projectName?: string | null;
  readonly endpoint: string | null;
  readonly providers: ReadonlyArray<string>;
  readonly keyHash: string | null;
  readonly keyLabel: string | null;
  readonly tags: ReadonlyArray<string>;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly responseTimeMs: number | null;
  // The span/LLM-call count for this trace (console `callCount`; counted as
  // "spans" in scope totals — same entity, console vocabulary keeps both names).
  readonly callCount: number;
  // Aggregate of TOOL CALLS EMITTED by the model across this trace's spans (the
  // console's trace-table `tool_calls` column). Authoritative source is the count
  // of tool_call / function_call items in each span's RESPONSE, computed and
  // persisted as a per-span numeric METRIC at ingest — NOT read from captured
  // response text — so it is present regardless of `captureText`, exactly like
  // token counts. This is NOT `requestSummary.toolCount` (tools OFFERED in the
  // request, a different quantity). See the DASH0 doc for the ingest dependency.
  readonly toolCalls: number;
  // Count of this trace's spans whose `status` is 'error' (a superset of the
  // console list's 0/1 status flag). Pure read-side aggregate over the stored
  // per-span status — capture-independent, no ingest change.
  readonly errors: number;
  // Present only on a trace the gateway grouped into a session (the TypeScript
  // gateway): where the grouping came from (`header`, `claude-code`, `codex`,
  // or `otlp` for ingested spans) and the id the client gave the session.
  readonly sessionSource?: string;
  readonly clientTrajectoryId?: string;
}

// The full trace response (`GET /observability/v1/traces/:id`): the summary
// spread plus its spans (`calls`, console vocabulary) and timeline `events`.
// `captureText` reports whether text was retained for this trace.
//
// With user management on the detail also carries `money`, and a reader
// scoped to some keys, people or workspaces is shown only its own spans and
// their events, with the totals recomputed from them. Under `money: 'hidden'`
// every `costUsd` (the totals', each call's and its `reportedUsage`'s) is
// absent.
export interface TraceDetail extends TraceSummary {
  readonly captureText: boolean;
  readonly calls: ReadonlyArray<SpanDetail>;
  readonly events: ReadonlyArray<TraceEventDetail>;
  readonly money?: MoneyMode;
}

// Non-text shape metadata about a request — ALWAYS present (no prompt content).
// Mirrors the ingest `requestSummary` block.
export interface RequestSummary {
  readonly messageCount: number;
  readonly hasTools: boolean;
  readonly hasImages: boolean;
  readonly hasReasoning: boolean;
  readonly toolCount: number;
}

// Bounded error info — the provider's freeform error text is treated as
// UNTRUSTED and potentially secret-bearing (it can echo prompt content, keys, or
// internal detail), so it is redacted by default and split from the structured
// signal:
//   - The STRUCTURED fields (`httpStatus`, `code`, `type`, `retryable`) are
//     always present when a span errored and are SECRET-FREE. `code` / `type`
//     are read ONLY from the provider error's own structured JSON fields
//     (e.g. OpenAI-shaped `error.code` / `error.type`) — never substring-scraped
//     out of freeform text, which would risk leaking the very text we redact.
//   - `message` is the freeform provider text and is CAPTURE-GATED exactly like
//     `request` / `response`: present only when the span's `captureText` is true
//     AND the server text-capture switch is on; otherwise absent.
export interface SpanError {
  // Numeric HTTP status of the failed upstream call; null when not known.
  readonly httpStatus: number | null;
  // Provider error code, from a structured JSON field only; null if none.
  readonly code: string | null;
  // Provider error type/category, from a structured JSON field only; null if none.
  readonly type: string | null;
  // Whether the error is retryable, when cleanly derivable (e.g. from HTTP
  // status class or a structured retry signal); null when it cannot be told.
  readonly retryable: boolean | null;
  // Freeform provider text; text-bearing, present ONLY under capture (see above).
  readonly message?: string;
  // Present only on a gateway `internal_error`, and never text the error
  // carried: the thrown class, its first in-repo frame as `file:function`, and
  // a hash of the class and top three in-repo frames that groups repeats.
  readonly causeClass?: string;
  readonly check?: string;
  readonly fingerprint?: string;
}

// One span within a trace (the console's `TraceCall`). `trajectoryId` links to
// the parent `TraceSummary.id`. Flat token fields. `requestSummary` is non-text
// and always present; `request` / `response` are RAW TEXT and appear ONLY when
// `captureText` is true and the server text-capture switch is on.
export interface SpanDetail extends TokenTotals {
  readonly id: string;
  readonly trajectoryId: string;
  /** Absent on rows written before outcome records existed; provider_call is the historical default. */
  readonly kind?: 'provider_call' | 'gateway_request_outcome';
  /** Null only when `kind` is gateway_request_outcome. */
  readonly provider: string | null;
  /** Null only when `kind` is gateway_request_outcome. */
  readonly model: string | null;
  /** Sanitised client text on model_not_found refusals, not a served model. */
  readonly requestedModel?: string;
  readonly agentName: string | null;
  readonly endpoint: string;
  readonly status: string;
  readonly keyHash: string | null;
  readonly keyLabel: string | null;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly durationMs: number | null;
  readonly finishReason: string | null;
  /**
   * Provider-reported usage, preserving every unknown component as null.
   * The legacy flat totals remain for v1 dashboard aggregation compatibility.
   */
  readonly reportedUsage?: {
    readonly inputTokens: number | null;
    readonly outputTokens: number | null;
    readonly totalTokens: number | null;
    readonly cachedInputTokens: number | null;
    readonly cacheCreationInputTokens: number | null;
    readonly reasoningOutputTokens: number | null;
    readonly costUsd: number | null;
  };
  readonly tags: ReadonlyArray<string>;
  readonly requestSummary: RequestSummary | null;
  readonly error: SpanError | null;
  readonly captureText: boolean;
  // Emitted tool-call NAMES for this span, in emission order (repeats preserved,
  // so `toolCallNames.length` matches the trace-table `toolCalls` count). Tool
  // names are developer-defined IDENTIFIERS (the same class as `agentName` /
  // `model`, and OTel GenAI's `gen_ai.tool.name`), derived as a per-span metric
  // at ingest — NOT from captured text — so they are ALWAYS present regardless of
  // `captureText`. Tool ARGUMENTS and RESULTS are content and stay capture-gated
  // (they ride `response`, never this field). ADDITIVE-OPTIONAL: present (a
  // possibly-empty array) on a current gateway, ABSENT from a pre-tool-names
  // gateway/row — consumers that don't see it fall back to the counts-only view.
  readonly toolCallNames?: ReadonlyArray<string>;
  // Text-bearing; present only under capture (see above).
  readonly request?: unknown;
  readonly response?: unknown;
}

// A timeline stage event for a span (the console's `TraceEventView`), driving the
// Timeline tab. `requestId` is the owning span id. `data` is text-bearing and
// present ONLY under capture.
export interface TraceEventDetail {
  readonly id: number;
  readonly requestId: string;
  readonly at: string;
  readonly stage: string;
  readonly provider: string;
  readonly model: string;
  readonly data?: unknown;
}

// Scope-wide summary for the trace list — the stat-tile source. Aggregated over
// the WHOLE filtered scope (every applied filter), NOT the returned page, so
// tiles stay correct under cursor capping. Mirrors `ObservabilityTotals`.
export interface TraceScopeSummary extends TokenTotals {
  readonly trajectories: number;
  readonly errorTrajectories: number;
  readonly spans: number;
  /** Calls with recorded usage but no cost, so `costUsd` is a partial total. Older servers omit it. */
  readonly unpricedCalls?: number;
}

// `GET /observability/v1/traces` response: list envelope + always-present
// scope summary.
export interface TraceListResponse extends ObservabilityList<TraceSummary> {
  readonly summary: TraceScopeSummary;
}

// --- usage rollups ----------------------------------------------------------

// The dimensions a usage rollup can group by (`GET /observability/v1/usage`).
// `key` groups by `keyId ?? keyLabel ?? keyHash` — never a raw key. `project`
// groups by `projectId` (additive value; older clients that don't request it
// are unaffected, and the `parseGroupBy` reader tolerates it). `user` and
// `workspace` group by attribution and are served only with user management
// on; unattributed rows group as `__unattributed__`, attributed rows with no
// owner or container as `__unassigned__`.
export type UsageGroupBy = 'agent' | 'model' | 'provider' | 'key' | 'tag' | 'project' | 'user' | 'workspace';

// One grouped row (the console's `UsageGroup`). `name` is the group's display
// name for the chosen dimension. Flat token fields.
export interface UsageRollupRow extends TokenTotals {
  readonly name: string;
  readonly calls: number;
  /** Calls with recorded usage but no cost, so `costUsd` is a partial total. Older servers omit it. */
  readonly unpricedCalls?: number;
}

// Scope-wide usage summary — the "ALL" bucket, aggregated over the whole
// filtered window (not just the returned rows). Stat-tile source for Usage.
export interface UsageScopeSummary extends TokenTotals {
  readonly calls: number;
  /** Calls with recorded usage but no cost, so `costUsd` is a partial total. Older servers omit it. */
  readonly unpricedCalls?: number;
}

// The resolved time window a rollup covers (echoes the request's since/until).
export interface UsageWindow {
  readonly since: string | null;
  readonly until: string | null;
}

// `GET /observability/v1/usage` response: a list of grouped rows plus the
// grouping dimension, the always-present scope summary, and the window.
export interface UsageRollupResponse extends ObservabilityList<UsageRollupRow> {
  readonly groupBy: UsageGroupBy;
  readonly summary: UsageScopeSummary;
  readonly window: UsageWindow;
}

// --- attributed reads (user management) -------------------------------------
//
// Served by the TypeScript gateway, whose user management attributes every
// call to the inference key that authenticated it (never to a request
// header): the key's public id, its owner principal, its container and its
// owner kind. The wire above is what a gateway without user management (the
// Python and Rust gateways) serves: these shapes are new responses, or
// additions such a gateway never emits.

/** The authenticated key's owner kind; `none` is an unowned key. */
export type SpanPrincipalKind = 'personal' | 'service' | 'none';

/**
 * How amounts read for this principal: `raw` cost, or `hidden`, which
 * withholds every amount, so every `costUsd` is absent. Token counts are
 * never redacted.
 */
export type MoneyMode = 'raw' | 'hidden';

/** `costUsd` present unless the response's `money` is `hidden`. */
export type Priced<T extends { readonly costUsd: number }> = Omit<T, 'costUsd'> & { readonly costUsd?: number };

/**
 * How far the numbers can be trusted: of the provider calls counted, how many
 * reported usage (tokens), how many were priced, and how many errored. An
 * unpriced call adds tokens but no cost, so `calls - costReported` is the
 * number of calls the cost leaves out.
 */
export interface UsageCoverage {
  readonly calls: number;
  readonly usageReported: number;
  readonly costReported: number;
  readonly errored: number;
}

/** `deleted` is an id nothing names any more (a purged key, a removed owner). */
export type AttributionEntityState = 'active' | 'disabled' | 'expired' | 'revoked' | 'deleted';

/** A name resolved when the report was read, so a rename shows at once and history survives a deletion. */
export interface AttributionEntityRef {
  readonly name: string | null;
  readonly state: AttributionEntityState;
}

/**
 * Names for the ids a response carries, and only those. The reserved group
 * names (`__unassigned__`, `__unattributed__`, `__other__`, `__all__`) are
 * never looked up.
 */
export interface AttributionDirectoryView {
  readonly keys: Readonly<Record<string, AttributionEntityRef>>;
  readonly users: Readonly<Record<string, AttributionEntityRef>>;
  readonly workspaces: Readonly<Record<string, AttributionEntityRef>>;
}

export interface AttributedUsageRollupRow extends Priced<TokenTotals> {
  readonly name: string;
  readonly calls: number;
  readonly coverage: UsageCoverage;
}

export interface AttributedUsageScopeSummary extends Priced<TokenTotals> {
  readonly calls: number;
  readonly coverage: UsageCoverage;
}

// `GET /observability/v1/usage` with user management on: the same envelope,
// with coverage on every row and on the summary, the money mode, and the
// names of the keys, people and workspaces the rows are grouped by.
export interface AttributedUsageRollupResponse extends ObservabilityList<AttributedUsageRollupRow> {
  readonly groupBy: UsageGroupBy;
  readonly summary: AttributedUsageScopeSummary;
  readonly window: UsageWindow;
  readonly money: MoneyMode;
  readonly directory: AttributionDirectoryView;
}

/** UTC buckets: a bucket is named by its start, a canonical ISO timestamp. */
export type UsageSeriesInterval = 'minute' | 'hour' | 'day';

/** What the top-N series are ranked by over the whole window. */
export type UsageSeriesRank = 'calls' | 'costUsd' | 'totalTokens';

/** One cell: provider-call totals and coverage, and gateway refusals (`rejected`), which carry no usage. */
export interface UsageSeriesPoint extends Priced<TokenTotals>, UsageCoverage {
  readonly rejected: number;
}

export interface UsageSeriesBucketPoint extends UsageSeriesPoint {
  readonly bucket: string;
}

/** One group's series: sparse points in ascending bucket order, and its window totals. */
export interface UsageSeries {
  /**
   * A group key, `__all__` without a group-by, or `__other__` for everything
   * past the top N, a group whose own name is `__other__` included.
   */
  readonly name: string;
  readonly totals: UsageSeriesPoint;
  readonly points: ReadonlyArray<UsageSeriesBucketPoint>;
}

// `GET /observability/v1/usage/series`. `window.since` is floored to its
// bucket and `window.until` is exclusive; `buckets` lists every bucket start
// in the window (dense), while each series' points are sparse.
export interface UsageSeriesResponse {
  readonly object: 'usage_series';
  readonly apiVersion: ObservabilityApiVersion;
  readonly interval: UsageSeriesInterval;
  readonly window: { readonly since: string; readonly until: string };
  readonly buckets: ReadonlyArray<string>;
  readonly groupBy: UsageGroupBy | null;
  readonly rankBy: UsageSeriesRank;
  readonly top: number;
  readonly series: ReadonlyArray<UsageSeries>;
  readonly summary: UsageSeriesPoint;
  readonly money: MoneyMode;
  readonly directory: AttributionDirectoryView;
}

/** Who a call is attributed to; every field null for a call made before user management. */
export interface CallAttribution {
  readonly keyId: string | null;
  readonly userId: string | null;
  readonly workspaceId: string | null;
  readonly principalKind: SpanPrincipalKind | null;
}

/** The structured half of a failed call's error (as on `SpanError`), never its freeform message. */
export type CallError = Omit<SpanError, 'message'>;

/**
 * One span as the call list shows it, never with captured text. `error` is
 * present exactly when `status` is `error`. `usageReported` and
 * `costReported` say whether its provider reported tokens and a price: an
 * unpriced call's `costUsd` is 0 without being free.
 */
export interface CallSummary extends Priced<TokenTotals>, CallAttribution {
  readonly id: string;
  readonly kind: 'provider_call' | 'gateway_request_outcome';
  readonly status: 'ok' | 'error';
  readonly error: CallError | null;
  readonly trajectoryId: string;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly durationMs: number | null;
  readonly endpoint: string;
  readonly provider: string | null;
  readonly model: string | null;
  readonly requestedModel?: string;
  readonly finishReason: string | null;
  readonly tags: ReadonlyArray<string>;
  readonly usageReported: boolean;
  readonly costReported: boolean;
}

// `GET /observability/v1/traces` with user management on: the same list,
// read only by install-scope readers, with its amounts in the reader's money
// mode, since reading every trace is not always reading their cost. Under
// `money: 'hidden'` every `costUsd` is absent.
export interface AttributedTraceListResponse extends ObservabilityList<Priced<TraceSummary>> {
  readonly summary: Priced<TraceScopeSummary>;
  readonly money: MoneyMode;
}

// `GET /observability/v1/calls`: newest first, keyset-paged like the trace
// list, with provider-call totals and coverage over every matching call.
export interface CallListResponse extends ObservabilityList<CallSummary> {
  // `refused` counts the matching requests the gateway refused, which the
  // usage totals leave out; an older gateway omits it.
  readonly summary: AttributedUsageScopeSummary & { readonly refused?: number };
  readonly money: MoneyMode;
  readonly directory: AttributionDirectoryView;
}

// --- store status -----------------------------------------------------------

// Coarse store health for the dashboard's status banner.
//   'ok'       — store enabled and healthy
//   'degraded' — enabled but shedding/unhealthy (see `ingest`)
//   'disabled' — embedded store off
export type StoreState = 'ok' | 'degraded' | 'disabled';

// `GET /observability/v1/status`: whether the embedded store is on, its size,
// retention posture, and — per the hot-path-isolation rule — degraded-capture
// health rather than silent drops.
export interface StoreStatus {
  readonly object: 'observability_status';
  readonly apiVersion: ObservabilityApiVersion;
  readonly state: StoreState;
  readonly enabled: boolean;
  // The RESOLVED global observability switch — env (`TOKEDEX_OBSERVABILITY`,
  // alias `TOKEDEX_OBSERVABILITY_STORE`) > `server.observability.enabled` >
  // the built-in default, which is ON. NOT the raw persisted config
  // boolean: an env opt-out reads `configEnabled:false` even with the config key
  // set true, because that is what the operator will actually get on restart.
  // Distinct from the runtime `enabled` (whether the store is live THIS process).
  // Additive-optional. It lets the dashboard tell a real opt-out
  // (`enabled:false`, `configEnabled:false` → show the Enable button) apart from
  // "on, but the store isn't up" (`enabled:false`, `configEnabled:true` → show
  // the restart note) — which now covers TWO situations: a pending restart after
  // `PUT /control/observability`, and a store that failed to open (default-ON
  // means the open is attempted on every boot). The always-mounted disabled read
  // app serves it; when the store is live it is redundant with `enabled:true` and
  // may be omitted.
  readonly configEnabled?: boolean;
  // The server-side text-capture master switch (raw text persisted at all).
  readonly captureText: boolean;
  readonly traces: number;
  readonly spans: number;
  readonly oldestStartedAt: string | null;
  readonly newestStartedAt: string | null;
  readonly storageBytes: number | null;
  readonly retention: RetentionStatus;
  readonly ingest: IngestHealth;
}

export interface RetentionStatus {
  readonly maxAgeSeconds: number | null;
  readonly maxBytes: number | null;
  readonly maxTraces: number | null;
  readonly lastPrunedAt: string | null;
}

// Bounded-queue drain health. `degraded` is true whenever the store is dropping
// or otherwise unhealthy; `droppedEvents` counts spans/events shed to protect
// the inference hot path (a full/blocked store never fails a request).
export interface IngestHealth {
  readonly queueDepth: number;
  readonly queueCapacity: number;
  readonly droppedEvents: number;
  readonly degraded: boolean;
  readonly lastErrorAt: string | null;
}
