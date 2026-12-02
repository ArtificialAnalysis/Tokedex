// Money bounds over the assembled root: a workspace admin never lifts the
// org's per-key default budget by writing a larger one of the workspace's
// own, a workspace viewer reads that workspace's cost, budget and caps as
// any read-only teammate does, without writing any of them, and taking a
// workspace's per-key default away is reviewed against the org's that takes
// over from it.

import assert from 'node:assert/strict';
import { afterAll, afterEach, beforeAll, beforeEach, describe, it } from 'vitest';
import type { AccessHarness } from '../control-plane.fixtures.js';
import {
  DAN,
  servedModel,
  TARIQ,
  as,
  infer,
  mint,
  ok,
  priceEveryCall,
  refusal,
  reviewThenApply,
  setUpNorthwind,
  workspacesHarness,
  type Api,
  type Body,
  type Northwind,
} from './workspaces.fixtures.js';

describe('workspaces money bounds', () => {
  const { model } = servedModel();
  let harness: AccessHarness;
  let nw: Northwind;
  let tariq: Api;

  beforeAll(async () => {
    harness = await workspacesHarness();
    await priceEveryCall(harness);
    nw = await setUpNorthwind(harness);
    tariq = await as(harness, TARIQ);
  });

  afterAll(async () => {
    await harness.close();
  });

  it('a workspace\'s rules never lift the org\'s per-key default: its own default is capped by the org\'s in the same window', async () => {
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/policy${query}`, { keyBudgetDefault: { window: 'day', limit: '2.00' }, ...extra }));
    const key = await mint(nw.priya, { name: 'support-bot', owner: { kind: 'service', workspaceId: nw.support } });
    assert.deepEqual([(await infer(harness, key.token, model)).status, (await infer(harness, key.token, model)).status], [200, 402], 'the org\'s $2 a day binds every key');

    const raised = await refusal(await tariq.put(`/control/v1/workspaces/${nw.support}/rules`, { keyBudgetDefault: { window: 'day', limit: '100000' } }));
    assert.deepEqual([raised.status, raised.code, (raised.body['error'] as Body)['param']], [403, 'budget_ceiling_exceeded', 'keyBudgetDefault']);
    assert.equal((await refusal(await tariq.put(`/control/v1/workspaces/${nw.support}/rules?dryRun=true`, { keyBudgetDefault: { window: 'day', limit: '3.00' } }))).code, 'budget_ceiling_exceeded', 'not even a dry run of a raise');
    assert.equal((await infer(harness, key.token, model)).status, 402, 'still bound');

    // Lowering it is the workspace's to do, and reads as the reduction it is.
    const { review } = await reviewThenApply((query, extra) => tariq.put(`/control/v1/workspaces/${nw.support}/rules${query}`, { keyBudgetDefault: { window: 'day', limit: '1.00' }, ...extra }));
    assert.deepEqual((review['budgetsLowered'] as Body[]).map((entry) => [entry['path'], (entry['before'] as Body)['limit'], (entry['after'] as Body)['limit']]), [['workspaces.support.keyBudgetDefault', '2.00', '1.00']]);

    // The org may give one workspace more than its default, and the review says it widens.
    const search = await ok(await nw.priya.put(`/control/v1/workspaces/${nw.search}/guardrail?dryRun=true`, { keyBudgetDefault: { window: 'day', limit: '50.00' } }));
    const shown = search['review'] as Body;
    assert.deepEqual([(shown['budgetsLowered'] as Body[]).length, (shown['widening'] as Body[]).map((entry) => [entry['path'], entry['reason']])], [0, [['workspaces.search.keyBudgetDefault', 'budget raised']]]);
  });

  it('a workspace viewer who works elsewhere too reads that workspace\'s cost, budget and caps, read-only', async () => {
    const acme = String((await ok(await nw.priya.post('/control/v1/workspaces', { name: 'Acme', purpose: 'project' }), 201))['id']);
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/workspaces/${acme}/guardrail${query}`, { guardrail: { keyBudgetMax: { window: 'month', limit: '50.00' } }, budget: { window: 'month', limit: '500.00' }, ...extra }));
    await ok(await nw.priya.put(`/control/v1/users/${DAN}/role-assignments`, {
      assignments: [{ role: 'member' }, { role: 'workspace_developer', scope: { workspaceId: nw.search } }, { role: 'workspace_viewer', scope: { workspaceId: acme } }],
    }));
    const key = await mint(nw.priya, { name: 'acme-app', owner: { kind: 'service', workspaceId: acme } });
    assert.equal((await infer(harness, key.token, model)).status, 200);
    const dan = await as(harness, DAN);

    const viewed = await ok(await dan.get(`/control/v1/workspaces/${acme}`));
    assert.equal('billing' in viewed, false);
    assert.deepEqual(viewed['budget'], { window: 'month', limit: '500.00' }, 'the budget\'s size');
    assert.deepEqual((viewed['guardrail'] as Body)['keyBudgetMax'], { window: 'month', limit: '50.00' }, 'the key budget cap');
    assert.deepEqual(((viewed['effective'] as Body)['keyBudgetMax'] as Body[]).map((cap) => cap['value']), [{ window: 'month', limit: '50.00' }], 'and the effective policy');
    assert.deepEqual(viewed['access'], { manage: false, editRules: false, editBindings: false, mintKeys: false, readSpend: true, readWorkspaceSpend: true, mintOwnKeys: false, readKeys: true, readPeople: false, invite: false });
    assert.deepEqual(viewed['spend'], { spent: '2.00', calls: 1, limit: '500.00', percent: 0 });
    const report = await ok(await dan.get(`/control/v1/workspaces/${acme}/spend-report`));
    assert.deepEqual([(report['total'] as Body)['costUsd'], (report['data'] as Body[]).map((row) => row['name'])], ['2.000000', ['acme-app']]);
    const budgets = (await ok(await dan.get(`/control/v1/budgets?targetKind=workspace&targetId=${acme}`)))['data'] as Body[];
    assert.deepEqual(budgets.map((budget) => (budget['limit'] as Body)['amount']), ['500.000000']);

    assert.equal((await dan.put(`/control/v1/workspaces/${acme}/guardrail`, { budget: { window: 'month', limit: '900.00' } })).status, 403, 'read-only');
    assert.equal((await dan.post('/control/v1/inference-keys', { name: 'x', allowedModels: null, owner: { kind: 'service', workspaceId: acme } })).status, 403);
  });
});

// A workspace's per-key default set by the org replaces the org's for its
// keys in that window, so removing it, or moving it to another window, hands
// them the org's there: a narrowing whenever the org's is the lower.
describe('workspaces money bounds: removing a workspace\'s per-key default', () => {
  const { model } = servedModel();
  const PATH = 'workspaces.search.keyBudgetDefault';
  let harness: AccessHarness;
  let nw: Northwind;
  let guardrail: string;

  /** Each per-key default binding `/v1/limits` shows the key, as [window, limit]. */
  async function keyDefaults(token: string): Promise<readonly (readonly [unknown, unknown])[]> {
    const view = await ok(await harness.request('/v1/limits', { headers: { authorization: `Bearer ${token}` } }));
    return (view['budgets'] as Body[])
      .filter((budget) => budget['scope'] === 'key' && budget['applies_via'] === 'default')
      .map((budget) => [budget['window'], budget['limit_usd']] as const)
      .sort((left, right) => String(left[0]).localeCompare(String(right[0])));
  }

  async function reviewOf(path: string, body: Body): Promise<Body> {
    return (await ok(await nw.priya.put(`${path}?dryRun=true`, body)))['review'] as Body;
  }

  beforeEach(async () => {
    harness = await workspacesHarness();
    await priceEveryCall(harness);
    nw = await setUpNorthwind(harness);
    guardrail = `/control/v1/workspaces/${nw.search}/guardrail`;
  });

  afterEach(async () => {
    await harness.close();
  });

  it('is a reduction to acknowledge when the org\'s default in that window is lower', async () => {
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/policy${query}`, { keyBudgetDefault: { window: 'month', limit: '10.00' }, ...extra }));
    await reviewThenApply((query, extra) => nw.priya.put(`${guardrail}${query}`, { keyBudgetDefault: { window: 'month', limit: '100.00' }, ...extra }));
    const key = await mint(nw.priya, { name: 'search-prod', owner: { kind: 'service', workspaceId: nw.search } });
    assert.deepEqual(await keyDefaults(key.token), [['month', '100.000000']], 'Search\'s own default replaces the org\'s');
    // $12 this month: inside Search's $100, past the org's $10.
    for (let call = 0; call < 6; call += 1) assert.equal((await infer(harness, key.token, model)).status, 200);

    const removal = { keyBudgetDefault: null };
    const review = await reviewOf(guardrail, removal);
    assert.deepEqual(review['budgetsLowered'], [{ path: PATH, before: { window: 'month', limit: '100.00' }, after: { window: 'month', limit: '10.00' } }]);
    assert.deepEqual([review['widening'], review['requiresAcknowledgment']], [[], true]);
    assert.equal((await reviewOf(`/control/v1/workspaces/${nw.search}/rules`, removal))['requiresAcknowledgment'], true, 'through the rules route too');
    const bare = await refusal(await nw.priya.put(guardrail, removal));
    assert.deepEqual([bare.status, bare.code], [409, 'review_required']);
    assert.deepEqual(await keyDefaults(key.token), [['month', '100.000000']], 'nothing was written');

    await ok(await nw.priya.put(guardrail, { ...removal, acknowledge: review['digest'] }));
    assert.deepEqual(await keyDefaults(key.token), [['month', '10.000000']]);
    assert.equal((await infer(harness, key.token, model)).status, 402, 'the key, past the org\'s $10, stops');
  });

  it('is a widening that needs no acknowledgement when the org has no default in that window', async () => {
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/policy${query}`, { keyBudgetDefault: { window: 'day', limit: '50.00' }, ...extra }));
    await reviewThenApply((query, extra) => nw.priya.put(`${guardrail}${query}`, { keyBudgetDefault: { window: 'month', limit: '100.00' }, ...extra }));
    const key = await mint(nw.priya, { name: 'search-prod', owner: { kind: 'service', workspaceId: nw.search } });
    assert.deepEqual(await keyDefaults(key.token), [['day', '50.000000'], ['month', '100.000000']]);

    const review = await reviewOf(guardrail, { keyBudgetDefault: null });
    assert.deepEqual([review['budgetsLowered'], review['requiresAcknowledgment']], [[], false]);
    assert.deepEqual(review['widening'], [{ path: PATH, reason: 'budget removed', before: { window: 'month', limit: '100.00' }, after: null }]);
    await ok(await nw.priya.put(guardrail, { keyBudgetDefault: null }));
    assert.deepEqual(await keyDefaults(key.token), [['day', '50.000000']], 'only the month binding went');
  });

  it('lists both windows when it moves to another window', async () => {
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/policy${query}`, { keyBudgetDefault: { window: 'month', limit: '10.00' }, ...extra }));
    await reviewThenApply((query, extra) => nw.priya.put(`${guardrail}${query}`, { keyBudgetDefault: { window: 'month', limit: '100.00' }, ...extra }));

    const moved = { keyBudgetDefault: { window: 'day', limit: '50.00' } };
    const review = await reviewOf(guardrail, moved);
    assert.deepEqual(review['budgetsLowered'], [
      { path: PATH, before: { window: 'month', limit: '100.00' }, after: { window: 'month', limit: '10.00' } },
      { path: PATH, before: null, after: { window: 'day', limit: '50.00' } },
    ]);
    assert.deepEqual([review['widening'], review['requiresAcknowledgment']], [[], true]);
    assert.equal((await refusal(await nw.priya.put(guardrail, moved))).code, 'review_required');
  });
});
