// A personal access token ends with its holder's sessions: a token minted by
// whoever a reset or a sign-out everywhere is meant to lock out must not keep
// their access. Disabling only pauses it, and inference keys carry on.

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'vitest';
import { ADMIN_USER, MEMBER_USER, OTHER_MEMBER, accessHarness, accessModels, bearer, signIn, type AccessHarness } from '../control-plane.fixtures.js';
import { GOOD_PASSWORD, JSON_POST, json, pageOf, setPassword, signInWithPassword } from './identity.fixtures.js';

const MO = 'mo@example.test';
const NEW_PASSWORD = 'a whole new passphrase here';

describe('a personal access token and the sessions of the person who holds it', () => {
  let harness: AccessHarness;
  beforeEach(async () => {
    harness = await accessHarness();
  });
  afterEach(async () => {
    await harness.close();
  });

  async function mint(path: string, headers: Record<string, string>, body: Record<string, unknown>): Promise<{ readonly id: string; readonly token: string }> {
    const reply = await harness.request(path, { method: 'POST', headers, body: JSON.stringify(body) });
    const minted = await json(reply);
    assert.equal(reply.status, 201, JSON.stringify(minted));
    return { id: String(minted['id']), token: String(minted['token']) };
  }
  const token = (page: Record<string, string>) => mint('/control/v1/management-keys', page, { name: 'cli', personal: true, expiresIn: '30d', grants: [{ permissions: ['management_keys.read'], scope: { self: true } }] });
  const inferenceKey = (page: Record<string, string>, userId: string) => mint('/control/v1/inference-keys', page, { name: 'app', allowedModels: [accessModels().model], owner: { kind: 'personal', userId } });
  const works = async (secret: string) => (await harness.request('/control/v1/me', { headers: bearer(secret) })).status;
  const record = (keyId: string) => harness.runtime.service.model().records.get(keyId);

  function assertEnded(keyId: string): void {
    assert.equal(record(keyId)?.status, 'revoked');
    assert.equal(record(keyId)?.revokedReason, 'policy');
  }

  it('ends at a sign-out everywhere, and only that person\'s, and their inference keys carry on', async () => {
    const mo = await signIn(harness, MEMBER_USER);
    const moToken = await token(mo);
    const moKey = await inferenceKey(mo, MEMBER_USER);
    const noorToken = await token(await signIn(harness, OTHER_MEMBER));
    assert.equal(await works(moToken.token), 200);

    const ended = await harness.request(`/control/v1/users/${MEMBER_USER}/sessions`, { method: 'DELETE', headers: await signIn(harness, ADMIN_USER) });
    assert.equal(ended.status, 200, await ended.clone().text());

    assert.equal(await works(moToken.token), 401);
    assertEnded(moToken.id);
    assert.equal(await works(noorToken.token), 200, 'another person\'s token is not touched');
    assert.equal(record(moKey.id)?.status, 'active');
  });

  it('ends at a password change, whose session carries on', async () => {
    await setPassword(harness, MEMBER_USER);
    const mo = await signInWithPassword(harness, MO);
    const moToken = await token(mo);
    const moKey = await inferenceKey(mo, MEMBER_USER);

    const changed = await harness.request('/control/v1/profile/password', { method: 'POST', headers: mo, body: JSON.stringify({ currentPassword: GOOD_PASSWORD, newPassword: NEW_PASSWORD }) });
    assert.equal(changed.status, 200, await changed.clone().text());

    assert.equal(await works(moToken.token), 401);
    assertEnded(moToken.id);
    assert.equal(record(moKey.id)?.status, 'active');
    assert.equal((await harness.request('/control/v1/me', { headers: await pageOf(changed) })).status, 200);
  });

  it('ends when a reset link is used', async () => {
    const moToken = await token(await signIn(harness, MEMBER_USER));
    const issued = await harness.request(`/control/v1/users/${MEMBER_USER}/password-reset`, { method: 'POST', headers: await signIn(harness, ADMIN_USER), body: '{}' });
    assert.equal(issued.status, 201, await issued.clone().text());
    assert.equal(await works(moToken.token), 200, 'issuing the link ends nothing yet');

    const url = String((await json(issued))['url']);
    const done = await harness.request('/auth/v1/reset/complete', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ token: url.slice(url.indexOf('#reset=') + '#reset='.length), password: NEW_PASSWORD }) });
    assert.equal(done.status, 200, await done.clone().text());

    assert.equal(await works(moToken.token), 401);
    assertEnded(moToken.id);
  });


  it('is only paused by a disable, and works again once they are enabled', async () => {
    const moToken = await token(await signIn(harness, MEMBER_USER));
    const set = async (verb: 'disable' | 'enable') => {
      const reply = await harness.request(`/control/v1/users/${MEMBER_USER}/${verb}`, { method: 'POST', headers: await signIn(harness, ADMIN_USER) });
      assert.equal(reply.status, 200, await reply.clone().text());
    };

    await set('disable');
    assert.equal(await works(moToken.token), 401);
    assert.equal(record(moToken.id)?.status, 'active');

    await set('enable');
    assert.equal(await works(moToken.token), 200);
  });

  it('outlives one session, and signing out the others', async () => {
    const mo = await signIn(harness, MEMBER_USER);
    await signIn(harness, MEMBER_USER);
    const moToken = await token(mo);

    const others = await harness.request('/control/v1/sessions', { method: 'DELETE', headers: mo });
    assert.equal(others.status, 200, await others.clone().text());

    assert.equal(await works(moToken.token), 200);
  });
});
