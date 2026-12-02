// The gateway's replies the dashboard's unit tests are written against
// (`recorded-replies.json` in the dashboard package), asked again here of the
// same Northwind readers: what each may do in a workspace (that workspace's
// `access`), who each is (`/me`, without the session's own CSRF token and
// step-up deadline), a key's own budgets as an org Admin lists them (its
// template's and one he set, without the ledger's sync state), and which of a
// person's roles each may change (the roles in the person's view, without
// when they were made). A reply that moves without its recording fails here,
// so the dashboard is never tested against a reply the gateway does not send.
// Northwind's workspace ids are minted at random, so the recording names them
// `ws_search`, `ws_support` and `ws_sandbox`, the key and its budgets
// `ik_agent`, `bud_day` and `bud_month`, and each role `rol_<role>_<where>`.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, it } from 'vitest';
import type { AccessHarness } from './control-plane.fixtures.js';
import { BOB, DAN, ERIN, FRANK, GRACE, PRIYA, TARIQ, as, master, mint, ok, reviewThenApply, setUpNorthwind, workspacesHarness, type Api, type Body, type Northwind } from './workspaces/workspaces.fixtures.js';

interface Recorded {
  readonly workspaceAccess: Readonly<Record<string, { readonly reader: string; readonly access: Body }>>;
  readonly me: Readonly<Record<string, { readonly reader: string; readonly reply: Body }>>;
  readonly keyBudgets: { readonly reader: string; readonly reply: Body };
  readonly users: Readonly<Record<string, { readonly reader: string; readonly subject: string; readonly assignments: readonly Body[] }>>;
}

const RECORDED = JSON.parse(readFileSync(new URL('../../../gateway-dashboard/src/user-management/recorded-replies.json', import.meta.url), 'utf8')) as Recorded;

describe('the replies the dashboard is tested against', () => {
  let harness: AccessHarness;
  let nw: Northwind;

  beforeAll(async () => {
    harness = await workspacesHarness();
    nw = await setUpNorthwind(harness);
  });
  afterAll(() => harness.close());

  /** A reply with Northwind's workspace ids as the recording names them. */
  const named = (reply: Body): Body => JSON.parse(JSON.stringify(reply).replaceAll(nw.search, 'ws_search').replaceAll(nw.support, 'ws_support').replaceAll(nw.sandbox, 'ws_sandbox')) as Body;
  /**
   * `/me` with its statements in one order: the gateway orders two that
   * differ only in their workspace by its id, which Northwind mints at random.
   */
  const ordered = (reply: Body): Body => {
    const key = (statement: Body) => JSON.stringify(statement);
    return { ...reply, grants: [...(reply['grants'] as readonly Body[])].sort((left, right) => (key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0)) };
  };
  const access = async (reader: Api, workspaceId: string) => (await ok(await reader.get(`/control/v1/workspaces/${workspaceId}`)))['access'] as Body;
  const me = async (userId: `usr_${string}`) => {
    const reply = await ok(await (await as(harness, userId)).get('/control/v1/me'));
    return ordered(named(Object.fromEntries(Object.entries(reply).filter(([field]) => field !== 'csrfToken' && field !== 'stepUpUntil'))));
  };
  const roles = (userId: string, assignments: readonly Body[]) => nw.priya.put(`/control/v1/users/${userId}/role-assignments`, { assignments: [{ role: 'member' }, ...assignments] });

  function matches<T>(replies: Readonly<Record<string, Body>>, recorded: Readonly<Record<string, T & { readonly reader: string }>>, field: (entry: T) => Body): void {
    assert.deepEqual(Object.keys(replies).sort(), Object.keys(recorded).sort());
    for (const [name, entry] of Object.entries(recorded)) {
      assert.deepEqual(replies[name], field(entry), `${entry.reader}: record the reply the gateway now sends`);
    }
  }

  it('sends each reader the access in a workspace that was recorded', async () => {
    const replies: Record<string, Body> = {
      owner: await access(await as(harness, PRIYA), nw.support),
      masterKey: await access(master(harness), nw.support),
      orgViewer: await access(await as(harness, ERIN), nw.support),
      workspaceAdmin: await access(await as(harness, TARIQ), nw.support),
      developer: await access(await as(harness, DAN), nw.search),
    };
    await ok(await roles(TARIQ, [{ role: 'workspace_admin', scope: { workspaceId: nw.support } }, { role: 'workspace_viewer', scope: { workspaceId: nw.search } }, { role: 'workspace_developer', scope: { workspaceId: nw.sandbox } }]));
    try {
      const tariq = await as(harness, TARIQ);
      replies['viewerWhoAdministersAnother'] = await access(tariq, nw.search);
      replies['developerWhoAdministersAnother'] = await access(tariq, nw.sandbox);
    } finally {
      await ok(await roles(TARIQ, [{ role: 'workspace_admin', scope: { workspaceId: nw.support } }]));
    }
    await ok(await roles(DAN, [{ role: 'workspace_viewer', scope: { workspaceId: nw.search } }]));
    try {
      replies['developerMadeViewer'] = await access(await as(harness, DAN), nw.search);
    } finally {
      await ok(await roles(DAN, [{ role: 'workspace_developer', scope: { workspaceId: nw.search } }]));
    }
    matches(replies, RECORDED.workspaceAccess, (entry) => entry.access);
  });

  it('tells each reader who they are as was recorded', async () => {
    const replies: Record<string, Body> = {
      orgViewer: await me(ERIN),
      orgAdmin: await me(BOB),
      workspaceAdmin: await me(TARIQ),
      developer: await me(DAN),
      developerOfTwo: await me(GRACE),
    };
    await ok(await roles(DAN, [{ role: 'workspace_developer', scope: { workspaceId: nw.search } }, { role: 'workspace_viewer', scope: { workspaceId: nw.support } }]));
    try {
      replies['developerAndViewer'] = await me(DAN);
    } finally {
      await ok(await roles(DAN, [{ role: 'workspace_developer', scope: { workspaceId: nw.search } }]));
    }
    await ok(await roles(DAN, [{ role: 'workspace_viewer', scope: { workspaceId: nw.search } }]));
    try {
      replies['developerMadeViewer'] = await me(DAN);
    } finally {
      await ok(await roles(DAN, [{ role: 'workspace_developer', scope: { workspaceId: nw.search } }]));
    }
    await ok(await nw.priya.put(`/control/v1/users/${BOB}/role-assignments`, { assignments: [{ role: 'viewer' }] }));
    try {
      replies['orgAdminMadeViewer'] = await me(BOB);
    } finally {
      await ok(await nw.priya.put(`/control/v1/users/${BOB}/role-assignments`, { assignments: [{ role: 'admin' }] }));
    }
    await ok(await roles(FRANK, []));
    replies['member'] = await me(FRANK);
    matches(replies, RECORDED.me, (entry) => ordered(entry.reply));
  });

  it('lists a key\'s own budgets as was recorded', async () => {
    const bob = await as(harness, BOB);
    // A Coding agent key comes with its template's $500 a month, beside the per-key defaults; Bob's own $5 a day replaces them.
    const agent = await mint(bob, { name: 'agent', owner: { kind: 'personal', userId: BOB, workspaceId: nw.search }, expiresIn: '30d', extension: { templateId: 'coding-agent' } });
    await ok(await bob.post('/control/v1/budgets', { target: { kind: 'key', id: agent.id }, window: 'day', limit: '5' }), 201);
    const listed = await ok(await bob.get(`/control/v1/budgets?targetKind=key&targetId=${agent.id}`));
    // Listed by id, and two ids minted in one instant order at random: the recording lists them by window.
    const windows = ['day', 'week', 'month', 'total'];
    const data = [...(listed['data'] as readonly Body[])].sort((left, right) => windows.indexOf(String(left['window'])) - windows.indexOf(String(right['window'])));
    const idOf = (window: string) => String(data.find((budget) => budget['window'] === window)?.['id']);
    const text = JSON.stringify({ object: listed['object'], data }).replaceAll(agent.id, 'ik_agent').replaceAll(idOf('day'), 'bud_day').replaceAll(idOf('month'), 'bud_month');
    assert.deepEqual(named(JSON.parse(text) as Body), RECORDED.keyBudgets.reply, `${RECORDED.keyBudgets.reader}: record the reply the gateway now sends`);
  });

  it('tells each reader which of a person\'s roles they may change, as was recorded', async () => {
    /** The roles a reader is shown of a person, each named for its role and where it is held, in one order. */
    const roles = async (reader: Api, userId: string): Promise<Body> => {
      const view = named(await ok(await reader.get(`/control/v1/users/${userId}`)));
      const assignments = (view['assignments'] as readonly Body[]).map((assignment) => {
        const where = (assignment['scope'] as Body)['workspaceId'] ?? 'org';
        return { id: `rol_${String(assignment['role'])}_${String(where)}`, role: assignment['role'], scope: assignment['scope'], source: assignment['source'], expiresAt: assignment['expiresAt'], changeable: assignment['changeable'] };
      });
      const key = (assignment: Body) => JSON.stringify(assignment);
      return { subject: userId, assignments: assignments.sort((left, right) => (key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0)) };
    };
    const replies: Record<string, Body> = {
      workspaceAdminReadsDeveloperOfTwo: await roles(await as(harness, TARIQ), GRACE),
      orgAdminReadsDeveloperOfTwo: await roles(await as(harness, BOB), GRACE),
      orgAdminReadsOwner: await roles(await as(harness, BOB), PRIYA),
      orgViewerReadsDeveloperOfTwo: await roles(await as(harness, ERIN), GRACE),
      masterKeyReadsDeveloperOfTwo: await roles(master(harness), GRACE),
      masterKeyReadsWorkspaceAdmin: await roles(master(harness), TARIQ),
    };
    matches(replies, RECORDED.users, (entry) => ({ subject: entry.subject, assignments: entry.assignments }));
  });
});
