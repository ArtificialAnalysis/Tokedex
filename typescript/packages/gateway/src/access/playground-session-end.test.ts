// A playground key lives no longer than the dashboard session that minted it,
// however that session ends. Sign-out and the session list were the only
// paths that revoked it; a session ended by a disable, a password change, a
// sign-out everywhere, an administrator, everyone being signed out or a
// step-up left its keys serving until their hour was up. Each path here mints
// a key in a session, ends the session that way, and expects the key revoked,
// for policy and by the system, before the next request.

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'vitest';
import {
  ADMIN_USER,
  MASTER_TOKEN,
  MEMBER_USER,
  OTHER_MEMBER,
  bearer,
  accessHarness,
  mintManagementKey,
  signIn,
  type AccessHarness,
  accessModels,
} from './control-plane.fixtures.js';
import { GOOD_PASSWORD, JSON_POST, json, pageOf, setPassword, signInWithPassword } from './identity/identity.fixtures.js';

const MASTER = bearer(MASTER_TOKEN);

interface Minted {
  readonly id: string;
  readonly token: string;
}

async function mintPlayground(harness: AccessHarness, page: Record<string, string>): Promise<Minted> {
  const response = await harness.request('/control/v1/playground-keys', { method: 'POST', headers: page, body: JSON.stringify({ workspaceId: 'ws_default', allowedModels: [accessModels().model] }) });
  const body = await json(response);
  assert.equal(response.status, 201, JSON.stringify(body));
  return { id: String(body['id']), token: String(body['token']) };
}

async function keyOf(harness: AccessHarness, id: string): Promise<Record<string, unknown>> {
  return json(await harness.request(`/control/v1/inference-keys/${id}`, { headers: MASTER }));
}

async function serves(harness: AccessHarness, token: string): Promise<number> {
  const response = await harness.request('/v1/models', { headers: bearer(token) });
  await response.arrayBuffer();
  return response.status;
}

/** The key is revoked for policy now, and its token is the unknown key's 401. */
async function assertEnded(harness: AccessHarness, minted: Minted, how: string): Promise<void> {
  const key = await keyOf(harness, minted.id);
  assert.equal(key['status'], 'revoked', `${how}: the playground key ended with its session`);
  assert.equal(key['revokedReason'], 'policy', how);
  assert.equal(await serves(harness, minted.token), 401, how);
}

async function sessionIdOf(harness: AccessHarness, page: Record<string, string>): Promise<string> {
  const listed = await json(await harness.request('/control/v1/sessions', { headers: page }));
  return (listed['data'] as { id: string; current: boolean }[]).find((view) => view.current)!.id;
}

describe('playground keys end with their session, however it ends', () => {
  let harness: AccessHarness;
  beforeEach(async () => {
    harness = await accessHarness();
  });
  afterEach(async () => {
    await harness.close();
  });

  it('when an administrator disables the person, in the same commit', async () => {
    const member = await signIn(harness, MEMBER_USER);
    const minted = await mintPlayground(harness, member);
    const other = await mintPlayground(harness, await signIn(harness, OTHER_MEMBER));
    // A budget set on the key alone ends with it, in that same commit.
    const budget = await harness.request('/control/v1/budgets', { method: 'POST', headers: MASTER, body: JSON.stringify({ target: { kind: 'key', id: minted.id }, window: 'day', limit: '1' }) });
    const budgetId = String((await json(budget))['id']);
    assert.equal(budget.status, 201);
    const disabled = await harness.request(`/control/v1/users/${MEMBER_USER}/disable`, { method: 'POST', headers: await signIn(harness, ADMIN_USER) });
    assert.equal(disabled.status, 200, await disabled.clone().text());
    await assertEnded(harness, minted, 'disable');
    assert.equal((await harness.request(`/control/v1/budgets/${budgetId}`, { headers: MASTER })).status, 404);
    // Enabling the person again brings back nothing.
    assert.equal((await harness.request(`/control/v1/users/${MEMBER_USER}/enable`, { method: 'POST', headers: await signIn(harness, ADMIN_USER) })).status, 200);
    assert.equal((await keyOf(harness, minted.id))['status'], 'revoked');
    // Nobody else's key is touched.
    assert.equal((await keyOf(harness, other.id))['status'], 'active');
    assert.equal(await serves(harness, other.token), 200);
  });



  it('when an administrator revokes that one session', async () => {
    const member = await signIn(harness, MEMBER_USER);
    const minted = await mintPlayground(harness, member);
    const sessionId = await sessionIdOf(harness, member);
    const response = await harness.request(`/control/v1/users/${MEMBER_USER}/sessions/${sessionId}`, { method: 'DELETE', headers: await signIn(harness, ADMIN_USER) });
    assert.equal(response.status, 200, await response.clone().text());
    await assertEnded(harness, minted, 'administrator revoke');
  });

  it('when the holder signs out, or ends a session from the list', async () => {
    const member = await signIn(harness, MEMBER_USER);
    const minted = await mintPlayground(harness, member);
    assert.equal((await harness.request('/auth/v1/logout', { method: 'POST', headers: member })).status, 204);
    await assertEnded(harness, minted, 'sign-out');

    const kept = await signIn(harness, MEMBER_USER);
    const elsewhere = await signIn(harness, MEMBER_USER);
    const other = await mintPlayground(harness, elsewhere);
    assert.equal((await harness.request('/control/v1/sessions', { method: 'DELETE', headers: kept })).status, 200);
    await assertEnded(harness, other, 'sign out other sessions');
  });


  it('when a step-up replaces the session', async () => {
    await setPassword(harness, MEMBER_USER);
    const page = await signInWithPassword(harness, 'mo@example.test');
    const minted = await mintPlayground(harness, page);
    const reauth = await harness.request('/auth/v1/password/reauth', { method: 'POST', headers: page, body: JSON.stringify({ password: GOOD_PASSWORD }) });
    assert.equal(reauth.status, 200, await reauth.clone().text());
    await assertEnded(harness, minted, 'step-up');
  });

  it('a management key exchanged for a session mints none, so none can outlive that session', async () => {
    const key = await mintManagementKey(harness, [{ permissions: ['playground.use', 'inference_keys.manage'], scope: {} }], { kind: 'none', userId: null, workspaceId: null });
    const page = await pageOf(await harness.request('/auth/v1/session', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ credential: key.token }) }));
    const refused = await harness.request('/control/v1/playground-keys', { method: 'POST', headers: page, body: JSON.stringify({ workspaceId: 'ws_default', allowedModels: [accessModels().model] }) });
    assert.equal(refused.status, 403);
  });
});
