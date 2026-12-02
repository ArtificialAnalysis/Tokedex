// The `/auth/v1` plane and the browser guards, through the
// assembled root: discovery, the session exchange and its refusals, the
// current session, sign-out, the per-address limit, `/control/v1/sessions`,
// the CSRF rules a cookie principal is held to on the control plane
// (cross-port-csrf), the Host allow-list and the dashboard's headers.

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll as after, beforeAll as before, describe, it } from 'vitest';
import { FALLBACK_DASHBOARD_HTML } from '@tokedex/gateway-dashboard';
import { AUTH_ATTEMPTS_PER_WINDOW } from './auth-limiter.js';
import { EXCHANGE_WINDOW_MS, EXCHANGES_PER_CREDENTIAL } from './credential-limiter.js';
import { DASHBOARD_SECURITY_HEADERS } from './http-guards.js';
import {
  MASTER_AUTH,
  MASTER_TOKEN,
  MEMBER_USER,
  ORIGIN,
  bearer,
  accessHarness,
  mintManagementKey,
  signIn,
  type AccessHarness,
  accessModels,
} from '../control-plane.fixtures.js';
import { INVALID_SIGN_IN } from './auth-routes.js';

const JSON_POST = { origin: ORIGIN, 'content-type': 'application/json' };

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

async function errorCode(response: Response): Promise<string> {
  return ((await json(response))['error'] as { code: string }).code;
}

function exchange(harness: AccessHarness, credential: string, headers: Record<string, string> = {}): Promise<Response> {
  return harness.request('/auth/v1/session', { method: 'POST', headers: { ...JSON_POST, ...headers }, body: JSON.stringify({ credential }) });
}

/** What a page holds after signing in: the cookie the browser keeps and the CSRF token in memory. */
async function signedIn(response: Response): Promise<{ readonly cookie: string; readonly csrf: string; readonly sessionId: string; readonly headers: Record<string, string> }> {
  assert.equal(response.status, 200, await response.clone().text());
  const cookie = response.headers.get('set-cookie')!.split(';')[0]!;
  const body = await json(response);
  const csrf = String(body['csrfToken']);
  return { cookie, csrf, sessionId: String((body['session'] as Record<string, unknown>)['id']), headers: { cookie, 'x-tokedex-csrf': csrf, ...JSON_POST } };
}

/** A denial's journal record, once the reply's unawaited append has landed. */
async function journaledDenial(harness: AccessHarness, routeTemplate: string, reasonCode: string): Promise<Record<string, unknown> | undefined> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const found = (await harness.journal()).findLast((record) => {
      const data = record['data'] as { routeTemplate?: string; reasonCode?: string };
      return record['eventType'] === 'control.auth.denied' && data.routeTemplate === routeTemplate && data.reasonCode === reasonCode;
    });
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return undefined;
}

async function setIdentitySettings(harness: AccessHarness, body: Record<string, unknown>): Promise<void> {
  const at = new Date(harness.now).toISOString();
  const existing = await harness.store.getEntity('identity', 'settings', 'set_default');
  await harness.store.commit(randomUUID(), [{
    op: 'put_entity',
    entity: { namespace: 'identity', kind: 'settings', id: 'set_default', uniqueKey: null, parentId: null, status: null, body: body as never, createdAt: at, updatedAt: at, deletedAt: null },
    expectedRevision: existing?.recordRevision ?? null,
  }]);
  const service = harness.runtime.service;
  await service.serialiser.run(() => service.refreshUnserialized());
}

describe('auth plane: discovery', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness();
  });
  after(async () => {
    await harness.close();
  });

  it('discloses the login methods, the token shapes and whether this is a first run, and nothing else', async () => {
    const response = await harness.request('/auth/v1/config');
    assert.equal(response.status, 200);
    assert.deepEqual(await json(response), {
      object: 'auth_config',
      methods: [{ type: 'password', breakGlassOnly: false, minLength: 8 }, { type: 'bearer', accepts: ['management_key', 'master_key'] }],
      ssoRequired: false,
      firstRun: false,
      session: { cookie: true, csrfHeader: 'X-TOKEDEX-CSRF' },
      tokenPrefixes: { inference: 'tokedex_ik_', management: 'tokedex_mk_' },
    });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('vary'), 'Cookie');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  });

  it('offers only the master key and break-glass passwords once single sign-on is required', async () => {
    await setIdentitySettings(harness, { ssoRequired: true });
    try {
      assert.deepEqual((await json(await harness.request('/auth/v1/config')))['methods'], [{ type: 'password', breakGlassOnly: true, minLength: 8 }, { type: 'bearer', accepts: ['master_key'] }]);
    } finally {
      await setIdentitySettings(harness, { ssoRequired: false });
    }
  });

  it("names the install's own password minimum, so a form never hints a shorter one than it refuses", async () => {
    await setIdentitySettings(harness, { minPasswordLength: 16 });
    try {
      const methods = (await json(await harness.request('/auth/v1/config')))['methods'] as readonly Record<string, unknown>[];
      assert.deepEqual(methods.find((method) => method['type'] === 'password'), { type: 'password', breakGlassOnly: false, minLength: 16 });
    } finally {
      await setIdentitySettings(harness, {});
    }
  });

  it('answers a path no row names with 404', async () => {
    for (const [method, path] of [['GET', '/auth/v1/nothing'], ['POST', '/auth/v1/password/forgot'], ['GET', '/auth']] as const) {
      const response = await harness.request(path, { method, headers: JSON_POST, ...(method === 'POST' ? { body: '{}' } : {}) });
      assert.equal(response.status, 404, `${method} ${path}`);
      assert.equal(await errorCode(response), 'not_found');
    }
    // An SSO callback no round trip started hops back to the sign-in card with one enum value.
    const callback = await harness.request('/auth/v1/oidc/dex/callback?code=x&state=y');
    assert.equal(callback.status, 200);
    assert.match(await callback.text(), /url=\/#auth_error=sso_failed/);
  });
});

describe('auth plane: the session exchange', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness();
  });
  after(async () => {
    await harness.close();
  });

  it('exchanges the master key for a cookie session, and journals the sign-in', async () => {
    const response = await exchange(harness, MASTER_TOKEN);
    assert.equal(response.status, 200, await response.clone().text());
    const setCookie = response.headers.get('set-cookie')!;
    assert.match(setCookie, /^tokedex_s_[a-z2-7]{8}=tokedex_ss_[0-9A-HJKMNP-TV-Z]{26}_[0-9A-Za-z]{49}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
    assert.doesNotMatch(setCookie, /Domain=|Secure/, 'host-only, and not Secure over http');
    const body = await json(response);
    const token = setCookie.split(';')[0]!.split('=')[1]!;
    assert.equal(JSON.stringify(body).includes(token), false, 'the token travels in Set-Cookie alone');
    assert.deepEqual(body['principal'], { kind: 'master', id: null, name: 'Master key', breakGlass: true });
    const session = body['session'] as Record<string, unknown>;
    assert.equal(session['method'], 'master_key');
    assert.match(String(session['id']), /^ses_[0-9A-HJKMNP-TV-Z]{26}$/);
    assert.equal(typeof body['csrfToken'], 'string');
    assert.equal(response.headers.get('cache-control'), 'no-store');

    const events = (await harness.journal()).filter((record) => record['eventType'] === 'control.auth.succeeded');
    const actor = events.at(-1)?.['actor'] as Record<string, unknown>;
    assert.deepEqual([actor['kind'], actor['authMethod'], actor['credentialId']], ['master_key', 'session', session['id']]);
  });

  it('signs the cookie in on the control plane, holding unsafe methods to the CSRF token', async () => {
    const { cookie, headers } = await signedIn(await exchange(harness, MASTER_TOKEN));
    const me = await json(await harness.request('/control/v1/me', { headers: { cookie } }));
    assert.deepEqual([me['kind'], me['via']], ['master', 'session']);
    const body = JSON.stringify({ name: 'from a session', allowedModels: [accessModels().model] });
    const refused = await harness.request('/control/v1/inference-keys', { method: 'POST', headers: { cookie, ...JSON_POST }, body });
    assert.equal(refused.status, 403);
    assert.equal(await errorCode(refused), 'csrf_failed');
    assert.equal((await harness.request('/control/v1/inference-keys', { method: 'POST', headers, body })).status, 201);
  });

  it('exchanges an admin key, and refuses a personal access token', async () => {
    const key = await mintManagementKey(harness, [{ permissions: ['status.read'], scope: {} }]);
    const { cookie } = await signedIn(await exchange(harness, key.token));
    assert.equal((await harness.request('/control/status', { headers: { cookie } })).status, 200);

    const member = await signIn(harness, MEMBER_USER);
    const minted = await harness.request('/control/v1/management-keys', {
      method: 'POST',
      headers: member,
      body: JSON.stringify({ name: 'mine', personal: true, expiresIn: '30d', grants: [{ permissions: ['management_keys.read'], scope: { self: true } }] }),
    });
    assert.equal(minted.status, 201, await minted.clone().text());
    const token = await json(minted);
    const refused = await exchange(harness, String(token['token']));
    assert.equal(refused.status, 403);
    assert.equal(await errorCode(refused), 'personal_token_not_accepted');
    // Refused after its secret matched, so the denial names the key it was.
    const denied = await journaledDenial(harness, '/auth/v1/session', 'personal_token_not_accepted');
    assert.deepEqual(denied?.['actor'], { kind: 'management_key', id: token['id'], authMethod: 'bearer' });
  });

  it('refuses an admin key while single sign-on is required, and still takes the master key', async () => {
    const key = await mintManagementKey(harness, [{ permissions: ['status.read'], scope: {} }]);
    await setIdentitySettings(harness, { ssoRequired: true });
    try {
      const refused = await exchange(harness, key.token);
      assert.equal(refused.status, 403);
      assert.equal(await errorCode(refused), 'sso_required');
      assert.equal((await exchange(harness, MASTER_TOKEN)).status, 200);
    } finally {
      await setIdentitySettings(harness, { ssoRequired: false });
    }
  });

  it('answers every failed credential with one 401, and an API key with a hint by its prefix', async () => {
    const disabled = await mintManagementKey(harness, [{ permissions: ['status.read'], scope: {} }]);
    await harness.request(`/control/v1/management-keys/${disabled.keyId}/disable`, { method: 'POST', headers: bearer(MASTER_TOKEN) });
    const bodies = new Set<string>();
    for (const credential of ['not-the-master-key', `tokedex_mk_01J9ZX0000000000000000ABCD_${'x'.repeat(49)}`, disabled.token, `tokedex_ss_01J9ZX0000000000000000ABCD_${'x'.repeat(49)}`]) {
      const response = await exchange(harness, credential);
      assert.equal(response.status, 401, credential);
      assert.equal(response.headers.get('set-cookie'), null);
      bodies.add(await response.text());
    }
    assert.deepEqual([...bodies], [JSON.stringify({ error: { message: INVALID_SIGN_IN, type: 'invalid_request_error', code: 'invalid_credentials' } })]);
    const minted = await json(await harness.request('/control/v1/inference-keys', { method: 'POST', headers: bearer(MASTER_TOKEN), body: JSON.stringify({ name: 'api', allowedModels: [accessModels().model] }) }));
    const hinted = await exchange(harness, String(minted['token']));
    assert.equal(hinted.status, 401);
    assert.match(String(((await json(hinted))['error'] as { message: string }).message), /tokedex_mk_/);
  });

  it('refuses a request from another page (login CSRF), and any body but JSON', async () => {
    const cases: readonly [Record<string, string>, number, string][] = [
      [{ origin: '' }, 403, 'csrf_failed'],
      [{ origin: 'http://attacker.test' }, 403, 'csrf_failed'],
      [{ origin: 'http://gateway.test:8080' }, 403, 'csrf_failed'],
      [{ 'sec-fetch-site': 'same-site' }, 403, 'csrf_failed'],
      [{ 'content-type': 'application/x-www-form-urlencoded' }, 400, 'validation_failed'],
      [{ 'content-type': 'text/plain' }, 400, 'validation_failed'],
    ];
    for (const [headers, status, code] of cases) {
      const merged: Record<string, string> = { ...JSON_POST, ...headers };
      if (merged['origin'] === '') delete merged['origin'];
      const response = await harness.request('/auth/v1/session', { method: 'POST', headers: merged, body: JSON.stringify({ credential: MASTER_TOKEN }) });
      assert.equal(response.status, status, JSON.stringify(headers));
      assert.equal(await errorCode(response), code);
      assert.equal(response.headers.get('set-cookie'), null);
    }
  });


  it('rotates the session a browser arrives with, and ends the old one', async () => {
    const first = await signedIn(await exchange(harness, MASTER_TOKEN));
    const second = await signedIn(await exchange(harness, MASTER_TOKEN, { cookie: first.cookie }));
    assert.notEqual(second.cookie, first.cookie);
    assert.equal((await harness.request('/control/v1/me', { headers: { cookie: first.cookie } })).status, 401);
    assert.equal((await harness.request('/control/v1/me', { headers: { cookie: second.cookie } })).status, 200);
  });

  it('shows the current session to its cookie alone, never to a bearer', async () => {
    const { cookie, csrf } = await signedIn(await exchange(harness, MASTER_TOKEN));
    const current = await harness.request('/auth/v1/session', { headers: { cookie } });
    assert.equal(current.status, 200);
    const body = await json(current);
    assert.equal(body['csrfToken'], csrf);
    assert.equal((body['session'] as Record<string, unknown>)['method'], 'master_key');
    assert.equal((await harness.request('/auth/v1/session', { headers: MASTER_AUTH })).status, 401);
    assert.equal((await harness.request('/auth/v1/session')).status, 401);
  });
});

describe('auth plane: sign-out', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness();
  });
  after(async () => {
    await harness.close();
  });

  it('needs the CSRF token, clears the cookie, ends the session and its playground keys', async () => {
    const { cookie, headers } = await signedIn(await exchange(harness, MASTER_TOKEN));
    const playground = await harness.request('/control/v1/playground-keys', { method: 'POST', headers, body: JSON.stringify({ workspaceId: 'ws_default', allowedModels: [accessModels().model] }) });
    assert.equal(playground.status, 201, await playground.clone().text());
    const playgroundKey = String((await json(playground))['token']);
    assert.equal((await harness.request('/v1/models', { headers: bearer(playgroundKey) })).status, 200);

    const refused = await harness.request('/auth/v1/logout', { method: 'POST', headers: { cookie, ...JSON_POST }, body: '{}' });
    assert.equal(refused.status, 403);
    assert.equal(await errorCode(refused), 'csrf_failed');
    const denied = await journaledDenial(harness, '/auth/v1/logout', 'csrf_failed');
    assert.deepEqual([(denied?.['actor'] as Record<string, unknown>)['kind'], (denied?.['actor'] as Record<string, unknown>)['authMethod']], ['master_key', 'session'], 'the session it refused is named');

    const out = await harness.request('/auth/v1/logout', { method: 'POST', headers, body: '{}' });
    assert.equal(out.status, 204);
    assert.match(out.headers.get('set-cookie')!, /^tokedex_s_[a-z2-7]{8}=; Path=\/; HttpOnly; SameSite=Strict; Max-Age=0$/);
    assert.equal((await harness.request('/control/v1/me', { headers: { cookie } })).status, 401);
    assert.equal((await harness.request('/v1/models', { headers: bearer(playgroundKey) })).status, 401, 'the session\'s playground key ended with it');
    const revoked = (await harness.journal()).filter((record) => record['eventType'] === 'control.session.revoked');
    assert.equal((revoked.at(-1)?.['data'] as Record<string, unknown>)['reasonCode'], 'self');
  });
});

describe('auth plane: the per-address limit', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness();
  });
  after(async () => {
    await harness.close();
  });

  it('slows failed exchanges from one address, and never the master key', async () => {
    harness.peer = '203.0.113.7';
    for (let index = 0; index < AUTH_ATTEMPTS_PER_WINDOW; index += 1) assert.equal((await exchange(harness, `wrong-${index}`)).status, 401);
    const limited = await exchange(harness, 'wrong-again');
    assert.equal(limited.status, 429);
    assert.equal(await errorCode(limited), 'too_many_attempts');
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
    // The recovery path: the master key is admitted without waiting.
    assert.equal((await exchange(harness, MASTER_TOKEN)).status, 200);
    harness.peer = '203.0.113.8';
    assert.equal((await exchange(harness, 'wrong-elsewhere')).status, 401, 'another address has its own window');
    const denials = (await harness.journal()).filter((record) => record['eventType'] === 'control.auth.denied').map((record) => record['data'] as Record<string, unknown>);
    assert.ok(denials.some((data) => data['routeTemplate'] === '/auth/v1/session' && data['reasonCode'] === 'throttled'), JSON.stringify(denials));
  });

  it('turns the limit off, with a warning, behind one private peer and no trusted proxy', async () => {
    harness.peer = '172.17.0.1';
    for (let index = 0; index < 2 * AUTH_ATTEMPTS_PER_WINDOW; index += 1) assert.equal((await exchange(harness, `docker-${index}`)).status, 401);
    assert.equal(harness.warnings.filter((message) => message.includes('TOKEDEX_TRUSTED_PROXIES')).length, 1);
  });
});

describe('auth plane: a management key\'s own exchange window', () => {
  it('bounds the sign-ins one key can journal from anywhere, counting only exchanges its secret proved', async () => {
    const harness = await accessHarness();
    try {
      const { keyId, token } = await mintManagementKey(harness, [{ permissions: ['status.read'], scope: {} }]);
      // Behind docker-proxy the per-address tier is off: only the key's own window holds.
      harness.peer = '172.17.0.1';
      // A wrong secret under its id spends nothing of the key's window.
      const forged = `${token.slice(0, -4)}${token.slice(-4) === 'AAAA' ? 'BBBB' : 'AAAA'}`;
      for (let index = 0; index < 2 * EXCHANGES_PER_CREDENTIAL; index += 1) assert.equal((await exchange(harness, forged)).status, 401);
      const signIns = async () => (await harness.journal()).filter((record) => record['eventType'] === 'control.auth.succeeded' && (record['actor'] as { id?: string }).id === keyId).length;
      const before = await signIns();
      for (let index = 0; index < EXCHANGES_PER_CREDENTIAL; index += 1) assert.equal((await exchange(harness, token)).status, 200);
      for (let index = 0; index < 3 * EXCHANGES_PER_CREDENTIAL; index += 1) {
        const limited = await exchange(harness, token);
        assert.equal(limited.status, 429);
        assert.equal(await errorCode(limited), 'too_many_attempts');
        assert.ok(Number(limited.headers.get('retry-after')) > 0);
      }
      assert.equal(await signIns() - before, EXCHANGES_PER_CREDENTIAL);
      // The master key, the recovery path, is never held by a key's window.
      assert.equal((await exchange(harness, MASTER_TOKEN)).status, 200);
      harness.now += EXCHANGE_WINDOW_MS;
      assert.equal((await exchange(harness, token)).status, 200, 'the next window admits the key again');
    } finally {
      await harness.close();
    }
  });
});

describe('control plane: a cookie principal', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness();
  });
  after(async () => {
    await harness.close();
  });

  it('is refused another port\'s Origin and a same-site fetch (cross-port-csrf)', async () => {
    const { cookie, csrf } = await signedIn(await exchange(harness, MASTER_TOKEN));
    const at = 'http://127.0.0.1:4101/control/v1/inference-keys';
    const body = JSON.stringify({ name: 'x', allowedModels: [accessModels().model] });
    const post = (headers: Record<string, string>) => harness.app.request(at, { method: 'POST', headers: { cookie, 'x-tokedex-csrf': csrf, 'content-type': 'application/json', ...headers }, body });
    for (const headers of [{ origin: 'http://127.0.0.1:4103' }, { origin: 'http://127.0.0.1:4101', 'sec-fetch-site': 'same-site' }, {}]) {
      const refused = await post(headers);
      assert.equal(refused.status, 403, JSON.stringify(headers));
      assert.equal(await errorCode(refused), 'csrf_failed');
    }
    assert.equal((await post({ origin: 'http://127.0.0.1:4101', 'sec-fetch-site': 'same-origin' })).status, 201);
    // The exchange itself is held to the same rule.
    const login = await harness.app.request('http://127.0.0.1:4101/auth/v1/session', { method: 'POST', headers: { origin: 'http://127.0.0.1:4103', 'content-type': 'application/json' }, body: JSON.stringify({ credential: MASTER_TOKEN }) });
    assert.equal(login.status, 403);
  });

  it('is refused on a host this gateway does not answer to, with the 421 naming the variable', async () => {
    const { cookie } = await signedIn(await exchange(harness, MASTER_TOKEN));
    const response = await harness.app.request('http://attacker.test/control/v1/me', { headers: { cookie } });
    assert.equal(response.status, 421);
    const error = (await json(response))['error'] as { code: string; message: string };
    assert.equal(error.code, 'misdirected_request');
    assert.match(error.message, /TOKEDEX_PUBLIC_URL/);
    // A bearer is not an ambient credential, so a script may use any name.
    assert.equal((await harness.app.request('http://gateway.internal/control/status', { headers: MASTER_AUTH })).status, 200);
    assert.equal((await harness.app.request('http://attacker.test/auth/v1/config')).status, 421);
  });

  it('lists and ends its own sessions, and cannot see anyone else\'s', async () => {
    const one = await signedIn(await exchange(harness, MASTER_TOKEN));
    const two = await signedIn(await exchange(harness, MASTER_TOKEN));
    const listed = await json(await harness.request('/control/v1/sessions', { headers: { cookie: one.cookie } }));
    const sessions = listed['data'] as { id: string; current: boolean; kind: string }[];
    assert.ok(sessions.length >= 2);
    assert.deepEqual(sessions.filter((session) => session.current).map((session) => session.id), [one.sessionId]);
    assert.ok(sessions.some((session) => session.id === two.sessionId && session.kind === 'master'));
    const own = { id: one.sessionId };
    const other = { id: two.sessionId };

    const member = await signIn(harness, MEMBER_USER);
    const hidden = await harness.request(`/control/v1/sessions/${own.id}`, { method: 'DELETE', headers: member });
    assert.equal(hidden.status, 404, 'another principal\'s session is not found');

    const ended = await harness.request(`/control/v1/sessions/${other.id}`, { method: 'DELETE', headers: one.headers });
    assert.equal(ended.status, 200);
    assert.equal((await harness.request('/control/v1/me', { headers: { cookie: two.cookie } })).status, 401);

    const three = await signedIn(await exchange(harness, MASTER_TOKEN));
    const everywhere = await json(await harness.request('/control/v1/sessions', { method: 'DELETE', headers: one.headers }));
    assert.ok((everywhere['revoked'] as string[]).length >= 1);
    assert.equal((await harness.request('/control/v1/me', { headers: { cookie: three.cookie } })).status, 401);
    assert.equal((await harness.request('/control/v1/me', { headers: { cookie: one.cookie } })).status, 200, 'the session asking stays signed in');

    const self = await harness.request(`/control/v1/sessions/${own.id}`, { method: 'DELETE', headers: one.headers });
    assert.equal(self.status, 200);
    assert.match(self.headers.get('set-cookie') ?? '', /Max-Age=0/);
    assert.equal((await harness.request('/control/v1/me', { headers: { cookie: one.cookie } })).status, 401);

    const reasons = new Map((await harness.journal())
      .filter((record) => record['eventType'] === 'control.session.revoked')
      .map((record) => [(record['resource'] as { id: string }).id, (record['data'] as { reasonCode: string }).reasonCode]));
    assert.deepEqual([reasons.get(two.sessionId), reasons.get(three.sessionId), reasons.get(one.sessionId)], ['self', 'sign_out_all', 'self'], 'each ending is journaled with why');
  });

  it('keeps the session list from keys, even one exchanged for a session', async () => {
    const key = await mintManagementKey(harness, [{ permissions: ['status.read'], scope: {} }]);
    const { cookie } = await signedIn(await exchange(harness, key.token));
    for (const headers of [{ cookie }, bearer(key.token), MASTER_AUTH]) {
      const refused = await harness.request('/control/v1/sessions', { headers });
      assert.equal(refused.status, 403);
      assert.equal(await errorCode(refused), 'session_required');
    }
  });
});

describe('dashboard: served under a strict CSP with user management on', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness();
  });
  after(async () => {
    await harness.close();
  });

  it('sends the policy and the hardening headers on every page and asset', async () => {
    const home = await harness.request('/');
    assert.equal(home.status, 200);
    for (const [name, value] of Object.entries(DASHBOARD_SECURITY_HEADERS)) assert.equal(home.headers.get(name), value, name);
    const script = /src="([^"]+\.js)"/.exec(await home.text())?.[1];
    assert.ok(script !== undefined);
    const asset = await harness.request(script);
    assert.equal(asset.headers.get('content-security-policy'), DASHBOARD_SECURITY_HEADERS['Content-Security-Policy']);
    assert.equal(asset.headers.get('content-type'), 'text/javascript; charset=utf-8');
  });


  it('serves the shared fallback page unchanged when the export is missing, allowing its one style element by hash', async () => {
    const fallback = await accessHarness({ dashboardAssets: { html: FALLBACK_DASHBOARD_HTML } });
    try {
      const home = await fallback.request('/');
      assert.equal(home.status, 200);
      assert.equal(await home.text(), FALLBACK_DASHBOARD_HTML);
      const style = /<style>([\s\S]*?)<\/style>/.exec(FALLBACK_DASHBOARD_HTML)?.[1];
      assert.ok(style !== undefined);
      const digest = createHash('sha256').update(style).digest('base64');
      assert.equal(home.headers.get('content-security-policy'), DASHBOARD_SECURITY_HEADERS['Content-Security-Policy']!.replace("style-src 'self'", `style-src 'self' 'sha256-${digest}'`));
      assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
      assert.equal((await fallback.request('/fallback.css')).status, 404);
    } finally {
      await fallback.close();
    }
  });
});
