// The attributed reads user management adds to `/observability/v1`: usage
// grouped and filtered by key, person and workspace, UTC time series, the
// call list, coverage, money as the reader may see it, and span-level scoping
// for a principal that reads only some keys, people or workspaces.
//
// Everything here runs over the read-model ports as they are. A scoped read
// runs once per disjoint piece of the reader's reach (`reach.ts`) and the
// pieces are summed here, so every backend answers it the same way and no
// port had to learn a conjunctive scope.

import type {
  AttributedUsageRollupRow,
  AttributedUsageScopeSummary,
  CallSummary,
  Priced,
  SpanDetail,
  TokenTotals,
  TraceDetail,
  UsageCoverage,
  UsageGroupBy,
  UsageSeries,
  UsageSeriesBucketPoint,
  UsageSeriesInterval,
  UsageSeriesPoint,
  UsageSeriesRank,
} from '@tokedex/gateway-dashboard/observability';
import { GatewayError } from '@tokedex/engine';
import {
  EMPTY_TRACE_FILTERS,
  GROUP_ALL,
  GROUP_OTHER,
  GROUP_UNASSIGNED,
  GROUP_UNATTRIBUTED,
  compareTraceOrder,
  responseTimeMs,
  type CallListPage,
  type CallRow,
  type ObservabilityAttributionReadModel,
  type ObservabilityReadModel,
  type TraceFilters,
  type TraceListPage,
  type TraceListPosition,
  type UsageSeriesRow,
} from '@tokedex/ports';
import type { MoneyView } from '../../access/contract/budgets.js';
import { isKeyId } from '../../access/contract/ids.js';
import { spanInReach, type SpanReach } from './reach.js';

// ── Money ────────────────────────────────────────────────────────────────────

/** How amounts read for the request's principal, as the workspaces `redactMoney` decided: as they are, or not at all. */
export type ReadMoney = MoneyView;

/** A value's `costUsd` as the reader may see it: unchanged, or absent. */
export function priced<T extends { readonly costUsd: number }>(value: T, money: ReadMoney): Priced<T> {
  if (money.mode === 'raw') return value;
  const { costUsd: _hidden, ...rest } = value;
  return rest;
}

type ReportedUsage = NonNullable<SpanDetail['reportedUsage']>;

/** A span with its amounts as the reader may see them: its reported cost is absent with the rest. */
export type PricedSpanDetail = Priced<Omit<SpanDetail, 'reportedUsage'>> & {
  readonly reportedUsage?: Omit<ReportedUsage, 'costUsd'> & { readonly costUsd?: number | null };
};

export type PricedTraceDetail = Omit<Priced<TraceDetail>, 'calls'> & { readonly calls: readonly PricedSpanDetail[] };

function pricedReportedUsage(reported: ReportedUsage, money: ReadMoney): NonNullable<PricedSpanDetail['reportedUsage']> {
  if (money.mode === 'raw') return reported;
  const { costUsd: _hidden, ...rest } = reported;
  return rest;
}

/** A trace detail with every amount shown as the reader may see it, and the mode it was shown in. */
export function pricedTraceDetail(detail: TraceDetail, money: ReadMoney): PricedTraceDetail {
  const calls = detail.calls.map((call): PricedSpanDetail => {
    const { reportedUsage, ...span } = call;
    return { ...priced(span, money), ...(reportedUsage === undefined ? {} : { reportedUsage: pricedReportedUsage(reportedUsage, money) }) };
  });
  return { ...priced(detail, money), calls, money: money.mode };
}

// ── Totals ───────────────────────────────────────────────────────────────────

type MutableTotals = { -readonly [K in keyof TokenTotals]: TokenTotals[K] };
type MutableCoverage = { -readonly [K in keyof UsageCoverage]: UsageCoverage[K] };

function zeroTotals(): MutableTotals {
  return { inputTokens: 0, outputTokens: 0, nonCachedInputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0, costUsd: 0 };
}

function zeroCoverage(): MutableCoverage {
  return { calls: 0, usageReported: 0, costReported: 0, errored: 0 };
}

function addTotals(into: MutableTotals, from: TokenTotals): void {
  into.inputTokens += from.inputTokens;
  into.outputTokens += from.outputTokens;
  into.cachedInputTokens += from.cachedInputTokens;
  into.cacheCreationInputTokens += from.cacheCreationInputTokens;
  into.reasoningOutputTokens += from.reasoningOutputTokens;
  into.totalTokens += from.totalTokens;
  into.costUsd += from.costUsd;
  // Derived from the sums, never summed, so pieces add up to what one query
  // over their union would report.
  into.nonCachedInputTokens = Math.max(into.inputTokens - into.cachedInputTokens - into.cacheCreationInputTokens, 0);
}

function addCoverage(into: MutableCoverage, from: UsageCoverage): void {
  into.calls += from.calls;
  into.usageReported += from.usageReported;
  into.costReported += from.costReported;
  into.errored += from.errored;
}

function totalsOf(value: TokenTotals): TokenTotals {
  const totals = zeroTotals();
  addTotals(totals, value);
  return totals;
}

function coverageOf(value: UsageCoverage): UsageCoverage {
  return { calls: value.calls, usageReported: value.usageReported, costReported: value.costReported, errored: value.errored };
}

/** Code-unit order, as the stores order group names. */
function byName(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

// ── Usage rollup ─────────────────────────────────────────────────────────────

export interface CoveredRollup {
  readonly rows: readonly (Omit<AttributedUsageRollupRow, 'costUsd'> & { readonly costUsd: number })[];
  readonly summary: Omit<AttributedUsageScopeSummary, 'costUsd'> & { readonly costUsd: number };
}

/**
 * The rollup over every filter set, with coverage per row and for the whole
 * scope. The rollup port carries no coverage, so it is read from the series
 * port at day buckets, which holds the same groups over the same spans.
 */
export async function coveredRollup(read: ObservabilityReadModel, series: ObservabilityAttributionReadModel, groupBy: UsageGroupBy, sets: readonly TraceFilters[]): Promise<CoveredRollup> {
  const rows = new Map<string, { totals: MutableTotals; calls: number; coverage: MutableCoverage }>();
  const summary = { totals: zeroTotals(), calls: 0, coverage: zeroCoverage() };
  // Every piece is read at once and folded in set order, so the float sums
  // are the ones a piece-by-piece read would give.
  const pieces = await Promise.all(sets.map((filters) => Promise.all([
    read.usageRollup(groupBy, filters),
    series.usageSeries({ filters, interval: 'day', groupBy }),
    series.usageSeries({ filters, interval: 'day', groupBy: null }),
  ])));
  for (const [rollup, grouped, whole] of pieces) {
    for (const row of rollup.data) {
      const entry = rows.get(row.name) ?? { totals: zeroTotals(), calls: 0, coverage: zeroCoverage() };
      addTotals(entry.totals, row);
      entry.calls += row.calls;
      rows.set(row.name, entry);
    }
    addTotals(summary.totals, rollup.summary);
    summary.calls += rollup.summary.calls;
    for (const cell of grouped) {
      const entry = rows.get(cell.name);
      if (entry !== undefined) addCoverage(entry.coverage, cell);
    }
    for (const cell of whole) addCoverage(summary.coverage, cell);
  }
  return {
    rows: [...rows.entries()]
      .map(([name, entry]) => ({ ...entry.totals, name, calls: entry.calls, coverage: entry.coverage }))
      .sort((left, right) => (left.calls === right.calls ? byName(left.name, right.name) : right.calls - left.calls)),
    summary: { ...summary.totals, calls: summary.calls, coverage: summary.coverage },
  };
}

// ── Usage series ─────────────────────────────────────────────────────────────

const INTERVAL_MS: Readonly<Record<UsageSeriesInterval, number>> = { minute: 60_000, hour: 3_600_000, day: 86_400_000 };

/** The widest window each interval answers, so a series is never thousands of buckets. */
export const SERIES_MAX_WINDOW_MS: Readonly<Record<UsageSeriesInterval, number>> = {
  minute: 6 * 3_600_000,
  hour: 31 * 86_400_000,
  day: 400 * 86_400_000,
};

export const SERIES_INTERVALS: readonly UsageSeriesInterval[] = ['minute', 'hour', 'day'];
export const SERIES_RANKS: readonly UsageSeriesRank[] = ['calls', 'costUsd', 'totalTokens'];
export const SERIES_DEFAULT_TOP = 8;
export const SERIES_MAX_TOP = 20;

export interface SeriesWindow {
  /** The first bucket's start. */
  readonly since: string;
  /** Exclusive. */
  readonly until: string;
  /** Every bucket start in the window. */
  readonly buckets: readonly string[];
  /**
   * The window as the stores filter it, whose `until` is inclusive: the
   * millisecond before the exclusive end, which canonical millisecond
   * timestamps make exact.
   */
  readonly filter: { readonly since: string; readonly until: string };
}

function timestamp(value: string, field: string): number {
  // Canonical or not, a timestamp must say which instant it is: an offset-less
  // string would be read in the server's own time zone.
  const ms = /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(ms)) throw new GatewayError('BadRequest', `${field} must be an ISO 8601 timestamp with a time zone`);
  return ms;
}

/**
 * A caller's timestamp as the stores hold theirs: canonical UTC with
 * milliseconds, which they compare as strings. `10:00+05:00` is `05:00Z`
 * here, where compared as written it would sort after `06:00Z`.
 */
export function canonicalTimestamp(value: string, field: string): string {
  return new Date(timestamp(value, field)).toISOString();
}

/**
 * UTC buckets are fixed lengths of UTC time from the epoch, which is what the
 * stores' ISO-prefix buckets are, since UTC has no daylight saving and ISO
 * timestamps no leap seconds.
 */
export function seriesWindow(interval: UsageSeriesInterval, sinceRaw: string, untilRaw: string | undefined, nowMs: number): SeriesWindow {
  const step = INTERVAL_MS[interval];
  const sinceMs = Math.floor(timestamp(sinceRaw, 'since') / step) * step;
  const untilMs = untilRaw === undefined ? nowMs : timestamp(untilRaw, 'until');
  if (untilMs <= sinceMs) throw new GatewayError('BadRequest', 'until must be after since');
  if (untilMs - sinceMs > SERIES_MAX_WINDOW_MS[interval]) {
    throw new GatewayError('BadRequest', `a ${interval} series covers at most ${SERIES_MAX_WINDOW_MS[interval] / 3_600_000} hours; narrow the window or use a coarser interval`);
  }
  const buckets: string[] = [];
  for (let at = sinceMs; at < untilMs; at += step) buckets.push(new Date(at).toISOString());
  return {
    since: new Date(sinceMs).toISOString(),
    until: new Date(untilMs).toISOString(),
    buckets,
    filter: { since: new Date(sinceMs).toISOString(), until: new Date(untilMs - 1).toISOString() },
  };
}

type MutablePoint = { totals: MutableTotals; coverage: MutableCoverage; rejected: number };

function zeroPoint(): MutablePoint {
  return { totals: zeroTotals(), coverage: zeroCoverage(), rejected: 0 };
}

function addPoint(into: MutablePoint, row: UsageSeriesRow | MutablePoint): void {
  if ('totals' in row) {
    addTotals(into.totals, row.totals);
    addCoverage(into.coverage, row.coverage);
  } else {
    addTotals(into.totals, row);
    addCoverage(into.coverage, row);
  }
  into.rejected += row.rejected;
}

function pointOut(point: MutablePoint, money: ReadMoney): UsageSeriesPoint {
  return { ...priced(totalsOf(point.totals), money), ...coverageOf(point.coverage), rejected: point.rejected };
}

// `calls` ranks by requests, served or refused, so a key that is only being
// refused (rate-limited, over budget) still earns its own series.
function rankValue(point: MutablePoint, rankBy: UsageSeriesRank): number {
  switch (rankBy) {
    case 'calls':
      return point.coverage.calls + point.rejected;
    case 'costUsd':
      return point.totals.costUsd;
    case 'totalTokens':
      return point.totals.totalTokens;
  }
}

export interface SeriesRequest {
  readonly interval: UsageSeriesInterval;
  readonly groupBy: UsageGroupBy | null;
  readonly top: number;
  readonly rankBy: UsageSeriesRank;
}

export interface SeriesResult {
  readonly series: readonly UsageSeries[];
  readonly summary: UsageSeriesPoint;
}

/**
 * The series over every filter set: sparse points per group, the top N groups
 * by `rankBy` over the whole window, and the rest folded into `__other__`
 * bucket by bucket. The summary is read without a group-by, so a call with
 * two tags is counted once in it.
 */
export async function attributedSeries(read: ObservabilityAttributionReadModel, request: SeriesRequest, sets: readonly TraceFilters[], money: ReadMoney): Promise<SeriesResult> {
  const cells = new Map<string, Map<string, MutablePoint>>();
  const summary = zeroPoint();
  // Read at once, folded in set order, as in `coveredRollup`.
  const pieces = await Promise.all(sets.map((filters) => Promise.all([
    read.usageSeries({ filters, interval: request.interval, groupBy: request.groupBy }),
    request.groupBy === null ? Promise.resolve(undefined) : read.usageSeries({ filters, interval: request.interval, groupBy: null }),
  ])));
  for (const [grouped, whole] of pieces) {
    for (const row of grouped) {
      const points = cells.get(row.name) ?? new Map<string, MutablePoint>();
      const point = points.get(row.bucket) ?? zeroPoint();
      addPoint(point, row);
      points.set(row.bucket, point);
      cells.set(row.name, points);
    }
    for (const row of whole ?? grouped) addPoint(summary, row);
  }
  const ranked = [...cells.entries()].map(([name, points]) => {
    const totals = zeroPoint();
    for (const point of points.values()) addPoint(totals, point);
    return { name, points, totals };
  });
  ranked.sort((left, right) => {
    const difference = rankValue(right.totals, request.rankBy) - rankValue(left.totals, request.rankBy);
    return difference !== 0 ? difference : byName(left.name, right.name);
  });
  // A tag, agent or project is the caller's to name, and one named like the
  // fold could not be told from it on the wire, so it is folded with the
  // rest: a series named `__other__` is always the fold, and only it.
  const ownable = request.groupBy === null ? ranked : ranked.filter((group) => group.name !== GROUP_OTHER);
  const kept = request.groupBy === null ? ranked : ownable.slice(0, request.top);
  const rest = request.groupBy === null ? [] : [...ownable.slice(request.top), ...ranked.filter((group) => group.name === GROUP_OTHER)];
  const series = kept.map((group) => seriesOut(group.name, group.points, money));
  if (rest.length > 0) {
    const other = new Map<string, MutablePoint>();
    for (const group of rest) {
      for (const [bucket, point] of group.points) {
        const into = other.get(bucket) ?? zeroPoint();
        addPoint(into, point);
        other.set(bucket, into);
      }
    }
    series.push(seriesOut(GROUP_OTHER, other, money));
  }
  return { series, summary: pointOut(summary, money) };
}

function seriesOut(name: string, points: ReadonlyMap<string, MutablePoint>, money: ReadMoney): UsageSeries {
  const totals = zeroPoint();
  const out: UsageSeriesBucketPoint[] = [];
  for (const bucket of [...points.keys()].sort(byName)) {
    const point = points.get(bucket)!;
    addPoint(totals, point);
    out.push({ ...pointOut(point, money), bucket });
  }
  return { name, totals: pointOut(totals, money), points: out };
}

// ── Call list ────────────────────────────────────────────────────────────────

interface SetCursor {
  readonly filters: TraceFilters;
  rows: readonly CallRow[];
  next: number;
  hasMore: boolean;
}

/**
 * One page over every filter set, merged in the list order from the same
 * position. The sets are disjoint, so no call appears twice.
 *
 * Each set is read in chunks that together hold about one page, and read
 * further only once the merge has taken all it holds. So a reach of many
 * pieces holds about two pages in memory, never a page per piece, and runs
 * about two queries per piece, however the page's calls fall among them.
 */
export async function attributedCalls(
  read: ObservabilityAttributionReadModel,
  kind: CallRow['kind'] | null,
  after: TraceListPosition | null,
  limit: number,
  sets: readonly TraceFilters[],
): Promise<CallListPage> {
  if (sets.length === 1) return read.listCalls({ filters: sets[0]!, kind, after, limit });
  const chunk = Math.ceil(limit / Math.max(sets.length, 1));
  const firsts = await Promise.all(sets.map((filters) => read.listCalls({ filters, kind, after, limit: chunk })));
  // A set's summary covers every call it matches wherever the page starts,
  // so its first chunk's is the set's.
  const totals = zeroTotals();
  const coverage = zeroCoverage();
  let calls = 0;
  let refused = 0;
  for (const page of firsts) {
    addTotals(totals, page.summary);
    addCoverage(coverage, page.summary.coverage);
    calls += page.summary.calls;
    refused += page.summary.refused;
  }
  const cursors: SetCursor[] = sets.map((filters, index) => ({ filters, rows: firsts[index]!.data, next: 0, hasMore: firsts[index]!.hasMore }));
  const merged: CallRow[] = [];
  while (merged.length < limit) {
    // A set whose chunk is spent is read on before choosing, since its next
    // call may be the one that comes first.
    await Promise.all(cursors.filter((cursor) => cursor.next === cursor.rows.length && cursor.hasMore).map(async (cursor) => {
      const last = cursor.rows[cursor.rows.length - 1]!;
      const page = await read.listCalls({ filters: cursor.filters, kind, after: { startedAt: last.startedAt, id: last.id }, limit: chunk });
      cursor.rows = page.data;
      cursor.next = 0;
      cursor.hasMore = page.hasMore && page.data.length > 0;
    }));
    let first: SetCursor | undefined;
    for (const cursor of cursors) {
      if (cursor.next === cursor.rows.length) continue;
      if (first === undefined || compareTraceOrder(cursor.rows[cursor.next]!, first.rows[first.next]!) < 0) first = cursor;
    }
    if (first === undefined) break;
    merged.push(first.rows[first.next]!);
    first.next += 1;
  }
  return {
    data: merged,
    hasMore: cursors.some((cursor) => cursor.next < cursor.rows.length || cursor.hasMore),
    summary: { ...totals, calls, coverage, refused },
  };
}

/**
 * One page of traces over every filter set, merged in the list order from the
 * same position. The sets of a scoped reader are disjoint, and it lists only
 * sessions the gateway grouped by one key, so no trace answers to two sets;
 * one that did would still be listed once.
 */
export async function attributedTraces(read: ObservabilityReadModel, after: TraceListPosition | null, limit: number, sets: readonly TraceFilters[]): Promise<TraceListPage> {
  if (sets.length === 1) return read.listTraces({ filters: sets[0]!, after, limit });
  const pages = await Promise.all(sets.map((filters) => read.listTraces({ filters, after, limit })));
  const seen = new Set<string>();
  const merged = pages
    .flatMap((page) => page.data)
    .sort(compareTraceOrder)
    .filter((trace) => !seen.has(trace.id) && seen.add(trace.id) !== undefined);
  const totals = zeroTotals();
  const counts = { trajectories: 0, errorTrajectories: 0, spans: 0, unpricedCalls: 0 };
  for (const { summary } of pages) {
    addTotals(totals, summary);
    counts.trajectories += summary.trajectories;
    counts.errorTrajectories += summary.errorTrajectories;
    counts.spans += summary.spans;
    counts.unpricedCalls += summary.unpricedCalls ?? 0;
  }
  return {
    data: merged.slice(0, limit),
    hasMore: merged.length > limit || pages.some((page) => page.hasMore),
    summary: { ...totals, ...counts },
  };
}

export function callSummary(row: CallRow, money: ReadMoney): CallSummary {
  return priced(row, money);
}

// ── Trace detail ─────────────────────────────────────────────────────────────

/** Room on each page for spans of other trajectories that began at the same instant and match the id. */
export const SPAN_PAGE_SLACK = 50;
/** Pages the whole lookup may read beyond the first at each instant. */
export const SPAN_EXTRA_PAGES = 8;

/**
 * The ids of a trace's spans the reach holds.
 *
 * A span detail carries no attribution, so each span's is read back from the
 * call list, which has no trajectory filter: its search matches a span's
 * trajectory id by substring. Each query is pinned to one instant a span of
 * the trace began at, so it reads that trace's spans and only the others
 * that began in the same millisecond and match the id, never a range of the
 * store. The work therefore grows with the trace, not with the store or with
 * how short (and so how common) the id is. The reach is applied to the rows
 * in hand, so a reach of many pieces costs no more queries than one. A span
 * still unclassified when the page budget runs out is withheld, never shown.
 */
async function spanIdsInReach(read: ObservabilityAttributionReadModel, detail: TraceDetail, reach: SpanReach): Promise<ReadonlySet<string>> {
  const pending = new Map<string, Set<string>>();
  for (const call of detail.calls) {
    const ids = pending.get(call.startedAt) ?? new Set<string>();
    ids.add(call.id);
    pending.set(call.startedAt, ids);
  }
  const held = new Set<string>();
  let extraPages = SPAN_EXTRA_PAGES;
  for (const [startedAt, ids] of pending) {
    const filters: TraceFilters = { ...EMPTY_TRACE_FILTERS, search: detail.id, since: startedAt, until: startedAt };
    const limit = ids.size + SPAN_PAGE_SLACK;
    let after: TraceListPosition | null = null;
    for (;;) {
      const page: CallListPage = await read.listCalls({ filters, kind: null, after, limit });
      for (const row of page.data) {
        if (row.trajectoryId === detail.id && ids.delete(row.id) && spanInReach(row, reach)) held.add(row.id);
      }
      const last = page.data.at(-1);
      if (ids.size === 0 || !page.hasMore || last === undefined || extraPages === 0) break;
      extraPages -= 1;
      after = { startedAt: last.startedAt, id: last.id };
    }
  }
  return held;
}

/** Whether the store lists the trace holding `held` among the `sourced` sessions a scoped reader may list. */
async function listedAsSession(traces: ObservabilityReadModel, detail: TraceDetail, held: SpanDetail): Promise<boolean> {
  if (detail.sessionSource === undefined) return false;
  const page = await traces.listTraces({ filters: { ...EMPTY_TRACE_FILTERS, requestId: held.id, sessions: 'sourced' }, after: null, limit: 1 });
  return page.data[0]?.id === detail.id;
}

function titleOf(call: SpanDetail): string {
  const agent = call.agentName?.trim();
  if (agent !== undefined && agent !== '') return agent;
  if (call.provider !== null && call.model !== null) return `${call.provider}/${call.model}`;
  return 'Gateway request rejected';
}

/**
 * A trace as a scoped reader may see it: only its spans in the reader's
 * reach and their events, with every total recomputed from them, and nothing
 * taken from a span outside it. Another principal can share a trajectory id
 * (it is the caller's to choose), so the trace's own title, project and key
 * were written by whichever span came first and are not shown; they are
 * derived from the earliest span the reader holds instead. A gateway session
 * keeps its source and client id only when the reader's Sessions list would
 * show them, as it does a session of its own: one an older gateway let
 * another principal's call into, or whose own calls have all moved out, is
 * shown without them. Undefined when the reader holds none of its spans,
 * which is the answer an unknown trace gets.
 */
export async function scopedTraceDetail(read: ObservabilityAttributionReadModel, traces: ObservabilityReadModel, detail: TraceDetail, reach: SpanReach): Promise<TraceDetail | undefined> {
  if (reach.kind === 'all') return detail;
  const ids = await spanIdsInReach(read, detail, reach);
  const calls = detail.calls.filter((call) => ids.has(call.id));
  const first = calls[0];
  if (first === undefined) return undefined;
  const session = calls.length === detail.calls.length && (await listedAsSession(traces, detail, first));
  const totals = zeroTotals();
  for (const call of calls) addTotals(totals, call);
  const ends = calls.flatMap((call) => (call.endedAt === null ? [] : [call.endedAt])).sort(byName);
  const startedAt = first.startedAt;
  const endedAt = ends.at(-1) ?? null;
  return {
    ...totals,
    id: detail.id,
    traceId: null,
    title: titleOf(first),
    status: calls.some((call) => call.status === 'error') ? 'error' : 'ok',
    agentName: first.agentName,
    projectId: null,
    projectName: null,
    endpoint: first.endpoint,
    providers: [...new Set(calls.flatMap((call) => (call.provider === null ? [] : [call.provider])))].sort(byName),
    keyHash: first.keyHash,
    keyLabel: first.keyLabel,
    tags: [...first.tags],
    ...(!session || detail.sessionSource === undefined ? {} : { sessionSource: detail.sessionSource }),
    ...(!session || detail.clientTrajectoryId === undefined ? {} : { clientTrajectoryId: detail.clientTrajectoryId }),
    startedAt,
    endedAt,
    responseTimeMs: responseTimeMs(startedAt, endedAt),
    callCount: calls.length,
    toolCalls: calls.reduce((sum, call) => sum + (call.toolCallNames?.length ?? 0), 0),
    errors: calls.filter((call) => call.status === 'error').length,
    // Whether text was kept is itself about spans the reader may not see.
    captureText: false,
    calls,
    events: detail.events.filter((event) => ids.has(event.requestId)),
  };
}

// ── Directory ────────────────────────────────────────────────────────────────

/** The ids a response names, by kind, for the directory to name. */
export interface DirectoryRefs {
  readonly keys: readonly string[];
  readonly users: readonly string[];
  readonly workspaces: readonly string[];
}

const RESERVED_GROUPS: ReadonlySet<string> = new Set([GROUP_UNASSIGNED, GROUP_UNATTRIBUTED, GROUP_OTHER, GROUP_ALL]);

/**
 * The key group falls back to a legacy label or fingerprint for calls made
 * before attribution, which is no key id, so only ids are looked up there;
 * a reserved group name is never looked up.
 */
export function refsForGroups(groupBy: UsageGroupBy | null, names: Iterable<string>): DirectoryRefs {
  const ids = [...new Set(names)].filter((name) => !RESERVED_GROUPS.has(name)).sort(byName);
  switch (groupBy) {
    case 'key':
      return { keys: ids.filter(isKeyId), users: [], workspaces: [] };
    case 'user':
      return { keys: [], users: ids, workspaces: [] };
    case 'workspace':
      return { keys: [], users: [], workspaces: ids };
    default:
      return { keys: [], users: [], workspaces: [] };
  }
}

export function refsForCalls(rows: readonly CallRow[]): DirectoryRefs {
  const collect = (pick: (row: CallRow) => string | null): readonly string[] =>
    [...new Set(rows.flatMap((row) => { const id = pick(row); return id === null ? [] : [id]; }))].sort(byName);
  return { keys: collect((row) => row.keyId), users: collect((row) => row.userId), workspaces: collect((row) => row.workspaceId) };
}
