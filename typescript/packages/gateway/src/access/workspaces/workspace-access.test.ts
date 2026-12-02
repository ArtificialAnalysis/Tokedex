// What a workspace's view (`GET /control/v1/workspaces/:id`) says the reader
// may do there, its `access`, each flag checked against the route it stands
// for: asked of that workspace, so what the reader may do in another one
// never shows here. `recorded-replies.test.ts` holds the replies themselves
// to the ones the dashboard is tested against.

import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, it } from 'vitest';
import type { AccessHarness } from '../control-plane.fixtures.js';
import { DAN, TARIQ, as, mint, ok, setUpNorthwind, workspacesHarness, type Api, type Body, type Northwind } from './workspaces.fixtures.js';

describe('a workspace\'s access', () => {
  let harness: AccessHarness;
  let nw: Northwind;

  beforeAll(async () => {
    harness = await workspacesHarness();
    nw = await setUpNorthwind(harness);
  });
  afterAll(() => harness.close());

  const access = async (reader: Api, workspaceId: string) => (await ok(await reader.get(`/control/v1/workspaces/${workspaceId}`)))['access'] as Body;
  const invite = (reader: Api, workspaceId: string) => reader.post('/control/v1/invites', { target: { workspaceId, role: 'developer' } });
  const personalKey = (reader: Api, userId: string, workspaceId: string) => reader.post('/control/v1/inference-keys', { name: 'own', allowedModels: null, owner: { kind: 'personal', userId, workspaceId } });
  /** Tariq runs Support, views Search and develops in Sandbox until `run` ends. */
  async function asTariqEverywhere(run: (tariq: Api) => Promise<void>): Promise<void> {
    const roles = (extra: readonly Body[]) => nw.priya.put(`/control/v1/users/${TARIQ}/role-assignments`, { assignments: [{ role: 'member' }, { role: 'workspace_admin', scope: { workspaceId: nw.support } }, ...extra] });
    await ok(await roles([{ role: 'workspace_viewer', scope: { workspaceId: nw.search } }, { role: 'workspace_developer', scope: { workspaceId: nw.sandbox } }]));
    try {
      await run(await as(harness, TARIQ));
    } finally {
      await ok(await roles([]));
    }
  }

  it('tells a developer they mint and change keys of their own there, though not the workspace\'s, and read only their own', async () => {
    const dan = await as(harness, DAN);
    const seen = await access(dan, nw.search);
    assert.deepEqual([seen['mintKeys'], seen['mintOwnKeys'], seen['readKeys'], seen['readPeople'], seen['invite']], [false, true, false, false, false]);
    const own = await mint(dan, { name: 'dan-laptop', owner: { kind: 'personal', userId: DAN, workspaceId: nw.search } });
    assert.equal((await dan.post(`/control/v1/inference-keys/${own.id}/disable`)).status, 200, 'their own key, changed');
    assert.equal((await dan.post('/control/v1/inference-keys', { name: 'shared', allowedModels: null, owner: { kind: 'service', workspaceId: nw.search } })).status, 403, 'no key of the workspace\'s');
    assert.equal((await dan.get('/control/v1/users')).status, 403, 'no people to read');
  });

  it('tells someone who only views a workspace that they mint and invite nothing there, whatever they may do elsewhere', async () => {
    await asTariqEverywhere(async (tariq) => {
      const search = await access(tariq, nw.search);
      assert.deepEqual([search['mintKeys'], search['mintOwnKeys'], search['readKeys'], search['readPeople'], search['invite']], [false, false, true, false, false]);
      assert.equal((await personalKey(tariq, TARIQ, nw.search)).status, 403);
      assert.equal((await invite(tariq, nw.search)).status, 404);

      // Where he develops he mints his own keys, and still invites nobody.
      const sandbox = await access(tariq, nw.sandbox);
      assert.deepEqual([sandbox['mintOwnKeys'], sandbox['invite'], sandbox['readPeople']], [true, false, false]);
      assert.equal((await personalKey(tariq, TARIQ, nw.sandbox)).status, 201);
      assert.equal((await invite(tariq, nw.sandbox)).status, 404);

      // Where he is admin, he does both.
      const support = await access(tariq, nw.support);
      assert.deepEqual([support['mintKeys'], support['readPeople'], support['invite']], [true, true, true]);
      assert.equal((await invite(tariq, nw.support)).status, 201);
    });
  });
});
