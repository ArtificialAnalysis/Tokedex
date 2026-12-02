// The arithmetic a budget's progress and its alerts share: which thresholds
// spend has reached, and what percentage of the limit it is, exact to the
// nano-dollar across the whole range a budget and a counter can hold.

import { strict as assert } from 'node:assert';
import { describe, it } from 'vitest';
import { MAX_BUDGET_LIMIT_NANO_USD, type BudgetDefinition } from '../access/contract/index.js';
import { applicableOn, crossedThresholds, percentOf } from './budget-evaluation.js';

const THRESHOLDS = [1, 33, 50, 67, 75, 90, 99, 100] as const;

/** The first spend that reaches `threshold`% of `limit`: ceil(limit * threshold / 100). */
function crossingAt(limit: number, threshold: number): number {
  return Number((BigInt(limit) * BigInt(threshold) + 99n) / 100n);
}

function budget(target: BudgetDefinition['target'], window: BudgetDefinition['window'] = 'month'): BudgetDefinition {
  return {
    budgetId: 'bud_01J9ZX0000000000000000BUD1',
    target,
    window,
    limitNanoUsd: 50,
    baselineNanoUsd: 7,
    unknownPrice: 'block',
    onLimit: 'refuse',
    alertThresholds: [50, 100],
    alertRecipients: ['admins'],
    note: null,
    overridesDefaults: true,
    createdAt: 0,
    updatedAt: 0,
  };
}

describe('crossedThresholds', () => {
  it('crosses each threshold exactly at ceil(limit * t / 100), at the largest limit and at awkward ones', () => {
    for (const limit of [MAX_BUDGET_LIMIT_NANO_USD, MAX_BUDGET_LIMIT_NANO_USD - 1, MAX_BUDGET_LIMIT_NANO_USD - 3, 3, 7, 1]) {
      for (const threshold of THRESHOLDS) {
        const at = crossingAt(limit, threshold);
        assert.ok(crossedThresholds(at, limit, [threshold], false).includes(threshold), `${threshold}% of ${limit} at ${at}`);
        assert.ok(crossedThresholds(at + 1, limit, [threshold], false).includes(threshold), `${threshold}% of ${limit} past ${at}`);
        assert.ok(!crossedThresholds(at - 1, limit, [threshold], false).includes(threshold), `${threshold}% of ${limit} below ${at}`);
      }
    }
  });

  it('stays exact where spent * 100 passes 2^53, where floating point crosses a nano-dollar early', () => {
    const limit = MAX_BUDGET_LIMIT_NANO_USD - 1;
    const at = crossingAt(limit, 99);
    assert.equal(at, 990_000_000_000_000);
    assert.ok((at - 1) * 100 > Number.MAX_SAFE_INTEGER);
    // The float comparison rounds both sides to the same double here.
    assert.equal((at - 1) * 100 >= limit * 99, true);
    assert.deepEqual(crossedThresholds(at - 1, limit, THRESHOLDS, false), [1, 33, 50, 67, 75, 90]);
    assert.deepEqual(crossedThresholds(at, limit, THRESHOLDS, false), [1, 33, 50, 67, 75, 90, 99]);
    assert.deepEqual(crossedThresholds(Number.MAX_SAFE_INTEGER, MAX_BUDGET_LIMIT_NANO_USD, THRESHOLDS, false), [...THRESHOLDS]);
  });


  it('has an exhausted budget cross every threshold, whatever the counter reads', () => {
    assert.deepEqual(crossedThresholds(0, 100, [50, 75, 90, 100], true), [50, 75, 90, 100]);
    assert.deepEqual(crossedThresholds(100, 100, [50, 75, 90, 100], true), [50, 75, 90, 100]);
  });

  it('crosses nothing for a budget with no thresholds', () => {
    assert.deepEqual(crossedThresholds(1_000, 100, [], false), []);
    assert.deepEqual(crossedThresholds(1_000, 100, [], true), []);
  });
});

describe('percentOf', () => {
  it('rounds down, exactly, at the largest limit and past 2^53', () => {
    const limit = MAX_BUDGET_LIMIT_NANO_USD - 1;
    assert.equal(percentOf(crossingAt(limit, 99) - 1, limit), 98);
    assert.equal(percentOf(crossingAt(limit, 99), limit), 99);
    assert.equal(percentOf(MAX_BUDGET_LIMIT_NANO_USD - 1, MAX_BUDGET_LIMIT_NANO_USD), 99);
    assert.equal(percentOf(MAX_BUDGET_LIMIT_NANO_USD, MAX_BUDGET_LIMIT_NANO_USD), 100);
  });



  it('stays between 0 and 999', () => {
    assert.equal(percentOf(10 * 100, 100), 999);
    assert.equal(percentOf(Number.MAX_SAFE_INTEGER, 1), 999);
    assert.equal(percentOf(-1, 100), 0);
    assert.equal(percentOf(0, 100), 0);
  });
});

describe('a budget on its counter', () => {
  it('reads a default on its member, from the member\'s first spend, and takes a baseline only for a total budget on one scope', () => {
    const member = { kind: 'key', id: 'K' } as const;
    assert.deepEqual(applicableOn(budget({ kind: 'each', member: 'key' }, 'total'), member), {
      budgetId: 'bud_01J9ZX0000000000000000BUD1', scope: member, window: 'total', limitNanoUsd: 50, baselineNanoUsd: 0, unknownPrice: 'block', appliesVia: 'default',
    });
    assert.equal(applicableOn(budget({ kind: 'key', id: 'K' }, 'total'), member).baselineNanoUsd, 7);
    assert.equal(applicableOn(budget({ kind: 'key', id: 'K' }, 'month'), member).baselineNanoUsd, 0);
    assert.equal(applicableOn(budget({ kind: 'org' }), { kind: 'org', id: 'org_default' }).appliesVia, 'explicit');
  });

});
