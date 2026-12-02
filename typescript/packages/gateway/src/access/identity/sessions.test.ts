// Cookie sessions: bound to the credential they came from
// (session-dies-on-master-rotate, session-dies-on-key-rotate, and a person's
// to the epoch their sign-in proved), held to their timeouts, rotated rather
// than reused (session-fixation), capped, and named per instance
// (cookie-isolation).

import assert from 'node:assert/strict';
import { afterAll as after, beforeAll as before, describe, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { AccessStoreUnavailableError, createInMemoryAccessStore } from '@tokedex/ports';
import { formatAccessToken, parseAccessToken } from '../../auth/access-token.js';
import { computeMasterKeyVerifier } from '../../auth/master-key.js';
import { AccessApiError, PRINCIPAL_CAPS } from '../contract/index.js';
import {
  ADMIN_USER,
  ENV,
  MASTER_TOKEN,
  MASTER_VERIFIER,
  MEMBER_USER,
  ORIGIN,
  bearer,
  accessHarness,
  issueSession,
  mintManagementKey,
  sessionHeaders,
  signIn,
  userSubject,
  type AccessHarness,
} from '../control-plane.fixtures.js';
import { workspacesComposition } from '../access.fixtures.js';
import { bootAccessAuthority, startAccessRuntime } from '../runtime.js';
import { INVALID_SIGN_IN } from './auth-routes.js';
import { parseTrustedProxies } from './client-address.js';
import { createHttpGuards } from './http-guards.js';
import { DEFAULT_IDENTITY_SETTINGS } from './records.js';
import {
  BREAK_GLASS_ABSOLUTE_MS,
  BREAK_GLASS_IDLE_MS,
  MANAGEMENT_KEY_ABSOLUTE_MS,
  MANAGEMENT_KEY_IDLE_MS,
  MASTER_SESSION_PARENT,
  SESSION_KIND,
  SESSION_NAMESPACE,
  createSessionManager,
  identitySettings,
  sessionCookieName,
  sessionLimits,
  type SessionManager,
  type SessionSubject,
} from './sessions.js';

const MINUTE = 60_000;
const DEFAULT_SESSION_IDLE_MS = DEFAULT_IDENTITY_SETTINGS.sessionIdleMinutes * MINUTE;
const DEFAULT_SESSION_ABSOLUTE_MS = DEFAULT_IDENTITY_SETTINGS.sessionAbsoluteHours * 60 * MINUTE;

async function me(harness: AccessHarness, headers: Record<string, string>): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> {
  const response = await harness.request('/control/v1/me', { headers });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** A second manager over the same store, as a restarted gateway builds one. */
async function restartedManager(harness: AccessHarness, masterKeyVerifier: string, usersExist?: () => boolean): Promise<SessionManager> {
  return createSessionManager({
    service: harness.runtime.service,
    env: ENV,
    masterKeyVerifier,
    guards: createHttpGuards({ env: { TOKEDEX_PUBLIC_URL: ORIGIN }, bindHost: '127.0.0.1', warn: () => undefined }),
    trusted: parseTrustedProxies(''),
    now: () => harness.now,
    ...(usersExist === undefined ? {} : { usersExist: () => usersExist() }),
  });
}

/** Whether `manager` resolves the session these headers carry. */
async function resolves(manager: SessionManager, headers: Record<string, string>): Promise<boolean> {
  const app = new Hono();
  let found = false;
  app.get('/', async (c) => {
    found = (await manager.resolve(c)) !== undefined;
    return c.body(null, 204);
  });
  await app.request(`${ORIGIN}/`, { headers });
  return found;
}

describe('sessions: names and limits', () => {
  it('names the cookie per access store, and __Host- behind an https public URL', () => {
    const first = sessionCookieName('store-a', false);
    assert.match(first, /^tokedex_s_[a-z2-7]{8}$/);
    assert.equal(sessionCookieName('store-a', false), first);
    assert.notEqual(sessionCookieName('store-b', false), first);
    assert.equal(sessionCookieName('store-a', true), `__Host-${first}`);
  });

  it('gives the master key user timeouts while nobody has an account, and break-glass ones after', () => {
    const settings = identitySettings({ entities: new Map() });
    assert.deepEqual(settings, { idleMs: DEFAULT_SESSION_IDLE_MS, absoluteMs: DEFAULT_SESSION_ABSOLUTE_MS, sessionEpoch: 0, ssoRequired: false });
    assert.deepEqual(sessionLimits('master', { usersExist: false, settings }), { idleMs: DEFAULT_SESSION_IDLE_MS, absoluteMs: DEFAULT_SESSION_ABSOLUTE_MS });
    assert.deepEqual(sessionLimits('master', { usersExist: true, settings }), { idleMs: BREAK_GLASS_IDLE_MS, absoluteMs: BREAK_GLASS_ABSOLUTE_MS });
    assert.deepEqual(sessionLimits('user', { usersExist: true, settings }), { idleMs: DEFAULT_SESSION_IDLE_MS, absoluteMs: DEFAULT_SESSION_ABSOLUTE_MS });
    assert.deepEqual(sessionLimits('management_key', { usersExist: false, settings }), { idleMs: MANAGEMENT_KEY_IDLE_MS, absoluteMs: MANAGEMENT_KEY_ABSOLUTE_MS });
  });

});

describe('sessions: a person\'s session is bound to the epoch their sign-in proved', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness();
  });
  after(async () => {
    await harness.close();
  });

  /** What issuing a session for `subject` throws, from a request to the harness origin; undefined when it issues one. */
  async function refusalOf(subject: SessionSubject): Promise<unknown> {
    const app = new Hono();
    let refusal: unknown;
    app.post('/', async (c) => {
      try {
        await harness.plane.sessions.issue(c, subject, 'password');
      } catch (error) {
        refusal = error;
      }
      return c.body(null, 204);
    });
    await app.request(`${ORIGIN}/`, { method: 'POST' });
    return refusal;
  }

  function assertInvalidCredentials(refusal: unknown): void {
    assert.ok(refusal instanceof AccessApiError, String(refusal));
    assert.equal(refusal.code, 'invalid_credentials');
    assert.equal(refusal.message, INVALID_SIGN_IN);
  }

  it('refuses an epoch that has moved on, or a person no longer active, as the uniform invalid_credentials, writing nothing', async () => {
    const proved = userSubject(harness.plane, MEMBER_USER);
    const signedOut = await harness.request(`/control/v1/users/${MEMBER_USER}/sessions`, { method: 'DELETE', headers: await signIn(harness, ADMIN_USER) });
    assert.equal(signedOut.status, 200, await signedOut.clone().text());
    assertInvalidCredentials(await refusalOf(proved));
    assert.deepEqual(await harness.plane.sessions.list(MEMBER_USER), [], 'nothing was written');

    const current = userSubject(harness.plane, MEMBER_USER);
    assert.equal(current.authEpoch, proved.authEpoch + 1);
    assert.equal(await refusalOf(current), undefined, 'the epoch the sign-out wrote signs in');
    assert.equal((await harness.plane.sessions.list(MEMBER_USER)).length, 1);

    const disabled = await harness.request(`/control/v1/users/${MEMBER_USER}/disable`, { method: 'POST', headers: await signIn(harness, ADMIN_USER), body: '{}' });
    assert.equal(disabled.status, 200, await disabled.clone().text());
    assertInvalidCredentials(await refusalOf(userSubject(harness.plane, MEMBER_USER)));
    assert.deepEqual(await harness.plane.sessions.list(MEMBER_USER), []);
  });
});

describe('sessions: timeouts and rotation', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness();
  });
  after(async () => {
    await harness.close();
  });

  it('ends a user session after its idle time, and keeps one in use until its absolute end', async () => {
    const idle = await signIn(harness, MEMBER_USER);
    const busy = await signIn(harness, MEMBER_USER);
    const started = harness.now;
    harness.now += DEFAULT_SESSION_IDLE_MS - MINUTE;
    assert.equal((await me(harness, busy)).status, 200);
    harness.now += 2 * MINUTE;
    assert.equal((await me(harness, idle)).status, 401, 'idle past its limit');
    for (let at = harness.now; at < started + DEFAULT_SESSION_ABSOLUTE_MS; at += DEFAULT_SESSION_IDLE_MS - MINUTE) {
      harness.now = at;
      assert.equal((await me(harness, busy)).status, 200, `in use at +${(at - started) / MINUTE} min`);
    }
    harness.now = started + DEFAULT_SESSION_ABSOLUTE_MS;
    assert.equal((await me(harness, busy)).status, 401, 'past its absolute end, however busy');
  });

  it('holds a master session to break-glass timeouts once anyone has an account', async () => {
    const master = await signIn(harness, null);
    const view = (await me(harness, master)).body;
    assert.deepEqual([view['kind'], view['via'], view['breakGlass']], ['master', 'session', true]);
    harness.now += BREAK_GLASS_IDLE_MS + MINUTE;
    assert.equal((await me(harness, master)).status, 401);
  });

  it('keeps a solo master session on user timeouts, judged by the injected predicate', async () => {
    let usersExist = false;
    const solo = await restartedManager(harness, MASTER_VERIFIER, () => usersExist);
    const issued = await issueSolo(solo);
    harness.now += BREAK_GLASS_ABSOLUTE_MS + MINUTE;
    assert.equal(await resolves(solo, issued), true, 'solo: the user timeouts');
    usersExist = true;
    assert.equal(await resolves(solo, issued), false, 'the first account turns an open master session into break-glass');
  });

  it('replaces the session a sign-in arrives with (session-fixation)', async () => {
    const first = await issueSession(harness.plane, userSubject(harness.plane, ADMIN_USER), 'password');
    const second = await issueSession(harness.plane, userSubject(harness.plane, ADMIN_USER), 'password', undefined, { cookie: sessionHeaders(first).cookie! });
    assert.notEqual(second.sessionId, first.sessionId);
    assert.notEqual(second.csrfToken, first.csrfToken);
    assert.equal((await me(harness, sessionHeaders(first))).status, 401, 'the old cookie no longer signs anyone in');
    assert.equal((await me(harness, sessionHeaders(second))).status, 200);
  });

  it('never ends a session for someone presenting its id with another secret', async () => {
    const real = await issueSession(harness.plane, userSubject(harness.plane, ADMIN_USER), 'password');
    const [name, token] = sessionHeaders(real).cookie!.split('=') as [string, string];
    const guess = formatAccessToken('ss', parseAccessToken(token, ['ss'])!.keyId, 'B'.repeat(43));
    assert.equal((await me(harness, { cookie: `${name}=${guess}` })).status, 401);
    assert.equal((await me(harness, sessionHeaders(real))).status, 200, 'the real holder is still signed in');
  });

  it('keeps at most the cap of sessions per principal, ending the oldest', async () => {
    const issued = [];
    for (let index = 0; index < PRINCIPAL_CAPS.sessionsPerUser + 2; index += 1) {
      harness.now += 1;
      issued.push(await issueSession(harness.plane, userSubject(harness.plane, MEMBER_USER), 'password'));
    }
    const live = await harness.plane.sessions.list(MEMBER_USER);
    assert.equal(live.length, PRINCIPAL_CAPS.sessionsPerUser);
    assert.equal((await me(harness, sessionHeaders(issued[0]!))).status, 401);
    assert.equal((await me(harness, sessionHeaders(issued[1]!))).status, 401);
    assert.equal((await me(harness, sessionHeaders(issued[2]!))).status, 200);
    assert.equal((await me(harness, sessionHeaders(issued.at(-1)!))).status, 200);
  });

  it('stores only a verifier, never the token or the CSRF token\'s cookie', async () => {
    const issued = await issueSession(harness.plane, { kind: 'master' }, 'master_key');
    const token = sessionHeaders(issued).cookie!.split('=')[1]!;
    const records = await harness.store.ephemeral.listByParent(SESSION_NAMESPACE, SESSION_KIND, MASTER_SESSION_PARENT, new Date(harness.now).toISOString(), 100);
    assert.ok(records.length > 0);
    assert.equal(JSON.stringify(records).includes(token), false);
    assert.match(String(records.at(-1)!.body.verifier), /^hmac1:v1:/);
  });

  async function issueSolo(manager: SessionManager): Promise<Record<string, string>> {
    const app = new Hono();
    let headers: Record<string, string> = {};
    app.post('/', async (c) => {
      headers = sessionHeaders(await manager.issue(c, { kind: 'master' }, 'master_key'));
      return c.body(null, 204);
    });
    await app.request(`${ORIGIN}/`, { method: 'POST' });
    return headers;
  }
});

describe('sessions: session-dies-on-key-rotate', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness();
  });
  after(async () => {
    await harness.close();
  });

  async function exchange(token: string): Promise<Record<string, string>> {
    const response = await harness.request('/auth/v1/session', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ credential: token }) });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { csrfToken: string };
    return { cookie: response.headers.get('set-cookie')!.split(';')[0]!, 'x-tokedex-csrf': body.csrfToken, origin: ORIGIN, 'content-type': 'application/json' };
  }

  it('ends a management-key session when the key rotates, though the old secret keeps its grace as a bearer', async () => {
    const key = await mintManagementKey(harness, [{ permissions: ['status.read', 'inference_keys.read'], scope: {} }]);
    const session = await exchange(key.token);
    const before = await me(harness, session);
    assert.deepEqual([before.status, before.body['kind'], before.body['via']], [200, 'management_key', 'session']);

    const rotated = await harness.request(`/control/v1/management-keys/${key.keyId}/rotate`, { method: 'POST', headers: bearer(MASTER_TOKEN), body: JSON.stringify({ grace: '1h' }) });
    assert.equal(rotated.status, 201, await rotated.clone().text());
    assert.equal((await harness.request('/control/status', { headers: bearer(key.token) })).status, 200, 'the old secret is still a bearer in its grace window');
    assert.equal((await me(harness, session)).status, 401, 'but the session exchanged through it is over');

    const fresh = await exchange(((await rotated.json()) as { token: string }).token);
    assert.equal((await me(harness, fresh)).status, 200, 'the new secret signs in again');
  });

  it('refuses to exchange a superseded secret still in its grace window, and journals no sign-in', async () => {
    const key = await mintManagementKey(harness, [{ permissions: ['status.read'], scope: {} }]);
    const rotated = await harness.request(`/control/v1/management-keys/${key.keyId}/rotate`, { method: 'POST', headers: bearer(MASTER_TOKEN), body: JSON.stringify({ grace: '24h' }) });
    assert.equal(rotated.status, 201, await rotated.clone().text());
    assert.equal((await harness.request('/control/status', { headers: bearer(key.token) })).status, 200, 'the old secret is still a bearer');
    const signIns = async () => (await harness.journal()).filter((record) => record['eventType'] === 'control.auth.succeeded').length;
    const before = await signIns();
    const refused = await harness.request('/auth/v1/session', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ credential: key.token }) });
    assert.equal(refused.status, 401);
    assert.equal(refused.headers.get('set-cookie'), null);
    assert.equal(((await refused.json()) as { error: { message: string } }).error.message, INVALID_SIGN_IN);
    assert.equal(await signIns(), before);
    assert.deepEqual(await harness.store.ephemeral.listByParent(SESSION_NAMESPACE, SESSION_KIND, key.keyId, new Date(harness.now).toISOString(), 10), []);
    const fresh = await exchange(((await rotated.json()) as { token: string }).token);
    assert.equal((await me(harness, fresh)).status, 200);
  });

  it('ends a management-key session at the disable, so an enable never revives it', async () => {
    const key = await mintManagementKey(harness, [{ permissions: ['status.read'], scope: {} }]);
    const session = await exchange(key.token);
    assert.equal((await me(harness, session)).status, 200);
    const stored = async () => harness.store.ephemeral.listByParent(SESSION_NAMESPACE, SESSION_KIND, key.keyId, new Date(harness.now).toISOString(), 10);
    assert.equal((await stored()).length, 1);
    // Disabled and enabled again, the session never presented in between.
    for (const step of ['disable', 'enable'] as const) {
      const response = await harness.request(`/control/v1/management-keys/${key.keyId}/${step}`, { method: 'POST', headers: bearer(MASTER_TOKEN), body: '{}' });
      assert.equal(response.status, 200, await response.clone().text());
      for (let attempt = 0; attempt < 50 && (await stored()).length > 0; attempt += 1) await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(await stored(), [], `ended at the ${step}`);
    }
    assert.equal((await me(harness, session)).status, 401);
    assert.equal((await harness.request('/control/status', { headers: bearer(key.token) })).status, 200, 'the key itself works again');
  });

  it('keeps a session the disable ended dead through the enable, even when its record could not be deleted', async () => {
    const key = await mintManagementKey(harness, [{ permissions: ['status.read'], scope: {} }]);
    const session = await exchange(key.token);
    assert.equal((await me(harness, session)).status, 200);
    const stored = async () => harness.store.ephemeral.listByParent(SESSION_NAMESPACE, SESSION_KIND, key.keyId, new Date(harness.now).toISOString(), 10);
    const named = () => harness.warnings.filter((line) => line.includes('could not be deleted') && line.includes(key.keyId));
    const ephemeral = harness.runtime.service.store.ephemeral as { deleteByParent: typeof harness.store.ephemeral.deleteByParent };
    const deleteByParent = ephemeral.deleteByParent;
    ephemeral.deleteByParent = () => Promise.reject(new AccessStoreUnavailableError('the access store is unavailable'));
    try {
      for (const step of ['disable', 'enable'] as const) {
        const before = named().length;
        const response = await harness.request(`/control/v1/management-keys/${key.keyId}/${step}`, { method: 'POST', headers: bearer(MASTER_TOKEN), body: '{}' });
        assert.equal(response.status, 200, await response.clone().text());
        for (let attempt = 0; attempt < 50 && named().length === before; attempt += 1) await new Promise((resolve) => setImmediate(resolve));
        assert.equal(named().length, before + 1, `the ${step} names the key whose sessions it could not delete`);
      }
    } finally {
      ephemeral.deleteByParent = deleteByParent;
    }
    assert.equal((await stored()).length, 1, 'the record outlived both changes');
    assert.equal((await harness.request('/control/status', { headers: bearer(key.token) })).status, 200, 'the key itself works again');
    assert.equal((await me(harness, session)).status, 401, 'yet the enable did not bring the session back');
    assert.deepEqual(await stored(), [], 'and presenting it deleted it');
  });

  it('ends a management-key session at any change to its key, not only a disable', async () => {
    const key = await mintManagementKey(harness, [{ permissions: ['status.read'], scope: {} }]);
    const session = await exchange(key.token);
    const renamed = await harness.request(`/control/v1/management-keys/${key.keyId}`, { method: 'PATCH', headers: bearer(MASTER_TOKEN), body: JSON.stringify({ name: 'renamed' }) });
    assert.equal(renamed.status, 200, await renamed.clone().text());
    assert.equal((await me(harness, session)).status, 401);
    assert.equal((await me(harness, await exchange(key.token))).status, 200, 'the key exchanges for a new one');
  });

  it('ends a management-key session when its key is disabled or revoked', async () => {
    for (const end of ['disable', 'revoke'] as const) {
      const key = await mintManagementKey(harness, [{ permissions: ['status.read'], scope: {} }]);
      const session = await exchange(key.token);
      assert.equal((await me(harness, session)).status, 200);
      const ended = await harness.request(`/control/v1/management-keys/${key.keyId}/${end}`, { method: 'POST', headers: bearer(MASTER_TOKEN), body: '{}' });
      assert.equal(ended.status, 200, await ended.clone().text());
      assert.equal((await me(harness, session)).status, 401, end);
    }
  });

  it('holds a management-key session to an hour idle and twelve in all', async () => {
    const key = await mintManagementKey(harness, [{ permissions: ['status.read'], scope: {} }]);
    const idle = await exchange(key.token);
    const busy = await exchange(key.token);
    const started = harness.now;
    harness.now += MANAGEMENT_KEY_IDLE_MS + MINUTE;
    assert.equal((await me(harness, idle)).status, 401);
    harness.now = started;
    for (let at = started + 50 * MINUTE; at < started + MANAGEMENT_KEY_ABSOLUTE_MS; at += 50 * MINUTE) {
      harness.now = at;
      assert.equal((await me(harness, busy)).status, 200, `in use at +${(at - started) / MINUTE} min`);
    }
    harness.now = started + MANAGEMENT_KEY_ABSOLUTE_MS;
    assert.equal((await me(harness, busy)).status, 401);
  });
});

describe('sessions: a replica behind the store', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness();
  });
  after(async () => {
    await harness.close();
  });

  it('judges a session it cannot hold against the store, and never ends one on a stale model', async () => {
    // A second replica on the same store that has not polled since it booted.
    let failing = false;
    const store = new Proxy(harness.store, {
      get: (target, name) => {
        if (name === 'revision' && failing) return async () => { throw new AccessStoreUnavailableError('access store at /srv/secret/access.db is unavailable'); };
        return Reflect.get(target, name);
      },
    });
    const boot = await bootAccessAuthority(workspacesComposition(store), harness.now);
    const warnings: string[] = [];
    const replica = await startAccessRuntime(boot, { env: ENV, shared: true, pollIntervalMs: 2_000, manualPolls: true, now: () => harness.now, warn: (message) => warnings.push(message) });
    try {
      const behind = await createSessionManager({
        service: replica.service,
        env: ENV,
        masterKeyVerifier: MASTER_VERIFIER,
        guards: createHttpGuards({ env: { TOKEDEX_PUBLIC_URL: ORIGIN }, bindHost: '127.0.0.1', warn: () => undefined }),
        trusted: parseTrustedProxies(''),
        now: () => harness.now,
        warn: (message) => warnings.push(message),
      });
      // Minted and signed in on the first replica, after the second booted.
      const key = await mintManagementKey(harness, [{ permissions: ['status.read'], scope: {} }]);
      const signedIn = await harness.request('/auth/v1/session', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ credential: key.token }) });
      assert.equal(signedIn.status, 200);
      const cookie = { cookie: signedIn.headers.get('set-cookie')!.split(';')[0]! };
      assert.equal(replica.service.model().records.has(key.keyId), false, 'the second replica has not seen the key');

      // While the store cannot be read, the second replica refuses the session and keeps it.
      failing = true;
      assert.equal(await resolves(behind, cookie), false);
      assert.match(warnings.join('\n'), /refused and kept/);
      assert.equal((await me(harness, cookie)).status, 200, 'the session lives on');

      // With the store back, it catches up and serves the session.
      failing = false;
      assert.equal(await resolves(behind, cookie), true);
      assert.equal(replica.service.model().records.has(key.keyId), true);
      assert.equal((await me(harness, cookie)).status, 200);
    } finally {
      await replica.close();
    }
  });
});

describe('sessions: session-dies-on-master-rotate', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness();
  });
  after(async () => {
    await harness.close();
  });

  it('ends every master session when a boot finds another master verifier, and a rotation back revives none', async () => {
    const issued = await issueSession(harness.plane, { kind: 'master' }, 'master_key');
    const headers = sessionHeaders(issued);
    assert.equal(await resolves(harness.plane.sessions, headers), true);
    const recordId = issued.sessionId.slice('ses_'.length);
    const saved = await harness.store.ephemeral.get(SESSION_NAMESPACE, SESSION_KIND, recordId, new Date(harness.now).toISOString());
    assert.ok(saved !== undefined);

    // The same key again: the same epoch, and the session lives on.
    const again = await restartedManager(harness, MASTER_VERIFIER);
    assert.equal(again.masterEpoch, harness.plane.sessions.masterEpoch);
    assert.equal(await resolves(again, headers), true);

    // `master-key rotate`, then a restart.
    const rotatedVerifier = computeMasterKeyVerifier(`rotated-${randomUUID()}`, ENV);
    const rotated = await restartedManager(harness, rotatedVerifier);
    assert.notEqual(rotated.masterEpoch, harness.plane.sessions.masterEpoch);
    assert.equal(await resolves(rotated, headers), false);
    assert.deepEqual(await rotated.list(MASTER_SESSION_PARENT), [], 'the boot ended every master session');

    // Rotated back to the first key, with the old record restored from a
    // backup: the epoch moved on, so the session stays dead.
    harness.now += 1;
    const back = await restartedManager(harness, MASTER_VERIFIER);
    assert.ok(back.masterEpoch > rotated.masterEpoch);
    await harness.store.ephemeral.put({ namespace: saved.namespace, kind: saved.kind, id: saved.id, parentId: saved.parentId, body: saved.body, expiresAt: saved.expiresAt });
    assert.equal(await resolves(back, headers), false);
  });
});

describe('sessions: expired records are swept', () => {
  it('deletes a session nobody presents again, once it has expired', async () => {
    const store = createInMemoryAccessStore();
    const boot = await bootAccessAuthority(workspacesComposition(store), Date.now());
    const at = (offset: number) => new Date(Date.now() + offset).toISOString();
    await store.ephemeral.put({ namespace: SESSION_NAMESPACE, kind: SESSION_KIND, id: '01J9ZX00000000000000000EXP', parentId: MASTER_SESSION_PARENT, body: {}, expiresAt: at(-1000) });
    await store.ephemeral.put({ namespace: SESSION_NAMESPACE, kind: SESSION_KIND, id: '01J9ZX00000000000000000LIV', parentId: MASTER_SESSION_PARENT, body: {}, expiresAt: at(3_600_000) });
    const runtime = await startAccessRuntime(boot, { env: ENV, shared: false, pollIntervalMs: 0, pruneIntervalMs: 5, warn: () => undefined });
    try {
      // Listed as of long ago, so an expired row shows until it is deleted.
      const stored = async () => (await store.ephemeral.listByParent(SESSION_NAMESPACE, SESSION_KIND, MASTER_SESSION_PARENT, '2000-01-01T00:00:00.000Z', 10)).map((record) => record.id);
      for (let attempt = 0; attempt < 100 && (await stored()).length > 1; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.deepEqual(await stored(), ['01J9ZX00000000000000000LIV']);
    } finally {
      await runtime.close();
    }
  });
});
