// A deprovision that re-secrets the leaver's keys reveals each new token once,
// in its reply. Once the commit has landed, nothing the reply still reads may
// fail it: the offboarding would stand and the tokens would be lost.

import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { ADMIN_USER, bearer, accessHarness, signIn, type AccessHarness } from '../control-plane.fixtures.js';
import { USER_ACTIVITY_KIND } from './activity.js';
import { json, masterPage } from './identity.fixtures.js';

describe('deprovision: the revealed tokens survive a failed read after the commit', () => {
  let harness: AccessHarness;
  beforeAll(async () => {
    harness = await accessHarness();
  });
  afterAll(async () => {
    await harness.close();
  });

  it('returns the new secret of a management key the leaver held though their sign-in activity cannot be read once they are deprovisioned', async () => {
    const ada = await signIn(harness, ADMIN_USER);
    const minted = await harness.request('/control/v1/management-keys', {
      method: 'POST',
      headers: ada,
      body: JSON.stringify({ name: 'ada-scripts', grants: [{ permissions: ['management_keys.read'], scope: {} }] }),
    });
    const scripts = await json(minted);
    assert.equal(minted.status, 201, JSON.stringify(scripts));
    const master = await masterPage(harness);
    const plan = await json(await harness.request(`/control/v1/users/${ADMIN_USER}/offboarding`, { headers: master }));

    const ephemeral = harness.store.ephemeral as { get: typeof harness.store.ephemeral.get };
    const read = ephemeral.get;
    const deprovisioned = () => harness.runtime.service.model().identity.users.get(ADMIN_USER)?.status === 'deprovisioned';
    ephemeral.get = async (namespace, kind, id, now) => {
      if (kind === USER_ACTIVITY_KIND && deprovisioned()) throw new Error('the ephemeral store is unreachable');
      return read(namespace, kind, id, now);
    };
    try {
      const done = await harness.request(`/control/v1/users/${ADMIN_USER}/deprovision`, { method: 'POST', headers: master, body: JSON.stringify({ planDigest: plan['planDigest'], keys: {} }) });
      const body = await json(done);
      assert.equal(done.status, 200, JSON.stringify(body));
      assert.ok(deprovisioned());
      const revealed = (body['revealed'] as { keyId: string; token: string }[]).find((entry) => entry.keyId === scripts['id']);
      assert.ok(revealed !== undefined, 'the rotated key is in the reply');
      const me = await harness.request('/control/v1/me', { headers: bearer(revealed.token) });
      assert.equal(me.status, 200, 'and its token is the one that works');
      const reread = await harness.request(`/control/v1/users/${ADMIN_USER}`, { headers: master });
      assert.ok(reread.status >= 500, 'a read of the activity after the commit would have failed the reply');
    } finally {
      ephemeral.get = read;
    }
  });
});
