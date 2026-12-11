// Single sign-on end to end, against an in-process OpenID provider over real
// HTTP: every intent, what each may and may never do to the session it runs
// in, JIT inside a domain allow-list or a hosted domain, provider-namespaced
// group sync (also on two replicas at once), an invite checked again when the
// browser comes back, a person disabled or signed out before their session is
// written, and a callback held to its state, nonce, issuer, signature and
// single use.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll as after, beforeAll as before, describe, it, vi, onTestFinished } from 'vitest';
import type { TestContext } from 'vitest';
import {
  ADMIN_USER,
  MEMBER_USER,
  OTHER_MEMBER,
  PLANE_ENV,
  PROJECT_WORKSPACE,
  bearer,
  accessHarness,
  accessReplica,
  holdNextCommit,
  signIn,
  type AccessHarness,
} from '../../control-plane.fixtures.js';
import { AccessApiError, SSO_FRESHNESS_MS, STEP_UP_WINDOW_MS, newEntityId } from '../../contract/index.js';
import { USER_ACTIVITY_KIND } from '../activity.js';
import { GOOD_PASSWORD, JSON_POST, errorCode, journaled, json, masterPage, pageOf, setPassword } from '../identity.fixtures.js';
import { identityLinkUniqueKey } from '../records.js';
import { providerMapsGroups } from '../../workspaces/index.js';
import type { WorkspacesState } from '../../workspaces/state.js';
import { startMockIdp, type GrantForgery, type MockIdentity, type MockIdp } from './mock-idp.fixtures.js';
import { assignmentEntity, seedIdentity, workspaceEntity } from '../../control-plane.fixtures.js';

interface RoundTrip {
  readonly status: number;
  /** Where the hop page sends the browser. */
  readonly target: string;
  /** The session cookie the callback set, if any. */
  readonly session: string | undefined;
  /** The raw callback request, for replay. */
  readonly callback: { readonly path: string; readonly cookie: string };
}

function hopTarget(html: string): string {
  const match = /content="0;url=([^"]*)"/.exec(html);
  return (match?.[1] ?? '').replace(/&#(\d+);/g, (_all, code: string) => String.fromCharCode(Number(code)));
}

async function start(harness: AccessHarness, providerId: string, body: Record<string, unknown>, headers: Record<string, string> = JSON_POST): Promise<Response> {
  return harness.request(`/auth/v1/oidc/${providerId}/start`, { method: 'POST', headers, body: JSON.stringify(body) });
}

async function callback(harness: AccessHarness, path: string, cookie: string): Promise<{ readonly status: number; readonly target: string; readonly session: string | undefined }> {
  const response = await harness.request(path, { headers: { cookie } });
  const cookies = response.headers.getSetCookie();
  const session = cookies.find((value) => value.startsWith('tokedex_s_'))?.split(';')[0];
  return { status: response.status, target: hopTarget(await response.text()), session };
}

interface RoundTripOptions {
  readonly intent?: string;
  readonly headers?: Record<string, string>;
  readonly forgery?: GrantForgery;
  readonly returnTo?: string;
  readonly inviteToken?: string;
  /** What the browser does to the authorization request on its way to the provider. */
  readonly editAuthorizeUrl?: (url: string) => string;
}

async function roundTrip(harness: AccessHarness, idp: MockIdp, providerId: string, identity: MockIdentity, options: RoundTripOptions = {}): Promise<RoundTrip> {
  return (await startRoundTrip(harness, idp, providerId, options))(identity);
}

/** POST /start; the returned function brings the browser back from the provider as `identity`, whenever the test is ready. */
async function startRoundTrip(harness: AccessHarness, idp: MockIdp, providerId: string, options: RoundTripOptions = {}): Promise<(identity: MockIdentity) => Promise<RoundTrip>> {
  const started = await start(harness, providerId, {
    intent: options.intent ?? 'login',
    ...(options.returnTo === undefined ? {} : { returnTo: options.returnTo }),
    ...(options.inviteToken === undefined ? {} : { inviteToken: options.inviteToken }),
  }, options.headers ?? JSON_POST);
  assert.equal(started.status, 200, await started.clone().text());
  const txCookie = started.headers.get('set-cookie')!.split(';')[0]!;
  assert.match(started.headers.get('set-cookie')!, /SameSite=Lax/);
  const authorizeUrl = String((await json(started))['authorizeUrl']);
  return async (identity) => {
    const redirect = new URL(idp.authorize(options.editAuthorizeUrl?.(authorizeUrl) ?? authorizeUrl, identity, options.forgery));
    const path = `${redirect.pathname}${redirect.search}`;
    const cookie = [txCookie, options.headers?.['cookie']].filter((value) => value !== undefined).join('; ');
    const result = await callback(harness, path, cookie);
    return { ...result, callback: { path, cookie } };
  };
}

function sessionHeaders(cookie: string, csrf: string): Record<string, string> {
  return { cookie, 'x-tokedex-csrf': csrf, ...JSON_POST };
}

/** A page for the session a callback set. */
async function pageFor(harness: AccessHarness, sessionCookie: string): Promise<Record<string, string>> {
  const session = await json(await harness.request('/auth/v1/session', { headers: { cookie: sessionCookie } }));
  return sessionHeaders(sessionCookie, String(session['csrfToken']));
}

function assignmentsOf(harness: AccessHarness, userId: string): readonly string[] {
  return (harness.runtime.service.model().identity.assignments.get(userId) ?? []).map((assignment) => `${assignment.role}@${assignment.providerId ?? assignment.source}`).sort();
}

function userByEmail(harness: AccessHarness, email: string) {
  return [...harness.runtime.service.model().identity.users.values()].find((user) => user.email === email && user.status !== 'deprovisioned');
}

function usersByEmail(harness: AccessHarness, email: string) {
  return [...harness.runtime.service.model().identity.users.values()].filter((user) => user.email === email && user.status !== 'deprovisioned');
}

/** Whether `subject` at `idp` is linked to anyone. */
function linked(harness: AccessHarness, idp: MockIdp, subject: string): boolean {
  const key = identityLinkUniqueKey(idp.issuer, subject);
  return [...harness.runtime.service.model().identityLinks.values()].flat().some((entity) => entity.uniqueKey === key);
}

describe('a sign-in with no groups, by what the provider\'s groups decide', () => {
  let harness: AccessHarness;
  let plain: MockIdp;
  let initial: MockIdp;
  let mapped: MockIdp;
  let dir: string;

  before(async () => {
    plain = await startMockIdp({ clientId: 'tokedex-plain', clientSecret: 'plain-secret' });
    initial = await startMockIdp({ clientId: 'tokedex-initial', clientSecret: 'initial-secret' });
    mapped = await startMockIdp({ clientId: 'tokedex-mapped', clientSecret: 'mapped-secret' });
    dir = mkdtempSync(join(tmpdir(), 'aa-oidc-groupless-'));
    const file = join(dir, 'providers.json');
    writeFileSync(file, JSON.stringify({
      providers: [
        { id: 'plain', displayName: 'Plain', issuer: plain.issuer, clientId: plain.clientId, clientSecretEnv: 'TOKEDEX_OIDC_PLAIN_SECRET', allowInsecureHttp: true, allowedEmailDomains: ['northwind.test'] },
        { id: 'initial', displayName: 'Initial', issuer: initial.issuer, clientId: initial.clientId, clientSecretEnv: 'TOKEDEX_OIDC_INITIAL_SECRET', allowInsecureHttp: true, jit: true, allowedEmailDomains: ['northwind.test'], roleMapping: { sync: 'initial', orgRoles: { member: ['devs'] } } },
        { id: 'mapped', displayName: 'Mapped', issuer: mapped.issuer, clientId: mapped.clientId, clientSecretEnv: 'TOKEDEX_OIDC_MAPPED_SECRET', allowInsecureHttp: true, allowedEmailDomains: ['northwind.test'], roleMapping: { orgRoles: { member: ['devs'] } } },
      ],
    }));
    harness = await accessHarness({ planeEnv: { ...PLANE_ENV, TOKEDEX_OIDC_PROVIDERS_FILE: file, TOKEDEX_OIDC_PLAIN_SECRET: plain.clientSecret, TOKEDEX_OIDC_INITIAL_SECRET: initial.clientSecret, TOKEDEX_OIDC_MAPPED_SECRET: mapped.clientSecret } });
    harness.now = Date.now();
  });

  after(async () => {
    await harness.close();
    await plain.close();
    await initial.close();
    await mapped.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('signs someone in through a provider that maps no groups, until it has given them a role', async () => {
    const identity = { sub: 'plain-ada', email: 'plain.ada@northwind.test' };
    const ada = await signIn(harness, ADMIN_USER);
    assert.equal((await roundTrip(harness, plain, 'plain', identity, { intent: 'link', headers: ada, returnTo: '/account/' })).target, '/account/');
    assert.notEqual((await roundTrip(harness, plain, 'plain', identity)).session, undefined);
    assert.deepEqual(harness.warnings.filter((line) => line.includes('without their groups')), []);

    // A role only a sync can remove, from a mapping since dropped from the file: now its groups matter.
    await harness.runtime.service.mutate({ kind: 'system' }, {
      action: 'user.roles_set',
      resource: { type: 'user', id: ADMIN_USER },
      plan: (tx) => tx.users.putAssignment(ADMIN_USER, { role: 'workspace_viewer', scope: { workspaceId: PROJECT_WORKSPACE } }, { source: 'idp', providerId: 'plain' }),
    });
    const refused = await roundTrip(harness, plain, 'plain', identity);
    assert.equal(refused.target, '/#auth_error=sso_groups_missing');
    assert.equal(refused.session, undefined);
  });

  it('warns once per provider when a link is refused for its groups, as a sign-in does', async () => {
    const ada = await signIn(harness, ADMIN_USER);
    const warned = () => harness.warnings.filter((line) => line.includes('mapped sent a sign-in without their groups'));
    for (const sub of ['mapped-1', 'mapped-2']) {
      const refused = await roundTrip(harness, mapped, 'mapped', { sub, email: `${sub}@northwind.test` }, { intent: 'link', headers: ada, returnTo: '/account/' });
      assert.equal(refused.target, '/#auth_error=sso_groups_missing');
      assert.equal(warned().length, 1, sub);
    }
  });

  it('signs someone in through a provider that only assigns roles at first sign-in', async () => {
    const identity = { sub: 'initial-1', email: 'initial.one@northwind.test' };
    await roundTrip(harness, initial, 'initial', { ...identity, groups: ['devs'] });
    const userId = userByEmail(harness, identity.email)!.id;
    assert.deepEqual(assignmentsOf(harness, userId), ['member@initial']);
    assert.notEqual((await roundTrip(harness, initial, 'initial', identity)).session, undefined);
    assert.deepEqual(assignmentsOf(harness, userId), ['member@initial']);
  });
});

describe('providerMapsGroups', () => {
  const vs = (status: string, providerId: string) => ({ workspaces: new Map([['ws', { status, idpBindings: [{ providerId, group: 'g', role: 'admin' }] }]]) }) as unknown as WorkspacesState;


  it('does not count an empty mapping, an archived workspace, or another provider\'s binding', () => {
    assert.equal(providerMapsGroups('p', { member: [] }, vs('archived', 'p')), false);
    assert.equal(providerMapsGroups('p', {}, vs('active', 'other')), false);
  });
});

describe('single sign-on', () => {
  let harness: AccessHarness;
  let idp: MockIdp;
  let other: MockIdp;
  let hosted: MockIdp;
  let dir: string;

  before(async () => {
    idp = await startMockIdp();
    other = await startMockIdp({ clientId: 'tokedex-other', clientSecret: 'other-secret' });
    hosted = await startMockIdp({ clientId: 'tokedex-hosted', clientSecret: 'hosted-secret' });
    dir = mkdtempSync(join(tmpdir(), 'aa-oidc-'));
    const file = join(dir, 'providers.json');
    writeFileSync(file, JSON.stringify({
      providers: [
        {
          id: 'mock',
          displayName: 'Mock IdP',
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecretEnv: 'TOKEDEX_OIDC_MOCK_SECRET',
          allowInsecureHttp: true,
          jit: true,
          allowedEmailDomains: ['northwind.test'],
          roleMapping: { sync: 'on_login', allowSuperRole: true, orgRoles: { owner: ['admins'], member: ['devs'] } },
        },
        {
          id: 'other',
          displayName: 'Other IdP',
          issuer: other.issuer,
          clientId: other.clientId,
          clientSecretEnv: 'TOKEDEX_OIDC_OTHER_SECRET',
          allowInsecureHttp: true,
          allowedEmailDomains: ['northwind.test'],
          authoritative: false,
          // The same group name, from another provider, means something else.
          roleMapping: { orgRoles: { member: ['admins'] } },
        },
        {
          id: 'hosted',
          displayName: 'Hosted IdP',
          issuer: hosted.issuer,
          clientId: hosted.clientId,
          clientSecretEnv: 'TOKEDEX_OIDC_HOSTED_SECRET',
          allowInsecureHttp: true,
          jit: true,
          // Google Workspace's organisation, with no address allow-list.
          hostedDomain: 'northwind.example',
          roleMapping: { orgRoles: { member: ['devs'] } },
        },
      ],
    }));
    harness = await accessHarness({
      planeEnv: { ...PLANE_ENV, TOKEDEX_OIDC_PROVIDERS_FILE: file, TOKEDEX_OIDC_MOCK_SECRET: idp.clientSecret, TOKEDEX_OIDC_OTHER_SECRET: other.clientSecret, TOKEDEX_OIDC_HOSTED_SECRET: hosted.clientSecret },
    });
    // The provider's tokens carry real times; the harness clock follows them.
    harness.now = Date.now();
  });

  after(async () => {
    await harness.close();
    await idp.close();
    await other.close();
    await hosted.close();
    rmSync(dir, { recursive: true, force: true });
  });


  it('creates an account just in time inside the domain allow-list, with the provider\'s roles', async () => {
    const trip = await roundTrip(harness, idp, 'mock', { sub: 'jit-1', email: 'Jit@Northwind.test', name: 'Jo Jit', groups: ['devs'] }, { returnTo: '/account/' });
    assert.equal(trip.status, 200);
    assert.equal(trip.target, '/account/');
    assert.ok(trip.session !== undefined, 'a login sets the session');
    const user = userByEmail(harness, 'jit@northwind.test');
    assert.equal(user?.via, 'jit');
    assert.equal(user?.emailVerified, true);
    assert.deepEqual(assignmentsOf(harness, user!.id), ['member@mock']);
    const page = await pageFor(harness, trip.session!);
    assert.equal((await json(await harness.request('/control/v1/me', { headers: page })))['id'], user?.id);
    const signedIn = await journaled(harness, (record) => record['eventType'] === 'control.auth.succeeded' && (record['data'] as { providerId?: string }).providerId === 'mock');
    assert.equal(signedIn.length >= 1, true);
  });

  it('refuses JIT outside the allow-list, an unproven address, and a person no rule maps', async () => {
    for (const [identity, code] of [
      [{ sub: 'far-1', email: 'far@elsewhere.test', groups: ['devs'] }, 'sso_domain_not_allowed'],
      [{ sub: 'unverified-1', email: 'unverified@northwind.test', emailVerified: false, groups: ['devs'] }, 'sso_email_unverified'],
      [{ sub: 'nobody-1', email: 'nobody@northwind.test', groups: ['sales'] }, 'sso_no_role'],
    ] as const) {
      const trip = await roundTrip(harness, idp, 'mock', identity);
      assert.equal(trip.target, `/#auth_error=${code}`, identity.sub);
      assert.equal(trip.session, undefined);
    }
    // No account is ever made by an address alone: a provider-proven address
    // an account already holds is refused, never linked.
    const existing = await roundTrip(harness, idp, 'mock', { sub: 'not-ada', email: 'ada@example.test', groups: ['admins'] });
    assert.equal(existing.target, '/#auth_error=sso_account_exists');
    assert.equal(harness.runtime.service.model().identity.users.get(ADMIN_USER)?.email, 'ada@example.test');
  });

  it('hosted-domain-alone: a hostedDomain without an allow-list admits accounts whose hd matches, whatever their address, through JIT, an invite and a link, and nobody else', async () => {
    // Only Google sends hd, so a hosted domain at any other issuer boots with a warning.
    assert.equal(harness.warnings.filter((line) => line.includes('hostedDomain is matched against the ID token\'s hd claim')).length, 1);
    const northwind = { hd: 'Northwind.Example' };
    const jit = await roundTrip(harness, hosted, 'hosted', { sub: 'hd-jit', email: 'hd@subsidiary.test', groups: ['devs'], extra: northwind });
    assert.ok(jit.session !== undefined, jit.target);
    const person = userByEmail(harness, 'hd@subsidiary.test');
    assert.equal(person?.via, 'jit');
    assert.deepEqual(assignmentsOf(harness, person!.id), ['member@hosted']);

    // Another organisation's hd, no hd, and an address the provider did not prove.
    for (const [identity, code] of [
      [{ sub: 'hd-elsewhere', email: 'elsewhere@subsidiary.test', groups: ['devs'], extra: { hd: 'elsewhere.example' } }, 'sso_domain_not_allowed'],
      [{ sub: 'hd-none', email: 'none@subsidiary.test', groups: ['devs'] }, 'sso_domain_not_allowed'],
      [{ sub: 'hd-unverified', email: 'unverified@subsidiary.test', emailVerified: false, groups: ['devs'], extra: northwind }, 'sso_email_unverified'],
    ] as const) {
      const trip = await roundTrip(harness, hosted, 'hosted', identity);
      assert.equal(trip.target, `/#auth_error=${code}`, identity.sub);
      assert.equal(trip.session, undefined);
    }

    // The inspector predicts the same, with the hd it read lower-cased.
    const ada = await signIn(harness, ADMIN_USER);
    const inspected = await roundTrip(harness, hosted, 'hosted', { sub: 'hd-tested', email: 'tested@subsidiary.test', groups: ['devs'], extra: northwind }, { intent: 'test', headers: ada, returnTo: '/users/' });
    const resultId = inspected.target.slice(inspected.target.indexOf('#sso_test=') + '#sso_test='.length);
    const result = await json(await harness.request(`/control/v1/sso-providers/test-results/${resultId}`, { headers: ada }));
    assert.equal(result['outcome'], 'creates_user');
    assert.equal((result['claims'] as { hostedDomain: unknown }).hostedDomain, 'northwind.example');

    // A pending invite for the address is taken up at sign-in only with the organisation's hd.
    const invited = await harness.request('/control/v1/invites', { method: 'POST', headers: ada, body: JSON.stringify({ target: { role: 'member' }, email: 'hd-invited@subsidiary.test', methods: { password: false, providers: ['hosted'] } }) });
    assert.equal(invited.status, 201, await invited.clone().text());
    const outsider = await roundTrip(harness, hosted, 'hosted', { sub: 'hd-invited-x', email: 'hd-invited@subsidiary.test', extra: { hd: 'elsewhere.example' } });
    assert.equal(outsider.target, '/#auth_error=sso_domain_not_allowed');
    assert.equal(userByEmail(harness, 'hd-invited@subsidiary.test'), undefined);
    const accepted = await roundTrip(harness, hosted, 'hosted', { sub: 'hd-invited', email: 'hd-invited@subsidiary.test', extra: northwind });
    assert.ok(accepted.session !== undefined, accepted.target);
    assert.equal(userByEmail(harness, 'hd-invited@subsidiary.test')?.via, 'invite');

    // Linking is held to the same rule.
    const page = await pageFor(harness, jit.session!);
    const entities = () => harness.runtime.service.model().entities.size;
    const before = entities();
    const unhosted = await roundTrip(harness, hosted, 'hosted', { sub: 'hd-jit-unhosted', email: 'hd.home@gmail.test' }, { intent: 'link', headers: page, returnTo: '/account/' });
    assert.equal(unhosted.target, '/#auth_error=sso_domain_not_allowed');
    assert.equal(entities(), before, 'nothing was linked');
    const linked = await roundTrip(harness, hosted, 'hosted', { sub: 'hd-jit-second', email: 'hd.second@subsidiary.test', groups: ['devs'], extra: northwind }, { intent: 'link', headers: page, returnTo: '/account/' });
    assert.equal(linked.target, '/account/');
    assert.equal(entities(), before + 1);
  });

  it('holds the callback to its state, nonce, issuer, audience, signature, lifetime and single use', async () => {
    const identity = { sub: 'jit-1', email: 'jit@northwind.test', groups: ['devs'] } as const;
    const forgeries: readonly GrantForgery[] = [
      { nonce: 'another-nonce' },
      { tokenIssuer: 'https://evil.test' },
      { audience: 'someone-else' },
      { alg: 'none' },
      { alg: 'HS256' },
      { foreignKey: true },
      { expiresInSeconds: -600 },
      { responseIssuer: 'https://evil.test' },
    ];
    for (const forgery of forgeries) {
      const trip = await roundTrip(harness, idp, 'mock', identity, { forgery });
      assert.equal(trip.target, '/#auth_error=sso_failed', JSON.stringify(forgery));
      assert.equal(trip.session, undefined);
    }
    // State: the provider's redirect carries another round trip's state.
    const started = await start(harness, 'mock', { intent: 'login' });
    const txCookie = started.headers.get('set-cookie')!.split(';')[0]!;
    const redirect = new URL(idp.authorize(String((await json(started))['authorizeUrl']), identity));
    redirect.searchParams.set('state', 'forged-state');
    assert.equal((await callback(harness, `${redirect.pathname}${redirect.search}`, txCookie)).target, '/#auth_error=sso_failed');
    // Replay: a good callback works once.
    const good = await roundTrip(harness, idp, 'mock', identity);
    assert.ok(good.session !== undefined);
    const replay = await callback(harness, good.callback.path, good.callback.cookie);
    assert.equal(replay.target, '/#auth_error=sso_failed');
    // No transaction cookie, or one altered, is no round trip at all.
    assert.equal((await callback(harness, good.callback.path, '')).target, '/#auth_error=sso_failed');
    const tampered = good.callback.cookie.replace(/=(.)/, (_all, first: string) => `=${first === 'A' ? 'B' : 'A'}`);
    assert.equal((await callback(harness, good.callback.path, tampered)).target, '/#auth_error=sso_failed');
    const warned = harness.warnings.join('\n');
    assert.match(warned, /failed/);
    assert.equal(warned.includes(idp.clientSecret), false);
  });

  it('idp-groups-provider-namespaced: each provider synchronises only its own assignments', async () => {
    const first = await roundTrip(harness, idp, 'mock', { sub: 'multi-1', email: 'multi@northwind.test', groups: ['admins'] });
    const userId = userByEmail(harness, 'multi@northwind.test')!.id;
    assert.deepEqual(assignmentsOf(harness, userId), ['owner@mock']);
    // Link the second provider from the fresh session.
    const page = await pageFor(harness, first.session!);
    const linked = await roundTrip(harness, other, 'other', { sub: 'multi-at-other', email: 'multi@northwind.test', groups: ['admins'] }, { intent: 'link', headers: page, returnTo: '/account/' });
    assert.equal(linked.target, '/account/');
    assert.equal(linked.session, undefined, 'linking never makes a session');
    // "admins" at the other provider maps to member, beside the first provider's owner.
    await roundTrip(harness, other, 'other', { sub: 'multi-at-other', email: 'multi@northwind.test', groups: ['admins'] });
    assert.deepEqual(assignmentsOf(harness, userId), ['member@other', 'owner@mock']);
    // The first provider moves them to devs: only its own assignment changes.
    await roundTrip(harness, idp, 'mock', { sub: 'multi-1', email: 'multi@northwind.test', groups: ['devs'] });
    assert.deepEqual(assignmentsOf(harness, userId), ['member@mock', 'member@other']);
    // A token without a groups claim is refused, changes nothing, and the operator is told once.
    const ungrouped = () => harness.warnings.filter((line) => line.includes('without their groups'));
    assert.deepEqual(ungrouped(), []);
    const missing = await roundTrip(harness, idp, 'mock', { sub: 'multi-1', email: 'multi@northwind.test' });
    assert.equal(missing.target, '/#auth_error=sso_groups_missing');
    assert.equal(missing.session, undefined);
    assert.deepEqual(assignmentsOf(harness, userId), ['member@mock', 'member@other']);
    assert.equal(ungrouped().length, 1);
    assert.match(ungrouped()[0]!, /^\[tokedex\] mock sent a sign-in without their groups \(the token has no "groups" claim\), so it was refused/);
    assert.doesNotMatch(ungrouped()[0]!, /multi@|usr_/, 'it names nobody');
    await roundTrip(harness, idp, 'mock', { sub: 'multi-1', email: 'multi@northwind.test' });
    assert.equal(ungrouped().length, 1, 'once per provider');
    // A manual edit of a provider's assignment is refused.
    const master = await masterPage(harness);
    const locked = await harness.request(`/control/v1/users/${userId}/role-assignments`, { method: 'PUT', headers: master, body: JSON.stringify({ assignments: [{ role: 'member', expiresAt: new Date(harness.now + 86_400_000).toISOString() }] }) });
    assert.equal(locked.status, 409);
    assert.equal(await errorCode(locked), 'role_managed_by_idp');
    // The provider withdraws every role: the removal is committed, then the sign-in refused.
    const withdrawn = await roundTrip(harness, idp, 'mock', { sub: 'multi-1', email: 'multi@northwind.test', groups: ['sales'] });
    assert.equal(withdrawn.target, '/#auth_error=sso_no_role');
    assert.deepEqual(assignmentsOf(harness, userId), ['member@other']);
  });

  it('oidc-groups-scope-stripped: someone removed from a group cannot keep its role by leaving groups out of the sign-in', async () => {
    const identity = { sub: 'stripper-1', email: 'stripper@northwind.test' };
    await roundTrip(harness, idp, 'mock', { ...identity, groups: ['devs'] });
    const userId = userByEmail(harness, identity.email)!.id;
    assert.deepEqual(assignmentsOf(harness, userId), ['member@mock']);

    // The browser carries the request, so it can ask the provider not to send groups. They have since left "devs".
    const withoutGroups = (url: string) => {
      const edited = new URL(url);
      edited.searchParams.set('scope', 'openid email profile');
      return edited.href;
    };
    const stripped = await roundTrip(harness, idp, 'mock', { ...identity, groups: ['sales'] }, { editAuthorizeUrl: withoutGroups });
    assert.equal(stripped.target, '/#auth_error=sso_groups_missing');
    assert.equal(stripped.session, undefined);
    assert.deepEqual(assignmentsOf(harness, userId), ['member@mock'], 'an unknown answer removes nothing');

    // The inspector says the same as the sign-in.
    const ada = await signIn(harness, ADMIN_USER);
    const inspected = await roundTrip(harness, idp, 'mock', identity, { intent: 'test', headers: ada, returnTo: '/users/' });
    const resultId = inspected.target.slice(inspected.target.indexOf('#sso_test=') + '#sso_test='.length);
    assert.equal((await json(await harness.request(`/control/v1/sso-providers/test-results/${resultId}`, { headers: ada })))['outcome'], 'sso_groups_missing');

    // Asking properly tells the truth, and the role goes.
    const honest = await roundTrip(harness, idp, 'mock', { ...identity, groups: ['sales'] });
    assert.equal(honest.target, '/#auth_error=sso_no_role');
    assert.deepEqual(assignmentsOf(harness, userId), []);
  });

  it('holds a re-authentication and a repeat link to what a sign-in would refuse, so neither keeps tokens going on groups the person left', async () => {
    const identity = { sub: 'stepper-1', email: 'stepper@northwind.test' };
    const first = await roundTrip(harness, idp, 'mock', { ...identity, groups: ['devs'] });
    const userId = userByEmail(harness, identity.email)!.id;
    const page = await pageFor(harness, first.session!);
    const stale = await signIn(harness, userId as `usr_${string}`, harness.now - STEP_UP_WINDOW_MS - 1);
    const mint = () => harness.request('/control/v1/management-keys', { method: 'POST', headers: stale, body: JSON.stringify({ name: 'stepper token', personal: true, grants: [{ permissions: ['management_keys.read'], scope: { self: true } }], expiresIn: '30d' }) });
    const withoutGroups = (url: string) => {
      const edited = new URL(url);
      edited.searchParams.set('scope', 'openid email profile');
      return edited.href;
    };

    for (const [groupsAtProvider, editAuthorizeUrl, code] of [[['sales'], withoutGroups, 'sso_groups_missing'], [['sales'], undefined, 'sso_no_role']] as const) {
      const options = editAuthorizeUrl === undefined ? {} : { editAuthorizeUrl };
      const reauth = await roundTrip(harness, idp, 'mock', { ...identity, groups: groupsAtProvider }, { ...options, intent: 'reauth', headers: stale });
      assert.equal(reauth.target, `/account/#auth_error=${code}`);
      assert.equal(await errorCode(await mint()), 'reauthentication_required', 'the session was not stepped up');
      const relink = await roundTrip(harness, idp, 'mock', { ...identity, groups: groupsAtProvider }, { ...options, intent: 'link', headers: page, returnTo: '/account/' });
      assert.equal(relink.target, `/#auth_error=${code}`);
    }
    assert.deepEqual(assignmentsOf(harness, userId), ['member@mock'], 'neither changes roles');

    // Still in the group, both work as before.
    assert.equal((await roundTrip(harness, idp, 'mock', { ...identity, groups: ['devs'] }, { intent: 'link', headers: page, returnTo: '/account/' })).target, '/account/');
    await roundTrip(harness, idp, 'mock', { ...identity, groups: ['devs'] }, { intent: 'reauth', headers: stale });
    assert.equal((await mint()).status, 201);
  });

  it('refuses to link an identity whose groups it cannot read, where its groups decide roles', async () => {
    const first = await roundTrip(harness, idp, 'mock', { sub: 'ungrouped-linker', email: 'ungrouped.linker@northwind.test', groups: ['devs'] });
    const page = await pageFor(harness, first.session!);
    const attempt = await roundTrip(harness, idp, 'mock', { sub: 'ungrouped-linker-2', email: 'ungrouped.linker2@northwind.test' }, { intent: 'link', headers: page, returnTo: '/account/' });
    assert.equal(attempt.target, '/#auth_error=sso_groups_missing');
    assert.equal(linked(harness, idp, 'ungrouped-linker-2'), false);
  });

  it('link and reauth never make a session; reauth must be one of the person\'s own identities (oidc-reauth-identity-mismatch)', async () => {
    const mo = await signIn(harness, MEMBER_USER);
    const stale = await signIn(harness, MEMBER_USER, harness.now - STEP_UP_WINDOW_MS - 1);
    // Linking is stepped up.
    const refused = await start(harness, 'mock', { intent: 'link' }, stale);
    assert.equal(await errorCode(refused), 'reauthentication_required');
    const linked = await roundTrip(harness, idp, 'mock', { sub: 'mo-at-mock', email: 'mo@northwind.test', groups: ['devs'] }, { intent: 'link', headers: mo, returnTo: '/account/' });
    assert.equal(linked.target, '/account/');
    assert.equal(linked.session, undefined);
    assert.equal((await json(await harness.request('/control/v1/me', { headers: mo })))['id'], MEMBER_USER, 'the session is still Mo\'s');

    // A stale session re-authenticates with someone else's account: refused, and still stale.
    const mint = (headers: Record<string, string>) => harness.request('/control/v1/management-keys', { method: 'POST', headers, body: JSON.stringify({ name: 'mo token', personal: true, grants: [{ permissions: ['management_keys.read'], scope: { self: true } }], expiresIn: '30d' }) });
    assert.equal(await errorCode(await mint(stale)), 'reauthentication_required');
    const mismatch = await roundTrip(harness, idp, 'mock', { sub: 'attacker', email: 'attacker@northwind.test', groups: ['admins'] }, { intent: 'reauth', headers: stale });
    assert.equal(mismatch.target, '/account/#auth_error=reauth_identity_mismatch');
    assert.equal(mismatch.session, undefined);
    assert.equal(await errorCode(await mint(stale)), 'reauthentication_required');
    assert.equal(userByEmail(harness, 'attacker@northwind.test'), undefined, 'reauth creates nobody');

    // With Mo's own identity, the same session is stepped up in place.
    const matched = await roundTrip(harness, idp, 'mock', { sub: 'mo-at-mock', email: 'mo@northwind.test', groups: ['devs'] }, { intent: 'reauth', headers: stale });
    assert.equal(matched.session, undefined, 'the cookie is not replaced');
    assert.equal((await mint(stale)).status, 201);
    // A provider that cannot prove a fresh sign-in is refused.
    const old = await roundTrip(harness, idp, 'mock', { sub: 'mo-at-mock', email: 'mo@northwind.test' }, { intent: 'reauth', headers: stale, forgery: { authAgeSeconds: 3600 } });
    assert.equal(old.target, '/account/#auth_error=reauth_auth_time_stale');
  });

  it('oidc-test-intent-keeps-session: a test sign-in shows the claims and changes nobody\'s session', async () => {
    const ada = await signIn(harness, ADMIN_USER);
    const before = harness.runtime.service.model().identity.users.size;
    const trip = await roundTrip(harness, idp, 'mock', { sub: 'tested-1', email: 'tested@northwind.test', groups: ['admins', 'devs'] }, { intent: 'test', headers: ada, returnTo: '/users/' });
    assert.equal(trip.session, undefined);
    assert.match(trip.target, /^\/users\/#sso_test=/);
    assert.equal(harness.runtime.service.model().identity.users.size, before, 'nothing was created');
    assert.equal((await json(await harness.request('/control/v1/me', { headers: ada })))['id'], ADMIN_USER);
    const resultId = trip.target.slice(trip.target.indexOf('=') + 1);
    const result = await json(await harness.request(`/control/v1/sso-providers/test-results/${resultId}`, { headers: ada }));
    assert.equal(result['outcome'], 'creates_user');
    // Of every org role the groups map to, the highest.
    assert.deepEqual((result['assignments'] as { role: string }[]).map((entry) => entry.role), ['owner']);
    // Another session never reads it.
    const other = await signIn(harness, ADMIN_USER);
    assert.equal((await harness.request(`/control/v1/sso-providers/test-results/${resultId}`, { headers: other })).status, 404);
    // A member cannot start a test sign-in.
    const mo = await signIn(harness, MEMBER_USER);
    assert.equal((await start(harness, 'mock', { intent: 'test' }, mo)).status, 403);
  });

  it('deprovision-blocks-jit: a deprovisioned identity cannot come back until an administrator clears it', async () => {
    await roundTrip(harness, idp, 'mock', { sub: 'leaver-1', email: 'leaver@northwind.test', groups: ['devs'] });
    const leaver = userByEmail(harness, 'leaver@northwind.test')!;
    const master = await masterPage(harness);
    const plan = await json(await harness.request(`/control/v1/users/${leaver.id}/offboarding`, { headers: master }));
    const done = await harness.request(`/control/v1/users/${leaver.id}/deprovision`, { method: 'POST', headers: master, body: JSON.stringify({ planDigest: plan['planDigest'], keys: {} }) });
    assert.equal(done.status, 200, await done.clone().text());
    const back = await roundTrip(harness, idp, 'mock', { sub: 'leaver-1', email: 'leaver@northwind.test', groups: ['devs'] });
    assert.equal(back.target, '/#auth_error=sso_deprovisioned');
    // The tombstone is cleared deliberately, and then JIT makes a new account.
    const identity = (await json(await harness.request(`/control/v1/users/${leaver.id}`, { headers: master })))['identities'] as { id: string; status: string }[];
    assert.equal(identity[0]?.status, 'deprovisioned');
    const cleared = await harness.request(`/control/v1/users/${leaver.id}/identities/${identity[0]!.id}`, { method: 'DELETE', headers: master });
    assert.equal(cleared.status, 200, await cleared.clone().text());
    const again = await roundTrip(harness, idp, 'mock', { sub: 'leaver-1', email: 'leaver@northwind.test', groups: ['devs'] });
    assert.ok(again.session !== undefined);
    assert.notEqual(userByEmail(harness, 'leaver@northwind.test')?.id, leaver.id);
  });


  describe('an invite that changes while the browser is at the provider', () => {
    /** A member invite for `email` that the other provider or a password may accept: its id and token. */
    async function invite(email: string, extra: Record<string, unknown> = {}): Promise<{ readonly id: string; readonly token: string }> {
      const created = await harness.request('/control/v1/invites', { method: 'POST', headers: await signIn(harness, ADMIN_USER), body: JSON.stringify({ target: { role: 'member' }, email, methods: { password: true, providers: ['other'] }, ...extra }) });
      assert.equal(created.status, 201, await created.clone().text());
      const body = await json(created);
      const url = String(body['url']);
      return { id: String(body['id']), token: url.slice(url.indexOf('#invite=') + '#invite='.length) };
    }

    function assertRefusedAtCallback(done: RoundTrip, subject: string): void {
      assert.equal(done.target, '/#auth_error=invalid_link');
      assert.equal(done.session, undefined);
      assert.equal(linked(harness, other, subject), false, 'the identity was linked to nobody');
    }

    it('refuses old invitations after the last Owner is removed, by link and by email, without consuming them', async () => {
      const explicit = await invite('ownerless-link@northwind.test');
      const automatic = await invite('ownerless-email@northwind.test');
      const finish = await startRoundTrip(harness, other, 'other', { intent: 'invite', inviteToken: explicit.token });
      const master = await masterPage(harness);
      const roles = async (role: string) => {
        const response = await harness.request(`/control/v1/users/${ADMIN_USER}/role-assignments`, { method: 'PUT', headers: master, body: JSON.stringify({ assignments: [{ role }] }) });
        assert.equal(response.status, 200, await response.clone().text());
      };
      await roles('admin');
      try {
        const revision = harness.runtime.service.model().revision;
        assertRefusedAtCallback(await finish({ sub: 'ownerless-link', email: 'ownerless-link@northwind.test' }), 'ownerless-link');
        assertRefusedAtCallback(await roundTrip(harness, other, 'other', { sub: 'ownerless-email', email: 'ownerless-email@northwind.test' }), 'ownerless-email');
        assert.equal(harness.runtime.service.model().revision, revision);
        for (const [entry, email] of [[explicit, 'ownerless-link@northwind.test'], [automatic, 'ownerless-email@northwind.test']] as const) {
          assert.equal((await harness.plane.identity.readInvite(entry.id))?.status, 'pending');
          assert.deepEqual(usersByEmail(harness, email), []);
        }
      } finally {
        await roles('owner');
      }
      const recovered = await roundTrip(harness, other, 'other', { sub: 'ownerless-link', email: 'ownerless-link@northwind.test' }, { intent: 'invite', inviteToken: explicit.token });
      assert.notEqual(recovered.session, undefined);
      assert.deepEqual(assignmentsOf(harness, userByEmail(harness, 'ownerless-link@northwind.test')!.id), ['member@invite']);
    });

    it('refuses an invite accepted by password after /start, and makes no second account with its roles', async () => {
      const { id, token } = await invite('raced@northwind.test');
      const finish = await startRoundTrip(harness, other, 'other', { intent: 'invite', inviteToken: token });
      const accepted = await harness.request('/auth/v1/invites/accept', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ token, displayName: 'Rae Raced', password: GOOD_PASSWORD }) });
      assert.equal(accepted.status, 201, await accepted.clone().text());
      const [byPassword] = usersByEmail(harness, 'raced@northwind.test');
      assert.equal(byPassword?.emailVerified, false);

      assertRefusedAtCallback(await finish({ sub: 'raced-sub', email: 'raced@northwind.test' }), 'raced-sub');
      // An SSO account would hold a provider-verified copy of the address, which
      // the password account's unverified one does not block.
      assert.deepEqual(usersByEmail(harness, 'raced@northwind.test').map((user) => user.id), [byPassword!.id]);
      assert.deepEqual(assignmentsOf(harness, byPassword!.id), ['member@invite']);
      assert.equal((await harness.plane.identity.readInvite(id))?.consumedBy, byPassword!.id);
    });

    it('refuses an invite revoked after /start, and makes nobody', async () => {
      const { id, token } = await invite('withdrawn@northwind.test');
      const finish = await startRoundTrip(harness, other, 'other', { intent: 'invite', inviteToken: token });
      const revoked = await harness.request(`/control/v1/invites/${id}`, { method: 'DELETE', headers: await signIn(harness, ADMIN_USER) });
      assert.equal(revoked.status, 200, await revoked.clone().text());
      assertRefusedAtCallback(await finish({ sub: 'withdrawn-sub', email: 'withdrawn@northwind.test' }), 'withdrawn-sub');
      assert.deepEqual(usersByEmail(harness, 'withdrawn@northwind.test'), []);
    });

    it('refuses an invite that expired after /start, though the round trip had not, and makes nobody', async () => {
      const real = harness.now;
      try {
        // Issued for an hour, 59 minutes ago: a minute is left at /start.
        harness.now = real - 3_600_000 + 60_000;
        const { token } = await invite('lapsed@northwind.test', { expiresInHours: 1 });
        harness.now = real;
        const finish = await startRoundTrip(harness, other, 'other', { intent: 'invite', inviteToken: token });
        harness.now = real + 120_000;
        assertRefusedAtCallback(await finish({ sub: 'lapsed-sub', email: 'lapsed@northwind.test' }), 'lapsed-sub');
        assert.deepEqual(usersByEmail(harness, 'lapsed@northwind.test'), []);
      } finally {
        harness.now = real;
      }
    });
  });


  it('oidc-test-predicts-login: the inspector answers what a sign-in as that identity would get', async () => {
    const ada = await signIn(harness, ADMIN_USER);
    const inspect = async (identity: MockIdentity): Promise<unknown> => {
      const trip = await roundTrip(harness, idp, 'mock', identity, { intent: 'test', headers: ada, returnTo: '/users/' });
      const resultId = trip.target.slice(trip.target.indexOf('#sso_test=') + '#sso_test='.length);
      return (await json(await harness.request(`/control/v1/sso-providers/test-results/${resultId}`, { headers: ada })))['outcome'];
    };
    // A proven address an account already holds is refused, whatever JIT would say.
    assert.equal(await inspect({ sub: 'holder-x', email: 'mo@example.test', groups: ['devs'] }), 'sso_account_exists');
    // A pending invite for the proven address is taken up.
    const invited = await harness.request('/control/v1/invites', { method: 'POST', headers: ada, body: JSON.stringify({ target: { role: 'member' }, email: 'predicted@northwind.test', methods: { password: false, providers: ['mock'] } }) });
    assert.equal(invited.status, 201, await invited.clone().text());
    assert.equal(await inspect({ sub: 'predicted-1', email: 'predicted@northwind.test', groups: ['devs'] }), 'accepts_invite');
    // A linked person the provider now maps to no role, and then a disabled one.
    await roundTrip(harness, idp, 'mock', { sub: 'predicted-2', email: 'predicted2@northwind.test', groups: ['devs'] });
    const linkedUser = userByEmail(harness, 'predicted2@northwind.test')!;
    assert.equal(await inspect({ sub: 'predicted-2', email: 'predicted2@northwind.test', groups: ['sales'] }), 'sso_no_role');
    assert.deepEqual(assignmentsOf(harness, linkedUser.id), ['member@mock'], 'the inspector withdrew nothing');
    const master = await masterPage(harness);
    assert.equal((await harness.request(`/control/v1/users/${linkedUser.id}/disable`, { method: 'POST', headers: master, body: '{}' })).status, 200);
    assert.equal(await inspect({ sub: 'predicted-2', email: 'predicted2@northwind.test', groups: ['devs'] }), 'user_disabled');
    // Each prediction is what the sign-in itself then gets.
    assert.equal((await roundTrip(harness, idp, 'mock', { sub: 'predicted-2', email: 'predicted2@northwind.test', groups: ['devs'] })).target, '/#auth_error=user_disabled');
    assert.equal((await roundTrip(harness, idp, 'mock', { sub: 'holder-x', email: 'mo@example.test', groups: ['devs'] })).target, '/#auth_error=sso_account_exists');
    const accepted = await roundTrip(harness, idp, 'mock', { sub: 'predicted-1', email: 'predicted@northwind.test', groups: ['devs'] });
    assert.ok(accepted.session !== undefined, accepted.target);
    assert.equal(userByEmail(harness, 'predicted@northwind.test')?.via, 'invite');
  });

  it('a provider taking the super role away ends break-glass with it, and the sign-in still lands', async () => {
    const first = await roundTrip(harness, idp, 'mock', { sub: 'glass-1', email: 'glass@northwind.test', groups: ['admins'] });
    assert.ok(first.session !== undefined, first.target);
    const glass = userByEmail(harness, 'glass@northwind.test')!;
    const master = await masterPage(harness);
    const breakGlass = () => harness.request(`/control/v1/users/${glass.id}`, { method: 'PATCH', headers: master, body: JSON.stringify({ breakGlass: true }) });
    // Break-glass is the way in when the provider is down: never without a password.
    const passwordless = await breakGlass();
    assert.equal(passwordless.status, 400);
    assert.equal(await errorCode(passwordless), 'validation_failed');
    await setPassword(harness, glass.id);
    const granted = await breakGlass();
    assert.equal(granted.status, 200, await granted.clone().text());
    // The provider moves them to devs: the super role goes, and break-glass with it.
    const demoted = await roundTrip(harness, idp, 'mock', { sub: 'glass-1', email: 'glass@northwind.test', groups: ['devs'] });
    assert.equal(demoted.status, 200);
    assert.ok(demoted.session !== undefined, demoted.target);
    assert.deepEqual(assignmentsOf(harness, glass.id), ['member@mock']);
    assert.equal(harness.runtime.service.model().identity.users.get(glass.id)?.breakGlass, false);
  });

  it('lands an unexpected refusal while provisioning on the hop page, never a JSON error', async () => {
    const service = harness.runtime.service as { mutate: typeof harness.runtime.service.mutate };
    const mutate = service.mutate;
    service.mutate = () => Promise.reject(new AccessApiError('access_store_unavailable', 'the access store could not be read or written'));
    const trip = await (async () => {
      try {
        return await roundTrip(harness, idp, 'mock', { sub: 'jit-1', email: 'jit@northwind.test', groups: ['admins'] });
      } finally {
        service.mutate = mutate;
      }
    })();
    assert.equal(trip.status, 200);
    assert.equal(trip.target, '/#auth_error=sso_failed');
    assert.equal(trip.session, undefined);
    assert.match(harness.warnings.join('\n'), /access_store_unavailable/);
  });

  for (const [what, slug, change] of [
    ['disabled', 'disabled', (userId: string, admin: Record<string, string>) => harness.request(`/control/v1/users/${userId}/disable`, { method: 'POST', headers: admin, body: '{}' })],
    ['signed out everywhere', 'signed-out', (userId: string, admin: Record<string, string>) => harness.request(`/control/v1/users/${userId}/sessions`, { method: 'DELETE', headers: admin })],
  ] as const) {
    it(`lands a linked person's sign-in on sso_failed, with no session, when they are ${what} after the commit that synchronised their roles`, async (t) => {
      const email = `overtaken-${slug}@northwind.test`;
      const identity: MockIdentity = { sub: `overtaken-${slug}`, email, groups: ['devs'] };
      assert.ok((await roundTrip(harness, idp, 'mock', identity)).session !== undefined);
      const user = userByEmail(harness, email)!;
      const admin = await signIn(harness, ADMIN_USER);
      const service = harness.runtime.service;
      const original = service.mutate;
      let armed = true;
      // node:test restored a case's `t.mock` replacements when the case ended.
      onTestFinished(() => { vi.restoreAllMocks(); });
      vi.spyOn(service, 'mutate').mockImplementation(async (...args: Parameters<typeof original>) => {
        const result = await original.apply(service, args);
        // The callback has decided on them and synchronised their roles, and is about to sign them in.
        if (armed && args[1].action === 'user.roles_set' && args[1].resource.id === user.id) {
          armed = false;
          const changed = await change(user.id, admin);
          assert.equal(changed.status, 200, await changed.clone().text());
        }
        return result;
      });
      const trip = await roundTrip(harness, idp, 'mock', identity);
      assert.equal(armed, false, 'the callback reached the person');
      assert.equal(trip.status, 200);
      assert.equal(trip.target, '/#auth_error=sso_failed');
      assert.equal(trip.session, undefined);
      assert.deepEqual(await harness.plane.sessions.list(user.id), [], 'no session was written');
    });
  }

  /**
   * A linked person's sign-in that an administrator's change overtakes
   * between the callback's decision and the commit that synchronises their
   * roles, as a commit another replica made reaches a replica a poll behind.
   */
  async function overtakenBeforeRoleSync(t: TestContext, slug: string, change: (userId: string, admin: Record<string, string>) => Promise<Response>): Promise<{ readonly userId: string; readonly trip: RoundTrip }> {
    const email = `resynced-${slug}@northwind.test`;
    const identity: MockIdentity = { sub: `resynced-${slug}`, email, groups: ['devs'] };
    assert.ok((await roundTrip(harness, idp, 'mock', identity)).session !== undefined);
    const user = userByEmail(harness, email)!;
    const admin = await signIn(harness, ADMIN_USER);
    const service = harness.runtime.service;
    const original = service.mutate;
    let armed = true;
    // node:test restored a case's `t.mock` replacements when the case ended.
    onTestFinished(() => { vi.restoreAllMocks(); });
    vi.spyOn(service, 'mutate').mockImplementation(async (...args: Parameters<typeof original>) => {
      if (armed && args[1].action === 'user.roles_set' && args[1].resource.id === user.id) {
        armed = false;
        const changed = await change(user.id, admin);
        assert.equal(changed.status, 200, await changed.clone().text());
      }
      return original.apply(service, args);
    });
    const trip = await roundTrip(harness, idp, 'mock', identity);
    assert.equal(armed, false, 'the callback reached the person');
    return { userId: user.id, trip };
  }

  it('signs a linked person in, bound to the epoch a sign-out everywhere wrote, when that sign-out commits before the commit that synchronises their roles', async (t) => {
    const { trip } = await overtakenBeforeRoleSync(t, 'signed-out', (userId, admin) => harness.request(`/control/v1/users/${userId}/sessions`, { method: 'DELETE', headers: admin }));
    assert.equal(trip.target, '/');
    assert.ok(trip.session !== undefined);
    assert.equal((await harness.request('/control/v1/me', { headers: { cookie: trip.session } })).status, 200);
  });

  it('lands a linked person\'s sign-in on user_disabled, with no session, when they are disabled before the commit that synchronises their roles', async (t) => {
    const { userId, trip } = await overtakenBeforeRoleSync(t, 'disabled', (id, admin) => harness.request(`/control/v1/users/${id}/disable`, { method: 'POST', headers: admin, body: '{}' }));
    assert.equal(trip.target, '/#auth_error=user_disabled');
    assert.equal(trip.session, undefined);
    assert.deepEqual(await harness.plane.sessions.list(userId), [], 'no session was written');
  });

  it('oidc-link-admission: linking is held to the provider\'s domain rules as JIT is, and one linked identity never keeps tokens fresh for another', async () => {
    const first = { sub: 'two-ids-corp', email: 'two@northwind.test', groups: ['devs'] };
    const second = { sub: 'two-ids-second', email: 'two.second@northwind.test', groups: ['devs'] };
    const trip = await roundTrip(harness, idp, 'mock', first);
    const page = await pageFor(harness, trip.session!);
    const userId = userByEmail(harness, 'two@northwind.test')!.id;
    const identities = () => harness.runtime.service.model().entities.size;

    // A personal account at the same issuer, outside the allow-list and with no groups: refused, and not linked.
    const before = identities();
    const personal = await roundTrip(harness, idp, 'mock', { sub: 'two-ids-personal', email: 'two.home@gmail.test' }, { intent: 'link', headers: page, returnTo: '/account/' });
    assert.equal(personal.target, '/#auth_error=sso_domain_not_allowed');
    assert.equal(identities(), before, 'nothing was linked');
    const unproven = await roundTrip(harness, idp, 'mock', { sub: 'two-ids-unverified', email: 'two.unverified@northwind.test', emailVerified: false, groups: ['devs'] }, { intent: 'link', headers: page, returnTo: '/account/' });
    assert.equal(unproven.target, '/#auth_error=sso_email_unverified', 'an address the provider did not prove is refused as unproven, not for its domain');

    const linked = await roundTrip(harness, idp, 'mock', second, { intent: 'link', headers: page, returnTo: '/account/' });
    assert.equal(linked.target, '/account/');
    const minted = await json(await harness.request('/control/v1/management-keys', { method: 'POST', headers: page, body: JSON.stringify({ name: 'two cli', personal: true, grants: [{ permissions: ['management_keys.read'], scope: { self: true } }], expiresIn: '30d' }) }));
    const pat = String(minted['token']);
    assert.equal((await harness.request('/control/v1/me', { headers: bearer(pat) })).status, 200);

    // The corporate identity is removed at the provider; only the second one keeps signing in.
    const start = harness.now;
    try {
      harness.now = start + SSO_FRESHNESS_MS - 60_000;
      const again = await roundTrip(harness, idp, 'mock', second);
      assert.ok(again.session !== undefined);
      harness.now = start + SSO_FRESHNESS_MS + 60_000;
      assert.equal((await harness.request('/control/v1/me', { headers: bearer(pat) })).status, 401, 'a recent sign-in through another identity does not keep the token fresh');
      assert.equal(userId, userByEmail(harness, 'two@northwind.test')!.id);
      await roundTrip(harness, idp, 'mock', first);
      assert.equal((await harness.request('/control/v1/me', { headers: bearer(pat) })).status, 200, 'every authoritative identity signed in recently again');
    } finally {
      harness.now = start;
    }
  });

  it('pat-sso-freshness: an IdP-linked person\'s token works only while their last provider sign-in is recent', async () => {
    const trip = await roundTrip(harness, idp, 'mock', { sub: 'fresh-1', email: 'fresh@northwind.test', groups: ['devs'] });
    const page = await pageFor(harness, trip.session!);
    const minted = await json(await harness.request('/control/v1/management-keys', { method: 'POST', headers: page, body: JSON.stringify({ name: 'cli', personal: true, grants: [{ permissions: ['management_keys.read'], scope: { self: true } }], expiresIn: '30d' }) }));
    const pat = String(minted['token']);
    assert.equal((await harness.request('/control/v1/me', { headers: bearer(pat) })).status, 200);
    harness.now += SSO_FRESHNESS_MS + 1;
    assert.equal((await harness.request('/control/v1/me', { headers: bearer(pat) })).status, 401);
    harness.now -= SSO_FRESHNESS_MS + 1;
  });

  it('takes up a pending invite at a sign-in without its link only when it is not admin-grade, allows the provider and has not expired', async () => {
    const ada = await signIn(harness, ADMIN_USER);
    const invite = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const response = await harness.request('/control/v1/invites', { method: 'POST', headers: ada, body: JSON.stringify(body) });
      assert.equal(response.status, 201, await response.clone().text());
      return json(response);
    };
    const throughOther = { password: false, providers: ['other'] };
    const admin = await invite({ target: { role: 'admin' }, email: 'grade@northwind.test', methods: throughOther });
    assert.equal(admin['adminGrade'], true);
    await invite({ target: { role: 'member' }, email: 'grade.member@northwind.test', methods: throughOther });
    await invite({ target: { role: 'member' }, email: 'grade.mock@northwind.test', methods: { password: false, providers: ['mock'] } });
    await invite({ target: { role: 'member' }, email: 'grade.late@northwind.test', methods: throughOther, expiresInHours: 1 });

    // The other provider makes nobody just in time: an invite it does not take up leaves no account.
    const bare = (sub: string, email: string) => roundTrip(harness, other, 'other', { sub, email });
    const withoutLink = await bare('grade-1', 'grade@northwind.test');
    assert.equal(withoutLink.target, '/#auth_error=sso_no_account', 'an admin-grade invite is taken up only with its link');
    assert.equal(withoutLink.session, undefined);
    assert.equal((await bare('grade-mock', 'grade.mock@northwind.test')).target, '/#auth_error=sso_no_account', 'nor an invite this provider may not accept');
    const start = harness.now;
    try {
      harness.now = start + 3_600_000 + 60_000;
      assert.equal((await bare('grade-late', 'grade.late@northwind.test')).target, '/#auth_error=sso_no_account', 'nor an expired one');
    } finally {
      harness.now = start;
    }
    for (const email of ['grade@northwind.test', 'grade.mock@northwind.test', 'grade.late@northwind.test']) assert.equal(userByEmail(harness, email), undefined, email);

    const member = await bare('grade-member', 'grade.member@northwind.test');
    assert.ok(member.session !== undefined, member.target);
    assert.equal(userByEmail(harness, 'grade.member@northwind.test')?.via, 'invite');

    // The admin-grade invite was passed over for that alone: its link takes it up.
    const url = String(admin['url']);
    const accepted = await roundTrip(harness, other, 'other', { sub: 'grade-1', email: 'grade@northwind.test' }, { intent: 'invite', inviteToken: url.slice(url.indexOf('#invite=') + '#invite='.length) });
    assert.ok(accepted.session !== undefined, accepted.target);
    assert.deepEqual(assignmentsOf(harness, userByEmail(harness, 'grade@northwind.test')!.id), ['admin@invite']);
  });

  it('identity-unlink: counts what would be left, a password included, and leaves an authoritative provider\'s identity, or a provider\'s gone from the file, to an administrator', async () => {
    const ada = await signIn(harness, ADMIN_USER);
    const created = await json(await harness.request('/control/v1/invites', { method: 'POST', headers: ada, body: JSON.stringify({ target: { role: 'member' }, email: 'unlink@northwind.test', methods: { password: false, providers: ['other'] } }) }));
    const url = String(created['url']);
    const accepted = await roundTrip(harness, other, 'other', { sub: 'unlink-at-other', email: 'unlink@northwind.test' }, { intent: 'invite', inviteToken: url.slice(url.indexOf('#invite=') + '#invite='.length) });
    const self = await pageFor(harness, accepted.session!);
    const userId = userByEmail(harness, 'unlink@northwind.test')!.id;
    const linkOf = async (providerId: string): Promise<string> => {
      const view = await json(await harness.request(`/control/v1/users/${userId}`, { headers: ada }));
      const found = (view['identities'] as { id: string; providerId: string; status: string }[]).find((entry) => entry.providerId === providerId && entry.status === 'linked');
      assert.ok(found !== undefined, `linked at ${providerId}`);
      return found.id;
    };
    const unlink = async (headers: Record<string, string>, providerId: string): Promise<Response> => harness.request(`/control/v1/users/${userId}/identities/${await linkOf(providerId)}`, { method: 'DELETE', headers });
    const refused = async (response: Response, code: string, why: string): Promise<void> => {
      assert.equal(response.status, 409, why);
      assert.equal(await errorCode(response), code, why);
    };
    const link = async (mock: MockIdp, providerId: string, identity: MockIdentity): Promise<void> => {
      assert.equal((await roundTrip(harness, mock, providerId, identity, { intent: 'link', headers: self, returnTo: '/account/' })).target, '/account/');
    };

    // Their only identity, and no password: nobody removes it, an administrator included.
    await refused(await unlink(self, 'other'), 'last_sign_in_method', 'the identity removed is not counted');
    await refused(await unlink(ada, 'other'), 'last_sign_in_method', 'nor for an administrator');
    // A password counts: they drop the identity of a provider that is not authoritative.
    await setPassword(harness, userId);
    assert.equal((await unlink(self, 'other')).status, 200);

    // Linking the authoritative provider ends that password, so it is again all they have.
    await link(idp, 'mock', { sub: 'unlink-at-mock', email: 'unlink@northwind.test', groups: ['devs'] });
    await refused(await unlink(self, 'mock'), 'last_sign_in_method', 'the password went with the link');
    // With another way in, it is still an administrator's to remove.
    await link(other, 'other', { sub: 'unlink-at-other', email: 'unlink@northwind.test', groups: ['admins'] });
    await refused(await unlink(self, 'mock'), 'identity_link_locked', 'an authoritative provider\'s identity');
    assert.equal((await unlink(ada, 'mock')).status, 200);

    // A provider no longer in the file is held as authoritative.
    await harness.runtime.service.mutate({ kind: 'system' }, {
      action: 'user.identity_link',
      resource: { type: 'user', id: userId },
      changedFields: ['identities'],
      plan: (tx) => tx.users.putLink({ id: newEntityId('idn', harness.now), userId, providerId: 'retired', issuer: 'https://retired.example', subject: 'unlink-retired', linkedAt: harness.now, status: 'linked' }),
    });
    await refused(await unlink(self, 'retired'), 'identity_link_locked', 'a provider gone from the file');
    assert.equal((await unlink(ada, 'retired')).status, 200);
    await linkOf('other');
  });

  it('refuses an Entra groups overage at JIT and at a link rather than admit someone whose groups it cannot read, and the inspector says so', async () => {
    const overage = { _claim_names: { groups: 'src1' }, _claim_sources: { src1: { endpoint: 'https://graph.example/x' } } };
    for (const [sub, extra] of [['overage-1', overage], ['overage-2', { hasgroups: true }]] as const) {
      const trip = await roundTrip(harness, idp, 'mock', { sub, email: `${sub}@northwind.test`, extra });
      assert.equal(trip.target, '/#auth_error=sso_groups_overage', sub);
      assert.equal(trip.session, undefined);
      assert.equal(userByEmail(harness, `${sub}@northwind.test`), undefined, sub);
    }

    const ada = await signIn(harness, ADMIN_USER);
    const inspected = await roundTrip(harness, idp, 'mock', { sub: 'overage-3', email: 'overage-3@northwind.test', extra: overage }, { intent: 'test', headers: ada, returnTo: '/users/' });
    const resultId = inspected.target.slice(inspected.target.indexOf('#sso_test=') + '#sso_test='.length);
    const result = await json(await harness.request(`/control/v1/sso-providers/test-results/${resultId}`, { headers: ada }));
    assert.equal(result['outcome'], 'sso_groups_overage');
    assert.deepEqual([(result['claims'] as { groupsOverage: unknown }).groupsOverage, result['assignments']], [true, []]);

    const first = await roundTrip(harness, idp, 'mock', { sub: 'overage-linker', email: 'overage.linker@northwind.test', groups: ['devs'] });
    const page = await pageFor(harness, first.session!);
    const entities = () => harness.runtime.service.model().entities.size;
    const before = entities();
    const linked = await roundTrip(harness, idp, 'mock', { sub: 'overage-linker-2', email: 'overage.linker2@northwind.test', extra: overage }, { intent: 'link', headers: page, returnTo: '/account/' });
    assert.equal(linked.target, '/#auth_error=sso_groups_overage');
    assert.equal(entities(), before, 'nothing was linked');
  });

  it('names why an email claim was set aside when the sign-in it leaves without an address is refused, and never the address', async () => {
    const logged = () => harness.warnings.filter((line) => line.includes('email claim'));
    const before = logged().length;
    const trip = await roundTrip(harness, idp, 'mock', { sub: 'single-label', email: 'dev@localhost', groups: ['devs'] });
    assert.equal(trip.target, '/#auth_error=sso_email_unverified');
    assert.deepEqual(logged().slice(before), ['[tokedex] an SSO sign-in through mock failed: its email claim is not an address the gateway accepts (email is not an email address)']);
    assert.equal(harness.warnings.some((line) => line.includes('dev@localhost')), false);
  });

  it('says so when a link or a re-authentication cannot be noted, since the person\'s tokens need the note', async () => {
    const trip = await roundTrip(harness, idp, 'mock', { sub: 'noted-1', email: 'noted@northwind.test', groups: ['devs'] });
    const page = await pageFor(harness, trip.session!);
    const userId = userByEmail(harness, 'noted@northwind.test')!.id;
    const minted = await json(await harness.request('/control/v1/management-keys', { method: 'POST', headers: page, body: JSON.stringify({ name: 'noted cli', personal: true, grants: [{ permissions: ['management_keys.read'], scope: { self: true } }], expiresIn: '30d' }) }));
    const pat = bearer(String(minted['token']));
    assert.equal((await harness.request('/control/v1/me', { headers: pat })).status, 200);
    const second = { sub: 'noted-2', email: 'noted.second@northwind.test', groups: ['devs'] };
    const noted = () => harness.warnings.filter((line) => line.includes(userId) && line.includes('could not be noted'));

    // Every write of the activity record loses its race.
    const ephemeral = harness.runtime.service.store.ephemeral as { compareAndSet: typeof harness.store.ephemeral.compareAndSet; putIfAbsent: typeof harness.store.ephemeral.putIfAbsent };
    const { compareAndSet, putIfAbsent } = ephemeral;
    ephemeral.compareAndSet = (namespace, kind, id, version, next) => (kind === USER_ACTIVITY_KIND ? Promise.resolve(false) : compareAndSet.call(ephemeral, namespace, kind, id, version, next));
    ephemeral.putIfAbsent = (draft) => (draft.kind === USER_ACTIVITY_KIND ? Promise.resolve(undefined) : putIfAbsent.call(ephemeral, draft));
    try {
      const linked = await roundTrip(harness, idp, 'mock', second, { intent: 'link', headers: page, returnTo: '/account/' });
      assert.equal(linked.target, '/account/', 'the link itself stands');
      assert.equal(noted().length, 1);
      assert.match(noted()[0]!, /link of mock could not be noted in their activity record, so their personal access tokens may be refused until they next sign in through it/);
      const reauth = await roundTrip(harness, idp, 'mock', second, { intent: 'reauth', headers: page });
      assert.equal(reauth.target, '/account/#step_up=confirmed');
      assert.equal(noted().length, 2);
      assert.match(noted()[1]!, /re-authentication through mock could not be noted/);
    } finally {
      ephemeral.compareAndSet = compareAndSet;
      ephemeral.putIfAbsent = putIfAbsent;
    }
    assert.equal((await harness.request('/control/v1/me', { headers: pat })).status, 401, 'as warned: the new identity has no sign-in noted');
    await roundTrip(harness, idp, 'mock', second, { intent: 'reauth', headers: page });
    assert.equal((await harness.request('/control/v1/me', { headers: pat })).status, 200, 'the next sign-in through it is noted');
  });

  it('lets an invite into a role that ends die with that role: past the end its link is refused at the start, and a sign-in without it passes it over', async () => {
    const ada = await signIn(harness, ADMIN_USER);
    const ends = harness.now + 3_600_000;
    const created = await json(await harness.request('/control/v1/invites', { method: 'POST', headers: ada, body: JSON.stringify({ target: { workspaceId: PROJECT_WORKSPACE, role: 'developer', accessEndsAt: new Date(ends).toISOString() }, email: 'contractor@northwind.test', methods: { password: false, providers: ['mock'] } }) }));
    const url = String(created['url']);
    const token = url.slice(url.indexOf('#invite=') + '#invite='.length);
    const began = harness.now;
    try {
      harness.now = ends + 60_000;
      assert.equal(await errorCode(await start(harness, 'mock', { intent: 'invite', inviteToken: token })), 'link_expired');
      // The provider makes accounts just in time, so the address is admitted as it maps them, not refused over a dead invite.
      const jit = await roundTrip(harness, idp, 'mock', { sub: 'contractor-1', email: 'contractor@northwind.test', groups: ['devs'] });
      assert.ok(jit.session !== undefined, jit.target);
      const user = userByEmail(harness, 'contractor@northwind.test');
      assert.equal(user?.via, 'jit');
      assert.deepEqual(assignmentsOf(harness, user!.id), ['member@mock']);
    } finally {
      harness.now = began;
    }
  });

  it('refuses an invite into a workspace that is no longer open, to an accept already under way, by its link or without it, even one its archive did not revoke', async () => {
    const ada = await signIn(harness, ADMIN_USER);
    const attic = String((await json(await harness.request('/control/v1/workspaces', { method: 'POST', headers: ada, body: JSON.stringify({ name: 'Attic' }) })))['id']);
    const created = await json(await harness.request('/control/v1/invites', { method: 'POST', headers: ada, body: JSON.stringify({ target: { workspaceId: attic, role: 'developer' }, email: 'attic@northwind.test', methods: { password: false, providers: ['mock'] } }) }));
    const url = String(created['url']);
    const token = url.slice(url.indexOf('#invite=') + '#invite='.length);
    // An accept through the provider is under way when the workspace is archived.
    const started = await start(harness, 'mock', { intent: 'invite', inviteToken: token });
    assert.equal(started.status, 200, await started.clone().text());
    const txCookie = started.headers.get('set-cookie')!.split(';')[0]!;
    const redirect = new URL(idp.authorize(String((await json(started))['authorizeUrl']), { sub: 'attic-0', email: 'attic@northwind.test' }));
    const archive = (query: string, body: Record<string, unknown>) => harness.request(`/control/v1/workspaces/${attic}/archive${query}`, { method: 'POST', headers: ada, body: JSON.stringify(body) });
    const preview = await json(await archive('?dryRun=true', {}));
    const archived = await archive('', { acknowledge: (preview['review'] as Record<string, unknown>)['digest'] });
    assert.equal(archived.status, 200, await archived.clone().text());
    // The archive revoked it. Put back as pending, it is one that escaped the
    // archive (written while it was in flight), and it is refused all the same.
    const stored = await harness.store.getEntity('identity', 'invite', String(created['id']));
    assert.equal(stored?.status, 'revoked');
    const { recordRevision, ...entity } = stored!;
    await harness.store.commit(randomUUID(), [{ op: 'put_entity', entity: { ...entity, status: 'pending' }, expectedRevision: recordRevision }]);
    // The accept under way comes back to the invite refused, not its role.
    assert.equal((await callback(harness, `${redirect.pathname}${redirect.search}`, txCookie)).target, '/#auth_error=invalid_link');
    assert.equal(userByEmail(harness, 'attic@northwind.test'), undefined);
    assert.equal(await errorCode(await start(harness, 'mock', { intent: 'invite', inviteToken: token })), 'invite_revoked');
    const jit = await roundTrip(harness, idp, 'mock', { sub: 'attic-1', email: 'attic@northwind.test', groups: ['devs'] });
    assert.ok(jit.session !== undefined, jit.target);
    const user = userByEmail(harness, 'attic@northwind.test');
    assert.equal(user?.via, 'jit');
    assert.deepEqual(assignmentsOf(harness, user!.id), ['member@mock']);
  });
});

describe('confirming it is you through a provider that sends auth_time only when asked', () => {
  const RETURN_TO = '/members/?tab=people';
  const MO = { sub: 'mo-at-strict', email: 'mo@northwind.test' };
  let harness: AccessHarness;
  let strict: MockIdp;
  let lax: MockIdp;
  let dir: string;

  before(async () => {
    strict = await startMockIdp({ authTimeOnRequest: true });
    lax = await startMockIdp({ clientId: 'tokedex-lax', clientSecret: 'lax-secret', authTimeOnRequest: true });
    dir = mkdtempSync(join(tmpdir(), 'aa-oidc-step-up-'));
    const file = join(dir, 'providers.json');
    writeFileSync(file, JSON.stringify({
      providers: [
        { id: 'strict', displayName: 'Strict IdP', issuer: strict.issuer, clientId: strict.clientId, clientSecretEnv: 'TOKEDEX_OIDC_STRICT_SECRET', allowInsecureHttp: true },
        { id: 'lax', displayName: 'Lax IdP', issuer: lax.issuer, clientId: lax.clientId, clientSecretEnv: 'TOKEDEX_OIDC_LAX_SECRET', allowInsecureHttp: true, stepUp: 'accept_fresh_login' },
      ],
    }));
    harness = await accessHarness({ planeEnv: { ...PLANE_ENV, TOKEDEX_OIDC_PROVIDERS_FILE: file, TOKEDEX_OIDC_STRICT_SECRET: strict.clientSecret, TOKEDEX_OIDC_LAX_SECRET: lax.clientSecret } });
    // A whole second, so an auth_time (in seconds) can sit exactly on the window's edge.
    harness.now = Math.floor(Date.now() / 1000) * 1000;
    const mo = await signIn(harness, MEMBER_USER);
    assert.equal((await roundTrip(harness, strict, 'strict', MO, { intent: 'link', headers: mo, returnTo: '/account/' })).target, '/account/');
    assert.equal((await roundTrip(harness, lax, 'lax', { sub: 'mo-at-lax', email: MO.email }, { intent: 'link', headers: mo, returnTo: '/account/' })).target, '/account/');
    const noor = await signIn(harness, OTHER_MEMBER);
    assert.equal((await roundTrip(harness, strict, 'strict', { sub: 'noor-at-strict', email: 'noor@northwind.test' }, { intent: 'link', headers: noor, returnTo: '/account/' })).target, '/account/');
  });

  after(async () => {
    await harness.close();
    await strict.close();
    await lax.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A session of Mo's whose sign-in is older than any step-up allows. */
  const stale = () => signIn(harness, MEMBER_USER, harness.now - STEP_UP_WINDOW_MS - 1);
  const steppedUp = async (headers: Record<string, string>): Promise<boolean> => {
    const profile = await json(await harness.request('/control/v1/profile', { headers }));
    return Date.parse(String(profile['stepUpUntil'])) > harness.now;
  };
  const reauth = (idp: MockIdp, providerId: string, headers: Record<string, string>, options: RoundTripOptions = {}) =>
    roundTrip(harness, idp, providerId, providerId === 'lax' ? { sub: 'mo-at-lax', email: MO.email } : MO, { intent: 'reauth', headers, returnTo: RETURN_TO, ...options });

  it('asks for auth_time as an essential claim on a re-authentication, and not on a sign-in', async () => {
    const from = strict.authorizations.length;
    await reauth(strict, 'strict', await stale());
    await roundTrip(harness, strict, 'strict', MO);
    const [fresh, login] = strict.authorizations.slice(from);
    assert.equal(fresh?.get('prompt'), 'login');
    assert.equal(fresh?.get('max_age'), '0');
    assert.deepEqual(JSON.parse(fresh?.get('claims') ?? 'null'), { id_token: { auth_time: { essential: true } } });
    for (const name of ['prompt', 'max_age', 'claims']) assert.equal(login?.has(name), false, name);
  });

  it('confirms a fresh sign-in in the same session, and lands back on the page that asked', async () => {
    const page = await stale();
    assert.equal(await steppedUp(page), false);
    const trip = await reauth(strict, 'strict', page);
    assert.equal(trip.target, `${RETURN_TO}#step_up=confirmed`);
    assert.equal(trip.session, undefined, 'the cookie is not replaced');
    assert.equal(await steppedUp(page), true);
  });

  it('lands a step-up begun on the approval page back on that page, where the staged change waits', async () => {
    const trip = await reauth(strict, 'strict', await stale(), { returnTo: '/approve/' });
    assert.equal(trip.target, '/approve/#step_up=confirmed');
  });

  it('refuses a token without auth_time, and names that reason on the page, in the journal and to the operator', async () => {
    const page = await stale();
    const warned = harness.warnings.length;
    const trip = await reauth(strict, 'strict', page, { forgery: { authAgeSeconds: null } });
    assert.equal(trip.target, `${RETURN_TO}#auth_error=reauth_auth_time_missing`);
    assert.equal(trip.session, undefined);
    assert.equal(await steppedUp(page), false, 'the session was not stepped up');
    const denials = await journaled(harness, (record) => record['eventType'] === 'control.auth.denied' && (record['data'] as { reasonCode?: string }).reasonCode === 'reauth_auth_time_missing');
    assert.equal(denials.length, 1);
    assert.equal((denials[0]!['data'] as { routeTemplate?: string }).routeTemplate, '/auth/v1/oidc/:providerId/callback');
    assert.deepEqual([(denials[0]!['actor'] as { kind?: string }).kind, (denials[0]!['actor'] as { id?: string }).id], ['user', MEMBER_USER]);
    const logged = harness.warnings.slice(warned);
    assert.equal(logged.length, 1, logged.join('\n'));
    assert.match(logged[0]!, /auth_time/);
    assert.match(logged[0]!, /accept_fresh_login/);
    const callback = new URL(trip.callback.path, 'http://callback.invalid').searchParams;
    const authorization = strict.authorizations.at(-1)!;
    for (const secret of [callback.get('code'), callback.get('state'), authorization.get('nonce'), authorization.get('code_challenge'), MO.email, MO.sub]) {
      assert.ok(secret !== null && secret !== undefined && !logged[0]!.includes(secret), `the log names no ${secret}`);
    }
  });

  it('holds auth_time to the window to the second: 120 s before the round trip began passes, 121 s is refused as too old', async () => {
    const page = await stale();
    const startedAt = harness.now;
    const warned = harness.warnings.length;
    const old = await reauth(strict, 'strict', page, { forgery: { authTime: (startedAt - 121_000) / 1000 } });
    assert.equal(old.target, `${RETURN_TO}#auth_error=reauth_auth_time_stale`);
    assert.equal(await steppedUp(page), false);
    const logged = harness.warnings.slice(warned);
    assert.equal(logged.length, 1, logged.join('\n'));
    assert.match(logged[0]!, /\b121 s\b/);
    assert.match(logged[0]!, /\b120 s\b/);
    const edge = await reauth(strict, 'strict', page, { forgery: { authTime: (startedAt - 120_000) / 1000 } });
    assert.equal(edge.target, `${RETURN_TO}#step_up=confirmed`);
    assert.equal(await steppedUp(page), true);
  });

  it('refuses an identity linked to someone else, steps nothing up, and tells the operator without naming either', async () => {
    const page = await stale();
    const warned = harness.warnings.length;
    const noor = { sub: 'noor-at-strict', email: 'noor@northwind.test' };
    const trip = await roundTrip(harness, strict, 'strict', noor, { intent: 'reauth', headers: page, returnTo: RETURN_TO });
    assert.equal(trip.target, `${RETURN_TO}#auth_error=reauth_identity_mismatch`);
    assert.equal(await steppedUp(page), false);
    const logged = harness.warnings.slice(warned);
    assert.equal(logged.length, 1, logged.join('\n'));
    assert.match(logged[0]!, /not one linked to the person confirming/);
    const callback = new URL(trip.callback.path, 'http://callback.invalid').searchParams;
    const authorization = strict.authorizations.at(-1)!;
    for (const secret of [callback.get('code'), callback.get('state'), authorization.get('nonce'), noor.email, noor.sub, MO.email, MO.sub, MEMBER_USER, OTHER_MEMBER]) {
      assert.ok(secret !== null && !logged[0]!.includes(secret), `the log names no ${secret}`);
    }
  });

  it('accepts a fresh login without auth_time where the provider is set to', async () => {
    const page = await stale();
    const trip = await reauth(lax, 'lax', page, { forgery: { authAgeSeconds: null } });
    assert.equal(trip.target, `${RETURN_TO}#step_up=confirmed`);
    assert.equal(await steppedUp(page), true);
  });

  it('holds an auth_time to the window where the provider is set to accept a fresh login without one', async () => {
    const page = await stale();
    const old = await reauth(lax, 'lax', page, { forgery: { authAgeSeconds: 3600 } });
    assert.equal(old.target, `${RETURN_TO}#auth_error=reauth_auth_time_stale`);
    assert.equal(await steppedUp(page), false);
    const fresh = await reauth(lax, 'lax', page);
    assert.equal(fresh.target, `${RETURN_TO}#step_up=confirmed`);
    assert.equal(await steppedUp(page), true);
  });


  it('steps up the session that started the round trip, whatever cookie comes back with it, so the fragment proves nothing about the page it lands on', async () => {
    const mo = await stale();
    const noor = await signIn(harness, OTHER_MEMBER, harness.now - STEP_UP_WINDOW_MS - 1);
    const started = await start(harness, 'strict', { intent: 'reauth', returnTo: RETURN_TO }, mo);
    const txCookie = started.headers.get('set-cookie')!.split(';')[0]!;
    const redirect = new URL(strict.authorize(String((await json(started))['authorizeUrl']), MO));
    const landed = await callback(harness, `${redirect.pathname}${redirect.search}`, `${txCookie}; ${noor['cookie']!}`);
    assert.equal(landed.target, `${RETURN_TO}#step_up=confirmed`);
    assert.equal(landed.session, undefined);
    assert.equal(await steppedUp(mo), true, 'the session that started it');
    assert.equal(await steppedUp(noor), false, 'not the one whose cookie came back');
  });

  it('keeps to the home page for a callback it cannot tie to a round trip', async () => {
    const page = await stale();
    const started = await start(harness, 'strict', { intent: 'reauth', returnTo: RETURN_TO }, page);
    const redirect = new URL(strict.authorize(String((await json(started))['authorizeUrl']), MO));
    const unbound = await callback(harness, `${redirect.pathname}${redirect.search}`, page['cookie']!);
    assert.equal(unbound.target, '/#auth_error=sso_failed');
    assert.equal(await steppedUp(page), false);
  });
});

describe('a sign-in through a provider is a recent sign-in only from when the person signed in there', () => {
  const MO = { sub: 'mo-at-fresh', email: 'mo@northwind.test' };
  let harness: AccessHarness;
  let idp: MockIdp;
  let dir: string;

  before(async () => {
    idp = await startMockIdp({ clientId: 'tokedex-fresh', clientSecret: 'fresh-secret' });
    dir = mkdtempSync(join(tmpdir(), 'aa-oidc-sign-in-fresh-'));
    const file = join(dir, 'providers.json');
    writeFileSync(file, JSON.stringify({
      providers: [{ id: 'fresh', displayName: 'Fresh IdP', issuer: idp.issuer, clientId: idp.clientId, clientSecretEnv: 'TOKEDEX_OIDC_FRESH_SECRET', allowInsecureHttp: true }],
    }));
    harness = await accessHarness({ planeEnv: { ...PLANE_ENV, TOKEDEX_OIDC_PROVIDERS_FILE: file, TOKEDEX_OIDC_FRESH_SECRET: idp.clientSecret } });
    // A whole second, as auth_time is in seconds.
    harness.now = Math.floor(Date.now() / 1000) * 1000;
    const mo = await signIn(harness, MEMBER_USER);
    assert.equal((await roundTrip(harness, idp, 'fresh', MO, { intent: 'link', headers: mo, returnTo: '/account/' })).target, '/account/');
  });

  after(async () => {
    await harness.close();
    await idp.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const signInAt = async (forgery: GrantForgery): Promise<Record<string, string>> => {
    const trip = await roundTrip(harness, idp, 'fresh', MO, { forgery });
    assert.ok(trip.session !== undefined, trip.target);
    return pageFor(harness, trip.session);
  };
  const stepUpUntil = async (headers: Record<string, string>): Promise<number> =>
    Date.parse(String((await json(await harness.request('/control/v1/profile', { headers })))['stepUpUntil'])) || 0;
  const mint = (headers: Record<string, string>) => harness.request('/control/v1/management-keys', { method: 'POST', headers, body: JSON.stringify({ name: 'mo token', personal: true, grants: [{ permissions: ['management_keys.read'], scope: { self: true } }], expiresIn: '30d' }) });

  it('a silent round trip on an old provider session is not stepped up; a re-authentication is', async () => {
    const page = await signInAt({ authTime: (harness.now - 3_600_000) / 1000 });
    assert.ok(await stepUpUntil(page) <= harness.now, 'no step-up from an hour-old sign-in at the provider');
    assert.equal(await errorCode(await mint(page)), 'reauthentication_required');
    const reauth = await roundTrip(harness, idp, 'fresh', MO, { intent: 'reauth', headers: page });
    assert.equal(reauth.target, '/account/#step_up=confirmed');
    assert.equal(await stepUpUntil(page), harness.now + STEP_UP_WINDOW_MS);
    assert.equal((await mint(page)).status, 201);
  });

  it('a sign-in without auth_time is not stepped up', async () => {
    const page = await signInAt({ authAgeSeconds: null });
    assert.ok(await stepUpUntil(page) <= harness.now);
    assert.equal(await errorCode(await mint(page)), 'reauthentication_required');
  });

  it('the step-up runs from auth_time, and no later than now', async () => {
    assert.equal(await stepUpUntil(await signInAt({ authTime: (harness.now - 60_000) / 1000 })), harness.now - 60_000 + STEP_UP_WINDOW_MS);
    assert.equal(await stepUpUntil(await signInAt({ authTime: (harness.now + 60_000) / 1000 })), harness.now + STEP_UP_WINDOW_MS);
  });
});

describe('the identity provider\'s sync across replicas', () => {
  let r1: AccessHarness;
  let r2: AccessHarness;
  let idp: MockIdp;
  let dir: string;

  before(async () => {
    idp = await startMockIdp();
    dir = mkdtempSync(join(tmpdir(), 'aa-oidc-replicas-'));
    const file = join(dir, 'providers.json');
    writeFileSync(file, JSON.stringify({
      providers: [{
        id: 'mock', displayName: 'Mock IdP', issuer: idp.issuer, clientId: idp.clientId, clientSecretEnv: 'TOKEDEX_OIDC_MOCK_SECRET',
        allowInsecureHttp: true, jit: true, allowedEmailDomains: ['northwind.test'],
        roleMapping: { sync: 'on_login', allowSuperRole: true, orgRoles: { owner: ['admins'], member: ['devs'] } },
      }],
    }));
    const planeEnv = { ...PLANE_ENV, TOKEDEX_OIDC_PROVIDERS_FILE: file, TOKEDEX_OIDC_MOCK_SECRET: idp.clientSecret };
    r1 = await accessHarness({ fresh: true, planeEnv, shared: true });
    // The provider's tokens carry real times; both replicas' clocks follow them.
    r1.now = Date.now();
    // Two Owners from the provider's owner group, made just in time on r1.
    for (const sub of ['owner-a', 'owner-b']) assert.equal((await roundTrip(r1, idp, 'mock', { sub, email: `${sub}@northwind.test`, groups: ['admins'] })).target, '/');
    r2 = await accessReplica(r1, { planeEnv });
    r2.now = r1.now;
  });

  after(async () => {
    await r2.close();
    await r1.close();
    await idp.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the last Owner when two of them leave the owner group and sign in on two replicas at once', async () => {
    const owners = () => [...r1.runtime.service.model().identity.users.values()]
      .filter((user) => user.status === 'active' && assignmentsOf(r1, user.id).includes('owner@mock'))
      .map((user) => user.email);
    assert.deepEqual(owners().sort(), ['owner-a@northwind.test', 'owner-b@northwind.test']);
    // owner-a's sign-in is planned on r1, with owner-b still an Owner, and held there.
    const hold = holdNextCommit(r1);
    const first = roundTrip(r1, idp, 'mock', { sub: 'owner-a', email: 'owner-a@northwind.test', groups: ['devs'] });
    await hold.planned;
    assert.equal((await roundTrip(r2, idp, 'mock', { sub: 'owner-b', email: 'owner-b@northwind.test', groups: ['devs'] })).target, '/');
    hold.release();
    assert.equal((await first).target, '/');
    await r1.runtime.service.serialiser.run(() => r1.runtime.service.refreshUnserialized());
    assert.deepEqual(owners(), ['owner-a@northwind.test'], 'planned again on owner-b\'s demotion, the sync keeps owner-a');
    assert.ok(r1.warnings.some((line) => line.includes('last_admin_kept')));
  });
});

describe('one provider login is one confirmation', () => {
  const MO = { sub: 'mo-at-fresh', email: 'mo@northwind.test' };
  const OPS = 'ws_01J9ZX0000000000000000DPS1';
  const STAGE = '/control/v1/staged-changes';
  type Body = Record<string, unknown>;
  let harness: AccessHarness;
  let idp: MockIdp;
  let lax: MockIdp;
  let dir: string;

  before(async () => {
    idp = await startMockIdp({ clientId: 'tokedex-fresh', clientSecret: 'fresh-secret' });
    lax = await startMockIdp({ clientId: 'tokedex-lax', clientSecret: 'lax-secret' });
    dir = mkdtempSync(join(tmpdir(), 'aa-oidc-claim-'));
    const file = join(dir, 'providers.json');
    writeFileSync(file, JSON.stringify({ providers: [
      { id: 'fresh', displayName: 'Fresh IdP', issuer: idp.issuer, clientId: idp.clientId, clientSecretEnv: 'TOKEDEX_OIDC_FRESH_SECRET', allowInsecureHttp: true },
      { id: 'lax', displayName: 'Lax IdP', issuer: lax.issuer, clientId: lax.clientId, clientSecretEnv: 'TOKEDEX_OIDC_LAX_SECRET', allowInsecureHttp: true, stepUp: 'accept_fresh_login' },
      { id: 'okta', displayName: 'Okta', issuer: 'https://idp.example.test', clientId: 'tokedex', tokenEndpointAuth: 'none' },
    ] }));
    harness = await accessHarness({
      planeEnv: { ...PLANE_ENV, TOKEDEX_OIDC_PROVIDERS_FILE: file, TOKEDEX_OIDC_FRESH_SECRET: idp.clientSecret, TOKEDEX_OIDC_LAX_SECRET: lax.clientSecret },
      seed: async (store) => {
        await seedIdentity(store);
        await store.commit(randomUUID(), [
          { op: 'put_entity', entity: workspaceEntity(OPS, 'Ops'), expectedRevision: null },
          { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA07', MEMBER_USER, 'workspace_admin', { workspaceId: PROJECT_WORKSPACE }), expectedRevision: null },
          { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA08', MEMBER_USER, 'workspace_admin', { workspaceId: OPS }), expectedRevision: null },
          // Owner, to sign everyone out.
          { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA09', MEMBER_USER, 'owner'), expectedRevision: null },
        ]);
      },
    });
    // Whole seconds, as an ID token's auth_time is.
    harness.now = Math.floor(Date.now() / 1000) * 1000;
  });
  after(async () => {
    await harness.close();
    await idp.close();
    await lax.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const post = (path: string, headers: Record<string, string>, body: Body) => harness.request(path, { method: 'POST', headers, body: JSON.stringify(body) });
  async function stage(token: string, workspaceId: string, group = 'eng'): Promise<{ readonly id: string; readonly code: string }> {
    const reply = await harness.request(STAGE, { method: 'POST', headers: bearer(token), body: JSON.stringify({ op: 'idp_bindings', edits: [{ workspaceId, add: [{ providerId: 'okta', group, role: 'viewer' }] }] }) });
    const body = await json(reply);
    assert.equal(reply.status, 201, JSON.stringify(body));
    return { id: String(body['id']), code: String(body['userCode']) };
  }
  async function digestOf(session: Record<string, string>, change: { readonly id: string; readonly code: string }): Promise<string> {
    const body = await json(await post(`${STAGE}/${change.id}/preview`, session, { userCode: change.code }));
    assert.equal(body['refusal'], null, JSON.stringify(body['refusal']));
    return String((body['review'] as Body)['digest']);
  }
  /** `applied`, or the refusal's code. */
  async function approve(session: Record<string, string>, change: { readonly id: string; readonly code: string }): Promise<unknown> {
    const body = await json(await post(`${STAGE}/${change.id}/approve`, session, { userCode: change.code, reviewDigest: await digestOf(session, change) }));
    return body['state'] ?? (body['error'] as Body | undefined)?.['code'];
  }
  const signedInAt = async (authTimeMs: number): Promise<Record<string, string>> => {
    const trip = await roundTrip(harness, idp, 'fresh', MO, { forgery: { authTime: authTimeMs / 1000 } });
    assert.ok(trip.session !== undefined, trip.target);
    return pageFor(harness, trip.session);
  };

  it('approves one of two staged changes with one provider login, confirmed and then signed in again through it', async () => {
    const local = await signIn(harness, MEMBER_USER);
    assert.equal((await roundTrip(harness, idp, 'fresh', MO, { intent: 'link', headers: local, returnTo: '/account/' })).target, '/account/');
    const minted = await json(await post('/control/v1/management-keys', local, { name: 'cli', personal: true, expiresIn: '30d', grants: [{ permissions: ['idp_bindings.stage'], scope: { workspaceIds: [PROJECT_WORKSPACE, OPS] } }] }));
    const token = String(minted['token']);
    const page = await signedInAt(harness.now - 3_600_000);
    const first = await stage(token, PROJECT_WORKSPACE);
    const second = await stage(token, OPS);
    await digestOf(page, first);
    await digestOf(page, second);
    // One login at the provider; the gateway handles its callback 300 ms later.
    const loginAt = harness.now + 5000;
    harness.now = loginAt + 300;
    assert.equal((await roundTrip(harness, idp, 'fresh', MO, { intent: 'reauth', headers: page, returnTo: '/approve/', forgery: { authTime: loginAt / 1000 } })).target, '/approve/#step_up=confirmed');
    assert.equal(await approve(page, first), 'applied');
    harness.now += 2000;
    assert.equal(await approve(await signedInAt(loginAt), second), 'reauthentication_required', 'the same login, reaching a new session');
    // Signing everyone out issues this session again: the new one is still that login, not a new sign-in.
    const loginOf = async (headers: Record<string, string>) => {
      const { id } = (await json(await harness.request('/auth/v1/session', { headers })))['session'] as { id: string };
      const via = (await harness.plane.sessions.inspect(id))?.principal.via;
      return via?.method === 'session' ? via.login : undefined;
    };
    const login = await loginOf(page);
    assert.equal(login, `fresh.${loginAt}`);
    assert.equal(await loginOf(await pageOf(await post('/control/v1/identity-settings/sign-out-everyone', page, {}))), login);
  });

  it('approves one change per provider login when the provider clock runs ahead, and caps the step-up at now', async () => {
    const local = await signIn(harness, MEMBER_USER);
    const minted = await json(await post('/control/v1/management-keys', local, { name: 'cli-ahead', personal: true, expiresIn: '30d', grants: [{ permissions: ['idp_bindings.stage'], scope: { workspaceIds: [PROJECT_WORKSPACE, OPS] } }] }));
    const token = String(minted['token']);
    const page = await signedInAt(harness.now - 3_600_000);
    const first = await stage(token, PROJECT_WORKSPACE, 'ops');
    const second = await stage(token, OPS, 'ops');
    await digestOf(page, first);
    await digestOf(page, second);
    // The provider's clock is ahead, within the 120 s allowed: its auth_time is after the gateway's now at every callback.
    harness.now += 5000;
    const loginAt = harness.now + 100_000;
    assert.equal((await roundTrip(harness, idp, 'fresh', MO, { intent: 'reauth', headers: page, returnTo: '/approve/', forgery: { authTime: loginAt / 1000 } })).target, '/approve/#step_up=confirmed');
    const profile = await json(await harness.request('/control/v1/profile', { headers: page }));
    assert.equal(Date.parse(String(profile['stepUpUntil'])), harness.now + STEP_UP_WINDOW_MS, 'the confirmation counts from now, not from the provider time');
    assert.equal(await approve(page, first), 'applied');
    harness.now += 2000;
    assert.equal(await approve(await signedInAt(loginAt), second), 'reauthentication_required', 'the same login, stamped later by the cap');
  });

  it('refuses a confirmation whose auth_time is more than 120 s ahead under accept_fresh_login too', async () => {
    const local = await signIn(harness, MEMBER_USER);
    assert.equal((await roundTrip(harness, lax, 'lax', MO, { intent: 'link', headers: local, returnTo: '/account/' })).target, '/account/');
    const minted = await json(await post('/control/v1/management-keys', local, { name: 'cli-lax', personal: true, expiresIn: '30d', grants: [{ permissions: ['idp_bindings.stage'], scope: { workspaceIds: [PROJECT_WORKSPACE] } }] }));
    const page = await signIn(harness, MEMBER_USER, harness.now - 3_600_000);
    const change = await stage(String(minted['token']), PROJECT_WORKSPACE, 'lax-ahead');
    await digestOf(page, change);
    harness.now += 5000;
    const trip = await roundTrip(harness, lax, 'lax', MO, { intent: 'reauth', headers: page, returnTo: '/approve/', forgery: { authTime: (harness.now + 12 * 60_000) / 1000 } });
    assert.equal(trip.target, '/approve/#auth_error=reauth_auth_time_missing', 'not counted from now with no login');
    assert.equal(await approve(page, change), 'reauthentication_required');
  });

  it('refuses a confirmation and counts a sign-in as none when auth_time is more than 120 s ahead of the gateway', async () => {
    const local = await signIn(harness, MEMBER_USER);
    const minted = await json(await post('/control/v1/management-keys', local, { name: 'cli-far-ahead', personal: true, expiresIn: '30d', grants: [{ permissions: ['idp_bindings.stage'], scope: { workspaceIds: [PROJECT_WORKSPACE] } }] }));
    const token = String(minted['token']);
    for (const minutes of [12, 25]) {
      const page = await signedInAt(harness.now - 3_600_000);
      const change = await stage(token, PROJECT_WORKSPACE, `ahead-${minutes}`);
      await digestOf(page, change);
      harness.now += 5000;
      const loginAt = harness.now + minutes * 60_000;
      const trip = await roundTrip(harness, idp, 'fresh', MO, { intent: 'reauth', headers: page, returnTo: '/approve/', forgery: { authTime: loginAt / 1000 } });
      assert.equal(trip.target, '/approve/#auth_error=reauth_auth_time_missing', `${minutes} min ahead`);
      assert.match(harness.warnings.at(-1) ?? '', new RegExp(`auth_time is ${minutes * 60} s ahead .* so the confirmation is refused;`, 'u'));
      const signedIn = await signedInAt(loginAt);
      const profile = await json(await harness.request('/control/v1/profile', { headers: signedIn }));
      assert.ok(!(Date.parse(String(profile['stepUpUntil'])) > harness.now), `${minutes} min ahead: a sign-in through that login gives no step-up`);
      assert.equal(await approve(signedIn, change), 'reauthentication_required', `${minutes} min ahead`);
    }
  });
});
