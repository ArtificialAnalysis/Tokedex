// The Default workspace is the organisation's, not one person's: one record
// per install, holding the keys of everyone whose role reaches it, each
// developer seeing only their own, and closed to a person whose roles are
// all elsewhere.

import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { ADMIN_USER, MEMBER_USER, OTHER_MEMBER, PROJECT_VIEWER, accessHarness, signIn, type AccessHarness } from '../control-plane.fixtures.js';
import { DEFAULT_WORKSPACE_ID } from './model.js';
import { api, ok, type Api, type Body } from './workspaces.fixtures.js';

describe('the Default workspace is shared by the organisation', () => {
  let harness: AccessHarness;
  // An org Owner; two org Members who develop in the Default workspace; a viewer of a project workspace alone.
  let owner: Api;
  let mo: Api;
  let noor: Api;
  let outsider: Api;

  beforeAll(async () => {
    harness = await accessHarness({ projectViewer: true });
    owner = api(harness, await signIn(harness, ADMIN_USER));
    mo = api(harness, await signIn(harness, MEMBER_USER));
    noor = api(harness, await signIn(harness, OTHER_MEMBER));
    outsider = api(harness, await signIn(harness, PROJECT_VIEWER));
  });

  afterAll(async () => {
    await harness.close();
  });

  const ownKey = (caller: Api, name: string, userId: string) => caller.post('/control/v1/inference-keys', { name, allowedModels: null, owner: { kind: 'personal', userId, workspaceId: DEFAULT_WORKSPACE_ID } });
  const keyNames = async (reader: Api) => ((await ok(await reader.get(`/control/v1/inference-keys?workspaceId=${DEFAULT_WORKSPACE_ID}`)))['data'] as Body[]).map((key) => key['name']).sort();


  it('holds the keys of everyone whose role reaches it, and the workspace\'s own', async () => {
    const minted = [
      // The owner names no workspace: an inference key that names none lands in the Default.
      await ok(await owner.post('/control/v1/inference-keys', { name: 'owner-laptop', allowedModels: null }), 201),
      await ok(await ownKey(mo, 'mo-laptop', MEMBER_USER), 201),
      await ok(await ownKey(noor, 'noor-laptop', OTHER_MEMBER), 201),
      await ok(await owner.post('/control/v1/inference-keys', { name: 'shared-app', allowedModels: null, owner: { kind: 'service', workspaceId: DEFAULT_WORKSPACE_ID } }), 201),
    ];
    assert.deepEqual(minted.map((key) => (key['owner'] as Body)['workspaceId']), Array(minted.length).fill(DEFAULT_WORKSPACE_ID));
    const detail = await ok(await owner.get(`/control/v1/workspaces/${DEFAULT_WORKSPACE_ID}`));
    assert.deepEqual([(detail['counts'] as Body)['activeKeys'], (detail['counts'] as Body)['people']], [minted.length, 2], 'its people are the two developers; the owner reaches it through the org role');
  });

  it('shows the owner every key in it, and each developer only their own', async () => {
    assert.deepEqual(await keyNames(owner), ['mo-laptop', 'noor-laptop', 'owner-laptop', 'shared-app']);
    assert.deepEqual(await keyNames(mo), ['mo-laptop']);
    assert.deepEqual(await keyNames(noor), ['noor-laptop']);
  });

  it('is closed to a person whose roles are all in other workspaces', async () => {
    assert.equal((await ownKey(outsider, 'outsider-laptop', PROJECT_VIEWER)).status, 403);
    assert.notEqual((await outsider.get(`/control/v1/workspaces/${DEFAULT_WORKSPACE_ID}`)).status, 200);
  });
});
