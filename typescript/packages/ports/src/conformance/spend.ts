import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SPEND_COUNTER_LIMIT,
  SpendAmountError,
  SpendFloorError,
  SpendStoreUnavailableError,
  type SpendCounter,
  type SpendModelCounter,
  type SpendScope,
  type SpendSettlement,
  type SpendStore,
  type SpendWindow,
} from '../spend.js';

// The suite every spend ledger backend runs: the in-memory reference, the
// embedded SQLite ledger and the Postgres adapter. Counters are facts, so the
// suite pins the arithmetic exactly: which windows a settlement lands in,
// that an id is charged once however often it is replayed, that adjustments
// move one window, that a counter saturates rather than refusing a batch,
// that a floor is judged on what the store holds, one call after another,
// and that nothing is applied when any entry is refused.

export interface SpendStoreConformanceFactory {
  /** A fresh, empty ledger for each call. */
  (): Promise<SpendStore>;
}

const DAY = 86_400_000;
// Wednesday 2026-03-11 15:30 UTC: its ISO week starts Monday 2026-03-09.
const ADMITTED = Date.UTC(2026, 2, 11, 15, 30);
const WINDOW_STARTS: Readonly<Record<SpendWindow, number>> = {
  day: Date.UTC(2026, 2, 11),
  week: Date.UTC(2026, 2, 9),
  month: Date.UTC(2026, 2, 1),
  total: 0,
};
const KEY: SpendScope = { kind: 'key', id: '01J00000000000000000000001' };
const USER: SpendScope = { kind: 'user', id: 'usr_1' };
const WORKSPACE: SpendScope = { kind: 'workspace', id: 'ws_1' };
const ORG: SpendScope = { kind: 'org', id: 'org_default' };
const CHAIN: readonly SpendScope[] = [KEY, USER, WORKSPACE, ORG];

export function conformanceAttempt(settlementId: string, overrides: Partial<SpendSettlement> = {}): SpendSettlement {
  return {
    settlementId,
    kind: 'attempt',
    admittedAt: ADMITTED,
    settledAt: ADMITTED + 2_000,
    scopes: CHAIN,
    costNanoUsd: 1_500,
    pricing: 'priced',
    ...overrides,
  };
}

/** A signed adjustment of `scope`'s month counter. */
function conformanceCredit(settlementId: string, scope: SpendScope, costNanoUsd: number): SpendSettlement {
  return { settlementId, kind: 'adjustment', admittedAt: ADMITTED, settledAt: ADMITTED + 1_000, scopes: [scope], windows: ['month'], costNanoUsd, pricing: 'none', reasonCode: 'refund' };
}

type CounterValues = Omit<SpendCounter, 'updatedAt'>;

function values(counter: SpendCounter): CounterValues {
  const { updatedAt, ...rest } = counter;
  assert.ok(Number.isSafeInteger(updatedAt));
  return rest;
}

function modelValues(counter: SpendModelCounter): Omit<SpendModelCounter, 'updatedAt'> {
  const { updatedAt, ...rest } = counter;
  assert.ok(Number.isSafeInteger(updatedAt));
  return rest;
}

function counter(scope: SpendScope, window: SpendWindow, amounts: Partial<CounterValues> = {}, windowStart = WINDOW_STARTS[window]): CounterValues {
  return {
    scope,
    window,
    windowStart,
    spentNanoUsd: 0,
    calls: 0,
    unpricedCalls: 0,
    estimatedCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    reasoningOutputTokens: 0,
    ...amounts,
  };
}

/** Primary-key order, the order every read returns. */
function byKey(left: CounterValues, right: CounterValues): number {
  const text = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return text(left.scope.kind, right.scope.kind) || text(left.scope.id, right.scope.id) || text(left.window, right.window) || left.windowStart - right.windowStart;
}

async function all(store: SpendStore, window: SpendWindow, scopeKind: SpendScope['kind'], from = -Number.MAX_SAFE_INTEGER, to = Number.MAX_SAFE_INTEGER): Promise<CounterValues[]> {
  return (await store.counters({ scopeKind, window, from, to })).map(values);
}

export function describeSpendStoreConformance(label: string, factory: SpendStoreConformanceFactory): void {
  async function withStore(run: (store: SpendStore) => Promise<void>): Promise<void> {
    const store = await factory();
    try {
      await run(store);
    } finally {
      await store.close();
    }
  }

  describe(`spend store conformance: ${label}`, () => {
    it('charges every scope of the chain in every window containing the admission', () => withStore(async (store) => {
      assert.equal(typeof store.location, 'string');
      const result = await store.apply([conformanceAttempt('req_1:0', { usage: { inputTokens: 10, outputTokens: 5 } })]);
      assert.deepEqual(result.applied, ['req_1:0']);
      const expected = CHAIN.flatMap((scope) => (['day', 'week', 'month', 'total'] as const).map((window) =>
        counter(scope, window, { spentNanoUsd: 1_500, calls: 1, inputTokens: 10, outputTokens: 5 }))).sort(byKey);
      assert.deepEqual(result.counters.map(values), expected, 'post-values of every touched counter, in key order');
      assert.deepEqual(await all(store, 'week', 'user'), [counter(USER, 'week', { spentNanoUsd: 1_500, calls: 1, inputTokens: 10, outputTokens: 5 })]);
    }));

    it('counts a person\'s spend in one workspace as its own scope', () => withStore(async (store) => {
      const member: SpendScope = { kind: 'member', id: 'ws_1:usr_1' };
      await store.apply([conformanceAttempt('req_1:0', { scopes: [KEY, member, USER, WORKSPACE, ORG] })]);
      assert.deepEqual(await all(store, 'day', 'member'), [counter(member, 'day', { spentNanoUsd: 1_500, calls: 1 })]);
      const [settlement] = (await store.settlements({ scope: member, limit: 10 })).filter((entry) => entry.settlementId === 'req_1:0');
      assert.deepEqual(settlement?.scopes, [KEY, member, USER, WORKSPACE, ORG]);
    }));

    it('counts one model\'s spend in a workspace and across the organisation as scopes of their own, whatever its id holds', () => withStore(async (store) => {
      // A public model id is any text a client may send: slashes, colons and letters beyond ASCII included.
      const here: SpendScope = { kind: 'model', id: 'ws_1:acme/lark-2:preview' };
      const everywhere: SpendScope = { kind: 'model', id: 'org_default:acme/lark-2:preview' };
      const other: SpendScope = { kind: 'model', id: 'org_default:übung/モデル' };
      await store.apply([
        conformanceAttempt('req_1:0', { scopes: [KEY, here, everywhere, WORKSPACE, ORG] }),
        conformanceAttempt('req_2:0', { scopes: [KEY, other, ORG], costNanoUsd: 700 }),
      ]);
      assert.deepEqual(await all(store, 'month', 'model'), [
        counter(everywhere, 'month', { spentNanoUsd: 1_500, calls: 1 }),
        counter(other, 'month', { spentNanoUsd: 700, calls: 1 }),
        counter(here, 'month', { spentNanoUsd: 1_500, calls: 1 }),
      ].sort(byKey));
      assert.deepEqual((await store.settlements({ scope: here, limit: 10 })).map((entry) => [entry.settlementId, entry.scopes]), [['req_1:0', [KEY, here, everywhere, WORKSPACE, ORG]]]);
      // The container is a workspace id or the org's, and the model id after it is never empty, overlong or a control character.
      for (const id of ['acme/lark-2', ':acme/lark-2', 'ws_1:', 'ws 1:acme/lark-2', 'ws_1:acme\nlark', `ws_1:${'m'.repeat(513)}`]) {
        await assert.rejects(store.apply([conformanceAttempt('req_3:0', { scopes: [{ kind: 'model', id }] })]), TypeError, JSON.stringify(id));
      }
    }));

    it('settles each id once, across calls and within one batch', () => withStore(async (store) => {
      await store.apply([conformanceAttempt('req_1:0')]);
      assert.deepEqual(await store.apply([conformanceAttempt('req_1:0')]), { applied: [], counters: [] });
      const mixed = await store.apply([conformanceAttempt('req_1:0'), conformanceAttempt('req_2:0'), conformanceAttempt('req_2:0', { costNanoUsd: 9_999 })]);
      assert.deepEqual(mixed.applied, ['req_2:0']);
      assert.deepEqual(mixed.counters.filter((entry) => entry.scope.kind === 'key' && entry.window === 'total').map(values), [counter(KEY, 'total', { spentNanoUsd: 3_000, calls: 2 })]);
      assert.deepEqual(await all(store, 'total', 'org'), [counter(ORG, 'total', { spentNanoUsd: 3_000, calls: 2 })]);
    }));

    it('lands in the windows of admission, not of settlement', () => withStore(async (store) => {
      const lastMs = Date.UTC(2026, 2, 31, 23, 59, 59, 999);
      await store.apply([conformanceAttempt('late:0', { admittedAt: lastMs, settledAt: lastMs + 5_000, scopes: [USER], costNanoUsd: 100 })]);
      await store.apply([conformanceAttempt('next:0', { admittedAt: lastMs + 1, settledAt: lastMs + 6_000, scopes: [USER], costNanoUsd: 7 })]);
      assert.deepEqual(await all(store, 'day', 'user'), [
        counter(USER, 'day', { spentNanoUsd: 100, calls: 1 }, Date.UTC(2026, 2, 31)),
        counter(USER, 'day', { spentNanoUsd: 7, calls: 1 }, Date.UTC(2026, 3, 1)),
      ]);
      assert.deepEqual(await all(store, 'month', 'user'), [
        counter(USER, 'month', { spentNanoUsd: 100, calls: 1 }, Date.UTC(2026, 2, 1)),
        counter(USER, 'month', { spentNanoUsd: 7, calls: 1 }, Date.UTC(2026, 3, 1)),
      ]);
      assert.deepEqual(await all(store, 'week', 'user'), [counter(USER, 'week', { spentNanoUsd: 107, calls: 2 }, Date.UTC(2026, 2, 30))], 'both fall in the week of Monday 30 March');
    }));

    it('moves one window by a signed adjustment without counting a call', () => withStore(async (store) => {
      await store.apply([conformanceAttempt('req_1:0', { costNanoUsd: 1_000 })]);
      const refund = await store.apply([{ settlementId: 'adj:1', kind: 'adjustment', admittedAt: ADMITTED + 60_000, settledAt: ADMITTED + 60_000, scopes: [USER], windows: ['month'], costNanoUsd: -400, pricing: 'none', reasonCode: 'refund' }]);
      assert.deepEqual(refund.counters.map(values), [counter(USER, 'month', { spentNanoUsd: 600, calls: 1 })]);
      assert.deepEqual(await all(store, 'day', 'user'), [counter(USER, 'day', { spentNanoUsd: 1_000, calls: 1 })]);
      const grant = await store.apply([{ settlementId: 'adj:2', kind: 'adjustment', admittedAt: ADMITTED, settledAt: ADMITTED, scopes: [ORG], windows: ['total'], costNanoUsd: -5_000, pricing: 'none', reasonCode: 'grant' }]);
      assert.deepEqual(grant.counters.map(values), [counter(ORG, 'total', { spentNanoUsd: -4_000, calls: 1 })], 'a credit may take spend below zero');
      const correction = await store.apply([{ settlementId: 'adj:5', kind: 'adjustment', admittedAt: ADMITTED, settledAt: ADMITTED, scopes: [USER], windows: ['day'], costNanoUsd: 20, pricing: 'estimated', usage: { inputTokens: 3 }, reasonCode: 'correction' }]);
      assert.deepEqual(correction.counters.map(values), [counter(USER, 'day', { spentNanoUsd: 1_020, calls: 1, inputTokens: 3 })], 'an adjustment is never a call, priced any way');
      await assert.rejects(store.apply([{ settlementId: 'adj:3', kind: 'adjustment', admittedAt: ADMITTED, settledAt: ADMITTED, scopes: [USER], costNanoUsd: 5, pricing: 'none' }]), TypeError);
      await assert.rejects(store.apply([{ settlementId: 'adj:4', kind: 'adjustment', admittedAt: ADMITTED, settledAt: ADMITTED, scopes: [USER], windows: ['day', 'month'], costNanoUsd: 5, pricing: 'none' }]), TypeError);
    }));

    it('refuses a call that would take a counter below its floor, applying nothing of it', () => withStore(async (store) => {
      await store.apply([conformanceAttempt('req_1:0', { scopes: [USER], costNanoUsd: 1_000 })]);
      const crossed = (spent: number, floor: number) => (error: unknown) => error instanceof SpendFloorError
        && error.spentNanoUsd === spent && error.floorNanoUsd === floor
        && JSON.stringify(error.counter) === JSON.stringify({ scope: USER, window: 'month', windowStart: WINDOW_STARTS.month });
      await assert.rejects(store.apply([conformanceCredit('adj:1', USER, -1_001)], { floorNanoUsd: 0 }), crossed(1_000, 0));
      await assert.rejects(store.apply([conformanceCredit('adj:1', USER, -600)], { floorNanoUsd: 500 }), crossed(1_000, 500));
      assert.deepEqual((await store.settlements({ limit: 10 })).map((entry) => entry.settlementId), ['req_1:0'], 'a refused settlement is not kept, so its id is not spent');
      assert.deepEqual((await all(store, 'month', 'user')).map((row) => row.spentNanoUsd), [1_000]);

      const exact = await store.apply([conformanceCredit('adj:1', USER, -500)], { floorNanoUsd: 500 });
      assert.deepEqual([exact.applied, exact.counters.map((row) => row.spentNanoUsd)], [['adj:1'], [500]], 'down to the floor exactly');
      await assert.rejects(store.apply([conformanceCredit('adj:2', USER, -1)], { floorNanoUsd: 500 }), crossed(500, 500));
      const charge = await store.apply([conformanceCredit('adj:3', USER, 5)], { floorNanoUsd: 0 });
      assert.deepEqual(charge.counters.map((row) => row.spentNanoUsd), [505], 'a counter that ends above the floor applies');

      // One counter crossing refuses the whole batch, every other counter and settlement with it.
      await assert.rejects(store.apply([conformanceAttempt('req_2:0', { scopes: [KEY], costNanoUsd: 7 }), conformanceCredit('adj:4', USER, -506)], { floorNanoUsd: 0 }), SpendFloorError);
      assert.deepEqual(await all(store, 'total', 'key'), []);
      assert.deepEqual((await store.settlements({ limit: 10 })).map((entry) => entry.settlementId).sort(), ['adj:1', 'adj:3', 'req_1:0']);
    }));

    it('holds a counter with no row at zero, and never refuses a settlement it already holds', () => withStore(async (store) => {
      await assert.rejects(store.apply([conformanceCredit('adj:1', WORKSPACE, -1)], { floorNanoUsd: 0 }), (error: unknown) => error instanceof SpendFloorError && error.spentNanoUsd === 0);
      assert.deepEqual(await all(store, 'month', 'workspace'), [], 'no row is left behind');
      await store.apply([conformanceAttempt('req_1:0', { scopes: [USER], costNanoUsd: 1_000 }), conformanceCredit('adj:2', USER, -100)]);
      assert.deepEqual(await store.apply([conformanceCredit('adj:2', USER, -100)], { floorNanoUsd: 950 }), { applied: [], counters: [] }, 'a replay applies nothing, so no floor refuses it');
      for (const floorNanoUsd of [-1, 0.5, Number.NaN, 2 ** 53]) {
        await assert.rejects(store.apply([conformanceCredit('adj:3', USER, -1)], { floorNanoUsd }), TypeError);
      }
      assert.deepEqual((await all(store, 'month', 'user')).map((row) => row.spentNanoUsd), [900]);
    }));

    it('judges concurrent credits under one floor one after another', () => withStore(async (store) => {
      await store.apply([conformanceAttempt('req_1:0', { scopes: [USER], costNanoUsd: 10 })]);
      const results = await Promise.allSettled([1, 2, 3, 4].map((index) => store.apply([conformanceCredit(`adj:${index}`, USER, -5)], { floorNanoUsd: 0 })));
      assert.equal(results.filter((result) => result.status === 'fulfilled').length, 2, 'two credits of 5 fit in 10');
      assert.ok(results.every((result) => result.status === 'fulfilled' || result.reason instanceof SpendFloorError), 'the others are refused for the floor');
      assert.deepEqual((await all(store, 'month', 'user')).map((row) => row.spentNanoUsd), [0], 'never below it');
      assert.equal((await store.settlements({ limit: 10 })).filter((entry) => entry.kind === 'adjustment').length, 2);
    }));

    it('counts unpriced and estimated calls and sums every token field', () => withStore(async (store) => {
      await store.apply([
        conformanceAttempt('a:0', { pricing: 'unpriced', costNanoUsd: 0, scopes: [KEY], usage: { inputTokens: 4 } }),
        conformanceAttempt('b:0', { pricing: 'estimated', costNanoUsd: 70, scopes: [KEY], usage: { cachedInputTokens: 3, cacheCreationInputTokens: 2 } }),
        conformanceAttempt('c:0', { pricing: 'none', costNanoUsd: 0, scopes: [KEY] }),
        conformanceAttempt('d:0', { pricing: 'provider_reported', costNanoUsd: 30, scopes: [KEY], usage: { inputTokens: 1, outputTokens: 2, reasoningOutputTokens: 6 } }),
      ]);
      assert.deepEqual(await all(store, 'total', 'key'), [counter(KEY, 'total', {
        spentNanoUsd: 100, calls: 4, unpricedCalls: 1, estimatedCalls: 1,
        inputTokens: 5, outputTokens: 2, cachedInputTokens: 3, cacheCreationInputTokens: 2, reasoningOutputTokens: 6,
      })]);
    }));

    it('keeps per-model day counters for attempts that name their upstream model', () => withStore(async (store) => {
      const day1 = WINDOW_STARTS.day;
      const day2 = day1 + DAY;
      await store.apply([
        conformanceAttempt('m1:0', { scopes: [USER], provider: 'openai', model: 'gpt-a', costNanoUsd: 100, usage: { inputTokens: 1 } }),
        conformanceAttempt('m2:0', { scopes: [USER], provider: 'openai', model: 'gpt-a', costNanoUsd: 100, usage: { inputTokens: 2 } }),
        conformanceAttempt('m3:0', { scopes: [USER], provider: 'anthropic', model: 'claude', costNanoUsd: 50 }),
        conformanceAttempt('m4:0', { scopes: [USER], provider: 'openai', model: 'gpt-a', costNanoUsd: 30, admittedAt: day2 + 1_000, settledAt: day2 + 2_000 }),
        conformanceAttempt('m5:0', { scopes: [USER], costNanoUsd: 9 }),
        { settlementId: 'adj:1', kind: 'adjustment', admittedAt: ADMITTED, settledAt: ADMITTED, scopes: [USER], windows: ['day'], costNanoUsd: -5, pricing: 'none', provider: 'openai', model: 'gpt-a' },
      ]);
      const tokens = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0 };
      const rows = (await store.modelCounters({ scopeKind: 'user', fromDay: day1, toDay: day2 })).map(modelValues);
      assert.deepEqual(rows, [
        { scope: USER, day: day1, provider: 'anthropic', model: 'claude', spentNanoUsd: 50, calls: 1, ...tokens },
        { scope: USER, day: day1, provider: 'openai', model: 'gpt-a', spentNanoUsd: 200, calls: 2, ...tokens, inputTokens: 3 },
        { scope: USER, day: day2, provider: 'openai', model: 'gpt-a', spentNanoUsd: 30, calls: 1, ...tokens },
      ]);
      assert.deepEqual((await store.modelCounters({ scopeKind: 'user', fromDay: day2, toDay: day2 })).map((row) => row.day), [day2]);
      assert.deepEqual(await store.modelCounters({ scopeKind: 'user', fromDay: day1, toDay: day2, scopeIds: ['usr_2'] }), []);
      assert.deepEqual(await store.modelCounters({ scopeKind: 'key', fromDay: day1, toDay: day2 }), []);
    }));

    it('reads a whole report of counters in one call', () => withStore(async (store) => {
      const d1 = WINDOW_STARTS.day;
      const entries: SpendSettlement[] = [];
      for (const [user, days] of [['usr_a', [0, 1, 2]], ['usr_b', [1]], ['usr_c', [0, 2]]] as const) {
        for (const offset of days) entries.push(conformanceAttempt(`${user}:${offset}`, { scopes: [{ kind: 'user', id: user }], admittedAt: d1 + offset * DAY + 1, settledAt: d1 + offset * DAY + 2, costNanoUsd: 10 + offset }));
      }
      await store.apply(entries);
      const report = await store.counters({ scopeKind: 'user', window: 'day', from: d1, to: d1 + DAY });
      assert.deepEqual(report.map((row) => [row.scope.id, (row.windowStart - d1) / DAY, row.spentNanoUsd]), [['usr_a', 0, 10], ['usr_a', 1, 11], ['usr_b', 1, 11], ['usr_c', 0, 10]]);
      const some = await store.counters({ scopeKind: 'user', window: 'day', from: d1, to: d1 + 2 * DAY, scopeIds: ['usr_c', 'usr_z'] });
      assert.deepEqual(some.map((row) => [row.scope.id, (row.windowStart - d1) / DAY]), [['usr_c', 0], ['usr_c', 2]]);
      assert.deepEqual(await store.counters({ scopeKind: 'user', window: 'day', from: d1, to: d1 + 2 * DAY, scopeIds: [] }), []);
      assert.deepEqual((await store.counters({ scopeKind: 'user', window: 'month', from: WINDOW_STARTS.month, to: WINDOW_STARTS.month })).map((row) => [row.scope.id, row.spentNanoUsd]), [['usr_a', 33], ['usr_b', 11], ['usr_c', 22]]);
    }));

    it('pages a counter query by spend or by scope with an opaque cursor', () => withStore(async (store) => {
      const users = [['usr_a', 100], ['usr_b', 300], ['usr_c', 300], ['usr_d', 500]] as const;
      await store.apply(users.map(([id, cost]) => conformanceAttempt(`${id}:0`, { scopes: [{ kind: 'user', id }, KEY], costNanoUsd: cost })));
      await store.apply([conformanceAttempt('other-day:0', { scopes: [{ kind: 'user', id: 'usr_e' }], admittedAt: ADMITTED + DAY, settledAt: ADMITTED + DAY, costNanoUsd: 900 })]);
      const base = { scopeKind: 'user' as const, window: 'day' as const, windowStartFrom: WINDOW_STARTS.day, windowStartTo: WINDOW_STARTS.day };
      const first = await store.query({ ...base, orderBy: 'spent_desc', limit: 2 });
      assert.deepEqual(first.counters.map((row) => row.scope.id), ['usr_d', 'usr_b']);
      assert.equal(typeof first.nextCursor, 'string');
      const second = await store.query({ ...base, orderBy: 'spent_desc', limit: 2, cursor: first.nextCursor! });
      assert.deepEqual(second.counters.map((row) => row.scope.id), ['usr_c', 'usr_a']);
      assert.equal(second.nextCursor, undefined);
      const byScope = await store.query({ ...base, limit: 3 });
      assert.deepEqual(byScope.counters.map((row) => row.scope.id), ['usr_a', 'usr_b', 'usr_c']);
      assert.deepEqual((await store.query({ ...base, limit: 3, cursor: byScope.nextCursor! })).counters.map((row) => row.scope.id), ['usr_d']);
      assert.deepEqual((await store.query({ window: 'day', windowStartFrom: WINDOW_STARTS.day, windowStartTo: WINDOW_STARTS.day })).counters.map((row) => `${row.scope.kind}:${row.scope.id}`), ['key:01J00000000000000000000001', 'user:usr_a', 'user:usr_b', 'user:usr_c', 'user:usr_d']);
      const exact = await store.query({ window: 'day', windowStartFrom: WINDOW_STARTS.day, windowStartTo: WINDOW_STARTS.day + DAY, scopes: [{ kind: 'user', id: 'usr_b' }, { kind: 'user', id: 'usr_e' }] });
      assert.deepEqual(exact.counters.map((row) => [row.scope.id, row.spentNanoUsd]), [['usr_b', 300], ['usr_e', 900]]);
      await assert.rejects(store.query({ ...base, cursor: 'not-a-cursor' }), TypeError);
    }));

    it('reports counters changed since a cursor, for the followed windows only', () => withStore(async (store) => {
      const followed = [{ window: 'day' as const, windowStart: WINDOW_STARTS.day }, { window: 'total' as const, windowStart: 0 }];
      await store.apply([conformanceAttempt('a:0', { scopes: [USER] })]);
      const first = await store.changedSince(undefined, followed);
      assert.deepEqual(first.counters.map((row) => `${row.scope.id}/${row.window}`), ['usr_1/day', 'usr_1/total']);
      assert.ok(first.counters.every((row) => row.updatedAt <= first.cursor), 'the cursor is at or after every change it reports');
      assert.deepEqual((await store.changedSince(first.cursor + 1, followed)).counters, [], 'nothing changed after the cursor');

      await store.apply([conformanceAttempt('b:0', { scopes: [{ kind: 'user', id: 'usr_2' }] })]);
      const second = await store.changedSince(first.cursor, followed);
      assert.ok(second.cursor >= first.cursor, 'the cursor never moves backwards');
      assert.ok(second.counters.some((row) => row.scope.id === 'usr_2' && row.window === 'day'), 'a later change is reported');
      assert.ok(second.counters.every((row) => row.updatedAt >= first.cursor));
      const margin = await store.changedSince(second.cursor - 60_000, followed);
      assert.deepEqual(margin.counters.map((row) => `${row.scope.id}/${row.window}`), ['usr_1/day', 'usr_1/total', 'usr_2/day', 'usr_2/total'], 'a margin re-reads recent changes');
      assert.deepEqual((await store.changedSince(undefined, [{ window: 'month', windowStart: WINDOW_STARTS.month }])).counters.map((row) => row.window), ['month', 'month']);
      assert.deepEqual((await store.changedSince(undefined, [])).counters, []);
    }));

    it('returns settlements exactly as applied, by request, scope and time', () => withStore(async (store) => {
      const full = conformanceAttempt('req_1:0', {
        requestId: 'req_1', provider: 'openai', model: 'gpt-4o-mini', deploymentId: 'openai-gpt-4o-mini', priceSource: 'catalogue', priceVersion: 'catalogue:sha256:b06e4c38967d96df8b9df69181731a2cd8766ba580707c1da44d0e5e8773d9f5',
        usage: { inputTokens: 12, outputTokens: 3, cachedInputTokens: 0 }, pricing: 'priced',
      });
      const minimal = conformanceAttempt('req_1:1', { requestId: 'req_1', settledAt: ADMITTED + 3_000, scopes: [KEY, ORG], pricing: 'estimated', costNanoUsd: 0 });
      const adjustment: SpendSettlement = { settlementId: 'adj:1', kind: 'adjustment', admittedAt: ADMITTED, settledAt: ADMITTED + 4_000, scopes: [{ kind: 'user', id: 'usr_2' }], windows: ['month'], costNanoUsd: -25, pricing: 'none', reasonCode: 'correction' };
      await store.apply([adjustment, minimal, full]);
      assert.deepEqual(await store.settlements({ requestId: 'req_1', limit: 10 }), [full, minimal]);
      assert.deepEqual(await store.settlements({ scope: { kind: 'user', id: 'usr_2' }, limit: 10 }), [adjustment]);
      assert.deepEqual(await store.settlements({ scope: ORG, limit: 10 }), [full, minimal]);
      assert.deepEqual((await store.settlements({ since: ADMITTED + 3_000, limit: 10 })).map((entry) => entry.settlementId), ['req_1:1', 'adj:1']);
      assert.deepEqual((await store.settlements({ limit: 1 })).map((entry) => entry.settlementId), ['req_1:0']);
    }));

    it('prunes old settlements and day counters and keeps every other window', () => withStore(async (store) => {
      const old = WINDOW_STARTS.day - 10 * DAY;
      await store.apply([
        conformanceAttempt('old:0', { scopes: [USER], admittedAt: old, settledAt: old, provider: 'openai', model: 'gpt-a' }),
        conformanceAttempt('new:0', { scopes: [USER], provider: 'openai', model: 'gpt-a' }),
      ]);
      await store.prune({ settlementsBefore: WINDOW_STARTS.day - DAY, unpricedSettlementsBefore: WINDOW_STARTS.day - DAY, dayCountersBefore: WINDOW_STARTS.day - DAY });
      assert.deepEqual((await store.settlements({ limit: 10 })).map((entry) => entry.settlementId), ['new:0']);
      assert.deepEqual((await all(store, 'day', 'user')).map((row) => row.windowStart), [WINDOW_STARTS.day]);
      assert.deepEqual((await store.modelCounters({ scopeKind: 'user', fromDay: 0, toDay: Number.MAX_SAFE_INTEGER })).map((row) => row.day), [WINDOW_STARTS.day]);
      assert.equal((await all(store, 'total', 'user'))[0]?.calls, 2, 'total, month and week counters are kept');
      assert.equal((await all(store, 'month', 'user')).reduce((sum, row) => sum + row.calls, 0), 2);
      assert.equal((await all(store, 'week', 'user')).reduce((sum, row) => sum + row.calls, 0), 2);
    }));

    it('keeps an unpriced attempt past the settlement cutoff until its own, with its scope rows', () => withStore(async (store) => {
      const old = WINDOW_STARTS.day - 10 * DAY;
      const at = { admittedAt: old, settledAt: old };
      await store.apply([
        conformanceAttempt('priced:0', { ...at, scopes: [USER], provider: 'openai', model: 'gpt-a' }),
        conformanceAttempt('unpriced:0', { ...at, scopes: [USER], provider: 'openai', model: 'gpt-a', pricing: 'unpriced', costNanoUsd: 0 }),
        // An attempt whose model nobody named can never be priced, so it goes with the rest.
        conformanceAttempt('unnamed:0', { ...at, scopes: [USER], pricing: 'unpriced', costNanoUsd: 0 }),
      ]);
      await store.prune({ settlementsBefore: WINDOW_STARTS.day, unpricedSettlementsBefore: old, dayCountersBefore: old });
      assert.deepEqual((await store.settlements({ limit: 10 })).map((entry) => entry.settlementId), ['unpriced:0']);
      assert.deepEqual((await store.settlements({ scope: USER, limit: 10 })).map((entry) => entry.settlementId), ['unpriced:0']);
      await store.prune({ settlementsBefore: WINDOW_STARTS.day, unpricedSettlementsBefore: old + 1, dayCountersBefore: old });
      assert.deepEqual(await store.settlements({ limit: 10 }), []);
      assert.deepEqual(await store.settlements({ scope: USER, limit: 10 }), []);
      await assert.rejects(store.prune({ settlementsBefore: old, unpricedSettlementsBefore: old + 1, dayCountersBefore: old }), TypeError);
    }));

    it('sums unpriced attempts that name their model, by provider, model and deployment', () => withStore(async (store) => {
      const unpriced = { pricing: 'unpriced' as const, costNanoUsd: 0, provider: 'acme', model: 'beta-1' };
      await store.apply([
        conformanceAttempt('u1:0', { ...unpriced, deploymentId: 'acme-beta', usage: { inputTokens: 10, outputTokens: 2 } }),
        conformanceAttempt('u2:0', { ...unpriced, deploymentId: 'acme-beta', settledAt: ADMITTED + 9_000, usage: { inputTokens: 5, cachedInputTokens: 1 }, usageDetail: { estimated: true } }),
        conformanceAttempt('u3:0', { ...unpriced, usage: { outputTokens: 4 } }),
        conformanceAttempt('u4:0', { ...unpriced, model: 'alpha-1', deploymentId: 'acme-alpha' }),
        conformanceAttempt('priced:0', { provider: 'acme', model: 'beta-1', deploymentId: 'acme-beta', usage: { inputTokens: 100 } }),
        conformanceAttempt('unnamed:0', { pricing: 'unpriced', costNanoUsd: 0 }),
        // A model the provider billed in place of the dispatched one: no deployment, its ProviderApi recorded.
        conformanceAttempt('u5:0', { ...unpriced, model: 'gamma-1', usageDetail: { providerApiId: 'acme.chat' } }),
        conformanceAttempt('u6:0', { ...unpriced, model: 'gamma-1' }),
      ]);
      const zero = { tools: [], inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, cacheCreationLongInputTokens: 0, reasoningOutputTokens: 0 };
      const settled = ADMITTED + 2_000;
      assert.deepEqual(await store.unpricedUsage({}), [
        { provider: 'acme', model: 'alpha-1', deploymentId: 'acme-alpha', hasUsage: false, calls: 1, estimatedCalls: 0, ...zero, firstSettledAt: settled, lastSettledAt: settled },
        { provider: 'acme', model: 'beta-1', hasUsage: true, calls: 1, estimatedCalls: 0, ...zero, outputTokens: 4, firstSettledAt: settled, lastSettledAt: settled },
        { provider: 'acme', model: 'beta-1', deploymentId: 'acme-beta', hasUsage: true, calls: 2, estimatedCalls: 1, ...zero, inputTokens: 15, outputTokens: 2, cachedInputTokens: 1, firstSettledAt: settled, lastSettledAt: ADMITTED + 9_000 },
        { provider: 'acme', model: 'gamma-1', hasUsage: false, calls: 1, estimatedCalls: 0, ...zero, firstSettledAt: settled, lastSettledAt: settled },
        { provider: 'acme', model: 'gamma-1', providerApiId: 'acme.chat', hasUsage: false, calls: 1, estimatedCalls: 0, ...zero, firstSettledAt: settled, lastSettledAt: settled },
      ]);
      assert.deepEqual((await store.unpricedUsage({ model: 'alpha-1' })).map((group) => group.model), ['alpha-1']);
      assert.deepEqual((await store.unpricedUsage({ provider: 'other' })), []);
      assert.deepEqual((await store.unpricedUsage({ since: ADMITTED + 5_000 })).map((group) => group.calls), [1]);
    }));

    it('groups unpriced calls by the hosted tools used, regardless of order and count', () => withStore(async (store) => {
      const unpriced = { pricing: 'unpriced' as const, costNanoUsd: 0, provider: 'acme', model: 'beta-1' };
      const attempt = { ...unpriced, usage: { inputTokens: 10 } };
      await store.apply([
        conformanceAttempt('missing:0', unpriced),
        conformanceAttempt('plain:0', attempt),
        conformanceAttempt('zero:0', { ...attempt, usageDetail: { toolCalls: { web_search: 0 } } }),
        conformanceAttempt('web:0', { ...attempt, usageDetail: { toolCalls: { web_search: 1 } } }),
        conformanceAttempt('both:0', { ...attempt, usageDetail: { toolCalls: { web_search: 1, file_search: 2 } } }),
        conformanceAttempt('both:1', { ...attempt, usageDetail: { toolCalls: { file_search: 1, web_search: 3 } } }),
      ]);
      const groups = await store.unpricedUsage({});
      assert.deepEqual(groups.map((group) => [group.hasUsage, group.tools, group.calls, group.inputTokens]), [
        [false, [], 1, 0],
        [true, [], 2, 20],
        [true, ['file_search', 'web_search'], 2, 20],
        [true, ['web_search'], 1, 10],
      ]);
    }));

    it('sums long cache writes from complete TTL breakdowns without counting the same call twice', () => withStore(async (store) => {
      const attempt = { pricing: 'unpriced' as const, costNanoUsd: 0, provider: 'acme', model: 'beta-1', usage: { inputTokens: 20, cacheCreationInputTokens: 10 } };
      await store.apply([
        conformanceAttempt('mixed:0', { ...attempt, usageDetail: { cacheCreationByTtl: [{ ttlSeconds: 300, tokens: 4 }, { ttlSeconds: 3600, tokens: 6 }] } }),
        conformanceAttempt('legacy:0', attempt),
        conformanceAttempt('partial:0', { ...attempt, usageDetail: { cacheCreationByTtl: [{ ttlSeconds: 3600, tokens: 7 }] } }),
        conformanceAttempt('short:0', { ...attempt, usageDetail: { cacheCreationByTtl: [{ ttlSeconds: 300, tokens: 10 }] } }),
        conformanceAttempt('priced:0', { ...attempt, pricing: 'priced' }),
      ]);
      const groups = await store.unpricedUsage({});
      assert.deepEqual(groups.map((group) => [group.calls, group.inputTokens, group.cacheCreationInputTokens, group.cacheCreationLongInputTokens]), [[4, 80, 40, 6]]);
    }));

    it('pages one model\'s unpriced attempts by settlement id', () => withStore(async (store) => {
      const unpriced = { pricing: 'unpriced' as const, costNanoUsd: 0, provider: 'acme', model: 'beta-1' };
      const detail = { estimated: true as const, cacheCreationByTtl: [{ ttlSeconds: 3600, tokens: 4 }], toolCalls: { 'web-search': 2 }, providerApiId: 'acme.chat' };
      await store.apply([
        conformanceAttempt('c:0', unpriced),
        conformanceAttempt('a:0', { ...unpriced, usage: { cacheCreationInputTokens: 4 }, usageDetail: detail }),
        conformanceAttempt('b:0', unpriced),
        conformanceAttempt('d:0', { ...unpriced, model: 'alpha-1' }),
        conformanceAttempt('e:0', { provider: 'acme', model: 'beta-1' }),
      ]);
      const first = await store.unpricedSettlements({ provider: 'acme', model: 'beta-1', limit: 2 });
      assert.deepEqual(first.map((entry) => entry.settlementId), ['a:0', 'b:0']);
      assert.deepEqual(first[0]?.usageDetail, detail, 'what a later price reads comes back as applied');
      assert.deepEqual((await store.unpricedSettlements({ provider: 'acme', model: 'beta-1', after: 'b:0', limit: 2 })).map((entry) => entry.settlementId), ['c:0']);
    }));

    it('prices an unpriced attempt once, in the counters of its admission', () => withStore(async (store) => {
      const unpriced = { pricing: 'unpriced' as const, costNanoUsd: 0, provider: 'acme', model: 'beta-1', scopes: [KEY, ORG] };
      await store.apply([
        conformanceAttempt('u1:0', { ...unpriced, usage: { inputTokens: 10 } }),
        conformanceAttempt('u2:0', { ...unpriced, usage: { inputTokens: 5 }, usageDetail: { estimated: true } }),
        conformanceAttempt('p:0', { provider: 'acme', model: 'beta-1', scopes: [KEY, ORG], costNanoUsd: 7 }),
      ]);
      const price = { priceSource: 'override', priceVersion: 'override:1' };
      const result = await store.reprice([
        { settlementId: 'u1:0', costNanoUsd: 300, pricing: 'priced', ...price },
        { settlementId: 'u2:0', costNanoUsd: 40, pricing: 'estimated', ...price },
        { settlementId: 'p:0', costNanoUsd: 999, pricing: 'priced', ...price },
        { settlementId: 'missing:0', costNanoUsd: 999, pricing: 'priced', ...price },
      ]);
      assert.deepEqual(result.repriced.map((entry) => entry.settlementId).sort(), ['u1:0', 'u2:0']);
      const repricedAt = result.repriced[0]?.repricedAt ?? Number.NaN;
      assert.ok(Number.isSafeInteger(repricedAt));
      const stored = await store.settlements({ limit: 10 });
      assert.deepEqual(stored.find((entry) => entry.settlementId === 'u2:0'), conformanceAttempt('u2:0', {
        ...unpriced, usage: { inputTokens: 5 }, usageDetail: { estimated: true }, costNanoUsd: 40, pricing: 'estimated', ...price, repricedAt,
      }));
      assert.equal(stored.find((entry) => entry.settlementId === 'p:0')?.costNanoUsd, 7, 'a priced call keeps its price');
      const moved = { spentNanoUsd: 347, calls: 3, unpricedCalls: 0, estimatedCalls: 1, inputTokens: 15 };
      for (const window of ['day', 'week', 'month', 'total'] as const) {
        assert.deepEqual(await all(store, window, 'key'), [counter(KEY, window, moved)]);
        assert.deepEqual(await all(store, window, 'org'), [counter(ORG, window, moved)]);
      }
      assert.deepEqual(result.counters.map(values).sort(byKey), [...['day', 'week', 'month', 'total'].flatMap((window) => [counter(KEY, window as SpendWindow, moved), counter(ORG, window as SpendWindow, moved)])].sort(byKey));
      assert.deepEqual((await store.modelCounters({ scopeKind: 'key', fromDay: 0, toDay: Number.MAX_SAFE_INTEGER })).map((row) => row.spentNanoUsd), [347]);
      assert.deepEqual(await store.unpricedUsage({}), []);
      const again = await store.reprice([{ settlementId: 'u1:0', costNanoUsd: 5_000, pricing: 'priced', ...price }]);
      assert.deepEqual(again, { repriced: [], counters: [] }, 'a priced call is never priced again');
      assert.equal((await all(store, 'total', 'key'))[0]?.spentNanoUsd, 347);
    }));

    it('prices a call whose day counter is pruned in its other windows only', () => withStore(async (store) => {
      await store.apply([conformanceAttempt('u:0', { pricing: 'unpriced', costNanoUsd: 0, provider: 'acme', model: 'beta-1', scopes: [USER] })]);
      await store.prune({ settlementsBefore: WINDOW_STARTS.day + 2 * DAY, unpricedSettlementsBefore: WINDOW_STARTS.day, dayCountersBefore: WINDOW_STARTS.day + DAY });
      const result = await store.reprice([{ settlementId: 'u:0', costNanoUsd: 50, pricing: 'priced', priceSource: 'override', priceVersion: 'override:1' }]);
      assert.deepEqual(result.counters.map((row) => row.window).sort(), ['month', 'total', 'week']);
      assert.deepEqual(await all(store, 'day', 'user'), []);
      assert.deepEqual(await store.modelCounters({ scopeKind: 'user', fromDay: 0, toDay: Number.MAX_SAFE_INTEGER }), []);
      assert.equal((await all(store, 'month', 'user'))[0]?.spentNanoUsd, 50);
    }));

    it('prices concurrent reprices of one call once', () => withStore(async (store) => {
      await store.apply([conformanceAttempt('u:0', { pricing: 'unpriced', costNanoUsd: 0, provider: 'acme', model: 'beta-1', scopes: [KEY] })]);
      const entry = { settlementId: 'u:0', costNanoUsd: 25, pricing: 'priced' as const, priceSource: 'override', priceVersion: 'override:1' };
      const results = await Promise.all([store.reprice([entry]), store.reprice([entry]), store.reprice([entry])]);
      assert.equal(results.flatMap((result) => result.repriced).length, 1);
      assert.equal((await all(store, 'total', 'key'))[0]?.spentNanoUsd, 25);
    }));

    it('refuses a malformed reprice, and a settlement the store prices itself, before changing anything', () => withStore(async (store) => {
      await store.apply([conformanceAttempt('u:0', { pricing: 'unpriced', costNanoUsd: 0, provider: 'acme', model: 'beta-1' })]);
      const good = { settlementId: 'u:0', costNanoUsd: 25, pricing: 'priced' as const, priceSource: 'override', priceVersion: 'override:1' };
      for (const bad of [{ ...good, pricing: 'unpriced' }, { ...good, priceSource: '' }, { ...good, settlementId: 'x\u0000' }]) {
        await assert.rejects(store.reprice([good, bad as typeof good]), TypeError);
      }
      await assert.rejects(store.reprice([good, { ...good, settlementId: 'v:0', costNanoUsd: -1 }]), SpendAmountError);
      await assert.rejects(store.reprice([good, { ...good, settlementId: 'v:0', costNanoUsd: 0.5 }]), SpendAmountError);
      assert.equal((await store.settlements({ limit: 1 }))[0]?.pricing, 'unpriced');
      for (const bad of [
        conformanceAttempt('m:0', { usageDetail: { estimated: true } }),
        conformanceAttempt('m:0', { pricing: 'unpriced', costNanoUsd: 0, usageDetail: { toolCalls: { 'Web Search': 1 } } }),
        conformanceAttempt('m:0', { pricing: 'unpriced', costNanoUsd: 0, usageDetail: { cacheCreationByTtl: [{ ttlSeconds: -1, tokens: 1 }] } }),
        conformanceAttempt('m:0', { repricedAt: ADMITTED }),
        conformanceAttempt('m:0', { pricing: 'unpriced', costNanoUsd: 0, usageDetail: { providerApiId: '' } }),
      ]) await assert.rejects(store.apply([bad]), TypeError);
    }));

    it('refuses an amount that is not a safe integer, applying nothing of the batch', () => withStore(async (store) => {
      const refusals: readonly SpendSettlement[] = [
        conformanceAttempt('bad:0', { costNanoUsd: 1.5 }),
        conformanceAttempt('bad:0', { costNanoUsd: 2 ** 53 }),
        conformanceAttempt('bad:0', { costNanoUsd: -1 }),
        conformanceAttempt('bad:0', { usage: { inputTokens: -1 } }),
        conformanceAttempt('bad:0', { usage: { outputTokens: 0.5 } }),
      ];
      for (const bad of refusals) {
        await assert.rejects(store.apply([conformanceAttempt('good:0'), bad]), (error: unknown) => error instanceof SpendAmountError && error.settlementId === 'bad:0');
      }
      assert.deepEqual(await store.settlements({ limit: 10 }), []);
      assert.deepEqual(await all(store, 'total', 'org'), []);
    }));

    it('saturates a counter at the limit and still applies the rest of the settlement', () => withStore(async (store) => {
      const model = { provider: 'openai', model: 'gpt-a' };
      await store.apply([conformanceAttempt('big:0', { scopes: [USER], costNanoUsd: SPEND_COUNTER_LIMIT - 10, usage: { inputTokens: SPEND_COUNTER_LIMIT - 1 }, ...model })]);
      const over = await store.apply([conformanceAttempt('over:0', { scopes: [USER, WORKSPACE], costNanoUsd: 100, usage: { inputTokens: 5 }, ...model })]);
      assert.deepEqual(over.applied, ['over:0'], 'a counter at the limit never refuses the batch');
      const windows = ['day', 'week', 'month', 'total'] as const;
      assert.deepEqual(over.counters.map(values), [
        ...windows.map((window) => counter(USER, window, { spentNanoUsd: SPEND_COUNTER_LIMIT, calls: 2, inputTokens: SPEND_COUNTER_LIMIT })),
        ...windows.map((window) => counter(WORKSPACE, window, { spentNanoUsd: 100, calls: 1, inputTokens: 5 })),
      ].sort(byKey), 'the saturated scope holds at the limit; every other counter moves by the full amount');
      assert.deepEqual((await store.modelCounters({ scopeKind: 'user', fromDay: WINDOW_STARTS.day, toDay: WINDOW_STARTS.day })).map((row) => [row.spentNanoUsd, row.calls, row.inputTokens]), [[SPEND_COUNTER_LIMIT, 2, SPEND_COUNTER_LIMIT]]);
      assert.deepEqual((await store.settlements({ limit: 10 })).map((entry) => entry.settlementId), ['big:0', 'over:0']);

      // Arithmetic stays clamp(stored + delta), so every backend agrees after a refund too.
      const refund = await store.apply([{ settlementId: 'adj:1', kind: 'adjustment', admittedAt: ADMITTED, settledAt: ADMITTED, scopes: [USER], windows: ['total'], costNanoUsd: -1_000, pricing: 'none' }]);
      assert.deepEqual(refund.counters.map((row) => row.spentNanoUsd), [SPEND_COUNTER_LIMIT - 1_000]);

      // A batch summing past the limit on its own saturates as well, and so does a credit below minus the limit.
      await store.apply([conformanceAttempt('a:0', { scopes: [KEY], costNanoUsd: SPEND_COUNTER_LIMIT - 1 }), conformanceAttempt('b:0', { scopes: [KEY], costNanoUsd: SPEND_COUNTER_LIMIT - 1 })]);
      assert.deepEqual((await all(store, 'total', 'key')).map((row) => [row.spentNanoUsd, row.calls]), [[SPEND_COUNTER_LIMIT, 2]]);
      const credit = (id: string): SpendSettlement => ({ settlementId: id, kind: 'adjustment', admittedAt: ADMITTED, settledAt: ADMITTED, scopes: [ORG], windows: ['total'], costNanoUsd: -SPEND_COUNTER_LIMIT, pricing: 'none', reasonCode: 'grant' });
      await store.apply([credit('adj:2')]);
      await store.apply([credit('adj:3')]);
      assert.deepEqual((await all(store, 'total', 'org')).map((row) => row.spentNanoUsd), [-SPEND_COUNTER_LIMIT]);
    }));

    it('refuses a malformed settlement before applying anything', () => withStore(async (store) => {
      const malformed: readonly SpendSettlement[] = [
        conformanceAttempt('m:0', { scopes: [] }),
        conformanceAttempt('m:0', { scopes: [{ kind: 'user', id: 'has space' }] }),
        conformanceAttempt('m:0', { scopes: [USER, USER] }),
        conformanceAttempt('m:0', { scopes: [{ kind: 'team' as SpendScope['kind'], id: 'tm_1' }] }),
        conformanceAttempt('m:0', { windows: ['year' as SpendWindow] }),
        conformanceAttempt('m:0', { usage: { promptTokens: 1 } as NonNullable<SpendSettlement['usage']> }),
        conformanceAttempt('', {}),
        // Text neither SQLite nor Postgres returns unchanged: a NUL, a lone surrogate.
        conformanceAttempt('m:\ud800', {}),
        conformanceAttempt('m:0', { provider: 'openai', model: 'gpt-a\u0000evil' }),
        conformanceAttempt('m:0', { requestId: 'req\udc00' }),
        conformanceAttempt('m:0', { priceVersion: '2026\u0000' }),
      ];
      for (const bad of malformed) await assert.rejects(store.apply([conformanceAttempt('good:0'), bad]), TypeError);
      assert.deepEqual(await store.settlements({ limit: 10 }), []);
      await assert.rejects(store.settlements({ requestId: 'req\u0000', limit: 10 }), TypeError);
      await assert.rejects(store.counters({ scopeKind: 'user', window: 'day', from: 0, to: 1, scopeIds: ['usr\u0000'] }), TypeError);
    }));

    it('applies concurrent overlapping batches exactly once', () => withStore(async (store) => {
      const ids = Array.from({ length: 20 }, (_, index) => `c${index}:0`);
      const batch = (from: number, to: number) => ids.slice(from, to).map((id) => conformanceAttempt(id, { costNanoUsd: 3 }));
      const results = await Promise.all([store.apply(batch(0, 10)), store.apply(batch(5, 15)), store.apply(batch(10, 20)), store.apply(batch(0, 20))]);
      assert.deepEqual(results.flatMap((result) => result.applied).sort(), [...ids].sort(), 'every id applied by exactly one call');
      assert.deepEqual(await all(store, 'total', 'key'), [counter(KEY, 'total', { spentNanoUsd: 60, calls: 20 })]);
    }));

    it('refuses every call once closed', async () => {
      const store = await factory();
      await store.close();
      await assert.rejects(store.apply([conformanceAttempt('late:0')]), SpendStoreUnavailableError);
      await assert.rejects(store.counters({ scopeKind: 'user', window: 'day', from: 0, to: 1 }), SpendStoreUnavailableError);
    });
  });
}
