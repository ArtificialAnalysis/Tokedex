// What the workspaces policy does to `/v1`: the org, guardrail,
// rules and key model layers, a paused workspace, a viewer's personal keys, a
// contractor's last day, a disabled person next to a workspace key, stacked
// org → workspace → key budgets whose amounts a refusal never names, and
// attribution of every call to its workspace and person.

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'vitest';
import { MASTER_AUTH, type AccessHarness } from '../control-plane.fixtures.js';
import {
  DAN,
  DAY_MS,
  FRANK,
  GRACE,
  otherModel,
  servedModel,
  TARIQ,
  as,
  infer,
  mint,
  ok,
  priceEveryCall,
  reviewThenApply,
  setUpNorthwind,
  workspacesHarness,
  type Body,
  type Northwind,
} from './workspaces.fixtures.js';

type Directory = Record<'keys' | 'users' | 'workspaces', Record<string, { readonly name: string | null } | undefined>>;

describe('workspaces on /v1', () => {
  let harness: AccessHarness;
  let nw: Northwind;
  const served = servedModel().model;
  const other = otherModel();

  beforeEach(async () => {
    harness = await workspacesHarness({ record: true });
    nw = await setUpNorthwind(harness);
    await priceEveryCall(harness);
  });

  afterEach(async () => {
    await harness.close();
  });

  it('conjunctive layers: org, guardrail, rules and key each narrow what a key may call', async () => {
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/policy${query}`, { policy: { models: [served, other] }, ...extra }));
    const key = await mint(nw.priya, { name: 'sandbox-app', owner: { kind: 'service', workspaceId: nw.sandbox } });
    assert.equal((await infer(harness, key.token, other)).status, 200, 'the org allows both');
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/workspaces/${nw.sandbox}/guardrail${query}`, { guardrail: { models: [served] }, ...extra }));
    assert.equal((await infer(harness, key.token, other)).status, 403, 'the guardrail narrows it at once, after acknowledgement');
    assert.equal((await infer(harness, key.token, served)).status, 200);
    const pinned = await mint(nw.priya, { name: 'pinned', owner: { kind: 'service', workspaceId: nw.search }, allowedModels: [other] });
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/workspaces/${nw.search}/rules${query}`, { rules: { models: [served] }, ...extra }));
    assert.equal((await infer(harness, pinned.token, other)).status, 403, 'the workspace\'s own rules narrow its keys');
  });

  it('paused workspace refuses every key with key_suspended, mutates no key record, and resume restores access', async () => {
    const key = await mint(nw.priya, { name: 'support-app', owner: { kind: 'service', workspaceId: nw.support } });
    assert.equal((await infer(harness, key.token, served)).status, 200);
    const before = harness.runtime.service.model().records.get(key.id);
    await reviewThenApply((query, extra) => nw.priya.post(`/control/v1/workspaces/${nw.support}/pause${query}`, { reason: 'security review', ...extra }));
    const paused = await infer(harness, key.token, served);
    assert.equal(paused.status, 403);
    assert.match(JSON.stringify(paused.body), /key_suspended/);
    assert.doesNotMatch(JSON.stringify(paused.body), /Support|security review/, 'the refusal names no workspace and no reason');
    assert.deepEqual(harness.runtime.service.model().records.get(key.id), before, 'no key record changed');
    await ok(await nw.priya.post(`/control/v1/workspaces/${nw.support}/resume`, {}));
    assert.equal((await infer(harness, key.token, served)).status, 200);
  });


  it('membership accessEndsAt clamps personal key expiry, and the key stops with the access', async () => {
    const ends = harness.now + 30 * DAY_MS;
    await ok(await nw.priya.put(`/control/v1/users/${DAN}/role-assignments`, { assignments: [{ role: 'workspace_developer', scope: { workspaceId: nw.search }, expiresAt: new Date(ends).toISOString() }] }));
    const dan = await as(harness, DAN);
    const own = await mint(dan, { name: 'contract', owner: { kind: 'personal', userId: DAN, workspaceId: nw.search }, expiresIn: '90d' });
    assert.equal(own.body['expiresAt'], new Date(ends).toISOString());
    assert.deepEqual((own.body['adjustments'] as Body[]).map((adjustment) => adjustment['field']), ['expiresAt']);
    assert.equal((await infer(harness, own.token, served)).status, 200);
    harness.now = ends + 1;
    const ended = await infer(harness, own.token, served);
    assert.equal(ended.status, 403);
    assert.match(JSON.stringify(ended.body), /key_expired/);
  });


  it('stacked org → workspace → key budgets each block independently, and a refusal names none of their amounts', async () => {
    const key = await mint(nw.priya, { name: 'bot', owner: { kind: 'service', workspaceId: nw.support } });
    // $1 a month in Support: the first $2 call is admitted (check, then settle), the second is not.
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/workspaces/${nw.support}/guardrail${query}`, { budget: { window: 'month', limit: '1.00' }, ...extra }));
    assert.equal((await infer(harness, key.token, served)).status, 200);
    const refused = await infer(harness, key.token, served);
    assert.equal(refused.status, 402);
    const text = JSON.stringify(refused.body);
    assert.match(text, /budget_exceeded/);
    assert.match(text, /"workspace"/, 'the scope kind is named');
    assert.doesNotMatch(text, /limit_usd|spent_usd|1\.00/, 'a workspace\'s amounts are redacted');

    // The per-key default in Search, then the org's own budget, each bind alone.
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/workspaces/${nw.search}/guardrail${query}`, { keyBudgetDefault: { window: 'month', limit: '1.00' }, ...extra }));
    const searchKey = await mint(nw.priya, { name: 'search-bot', owner: { kind: 'service', workspaceId: nw.search } });
    assert.equal((await infer(harness, searchKey.token, served)).status, 200);
    assert.equal((await infer(harness, searchKey.token, served)).status, 402, 'the per-key default binds');
    const other = await mint(nw.priya, { name: 'search-bot-2', owner: { kind: 'service', workspaceId: nw.search } });
    assert.equal((await infer(harness, other.token, served)).status, 200, 'a default binds each key on its own');
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/policy${query}`, { budget: { window: 'month', limit: '5.00' }, ...extra }));
    const sandbox = await mint(nw.priya, { name: 'sandbox', owner: { kind: 'service', workspaceId: nw.sandbox } });
    const org = await infer(harness, sandbox.token, served);
    assert.equal(org.status, 402, 'the org budget, already spent elsewhere, binds a workspace with none of its own');
    assert.match(JSON.stringify(org.body), /"org"/);
  });

  it('a workspace admin\'s own per-key default binds beside the org\'s and never lifts it; the org\'s replaces it', async () => {
    // Every key gets $6 a day from the org. Tariq runs Support only; his
    // rules set Support's first per-key default below it, which the route
    // allows (it may not raise what Support's keys have).
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/policy${query}`, { keyBudgetDefault: { window: 'day', limit: '6.00' }, ...extra }));
    const tariq = await as(harness, TARIQ);
    await reviewThenApply((query, extra) => tariq.put(`/control/v1/workspaces/${nw.support}/rules${query}`, { keyBudgetDefault: { window: 'day', limit: '4.00' }, ...extra }));
    // The org then lowers every key to $2 a day: one $2 call. Support's $4,
    // a delegate's, binds beside it and does not lift it for Support.
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/policy${query}`, { keyBudgetDefault: { window: 'day', limit: '2.00' }, ...extra }));
    const key = await mint(nw.priya, { name: 'support-bot', owner: { kind: 'service', workspaceId: nw.support } });
    assert.deepEqual([(await infer(harness, key.token, served)).status, (await infer(harness, key.token, served)).status], [200, 402], 'the org\'s $2 still binds Support\'s keys');
    // The org's own default for Search replaces the org-wide one there.
    await reviewThenApply((query, extra) => nw.priya.put(`/control/v1/workspaces/${nw.search}/guardrail${query}`, { keyBudgetDefault: { window: 'day', limit: '6.00' }, ...extra }));
    const searchKey = await mint(nw.priya, { name: 'search-bot', owner: { kind: 'service', workspaceId: nw.search } });
    const statuses: number[] = [];
    for (let call = 0; call < 4; call += 1) statuses.push((await infer(harness, searchKey.token, served)).status);
    assert.deepEqual(statuses, [200, 200, 200, 402]);
  });


  it('observability-directory-names-what-the-reader-reads: a workspace viewer sees its workspace named, never people it cannot read', async () => {
    const acme = String((await ok(await nw.priya.post('/control/v1/workspaces', { name: 'Acme', purpose: 'project' }), 201))['id']);
    await ok(await nw.priya.put(`/control/v1/users/${GRACE}/role-assignments`, { assignments: [{ role: 'member' }, { role: 'workspace_developer', scope: { workspaceId: acme } }] }));
    await ok(await nw.priya.put(`/control/v1/users/${FRANK}/role-assignments`, { assignments: [{ role: 'workspace_viewer', scope: { workspaceId: acme } }] }));
    const grace = await as(harness, GRACE);
    const key = await mint(grace, { name: 'grace-acme', owner: { kind: 'personal', userId: GRACE, workspaceId: acme } });
    assert.equal((await infer(harness, key.token, served)).status, 200);
    harness.flushTraces();
    const frank = await as(harness, FRANK);
    assert.equal((await frank.get(`/control/v1/users/${GRACE}`)).status, 404, 'to the viewer, Grace is not there');
    for (const path of ['/observability/v1/usage?groupBy=user', '/observability/v1/usage?groupBy=workspace', '/observability/v1/calls']) {
      const directory = (await ok(await frank.get(path)))['directory'] as Directory;
      assert.equal(JSON.stringify(directory).includes('Grace'), false, `${path} names no one the viewer cannot read`);
      assert.equal(directory.users[GRACE], undefined, path);
    }
    const byWorkspace = (await ok(await frank.get('/observability/v1/usage?groupBy=workspace')))['directory'] as Directory;
    assert.equal(byWorkspace.workspaces[acme]?.name, 'Acme', 'the workspace it reads is named');
    const byUser = (await ok(await harness.request('/observability/v1/usage?groupBy=user', { headers: MASTER_AUTH })))['directory'] as Directory;
    assert.equal(byUser.users[GRACE]?.name, 'Grace', 'an install reader still reads every name');
  });

});
