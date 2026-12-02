import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'vitest';
import { ADMIN_USER, MASTER_AUTH, MEMBER_USER, PLANE_ENV, accessHarness, bearer, signIn, type AccessHarness } from '../control-plane.fixtures.js';
import { PRINCIPAL_CAPS, STEP_UP_WINDOW_MS } from '../contract/index.js';
import { CLI_SIGN_IN_PENDING_MS, normalizeUserCode } from './cli-sign-in.js';
import { errorCode, json, masterPage } from './identity.fixtures.js';

const DAY_MS = 86_400_000;

describe('CLI sign-in', () => {
  let h: AccessHarness;
  beforeEach(async () => {
    h = await accessHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    h.request(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

  async function start(body: Record<string, unknown> = {}) {
    const secret = randomBytes(32).toString('base64url');
    const response = await post('/control/v1/cli-sign-in/start', { secret, name: 'tdx on laptop', ...body });
    const reply = await json(response);
    assert.equal(response.status, 200, JSON.stringify(reply));
    return { secret, userCode: String(reply['userCode']), reply };
  }
  const lookup = (userCode: string, page: Record<string, string>) => post('/auth/v1/cli-sign-in/lookup', { userCode }, page);
  const decide = (userCode: string, decision: string, page: Record<string, string>) => post('/auth/v1/cli-sign-in/decide', { userCode, decision }, page);
  const redeem = (request: { secret: string; userCode: string }, headers: Record<string, string> = {}) =>
    post('/control/v1/cli-sign-in/redeem', { userCode: request.userCode, secret: request.secret }, headers);
  const personalTokens = (userId: string) => [...h.runtime.service.model().records.values()]
    .filter((record) => record.type === 'management' && record.owner.kind === 'personal' && record.owner.userId === userId);

  async function signedIn(userId: typeof ADMIN_USER = MEMBER_USER) {
    const page = await signIn(h, userId);
    const request = await start();
    assert.equal((await decide(request.userCode, 'approve', page)).status, 200);
    const response = await redeem(request);
    const reply = await json(response);
    assert.equal(response.status, 200, JSON.stringify(reply));
    assert.equal(reply['status'], 'approved');
    return { page, request, token: String(reply['token']), id: String(reply['id']), reply };
  }

  it('signs the CLI in once with a personal access token that acts as the person', async () => {
    const page = await signIn(h, MEMBER_USER);
    const request = await start();
    assert.match(request.userCode, /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/u);
    assert.equal(request.reply['verificationUri'], 'http://gateway.test/cli-sign-in');
    assert.equal(request.reply['interval'], 7);
    assert.equal(Date.parse(String(request.reply['expiresAt'])), h.now + CLI_SIGN_IN_PENDING_MS);
    assert.equal(request.reply['expiresIn'], CLI_SIGN_IN_PENDING_MS / 1000);

    const shown = await json(await lookup(request.userCode.toLowerCase().replace('-', ''), page));
    assert.equal(shown['name'], 'tdx on laptop');
    assert.equal(shown['userCode'], request.userCode);
    assert.equal(shown['tokenLifetimeDays'], 30);
    assert.equal(shown['refusal'], null);
    assert.ok(Array.isArray(shown['grants']) && shown['grants'].length > 0, 'the page shows what the token carries');

    assert.deepEqual(await json(await redeem(request)), { object: 'cli_sign_in_redemption', status: 'pending' });
    assert.equal((await decide(request.userCode, 'approve', page)).status, 200);
    assert.equal((await redeem({ ...request, secret: randomBytes(32).toString('base64url') })).status, 401, 'a wrong proof is refused');
    const [first, second] = await Promise.all([redeem(request), redeem(request)]);
    const statuses = [first!.status, second!.status].sort();
    assert.deepEqual(statuses, [200, 401], 'redeemed exactly once, whoever asks first');
    const winner = first!.status === 200 ? first! : second!;
    const reply = await json(winner);
    const token = String(reply['token']);
    assert.match(token, /^tokedex_mk_/u);
    assert.equal(Date.parse(String(reply['expiresAt'])), h.now + 30 * DAY_MS);

    const me = await json(await h.request('/control/v1/me', { headers: bearer(token) }));
    assert.equal(me['kind'], 'user');
    assert.equal(me['id'], MEMBER_USER);
    assert.equal(me['via'], 'pat');
    assert.equal(me['expiresAt'], reply['expiresAt']);

    const minted = personalTokens(MEMBER_USER);
    assert.equal(minted.length, 1);
    assert.equal(minted[0]!.keyId, reply['id']);
    assert.equal(minted[0]!.name, 'tdx on laptop');
    assert.match(minted[0]!.description ?? '', /^Issued by CLI sign-in/u);
    assert.equal((await redeem(request)).status, 401, 'a redeemed request is gone');
    const stored = await h.store.ephemeral.listByParent('cli_sign_in', 'request', MEMBER_USER, new Date(h.now).toISOString(), 10);
    assert.doesNotMatch(JSON.stringify(stored), new RegExp(request.secret, 'u'), 'the secret is stored only as a digest');
    assert.doesNotMatch(JSON.stringify(stored), new RegExp(token, 'u'), 'the token is never stored');
  });

  it('carries everything the person holds, and narrows with them at once', async () => {
    const { token } = await signedIn(ADMIN_USER);
    assert.equal((await h.request('/control/v1/users', { headers: bearer(token) })).status, 200);
    const me = await json(await h.request('/control/v1/me', { headers: bearer(token) }));
    assert.ok(!(me['permissions'] as string[]).includes('identity.manage'), 'session-only permissions stay with the session');
    const master = await masterPage(h);
    const demoted = await h.request(`/control/v1/users/${ADMIN_USER}/role-assignments`, { method: 'PUT', headers: master, body: JSON.stringify({ assignments: [{ role: 'member' }] }) });
    assert.equal(demoted.status, 200, await demoted.clone().text());
    assert.equal((await h.request('/control/v1/users', { headers: bearer(token) })).status, 403, 'a demotion narrows the token');
  });

  it('asks the person to confirm it is them before approving, but not to deny', async () => {
    const stale = await signIn(h, MEMBER_USER, h.now - STEP_UP_WINDOW_MS - 1);
    const request = await start();
    assert.equal((await lookup(request.userCode, stale)).status, 200, 'reading the request needs no confirmation');
    const refused = await decide(request.userCode, 'approve', stale);
    assert.equal(await errorCode(refused), 'reauthentication_required');
    assert.equal((await decide(request.userCode, 'deny', stale)).status, 200);
    assert.deepEqual(await json(await redeem(request)), { object: 'cli_sign_in_redemption', status: 'denied' });
    assert.equal((await decide(request.userCode, 'approve', await signIn(h, MEMBER_USER))).status, 401, 'a denied request stays denied');
    assert.equal(personalTokens(MEMBER_USER).length, 0);
  });

  it('is approved only by a person in their own session, never a key or the master key', async () => {
    const request = await start();
    const member = await signIn(h, MEMBER_USER);
    const { token } = await signedIn(ADMIN_USER);
    for (const headers of [{}, MASTER_AUTH, bearer(token), await signIn(h, null), { ...member, origin: 'https://elsewhere.example.test' }, { ...member, 'x-tokedex-csrf': 'wrong' }]) {
      assert.notEqual((await decide(request.userCode, 'approve', headers)).status, 200);
      assert.notEqual((await lookup(request.userCode, headers)).status, 200);
    }
    assert.deepEqual(await json(await redeem(request)), { object: 'cli_sign_in_redemption', status: 'pending' });
  });

  it('refuses ambient credentials and browser requests on the public endpoints', async () => {
    const page = await signIn(h, MEMBER_USER);
    const request = await start();
    for (const headers of [MASTER_AUTH, { cookie: page['cookie']! }, { origin: page['origin']! }]) {
      assert.equal((await post('/control/v1/cli-sign-in/start', { secret: request.secret, name: 'tdx' }, headers)).status, 401);
      assert.equal((await redeem(request, headers)).status, 401);
    }
    for (const body of [{ secret: 'short', name: 'tdx' }, { secret: request.secret, name: ' padded ' }, { secret: request.secret, name: 'tdx', expiresIn: '1y' }, { secret: request.secret, name: 'tdx', extra: true }]) {
      assert.notEqual((await post('/control/v1/cli-sign-in/start', body)).status, 200, JSON.stringify(body));
    }
  });

  it('expires a request nobody approves, and an approval nobody redeems in time', async () => {
    const page = await signIn(h, MEMBER_USER);
    const unanswered = await start();
    h.now += CLI_SIGN_IN_PENDING_MS;
    assert.equal((await lookup(unanswered.userCode, page)).status, 401);
    assert.equal((await redeem(unanswered)).status, 401);

    const fresh = await signIn(h, MEMBER_USER);
    const late = await start();
    assert.equal((await decide(late.userCode, 'approve', fresh)).status, 200);
    h.now += STEP_UP_WINDOW_MS;
    assert.equal((await redeem(late)).status, 401, 'the approval ends with the confirmation it was made under');
    assert.equal(personalTokens(MEMBER_USER).length, 0);
  });

  it('mints nothing once the approving session has ended', async () => {
    const page = await signIn(h, MEMBER_USER);
    const request = await start();
    assert.equal((await decide(request.userCode, 'approve', page)).status, 200);
    const [session] = await h.plane.sessions.list(MEMBER_USER);
    await h.plane.sessions.revoke(MEMBER_USER, session!.id);
    assert.equal((await redeem(request)).status, 401);
    assert.equal(personalTokens(MEMBER_USER).length, 0);
  });

  it('says up front when the person already holds as many tokens as they may', async () => {
    const page = await signIn(h, MEMBER_USER);
    for (let index = 0; index < PRINCIPAL_CAPS.personalTokensPerUser; index += 1) {
      const minted = await h.request('/control/v1/management-keys', { method: 'POST', headers: page, body: JSON.stringify({ name: `token ${index}`, personal: true, expiresIn: '7d', grants: [{ permissions: ['management_keys.read'], scope: { self: true } }] }) });
      assert.equal(minted.status, 201, await minted.clone().text());
    }
    const request = await start();
    const shown = await json(await lookup(request.userCode, page));
    assert.equal((shown['refusal'] as Record<string, unknown>)['code'], 'permission_denied');
    assert.match(String((shown['refusal'] as Record<string, unknown>)['message']), /Access tokens/u);
    assert.equal((await decide(request.userCode, 'approve', page)).status, 403);
  });


  it('lets a personal access token revoke itself, however narrow, and nothing else', async () => {
    const page = await signIn(h, MEMBER_USER);
    const narrow = await json(await h.request('/control/v1/management-keys', { method: 'POST', headers: page, body: JSON.stringify({ name: 'narrow', personal: true, expiresIn: '7d', grants: [{ permissions: ['usage.read'], scope: { workspaceIds: ['ws_default'], userIds: [MEMBER_USER] } }] }) }));
    const narrowToken = String(narrow['token']);
    const revoked = await post('/control/v1/me/revoke', {}, bearer(narrowToken));
    assert.equal(revoked.status, 200, await revoked.clone().text());
    assert.deepEqual(await json(revoked), { object: 'management_key', id: narrow['id'], revoked: true });
    assert.equal((await h.request('/control/v1/me', { headers: bearer(narrowToken) })).status, 401);

    const { token } = await signedIn();
    for (const headers of [MASTER_AUTH, page]) assert.equal((await post('/control/v1/me/revoke', {}, headers)).status, 403);
    assert.equal((await h.request('/control/v1/me', { headers: bearer(token) })).status, 200, 'only the presenting token ends');
  });
});

describe('the approval page the CLI opens', () => {
  async function verificationUri(planeEnv: Readonly<Record<string, string>>, reachedAt: string): Promise<unknown> {
    const h = await accessHarness({ planeEnv });
    try {
      const response = await h.request('/control/v1/cli-sign-in/start', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ secret: randomBytes(32).toString('base64url'), name: 'tdx' }),
      }, reachedAt);
      const reply = await json(response);
      assert.equal(response.status, 200, JSON.stringify(reply));
      return reply['verificationUri'];
    } finally {
      await h.close();
    }
  }

  it('is on the public URL, where single sign-on comes back to, whatever address the CLI used', async () => {
    // The CLI on 127.0.0.1 and a public URL on localhost: a sign-in begun on
    // 127.0.0.1 would come back to localhost, which never saw it begin.
    const env = { ...PLANE_ENV, TOKEDEX_PUBLIC_URL: 'http://localhost:4000' };
    assert.equal(await verificationUri(env, 'http://127.0.0.1:4000'), 'http://localhost:4000/cli-sign-in');
  });

});

describe('the user code', () => {
  it('reads however it was typed, and only in its own alphabet', () => {
    assert.equal(normalizeUserCode('wdjb-mjht'), 'WDJBMJHT');
    assert.equal(normalizeUserCode(' WDJB MJHT '), 'WDJBMJHT');
    for (const raw of ['WDJB-MJH', 'WDJA-MJHT', 'WDJB-MJHT-X', 42, 'W'.repeat(40)]) assert.equal(normalizeUserCode(raw), undefined, String(raw));
  });
});
