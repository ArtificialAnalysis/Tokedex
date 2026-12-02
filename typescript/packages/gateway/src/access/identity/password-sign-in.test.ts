// Password sign-in through the assembled root: uniform refusals, progressive
// delay without lockout, bounded denial journaling, step-up by password, a
// person changing their own password, a proof of a password that a reset (or
// a disable) overtook while it was checked, a request from a session ended
// after it signed in, and the rules that keep local passwords from outliving
// single sign-on and off plain http.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll as after, beforeAll as before, beforeEach, describe, it, vi, onTestFinished } from 'vitest';
import type { TestContext } from 'vitest';
import { fileURLToPath } from 'node:url';
import type { AccessStore, StoredEntity } from '@tokedex/ports';
import { ADMIN_USER, MEMBER_USER, PLANE_ENV, accessHarness, seedIdentity, signIn, type AccessHarness } from '../control-plane.fixtures.js';
import { STEP_UP_WINDOW_MS } from '../contract/index.js';
import { USER_ACTIVITY_KIND } from './activity.js';
import { GOOD_PASSWORD, JSON_POST, errorCode, journaled, json, masterPage, pageOf, passwordLogin, refresh, setPassword, signInWithPassword } from './identity.fixtures.js';
import { PASSWORD_PEPPER_FILE } from './password-pepper.js';
import { PAIR_FREE_FAILURES } from './throttle.js';

const MO = 'mo@example.test';

async function linkIdentity(harness: AccessHarness, userId: string): Promise<void> {
  const at = new Date(harness.now).toISOString();
  await harness.store.commit(`link-${userId}`, [{
    op: 'put_entity',
    entity: {
      namespace: 'identity', kind: 'oidc_identity', id: 'idn_01J9ZX0000000000000000KNK1', uniqueKey: 'oidc:test-link', parentId: userId, status: 'linked',
      body: { userId, providerId: 'corp', issuer: 'https://idp.example.test', subject: 'mo-at-corp', linkedAt: harness.now },
      createdAt: at, updatedAt: at, deletedAt: null,
    },
    expectedRevision: null,
  }]);
  await refresh(harness);
}

/** An administrator issues Mo a reset link, and Mo completes it with `password`. */
async function resetMo(harness: AccessHarness, password: string): Promise<void> {
  const issued = await harness.request(`/control/v1/users/${MEMBER_USER}/password-reset`, { method: 'POST', headers: await signIn(harness, ADMIN_USER), body: '{}' });
  assert.equal(issued.status, 201, await issued.clone().text());
  const url = String((await json(issued))['url']);
  const token = url.slice(url.indexOf('#reset=') + '#reset='.length);
  const done = await harness.request('/auth/v1/reset/complete', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ token, password }) });
  assert.equal(done.status, 200, await done.clone().text());
}

/**
 * A change a session asked for that a commit since the gate let it in ended:
 * the mutation judges the session again on that commit and refuses it as it
 * would any request from an ended session.
 */
async function assertSessionEnded(reply: Response): Promise<void> {
  assert.equal(reply.status, 401, await reply.clone().text());
  assert.equal(await errorCode(reply), 'Unauthorized');
  assert.equal(reply.headers.get('set-cookie'), null);
}

describe('password sign-in', () => {
  let harness: AccessHarness;
  beforeEach(async () => {
    await harness?.close();
    harness = await accessHarness();
    await setPassword(harness, MEMBER_USER);
  });
  after(async () => {
    await harness.close();
  });

  it('signs a person in with a rotated session and shows past failures once', async () => {
    assert.equal((await passwordLogin(harness, MO, 'wrong wrong wrong wrong')).status, 401);
    const response = await passwordLogin(harness, 'MO@example.test', GOOD_PASSWORD);
    assert.equal(response.status, 200);
    const body = await json(response.clone());
    assert.equal(body['failedSinceLastSignIn'], 1);
    assert.match(response.headers.get('set-cookie') ?? '', /HttpOnly; SameSite=Strict/);
    const page = await pageOf(response);
    const me = await json(await harness.request('/control/v1/me', { headers: page }));
    assert.equal(me['id'], MEMBER_USER);
    assert.equal((await json(await passwordLogin(harness, MO, GOOD_PASSWORD)))['failedSinceLastSignIn'], 0);
  });

  it('says so when a failure or a sign-in cannot be noted, so a missing "someone tried your account" is never silent', async () => {
    const ephemeral = harness.runtime.service.store.ephemeral as { compareAndSet: typeof harness.store.ephemeral.compareAndSet; putIfAbsent: typeof harness.store.ephemeral.putIfAbsent };
    const { compareAndSet, putIfAbsent } = ephemeral;
    // Every write of the activity record loses its race.
    ephemeral.compareAndSet = (namespace, kind, id, version, next) => (kind === USER_ACTIVITY_KIND ? Promise.resolve(false) : compareAndSet.call(ephemeral, namespace, kind, id, version, next));
    ephemeral.putIfAbsent = (draft) => (draft.kind === USER_ACTIVITY_KIND ? Promise.resolve(undefined) : putIfAbsent.call(ephemeral, draft));
    try {
      assert.equal((await passwordLogin(harness, MO, 'wrong wrong wrong wrong')).status, 401);
      assert.equal((await passwordLogin(harness, MO, GOOD_PASSWORD)).status, 200, 'activity never refuses a sign-in');
    } finally {
      ephemeral.compareAndSet = compareAndSet;
      ephemeral.putIfAbsent = putIfAbsent;
    }
    const warned = harness.warnings.filter((line) => line.includes(MEMBER_USER) || line.includes('activity record'));
    assert.equal(warned.length, 2, warned.join('\n'));
    assert.match(warned[0]!, /a failed password sign-in could not be noted for usr_\w+, so their next sign-in will not tell them of it/);
    assert.match(warned[1]!, /a sign-in could not be noted in the activity record/);
  });


  it('slows guesses progressively and never locks the owner out', async () => {
    harness.peer = '203.0.113.7';
    for (let attempt = 0; attempt < PAIR_FREE_FAILURES + 1; attempt += 1) assert.equal((await passwordLogin(harness, MO, 'guess guess guess guess')).status, 401);
    const throttled = await passwordLogin(harness, MO, GOOD_PASSWORD);
    assert.equal(throttled.status, 429);
    assert.equal(await errorCode(throttled), 'too_many_attempts');
    assert.equal(throttled.headers.get('retry-after'), '1');
    // An unknown address is throttled exactly alike.
    for (let attempt = 0; attempt < PAIR_FREE_FAILURES + 1; attempt += 1) await passwordLogin(harness, 'ghost@example.test', 'guess guess guess guess');
    assert.equal((await passwordLogin(harness, 'ghost@example.test', 'guess guess guess guess')).status, 429);
    // The delay ends; the owner signs in, and success clears the count.
    harness.now += 1_000;
    assert.equal((await passwordLogin(harness, MO, GOOD_PASSWORD)).status, 200);
    // Another address was never slowed.
    harness.peer = '198.51.100.9';
    assert.equal((await passwordLogin(harness, MO, GOOD_PASSWORD)).status, 200);
  });

  it('pair-lockout-known-device: behind a shared proxy a stranger cannot keep the owner out of a browser they signed in on', async () => {
    // docker-proxy with no trusted proxy: every client, stranger and owner alike, is this peer.
    harness.peer = '172.17.0.1';
    const signedIn = await passwordLogin(harness, MO, GOOD_PASSWORD);
    assert.equal(signedIn.status, 200);
    const device = signedIn.headers.getSetCookie().find((value) => /^tokedex_kd_/.test(value));
    assert.ok(device !== undefined, 'a password sign-in makes the browser a known device');
    assert.match(device, /HttpOnly; SameSite=Strict/);
    const known = { cookie: device.split(';')[0]! };
    // The stranger uses up the free tries, then guesses whenever the delay ends, round after round.
    for (let attempt = 0; attempt < PAIR_FREE_FAILURES + 1; attempt += 1) assert.equal((await passwordLogin(harness, MO, `stranger opening ${attempt} xxxxx`)).status, 401);
    for (let round = 0; round < 6; round += 1) {
      harness.now += 60_000;
      assert.equal((await passwordLogin(harness, MO, `stranger guess ${round} xxxxxx`)).status, 401);
      assert.equal((await passwordLogin(harness, MO, GOOD_PASSWORD)).status, 429, 'a browser the owner never used waits');
      assert.equal((await passwordLogin(harness, MO, GOOD_PASSWORD, known)).status, 200, 'the owner\'s own browser gets in every time');
    }
  });

  it('pair-race: concurrent guesses are counted before their hashes, so a burst gets only the free tries', async () => {
    harness.peer = '172.17.0.1';
    const burst = await Promise.all(Array.from({ length: 30 }, (_, index) => passwordLogin(harness, MO, `concurrent guess ${index} xxxx`)));
    assert.equal(burst.filter((response) => response.status === 401).length, PAIR_FREE_FAILURES + 1);
    assert.equal(burst.filter((response) => response.status === 429).length, 30 - PAIR_FREE_FAILURES - 1);
  });

  it('auth-denied-flood-bounded: many strangers\' failures journal a bounded number of denials', async () => {
    harness.peer = '192.0.2.1';
    for (let index = 0; index < 40; index += 1) {
      harness.peer = `192.0.2.${index + 1}`;
      assert.equal((await passwordLogin(harness, `stranger${index}@example.test`, 'guess guess guess guess')).status, 401);
    }
    const denials = await journaled(harness, (record) => record['eventType'] === 'control.auth.denied' && (record['data'] as { routeTemplate?: string }).routeTemplate === '/auth/v1/password/login');
    assert.ok(denials.length >= 1 && denials.length <= 2, `${denials.length} denial events for 40 failures`);
    assert.equal(JSON.stringify(await harness.journal()).includes('stranger'), false, 'no tried address reaches the journal');
  });

  it('refuses a person with a live identity-provider link unless break-glass or allowed', async () => {
    await linkIdentity(harness, MEMBER_USER);
    assert.equal((await passwordLogin(harness, MO, GOOD_PASSWORD)).status, 401);
  });

  it('says on the profile whether the person can confirm it is them with a password, and sends them to their provider when they cannot', async () => {
    const page = await signInWithPassword(harness, MO);
    const reauth = (password: string) => harness.request('/auth/v1/password/reauth', { method: 'POST', headers: page, body: JSON.stringify({ password }) });
    const profile = async () => json(await harness.request('/control/v1/profile', { headers: page }));
    assert.deepEqual([(await profile())['hasPassword'], (await profile())['stepUpByPassword']], [true, true]);

    // Linked to a provider, the password is still stored but no longer signs in.
    await linkIdentity(harness, MEMBER_USER);
    assert.deepEqual([(await profile())['hasPassword'], (await profile())['stepUpByPassword']], [true, false]);
    for (const password of [GOOD_PASSWORD, 'not it not it not it']) {
      const refused = await reauth(password);
      assert.equal(refused.status, 403, password);
      assert.equal(await errorCode(refused), 'sso_required', password);
    }

    // And with the password gone, as the link flow removes it.
    const at = new Date(harness.now).toISOString();
    const credential = await harness.store.getEntity('identity', 'credential', MEMBER_USER);
    await harness.store.commit('drop-password', [{
      op: 'put_entity',
      entity: { namespace: 'identity', kind: 'credential', id: MEMBER_USER, uniqueKey: null, parentId: null, status: null, body: { password: null, reset: null }, createdAt: at, updatedAt: at, deletedAt: null },
      expectedRevision: credential?.recordRevision ?? null,
    }]);
    await refresh(harness);
    assert.deepEqual([(await profile())['hasPassword'], (await profile())['stepUpByPassword']], [false, false]);
    const refused = await reauth(GOOD_PASSWORD);
    assert.equal(refused.status, 403);
    assert.equal(await errorCode(refused), 'sso_required');
  });

  it('refuses everyone but break-glass while single sign-on is required', async () => {
    const at = new Date(harness.now).toISOString();
    await harness.store.commit('sso-required', [{
      op: 'put_entity',
      entity: { namespace: 'identity', kind: 'settings', id: 'set_default', uniqueKey: null, parentId: null, status: null, body: { ssoRequired: true }, createdAt: at, updatedAt: at, deletedAt: null },
      expectedRevision: null,
    }]);
    await refresh(harness);
    assert.equal((await passwordLogin(harness, MO, GOOD_PASSWORD)).status, 401);
  });

  it('refuses a password over plain http to a remote address without the opt-in', async () => {
    const strict = await accessHarness({ planeEnv: { ...PLANE_ENV, TOKEDEX_ALLOW_HTTP_SIGN_IN: '' } });
    try {
      await setPassword(strict, MEMBER_USER);
      const refused = await passwordLogin(strict, MO, GOOD_PASSWORD);
      assert.equal(refused.status, 403);
      assert.equal(await errorCode(refused), 'insecure_transport');
      // Every other route that carries a password is held to the same rule.
      const page = await signIn(strict, MEMBER_USER);
      for (const [path, body] of [
        ['/auth/v1/password/reauth', { password: GOOD_PASSWORD }],
        ['/control/v1/profile/password', { currentPassword: GOOD_PASSWORD, newPassword: 'a whole new passphrase here' }],
      ] as const) {
        const response = await strict.request(path, { method: 'POST', headers: page, body: JSON.stringify(body) });
        assert.equal(await errorCode(response), 'insecure_transport', path);
      }
    } finally {
      await strict.close();
    }
    const firstRun = await accessHarness({ fresh: true, planeEnv: { ...PLANE_ENV, TOKEDEX_ALLOW_HTTP_SIGN_IN: '' } });
    try {
      const master = await masterPage(firstRun);
      const created = await firstRun.request('/control/v1/profile', { method: 'POST', headers: master, body: JSON.stringify({ displayName: 'Fatima Okafor', email: 'fatima@example.test', password: GOOD_PASSWORD }) });
      assert.equal(await errorCode(created), 'insecure_transport');
      assert.equal(firstRun.runtime.service.model().identity.users.size, 0);
    } finally {
      await firstRun.close();
    }
  });
});

describe('password step-up and a person\'s own password', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness();
    await setPassword(harness, MEMBER_USER);
    await setPassword(harness, ADMIN_USER, 'ada has a long passphrase');
  });
  after(async () => {
    await harness.close();
  });

  it('re-authenticates by password, rotating the session and opening the step-up window', async () => {
    const page = await signInWithPassword(harness, MO);
    harness.now += STEP_UP_WINDOW_MS + 1;
    const stale = await harness.request('/control/v1/management-keys', { method: 'POST', headers: page, body: JSON.stringify({ name: 'mine', personal: true, preset: 'viewer', expiresIn: '30d' }) });
    assert.equal(await errorCode(stale), 'reauthentication_required');
    const wrong = await harness.request('/auth/v1/password/reauth', { method: 'POST', headers: page, body: JSON.stringify({ password: 'not it not it not it' }) });
    assert.equal(wrong.status, 401);
    const reauth = await harness.request('/auth/v1/password/reauth', { method: 'POST', headers: page, body: JSON.stringify({ password: GOOD_PASSWORD }) });
    assert.equal(reauth.status, 200, await reauth.clone().text());
    const fresh = await pageOf(reauth);
    assert.notEqual(fresh['cookie'], page['cookie']);
    assert.equal((await harness.request('/control/v1/me', { headers: page })).status, 401, 'the old cookie is gone');
    const minted = await harness.request('/control/v1/management-keys', { method: 'POST', headers: fresh, body: JSON.stringify({ name: 'mine', personal: true, grants: [{ permissions: ['management_keys.read'], scope: { self: true } }], expiresIn: '30d' }) });
    assert.equal(minted.status, 201, await minted.clone().text());
  });

  it('steps up by password only while password sign-in is allowed for the person', async () => {
    const page = await signInWithPassword(harness, MO);
    const settings = async (body: Record<string, unknown>) => {
      const at = new Date(harness.now).toISOString();
      const existing = await harness.store.getEntity('identity', 'settings', 'set_default');
      await harness.store.commit(`settings-${JSON.stringify(body)}`, [{
        op: 'put_entity',
        entity: { namespace: 'identity', kind: 'settings', id: 'set_default', uniqueKey: null, parentId: null, status: null, body: body as never, createdAt: at, updatedAt: at, deletedAt: null },
        expectedRevision: existing?.recordRevision ?? null,
      }]);
      await refresh(harness);
    };
    // Single sign-on becomes required after the session began.
    await settings({ ssoRequired: true });
    try {
      const refused = await harness.request('/auth/v1/password/reauth', { method: 'POST', headers: page, body: JSON.stringify({ password: GOOD_PASSWORD }) });
      assert.equal(refused.status, 403);
      assert.equal(await errorCode(refused), 'sso_required');
      // Any password, however often: the profile already tells the person a
      // password cannot confirm it is them, so no refusal counts as an attempt.
      for (let attempt = 0; attempt < PAIR_FREE_FAILURES + 3; attempt += 1) {
        const wrong = await harness.request('/auth/v1/password/reauth', { method: 'POST', headers: page, body: JSON.stringify({ password: `not it ${attempt} not it not it` }) });
        assert.equal(wrong.status, 403, `attempt ${attempt}`);
        assert.equal(await errorCode(wrong), 'sso_required', `attempt ${attempt}`);
      }
    } finally {
      await settings({ ssoRequired: false });
    }
    // At once, with no delay to wait out.
    assert.equal((await harness.request('/auth/v1/password/reauth', { method: 'POST', headers: page, body: JSON.stringify({ password: GOOD_PASSWORD }) })).status, 200);
  });

  it('changes a password: the current one first, and every other session ends', async () => {
    const one = await signInWithPassword(harness, MO);
    const two = await signInWithPassword(harness, MO);
    const wrong = await harness.request('/control/v1/profile/password', { method: 'POST', headers: one, body: JSON.stringify({ currentPassword: 'nope nope nope nope', newPassword: 'a whole new passphrase here' }) });
    // Not a 401: a client reads that as its session having ended, and this one has not.
    assert.equal(wrong.status, 400);
    assert.deepEqual(((await wrong.json()) as { error: { code: string; param: string } }).error, { message: 'that is not your current password', type: 'invalid_request_error', code: 'current_password_incorrect', param: 'currentPassword' });
    assert.equal((await harness.request('/control/v1/me', { headers: one })).status, 200, 'the session that sent it still works');
    const changed = await harness.request('/control/v1/profile/password', { method: 'POST', headers: one, body: JSON.stringify({ currentPassword: GOOD_PASSWORD, newPassword: 'a whole new passphrase here' }) });
    assert.equal(changed.status, 200, await changed.clone().text());
    const kept = await pageOf(changed);
    assert.equal((await harness.request('/control/v1/me', { headers: kept })).status, 200);
    assert.equal((await harness.request('/control/v1/me', { headers: two })).status, 401, 'the other session ended');
    assert.equal((await passwordLogin(harness, MO, 'a whole new passphrase here')).status, 200);
  });

  it('sso-user-cannot-add-password: a person signing in through a provider cannot add a local password', async () => {
    await setPassword(harness, MEMBER_USER, 'temporary pass phrase');
    const page = await signInWithPassword(harness, MO, 'temporary pass phrase');
    // The person is linked to a provider after they signed in, and their
    // password is gone (as the link flow removes it).
    await linkIdentity(harness, MEMBER_USER);
    const at = new Date(harness.now).toISOString();
    const credential = await harness.store.getEntity('identity', 'credential', MEMBER_USER);
    await harness.store.commit('drop-password', [{
      op: 'put_entity',
      entity: { namespace: 'identity', kind: 'credential', id: MEMBER_USER, uniqueKey: null, parentId: null, status: null, body: { password: null, reset: null }, createdAt: at, updatedAt: at, deletedAt: null },
      expectedRevision: credential?.recordRevision ?? null,
    }]);
    await refresh(harness);
    const added = await harness.request('/control/v1/profile/password', { method: 'POST', headers: page, body: JSON.stringify({ newPassword: 'a local way around sso' }) });
    assert.equal(added.status, 403);
    assert.equal(await errorCode(added), 'sso_required');
    // Nor can an administrator hand them a reset link.
    const admin = await signInWithPassword(harness, 'ada@example.test', 'ada has a long passphrase');
    const link = await harness.request(`/control/v1/users/${MEMBER_USER}/password-reset`, { method: 'POST', headers: admin, body: '{}' });
    assert.equal(link.status, 403);
    assert.equal(await errorCode(link), 'sso_required');
    const profile = await json(await harness.request('/control/v1/profile', { headers: page }));
    assert.equal(profile['mayHoldPassword'], false);
  });

  it('never reads a session or an address from a cross-site form post', async () => {
    const cross = await harness.request('/auth/v1/password/login', { method: 'POST', headers: { ...JSON_POST, origin: 'http://evil.test' }, body: JSON.stringify({ email: MO, password: GOOD_PASSWORD }) });
    assert.equal(cross.status, 403);
    assert.equal(await errorCode(cross), 'csrf_failed');
    const form = await harness.request('/auth/v1/password/login', { method: 'POST', headers: { origin: JSON_POST.origin, 'content-type': 'application/x-www-form-urlencoded' }, body: `email=${MO}&password=x` });
    assert.equal(form.status, 400);
  });
});

describe('a password proof overtaken by a reset or a disable', () => {
  const RESET_PASSWORD = 'the owner reset to this one';
  let harness: AccessHarness;
  beforeEach(async () => {
    await harness?.close();
    harness = await accessHarness();
    await setPassword(harness, MEMBER_USER);
  });
  after(async () => {
    await harness.close();
  });

  interface Hold {
    /** Resolves while the flow is held. */
    readonly reached: Promise<void>;
    release(): void;
  }

  function gate(): { readonly hold: Hold; readonly reach: () => void; readonly passed: Promise<void> } {
    let reach!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((resolve) => { reach = resolve; });
    const passed = new Promise<void>((resolve) => { release = resolve; });
    return { hold: { reached, release }, reach, passed };
  }

  /** Hold the flow once it has read Mo's credential, before its hash runs. */
  function holdCredentialRead(t: TestContext): Hold {
    const identity = harness.plane.identity;
    const original = identity.readCredential;
    const { hold, reach, passed } = gate();
    let armed = true;
    // node:test restored a case's `t.mock` replacements when the case ended.
    onTestFinished(() => { vi.restoreAllMocks(); });
    vi.spyOn(identity, 'readCredential').mockImplementation(async (...args: Parameters<typeof original>) => {
      const credential = await original.apply(identity, args);
      if (armed && args[0] === MEMBER_USER) {
        armed = false;
        reach();
        await passed;
      }
      return credential;
    });
    return hold;
  }

  /** Hold the flow once its check of the old password has succeeded, as a slow or queued hash would. */
  function holdVerdict(t: TestContext): Hold {
    const hasher = harness.plane.identity.hasher;
    const original = hasher.verify;
    const { hold, reach, passed } = gate();
    let armed = true;
    // node:test restored a case's `t.mock` replacements when the case ended.
    onTestFinished(() => { vi.restoreAllMocks(); });
    vi.spyOn(hasher, 'verify').mockImplementation(async (...args: Parameters<typeof original>) => {
      const ok = await original.apply(hasher, args);
      if (armed && ok && args[0] === GOOD_PASSWORD) {
        armed = false;
        reach();
        await passed;
      }
      return ok;
    });
    return hold;
  }

  async function sessionsOfMo(): Promise<readonly string[]> {
    return (await harness.plane.sessions.list(MEMBER_USER)).map((session) => session.id);
  }

  /** Start `flow`, hold it at `hold`, reset Mo's password, then let it finish: the reply, and Mo's sessions just before. */
  async function overtakenByReset(t: TestContext, holdAt: (t: TestContext) => Hold, flow: () => Promise<Response>): Promise<{ readonly reply: Response; readonly sessions: readonly string[] }> {
    const hold = holdAt(t);
    const pending = flow();
    await hold.reached;
    await resetMo(harness, RESET_PASSWORD);
    const sessions = await sessionsOfMo();
    hold.release();
    return { reply: await pending, sessions };
  }

  async function assertRefused(reply: Response): Promise<void> {
    assert.equal(reply.status, 401, await reply.clone().text());
    assert.equal(await errorCode(reply), 'invalid_credentials');
    assert.equal(reply.headers.get('set-cookie'), null);
  }

  for (const [where, holdAt] of [['its credential was read', holdCredentialRead], ['its password was checked', holdVerdict]] as const) {
    it(`refuses a sign-in held after ${where} while a reset committed, with the uniform 401 and no session`, async (t) => {
      const before = await signInWithPassword(harness, MO);
      const { reply, sessions } = await overtakenByReset(t, holdAt, () => passwordLogin(harness, MO, GOOD_PASSWORD));
      await assertRefused(reply);
      assert.equal((await harness.request('/control/v1/me', { headers: before })).status, 401, 'the reset ended the sessions that existed');
      assert.deepEqual(await sessionsOfMo(), sessions, 'no session was written for the old password');
      assert.equal((await passwordLogin(harness, MO, RESET_PASSWORD)).status, 200);
      assert.equal((await passwordLogin(harness, MO, GOOD_PASSWORD)).status, 401);
    });

    it(`refuses a step-up held after ${where} while a reset committed`, async (t) => {
      const before = await signInWithPassword(harness, MO);
      const { reply, sessions } = await overtakenByReset(t, holdAt, () => harness.request('/auth/v1/password/reauth', { method: 'POST', headers: before, body: JSON.stringify({ password: GOOD_PASSWORD }) }));
      await assertRefused(reply);
      assert.deepEqual(await sessionsOfMo(), sessions, 'the ended session was not replaced by a stepped-up one');
    });

    it(`refuses a password change held after ${where} while a reset committed, and keeps the reset password`, async (t) => {
      const before = await signInWithPassword(harness, MO);
      const chosen = 'the old password holder chose this';
      const { reply, sessions } = await overtakenByReset(t, holdAt, () => harness.request('/control/v1/profile/password', { method: 'POST', headers: before, body: JSON.stringify({ currentPassword: GOOD_PASSWORD, newPassword: chosen }) }));
      await assertSessionEnded(reply);
      assert.deepEqual(await sessionsOfMo(), sessions);
      assert.equal((await passwordLogin(harness, MO, RESET_PASSWORD)).status, 200, 'the reset password still works');
      assert.equal((await passwordLogin(harness, MO, chosen)).status, 401);
    });
  }

  it('refuses a sign-in that upgrades the hash it checked when a reset committed meanwhile, and leaves the reset password', async (t) => {
    // node:test restored a case's `t.mock` replacements when the case ended.
    onTestFinished(() => { vi.restoreAllMocks(); });
    vi.spyOn(harness.plane.identity.hasher, 'needsRehash').mockImplementation(() => true);
    const { reply, sessions } = await overtakenByReset(t, holdVerdict, () => passwordLogin(harness, MO, GOOD_PASSWORD));
    await assertRefused(reply);
    assert.deepEqual(await sessionsOfMo(), sessions);
    assert.equal((await passwordLogin(harness, MO, RESET_PASSWORD)).status, 200, 'the upgrade did not write over the reset password');
    assert.equal((await passwordLogin(harness, MO, GOOD_PASSWORD)).status, 401);
  });


  it('refuses a sign-in in flight when the person is disabled with the uniform 401, never a 500', async (t) => {
    const hold = holdVerdict(t);
    const login = passwordLogin(harness, MO, GOOD_PASSWORD);
    await hold.reached;
    const disabled = await harness.request(`/control/v1/users/${MEMBER_USER}/disable`, { method: 'POST', headers: await signIn(harness, ADMIN_USER), body: '{}' });
    assert.equal(disabled.status, 200, await disabled.clone().text());
    hold.release();
    await assertRefused(await login);
    assert.deepEqual(await sessionsOfMo(), []);
  });
});

describe('a session an administrator ends after it signed a request in', () => {
  let harness: AccessHarness;
  beforeEach(async () => {
    await harness?.close();
    harness = await accessHarness();
  });
  after(async () => {
    await harness.close();
  });

  /** Once Mo's session has signed in a request to `path`, and before the route runs, run `act`; whether it ran. */
  function afterSignedIn(t: TestContext, path: string, act: () => Promise<void>): () => boolean {
    const sessions = harness.plane.sessions;
    const original = sessions.resolve;
    let armed = true;
    // node:test restored a case's `t.mock` replacements when the case ended.
    onTestFinished(() => { vi.restoreAllMocks(); });
    vi.spyOn(sessions, 'resolve').mockImplementation(async (...args: Parameters<typeof original>) => {
      const resolved = await original.apply(sessions, args);
      if (armed && args[0].req.path.endsWith(path)) {
        armed = false;
        await act();
      }
      return resolved;
    });
    return () => !armed;
  }

  async function signOutMoEverywhere(): Promise<void> {
    const ended = await harness.request(`/control/v1/users/${MEMBER_USER}/sessions`, { method: 'DELETE', headers: await signIn(harness, ADMIN_USER) });
    assert.equal(ended.status, 200, await ended.clone().text());
  }

  async function disableMo(): Promise<void> {
    const disabled = await harness.request(`/control/v1/users/${MEMBER_USER}/disable`, { method: 'POST', headers: await signIn(harness, ADMIN_USER), body: '{}' });
    assert.equal(disabled.status, 200, await disabled.clone().text());
  }

  async function assertNotReplaced(): Promise<void> {
    assert.deepEqual(await harness.plane.sessions.list(MEMBER_USER), [], 'the ended session was not replaced');
  }


  for (const [what, act] of [['signs them out everywhere', signOutMoEverywhere], ['disables them', disableMo]] as const) {
    it(`sets no first password from a session that ended when an administrator ${what}`, async (t) => {
      const mo = await signIn(harness, MEMBER_USER);
      assert.equal((await harness.plane.identity.readCredential(MEMBER_USER))?.password ?? null, null, 'the session is the only proof Mo has');
      const ran = afterSignedIn(t, '/control/v1/profile/password', act);
      const reply = await harness.request('/control/v1/profile/password', { method: 'POST', headers: mo, body: JSON.stringify({ newPassword: 'whoever held the session chose this' }) });
      assert.equal(ran(), true);
      await assertSessionEnded(reply);
      await assertNotReplaced();
      assert.equal((await harness.plane.identity.readCredential(MEMBER_USER))?.password ?? null, null, 'no password was set');
    });
  }

  it('mints no personal access token from a session that ended when its password was reset', async (t) => {
    await setPassword(harness, MEMBER_USER);
    const mo = await signInWithPassword(harness, MO);
    const heldByMo = () => [...harness.runtime.service.model().records.values()].filter((record) => record.heldBy?.userId === MEMBER_USER).map((record) => record.keyId);
    const held = heldByMo();
    const ran = afterSignedIn(t, '/control/v1/management-keys', () => resetMo(harness, 'the owner reset to this one'));
    const reply = await harness.request('/control/v1/management-keys', { method: 'POST', headers: mo, body: JSON.stringify({ name: 'kept', personal: true, grants: [{ permissions: ['management_keys.read'], scope: { self: true } }], expiresIn: '30d' }) });
    assert.equal(ran(), true);
    await assertSessionEnded(reply);
    assert.deepEqual(heldByMo(), held, 'no token outlives the reset');
  });

});

describe('the pepper a recreated gateway finds', () => {
  it('pepper-missing-refuses-boot: passwords in the store and no pepper refuse the boot, and no new pepper is written', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aa-pepper-boot-'));
    const { TOKEDEX_PASSWORD_PEPPER: _explicit, ...fileEnv } = PLANE_ENV;
    const envIn = (auth: string) => ({ ...fileEnv, TOKEDEX_VERIFIER_ROOT_DIR: join(dir, auth) });
    try {
      const first = await accessHarness({ planeEnv: envIn('first') });
      let credential: StoredEntity | undefined;
      try {
        await setPassword(first, MEMBER_USER);
        credential = await first.store.getEntity('identity', 'credential', MEMBER_USER);
      } finally {
        await first.close();
      }
      assert.ok(credential !== undefined);
      const { recordRevision: _revision, ...carried } = credential;
      const seed = async (store: AccessStore) => {
        await seedIdentity(store);
        await store.commit('carry-password', [{ op: 'put_entity', entity: carried, expectedRevision: null }]);
      };
      // The same auth directory, as a restart or a volume gives: the password still works.
      const restarted = await accessHarness({ planeEnv: envIn('first'), seed });
      try {
        assert.equal((await passwordLogin(restarted, MO, GOOD_PASSWORD)).status, 200);
      } finally {
        await restarted.close();
      }
      // A recreated container with nothing on a volume: an empty auth directory.
      // A pepper lost for good is replaced under a new version: a new
      // version-1 pepper would be refused for the one the store remembers.
      await assert.rejects(accessHarness({ planeEnv: envIn('recreated'), seed }), /holds passwords made under a pepper.*set TOKEDEX_PASSWORD_PEPPER to a new pepper under a new version, above every one it had: 2:<64 hex characters>/s);
      assert.equal(existsSync(join(dir, 'recreated', PASSWORD_PEPPER_FILE)), false, 'no new pepper was written');
      // A fresh install creates one.
      const fresh = await accessHarness({ planeEnv: envIn('fresh') });
      await fresh.close();
      assert.equal(existsSync(join(dir, 'fresh', PASSWORD_PEPPER_FILE)), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pepper-survives-compose: the self-host stack forwards the pepper and keeps its file on a volume every replica mounts', () => {
    const compose = readFileSync(fileURLToPath(new URL('../../../../../../compose.self-host.yaml', import.meta.url)), 'utf8');
    const gateway = compose.slice(compose.indexOf('\n  gateway:'));
    assert.match(gateway, /\n {6}- TOKEDEX_PASSWORD_PEPPER\n/);
    assert.match(gateway, /\n {6}- auth-data:\/home\/node\/\.tokedex\/auth\n/);
    assert.match(compose, /\nvolumes:\n(?: {2}\S+:\n)* {2}auth-data:\n/);
    const dockerfile = readFileSync(fileURLToPath(new URL('../../../../../../docker/gateway.Dockerfile', import.meta.url)), 'utf8');
    assert.match(dockerfile, /install -d -m 0700 \/home\/node\/\.tokedex\/auth/, 'the mount point exists in the image, so the volume starts out the gateway\'s');
  });
});
