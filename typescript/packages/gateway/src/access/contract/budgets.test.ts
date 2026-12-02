import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  MAX_BUDGET_LIMIT_NANO_USD,
  budgetTargetKind,
  exceedsBudgetCeiling,
  formatUsdAmount,
  isNanoUsd,
  modelOfScopeId,
  modelScopeId,
  parseUsdAmount,
  windowStart,
} from './budgets.js';


describe('budget targets', () => {
  it('names targets by kind, a per-key default by whether a workspace confines it', () => {
    assert.equal(budgetTargetKind({ kind: 'org' }), 'org');
    assert.equal(budgetTargetKind({ kind: 'workspace', id: 'ws_default' }), 'workspace');
    assert.equal(budgetTargetKind({ kind: 'each', member: 'key' }), 'each:key');
    assert.equal(budgetTargetKind({ kind: 'each', member: 'key', within: { kind: 'workspace', id: 'ws_default' } }), 'each:key@workspace');
    assert.equal(budgetTargetKind({ kind: 'user', id: 'usr_dana' }), 'user');
    assert.equal(budgetTargetKind({ kind: 'user', id: 'usr_dana', within: { kind: 'workspace', id: 'ws_default' } }), 'user@workspace');
    assert.equal(budgetTargetKind({ kind: 'model', id: 'acme/lark-2' }), 'model');
    assert.equal(budgetTargetKind({ kind: 'model', id: 'acme/lark-2', within: { kind: 'workspace', id: 'ws_default' } }), 'model@workspace');
  });

  it('reads a model\'s spend back from its scope id: the first colon ends the workspace, or the org\'s', () => {
    assert.equal(modelScopeId('ws_default', 'acme/lark-2:preview'), 'ws_default:acme/lark-2:preview');
    assert.deepEqual(modelOfScopeId('ws_default:acme/lark-2:preview'), { workspaceId: 'ws_default', publicModelId: 'acme/lark-2:preview' });
    assert.deepEqual(modelOfScopeId('org_default:acme/lark-2'), { workspaceId: null, publicModelId: 'acme/lark-2' });
    for (const id of ['acme/lark-2', ':acme/lark-2', 'ws_default:']) assert.equal(modelOfScopeId(id), undefined, id);
  });

});

describe('budget ceilings', () => {
  it('apply to every write, and a delete is an unlimited budget', () => {
    assert.equal(exceedsBudgetCeiling({ limitNanoUsd: 50 }, 100), false);
    assert.equal(exceedsBudgetCeiling({ limitNanoUsd: 101 }, 100), true);
    assert.equal(exceedsBudgetCeiling(null, 100), true);
    assert.equal(exceedsBudgetCeiling(null, null), false);
  });
});


describe('money', () => {
  it('parses decimal USD into exact nano-USD', () => {
    assert.equal(parseUsdAmount('0'), 0);
    assert.equal(parseUsdAmount('50'), 50_000_000_000);
    assert.equal(parseUsdAmount('0.000000001'), 1);
    assert.equal(parseUsdAmount('0.0375'), 37_500_000);
    assert.equal(parseUsdAmount('1000000'), MAX_BUDGET_LIMIT_NANO_USD);
    for (const bad of ['', '-1', '1.', '.5', '01', '1e3', '0.0000000001', '1,00', ' 1']) assert.equal(parseUsdAmount(bad), undefined, bad);
  });

  it('formats without ever rounding up', () => {
    assert.equal(formatUsdAmount(50_021_400_000), '50.021400');
    assert.equal(formatUsdAmount(999_999_999), '0.999999');
    assert.equal(formatUsdAmount(1, 9), '0.000000001');
    assert.equal(formatUsdAmount(7_000_000_000, 0), '7');
    assert.throws(() => formatUsdAmount(-1), RangeError);
    assert.equal(isNanoUsd(0.5), false);
    assert.equal(isNanoUsd(Number.MAX_SAFE_INTEGER + 1), false);
  });

});

describe('windows', () => {
  const at = Date.UTC(2026, 8, 30, 23, 59, 59, 999); // Wednesday 30 September 2026

  it('uses UTC calendar boundaries, with ISO weeks from Monday', () => {
    assert.equal(windowStart('day', at), Date.UTC(2026, 8, 30));
    assert.equal(windowStart('week', at), Date.UTC(2026, 8, 28));
    assert.equal(windowStart('month', at), Date.UTC(2026, 8, 1));
    assert.equal(windowStart('total', at), 0);
    assert.equal(windowStart('week', Date.UTC(2026, 8, 27, 12)), Date.UTC(2026, 8, 21), 'a Sunday belongs to the week that began on Monday');
    assert.equal(windowStart('week', Date.UTC(2026, 8, 28)), Date.UTC(2026, 8, 28), 'Monday midnight starts a week');
  });
});
