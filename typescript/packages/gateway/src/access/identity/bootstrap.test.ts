// First run, the solo path and recovery, through the assembled root: the
// master key signs in, creates the first account (the super role, as
// break-glass) and its session becomes that person's; or it carries on
// without an account; and once accounts exist it is the break-glass way back.
// Once no Owner role is live any more, the master key makes a new first Owner,
// with a password or through single sign-on.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { MASTER_AUTH, PLANE_ENV, accessHarness, type AccessHarness } from '../control-plane.fixtures.js';
import { USER_ACTIVITY_KIND } from './activity.js';
import { startMockIdp, type MockIdp } from './oidc/mock-idp.fixtures.js';
import { BREAK_GLASS_IDLE_MS } from './sessions.js';
import { GOOD_PASSWORD, JSON_POST, errorCode, json, masterPage, pageOf, passwordLogin } from './identity.fixtures.js';

const OWNER = { displayName: 'Fatima Okafor', email: 'Fatima@Example.test', password: GOOD_PASSWORD };

describe('first run: create your account', () => {
  let harness: AccessHarness;
  beforeAll(async () => {
    harness = await accessHarness({ fresh: true });
  });
  afterAll(async () => {
    await harness.close();
  });

  it('shows the master key that no account exists yet, and discovery only that this is a first run', async () => {
    const master = await masterPage(harness);
    const profile = await json(await harness.request('/control/v1/profile', { headers: master }));
    assert.deepEqual(profile, { object: 'profile', kind: 'master', accountsExist: false, breakGlass: false });
    // Discovery says it is a first run, so the sign-in card leads with the
    // master key, and nothing more about who has an account.
    const config = await json(await harness.request('/auth/v1/config'));
    assert.equal(config['firstRun'], true);
    assert.equal(JSON.stringify(config).includes('accountsExist'), false);
    // A script with the master key as a bearer cannot create the account.
    const bearer = await harness.request('/control/v1/profile', { method: 'POST', headers: { ...MASTER_AUTH, 'content-type': 'application/json' }, body: JSON.stringify(OWNER) });
    assert.equal(bearer.status, 403);
    assert.equal(await errorCode(bearer), 'session_required');
  });

  it('keeps the solo master session on normal timeouts while nobody has an account', async () => {
    const master = await masterPage(harness);
    const session = await json(await harness.request('/auth/v1/session', { headers: master }));
    const view = session['session'] as { idleExpiresAt: string; createdAt: string };
    assert.ok(Date.parse(view.idleExpiresAt) - Date.parse(view.createdAt) > BREAK_GLASS_IDLE_MS);
    const features = await json(await harness.request('/control/v1/features', { headers: master }));
    assert.equal(features['identityTier'], 'solo');
    assert.equal((await json(await harness.request('/auth/v1/config')))['firstRun'], true);
  });

  it('refuses a weak password and says why, before creating anything', async () => {
    const master = await masterPage(harness);
    const weak = await harness.request('/control/v1/profile', { method: 'POST', headers: master, body: JSON.stringify({ ...OWNER, password: 'short' }) });
    assert.equal(weak.status, 400);
    assert.equal(await errorCode(weak), 'weak_password');
    const common = await harness.request('/control/v1/profile', { method: 'POST', headers: master, body: JSON.stringify({ ...OWNER, password: 'password1234' }) });
    assert.equal(await errorCode(common), 'weak_password');
    assert.equal(harness.runtime.service.model().identity.users.size, 0);
  });

  it('creates the super role as break-glass, and the master session becomes the person\'s', async () => {
    const master = await masterPage(harness);
    const created = await harness.request('/control/v1/profile', { method: 'POST', headers: master, body: JSON.stringify(OWNER) });
    assert.equal(created.status, 201, await created.clone().text());
    const page = await pageOf(created);
    assert.notEqual(page['cookie'], master['cookie'], 'the session rotated');
    const body = await json(created);
    const user = body['user'] as { id: string; email: string; breakGlass: boolean; emailVerified: boolean; assignments: { role: string; source: string }[] };
    assert.equal(user.email, 'fatima@example.test');
    assert.equal(user.breakGlass, true);
    assert.equal(user.emailVerified, false, 'only an identity provider proves an address');
    assert.deepEqual(user.assignments.map((assignment) => [assignment.role, assignment.source]), [['owner', 'bootstrap']]);
    assert.equal((await json(await harness.request('/auth/v1/config')))['firstRun'], false);
    // The master session it came from is over.
    assert.equal((await harness.request('/auth/v1/session', { headers: master })).status, 401);
    const me = await json(await harness.request('/control/v1/me', { headers: page }));
    assert.equal(me['kind'], 'user');
    assert.equal(me['selfServe'], 'direct');
    const journal = await harness.journal();
    assert.ok(journal.some((record) => record['eventType'] === 'control.auth.succeeded' && (record['data'] as { method?: string }).method === 'bootstrap'));
    assert.equal(JSON.stringify(journal).includes('fatima@example.test'), false, 'no email reaches the journal');
  });

  it('answers 409 accounts_exist from then on, and the master key is break-glass', async () => {
    const master = await masterPage(harness);
    const again = await harness.request('/control/v1/profile', { method: 'POST', headers: master, body: JSON.stringify({ ...OWNER, email: 'other@example.test' }) });
    assert.equal(again.status, 409);
    assert.equal(await errorCode(again), 'accounts_exist');
    const session = await json(await harness.request('/auth/v1/session', { headers: master }));
    const view = session['session'] as { idleExpiresAt: string; lastSeenAt: string };
    assert.ok(Date.parse(view.idleExpiresAt) - Date.parse(view.lastSeenAt) <= BREAK_GLASS_IDLE_MS);
    assert.deepEqual(await json(await harness.request('/control/v1/profile', { headers: master })), { object: 'profile', kind: 'master', accountsExist: true, breakGlass: true });
  });




  it('offboards the first account, break-glass and all, from the master key', async () => {
    const master = await masterPage(harness);
    const userId = [...harness.runtime.service.model().identity.users.keys()][0]!;
    assert.equal(harness.runtime.service.model().identity.users.get(userId)?.breakGlass, true);
    const plan = await json(await harness.request(`/control/v1/users/${userId}/offboarding`, { headers: master }));
    const done = await harness.request(`/control/v1/users/${userId}/deprovision`, { method: 'POST', headers: master, body: JSON.stringify({ planDigest: plan['planDigest'], keys: {} }) });
    assert.equal(done.status, 200, await done.clone().text());
    const body = await json(done);
    assert.deepEqual([body['status'], body['breakGlass']], ['deprovisioned', false]);
    assert.equal((await passwordLogin(harness, OWNER.email, 'recovered and renamed passphrase')).status, 401);
    // With nobody left holding the super role, the master key is offered
    // Create your account again, but this is not a first run: the sign-in
    // card keeps the password form.
    assert.equal((await json(await harness.request('/control/v1/profile', { headers: master })))['accountsExist'], false);
    assert.equal((await json(await harness.request('/auth/v1/config')))['firstRun'], false);
  });
});

describe('first run: when the sign-in cannot be noted', () => {
  let harness: AccessHarness;
  beforeAll(async () => {
    harness = await accessHarness({ fresh: true });
  });
  afterAll(async () => {
    await harness.close();
  });

  it('still creates the account and signs it in, and says the note was lost', async () => {
    const ephemeral = harness.runtime.service.store.ephemeral as { putIfAbsent: typeof harness.store.ephemeral.putIfAbsent };
    const { putIfAbsent } = ephemeral;
    // Every write of the new person's activity record loses its race.
    ephemeral.putIfAbsent = (draft) => (draft.kind === USER_ACTIVITY_KIND ? Promise.resolve(undefined) : putIfAbsent.call(ephemeral, draft));
    try {
      const created = await harness.request('/control/v1/profile', { method: 'POST', headers: await masterPage(harness), body: JSON.stringify(OWNER) });
      assert.equal(created.status, 201, await created.clone().text());
    } finally {
      ephemeral.putIfAbsent = putIfAbsent;
    }
    const warned = harness.warnings.filter((line) => line.includes('activity record'));
    assert.equal(warned.length, 1, harness.warnings.join('\n'));
    assert.match(warned[0]!, /a sign-in could not be noted in the activity record: the activity record of usr_\w+ kept changing/);
  });
});

describe('first run: invitations wait for the first Owner', () => {
  let harness: AccessHarness;
  beforeAll(async () => {
    harness = await accessHarness({ fresh: true });
  });
  afterAll(async () => {
    await harness.close();
  });

  const firstRun = async () => (await json(await harness.request('/auth/v1/config')))['firstRun'];

  it('refuses invitations without changing first run, then bootstraps an Owner rather than promoting an invitee', async () => {
    const master = await masterPage(harness);
    const revision = harness.runtime.service.model().revision;
    for (const headers of [master, { ...MASTER_AUTH, 'content-type': 'application/json' }]) {
      const refused = await harness.request('/control/v1/invites', { method: 'POST', headers, body: JSON.stringify({ target: { role: 'member' } }) });
      assert.equal(refused.status, 409, await refused.clone().text());
      assert.equal(await errorCode(refused), 'first_account_required');
    }
    assert.equal(harness.runtime.service.model().revision, revision);
    assert.equal(harness.runtime.service.model().identity.users.size, 0);
    assert.deepEqual(await harness.plane.identity.liveInvites(), []);
    assert.equal(await firstRun(), true);
    const owner = await harness.request('/control/v1/profile', { method: 'POST', headers: master, body: JSON.stringify(OWNER) });
    assert.equal(owner.status, 201, await owner.clone().text());
    const created = await harness.request('/control/v1/invites', { method: 'POST', headers: await masterPage(harness), body: JSON.stringify({ target: { role: 'member' } }) });
    assert.equal(created.status, 201, await created.clone().text());
    const url = String((await json(created))['url']);
    const token = url.slice(url.indexOf('#invite=') + '#invite='.length);
    const accepted = await harness.request('/auth/v1/invites/accept', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ token, displayName: 'Sam Rivera', password: GOOD_PASSWORD, email: 'sam@example.test' }) });
    assert.equal(accepted.status, 201, await accepted.clone().text());
    assert.equal(await firstRun(), false);
    const sam = [...harness.runtime.service.model().identity.users.values()].find((user) => user.email === 'sam@example.test')!;
    assert.deepEqual(harness.runtime.service.model().identity.assignments.get(sam.id)?.map((assignment) => assignment.role), ['member']);
    assert.equal((await json(await harness.request('/control/v1/profile', { headers: await masterPage(harness) })))['accountsExist'], true);
  });
});

describe('recovery: the last Owner role has ended', () => {
  const SECOND = { displayName: 'Priya Raman', email: 'priya@example.test', password: GOOD_PASSWORD };
  let harness: AccessHarness;
  let idp: MockIdp;
  let dir: string;
  let fatima: string;

  /** The single sign-on bootstrap from the master key's page: the start's status, and where the callback sends the browser. */
  async function ssoBootstrap(page: Record<string, string>, sub: string, email: string): Promise<{ readonly startStatus: number; readonly target: string | undefined }> {
    const started = await harness.request('/auth/v1/oidc/mock/start', { method: 'POST', headers: page, body: JSON.stringify({ intent: 'bootstrap' }) });
    if (started.status !== 200) return { startStatus: started.status, target: undefined };
    const txCookie = started.headers.get('set-cookie')!.split(';')[0]!;
    const redirect = new URL(idp.authorize(String((await json(started))['authorizeUrl']), { sub, email, name: 'Sso Owner' }));
    const back = await harness.request(`${redirect.pathname}${redirect.search}`, { headers: { cookie: `${txCookie}; ${page['cookie']}` } });
    return { startStatus: 200, target: /content="0;url=([^"]*)"/.exec(await back.text())?.[1] };
  }

  /** A fresh install whose first account's Owner role, its only one, ends a minute from now. */
  async function lapsingInstall(): Promise<void> {
    harness = await accessHarness({ fresh: true, planeEnv: { ...PLANE_ENV, TOKEDEX_OIDC_PROVIDERS_FILE: join(dir, 'providers.json'), TOKEDEX_OIDC_MOCK_SECRET: idp.clientSecret } });
    // The provider's tokens carry real times; the harness clock follows them.
    harness.now = Date.now();
    const created = await harness.request('/control/v1/profile', { method: 'POST', headers: await masterPage(harness), body: JSON.stringify(OWNER) });
    assert.equal(created.status, 201, await created.clone().text());
    fatima = ((await json(created))['user'] as { id: string }).id;
    // Break-glass needs a lasting Owner role, so it goes first. The master
    // key is exempt from the last-admin rule, so it can end the only one.
    const master = await masterPage(harness);
    const unmarked = await harness.request(`/control/v1/users/${fatima}`, { method: 'PATCH', headers: master, body: JSON.stringify({ breakGlass: false }) });
    assert.equal(unmarked.status, 200, await unmarked.clone().text());
    const ending = await harness.request(`/control/v1/users/${fatima}/role-assignments`, { method: 'PUT', headers: master, body: JSON.stringify({ assignments: [{ role: 'owner', expiresAt: new Date(harness.now + 60_000).toISOString() }] }) });
    assert.equal(ending.status, 200, await ending.clone().text());
  }

  beforeAll(async () => {
    idp = await startMockIdp();
    dir = mkdtempSync(join(tmpdir(), 'aa-bootstrap-'));
    writeFileSync(join(dir, 'providers.json'), JSON.stringify({
      providers: [{ id: 'mock', displayName: 'Mock IdP', issuer: idp.issuer, clientId: idp.clientId, clientSecretEnv: 'TOKEDEX_OIDC_MOCK_SECRET', allowInsecureHttp: true }],
    }));
  });
  // Each case closes the install it made.
  afterAll(async () => {
    await idp.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('offers Create your account once it has ended, and the create goes through: a new Owner beside the lapsed one', async () => {
    await lapsingInstall();
    try {
      // While the role is live, an account exists, and every way of making a first one says so.
      let master = await masterPage(harness);
      assert.equal((await json(await harness.request('/control/v1/profile', { headers: master })))['accountsExist'], true);
      assert.equal(await errorCode(await harness.request('/control/v1/profile', { method: 'POST', headers: master, body: JSON.stringify(SECOND) })), 'accounts_exist');
      assert.equal((await ssoBootstrap(master, 'early', 'early@example.test')).startStatus, 409);

      harness.now += 120_000;
      master = await masterPage(harness);
      assert.equal((await json(await harness.request('/control/v1/profile', { headers: master })))['accountsExist'], false);
      const created = await harness.request('/control/v1/profile', { method: 'POST', headers: master, body: JSON.stringify(SECOND) });
      assert.equal(created.status, 201, await created.clone().text());
      const priya = ((await json(created))['user'] as { id: string; breakGlass: boolean; assignments: { role: string; expiresAt: string | null }[] });
      assert.deepEqual([priya.breakGlass, priya.assignments.map((assignment) => [assignment.role, assignment.expiresAt])], [true, [['owner', null]]]);
      // The lapsed Owner is still on file, active, holding a role that grants nothing.
      assert.equal(harness.runtime.service.model().identity.users.get(fatima)?.status, 'active');
      // And now an account exists again.
      assert.equal(await errorCode(await harness.request('/control/v1/profile', { method: 'POST', headers: await masterPage(harness), body: JSON.stringify({ ...SECOND, email: 'third@example.test' }) })), 'accounts_exist');
    } finally {
      await harness.close();
    }
  });

  it('lets the single sign-on bootstrap through to the end once it has ended, rather than starting it and refusing it at the callback', async () => {
    await lapsingInstall();
    try {
      harness.now += 120_000;
      const trip = await ssoBootstrap(await masterPage(harness), 'sso-owner', 'sso.owner@example.test');
      assert.deepEqual(trip, { startStatus: 200, target: '/' });
      const owner = [...harness.runtime.service.model().identity.users.values()].find((user) => user.email === 'sso.owner@example.test');
      assert.ok(owner !== undefined);
      assert.deepEqual((harness.runtime.service.model().identity.assignments.get(owner.id) ?? []).map((assignment) => [assignment.role, assignment.source, assignment.expiresAt]), [['owner', 'bootstrap', null]]);
    } finally {
      await harness.close();
    }
  });
});
