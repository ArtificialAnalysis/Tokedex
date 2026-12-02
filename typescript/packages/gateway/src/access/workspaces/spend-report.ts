// The Spend report: what a calendar month cost, by workspace, key, person or
// model, from the spend ledger alone, so it reads the same with tracing off.
//
// Every grouping adds up to one anchor total: the org's counters when the
// reader may read the org, otherwise the reachable workspaces' (a workspace
// route's own, or the key's own when drilling into one). A workspace whose
// own counters the reader may not read, one where a developer reads only
// their own keys' spend, adds up to the keys the reader reads there instead,
// so its total never shows anyone else's. Whatever the rows do not account
// for (Playground keys, removed keys, keys out of the reader's reach, attempts
// that named no model) is one `other` row, so the total never moves with the
// grouping, and coverage is the anchor's in every view.
//
// Every cost, the total's and each row's, is read from model-day counters,
// which only calls write: a budget adjustment writes its budget's own counter
// alone, so a credit or correction moves what a budget has left and never the
// report, and every row still adds up to the total. Calls, tokens and the
// unpriced and estimated counts are read from day counters, which also count
// calls that named no model. The ledger keeps both 400 days, so an older
// period is refused, and a previous month older than that is not compared
// with at all rather than with what is left of it.
//
// By model, a reader of everything the total adds up (the org, or whole
// workspaces) reads one row per public model id, the one requests name and a
// model's budget binds, from each model's own counters (`model` scopes) there.
// A reader of only some keys, and a key's own models, read the model each
// provider billed instead: no counter holds a key's spend by public model.
// So does a month whose spend the model counters do not all hold, spend
// settled before the gateway counted by public model: its billed models
// still name it, where public ones would leave it unnamed.
//
// Every counter is read through the request's spend reader, so a scope
// outside the reader's `spend.read` is never read and never shown.

import { csvCell } from '@tokedex/gateway-dashboard/client';
import {
  AccessApiError,
  ORG_SCOPE_ID,
  formatUsdAmount,
  invalid,
  modelOfScopeId,
  reportMonth,
  type AccessJson,
  type AccessKeyRecord,
  type ReportMonth,
  type SpendReader,
  type SpendScopeKind,
} from '../contract/index.js';
import { keyWorkspace, personalKeyHolder } from './keys.js';
import type { WorkspaceRecord } from './model.js';

export const SPEND_REPORT_GROUPS = ['workspace', 'key', 'person', 'model'] as const;
export type SpendReportGroup = (typeof SPEND_REPORT_GROUPS)[number];

const DAY_MS = 86_400_000;
/** How long the ledger keeps day and model-day counters (`limits/runtime.ts`). */
const BREAKDOWN_KEPT_MS = 400 * DAY_MS;
/** A projection needs a few days of spend to say anything. */
const PROJECTION_MIN_DAYS = 3;

export interface SpendReportQuery {
  readonly period: ReportMonth;
  readonly groupBy: SpendReportGroup;
  readonly keyId: string | null;
}

/**
 * `period` (`YYYY-MM`, the current UTC month when absent), `groupBy` and the
 * drill-down `keyId`. A workspace route groups by key by default and has no
 * workspace grouping; only the model grouping drills into one key.
 */
export function parseSpendReportQuery(query: URLSearchParams, now: number, route: 'org' | 'workspace'): SpendReportQuery {
  const period = reportMonth(query.get('period'), now, { fallback: 'current', param: 'period', message: 'period is YYYY-MM' });
  if (period.start < now - BREAKDOWN_KEPT_MS) throw invalid('period', 'period is out of range: the breakdown is kept 13 months');
  if (period.start > now) throw invalid('period', 'period is out of range: that month has not begun');
  const groups = route === 'org' ? SPEND_REPORT_GROUPS : SPEND_REPORT_GROUPS.filter((group) => group !== 'workspace');
  const groupBy = query.get('groupBy') ?? (route === 'org' ? 'workspace' : 'key');
  if (!(groups as readonly string[]).includes(groupBy)) throw invalid('groupBy', `groupBy is one of ${groups.join(', ')}`);
  const keyId = query.get('keyId');
  if (keyId !== null && groupBy !== 'model') throw invalid('keyId', 'keyId drills into one key\'s models: it goes with groupBy=model');
  return { period, groupBy: groupBy as SpendReportGroup, keyId };
}

export type SpendReportKeyKind = 'personal' | 'workspace';

/** What a row is: who or what it groups, as the server names it. */
interface RowMeta {
  readonly group: string;
  readonly name: string;
  readonly workspaceId: string | null;
  readonly workspaceSlug: string | null;
  readonly workspaceName: string | null;
  readonly keyId: string | null;
  readonly keyName: string | null;
  readonly keyKind: SpendReportKeyKind | null;
  readonly userId: string | null;
  readonly person: string | null;
  readonly heldBy: string | null;
  readonly model: string | null;
}

export interface SpendReportRow extends RowMeta {
  readonly kind: 'line' | 'other' | 'total';
  readonly calls: number;
  /** Null on a model grouping's rows: model counters do not split these, so only the total and coverage count them. */
  readonly unpricedCalls: number | null;
  readonly estimatedCalls: number | null;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly costNanoUsd: number;
  /** The same row over the compare window; null when it spent nothing there, or there is no compare window. */
  readonly previousNanoUsd: number | null;
  /** Cost per day, aligned with the report's `days`. */
  readonly daily: readonly number[];
}

/** What a `model` row names: the public model id requests name, or the model a provider billed (`<provider>/<model>`). */
export type SpendReportModelIds = 'public' | 'billed';

export interface SpendReport {
  readonly period: ReportMonth;
  readonly current: boolean;
  readonly groupBy: SpendReportGroup;
  readonly keyId: string | null;
  /** For the model grouping, what its rows name; null for any other. */
  readonly modelIds: SpendReportModelIds | null;
  /** UTC day starts covered: through today for the current month. */
  readonly days: readonly number[];
  /** Null when the previous month starts before the ledger's 400 days. */
  readonly compare: { readonly label: string; readonly from: number; readonly to: number; readonly likeForLike: boolean } | null;
  /** Line rows by cost, then the `other` row when there is one. */
  readonly rows: readonly SpendReportRow[];
  readonly total: SpendReportRow;
  readonly projectedNanoUsd: number | null;
  readonly coverage: { readonly calls: number; readonly pricedCalls: number; readonly unpricedCalls: number; readonly estimatedCalls: number };
}

export interface SpendReportInput extends SpendReportQuery {
  readonly reader: SpendReader;
  readonly now: number;
  /** The workspace a workspace route reports on; undefined on the org route. */
  readonly single: string | undefined;
  /** The workspaces the reader reaches, wholly or through its own keys, by id: only that one on a workspace route. */
  readonly workspaces: ReadonlyMap<string, WorkspaceRecord>;
  /** Every key record, revoked ones included. */
  readonly keys: readonly AccessKeyRecord[];
  readonly people: ReadonlyMap<string, string>;
}

// ── Tallies ──────────────────────────────────────────────────────────────────

interface Tally {
  calls: number;
  unpricedCalls: number;
  estimatedCalls: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costNanoUsd: number;
  readonly daily: number[];
}

const COUNTS = ['calls', 'unpricedCalls', 'estimatedCalls', 'inputTokens', 'cachedInputTokens', 'outputTokens', 'costNanoUsd'] as const;

function emptyTally(days: number): Tally {
  return { calls: 0, unpricedCalls: 0, estimatedCalls: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costNanoUsd: 0, daily: new Array<number>(days).fill(0) };
}

/** What a day or model-day counter counts besides its cost; a model-day counter counts no unpriced or estimated calls. */
interface CallFacts {
  readonly calls: number;
  readonly unpricedCalls?: number;
  readonly estimatedCalls?: number;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
}

function addCalls(tally: Tally, facts: CallFacts): void {
  tally.calls += facts.calls;
  tally.unpricedCalls += facts.unpricedCalls ?? 0;
  tally.estimatedCalls += facts.estimatedCalls ?? 0;
  tally.inputTokens += facts.inputTokens;
  tally.cachedInputTokens += facts.cachedInputTokens;
  tally.outputTokens += facts.outputTokens;
}

/** A model-day counter's cost, on its day. */
function addCost(tally: Tally, spentNanoUsd: number, day: number): void {
  tally.costNanoUsd += spentNanoUsd;
  if (day >= 0 && day < tally.daily.length) tally.daily[day]! += spentNanoUsd;
}

function addTally(into: Tally, from: Tally): void {
  for (const field of COUNTS) into[field] += from[field];
  from.daily.forEach((amount, day) => (into.daily[day]! += amount));
}

function spent(tally: Tally): boolean {
  return tally.calls > 0 || tally.costNanoUsd > 0;
}

/** What the anchor holds beyond the rows, never below zero. */
function remainder(anchor: Tally, rows: readonly Tally[]): Tally {
  const sum = emptyTally(anchor.daily.length);
  for (const row of rows) addTally(sum, row);
  const rest = emptyTally(anchor.daily.length);
  for (const field of COUNTS) rest[field] = Math.max(0, anchor[field] - sum[field]);
  anchor.daily.forEach((amount, day) => (rest.daily[day] = Math.max(0, amount - sum.daily[day]!)));
  return rest;
}

/** UTC days, both ends inclusive. */
interface DayRange {
  readonly fromDay: number;
  readonly toDay: number;
}

function dayCount(range: DayRange): number {
  return Math.max(0, Math.round((range.toDay - range.fromDay) / DAY_MS) + 1);
}

// ── Planning ─────────────────────────────────────────────────────────────────

interface KeyInReach {
  readonly key: AccessKeyRecord;
  readonly workspaceId: string;
  readonly kind: SpendReportKeyKind;
}

const NO_META: Omit<RowMeta, 'group' | 'name'> = {
  workspaceId: null, workspaceSlug: null, workspaceName: null, keyId: null, keyName: null, keyKind: null, userId: null, person: null, heldBy: null, model: null,
};

const OTHER_NAME: Readonly<Record<SpendReportGroup, string>> = {
  workspace: 'Outside workspaces',
  key: 'Other keys',
  person: 'Other keys',
  model: 'Model not reported',
};

/** Scopes of one kind, read together. */
interface ScopeSet {
  readonly scopeKind: SpendScopeKind;
  readonly scopeIds: readonly string[];
}

/** What one read of the ledger is grouped by, decided once for the period and its compare window alike. */
interface Plan {
  /** The counters every grouping adds up to. */
  readonly anchor: readonly ScopeSet[];
  /** Inference keys of a reachable workspace. */
  readonly keys: ReadonlyMap<string, KeyInReach>;
  /** The reachable workspaces whose own counters the reader reads. */
  readonly whole: readonly string[];
  /** Every other reachable workspace, with the keys the reader reads in it: its spend is theirs. */
  readonly keysOnly: ReadonlyMap<string, readonly string[]>;
  readonly drill: KeyInReach | undefined;
  /**
   * Where the anchor's spend is read whole (`org_default`, or the whole
   * workspaces), when it is read whole: the containers of the `model` scopes
   * a model row reads. Undefined when any of it is some keys' alone.
   */
  readonly modelContainers: readonly string[] | undefined;
}

function plan(input: SpendReportInput): Plan {
  const keys = new Map<string, KeyInReach>();
  for (const key of input.keys) {
    if (key.type !== 'inference') continue;
    const workspaceId = keyWorkspace(key);
    if (workspaceId === null || !input.workspaces.has(workspaceId)) continue;
    keys.set(key.keyId, { key, workspaceId, kind: key.owner.kind === 'personal' ? 'personal' : 'workspace' });
  }
  const whole: string[] = [];
  const keysOnly = new Map<string, string[]>();
  for (const workspaceId of [...input.workspaces.keys()].sort()) {
    if (input.reader.reads({ kind: 'workspace', id: workspaceId })) whole.push(workspaceId);
    else keysOnly.set(workspaceId, []);
  }
  for (const [keyId, held] of keys) {
    if (keysOnly.has(held.workspaceId) && input.reader.reads({ kind: 'key', id: keyId })) keysOnly.get(held.workspaceId)!.push(keyId);
  }
  if (input.keyId !== null) {
    // A key outside the route's reach, or one in it the reader may not read, is the 404 an unknown one is.
    const drill = keys.get(input.keyId);
    if (drill === undefined || !input.reader.reads({ kind: 'key', id: input.keyId })) throw new AccessApiError('not_found', 'not found');
    return { anchor: [{ scopeKind: 'key', scopeIds: [input.keyId] }], keys, whole, keysOnly, drill, modelContainers: undefined };
  }
  const org = input.single === undefined && input.reader.reads({ kind: 'org', id: ORG_SCOPE_ID });
  const someKeys = [...keysOnly.values()].flat();
  return {
    anchor: org
      ? [{ scopeKind: 'org', scopeIds: [ORG_SCOPE_ID] }]
      : [{ scopeKind: 'workspace', scopeIds: whole }, { scopeKind: 'key', scopeIds: someKeys }],
    keys,
    whole,
    keysOnly,
    drill: undefined,
    modelContainers: org ? [ORG_SCOPE_ID] : someKeys.length === 0 ? whole : undefined,
  };
}

// ── Reading ──────────────────────────────────────────────────────────────────

interface Grouped {
  readonly anchor: Tally;
  readonly rows: ReadonlyMap<string, { readonly meta: RowMeta; readonly tally: Tally }>;
}

async function group(input: SpendReportInput, how: Plan, range: DayRange): Promise<Grouped> {
  const days = dayCount(range);
  const { reader } = input;
  const dayOf = (start: number) => Math.round((start - range.fromDay) / DAY_MS);
  const modelCounters = async (scopeKind: SpendScopeKind, scopeIds: readonly string[]) =>
    (scopeIds.length === 0 ? [] : await reader.modelCounters({ scopeKind, fromDay: range.fromDay, toDay: range.toDay, scopeIds }));
  /** Each scope's tally: its calls, tokens and counts from its day counters, its cost from its model-day counters. */
  const tallies = async (scopeKind: SpendScopeKind, scopeIds: readonly string[]): Promise<ReadonlyMap<string, Tally>> => {
    const wanted = new Set(scopeIds);
    const byScope = new Map<string, Tally>();
    const of = (scopeId: string): Tally => {
      const held = byScope.get(scopeId) ?? emptyTally(days);
      byScope.set(scopeId, held);
      return held;
    };
    const [dayRows, modelRows] = scopeIds.length === 0 ? [[], []] : await Promise.all([
      reader.counters({ scopeKind, window: 'day', from: range.fromDay, to: range.toDay, scopeIds }),
      modelCounters(scopeKind, scopeIds),
    ]);
    for (const counter of dayRows) if (wanted.has(counter.scope.id)) addCalls(of(counter.scope.id), counter);
    for (const counter of modelRows) if (wanted.has(counter.scope.id)) addCost(of(counter.scope.id), counter.spentNanoUsd, dayOf(counter.day));
    return byScope;
  };

  const anchor = emptyTally(days);
  for (const set of how.anchor) {
    for (const tally of (await tallies(set.scopeKind, set.scopeIds)).values()) addTally(anchor, tally);
  }

  const rows = new Map<string, { meta: RowMeta; tally: Tally }>();
  const into = (meta: RowMeta): Tally => {
    const held = rows.get(meta.group) ?? { meta, tally: emptyTally(days) };
    rows.set(meta.group, held);
    return held.tally;
  };
  const workspaceMeta = (workspaceId: string): Pick<RowMeta, 'workspaceId' | 'workspaceSlug' | 'workspaceName'> => {
    const workspace = input.workspaces.get(workspaceId);
    return { workspaceId, workspaceSlug: workspace?.slug ?? null, workspaceName: workspace?.name ?? null };
  };
  // A workspace route's rows all belong to its workspace.
  const routeMeta = input.single === undefined ? {} : workspaceMeta(input.single);

  switch (input.groupBy) {
    case 'workspace': {
      const row = (workspaceId: string) => into({ ...NO_META, group: workspaceId, name: input.workspaces.get(workspaceId)!.name, ...workspaceMeta(workspaceId) });
      for (const [workspaceId, tally] of await tallies('workspace', how.whole)) addTally(row(workspaceId), tally);
      for (const [keyId, tally] of await tallies('key', [...how.keysOnly.values()].flat())) addTally(row(how.keys.get(keyId)!.workspaceId), tally);
      break;
    }
    case 'key':
    case 'person': {
      for (const [keyId, tally] of await tallies('key', [...how.keys.keys()])) {
        const held = how.keys.get(keyId)!;
        addTally(into(keyRowMeta(input, held, workspaceMeta(held.workspaceId))), tally);
      }
      break;
    }
    case 'model': {
      if (how.modelContainers !== undefined) {
        // Each public model's own counters where the anchor is read whole: which models spent there, then their tallies.
        const containers = new Set(how.modelContainers);
        const inReach = (scopeId: string): boolean => containers.has(modelOfScopeId(scopeId)?.workspaceId ?? ORG_SCOPE_ID);
        const spentOn = await reader.counters({ scopeKind: 'model', window: 'day', from: range.fromDay, to: range.toDay });
        const scopeIds = [...new Set(spentOn.map((counter) => counter.scope.id))].filter(inReach).sort();
        for (const [scopeId, tally] of await tallies('model', scopeIds)) {
          const model = modelOfScopeId(scopeId)!.publicModelId;
          addTally(into({ ...NO_META, ...routeMeta, group: model, name: model, model }), tally);
        }
        break;
      }
      const drilled = how.drill === undefined ? {} : { keyId: how.drill.key.keyId, keyName: how.drill.key.name, keyKind: how.drill.kind, ...workspaceMeta(how.drill.workspaceId) };
      for (const set of how.anchor) {
        const scoped = new Set(set.scopeIds);
        for (const counter of await modelCounters(set.scopeKind, set.scopeIds)) {
          if (!scoped.has(counter.scope.id)) continue;
          const model = `${counter.provider}/${counter.model}`;
          const row = into({ ...NO_META, ...routeMeta, ...drilled, group: model, name: model, model });
          addCalls(row, counter);
          addCost(row, counter.spentNanoUsd, dayOf(counter.day));
        }
      }
      break;
    }
  }
  return { anchor, rows };
}

/** A key's row, or for the person grouping, its holder's (or its workspace's keys with no holder). */
function keyRowMeta(input: SpendReportInput, held: KeyInReach, workspace: Pick<RowMeta, 'workspaceId' | 'workspaceSlug' | 'workspaceName'>): RowMeta {
  const holder = personalKeyHolder(held.key);
  const person = holder === null ? null : input.people.get(holder) ?? holder;
  if (input.groupBy === 'key') {
    return { ...NO_META, ...workspace, group: held.key.keyId, name: held.key.name, keyId: held.key.keyId, keyName: held.key.name, keyKind: held.kind, userId: holder, person, heldBy: held.key.heldBy?.label ?? null };
  }
  if (holder !== null) {
    // On the org route a person is one row across every workspace they hold keys in.
    return { ...NO_META, ...(input.single === undefined ? {} : workspace), group: holder, name: person!, userId: holder, person };
  }
  const name = input.single === undefined ? `Workspace keys · ${workspace.workspaceName ?? held.workspaceId}` : 'Workspace keys';
  return { ...NO_META, ...workspace, group: `workspace:${held.workspaceId}`, name };
}

// ── The report ───────────────────────────────────────────────────────────────

/** `split` is false for a row read from model counters, which count no unpriced or estimated calls. */
function rowOf(meta: RowMeta, kind: SpendReportRow['kind'], tally: Tally, previous: Tally | undefined, split = true): SpendReportRow {
  return {
    ...meta,
    kind,
    calls: tally.calls,
    unpricedCalls: split ? tally.unpricedCalls : null,
    estimatedCalls: split ? tally.estimatedCalls : null,
    inputTokens: tally.inputTokens,
    cachedInputTokens: tally.cachedInputTokens,
    outputTokens: tally.outputTokens,
    costNanoUsd: tally.costNanoUsd,
    previousNanoUsd: previous !== undefined && spent(previous) ? previous.costNanoUsd : null,
    daily: [...tally.daily],
  };
}

/** Whether a grouping's rows name every dollar its anchor holds by model: the model counters hold all of it. */
function namesAllSpend(grouped: Grouped): boolean {
  let named = 0;
  for (const row of grouped.rows.values()) named += row.tally.costNanoUsd;
  return named >= grouped.anchor.costNanoUsd;
}

export async function spendReport(input: SpendReportInput): Promise<SpendReport> {
  const { period, now } = input;
  const how = plan(input);
  const current = period.start <= now && now < period.end;
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const range: DayRange = { fromDay: period.start, toDay: current ? today : period.end - DAY_MS };
  const days = dayCount(range);
  // The previous month: its first `days` days while this one is still running, all of it once this one closed.
  const start = new Date(period.start);
  const previousStart = Date.UTC(start.getUTCFullYear(), start.getUTCMonth() - 1, 1);
  const compareTo = current ? Math.min(previousStart + days * DAY_MS, period.start) : period.start;
  // Day counters older than the ledger keeps are pruned: a partial month would read as a drop, or as new spend.
  const compare = previousStart < now - BREAKDOWN_KEPT_MS
    ? null
    : { label: new Date(previousStart).toISOString().slice(0, 7), from: previousStart, to: compareTo, likeForLike: current };
  const split = input.groupBy !== 'model';

  const compareRange = compare === null ? undefined : { fromDay: compare.from, toDay: compare.to - DAY_MS };
  let grouping = how;
  let [shown, compared] = await Promise.all([group(input, grouping, range), compareRange === undefined ? undefined : group(input, grouping, compareRange)]);
  const byPublicModel = (chosen: Plan): boolean => input.groupBy === 'model' && chosen.modelContainers !== undefined;
  if (byPublicModel(grouping) && !namesAllSpend(shown)) {
    grouping = { ...how, modelContainers: undefined };
    [shown, compared] = await Promise.all([group(input, grouping, range), compareRange === undefined ? undefined : group(input, grouping, compareRange)]);
  }
  // Public rows beside a month before them that they do not all name compare with nothing rather than with part of it.
  const comparedRows = compared !== undefined && (!byPublicModel(grouping) || namesAllSpend(compared)) ? compared : undefined;
  const lines = [...shown.rows.values()]
    .filter((row) => spent(row.tally))
    .map((row) => rowOf(row.meta, 'line', row.tally, comparedRows?.rows.get(row.meta.group)?.tally, split))
    .sort((left, right) => right.costNanoUsd - left.costNanoUsd || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  const rest = remainder(shown.anchor, lines.map((line) => shown.rows.get(line.group)!.tally));
  const restBefore = comparedRows === undefined ? undefined : remainder(comparedRows.anchor, [...comparedRows.rows.values()].filter((row) => spent(row.tally)).map((row) => row.tally));
  const other = spent(rest) ? [rowOf({ ...NO_META, group: 'other', name: OTHER_NAME[input.groupBy] }, 'other', rest, restBefore, split)] : [];
  const anchor = shown.anchor;
  const total = rowOf({ ...NO_META, group: 'total', name: 'Total' }, 'total', anchor, compared?.anchor);
  // Linear: spend so far, at the rate it has run since the month began.
  const projected = current && days >= PROJECTION_MIN_DAYS
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.round((anchor.costNanoUsd * (period.end - period.start)) / (now - period.start)))
    : null;
  return {
    period,
    current,
    groupBy: input.groupBy,
    keyId: input.keyId,
    modelIds: input.groupBy !== 'model' ? null : grouping.modelContainers === undefined ? 'billed' : 'public',
    days: Array.from({ length: days }, (_, day) => range.fromDay + day * DAY_MS),
    compare,
    rows: [...lines, ...other],
    total,
    projectedNanoUsd: projected,
    coverage: { calls: anchor.calls, pricedCalls: Math.max(0, anchor.calls - anchor.unpricedCalls), unpricedCalls: anchor.unpricedCalls, estimatedCalls: anchor.estimatedCalls },
  };
}

// ── Wire ─────────────────────────────────────────────────────────────────────

/** Six places, the API's display precision, or nine where amounts must add up exactly; never below zero. */
function usd(nano: number, places = 6): string {
  return formatUsdAmount(Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(nano))), places);
}

function day(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function rowJson(row: SpendReportRow): Record<string, AccessJson> {
  return {
    group: row.group,
    kind: row.kind,
    name: row.name,
    workspaceId: row.workspaceId,
    workspaceSlug: row.workspaceSlug,
    workspaceName: row.workspaceName,
    keyId: row.keyId,
    keyName: row.keyName,
    keyKind: row.keyKind,
    userId: row.userId,
    person: row.person,
    heldBy: row.heldBy,
    model: row.model,
    calls: row.calls,
    unpricedCalls: row.unpricedCalls,
    estimatedCalls: row.estimatedCalls,
    inputTokens: row.inputTokens,
    cachedInputTokens: row.cachedInputTokens,
    outputTokens: row.outputTokens,
    costUsd: usd(row.costNanoUsd),
    previousCostUsd: row.previousNanoUsd === null ? null : usd(row.previousNanoUsd),
    daily: row.daily.map((amount) => usd(amount)),
  };
}

export function spendReportJson(report: SpendReport): Record<string, AccessJson> {
  return {
    object: 'spend_report',
    period: report.period.label,
    periodStart: new Date(report.period.start).toISOString(),
    periodEnd: new Date(report.period.end).toISOString(),
    current: report.current,
    groupBy: report.groupBy,
    keyId: report.keyId,
    modelIds: report.modelIds,
    days: report.days.map(day),
    compare: report.compare === null
      ? null
      : { period: report.compare.label, from: new Date(report.compare.from).toISOString(), to: new Date(report.compare.to).toISOString(), likeForLike: report.compare.likeForLike },
    data: report.rows.map(rowJson),
    total: rowJson(report.total),
    projectedCostUsd: report.projectedNanoUsd === null ? null : usd(report.projectedNanoUsd),
    coverage: { ...report.coverage },
  };
}

const CSV_COLUMNS = [
  'period', 'name', 'workspace_id', 'workspace_slug', 'workspace_name', 'key_id', 'key_name', 'key_kind', 'person', 'held_by', 'model',
  'calls', 'unpriced_calls', 'estimated_calls', 'input_tokens', 'cached_input_tokens', 'output_tokens', 'cost_usd', 'previous_cost_usd',
] as const;

/**
 * Tidy: the line rows and the `other` row, never a total, with amounts to the
 * nano-dollar, so a column sums to the report's total exactly. Every cell
 * through `csvCell`, so a workspace or key name can never become a
 * spreadsheet formula.
 */
export function spendReportCsv(report: SpendReport): string {
  const line = (row: SpendReportRow): string => {
    const cells: Record<(typeof CSV_COLUMNS)[number], unknown> = {
      period: report.period.label,
      name: row.name,
      workspace_id: row.workspaceId,
      workspace_slug: row.workspaceSlug,
      workspace_name: row.workspaceName,
      key_id: row.keyId,
      key_name: row.keyName,
      key_kind: row.keyKind,
      person: row.person,
      held_by: row.heldBy,
      model: row.model,
      calls: row.calls,
      unpriced_calls: row.unpricedCalls,
      estimated_calls: row.estimatedCalls,
      input_tokens: row.inputTokens,
      cached_input_tokens: row.cachedInputTokens,
      output_tokens: row.outputTokens,
      cost_usd: usd(row.costNanoUsd, 9),
      previous_cost_usd: row.previousNanoUsd === null ? '' : usd(row.previousNanoUsd, 9),
    };
    return CSV_COLUMNS.map((column) => csvCell(cells[column])).join(',');
  };
  return [CSV_COLUMNS.join(','), ...report.rows.map(line)].join('\n') + '\n';
}

/** `spend_<workspace slug | all-workspaces>_<YYYY-MM>_by-<group>.csv`; a slug is already filename-safe. */
export function spendReportFilename(report: SpendReport, slug: string | undefined): string {
  return `spend_${slug ?? 'all-workspaces'}_${report.period.label}_by-${report.groupBy}.csv`;
}
