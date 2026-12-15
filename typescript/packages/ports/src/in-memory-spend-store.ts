// The reference spend ledger: everything in memory, every method's critical
// section its synchronous body. It carries the semantics the conformance
// suite holds the embedded SQLite ledger and the Postgres adapter to.

import {
  SpendStoreUnavailableError,
  type SpendCounter,
  type SpendModelCounter,
  type SpendSettlement,
  type SpendStore,
  type SpendUnpricedGroup,
} from './spend.js';
import {
  afterSpendQueryCursor,
  assertChangedSinceRequest,
  assertSettlementFilter,
  assertSpendApplyOptions,
  assertSpendCounterQuery,
  assertSpendCountersRequest,
  assertSpendModelCountersRequest,
  assertSpendPruneCutoffs,
  assertSpendReprice,
  assertSpendSettlementShape,
  assertSpendUnpricedQuery,
  assertSpendUnpricedSettlementsQuery,
  compareSpendCounterKeys,
  compareSpendModelCounterKeys,
  compareSpendQueryRows,
  decodeSpendQueryCursor,
  distinctReprices,
  distinctSettlements,
  encodeSpendQueryCursor,
  isUnpricedAttempt,
  saturateSpendAmount,
  spendCounterId,
  spendDeltas,
  spendFloorCrossing,
  spendModelCounterId,
  spendRepriceDeltas,
  SPEND_COUNTER_AMOUNTS,
  SPEND_TOKEN_FIELDS,
  SPEND_MODEL_COUNTER_AMOUNTS,
} from './spend-support.js';

export interface InMemorySpendStoreOptions {
  /** The store clock, epoch ms: counters' `updatedAt` and the `changedSince` cursor. */
  readonly now?: () => number;
  readonly location?: string;
}

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** `next` with each amount field added to the stored counter's, saturating as the SQL backends do. */
function addAmounts<T extends object>(before: T | undefined, next: T, fields: readonly string[]): T {
  const stored = before as Readonly<Record<string, number>> | undefined;
  const sum = { ...next } as Record<string, number>;
  for (const field of fields) sum[field] = saturateSpendAmount((stored?.[field] ?? 0) + sum[field]!);
  return sum as T;
}

export function createInMemorySpendStore(options: InMemorySpendStoreOptions = {}): SpendStore {
  const now = options.now ?? Date.now;
  const location = options.location ?? 'memory://spend';
  const settlements = new Map<string, SpendSettlement>();
  const counters = new Map<string, SpendCounter>();
  const modelCounters = new Map<string, SpendModelCounter>();
  let closed = false;

  function open(): void {
    if (closed) throw new SpendStoreUnavailableError('spend store is closed');
  }

  return {
    location,
    async apply(entries, applyOptions) {
      open();
      for (const entry of entries) assertSpendSettlementShape(entry);
      assertSpendApplyOptions(applyOptions);
      const fresh = distinctSettlements(entries).filter((entry) => !settlements.has(entry.settlementId));
      const deltas = spendDeltas(fresh);
      if (applyOptions?.floorNanoUsd !== undefined) {
        const crossed = spendFloorCrossing(deltas.counters, (delta) => counters.get(spendCounterId(delta))?.spentNanoUsd ?? 0, applyOptions.floorNanoUsd);
        if (crossed !== undefined) throw crossed;
      }
      const updatedAt = now();
      const nextCounters = deltas.counters.map((delta): SpendCounter => addAmounts(counters.get(spendCounterId(delta)), { ...delta, updatedAt }, SPEND_COUNTER_AMOUNTS));
      const nextModelCounters = deltas.modelCounters.map((delta): SpendModelCounter => addAmounts(modelCounters.get(spendModelCounterId(delta)), { ...delta, updatedAt }, SPEND_MODEL_COUNTER_AMOUNTS));
      for (const entry of fresh) settlements.set(entry.settlementId, copy(entry));
      for (const counter of nextCounters) counters.set(spendCounterId(counter), counter);
      for (const counter of nextModelCounters) modelCounters.set(spendModelCounterId(counter), counter);
      return { applied: fresh.map((entry) => entry.settlementId), counters: nextCounters.map(copy) };
    },
    async changedSince(cursor, windows) {
      open();
      assertChangedSinceRequest(cursor, windows);
      const followed = new Set(windows.map((entry) => `${entry.window}\u0000${entry.windowStart}`));
      const readAt = now();
      const changed = [...counters.values()]
        .filter((counter) => (cursor === undefined || counter.updatedAt >= cursor) && followed.has(`${counter.window}\u0000${counter.windowStart}`))
        .sort(compareSpendCounterKeys)
        .map(copy);
      return { counters: changed, cursor: readAt };
    },
    async query(query) {
      open();
      assertSpendCounterQuery(query);
      const spentDesc = query.orderBy === 'spent_desc';
      const after = query.cursor === undefined ? undefined : decodeSpendQueryCursor(query.cursor);
      const wanted = query.scopes === undefined ? undefined : new Set(query.scopes.map((scope) => `${scope.kind}\u0000${scope.id}`));
      const rows = [...counters.values()]
        .filter((counter) => counter.window === query.window && counter.windowStart >= query.windowStartFrom && counter.windowStart <= query.windowStartTo
          && (query.scopeKind === undefined || counter.scope.kind === query.scopeKind)
          && (wanted === undefined || wanted.has(`${counter.scope.kind}\u0000${counter.scope.id}`))
          && (after === undefined || afterSpendQueryCursor(counter, after, spentDesc)))
        .sort(compareSpendQueryRows(spentDesc));
      if (query.limit === undefined || rows.length <= query.limit) return { counters: rows.map(copy) };
      const page = rows.slice(0, query.limit);
      return { counters: page.map(copy), nextCursor: encodeSpendQueryCursor(page[page.length - 1]!) };
    },
    async counters(request) {
      open();
      assertSpendCountersRequest(request);
      const ids = request.scopeIds === undefined ? undefined : new Set(request.scopeIds);
      return [...counters.values()]
        .filter((counter) => counter.scope.kind === request.scopeKind && counter.window === request.window
          && counter.windowStart >= request.from && counter.windowStart <= request.to && (ids === undefined || ids.has(counter.scope.id)))
        .sort(compareSpendCounterKeys)
        .map(copy);
    },
    async modelCounters(request) {
      open();
      assertSpendModelCountersRequest(request);
      const ids = request.scopeIds === undefined ? undefined : new Set(request.scopeIds);
      return [...modelCounters.values()]
        .filter((counter) => counter.scope.kind === request.scopeKind && counter.day >= request.fromDay && counter.day <= request.toDay
          && (ids === undefined || ids.has(counter.scope.id)))
        .sort(compareSpendModelCounterKeys)
        .map(copy);
    },
    async settlements(filter) {
      open();
      assertSettlementFilter(filter);
      return [...settlements.values()]
        .filter((entry) => (filter.requestId === undefined || entry.requestId === filter.requestId)
          && (filter.scope === undefined || entry.scopes.some((scope) => scope.kind === filter.scope!.kind && scope.id === filter.scope!.id))
          && (filter.since === undefined || entry.settledAt >= filter.since))
        .sort((left, right) => left.settledAt - right.settledAt || (left.settlementId < right.settlementId ? -1 : left.settlementId > right.settlementId ? 1 : 0))
        .slice(0, filter.limit)
        .map(copy);
    },
    async unpricedUsage(query) {
      open();
      assertSpendUnpricedQuery(query);
      const groups = new Map<string, { -readonly [K in keyof SpendUnpricedGroup]: SpendUnpricedGroup[K] }>();
      for (const entry of settlements.values()) {
        if (!isUnpricedAttempt(entry) || (query.since !== undefined && entry.settledAt < query.since)
          || (query.provider !== undefined && entry.provider !== query.provider) || (query.model !== undefined && entry.model !== query.model)) continue;
        const providerApiId = entry.usageDetail?.providerApiId;
        const hasUsage = entry.usage !== undefined;
        const tools = Object.entries(entry.usageDetail?.toolCalls ?? {}).flatMap(([tool, count]) => count > 0 ? [tool] : []).sort();
        const id = `${entry.provider!}\u0000${entry.model!}\u0000${entry.deploymentId ?? ''}\u0000${providerApiId ?? ''}\u0000${hasUsage}\u0000${tools.join(',')}`;
        const group = groups.get(id) ?? {
          provider: entry.provider!, model: entry.model!, ...(entry.deploymentId === undefined ? {} : { deploymentId: entry.deploymentId }),
          ...(providerApiId === undefined ? {} : { providerApiId }), hasUsage, tools,
          calls: 0, estimatedCalls: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, cacheCreationLongInputTokens: 0, reasoningOutputTokens: 0,
          firstSettledAt: entry.settledAt, lastSettledAt: entry.settledAt,
        };
        group.calls += 1;
        group.estimatedCalls += entry.usageDetail?.estimated === true ? 1 : 0;
        for (const field of SPEND_TOKEN_FIELDS) group[field] += entry.usage?.[field] ?? 0;
        const byTtl = entry.usageDetail?.cacheCreationByTtl;
        if (byTtl !== undefined && byTtl.reduce((sum, bucket) => sum + bucket.tokens, 0) === entry.usage?.cacheCreationInputTokens) {
          group.cacheCreationLongInputTokens += byTtl.reduce((sum, bucket) => sum + (bucket.ttlSeconds >= 3600 ? bucket.tokens : 0), 0);
        }
        group.firstSettledAt = Math.min(group.firstSettledAt, entry.settledAt);
        group.lastSettledAt = Math.max(group.lastSettledAt, entry.settledAt);
        groups.set(id, group);
      }
      const text = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
      return [...groups.values()].sort((left, right) => text(left.provider, right.provider) || text(left.model, right.model)
        || text(left.deploymentId ?? '', right.deploymentId ?? '') || text(left.providerApiId ?? '', right.providerApiId ?? '')
        || Number(left.hasUsage) - Number(right.hasUsage) || text(left.tools.join(','), right.tools.join(','))).map(copy);
    },
    async unpricedSettlements(query) {
      open();
      assertSpendUnpricedSettlementsQuery(query);
      return [...settlements.values()]
        .filter((entry) => isUnpricedAttempt(entry) && entry.provider === query.provider && entry.model === query.model
          && (query.after === undefined || entry.settlementId > query.after))
        .sort((left, right) => (left.settlementId < right.settlementId ? -1 : left.settlementId > right.settlementId ? 1 : 0))
        .slice(0, query.limit)
        .map(copy);
    },
    async reprice(entries) {
      open();
      for (const entry of entries) assertSpendReprice(entry);
      const priced = distinctReprices(entries).flatMap((entry) => {
        const settlement = settlements.get(entry.settlementId);
        return settlement === undefined || !isUnpricedAttempt(settlement) ? [] : [{ settlement, ...entry }];
      });
      const deltas = spendRepriceDeltas(priced);
      const updatedAt = now();
      // A counter the store no longer holds (a pruned day) stays pruned.
      const nextCounters = deltas.counters.flatMap((delta): SpendCounter[] => {
        const held = counters.get(spendCounterId(delta));
        return held === undefined ? [] : [addAmounts(held, { ...delta, updatedAt }, SPEND_COUNTER_AMOUNTS)];
      });
      const nextModelCounters = deltas.modelCounters.flatMap((delta): SpendModelCounter[] => {
        const held = modelCounters.get(spendModelCounterId(delta));
        return held === undefined ? [] : [addAmounts(held, { ...delta, updatedAt }, SPEND_MODEL_COUNTER_AMOUNTS)];
      });
      const repriced = priced.map(({ settlement, costNanoUsd, pricing, priceSource, priceVersion }): SpendSettlement =>
        ({ ...settlement, costNanoUsd, pricing, priceSource, priceVersion, repricedAt: updatedAt }));
      for (const entry of repriced) settlements.set(entry.settlementId, entry);
      for (const counter of nextCounters) counters.set(spendCounterId(counter), counter);
      for (const counter of nextModelCounters) modelCounters.set(spendModelCounterId(counter), counter);
      return { repriced: repriced.map(copy), counters: nextCounters.map(copy) };
    },
    async prune(cutoffs) {
      open();
      assertSpendPruneCutoffs(cutoffs);
      for (const [id, entry] of settlements) {
        const before = isUnpricedAttempt(entry) ? cutoffs.unpricedSettlementsBefore : cutoffs.settlementsBefore;
        if (entry.settledAt < before) settlements.delete(id);
      }
      for (const [id, counter] of counters) if (counter.window === 'day' && counter.windowStart < cutoffs.dayCountersBefore) counters.delete(id);
      for (const [id, counter] of modelCounters) if (counter.day < cutoffs.dayCountersBefore) modelCounters.delete(id);
    },
    async close() {
      closed = true;
    },
  };
}
