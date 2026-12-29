// The attributed reads' own bounds and arithmetic, over the in-memory
// reference store: a scoped trace detail costs queries by the trace's size,
// never the store's; a merged call page holds about two pages whatever the
// reach; a hidden amount is absent, never 0; and a series named `__other__`
// is only ever the fold.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { Hono } from 'hono';
import {
  EMPTY_TRACE_FILTERS,
  compareTraceOrder,
  createInMemoryObservabilityStore,
  type CallListQuery,
  type CallRow,
  type ObservabilityAttributionReadModel,
  type ObservabilityReadModel,
  type StoredCall,
  type TraceFilters,
} from '@tokedex/ports';
import { SPAN_EXTRA_PAGES, SPAN_PAGE_SLACK, attributedCalls, priced, type ReadMoney } from './attributed.js';
import { reachFilters, spanReach, type SpanReach, type SpanScopeDecision } from './reach.js';
import { createObservabilityReadApp } from './router.js';

const USER = 'usr_01J9ZX0000000000000000USR1';
const OTHER = 'svc_01J9ZX0000000000000000SVC2';
const WS_1 = 'ws_01J9ZX0000000000000000WS01';
const WS_2 = 'ws_01J9ZX0000000000000000WS02';

function call(fields: Partial<StoredCall> & Pick<StoredCall, 'requestId' | 'trajectoryId' | 'startedAt'>): StoredCall {
  return {
    kind: 'provider_call', otelTraceId: null, title: 't', endpoint: 'chat_completions', agentName: 'agent', projectId: null, projectName: null,
    provider: 'openai', model: 'gpt-4o', status: 'ok', keyHash: null, keyLabel: null, endedAt: fields.startedAt, durationMs: 5, finishReason: 'stop',
    usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, costUsd: 0.25 },
    requestShape: null, toolCalls: 0, toolCallNames: [], tags: [], error: null, captureText: false, requestJson: null, responseJson: null, events: [],
    ...fields,
  };
}

function attributed(userId: string, workspaceId: string, keyId = '01J9ZX0000000000000000KEYA'): Pick<StoredCall, 'keyId' | 'userId' | 'workspaceId' | 'principalKind'> {
  return { keyId, userId, workspaceId, principalKind: 'service' };
}

/** Milliseconds after 2026-09-29T10:00Z, as a canonical timestamp. */
function at(offsetMs: number): string {
  return new Date(Date.parse('2026-09-29T10:00:00.000Z') + offsetMs).toISOString();
}

interface Counted {
  readonly read: ObservabilityReadModel & ObservabilityAttributionReadModel;
  readonly queries: CallListQuery[];
  /** Every row the call list handed back, over every query. */
  rowsRead: number;
}

function counted(calls: readonly StoredCall[]): Counted {
  const store = createInMemoryObservabilityStore();
  void store.recordBatch(calls);
  const state: Counted = {
    queries: [],
    rowsRead: 0,
    read: {
      listTraces: (query) => store.listTraces(query),
      getTraceDetail: (id, captureText) => store.getTraceDetail(id, captureText),
      usageRollup: (groupBy, filters) => store.usageRollup(groupBy, filters),
      usageSeries: (query) => store.usageSeries(query),
      listCalls: async (query) => {
        state.queries.push(query);
        const page = await store.listCalls(query);
        state.rowsRead += page.data.length;
        return page;
      },
    },
  };
  return state;
}

function appOver(read: ObservabilityReadModel & ObservabilityAttributionReadModel): Hono {
  return createObservabilityReadApp({
    masterKeyVerifier: 'unused',
    env: {},
    readModel: read,
    captureText: false,
    status: () => { throw new Error('not read here'); },
    attribution: {
      readModel: read,
      now: () => Date.parse('2026-09-30T00:00:00.000Z'),
      access: {
        reach: (c) => JSON.parse(c.req.header('x-test-reach') ?? '{"kind":"all"}') as SpanScopeDecision,
        money: (c) => JSON.parse(c.req.header('x-test-money') ?? '{"mode":"raw"}') as ReadMoney,
        directory: () => ({ keys: {}, users: {}, workspaces: {} }),
        captureAllowed: () => false,
      },
    },
  });
}

function as(reach: SpanScopeDecision, money: ReadMoney = { mode: 'raw' }): { headers: Record<string, string> } {
  return { headers: { 'x-test-reach': JSON.stringify(reach), 'x-test-money': JSON.stringify(money) } };
}

const MINE: SpanScopeDecision = { kind: 'some', filters: [{ userIds: [USER] }] };

describe('scoped trace detail: bounded by the trace, not the store', () => {
  // A one-letter trajectory id matches every span whose model or provider
  // holds the letter, and the trace spans the whole window.
  function store(others: number): readonly StoredCall[] {
    return [
      call({ ...attributed(USER, WS_1), requestId: 'first', trajectoryId: 'o', startedAt: at(0) }),
      ...Array.from({ length: others }, (_, index) => call({ ...attributed(USER, WS_1), requestId: `other-${String(index).padStart(5, '0')}`, trajectoryId: `t-${index}`, startedAt: at(1 + index) })),
      call({ ...attributed(OTHER, WS_2, '01J9ZX0000000000000000KEYB'), requestId: 'theirs', trajectoryId: 'o', startedAt: at(others + 1) }),
      call({ ...attributed(USER, WS_1), requestId: 'last', trajectoryId: 'o', startedAt: at(others + 2) }),
    ];
  }

  for (const others of [10, 2000]) {
    it(`reads one query per instant the trace began at, with ${others} other matching spans in reach`, async () => {
      const backend = counted(store(others));
      const response = await appOver(backend.read).request('/v1/traces/o', as(MINE));
      assert.equal(response.status, 200);
      const detail = (await response.json()) as { calls: { id: string }[] };
      assert.deepEqual(detail.calls.map((entry) => entry.id), ['first', 'last']);
      assert.equal(backend.queries.length, 3, 'one per instant: the trace has three spans at three instants');
      for (const query of backend.queries) assert.equal(query.filters.since, query.filters.until, 'each query is pinned to one instant');
    });
  }


  it('withholds a span it cannot classify within its page budget, rather than reading on', async () => {
    // Spans of other trajectories that match the id and began in the same
    // millisecond as the trace's one span, all ahead of it in list order.
    const crowd = SPAN_EXTRA_PAGES * (SPAN_PAGE_SLACK + 1) + SPAN_PAGE_SLACK + 10;
    const calls = [
      call({ ...attributed(USER, WS_1), requestId: 'a-mine', trajectoryId: 'crowded', startedAt: at(0) }),
      ...Array.from({ length: crowd }, (_, index) => call({ ...attributed(USER, WS_1), requestId: `z-${String(index).padStart(5, '0')}`, trajectoryId: `crowded-${index}`, startedAt: at(0) })),
    ];
    const backend = counted(calls);
    assert.equal((await appOver(backend.read).request('/v1/traces/crowded', as(MINE))).status, 404);
    assert.equal(backend.queries.length, 1 + SPAN_EXTRA_PAGES);
    // An unscoped reader needs no lookup and sees it.
    assert.equal((await appOver(backend.read).request('/v1/traces/crowded', as({ kind: 'all' }))).status, 200);
  });
});

describe('merged call pages', () => {
  const cells: readonly (readonly [string, string])[] = [[WS_1, USER], [WS_2, USER], [WS_1, OTHER], [WS_2, OTHER]];
  const decision: SpanScopeDecision = { kind: 'some', filters: [{ workspaceIds: [WS_1, WS_2], userIds: [USER, OTHER] }] };
  const reach = spanReach(decision) as SpanReach;

  // Deterministically uneven: most calls in one cell, a few in the others, some at shared instants.
  const calls: readonly StoredCall[] = Array.from({ length: 400 }, (_, index) => {
    const [workspaceId, userId] = cells[index % 7 === 0 ? index % cells.length : 0]!;
    return call({ ...attributed(userId, workspaceId), requestId: `c-${String(index).padStart(4, '0')}`, trajectoryId: `t-${index % 13}`, startedAt: at(Math.floor(index / 3) * 1000) });
  });

  async function naive(read: ObservabilityAttributionReadModel, sets: readonly TraceFilters[], limit: number, after: { startedAt: string; id: string } | null): Promise<{ ids: string[]; hasMore: boolean }> {
    const everything = (await Promise.all(sets.map((filters) => read.listCalls({ filters, kind: null, after, limit: 100_000 })))).flatMap((page) => page.data);
    const ordered = [...everything].sort((left, right) => compareTraceOrder(left, right));
    return { ids: ordered.slice(0, limit).map((row) => row.id), hasMore: ordered.length > limit };
  }

  it('answers every page as merging every piece whole would, with the same summary', async () => {
    const backend = counted(calls);
    const sets = reachFilters(EMPTY_TRACE_FILTERS, reach);
    assert.equal(sets.length, 4);
    for (const limit of [1, 7, 50, 399, 400, 500]) {
      let after: { startedAt: string; id: string } | null = null;
      for (let page = 0; page < 3; page += 1) {
        const merged = await attributedCalls(backend.read, null, after, limit, sets);
        const expected = await naive(backend.read, sets, limit, after);
        assert.deepEqual({ ids: merged.data.map((row: CallRow) => row.id), hasMore: merged.hasMore }, expected, `limit ${limit}, page ${page}`);
        assert.equal(merged.summary.calls, 400);
        const last = merged.data.at(-1);
        if (!merged.hasMore || last === undefined) break;
        after = { startedAt: last.startedAt, id: last.id };
      }
    }
  });

});

describe('money modes', () => {

  it('leaves a hidden value without its cost, and a raw one as it is', () => {
    assert.deepEqual(priced({ costUsd: 0.4, calls: 1 }, { mode: 'hidden' }), { calls: 1 });
    assert.deepEqual(priced({ costUsd: 0.4, calls: 1 }, { mode: 'raw' }), { costUsd: 0.4, calls: 1 });
  });
});

describe('series fold', () => {
  it('folds a group a caller named __other__ into the fold, so the name means only the fold', async () => {
    const backend = counted([
      call({ requestId: 'a', trajectoryId: 't', startedAt: at(0), tags: ['__other__'] }),
      call({ requestId: 'b', trajectoryId: 't', startedAt: at(1), tags: ['__other__'] }),
      call({ requestId: 'c', trajectoryId: 't', startedAt: at(2), tags: ['__other__', 'blue'] }),
      call({ requestId: 'd', trajectoryId: 't', startedAt: at(3), tags: ['red'] }),
    ]);
    const app = appOver(backend.read);
    const series = async (top: number) => {
      const response = await app.request(`/v1/usage/series?interval=hour&since=${at(0)}&until=${at(3_600_000)}&groupBy=tag&top=${top}`);
      assert.equal(response.status, 200);
      return ((await response.json()) as { series: { name: string; totals: { calls: number } }[] }).series.map((entry) => [entry.name, entry.totals.calls]);
    };
    // `__other__` ranks first by calls, yet never takes a place of its own.
    assert.deepEqual(await series(1), [['blue', 1], ['__other__', 4]]);
    assert.deepEqual(await series(5), [['blue', 1], ['red', 1], ['__other__', 3]]);
  });
});
