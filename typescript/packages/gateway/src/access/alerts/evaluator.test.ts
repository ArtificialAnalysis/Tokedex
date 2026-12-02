// Raising alerts over the limits harness: every budget shape fires on the
// counter the gate reads, each threshold once per window however often or
// however late it is seen, and the window that just ended is settled from the
// spend store, judged only by budgets that governed it. The fixture's
// `budget()` sets no thresholds, so every budget here names its own.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { SpendAlertStoreUnavailableError, createInMemorySpendAlertStore, spendWindowStart, type SpendAlert, type SpendAlertDraft, type SpendAlertStore, type SpendScope, type SpendStore } from '@tokedex/ports';
import type { BudgetDraft } from '../contract/index.js';
import { OWNER, T0, limitsHarness, type LimitsHarness } from '../../limits/limits.fixtures.js';
import { SETTLE_UP_MS, createSpendAlertEvaluator, type SpendAlertEvaluator } from './evaluator.js';

const USD = 1_000_000_000;
const DAY = 86_400_000;
const ORG: SpendScope = { kind: 'org', id: 'org_default' };

interface Rig {
  readonly h: LimitsHarness;
  readonly store: SpendAlertStore;
  readonly evaluator: SpendAlertEvaluator;
  readonly warnings: string[];
  /** Every alert recorded, oldest first. */
  alerts(): Promise<readonly SpendAlert[]>;
}

async function rig(options: { readonly store?: SpendAlertStore; readonly ledger?: LimitsHarness['ledger']; readonly spend?: (h: LimitsHarness) => Pick<SpendStore, 'changedSince'> } = {}, existing?: LimitsHarness): Promise<Rig> {
  const h = existing ?? await limitsHarness();
  const store = options.store ?? createInMemorySpendAlertStore({ now: () => h.now });
  const warnings: string[] = [];
  const spend = options.spend?.(h) ?? h.spend;
  const evaluator = createSpendAlertEvaluator({ service: h.service, store, ledger: options.ledger ?? h.ledger, spend, replicaId: 'replica-a', now: () => h.now, warn: (message) => warnings.push(message) });
  return {
    h,
    store,
    evaluator,
    warnings,
    alerts: async () => {
      const all: SpendAlert[] = [];
      let cursor: string | undefined;
      do {
        const page = await store.listAlerts({ readerId: 'master', unreadHorizonMs: 0, limit: 500, ...(cursor === undefined ? {} : { cursor }) });
        all.push(...page.alerts);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return all.reverse();
    },
  };
}

let settlement = 0;

/** Spend on a key of the harness's workspace, charged to its whole chain; `admittedAt` is the window it lands in. */
function spendOn(h: LimitsHarness, keyId: string, usd: number, admittedAt = h.now): void {
  h.ledger.settle({
    settlementId: `evaluator-${++settlement}`,
    kind: 'attempt',
    admittedAt,
    settledAt: h.now,
    scopes: [{ kind: 'key', id: keyId }, { kind: 'workspace', id: OWNER }, ORG],
    costNanoUsd: Math.round(usd * USD),
    pricing: 'priced',
  });
}

function budget(h: LimitsHarness, draft: Pick<BudgetDraft, 'target' | 'window'> & Partial<BudgetDraft>, limitUsd = 10, alertThresholds: readonly number[] = [50, 75, 90, 100]): Promise<string> {
  return h.budget({ limitNanoUsd: limitUsd * USD, alertThresholds, ...draft });
}

function summary(alerts: readonly SpendAlert[]): readonly string[] {
  return alerts.map((alert) => `${alert.budgetId} ${alert.scope.kind}:${alert.scope.id} ${alert.threshold} [${alert.crossed.join(',')}]`);
}

describe('spend alerts: what raises an alert', () => {
  it('fires every budget shape on the counter the gate reads', async () => {
    const { h, evaluator, alerts } = await rig();
    const key = (await h.key()).keyId;
    const org = await budget(h, { target: { kind: 'org' }, window: 'month' });
    const workspace = await budget(h, { target: { kind: 'workspace', id: OWNER }, window: 'month' });
    // A lifetime budget of its own, so it replaces no default in the windows those read.
    const own = await budget(h, { target: { kind: 'key', id: key }, window: 'total' });
    const perKey = await budget(h, { target: { kind: 'each', member: 'key' }, window: 'month' });
    const perKeyHere = await budget(h, { target: { kind: 'each', member: 'key', within: { kind: 'workspace', id: OWNER } }, window: 'week' });
    spendOn(h, key, 6);
    const pass = await evaluator.evaluate();
    assert.equal(pass.alerts, 5);
    assert.equal(pass.complete, true);
    const raised = await alerts();
    assert.deepEqual(new Set(summary(raised)), new Set([
      `${org} org:org_default 50 [50]`,
      `${workspace} workspace:${OWNER} 50 [50]`,
      `${own} key:${key} 50 [50]`,
      `${perKey} key:${key} 50 [50]`,
      `${perKeyHere} key:${key} 50 [50]`,
    ]));
    const ownAlert = raised.find((alert) => alert.budgetId === own)!;
    assert.deepEqual(ownAlert.subject, {
      target: { kind: 'key', id: key }, appliesVia: 'explicit', workspaceId: OWNER, budgetWorkspaceId: null, keyOwnerUserId: null, names: { workspace: 'Project', key: 'limits' },
    });
    assert.equal(raised.find((alert) => alert.budgetId === perKeyHere)!.subject.budgetWorkspaceId, OWNER);
    assert.equal(raised.find((alert) => alert.budgetId === perKey)!.subject.appliesVia, 'default');
    assert.equal(raised.find((alert) => alert.budgetId === org)!.windowStart, spendWindowStart('month', T0));
    assert.equal(ownAlert.detectedBy, 'replica-a');
  });



  it('counts a lifetime budget from its creation', async () => {
    const { h, evaluator, alerts } = await rig();
    const key = (await h.key()).keyId;
    spendOn(h, key, 9);
    const lifetime = await budget(h, { target: { kind: 'key', id: key }, window: 'total' }, 10, [50]);
    assert.equal((await evaluator.evaluate()).alerts, 0, '$9 before the budget existed is not its spend');
    spendOn(h, key, 5);
    await evaluator.evaluate();
    const [alert] = await alerts();
    assert.equal(alert?.budgetId, lifetime);
    assert.equal(alert?.spentNanoUsd, 5 * USD);
    assert.equal(alert?.windowStart, 0);
    assert.equal(alert?.windowEnd, null);
  });

});

describe('spend alerts: each threshold once', () => {
  it('adds nothing on a repeat pass, nor after a restart over the same store', async () => {
    const first = await rig();
    const key = (await first.h.key()).keyId;
    await budget(first.h, { target: { kind: 'key', id: key }, window: 'month' });
    await budget(first.h, { target: { kind: 'key', id: key }, window: 'total' });
    spendOn(first.h, key, 8);
    assert.equal((await first.evaluator.evaluate()).alerts, 2);
    const again = await first.evaluator.evaluate();
    assert.deepEqual(again, { candidates: 0, alerts: 0, complete: true }, 'what is marked is known, and the store is not asked again');
    // A restarted replica: its cache starts empty, and its first pass loads
    // every mark, the lifetime one included, so it asks the store about none.
    const restarted = await rig({ store: first.store }, first.h);
    assert.deepEqual(await restarted.evaluator.evaluate(), { candidates: 0, alerts: 0, complete: true });
    assert.equal((await first.alerts()).length, 2);
  });

  it('records a new crossing before lifetime groups it cannot vouch for, while their marks could not be loaded', async () => {
    const first = await rig();
    const [one, two] = [(await first.h.key()).keyId, (await first.h.key()).keyId];
    await budget(first.h, { target: { kind: 'each', member: 'key' }, window: 'total' }, 10, [50, 100]);
    spendOn(first.h, one, 11);
    spendOn(first.h, two, 11);
    assert.equal((await first.evaluator.evaluate()).alerts, 2);
    // Restarted, and the marks cannot be read: every lifetime group past 100 looks new.
    const asked: string[] = [];
    const store: SpendAlertStore = {
      ...first.store,
      marks: () => Promise.reject(new SpendAlertStoreUnavailableError('down')),
      recordCrossing: (draft: SpendAlertDraft) => {
        asked.push(draft.budgetId);
        return first.store.recordCrossing(draft);
      },
    };
    const restarted = await rig({ store }, first.h);
    const daily = await budget(first.h, { target: { kind: 'org' }, window: 'day' }, 100, [10]);
    const result = await restarted.evaluator.evaluate();
    assert.deepEqual([result.candidates, result.alerts], [3, 1]);
    assert.equal(asked[0], daily, 'the crossing at 10 goes before the two at 100 the store has already marked');
  });

  it('fires for a raised limit only once spend passes what was told of, never again after a credit, on a lowered one, and again in a new period', async () => {
    const { h, evaluator, alerts } = await rig();
    const key = (await h.key()).keyId;
    const day = await budget(h, { target: { kind: 'key', id: key }, window: 'day' });
    const limit = async (usd: number): Promise<void> => {
      h.now += 1_000;
      await budget(h, { budgetId: day as `bud_${string}`, target: { kind: 'key', id: key }, window: 'day' }, usd);
    };
    spendOn(h, key, 6);
    await evaluator.evaluate();
    // A credit, then the same spend again: 50% is already marked for today.
    h.ledger.settle({ settlementId: `evaluator-${++settlement}`, kind: 'adjustment', windows: ['day'], admittedAt: h.now, settledAt: h.now, scopes: [{ kind: 'key', id: key }], costNanoUsd: -4 * USD, pricing: 'none', reasonCode: 'refund' });
    spendOn(h, key, 4);
    await evaluator.evaluate();
    // Lowered to $8: $6 is 75%, past 75 for the first time.
    await limit(8);
    await evaluator.evaluate();
    h.now += 1_000;
    spendOn(h, key, 2);
    await evaluator.evaluate();
    // Raised to $16: $8 is half of it, which was told of already.
    await limit(16);
    assert.equal((await evaluator.evaluate()).alerts, 0);
    // $12 of $16 is spend no alert spoke of, and $16 uses the raised limit up.
    h.now += 1_000;
    spendOn(h, key, 4);
    await evaluator.evaluate();
    assert.equal((await evaluator.evaluate()).candidates, 0, 'what was told of is known, and the store is not asked again');
    h.now += 1_000;
    spendOn(h, key, 4);
    await evaluator.evaluate();
    // A new day re-arms every threshold.
    h.now += DAY;
    spendOn(h, key, 8);
    await evaluator.evaluate();
    const raised = await alerts();
    const today = spendWindowStart('day', T0);
    assert.deepEqual(raised.map((alert) => [alert.threshold, alert.crossed, alert.limitNanoUsd / USD, alert.windowStart]), [
      [50, [50], 10, today],
      [75, [75], 8, today],
      [100, [90, 100], 8, today],
      [75, [75], 16, today],
      [100, [90, 100], 16, today],
      [50, [50], 16, spendWindowStart('day', T0 + DAY)],
    ]);
  });
});

describe('spend alerts: the window that just ended', () => {
  const midnight = spendWindowStart('day', T0) + DAY;

  it('settles a crossing at the window\'s last seconds and a settlement that lands after it, for about an hour', async () => {
    const { h, evaluator, alerts } = await rig();
    const [late, later, changed] = [(await h.key()).keyId, (await h.key()).keyId, (await h.key()).keyId];
    const lateBudget = await budget(h, { target: { kind: 'key', id: late }, window: 'day' }, 10, [50, 100]);
    const laterBudget = await budget(h, { target: { kind: 'key', id: later }, window: 'day' }, 40, [50]);
    const changedBudget = await budget(h, { target: { kind: 'key', id: changed }, window: 'day' }, 10, [50]);
    h.now = midnight - 2_000;
    spendOn(h, late, 6);
    spendOn(h, changed, 6);
    await h.ledger.flush();
    // Past midnight, the live pass reads the new day; the settle-up reads the one that ended.
    h.now = midnight + 5_000;
    assert.equal((await evaluator.evaluate()).alerts, 0);
    // A budget redefined since midnight did not govern the window as it now reads.
    await budget(h, { budgetId: changedBudget as `bud_${string}`, target: { kind: 'key', id: changed }, window: 'day' }, 11, [50]);
    assert.equal((await evaluator.settleUp()).alerts, 1);
    // A stream admitted before midnight settles half an hour after it.
    h.now = midnight + 30 * 60_000;
    spendOn(h, late, 5, midnight - 1_000);
    await h.ledger.flush();
    assert.equal((await evaluator.settleUp()).alerts, 1);
    // Past the settling hour, the window is left alone.
    h.now = midnight + SETTLE_UP_MS + 1_000;
    spendOn(h, later, 25, midnight - 1_000);
    await h.ledger.flush();
    assert.deepEqual(await evaluator.settleUp(), { candidates: 0, alerts: 0, complete: true });
    const raised = await alerts();
    assert.deepEqual(raised.map((alert) => [alert.budgetId, alert.threshold, alert.windowStart, alert.windowEnd]), [
      [lateBudget, 50, midnight - DAY, midnight],
      [lateBudget, 100, midnight - DAY, midnight],
    ]);
    assert.equal(raised[1]!.observedAt, midnight + 30 * 60_000);
    assert.ok(!raised.some((alert) => alert.budgetId === laterBudget), 'spend that lands past the settling hour raises nothing');
  });

  it('reads an ended window from before it began, for a spend store whose clock is behind this replica\'s', async () => {
    // Spend admitted as the day began, which a store clock behind this replica's stamped a minute before it.
    const { h, evaluator, alerts } = await rig({
      spend: (harness) => ({
        changedSince: async (cursor, windows) => {
          const read = await harness.spend.changedSince(cursor, windows);
          return { ...read, counters: read.counters.filter((counter) => counter.scope.kind !== 'key' || cursor === undefined || cursor <= midnight - DAY - 60_000) };
        },
      }),
    });
    const key = (await h.key()).keyId;
    const day = await budget(h, { target: { kind: 'key', id: key }, window: 'day' }, 10, [50]);
    spendOn(h, key, 6, midnight - DAY + 30_000);
    await h.ledger.flush();
    h.now = midnight + 5_000;
    assert.equal((await evaluator.settleUp()).alerts, 1);
    assert.deepEqual((await alerts()).map((alert) => alert.budgetId), [day]);
  });

  /**
   * A spend store whose keys' counters are not there until `committed`, as a
   * write stamped before a read that commits after it, and that reads its
   * clock `slowMs` after its rows.
   */
  function lateCommit(state: { committed: boolean; slowMs: number }): (h: LimitsHarness) => Pick<SpendStore, 'changedSince'> {
    return (harness) => ({
      changedSince: async (cursor, windows) => {
        const read = await harness.spend.changedSince(cursor, windows);
        harness.now += state.slowMs;
        return { counters: state.committed ? read.counters : read.counters.filter((counter) => counter.scope.kind !== 'key'), cursor: read.cursor + state.slowMs };
      },
    });
  }

  async function lateSpend(h: LimitsHarness): Promise<string> {
    const key = (await h.key()).keyId;
    const day = await budget(h, { target: { kind: 'key', id: key }, window: 'day' }, 10, [50]);
    h.now = midnight + 10 * 60_000;
    spendOn(h, key, 6, midnight - 1_000);
    await h.ledger.flush();
    return day;
  }



  it('reads an ended window whole once more before it is left alone, for a write that committed after a read had passed it', async () => {
    const late = { committed: false, slowMs: 0 };
    const { h, evaluator, alerts } = await rig({ spend: lateCommit(late) });
    const day = await lateSpend(h);
    // Read well after the stamp, while the write has still not committed.
    h.now += 30_000;
    assert.equal((await evaluator.settleUp()).alerts, 0, 'not committed yet');
    late.committed = true;
    h.now += 60_000;
    assert.equal((await evaluator.settleUp()).alerts, 0, 'committed, but stamped before where this read began');
    h.now = midnight + SETTLE_UP_MS - 5 * 60_000;
    assert.equal((await evaluator.settleUp()).alerts, 1, 'the last whole read finds it');
    h.now += 15_000;
    assert.deepEqual(await evaluator.settleUp(), { candidates: 0, alerts: 0, complete: true }, 'and reads incrementally after it');
    assert.deepEqual((await alerts()).map((alert) => alert.budgetId), [day]);
  });



  it('asks the store nothing about the ended window\'s marked groups after a restart', async () => {
    const first = await rig();
    const key = (await first.h.key()).keyId;
    await budget(first.h, { target: { kind: 'key', id: key }, window: 'day' }, 10, [50]);
    first.h.now = midnight - 2_000;
    spendOn(first.h, key, 6);
    await first.h.ledger.flush();
    assert.equal((await first.evaluator.evaluate()).alerts, 1);
    // Restarted within the settling hour: its first pass loads the day that ended with the day that began.
    first.h.now = midnight + 60_000;
    const asked: string[] = [];
    const store: SpendAlertStore = {
      ...first.store,
      recordCrossing: (draft: SpendAlertDraft) => {
        asked.push(draft.budgetId);
        return first.store.recordCrossing(draft);
      },
    };
    const restarted = await rig({ store }, first.h);
    await restarted.evaluator.evaluate();
    assert.deepEqual(await restarted.evaluator.settleUp(), { candidates: 0, alerts: 0, complete: true });
    assert.deepEqual(asked, []);
  });

  it('never judges a window that ended before the alert store existed', async () => {
    const h = await limitsHarness();
    const key = (await h.key()).keyId;
    await budget(h, { target: { kind: 'key', id: key }, window: 'day' }, 10, [50]);
    h.now = midnight - 2_000;
    spendOn(h, key, 6);
    await h.ledger.flush();
    // Installed after the boundary: an upgrade says nothing about yesterday.
    h.now = midnight + 60_000;
    const { evaluator, alerts } = await rig({}, h);
    assert.equal((await evaluator.settleUp()).alerts, 0);
    assert.equal((await alerts()).length, 0);
  });
});

describe('spend alerts: when evaluation cannot go on', () => {
  it('pauses while the ledger cannot vouch for its counters, and says so once', async () => {
    const h = await limitsHarness();
    let failed = true;
    const ledger = { ...h.ledger, spent: h.ledger.spent, health: () => (failed ? { ...h.ledger.health(), state: 'failed' as const } : h.ledger.health()) };
    const { evaluator, warnings, alerts } = await rig({ ledger }, h);
    const key = (await h.key()).keyId;
    await budget(h, { target: { kind: 'key', id: key }, window: 'month' }, 10, [50]);
    spendOn(h, key, 6);
    assert.equal((await evaluator.evaluate()).skipped, 'ledger_failed');
    assert.equal((await evaluator.evaluate()).skipped, 'ledger_failed');
    assert.equal(warnings.filter((line) => line.includes('cannot vouch')).length, 1);
    failed = false;
    assert.equal((await evaluator.evaluate()).alerts, 1);
    assert.ok(warnings.some((line) => line.includes('recovered')));
    assert.equal((await alerts()).length, 1);
  });

  it('warns once while the store is down and records the crossing once it is back', async () => {
    const h = await limitsHarness();
    const inner = createInMemorySpendAlertStore({ now: () => h.now });
    let down = true;
    const store: SpendAlertStore = { ...inner, recordCrossing: (draft) => (down ? Promise.reject(new SpendAlertStoreUnavailableError('the alert store is down')) : inner.recordCrossing(draft)) };
    const { evaluator, warnings } = await rig({ store }, h);
    const key = (await h.key()).keyId;
    await budget(h, { target: { kind: 'key', id: key }, window: 'month' }, 10, [50]);
    await budget(h, { target: { kind: 'org' }, window: 'month' }, 10, [50]);
    spendOn(h, key, 6);
    const first = await evaluator.evaluate();
    assert.equal(first.complete, false);
    await evaluator.evaluate();
    assert.equal(warnings.filter((line) => line.includes('could not be written')).length, 1, 'an unreachable store ends the pass and is warned once');
    down = false;
    assert.equal((await evaluator.evaluate()).alerts, 2);
    assert.ok(warnings.some((line) => line.includes('written again')));
  });

  it('skips a group another replica holds, and sets aside one the store refuses until its window ends', async () => {
    const h = await limitsHarness();
    const inner = createInMemorySpendAlertStore({ now: () => h.now });
    const locked = new Set<string>();
    const refused = new Set<string>();
    const asked: string[] = [];
    const store: SpendAlertStore = {
      ...inner,
      recordCrossing: (draft) => {
        asked.push(draft.budgetId);
        if (locked.has(draft.budgetId)) return Promise.reject(Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }));
        if (refused.has(draft.budgetId)) return Promise.reject(new TypeError('subject.names.key must be null or a well-formed string'));
        return inner.recordCrossing(draft);
      },
    };
    const { evaluator, warnings, alerts } = await rig({ store }, h);
    const [a, b, c] = [(await h.key()).keyId, (await h.key()).keyId, (await h.key()).keyId];
    const held = await budget(h, { target: { kind: 'key', id: a }, window: 'month' }, 10, [50]);
    const bad = await budget(h, { target: { kind: 'key', id: b }, window: 'month' }, 10, [50]);
    const fine = await budget(h, { target: { kind: 'key', id: c }, window: 'month' }, 10, [50]);
    locked.add(held);
    refused.add(bad);
    for (const key of [a, b, c]) spendOn(h, key, 6);
    const pass = await evaluator.evaluate();
    assert.equal(pass.alerts, 1);
    assert.equal(pass.complete, false);
    assert.deepEqual((await alerts()).map((alert) => alert.budgetId), [fine]);
    assert.ok(warnings.some((line) => line.includes(`budget ${bad}`) && line.includes('until its window ends')));
    locked.delete(held);
    refused.delete(bad);
    asked.length = 0;
    await evaluator.evaluate();
    assert.deepEqual(asked, [held], 'the refused group is not asked again this window');
    h.now = spendWindowStart('month', T0) + 32 * DAY;
    spendOn(h, b, 6);
    await evaluator.evaluate();
    assert.ok(asked.includes(bad), 'a new window takes it up again');
  });


});
