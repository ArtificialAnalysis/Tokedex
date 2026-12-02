// Shared semantics every spend store backend applies identically: which UTC
// window an instant falls in, what a settlement adds to which counters, the
// shape and amount checks run before anything is applied, and the orderings
// results come back in. The in-memory reference, the embedded SQLite ledger
// and the Postgres adapter all call these, so the arithmetic cannot drift
// between them.

import { isStorableText } from './access-store-support.js';
import {
  SPEND_COUNTER_LIMIT,
  SpendAmountError,
  SpendFloorError,
  type SpendApplyOptions,
  type SpendCounter,
  type SpendCounterKey,
  type SpendCounterQuery,
  type SpendCountersRequest,
  type SpendModelCountersRequest,
  type SpendModelCounterKey,
  type SpendPruneCutoffs,
  type SpendReprice,
  type SpendScope,
  type SpendScopeKind,
  type SpendSettlement,
  type SpendTokenSums,
  type SpendUnpricedQuery,
  type SpendUnpricedSettlementsQuery,
  type SpendUsageDetail,
  type SpendWindow,
} from './spend.js';

export const SPEND_WINDOWS: readonly SpendWindow[] = ['day', 'week', 'month', 'total'];
export const SPEND_SCOPE_KINDS: readonly SpendScopeKind[] = ['key', 'member', 'user', 'workspace', 'org', 'model'];
export const SPEND_SCOPE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
/** The longest public model id a `model` scope's id ends with: the compiled schemas' bound. */
export const SPEND_MODEL_ID_MAX_LENGTH = 512;
const CONTROL_CHARACTER = /\p{Cc}/u;
export const SETTLEMENT_PRICINGS: readonly SpendSettlement['pricing'][] = ['provider_reported', 'priced', 'estimated', 'unpriced', 'none'];
export const SETTLEMENT_REASON_CODES: readonly NonNullable<SpendSettlement['reasonCode']>[] = ['correction', 'grant', 'refund'];
export const SPEND_TOKEN_FIELDS: readonly (keyof SpendTokenSums)[] = ['inputTokens', 'outputTokens', 'cachedInputTokens', 'cacheCreationInputTokens', 'reasoningOutputTokens'];

const DAY_MS = 86_400_000;

function fail(message: string): never {
  throw new TypeError(message);
}

/**
 * The start (epoch ms) of the UTC window containing `at`: midnight, the ISO
 * week's Monday, the first of the month, or 0 for `total`.
 */
export function spendWindowStart(window: SpendWindow, at: number): number {
  if (!Number.isSafeInteger(at) || at < 0) fail('a spend instant is a non-negative integer of epoch milliseconds');
  const day = Math.floor(at / DAY_MS);
  switch (window) {
    case 'day':
      return day * DAY_MS;
    case 'week':
      // 1970-01-01 was a Thursday, three days after a Monday.
      return (day - ((day + 3) % 7)) * DAY_MS;
    case 'month': {
      const date = new Date(at);
      return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
    }
    case 'total':
      return 0;
    default:
      return fail('unknown spend window');
  }
}

/**
 * The end (epoch ms, exclusive) of the UTC window that starts at `start`: the
 * next window's start, or null for `total`, which never ends.
 */
export function spendWindowEnd(window: SpendWindow, start: number): number | null {
  if (!Number.isSafeInteger(start) || start < 0) fail('a spend window start is a non-negative integer of epoch milliseconds');
  switch (window) {
    case 'day':
      return start + DAY_MS;
    case 'week':
      return start + 7 * DAY_MS;
    case 'month': {
      const date = new Date(start);
      return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
    }
    case 'total':
      return null;
    default:
      return fail('unknown spend window');
  }
}

/**
 * Whether an id is a `model` scope's: `<container>:<public model id>`, the
 * container a workspace id or `org_default` (no colon), the model id 1 to 512
 * characters of storable text with no control character. A model id may hold
 * colons: the first one ends the container.
 */
export function isSpendModelScopeId(id: string): boolean {
  const at = id.indexOf(':');
  if (at <= 0) return false;
  const model = id.slice(at + 1);
  return SPEND_SCOPE_ID.test(id.slice(0, at)) && model.length > 0 && model.length <= SPEND_MODEL_ID_MAX_LENGTH && isStorableText(model) && !CONTROL_CHARACTER.test(model);
}

export function assertSpendScope(scope: SpendScope, field = 'scope'): void {
  if (typeof scope !== 'object' || scope === null) fail(`${field} must be an object`);
  if (!SPEND_SCOPE_KINDS.includes(scope.kind)) fail(`${field}.kind must be one of ${SPEND_SCOPE_KINDS.join(', ')}`);
  if (typeof scope.id !== 'string') fail(`${field}.id must be a string`);
  if (scope.kind === 'model') {
    if (!isSpendModelScopeId(scope.id)) fail(`${field}.id must be <container>:<public model id>`);
  } else if (!SPEND_SCOPE_ID.test(scope.id)) {
    fail(`${field}.id must match ${SPEND_SCOPE_ID.source}`);
  }
}

export function assertSpendWindow(window: SpendWindow): void {
  if (!SPEND_WINDOWS.includes(window)) fail(`window must be one of ${SPEND_WINDOWS.join(', ')}`);
}

export function assertSpendScopeKind(kind: SpendScopeKind): void {
  if (!SPEND_SCOPE_KINDS.includes(kind)) fail(`scopeKind must be one of ${SPEND_SCOPE_KINDS.join(', ')}`);
}

export function assertSpendInstant(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0) fail(`${field} must be a non-negative integer of epoch milliseconds`);
}

// Settlement text round-trips through SQLite and Postgres, which cannot both
// keep a NUL or a lone surrogate (see `isStorableText`).
function isIdText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && isStorableText(value);
}

function checkOptionalString(value: unknown, field: string): void {
  if (value !== undefined && !isIdText(value)) fail(`${field} must be a non-empty well-formed string of at most 256 characters without NUL when present`);
}

/** Only descriptive identity crosses the ledger boundary, never credential material. */
export function assertSpendProviderKey(value: unknown): asserts value is NonNullable<SpendSettlement['providerKey']> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('providerKey must be an object');
  const key = value as Record<string, unknown>;
  if (Object.keys(key).some((field) => !['id', 'slot', 'origin'].includes(field))) fail('providerKey has an unknown field');
  if (!isIdText(key['id']) || !isIdText(key['slot'])) fail('providerKey id and slot must be non-empty well-formed identifiers');
  if (key['origin'] !== 'workspace' && key['origin'] !== 'global' && key['origin'] !== 'environment') fail('providerKey origin is invalid');
}

const USAGE_DETAIL_FIELDS = ['estimated', 'cacheCreationByTtl', 'toolCalls', 'providerApiId'];
// A hosted tool's id, as the catalogue names one.
const TOOL_ID = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** What a later price reads, so it holds counts and a hosted tool's id only. */
export function assertSpendUsageDetail(value: unknown): asserts value is SpendUsageDetail {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('usageDetail must be an object');
  const detail = value as Record<string, unknown>;
  if (Object.keys(detail).some((field) => !USAGE_DETAIL_FIELDS.includes(field))) fail('usageDetail has an unknown field');
  if (detail['estimated'] !== undefined && detail['estimated'] !== true) fail('usageDetail.estimated is true, or absent');
  const ttls = detail['cacheCreationByTtl'];
  if (ttls !== undefined && (!Array.isArray(ttls) || ttls.length > 16 || !ttls.every((entry: unknown) => typeof entry === 'object' && entry !== null
    && Object.keys(entry).every((field) => field === 'ttlSeconds' || field === 'tokens')
    && isCount((entry as Record<string, unknown>)['ttlSeconds']) && isCount((entry as Record<string, unknown>)['tokens'])))) {
    fail('usageDetail.cacheCreationByTtl is a list of { ttlSeconds, tokens } counts');
  }
  const tools = detail['toolCalls'];
  if (tools !== undefined && (typeof tools !== 'object' || tools === null || Array.isArray(tools) || Object.keys(tools).length > 32
    || !Object.entries(tools).every(([tool, calls]) => TOOL_ID.test(tool) && isCount(calls)))) {
    fail('usageDetail.toolCalls counts calls by hosted tool id');
  }
  if (detail['providerApiId'] !== undefined && !isIdText(detail['providerApiId'])) fail('usageDetail.providerApiId is a non-empty well-formed identifier');
}

/**
 * Refuses a settlement before anything is applied: shapes with a TypeError,
 * amounts (a cost or token count that is not a safe integer, a negative
 * attempt cost or token count) with `SpendAmountError`.
 */
export function assertSpendSettlementShape(settlement: SpendSettlement): void {
  if (typeof settlement !== 'object' || settlement === null) fail('a settlement must be an object');
  const id = settlement.settlementId;
  if (!isIdText(id)) fail('settlementId must be a non-empty well-formed string of at most 256 characters without NUL');
  if (settlement.kind !== 'attempt' && settlement.kind !== 'adjustment') fail('kind must be attempt or adjustment');
  assertSpendInstant(settlement.admittedAt, 'admittedAt');
  assertSpendInstant(settlement.settledAt, 'settledAt');
  if (!Array.isArray(settlement.scopes) || settlement.scopes.length === 0) fail('scopes must name at least one scope');
  const seen = new Set<string>();
  for (const scope of settlement.scopes) {
    assertSpendScope(scope, 'scopes[]');
    const key = `${scope.kind}:${scope.id}`;
    // A repeated scope would be charged twice for one call.
    if (seen.has(key)) fail('scopes must not repeat a scope');
    seen.add(key);
  }
  if (settlement.windows !== undefined) {
    if (!Array.isArray(settlement.windows) || settlement.windows.length === 0) fail('windows must name at least one window when present');
    for (const window of settlement.windows) assertSpendWindow(window);
    if (new Set(settlement.windows).size !== settlement.windows.length) fail('windows must not repeat a window');
  }
  if (settlement.kind === 'adjustment' && settlement.windows?.length !== 1) fail('an adjustment names exactly one window');
  if (!SETTLEMENT_PRICINGS.includes(settlement.pricing)) fail(`pricing must be one of ${SETTLEMENT_PRICINGS.join(', ')}`);
  for (const field of ['requestId', 'provider', 'model', 'deploymentId', 'priceSource', 'priceVersion'] as const) checkOptionalString(settlement[field], field);
  if (settlement.providerKey !== undefined) assertSpendProviderKey(settlement.providerKey);
  if (settlement.reasonCode !== undefined && !SETTLEMENT_REASON_CODES.includes(settlement.reasonCode)) fail(`reasonCode must be one of ${SETTLEMENT_REASON_CODES.join(', ')}`);
  if (settlement.usageDetail !== undefined) {
    if (settlement.kind !== 'attempt' || settlement.pricing !== 'unpriced') fail('usageDetail is kept only on an unpriced attempt');
    assertSpendUsageDetail(settlement.usageDetail);
  }
  // The store records when it priced an attempt; nothing applies one already priced that way.
  if (settlement.repricedAt !== undefined) fail('repricedAt is set by the store when it prices an unpriced attempt');
  if (!Number.isSafeInteger(settlement.costNanoUsd)) throw new SpendAmountError(id, 'cost is not a safe integer of nano-USD');
  if (settlement.kind === 'attempt' && settlement.costNanoUsd < 0) throw new SpendAmountError(id, 'an attempt cost is never negative');
  if (settlement.usage !== undefined) {
    if (typeof settlement.usage !== 'object' || settlement.usage === null || Array.isArray(settlement.usage)) fail('usage must be an object when present');
    for (const [field, value] of Object.entries(settlement.usage)) {
      if (!SPEND_TOKEN_FIELDS.includes(field as keyof SpendTokenSums)) fail('usage has an unknown token field');
      if (!Number.isSafeInteger(value) || (value as number) < 0) throw new SpendAmountError(id, `${field} is not a non-negative safe integer`);
    }
  }
}

export function assertSpendApplyOptions(options: SpendApplyOptions | undefined): void {
  if (options === undefined) return;
  if (typeof options !== 'object' || options === null) fail('apply options must be an object when present');
  const floor = options.floorNanoUsd;
  if (floor !== undefined && (!Number.isSafeInteger(floor) || floor < 0)) fail('floorNanoUsd must be a non-negative safe integer of nano-USD when present');
}

function checkWindowBound(value: number, field: string): void {
  if (!Number.isSafeInteger(value)) fail(`${field} must be an integer of epoch milliseconds`);
}

function checkScopeIds(scopeIds: readonly string[] | undefined): void {
  if (scopeIds === undefined) return;
  if (!Array.isArray(scopeIds) || !scopeIds.every((id) => typeof id === 'string' && isStorableText(id))) fail('scopeIds must be an array of well-formed strings without NUL');
}

export function assertSpendCounterQuery(query: SpendCounterQuery): void {
  assertSpendWindow(query.window);
  checkWindowBound(query.windowStartFrom, 'windowStartFrom');
  checkWindowBound(query.windowStartTo, 'windowStartTo');
  if (query.scopes !== undefined) for (const scope of query.scopes) assertSpendScope(scope, 'scopes[]');
  if (query.scopeKind !== undefined) assertSpendScopeKind(query.scopeKind);
  if (query.orderBy !== undefined && query.orderBy !== 'spent_desc') fail('orderBy must be spent_desc when present');
  if (query.limit !== undefined && (!Number.isSafeInteger(query.limit) || query.limit < 1)) fail('limit must be a positive integer');
}

export function assertSpendCountersRequest(request: SpendCountersRequest): void {
  assertSpendScopeKind(request.scopeKind);
  assertSpendWindow(request.window);
  checkWindowBound(request.from, 'from');
  checkWindowBound(request.to, 'to');
  checkScopeIds(request.scopeIds);
}

export function assertSpendModelCountersRequest(request: SpendModelCountersRequest): void {
  assertSpendScopeKind(request.scopeKind);
  checkWindowBound(request.fromDay, 'fromDay');
  checkWindowBound(request.toDay, 'toDay');
  checkScopeIds(request.scopeIds);
}

export function assertSettlementFilter(filter: { readonly requestId?: string; readonly scope?: SpendScope; readonly since?: number; readonly limit: number }): void {
  checkOptionalString(filter.requestId, 'requestId');
  if (filter.scope !== undefined) assertSpendScope(filter.scope);
  if (filter.since !== undefined) checkWindowBound(filter.since, 'since');
  if (!Number.isSafeInteger(filter.limit) || filter.limit < 1) fail('limit must be a positive integer');
}

export function assertSpendPruneCutoffs(cutoffs: SpendPruneCutoffs): void {
  checkWindowBound(cutoffs.settlementsBefore, 'settlementsBefore');
  checkWindowBound(cutoffs.unpricedSettlementsBefore, 'unpricedSettlementsBefore');
  checkWindowBound(cutoffs.dayCountersBefore, 'dayCountersBefore');
  if (cutoffs.unpricedSettlementsBefore > cutoffs.settlementsBefore) fail('unpricedSettlementsBefore keeps unpriced attempts longer, so it is at most settlementsBefore');
}

export function assertSpendUnpricedQuery(query: SpendUnpricedQuery): void {
  if (query.since !== undefined) checkWindowBound(query.since, 'since');
  checkOptionalString(query.provider, 'provider');
  checkOptionalString(query.model, 'model');
}

export function assertSpendUnpricedSettlementsQuery(query: SpendUnpricedSettlementsQuery): void {
  if (!isIdText(query.provider)) fail('provider must be a non-empty well-formed string of at most 256 characters without NUL');
  if (!isIdText(query.model)) fail('model must be a non-empty well-formed string of at most 256 characters without NUL');
  checkOptionalString(query.after, 'after');
  if (!Number.isSafeInteger(query.limit) || query.limit < 1) fail('limit must be a positive integer');
}

/** Refuses a reprice entry before anything is priced. */
export function assertSpendReprice(entry: SpendReprice): void {
  if (typeof entry !== 'object' || entry === null) fail('a reprice must be an object');
  if (!isIdText(entry.settlementId)) fail('settlementId must be a non-empty well-formed string of at most 256 characters without NUL');
  if (entry.pricing !== 'priced' && entry.pricing !== 'estimated') fail('a reprice prices an attempt as priced or estimated');
  if (!isIdText(entry.priceSource) || !isIdText(entry.priceVersion)) fail('a reprice names the price source and version it charged');
  if (!Number.isSafeInteger(entry.costNanoUsd) || entry.costNanoUsd < 0) throw new SpendAmountError(entry.settlementId, 'a reprice cost is a non-negative safe integer of nano-USD');
}

/** Each settlement id once, first occurrence wins. */
export function distinctReprices(entries: readonly SpendReprice[]): readonly SpendReprice[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    if (seen.has(entry.settlementId)) return false;
    seen.add(entry.settlementId);
    return true;
  });
}

export function assertChangedSinceRequest(cursor: number | undefined, windows: readonly Pick<SpendCounterKey, 'window' | 'windowStart'>[]): void {
  if (cursor !== undefined) checkWindowBound(cursor, 'cursor');
  if (!Array.isArray(windows)) fail('windows must be an array');
  for (const entry of windows) {
    assertSpendWindow(entry.window);
    checkWindowBound(entry.windowStart, 'windowStart');
  }
}

/** Each settlement id once, first occurrence wins: a retried flush may carry one twice. */
export function distinctSettlements(entries: readonly SpendSettlement[]): readonly SpendSettlement[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    if (seen.has(entry.settlementId)) return false;
    seen.add(entry.settlementId);
    return true;
  });
}

// ── What a settlement adds ───────────────────────────────────────────────────

export interface SpendCounterDelta extends SpendCounterKey, SpendTokenSums {
  readonly spentNanoUsd: number;
  readonly calls: number;
  readonly unpricedCalls: number;
  readonly estimatedCalls: number;
}

export interface SpendModelCounterDelta extends SpendModelCounterKey, SpendTokenSums {
  readonly spentNanoUsd: number;
  readonly calls: number;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const NO_TOKENS: SpendTokenSums = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0 };

function addTokens(target: Mutable<SpendTokenSums>, usage: Partial<SpendTokenSums> | undefined): void {
  for (const field of SPEND_TOKEN_FIELDS) target[field] += usage?.[field] ?? 0;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Primary-key order: the order results come back in, and the lock order a database upsert takes. */
export function compareSpendCounterKeys(left: SpendCounterKey, right: SpendCounterKey): number {
  return compareText(left.scope.kind, right.scope.kind) || compareText(left.scope.id, right.scope.id)
    || compareText(left.window, right.window) || left.windowStart - right.windowStart;
}

export function compareSpendModelCounterKeys(left: SpendModelCounterKey, right: SpendModelCounterKey): number {
  return compareText(left.scope.kind, right.scope.kind) || compareText(left.scope.id, right.scope.id)
    || left.day - right.day || compareText(left.provider, right.provider) || compareText(left.model, right.model);
}

export function spendCounterId(key: SpendCounterKey): string {
  return `${key.scope.kind}\u0000${key.scope.id}\u0000${key.window}\u0000${key.windowStart}`;
}

export function spendModelCounterId(key: SpendModelCounterKey): string {
  return `${key.scope.kind}\u0000${key.scope.id}\u0000${key.day}\u0000${key.provider}\u0000${key.model}`;
}

/** A counter amount held at `±SPEND_COUNTER_LIMIT` rather than leaving the range a JS number counts exactly. */
export function saturateSpendAmount(value: number): number {
  return Math.min(Math.max(value, -SPEND_COUNTER_LIMIT), SPEND_COUNTER_LIMIT);
}

function saturateAmounts<T extends object>(delta: T, fields: readonly string[]): T {
  const amounts = delta as Record<string, number>;
  for (const field of fields) amounts[field] = saturateSpendAmount(amounts[field]!);
  return delta;
}

/**
 * The counter increments a batch of newly applied settlements makes, summed
 * per counter, saturated, and in primary-key order. Each settlement lands in
 * the windows containing its `admittedAt` (the window its admission was
 * checked against) for every scope of its chain. An attempt counts as a call
 * (unpriced or estimated by its pricing) and, when it names its upstream
 * provider and model, also lands in that scope's per-model day counter; an
 * adjustment moves money (and any usage it carries) only, so the unpriced and
 * estimated counts stay within `calls`.
 */
export function spendDeltas(settlements: readonly SpendSettlement[]): {
  readonly counters: readonly SpendCounterDelta[];
  readonly modelCounters: readonly SpendModelCounterDelta[];
} {
  const counters = new Map<string, Mutable<SpendCounterDelta>>();
  const modelCounters = new Map<string, Mutable<SpendModelCounterDelta>>();
  for (const settlement of settlements) {
    const attempt = settlement.kind === 'attempt' ? 1 : 0;
    for (const scope of settlement.scopes) {
      for (const window of settlement.windows ?? SPEND_WINDOWS) {
        const key: SpendCounterKey = { scope: { kind: scope.kind, id: scope.id }, window, windowStart: spendWindowStart(window, settlement.admittedAt) };
        const id = spendCounterId(key);
        const delta = counters.get(id) ?? { ...key, ...NO_TOKENS, spentNanoUsd: 0, calls: 0, unpricedCalls: 0, estimatedCalls: 0 };
        delta.spentNanoUsd += settlement.costNanoUsd;
        delta.calls += attempt;
        delta.unpricedCalls += attempt === 1 && settlement.pricing === 'unpriced' ? 1 : 0;
        delta.estimatedCalls += attempt === 1 && settlement.pricing === 'estimated' ? 1 : 0;
        addTokens(delta, settlement.usage);
        counters.set(id, delta);
      }
      if (attempt === 1 && settlement.provider !== undefined && settlement.model !== undefined) {
        const key: SpendModelCounterKey = { scope: { kind: scope.kind, id: scope.id }, day: spendWindowStart('day', settlement.admittedAt), provider: settlement.provider, model: settlement.model };
        const id = spendModelCounterId(key);
        const delta = modelCounters.get(id) ?? { ...key, ...NO_TOKENS, spentNanoUsd: 0, calls: 0 };
        delta.spentNanoUsd += settlement.costNanoUsd;
        delta.calls += 1;
        addTokens(delta, settlement.usage);
        modelCounters.set(id, delta);
      }
    }
  }
  // Saturating each sum keeps a delta within the limit, so a backend adding it
  // to a stored amount stays exact in int64 SQL and in a JS number alike.
  return {
    counters: [...counters.values()].map((delta) => saturateAmounts(delta, SPEND_COUNTER_AMOUNTS)).sort(compareSpendCounterKeys),
    modelCounters: [...modelCounters.values()].map((delta) => saturateAmounts(delta, SPEND_MODEL_COUNTER_AMOUNTS)).sort(compareSpendModelCounterKeys),
  };
}

/**
 * What pricing attempts the store held as unpriced moves: each one's cost
 * into every counter it was counted in (its scopes, in the windows containing
 * its admission, and its per-model day counter), and the call from the
 * unpriced to the estimated calls when it is priced as an estimate. Tokens and
 * calls were counted when it settled. Summed per counter, saturated, in
 * primary-key order.
 */
export function spendRepriceDeltas(priced: readonly { readonly settlement: SpendSettlement; readonly costNanoUsd: number; readonly pricing: 'priced' | 'estimated' }[]): {
  readonly counters: readonly SpendCounterDelta[];
  readonly modelCounters: readonly SpendModelCounterDelta[];
} {
  const counters = new Map<string, Mutable<SpendCounterDelta>>();
  const modelCounters = new Map<string, Mutable<SpendModelCounterDelta>>();
  for (const { settlement, costNanoUsd, pricing } of priced) {
    for (const scope of settlement.scopes) {
      for (const window of settlement.windows ?? SPEND_WINDOWS) {
        const key: SpendCounterKey = { scope: { kind: scope.kind, id: scope.id }, window, windowStart: spendWindowStart(window, settlement.admittedAt) };
        const id = spendCounterId(key);
        const delta = counters.get(id) ?? { ...key, ...NO_TOKENS, spentNanoUsd: 0, calls: 0, unpricedCalls: 0, estimatedCalls: 0 };
        delta.spentNanoUsd += costNanoUsd;
        delta.unpricedCalls -= 1;
        delta.estimatedCalls += pricing === 'estimated' ? 1 : 0;
        counters.set(id, delta);
      }
      if (settlement.provider !== undefined && settlement.model !== undefined) {
        const key: SpendModelCounterKey = { scope: { kind: scope.kind, id: scope.id }, day: spendWindowStart('day', settlement.admittedAt), provider: settlement.provider, model: settlement.model };
        const id = spendModelCounterId(key);
        const delta = modelCounters.get(id) ?? { ...key, ...NO_TOKENS, spentNanoUsd: 0, calls: 0 };
        delta.spentNanoUsd += costNanoUsd;
        modelCounters.set(id, delta);
      }
    }
  }
  return {
    counters: [...counters.values()].map((delta) => saturateAmounts(delta, SPEND_COUNTER_AMOUNTS)).sort(compareSpendCounterKeys),
    modelCounters: [...modelCounters.values()].map((delta) => saturateAmounts(delta, SPEND_MODEL_COUNTER_AMOUNTS)).sort(compareSpendModelCounterKeys),
  };
}

/** Whether a stored settlement is an attempt `reprice` may still price. */
export function isUnpricedAttempt(settlement: SpendSettlement): boolean {
  return settlement.kind === 'attempt' && settlement.pricing === 'unpriced' && settlement.provider !== undefined && settlement.model !== undefined;
}

/**
 * The refusal for the first counter of `deltas` that would end below the
 * floor, given what `held` says the store holds in each (0 for a counter with
 * no row), or undefined when every one stays at or above it. A backend calls
 * it with what it read under the counters' locks, before it writes anything.
 */
export function spendFloorCrossing(deltas: readonly SpendCounterDelta[], held: (delta: SpendCounterDelta) => number, floorNanoUsd: number): SpendFloorError | undefined {
  for (const delta of deltas) {
    const spent = held(delta);
    if (saturateSpendAmount(spent + delta.spentNanoUsd) < floorNanoUsd) return new SpendFloorError(delta, spent, floorNanoUsd);
  }
  return undefined;
}

/** Every amount field of a counter, each saturating at `±SPEND_COUNTER_LIMIT`. */
export const SPEND_COUNTER_AMOUNTS = ['spentNanoUsd', 'calls', 'unpricedCalls', 'estimatedCalls', ...SPEND_TOKEN_FIELDS] as const;
export const SPEND_MODEL_COUNTER_AMOUNTS = ['spentNanoUsd', 'calls', ...SPEND_TOKEN_FIELDS] as const;

// ── Query cursors ────────────────────────────────────────────────────────────

/**
 * An opaque page cursor: a page's last sort key as base64url JSON. Built from
 * `btoa` and the text codecs rather than `Buffer`, because the Worker packs
 * this package.
 */
export function encodeCursorJson(sortKey: object): string {
  const bytes = new TextEncoder().encode(JSON.stringify(sortKey));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The sort key an `encodeCursorJson` cursor carries, or undefined for one that is not an encoded JSON object; the caller checks its fields. */
export function decodeCursorJson(cursor: string): { readonly [field: string]: unknown } | undefined {
  try {
    const binary = atob(cursor.replace(/-/g, '+').replace(/_/g, '/'));
    const parsed = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)))) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as { readonly [field: string]: unknown };
  } catch {
    // The caller reports one malformed-cursor error.
  }
  return undefined;
}

/** The sort key of the last row a `query` page returned. */
export interface SpendQueryCursor {
  readonly spentNanoUsd: number;
  readonly scopeKind: SpendScopeKind;
  readonly scopeId: string;
  readonly windowStart: number;
}

export function encodeSpendQueryCursor(counter: SpendCounter): string {
  const cursor: SpendQueryCursor = { spentNanoUsd: counter.spentNanoUsd, scopeKind: counter.scope.kind, scopeId: counter.scope.id, windowStart: counter.windowStart };
  return encodeCursorJson(cursor);
}

export function decodeSpendQueryCursor(cursor: string): SpendQueryCursor {
  const parsed = decodeCursorJson(cursor) as Partial<SpendQueryCursor> | undefined;
  if (parsed !== undefined && Number.isSafeInteger(parsed.spentNanoUsd) && Number.isSafeInteger(parsed.windowStart) && typeof parsed.scopeId === 'string'
    && SPEND_SCOPE_KINDS.includes(parsed.scopeKind as SpendScopeKind)) return parsed as SpendQueryCursor;
  return fail('cursor is not one this store issued');
}

/** Whether `counter` sorts after the cursor row in the query's order. */
export function afterSpendQueryCursor(counter: SpendCounter, cursor: SpendQueryCursor, spentDesc: boolean): boolean {
  if (spentDesc && counter.spentNanoUsd !== cursor.spentNanoUsd) return counter.spentNanoUsd < cursor.spentNanoUsd;
  return (compareText(counter.scope.kind, cursor.scopeKind) || compareText(counter.scope.id, cursor.scopeId) || counter.windowStart - cursor.windowStart) > 0;
}

/** The query order: spend descending when asked, then scope and window start ascending. */
export function compareSpendQueryRows(spentDesc: boolean): (left: SpendCounter, right: SpendCounter) => number {
  return (left, right) => (spentDesc ? right.spentNanoUsd - left.spentNanoUsd : 0)
    || compareText(left.scope.kind, right.scope.kind) || compareText(left.scope.id, right.scope.id) || left.windowStart - right.windowStart;
}
