// The `/observability/v1/*` read API (DASH2) — a THIRD HTTP surface beside the
// data plane (`/v1/*`) and control plane (`/control/*`). Read-only (GET only),
// master-key gated EXACTLY like the control plane (reusing its `requireMasterKey`
// — a virtual key is rejected), serving the embedded observability store. With
// user management on, the standalone root's single gate authorizes it instead,
// and it also serves the attributed reports (`attributed.ts`), each held to the
// reader's reach and shown in the money mode `redactMoney` allows.
//
// It never blurs planes: no config mutations here, no inference. Errors use the
// same OpenAI-shaped envelope `{ error: { message, type, code } }` as the rest
// of the gateway.

import { Hono, type Context } from 'hono';
import type {
  AttributedTraceListResponse,
  AttributedUsageRollupResponse,
  AttributionDirectoryView,
  CallListResponse,
  StoreStatus,
  TraceListResponse,
  UsageRollupResponse,
  UsageSeriesInterval,
  UsageSeriesRank,
  UsageSeriesResponse,
} from '@tokedex/gateway-dashboard/observability';
import type { UsageGroupBy } from '@tokedex/gateway-dashboard/observability';
import { GatewayError } from '@tokedex/engine';
import type { CallRow, ObservabilityAttributionReadModel, ObservabilityReadModel, TraceFilters } from '@tokedex/ports';
import { csvReply } from '../../access/contract/http.js';
import { requireMasterKey } from '../../control-plane/router.js';
import type { EnvSource } from '@tokedex/engine';
import { callListCsv, usageRollupCsv, usageSeriesCsv } from '../../dashboard/client.js';
import type { EmbeddedStoreStatus } from '../store/index.js';
import type { StoredCall } from '../store/records.js';
import {
  SERIES_DEFAULT_TOP,
  SERIES_INTERVALS,
  SERIES_MAX_TOP,
  SERIES_RANKS,
  attributedCalls,
  attributedTraces,
  attributedSeries,
  callSummary,
  canonicalTimestamp,
  coveredRollup,
  priced,
  pricedTraceDetail,
  refsForCalls,
  refsForGroups,
  scopedTraceDetail,
  seriesWindow,
  type DirectoryRefs,
  type ReadMoney,
} from './attributed.js';
import { decodeCursor, encodeCursor, filterFingerprint } from './cursor.js';
import { DEFAULT_LIMIT, MAX_LIMIT, parseLimit } from './limits.js';
import { reachFilters, spanReach, type SpanReach, type SpanScopeDecision } from './reach.js';
import { requireIngestToken, storedCallsFromOtlp } from '../ingest-api/ingest.js';
import { readBoundedBody } from '../../bounded-body.js';
import { contentStatus, errorResponse } from '../../http-errors.js';

// Optional OTLP ingest surface (POST /v1/traces). Present only when an ingest
// token is configured. Separate, lower-privilege write-only credential.
export interface ObservabilityIngestConfig {
  readonly token: string;
  // The store's server-side text-capture master switch (masterCapture).
  readonly captureText: boolean;
  // Persist the mapped calls (the store's `recordBatch`).
  record(calls: ReadonlyArray<StoredCall>): void | Promise<void>;
  // Max accepted request body in bytes (413 above it). Defaults to 4 MiB.
  readonly maxBodyBytes?: number;
}

export interface ObservabilityReadDeps {
  /** `hmac1:v1:<hex>` — the stored master-key VERIFIER, not the token. */
  readonly masterKeyVerifier: string;
  /** The env the master-key gate resolves the verifier root under. */
  readonly env: EnvSource;
  // The read model to query (the SQLite handle behind the embedded store, or
  // a shared backend's).
  readonly readModel: ObservabilityReadModel;
  // The server-side text-capture master switch (gates raw text at read time).
  readonly captureText: boolean;
  // Current store status snapshot (health/retention/counters).
  status(): EmbeddedStoreStatus | Promise<EmbeddedStoreStatus>;
  // When set, mounts POST /v1/traces (OTLP ingest) with the write-only gate.
  readonly ingest?: ObservabilityIngestConfig;
  // Present exactly while user management is on. The single gate on the
  // standalone root then authorizes every read route from the route table,
  // so this app registers no gate of its own (ingest keeps authenticating
  // itself with its token), and the attributed reads are served. Absent, the
  // master-key gate applies, which admits only the master key, and the
  // wire without user management is unchanged.
  readonly attribution?: ObservabilityAttributionDeps;
}

/**
 * What the read plane asks the access plane about each request the gate
 * allowed. The read plane never imports the access plane, only the pure
 * contract's money arithmetic: it is handed these answers, so a report is
 * held to the gate's own decision.
 */
export interface ObservabilityReadAccess {
  /** The principal's reach for the matched row: all spans, none, or some keys, people or workspaces. */
  reach(c: Context): SpanScopeDecision;
  /** How amounts read for the principal (the workspaces `redactMoney`). */
  money(c: Context): ReadMoney;
  /** Names for the ids a response carries, read now; an id nothing names any more is `deleted`. */
  directory(c: Context, refs: DirectoryRefs): AttributionDirectoryView;
  /**
   * Whether the principal may read captured prompts and responses. Trace
   * detail admits more than the one permission that carries them, so the
   * gate's decision says who sees text.
   */
  captureAllowed(c: Context): boolean;
}

export interface ObservabilityAttributionDeps {
  /** The attributed reads (series, calls), over the same store as `readModel`. */
  readonly readModel: ObservabilityAttributionReadModel;
  readonly access: ObservabilityReadAccess;
  /** The clock an open-ended series window ends at. */
  readonly now?: () => number;
}

const USAGE_GROUP_BY: ReadonlySet<string> = new Set<UsageGroupBy>(['agent', 'model', 'provider', 'key', 'tag', 'project']);
// The attribution dimensions are served only with user management on; the
// API without it keeps refusing them with its original message.
const ATTRIBUTED_USAGE_GROUP_BY: ReadonlySet<string> = new Set<string>([...USAGE_GROUP_BY, 'user', 'workspace']);
/** A server-side CSV export reads at most this many calls. */
export const MAX_EXPORT_CALLS = 10_000;
const CALL_KINDS: ReadonlySet<string> = new Set(['provider_call', 'gateway_request_outcome', 'all']);
const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;

// The wire status served when the embedded store is not enabled. Matches the
// conformance golden's `disabled` case exactly, so the dashboard renders its
// documented disabled state instead of treating the whole plane as a 404. The
// `configEnabled` field carries the RESOLVED global switch (env > config > the
// default-ON built-in) so the UI can tell a real opt-out from
// "observability is on but the store isn't up" — a pending restart after
// `PUT /control/observability`, or a store that failed to open.
function disabledStoreStatus(configEnabled: boolean): StoreStatus {
  return {
    object: 'observability_status',
    apiVersion: 'v1',
    state: 'disabled',
    enabled: false,
    configEnabled,
    captureText: false,
    traces: 0,
    spans: 0,
    oldestStartedAt: null,
    newestStartedAt: null,
    storageBytes: null,
    retention: { maxAgeSeconds: null, maxBytes: null, maxTraces: null, lastPrunedAt: null },
    ingest: { queueDepth: 0, queueCapacity: 0, droppedEvents: 0, degraded: false, lastErrorAt: null },
  };
}

// The always-mounted variant used when the embedded store is disabled: /v1/status
// answers with the contract's `disabled` shape (master-gated like every read),
// and the data routes fail with a clear 404 rather than falling through to the
// data plane. Ingest is never mounted without a store, token or not.
//
// `configEnabled` is a THUNK read on every /v1/status request so the value
// reflects the LIVE resolved switch — after a `PUT /control/observability` flips
// `server.observability.enabled` to true, the very next status poll returns
// `configEnabled: true` (the "restart pending" signal) without a restart.
// Defaults to `false` when omitted (embeddable/test callers with no config seam).
export function createDisabledObservabilityReadApp(
  masterKeyVerifier: string,
  env: EnvSource,
  configEnabled: () => boolean = () => false,
  // True when the standalone root's single gate authorizes these routes.
  gated = false
): Hono {
  const app = new Hono();
  app.onError((err, c) => {
    const { status: code, body } = errorResponse(err);
    return c.json(body, contentStatus(code));
  });
  if (!gated) {
    app.use('*', async (c, next) => {
      requireMasterKey(c.req.header('authorization'), masterKeyVerifier, env);
      await next();
    });
  }
  app.get('/v1/status', (c) => c.json(disabledStoreStatus(configEnabled())));
  // Gated, only `/v1` is behind the root's gate, so the hint is answered
  // there alone and anything else under the prefix falls through, as it
  // would to a stranger with the store enabled.
  app.all(gated ? '/v1/*' : '*', () => {
    throw new GatewayError(
      'NotFound',
      'the embedded observability store is disabled — remove TOKEDEX_OBSERVABILITY=0 / set server.observability.enabled: true to re-enable it'
    );
  });
  return app;
}

export function createObservabilityReadApp(deps: ObservabilityReadDeps): Hono {
  const app = new Hono();

  app.onError((err, c) => {
    const { status: code, body } = errorResponse(err);
    return c.json(body, contentStatus(code));
  });

  // INGEST route FIRST (its OWN write-only token gate), registered BEFORE the
  // legacy reads' master-key gate so that gate never wraps it — the master key
  // can't ingest, and the ingest token can't reach the read routes. Direct
  // batched write (not the drain's drop-oldest queue): this is an explicit HTTP
  // call OFF the inference hot path, so a synchronous, awaited write gives the
  // SDK's OTLP drain truthful delivery semantics (a failed write → non-2xx →
  // its retry), and it never shares the queue whose sole job is to shield the
  // request path.
  if (deps.ingest !== undefined) {
    const ingest = deps.ingest;
    const maxBodyBytes = ingest.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    app.post('/v1/traces', async (c) => {
      requireIngestToken(c.req.header('authorization'), ingest.token);
      const body = await readIngestBody(c.req.raw, maxBodyBytes);
      let payload: unknown;
      try {
        payload = JSON.parse(body);
      } catch {
        throw new GatewayError('BadRequest', 'request body must be a valid OTLP/JSON trace export');
      }
      const { calls, spans } = storedCallsFromOtlp(payload, { masterCapture: ingest.captureText, userManagement: deps.attribution !== undefined });
      if (calls.length > 0) await ingest.record(calls);
      return c.json({ object: 'observability_ingest', spans, accepted: calls.length });
    });
  }

  // One mode per app, chosen once: the master-key reads behind their own
  // gate, or the attributed reads the root's single gate has authorized.
  if (deps.attribution === undefined) registerLegacyReads(app, deps);
  else registerAttributedReads(app, deps, deps.attribution);

  app.get('/v1/status', async (c) => c.json(toStoreStatus(await deps.status())));

  return app;
}

const queryOf = (c: Context) => c.req.query.bind(c.req);

/**
 * The reads with user management off: master-only (identical to the control
 * plane) on every route registered after this gate — the ingest route before
 * it is intentionally not covered — and the wire as it was before attribution.
 */
function registerLegacyReads(app: Hono, deps: ObservabilityReadDeps): void {
  app.use('*', async (c, next) => {
    requireMasterKey(c.req.header('authorization'), deps.masterKeyVerifier, deps.env);
    await next();
  });

  app.get('/v1/traces', async (c) => {
    const filters = filtersFromQuery(queryOf(c), false);
    const cursor = nullable(c.req.query('cursor'));
    const limit = parseLimit(c.req.query('limit'));
    return c.json(await listTracesPage(deps.readModel, filters, cursor, limit));
  });

  app.get('/v1/traces/:id', async (c) => {
    const id = c.req.param('id');
    const detail = await deps.readModel.getTraceDetail(id, deps.captureText);
    if (detail === undefined) throw new GatewayError('NotFound', `no trace with id "${id}"`);
    return c.json(detail);
  });

  app.get('/v1/usage', async (c) => {
    const groupBy = c.req.query('groupBy');
    if (groupBy === undefined || !USAGE_GROUP_BY.has(groupBy)) {
      throw new GatewayError('BadRequest', 'groupBy must be one of: agent, model, provider, key, tag, project');
    }
    const filters = filtersFromQuery(queryOf(c), false);
    const rollup = await deps.readModel.usageRollup(groupBy as UsageGroupBy, filters);
    const response: UsageRollupResponse = {
      object: 'list',
      data: rollup.data,
      page: { next: null, hasMore: false, limit: rollup.data.length },
      groupBy: groupBy as UsageGroupBy,
      summary: rollup.summary,
      window: { since: filters.since, until: filters.until },
    };
    return c.json(response);
  });
}

/**
 * The reads with user management on. The root's single gate has authorized
 * each from the route table, so none is gated here; each report is held to
 * the reader's reach and shown in the money mode `redactMoney` allows.
 */
function registerAttributedReads(app: Hono, deps: ObservabilityReadDeps, attribution: ObservabilityAttributionDeps): void {
  const { access } = attribution;
  const now = attribution.now ?? Date.now;

  // The trace list takes the attribution filters, and its amounts are shown as
  // `redactMoney` lets its reader see them, as on every other money read:
  // install-scope authority does not mean raw cost. A scoped reader lists only
  // the sessions the gateway grouped whose calls are all the principal's that
  // started them (`sourced`, checked on read), so every call a listed trace
  // holds, and every field and total it shows, is the reader's; any other
  // trace may mix principals and stays an install-scope read.
  app.get('/v1/traces', async (c) => {
    const reach = reachOf(access.reach(c));
    const requested = filtersFromQuery(queryOf(c), true);
    const filters: TraceFilters = reach.kind === 'all' ? requested : { ...requested, sessions: 'sourced' };
    const limit = parseLimit(c.req.query('limit'));
    const fingerprint = filterFingerprint(filterKey(filters));
    const cursor = nullable(c.req.query('cursor'));
    const after = cursor === null ? null : decodeCursor(cursor, fingerprint);
    const page = await attributedTraces(deps.readModel, after, limit, reachFilters(filters, reach));
    const last = page.data.at(-1);
    const next = page.hasMore && last !== undefined ? encodeCursor({ startedAt: last.startedAt, id: last.id }, fingerprint) : null;
    const money = access.money(c);
    const response: AttributedTraceListResponse = {
      object: 'list',
      // An OTel trace id is the first one any of the trace's writers sent, and
      // whether text was kept is any writer's too; neither follows the spans a
      // trace holds now, so a scoped reader gets neither, as on the detail.
      data: page.data.map((trace) => priced(reach.kind === 'all' ? trace : { ...trace, traceId: null, captureText: false }, money)),
      page: { next, hasMore: page.hasMore, limit },
      summary: priced(page.summary, money),
      money: money.mode,
    };
    return c.json(response);
  });

  app.get('/v1/traces/:id', async (c) => {
    const id = c.req.param('id');
    const notFound = () => new GatewayError('NotFound', `no trace with id "${id}"`);
    const reach = reachOf(access.reach(c));
    const detail = await deps.readModel.getTraceDetail(id, deps.captureText && access.captureAllowed(c));
    if (detail === undefined) throw notFound();
    // A trace holding none of the reader's spans gets the answer an unknown
    // one gets. Finding which spans it holds costs a query per instant the
    // trace's spans began at, so its latency is bounded by the trace's own
    // size whatever the store holds.
    const scoped = await scopedTraceDetail(attribution.readModel, deps.readModel, detail, reach);
    if (scoped === undefined) throw notFound();
    const shown = reach.kind === 'all' ? scoped : { ...scoped, calls: scoped.calls.map(withoutErrorCause) };
    return c.json(pricedTraceDetail(shown, access.money(c)));
  });

  app.get('/v1/usage', async (c) => {
    const groupBy = c.req.query('groupBy');
    if (groupBy === undefined || !ATTRIBUTED_USAGE_GROUP_BY.has(groupBy)) {
      throw new GatewayError('BadRequest', 'groupBy must be one of: agent, model, provider, key, tag, project, user, workspace');
    }
    const dimension = groupBy as UsageGroupBy;
    const format = exportFormat(c.req.query('format'));
    const filters = filtersFromQuery(queryOf(c), true);
    const sets = reachFilters(filters, reachOf(access.reach(c)));
    const rollup = await coveredRollup(deps.readModel, attribution.readModel, dimension, sets);
    const money = access.money(c);
    const directory = access.directory(c, refsForGroups(dimension, rollup.rows.map((row) => row.name)));
    const data = rollup.rows.map((row) => priced(row, money));
    if (format === 'csv') return csvResponse(c, `usage-${dimension}-${dateTag(filters.since)}.csv`, usageRollupCsv(dimension, data, directory));
    const response: AttributedUsageRollupResponse = {
      object: 'list',
      data,
      page: { next: null, hasMore: false, limit: data.length },
      groupBy: dimension,
      summary: priced(rollup.summary, money),
      window: { since: filters.since, until: filters.until },
      money: money.mode,
      directory,
    };
    return c.json(response);
  });

  app.get('/v1/usage/series', async (c) => {
    const interval = c.req.query('interval');
    if (interval === undefined || !(SERIES_INTERVALS as readonly string[]).includes(interval)) {
      throw new GatewayError('BadRequest', 'interval must be one of: minute, hour, day');
    }
    const since = nullable(c.req.query('since'));
    if (since === null) throw new GatewayError('BadRequest', 'since is required');
    const groupByRaw = nullable(c.req.query('groupBy'));
    if (groupByRaw !== null && !ATTRIBUTED_USAGE_GROUP_BY.has(groupByRaw)) {
      throw new GatewayError('BadRequest', 'groupBy must be one of: agent, model, provider, key, tag, project, user, workspace');
    }
    const groupBy = groupByRaw as UsageGroupBy | null;
    const rankRaw = nullable(c.req.query('rankBy')) ?? 'calls';
    if (!(SERIES_RANKS as readonly string[]).includes(rankRaw)) throw new GatewayError('BadRequest', 'rankBy must be one of: calls, costUsd, totalTokens');
    const rankBy = rankRaw as UsageSeriesRank;
    const top = boundedInteger(c.req.query('top'), 'top', SERIES_DEFAULT_TOP, SERIES_MAX_TOP);
    const format = exportFormat(c.req.query('format'));
    const window = seriesWindow(interval as UsageSeriesInterval, since, nullable(c.req.query('until')) ?? undefined, now());
    const money = access.money(c);
    // Ranking by an amount the reader is not shown would still show its order.
    if (rankBy === 'costUsd' && money.mode === 'hidden') throw new GatewayError('BadRequest', 'rankBy=costUsd needs amounts this principal is not shown');
    const filters: TraceFilters = { ...filtersFromQuery(queryOf(c), true), since: window.filter.since, until: window.filter.until };
    const sets = reachFilters(filters, reachOf(access.reach(c)));
    const result = await attributedSeries(attribution.readModel, { interval: interval as UsageSeriesInterval, groupBy, top, rankBy }, sets, money);
    const directory = access.directory(c, refsForGroups(groupBy, result.series.map((series) => series.name)));
    const response: UsageSeriesResponse = {
      object: 'usage_series',
      apiVersion: 'v1',
      interval: interval as UsageSeriesInterval,
      window: { since: window.since, until: window.until },
      buckets: window.buckets,
      groupBy,
      rankBy,
      top,
      series: result.series,
      summary: result.summary,
      money: money.mode,
      directory,
    };
    if (format === 'csv') return csvResponse(c, `usage-series-${interval}-${groupBy ?? 'all'}-${dateTag(window.since)}.csv`, usageSeriesCsv(response));
    return c.json(response);
  });

  app.get('/v1/calls', async (c) => {
    const kindRaw = nullable(c.req.query('kind')) ?? 'all';
    if (!CALL_KINDS.has(kindRaw)) throw new GatewayError('BadRequest', 'kind must be one of: provider_call, gateway_request_outcome, all');
    const kind = kindRaw === 'all' ? null : (kindRaw as CallRow['kind']);
    const format = exportFormat(c.req.query('format'));
    // An export reads up to its own bound in one response; a page is the list's.
    const limit = format === 'csv'
      ? boundedInteger(c.req.query('limit'), 'limit', MAX_EXPORT_CALLS, MAX_EXPORT_CALLS)
      : boundedInteger(c.req.query('limit'), 'limit', DEFAULT_LIMIT, MAX_LIMIT);
    const filters = filtersFromQuery(queryOf(c), true);
    const fingerprint = filterFingerprint(JSON.stringify(['calls', kindRaw, filterKey(filters)]));
    const cursor = nullable(c.req.query('cursor'));
    const after = cursor === null ? null : decodeCursor(cursor, fingerprint);
    const reach = reachOf(access.reach(c));
    const sets = reachFilters(filters, reach);
    const page = await attributedCalls(attribution.readModel, kind, after, limit, sets);
    const money = access.money(c);
    const data = page.data.map((row) => callSummary(reach.kind === 'all' ? row : withoutErrorCause(row), money));
    const directory = access.directory(c, refsForCalls(page.data));
    const last = page.data.at(-1);
    const next = page.hasMore && last !== undefined ? encodeCursor({ startedAt: last.startedAt, id: last.id }, fingerprint) : null;
    if (format === 'csv') {
      const response = csvResponse(c, `calls-${dateTag(filters.since)}.csv`, callListCsv(data, directory));
      // An export past its bound says where the rest begins.
      if (next !== null) response.headers.set('X-TOKEDEX-Next-Cursor', next);
      return response;
    }
    const response: CallListResponse = {
      object: 'list',
      data,
      page: { next, hasMore: page.hasMore, limit },
      summary: priced(page.summary, money),
      money: money.mode,
      directory,
    };
    return c.json(response);
  });
}

// Where an internal error was thrown names gateway source, which only an
// install-scope reader sees.
function withoutErrorCause<T extends { readonly error: { readonly causeClass?: string; readonly check?: string; readonly fingerprint?: string } | null }>(call: T): T {
  if (call.error === null) return call;
  const { causeClass: _class, check: _check, fingerprint: _fingerprint, ...error } = call.error;
  return { ...call, error };
}

/** The reach as disjoint queries; a reach too fine-grained to answer is refused, never approximated. */
function reachOf(decision: SpanScopeDecision): SpanReach {
  const reach = spanReach(decision);
  if (reach === 'too_wide') {
    throw new GatewayError('Forbidden', "this principal's scope names too many workspace and person pairs to report on; ask for a grant scoped by workspace or by person");
  }
  return reach;
}

function exportFormat(raw: string | undefined): 'json' | 'csv' {
  if (raw === undefined || raw === '' || raw === 'json') return 'json';
  if (raw === 'csv') return 'csv';
  throw new GatewayError('BadRequest', 'format must be one of: json, csv');
}

function boundedInteger(raw: string | undefined, field: string, fallback: number, max: number): number {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new GatewayError('BadRequest', `${field} must be a positive integer`);
  return Math.min(value, max);
}

/** The UTC day a window starts on, or `all`: a filename part the caller cannot inject into. */
function dateTag(since: string | null): string {
  const ms = since === null ? Number.NaN : Date.parse(since);
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : 'all';
}

const EXPORT_FILENAME = /^[a-z0-9][a-z0-9._-]{0,120}\.csv$/;

/**
 * A download: never cached (it can hold another principal's amounts behind
 * the same URL), never sniffed as anything but CSV, and named only from
 * values the server validated, so the header cannot be split or spoofed.
 */
function csvResponse(c: Context, filename: string, body: string): Response {
  if (!EXPORT_FILENAME.test(filename)) throw new GatewayError('Configuration', 'refusing an export filename the server did not build');
  return csvReply(c, filename, body);
}

// Stable text key for the filter fingerprint carried inside the cursor.
function filterKey(filters: TraceFilters): string {
  // `project` is appended LAST (the canonical field order the ports mirror). The
  // cursor is an opaque, same-session token, so the fingerprint shift is benign.
  const base = [filters.since, filters.until, filters.status, filters.provider, filters.model, filters.agent, filters.tag, filters.search, filters.project];
  // The attribution, request and session filters join the key only when one is
  // set, so every cursor without user management (which never has one) keeps
  // its exact bytes.
  const extra = [filters.keyId ?? null, filters.userId ?? null, filters.workspaceId ?? null, filters.requestId ?? null, filters.sessions ?? null];
  return JSON.stringify(extra.every((value) => value === null) ? base : [...base, ...extra]);
}

// The opaque keyset cursor is the router's: the read model takes a decoded
// position and reports whether a further page exists.
async function listTracesPage(readModel: ObservabilityReadModel, filters: TraceFilters, cursor: string | null, limit: number): Promise<TraceListResponse> {
  const fingerprint = filterFingerprint(filterKey(filters));
  const after = cursor === null ? null : decodeCursor(cursor, fingerprint);
  const page = await readModel.listTraces({ filters, after, limit });
  const last = page.data[page.data.length - 1];
  const next = page.hasMore && last !== undefined ? encodeCursor({ startedAt: last.startedAt, id: last.id }, fingerprint) : null;
  return { object: 'list', data: [...page.data], page: { next, hasMore: page.hasMore, limit }, summary: page.summary };
}

function filtersFromQuery(query: (name: string) => string | undefined, attributed: boolean): TraceFilters {
  // Unknown query params are simply not read (additive-friendly), and the
  // attribution filters are unknown with user management off. The stores
  // compare timestamps as canonical UTC strings, so with user management on a
  // window is read as the instant it names and written canonically, as the
  // series reads it; without it, it is passed through as it always was.
  const instant = (field: 'since' | 'until'): string | null => {
    const raw = nullable(query(field));
    return raw === null || !attributed ? raw : canonicalTimestamp(raw, field);
  };
  const base: TraceFilters = {
    since: instant('since'),
    until: instant('until'),
    status: nullable(query('status')),
    provider: nullable(query('provider')),
    model: nullable(query('model')),
    agent: nullable(query('agent')),
    project: nullable(query('project')),
    tag: nullable(query('tag')),
    search: nullable(query('search')),
  };
  if (!attributed) return base;
  return {
    ...base,
    keyId: nullable(query('keyId')),
    userId: nullable(query('userId')),
    workspaceId: nullable(query('workspaceId')),
    requestId: nullable(query('requestId')),
    sessions: sessionsFilter(query('sessions')),
  };
}

function sessionsFilter(raw: string | undefined): 'grouped' | 'sourced' | null {
  if (raw === undefined || raw === '') return null;
  if (raw === 'grouped' || raw === 'sourced') return raw;
  throw new GatewayError('BadRequest', 'sessions must be one of: grouped, sourced');
}

function nullable(value: string | undefined): string | null {
  return value === undefined || value === '' ? null : value;
}

// Map the store's internal status snapshot onto the wire `StoreStatus` DTO.
export function toStoreStatus(status: EmbeddedStoreStatus): StoreStatus {
  return {
    object: 'observability_status',
    apiVersion: 'v1',
    state: status.ingest.degraded ? 'degraded' : 'ok',
    enabled: status.enabled,
    captureText: status.captureText,
    traces: status.stats.traces,
    spans: status.stats.spans,
    oldestStartedAt: status.stats.oldestStartedAt,
    newestStartedAt: status.stats.newestStartedAt,
    storageBytes: status.stats.storageBytes,
    retention: {
      maxAgeSeconds: status.retention.maxAgeSeconds,
      maxBytes: status.retention.maxBytes,
      maxTraces: status.retention.maxTraces,
      lastPrunedAt: status.stats.lastPrunedAt,
    },
    ingest: {
      queueDepth: status.ingest.queueDepth,
      queueCapacity: status.ingest.queueCapacity,
      // The wire DTO names this `droppedEvents`; internally it's droppedSinceStart.
      droppedEvents: status.ingest.droppedSinceStart,
      degraded: status.ingest.degraded,
      lastErrorAt: status.ingest.lastErrorAt,
    },
  };
}

// The ingest body as text, read no further than its cap (413 past it).
async function readIngestBody(request: Request, maxBytes: number): Promise<string> {
  const body = await readBoundedBody(request, maxBytes);
  if (body === undefined) throw new GatewayError('PayloadTooLarge', `request body exceeds the ${maxBytes}-byte ingest limit`);
  return new TextDecoder().decode(body);
}
