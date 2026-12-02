// Who sees which spend alert, over Northwind: an alert is seen exactly where
// its budget and both its amounts are, as `GET /budgets` and the members
// route show them, judged against the reader's grants now.
//
// Priya owns the org, Bob administers it and Erin views it; Tariq runs
// Support; Dan develops in Search, Grace in Search and Support; Frank has no
// role. Every budget below crosses its 50% threshold once.

import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { MASTER_AUTH, mintManagementKey, type AccessHarness } from '../control-plane.fixtures.js';
import { MASTER } from '../access.fixtures.js';
import type { BudgetTarget, BudgetWindow, PermissionName } from '../contract/index.js';
import { alertPrefilter, readerOfUser, type AlertReader } from './visibility.js';
import { DAN, ERIN, FRANK, GRACE, PRIYA, TARIQ, api, as, mint, ok, refusal, setUpNorthwind, workspacesHarness, type Api, type Body, type Northwind } from '../workspaces/workspaces.fixtures.js';

const USD = 1_000_000_000;

interface Seen {
  /** `budgetId affectedKind:affectedId` of every alert the reader is shown. */
  readonly alerts: ReadonlySet<string>;
  readonly budgets: ReadonlySet<string>;
}

describe('spend alerts: who sees which alert', () => {
  let h: AccessHarness;
  let nw: Northwind;
  const ids: Record<string, string> = {};
  const keys: Record<string, string> = {};

  async function budget(name: string, target: BudgetTarget, window: BudgetWindow = 'month'): Promise<void> {
    ids[name] = await h.runtime.service.mutate(MASTER, {
      action: 'budget.create',
      resource: { type: 'budget', id: 'bud_pending' },
      plan: (tx) => tx.budgets.put({ target, window, limitNanoUsd: USD, unknownPrice: 'block', alertThresholds: [50], note: null }, { policy: true }),
    });
  }

  let settled = 0;
  function spend(keyId: string, workspaceId: string, holder: string | null): void {
    h.runtime.limits.ledger.settle({
      settlementId: `visibility-${++settled}`,
      kind: 'attempt',
      admittedAt: h.now,
      settledAt: h.now,
      scopes: [{ kind: 'key', id: keyId }, ...(holder === null ? [] : [{ kind: 'user' as const, id: holder }]), { kind: 'workspace', id: workspaceId }, { kind: 'org', id: 'org_default' }],
      costNanoUsd: 2 * USD,
      pricing: 'priced',
    });
  }

  async function seen(reader: Api): Promise<Seen> {
    const alerts = (await ok(await reader.get('/control/v1/alerts?filter=all&limit=100')))['data'] as Body[];
    const budgets = (await ok(await reader.get('/control/v1/budgets')))['data'] as Body[];
    return {
      alerts: new Set(alerts.map((alert) => `${(alert['budget'] as Body)['id']} ${(alert['affected'] as Body)['kind']}:${(alert['affected'] as Body)['id']}`)),
      // A budget whose limit the reader is shown as money, not hidden.
      budgets: new Set(budgets.filter((row) => row['limit'] !== null).map((row) => String(row['id']))),
    };
  }

  function named(seenBy: Seen): readonly string[] {
    const byId = new Map(Object.entries(ids).map(([name, id]) => [id, name]));
    const byKey = new Map(Object.entries(keys).map(([name, id]) => [id, name]));
    return [...seenBy.alerts].map((entry) => {
      const [budgetId, affected] = entry.split(' ') as [string, string];
      const [kind, id] = affected.split(':') as [string, string];
      return `${byId.get(budgetId)} ${kind === 'key' ? byKey.get(id) : kind === 'workspace' ? (id === nw.search ? 'Search' : 'Support') : 'org'}`;
    }).sort();
  }

  beforeAll(async () => {
    h = await workspacesHarness();
    nw = await setUpNorthwind(h);
    const dan = await as(h, DAN);
    const grace = await as(h, GRACE);
    keys['dan'] = (await mint(dan, { name: 'dan-laptop', owner: { kind: 'personal', userId: DAN, workspaceId: nw.search } })).id;
    keys['grace'] = (await mint(grace, { name: 'grace-laptop', owner: { kind: 'personal', userId: GRACE, workspaceId: nw.search } })).id;
    keys['searchBot'] = (await mint(nw.priya, { name: 'search-bot', owner: { kind: 'service', workspaceId: nw.search } })).id;
    keys['supportBot'] = (await mint(nw.priya, { name: 'support-bot', owner: { kind: 'service', workspaceId: nw.support } })).id;
    await budget('org', { kind: 'org' });
    await budget('search', { kind: 'workspace', id: nw.search });
    await budget('support', { kind: 'workspace', id: nw.support });
    await budget('danKey', { kind: 'key', id: keys['dan']! });
    await budget('graceKey', { kind: 'key', id: keys['grace']! });
    await budget('supportBotKey', { kind: 'key', id: keys['supportBot']! });
    await budget('perKey', { kind: 'each', member: 'key' }, 'week');
    await budget('perSupportKey', { kind: 'each', member: 'key', within: { kind: 'workspace', id: nw.support } }, 'day');
    spend(keys['dan']!, nw.search, DAN);
    spend(keys['grace']!, nw.search, GRACE);
    spend(keys['searchBot']!, nw.search, null);
    spend(keys['supportBot']!, nw.support, null);
    await h.runtime.limits.ledger.flush();
    const raised = await h.plane.alerts.evaluateNow();
    // Three workspace or org budgets, three keys' own, a default per key, and Support's default for its key.
    assert.equal(raised.alerts, 3 + 3 + 4 + 1);
  });

  afterAll(async () => {
    await h.close();
  });


  it('shows a workspace admin their workspace\'s budget and keys, never the org\'s money or a default', async () => {
    assert.deepEqual(named(await seen(await as(h, TARIQ))), ['support Support', 'supportBotKey supportBot']);
  });


  it('refuses someone with no role (403, never a sign-out)', async () => {
    const frank = await as(h, FRANK);
    for (const path of ['/control/v1/alerts', '/control/v1/alerts/unread-count']) {
      const refused = await refusal(await frank.get(path));
      assert.deepEqual([refused.status, refused.code], [403, 'permission_denied'], path);
    }
  });


  it('hides a per-key default\'s alerts from a key that reads every budget but no member\'s spend', async () => {
    // A key's money is never hidden, so only its want of spend.read over the member keeps a default's alerts from it.
    const budgetsOnly = await mintManagementKey(h, [{ permissions: ['budgets.read'], scope: {} }]);
    const reader = api(h, { authorization: `Bearer ${budgetsOnly.token}` });
    assert.deepEqual(named(await seen(reader)), ['danKey dan', 'graceKey grace', 'org org', 'search Search', 'support Support', 'supportBotKey supportBot']);
  });


  it('hands the store no per-key default for a reader who never sees the org\'s money, or who may not read its member\'s spend', () => {
    const model = h.runtime.service.model();
    const defaults = (reader: AlertReader) => (alertPrefilter(reader, model.snapshot.workspaces, h.now) ?? []).filter((clause) => clause.targetKinds?.includes('each'));
    const tariq = readerOfUser(model.identity.users.get(TARIQ)!, model, h.now)!;
    assert.deepEqual(defaults(tariq), [], 'a default\'s limit is the org\'s money');
    assert.ok((alertPrefilter(tariq, model.snapshot.workspaces, h.now) ?? []).some((clause) => clause.targetKinds?.includes('workspace') && clause.budgetWorkspaceIds?.includes(nw.support)), 'Support\'s own budget still');
    const key = (permissions: readonly PermissionName[]): AlertReader => ({ kind: 'management_key', userId: null, grants: [{ permissions, scope: { workspaceIds: [nw.support] } }] });
    assert.deepEqual(defaults(key(['budgets.read', 'spend.read'])).map((clause) => clause.budgetWorkspaceIds), [[nw.support]]);
    assert.deepEqual(defaults(key(['budgets.read'])), [], 'no spend.read over any member');
  });

  it('hands the store a workspace\'s own budget only for a reader who sees that workspace\'s money', () => {
    const model = h.runtime.service.model();
    // Budgets read in both workspaces, whatever the reader's roles, which are what decide the money.
    const ownBudgets = (userId: string) => (alertPrefilter({ kind: 'user', userId, grants: [{ permissions: ['budgets.read'], scope: { workspaceIds: [nw.search, nw.support] } }] }, model.snapshot.workspaces, h.now) ?? [])
      .filter((clause) => clause.targetKinds?.includes('workspace'))
      .flatMap((clause) => clause.budgetWorkspaceIds ?? []);
    assert.deepEqual(ownBudgets(DAN), [nw.search], 'Dan has a role in Search alone, so Support\'s money is hidden from him');
    assert.deepEqual(ownBudgets(GRACE), [nw.search, nw.support]);
  });

  it('hides an alert from someone whose role was taken away after it fired', async () => {
    const tariq = await as(h, TARIQ);
    assert.ok((await seen(tariq)).alerts.size > 0);
    await ok(await nw.priya.put(`/control/v1/users/${TARIQ}/role-assignments`, { assignments: [{ role: 'member' }, { role: 'workspace_viewer', scope: { workspaceId: nw.search } }] }));
    // Now a viewer of Search: Search's budget and its keys', nothing of Support's.
    assert.deepEqual(named(await seen(tariq)), ['danKey dan', 'graceKey grace', 'search Search']);
  });
});

describe('spend alerts: who sees a person\'s budget alert', () => {
  let h: AccessHarness;
  let nw: Northwind;
  const ids: Record<string, string> = {};

  async function budget(name: string, target: BudgetTarget): Promise<void> {
    ids[name] = await h.runtime.service.mutate(MASTER, {
      action: 'budget.create',
      resource: { type: 'budget', id: 'bud_pending' },
      plan: (tx) => tx.budgets.put({ target, window: 'month', limitNanoUsd: USD, unknownPrice: 'block', alertThresholds: [50], note: null }),
    });
  }

  /** `<budget name> <affected kind>:<person>` of every alert the reader is shown, and the budgets they may read. */
  async function seen(reader: Api): Promise<{ readonly alerts: readonly string[]; readonly budgets: readonly string[] }> {
    const byId = new Map(Object.entries(ids).map(([name, id]) => [id, name]));
    const alerts = (await ok(await reader.get('/control/v1/alerts?filter=all&limit=100')))['data'] as Body[];
    const budgets = (await ok(await reader.get('/control/v1/budgets?targetKind=user')))['data'] as Body[];
    const person = (id: unknown) => (id === DAN ? 'dan' : id === GRACE ? 'grace' : String(id));
    return {
      alerts: alerts.map((alert) => `${byId.get(String((alert['budget'] as Body)['id']))} ${(alert['affected'] as Body)['kind']}:${person((alert['affected'] as Body)['id'])}`).sort(),
      budgets: budgets.filter((row) => row['limit'] !== null).map((row) => String(byId.get(String(row['id'])))).sort(),
    };
  }

  beforeAll(async () => {
    h = await workspacesHarness();
    nw = await setUpNorthwind(h);
    await budget('danInSearch', { kind: 'user', id: DAN, within: { kind: 'workspace', id: nw.search } });
    await budget('dan', { kind: 'user', id: DAN });
    await budget('graceInSearch', { kind: 'user', id: GRACE, within: { kind: 'workspace', id: nw.search } });
    let settled = 0;
    for (const holder of [DAN, GRACE]) {
      h.runtime.limits.ledger.settle({
        settlementId: `person-${++settled}`,
        kind: 'attempt',
        admittedAt: h.now,
        settledAt: h.now,
        scopes: [{ kind: 'key', id: `01J9ZX0000000000000000KEY${settled}` }, { kind: 'member', id: `${nw.search}:${holder}` }, { kind: 'user', id: holder }, { kind: 'workspace', id: nw.search }, { kind: 'org', id: 'org_default' }],
        costNanoUsd: 2 * USD,
        pricing: 'priced',
      });
    }
    await h.runtime.limits.ledger.flush();
    assert.equal((await h.plane.alerts.evaluateNow()).alerts, 3);
  });

  afterAll(async () => {
    await h.close();
  });

  it('shows the org\'s readers every one, as the person and where it binds them', async () => {
    const everything = { alerts: ['dan person:dan', 'danInSearch person:dan', 'graceInSearch person:grace'], budgets: ['dan', 'danInSearch', 'graceInSearch'] };
    for (const reader of [api(h, { ...MASTER_AUTH }), await as(h, PRIYA), await as(h, ERIN)]) assert.deepEqual(await seen(reader), everything);
    const alert = ((await ok(await api(h, { ...MASTER_AUTH }).get('/control/v1/alerts?filter=all&limit=100')))['data'] as Body[])
      .find((row) => (row['budget'] as Body)['id'] === ids['danInSearch']);
    assert.deepEqual(alert?.['affected'], { kind: 'person', id: DAN, name: 'Dan', workspace: { id: nw.search, name: 'Search' } });
  });


  it('shows a reader of one workspace\'s spend the budgets within it, and nothing of a workspace they do not read', async () => {
    const search = await mintManagementKey(h, [{ permissions: ['budgets.read', 'spend.read'], scope: { workspaceIds: [nw.search] } }]);
    assert.deepEqual(await seen(api(h, { authorization: `Bearer ${search.token}` })), { alerts: ['danInSearch person:dan', 'graceInSearch person:grace'], budgets: ['danInSearch', 'graceInSearch'] });
    assert.deepEqual(await seen(await as(h, TARIQ)), { alerts: [], budgets: [] });
  });
});

describe('spend alerts: who sees a model\'s budget alert', () => {
  let h: AccessHarness;
  let nw: Northwind;
  const ids: Record<string, string> = {};
  const LARK = 'acme/lark-2:preview';

  async function budget(name: string, target: BudgetTarget): Promise<void> {
    ids[name] = await h.runtime.service.mutate(MASTER, {
      action: 'budget.create',
      resource: { type: 'budget', id: 'bud_pending' },
      plan: (tx) => tx.budgets.put({ target, window: 'month', limitNanoUsd: USD, unknownPrice: 'block', alertThresholds: [50], note: null }),
    });
  }

  /** `<budget name> <affected kind>:<model>@<workspace>` of every alert the reader is shown, and the model budgets they may read. */
  async function seen(reader: Api): Promise<{ readonly alerts: readonly string[]; readonly budgets: readonly string[] }> {
    const byId = new Map(Object.entries(ids).map(([name, id]) => [id, name]));
    const alerts = (await ok(await reader.get('/control/v1/alerts?filter=all&limit=100')))['data'] as Body[];
    const budgets = (await ok(await reader.get('/control/v1/budgets?targetKind=model')))['data'] as Body[];
    const where = (affected: Body) => ((affected['workspace'] as Body | null)?.['name'] as string | undefined) ?? 'all';
    return {
      alerts: alerts.map((alert) => `${byId.get(String((alert['budget'] as Body)['id']))} ${(alert['affected'] as Body)['kind']}:${(alert['affected'] as Body)['id']}@${where(alert['affected'] as Body)}`).sort(),
      budgets: budgets.filter((row) => row['limit'] !== null).map((row) => String(byId.get(String(row['id'])))).sort(),
    };
  }

  beforeAll(async () => {
    h = await workspacesHarness();
    nw = await setUpNorthwind(h);
    await budget('inSearch', { kind: 'model', id: LARK, within: { kind: 'workspace', id: nw.search } });
    await budget('inSupport', { kind: 'model', id: LARK, within: { kind: 'workspace', id: nw.support } });
    await budget('everywhere', { kind: 'model', id: LARK });
    let settled = 0;
    for (const workspaceId of [nw.search, nw.support]) {
      h.runtime.limits.ledger.settle({
        settlementId: `model-${++settled}`,
        kind: 'attempt',
        admittedAt: h.now,
        settledAt: h.now,
        scopes: [{ kind: 'key', id: `01J9ZX0000000000000000KEY${settled}` }, { kind: 'workspace', id: workspaceId }, { kind: 'org', id: 'org_default' }, { kind: 'model', id: `${workspaceId}:${LARK}` }, { kind: 'model', id: `org_default:${LARK}` }],
        costNanoUsd: 2 * USD,
        pricing: 'priced',
      });
    }
    await h.runtime.limits.ledger.flush();
    assert.equal((await h.plane.alerts.evaluateNow()).alerts, 3);
  });

  afterAll(async () => {
    await h.close();
  });


  it('shows a workspace\'s people the one within it, never another workspace\'s or the organisation\'s', async () => {
    assert.deepEqual(await seen(await as(h, TARIQ)), { alerts: [`inSupport model:${LARK}@Support`], budgets: ['inSupport'] });
    assert.deepEqual(await seen(await as(h, DAN)), { alerts: [`inSearch model:${LARK}@Search`], budgets: ['inSearch'] });
    const search = await mintManagementKey(h, [{ permissions: ['budgets.read', 'spend.read'], scope: { workspaceIds: [nw.search] } }]);
    assert.deepEqual(await seen(api(h, { authorization: `Bearer ${search.token}` })), { alerts: [`inSearch model:${LARK}@Search`], budgets: ['inSearch'] });
  });

  it('narrows the inbox for a workspace reader to model budgets within their workspaces', () => {
    const reader: AlertReader = { kind: 'management_key', userId: null, grants: [{ permissions: ['budgets.read', 'spend.read'], scope: { workspaceIds: [nw.search] } }] };
    const prefilter = alertPrefilter(reader, h.runtime.service.model().snapshot.workspaces, h.now);
    assert.ok(prefilter?.some((clause) => clause.targetKinds?.includes('model') === true && clause.budgetWorkspaceIds?.includes(nw.search) === true));
  });
});
