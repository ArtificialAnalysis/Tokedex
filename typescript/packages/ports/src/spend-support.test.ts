import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { SPEND_COUNTER_LIMIT } from './spend.js';
import { assertSpendProviderKey, decodeCursorJson, decodeSpendQueryCursor, encodeCursorJson, encodeSpendQueryCursor, saturateSpendAmount, spendDeltas, spendWindowEnd, spendWindowStart } from './spend-support.js';
import { spendSettlementFromRow, spendSettlementRowValues } from './spend-rows.js';

it('round-trips nonsecret provider key attribution without changing billing deltas', () => {
  const settlement = {
    settlementId: 'request:1', kind: 'attempt' as const, admittedAt: 1, settledAt: 2,
    scopes: [{ kind: 'workspace' as const, id: 'workspace-one' }], costNanoUsd: 25, pricing: 'priced' as const,
    providerKey: { id: 'entry-one', slot: 'provider-slot', origin: 'workspace' as const },
  };
  assert.deepEqual(spendSettlementFromRow(spendSettlementRowValues(settlement), (value) => JSON.parse(String(value))), settlement);
  const { providerKey: _providerKey, ...withoutKey } = settlement;
  assert.deepEqual(spendDeltas([settlement]), spendDeltas([withoutKey]));
  assert.deepEqual(spendSettlementFromRow(spendSettlementRowValues(withoutKey), (value) => JSON.parse(String(value))), withoutKey);
  for (const origin of ['workspace', 'global', 'environment']) assert.doesNotThrow(() => assertSpendProviderKey({ id: 'entry', slot: 'slot', origin }));
  for (const invalid of [null, {}, { ...settlement.providerKey, origin: 'unknown' }, { ...settlement.providerKey, id: '' },
    { ...settlement.providerKey, slot: 'bad\0slot' }, { ...settlement.providerKey, value: 'synthetic-secret' }]) {
    assert.throws(() => assertSpendProviderKey(invalid), TypeError);
    assert.throws(() => spendSettlementFromRow({ ...spendSettlementRowValues(settlement), provider_key: JSON.stringify(invalid) }, (value) => JSON.parse(String(value))), TypeError);
  }
});

// Every backend assigns a settlement to windows with this one function, so a
// boundary slip here is a budget that resets a day early or late everywhere.
describe('spend windows', () => {




  it('refuse an instant that is not a non-negative integer', () => {
    assert.throws(() => spendWindowStart('day', -1), TypeError);
    assert.throws(() => spendWindowStart('day', 1.5), TypeError);
    assert.throws(() => spendWindowEnd('day', -1), TypeError);
  });

  it('end where the next window starts, and never for total', () => {
    assert.equal(spendWindowEnd('day', Date.UTC(2026, 2, 11)), Date.UTC(2026, 2, 12));
    assert.equal(spendWindowEnd('week', Date.UTC(2025, 11, 29)), Date.UTC(2026, 0, 5), 'a week spanning the year end');
    assert.equal(spendWindowEnd('month', Date.UTC(2028, 1, 1)), Date.UTC(2028, 2, 1), 'a leap February');
    assert.equal(spendWindowEnd('month', Date.UTC(2026, 11, 1)), Date.UTC(2027, 0, 1));
    assert.equal(spendWindowEnd('total', 0), null);
    for (const window of ['day', 'week', 'month'] as const) {
      const start = spendWindowStart(window, Date.UTC(2026, 6, 15, 9));
      const end = spendWindowEnd(window, start)!;
      assert.equal(spendWindowStart(window, end - 1), start, `${window}: the last instant is inside`);
      assert.equal(spendWindowStart(window, end), end, `${window}: the end starts the next`);
    }
  });
});

describe('spend deltas', () => {

  it('count unpriced and estimated calls for attempts only', () => {
    const at = Date.UTC(2026, 2, 11);
    const { counters } = spendDeltas([
      { settlementId: 'a', kind: 'attempt', admittedAt: at, settledAt: at, scopes: [{ kind: 'user', id: 'usr_1' }], windows: ['day'], costNanoUsd: 0, pricing: 'unpriced' },
      { settlementId: 'b', kind: 'adjustment', admittedAt: at, settledAt: at, scopes: [{ kind: 'user', id: 'usr_1' }], windows: ['day'], costNanoUsd: 5, pricing: 'estimated' },
      { settlementId: 'c', kind: 'adjustment', admittedAt: at, settledAt: at, scopes: [{ kind: 'user', id: 'usr_1' }], windows: ['day'], costNanoUsd: 5, pricing: 'unpriced' },
    ]);
    assert.deepEqual(counters.map((delta) => [delta.calls, delta.unpricedCalls, delta.estimatedCalls, delta.spentNanoUsd]), [[1, 1, 0, 10]]);
  });

  it('saturate a batch sum at the counter limit', () => {
    const at = Date.UTC(2026, 2, 11);
    const attempt = (settlementId: string, costNanoUsd: number) =>
      ({ settlementId, kind: 'attempt' as const, admittedAt: at, settledAt: at, scopes: [{ kind: 'org' as const, id: 'org_default' }], windows: ['total' as const], costNanoUsd, pricing: 'priced' as const, usage: { inputTokens: SPEND_COUNTER_LIMIT } });
    const { counters } = spendDeltas([attempt('a', SPEND_COUNTER_LIMIT), attempt('b', SPEND_COUNTER_LIMIT)]);
    assert.deepEqual(counters.map((delta) => [delta.spentNanoUsd, delta.inputTokens, delta.calls]), [[SPEND_COUNTER_LIMIT, SPEND_COUNTER_LIMIT, 2]]);
    assert.equal(saturateSpendAmount(-SPEND_COUNTER_LIMIT - 5), -SPEND_COUNTER_LIMIT);
    assert.equal(saturateSpendAmount(42), 42);
  });
});

describe('spend query cursors', () => {
  it('round-trip the sort key and refuse a forged one', () => {
    const cursor = encodeSpendQueryCursor({
      scope: { kind: 'user', id: 'usr_ü' }, window: 'day', windowStart: 86_400_000, spentNanoUsd: -5, calls: 0, unpricedCalls: 0, estimatedCalls: 0,
      inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, updatedAt: 1,
    });
    assert.match(cursor, /^[A-Za-z0-9_-]+$/);
    assert.deepEqual(decodeSpendQueryCursor(cursor), { spentNanoUsd: -5, scopeKind: 'user', scopeId: 'usr_ü', windowStart: 86_400_000 });
    assert.throws(() => decodeSpendQueryCursor('e30'), TypeError);
    assert.throws(() => decodeSpendQueryCursor('%%%'), TypeError);
  });

  it('carry any JSON object, and nothing else', () => {
    const cursor = encodeCursorJson({ createdAt: 5, id: 'alr_ü' });
    assert.match(cursor, /^[A-Za-z0-9_-]+$/);
    assert.deepEqual(decodeCursorJson(cursor), { createdAt: 5, id: 'alr_ü' });
    for (const forged of ['%%%', encodeCursorJson([1]), 'bnVsbA', 'NQ']) assert.equal(decodeCursorJson(forged), undefined, forged);
  });
});
