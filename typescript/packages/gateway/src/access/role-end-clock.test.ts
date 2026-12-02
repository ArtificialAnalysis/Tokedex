// A workspace role's end is judged at the request's clock. The workspaces
// state is rebuilt only when an entity changes, so the snapshot a request
// reads can be hours older than the request: a contractor whose admin role
// ended since must not still be reached, offered self-service or shown their
// workspace, nor act through an admin key they minted under it, and an invite
// whose end has passed must not be accepted.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, it } from 'vitest';
import {
  MASTER_AUTH,
  PROJECT_WORKSPACE,
  T0,
  accessHarness,
  assignmentEntity,
  bearer,
  seedIdentity,
  signIn,
  userEntity,
  type AccessHarness,
  accessModels,
} from './control-plane.fixtures.js';
import { JSON_POST, pageOf } from './identity/identity.fixtures.js';

type Body = Record<string, unknown>;

const CONTRACTOR: `usr_${string}` = 'usr_01J9ZX0000000000000000CTR1';
const PROJECT_ADMIN: `usr_${string}` = 'usr_01J9ZX0000000000000000PAD1';
const ENDS = T0 + 60_000;
const LATER = T0 + 3_600_000;

async function get(harness: AccessHarness, path: string, headers: Record<string, string>): Promise<{ readonly status: number; readonly body: Body }> {
  const response = await harness.request(path, { headers });
  return { status: response.status, body: (await response.json()) as Body };
}

describe('a workspace role\'s end, judged at the request\'s clock however old the snapshot', () => {
  let harness: AccessHarness;
  beforeAll(async () => {
    harness = await accessHarness({
      seed: async (store) => {
        await seedIdentity(store);
        await store.commit(randomUUID(), [
          { op: 'put_entity', entity: userEntity(CONTRACTOR, 'Cass'), expectedRevision: null },
          { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000CT01', CONTRACTOR, 'member'), expectedRevision: null },
          { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000CT02', CONTRACTOR, 'workspace_admin', { workspaceId: PROJECT_WORKSPACE }, ENDS), expectedRevision: null },
          { op: 'put_entity', entity: userEntity(PROJECT_ADMIN, 'Pat'), expectedRevision: null },
          { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000PA01', PROJECT_ADMIN, 'member'), expectedRevision: null },
          { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000PA02', PROJECT_ADMIN, 'workspace_admin', { workspaceId: PROJECT_WORKSPACE }), expectedRevision: null },
        ]);
      },
    });
  });
  afterAll(async () => {
    await harness.close();
  });


  it('refuses an invite whose access end has already passed', async () => {
    harness.now = LATER;
    const admin = await signIn(harness, PROJECT_ADMIN);
    const invite = (accessEndsAt: number) => harness.request('/control/v1/invites', {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ target: { workspaceId: PROJECT_WORKSPACE, role: 'developer', accessEndsAt: new Date(accessEndsAt).toISOString() } }),
    });
    const passed = await invite(T0 + 1_800_000);
    const body = (await passed.json()) as { error?: { code?: string } };
    assert.equal(passed.status, 400, JSON.stringify(body));
    assert.equal(body.error?.code, 'validation_failed');
    assert.equal((await invite(LATER + 86_400_000)).status, 201, 'one still to come is accepted');
  });
});

describe('an admin key a contractor mints under a workspace role that ends', () => {
  let harness: AccessHarness;
  beforeAll(async () => {
    harness = await accessHarness({
      seed: async (store) => {
        await seedIdentity(store);
        await store.commit(randomUUID(), [
          { op: 'put_entity', entity: userEntity(CONTRACTOR, 'Cass'), expectedRevision: null },
          { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000CT01', CONTRACTOR, 'member'), expectedRevision: null },
          { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000CT02', CONTRACTOR, 'workspace_admin', { workspaceId: PROJECT_WORKSPACE }, ENDS), expectedRevision: null },
        ]);
      },
    });
  });
  afterAll(async () => {
    await harness.close();
  });

  it('expires with the role, and once the role has ended stops, its dashboard session too, whether or not the snapshot was rebuilt since, while a workspace key they made keeps serving', async () => {
    const contractor = await signIn(harness, CONTRACTOR);
    const minted = await harness.request('/control/v1/management-keys', {
      method: 'POST',
      headers: contractor,
      body: JSON.stringify({ name: 'project-ci', preset: 'workspace-admin', scope: { workspaceIds: [PROJECT_WORKSPACE] }, owner: { kind: 'service', workspaceId: PROJECT_WORKSPACE } }),
    });
    const body = (await minted.json()) as Body;
    assert.equal(minted.status, 201, JSON.stringify(body));
    assert.equal(body['expiresAt'], new Date(ENDS).toISOString(), 'its 90 days are brought in to the end of the role it was minted under');
    const keyId = String(body['id']);
    const reads = async () => (await get(harness, `/control/v1/workspaces/${PROJECT_WORKSPACE}`, bearer(String(body['token'])))).status;
    assert.equal(await reads(), 200);
    const exchange = () => harness.request('/auth/v1/session', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ credential: String(body['token']) }) });
    const session = await pageOf(await exchange());
    const sessionReads = async () => (await get(harness, `/control/v1/workspaces/${PROJECT_WORKSPACE}`, session)).status;
    assert.equal(await sessionReads(), 200, 'exchanged for a dashboard session');
    const app = await harness.request('/control/v1/inference-keys', { method: 'POST', headers: contractor, body: JSON.stringify({ name: 'project-app', allowedModels: null, owner: { kind: 'service', workspaceId: PROJECT_WORKSPACE } }) });
    const appKey = (await app.json()) as Body;
    assert.equal(app.status, 201, JSON.stringify(appKey));
    const serves = async () => (await harness.request('/v1/chat/completions', { method: 'POST', headers: bearer(String(appKey['token'])), body: JSON.stringify({ model: accessModels().model, messages: [{ role: 'user', content: 'hi' }] }) })).status;

    harness.now = LATER;
    assert.equal(await reads(), 401);
    assert.equal(await serves(), 200, 'the workspace\'s own inference key is not the contractor\'s');
    const rename = await harness.request(`/control/v1/users/${CONTRACTOR}`, { method: 'PATCH', headers: { ...MASTER_AUTH, 'content-type': 'application/json' }, body: JSON.stringify({ displayName: 'Cass (left)' }) });
    assert.equal(rename.status, 200, 'an unrelated write rebuilds the snapshot after the end');
    assert.equal(harness.runtime.service.model().snapshot.keys.get(keyId)?.suspended, 'holder_no_authority');
    assert.equal(await reads(), 401);
    const mintsThrough = await harness.request('/control/v1/inference-keys', { method: 'POST', headers: bearer(String(body['token'])), body: JSON.stringify({ name: 'after-hours', allowedModels: null, owner: { kind: 'service', workspaceId: PROJECT_WORKSPACE } }) });
    assert.equal(mintsThrough.status, 401, 'it mints nothing in the workspace');
    assert.equal(await sessionReads(), 401, 'its dashboard session ended with it');
    assert.equal((await exchange()).status, 401, 'and it opens no new one');
  });
});
