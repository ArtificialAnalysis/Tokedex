// The spend-alert plane's background work: nothing runs until `start()`, then
// alerts are raised and delivered on their own timers, which `close()` stops;
// and the hourly prune drops old alerts, the marks of windows long over, and
// the lifetime marks of budgets that no longer exist, keeping the rest.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { createInMemorySpendAlertStore } from '@tokedex/ports';
import { MASTER } from '../access.fixtures.js';
import { ADMIN_USER, PLANE_ENV, PROJECT_WORKSPACE, accessHarness, signIn, type AccessHarness } from '../control-plane.fixtures.js';
import type { BudgetTarget, BudgetWindow } from '../contract/index.js';
import { slackHookUrl, startSlackMock } from './alerts.fixtures.js';

const USD = 1_000_000_000;

function budget(h: AccessHarness, target: BudgetTarget, window: BudgetWindow, thresholds: readonly number[] = [50]): Promise<string> {
  return h.runtime.service.mutate(MASTER, {
    action: 'budget.create',
    resource: { type: 'budget', id: 'bud_pending' },
    plan: (tx) => tx.budgets.put({ target, window, limitNanoUsd: 10 * USD, unknownPrice: 'block', alertThresholds: thresholds, note: null }, { policy: true }),
  });
}

let settled = 0;
function spend(h: AccessHarness, usd: number): void {
  h.runtime.limits.ledger.settle({
    settlementId: `plane-${++settled}`, kind: 'attempt', admittedAt: h.now, settledAt: h.now,
    scopes: [{ kind: 'workspace', id: PROJECT_WORKSPACE }, { kind: 'org', id: 'org_default' }], costNanoUsd: Math.round(usd * USD), pricing: 'priced',
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('spend alerts: the plane', () => {
  it('runs nothing until started, then raises and delivers on its own timers, until closed', async () => {
    const slack = startSlackMock();
    const store = createInMemorySpendAlertStore();
    const h = await accessHarness({
      alertStore: store,
      planeEnv: { ...PLANE_ENV, TOKEDEX_SPEND_ALERTS_EVALUATE_INTERVAL_MS: '1000', TOKEDEX_SPEND_ALERTS_DELIVERY_INTERVAL_MS: '1000' },
      alerts: { slackDispatcher: slack.dispatcher },
    });
    try {
      const page = await signIn(h, ADMIN_USER);
      const created = await h.request('/control/v1/alert-channels', { method: 'POST', headers: page, body: JSON.stringify({ kind: 'slack', name: 'Ops', url: slackHookUrl() }) });
      assert.equal(created.status, 201, await created.text());
      await budget(h, { kind: 'org' }, 'month', [50, 90]);
      spend(h, 6);
      await sleep(1_300);
      assert.equal((await store.listAlerts({ readerId: 'master', unreadHorizonMs: 0, limit: 10 })).alerts.length, 0, 'a composed plane starts no timer');
      h.plane.alerts.start();
      const deadline = Date.now() + 5_000;
      while (slack.received.length === 0 && Date.now() < deadline) await sleep(25);
      assert.equal(slack.received.length, 1, 'raised and delivered with no one asking');
      await h.plane.alerts.close();
      spend(h, 4);
      await sleep(1_300);
      assert.equal((await store.listAlerts({ readerId: 'master', unreadHorizonMs: 0, limit: 10 })).alerts.length, 1, 'closed, it raises nothing more');
    } finally {
      await h.close();
      await slack.close();
    }
  });

});
