// SCIM provisioning end to end: the mounted `/scim/v2/<providerId>` plane, an
// in-process OpenID provider for the sign-ins that link and bind, and the
// journal. Each case is one behaviour a provider's push must have.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll as after, beforeAll as before, describe, it } from 'vitest';
import { ADMIN_USER, MASTER_AUTH, MEMBER_USER, OTHER_MEMBER, PLANE_ENV, accessHarness, accessReplica, signIn, type AccessHarness } from '../control-plane.fixtures.js';
import { JSON_POST, errorCode, journaled, json } from '../identity/identity.fixtures.js';
import { startMockIdp, type MockIdp } from '../identity/oidc/mock-idp.fixtures.js';
import { signInThrough } from './scim.fixtures.js';
import { SCIM_ROUTES } from './plane.js';
import { scimRecordsIn } from './scim-tx.js';
import { newScimUserId } from './users.js';

const OKTA_TOKEN = 'okta-scim-test-token-'.padEnd(48, '0');
const ENTRA_TOKEN = 'entra-scim-test-token-'.padEnd(48, '1');
const OKTA_NEXT_TOKEN = 'okta-scim-next-token-'.padEnd(48, '9');

function scim(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/scim+json', ...extra };
}

describe('SCIM provisioning', () => {
  let harness: AccessHarness;
  let okta: MockIdp;
  let entra: MockIdp;
  let dir: string;

  const users = (provider = 'okta') => `/scim/v2/${provider}/Users`;
  const post = (body: Record<string, unknown>, provider = 'okta', token = OKTA_TOKEN) =>
    harness.request(users(provider), { method: 'POST', headers: scim(token), body: JSON.stringify({ schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], ...body }) });
  const patch = (id: string, operations: readonly Record<string, unknown>[], provider = 'okta', token = OKTA_TOKEN) =>
    harness.request(`${users(provider)}/${id}`, { method: 'PATCH', headers: scim(token), body: JSON.stringify({ schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: operations }) });
  const person = (userId: string) => harness.runtime.service.model().identity.users.get(userId);
  const personByEmail = (email: string) => [...harness.runtime.service.model().identity.users.values()].find((user) => user.email === email && user.status !== 'deprovisioned');
  const record = (id: string, provider = 'okta') => scimRecordsIn(harness.runtime.service.model().entities, provider).find((candidate) => candidate.id === id);
  const user = (email: string, externalId: string, extra: Record<string, unknown> = {}) => ({ userName: email, externalId, name: { givenName: 'Grace', familyName: 'Hopper' }, emails: [{ value: email, type: 'work', primary: true }], active: true, ...extra });

  before(async () => {
    okta = await startMockIdp({ clientId: 'tokedex-okta', clientSecret: 'okta-client-secret' });
    entra = await startMockIdp({ clientId: 'tokedex-entra', clientSecret: 'entra-client-secret' });
    dir = mkdtempSync(join(tmpdir(), 'aa-scim-'));
    const file = join(dir, 'providers.json');
    const common = { allowInsecureHttp: true, allowedEmailDomains: ['example.test', 'northwind.test'] };
    writeFileSync(file, JSON.stringify({
      providers: [
        { id: 'okta', displayName: 'Okta', issuer: okta.issuer, clientId: okta.clientId, clientSecretEnv: 'TOKEDEX_OIDC_OKTA_SECRET', ...common, scim: { tokenEnv: 'TOKEDEX_OIDC_OKTA_SCIM', nextTokenEnv: 'TOKEDEX_OIDC_OKTA_SCIM_NEXT', linkClaim: 'sub' } },
        { id: 'entra', displayName: 'Entra', issuer: entra.issuer, clientId: entra.clientId, clientSecretEnv: 'TOKEDEX_OIDC_ENTRA_SECRET', ...common, scim: { tokenEnv: 'TOKEDEX_OIDC_ENTRA_SCIM', linkClaim: 'oid' } },
      ],
    }));
    harness = await accessHarness({
      planeEnv: {
        ...PLANE_ENV,
        TOKEDEX_OIDC_PROVIDERS_FILE: file,
        TOKEDEX_OIDC_OKTA_SECRET: okta.clientSecret,
        TOKEDEX_OIDC_ENTRA_SECRET: entra.clientSecret,
        TOKEDEX_OIDC_OKTA_SCIM: OKTA_TOKEN,
        TOKEDEX_OIDC_OKTA_SCIM_NEXT: OKTA_NEXT_TOKEN,
        TOKEDEX_OIDC_ENTRA_SCIM: ENTRA_TOKEN,
      },
    });
    harness.now = Date.now();
  });

  after(async () => {
    await harness.close();
    await okta.close();
    await entra.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('serves exactly its routes, behind its own gate', () => {
    const under = harness.app.routes.filter((route) => route.path === '/scim' || route.path.startsWith('/scim/'));
    assert.equal(under[0]?.handler, harness.plane.scim.gate, 'the gate runs before anything else under /scim');
    assert.deepEqual(under.filter((route) => route.method === 'ALL').map((route) => route.path), ['/scim/*', '/scim/*'], 'the gate, then the plane\'s own 404');
    assert.deepEqual(
      under.filter((route) => route.method !== 'ALL').map((route) => `${route.method} ${route.path}`).sort(),
      SCIM_ROUTES.map((route) => `${route.method} /scim${route.path}`).sort(),
    );
  });

  it('accepts only the path\'s own provider\'s token', async () => {
    const config = '/scim/v2/okta/ServiceProviderConfig';
    for (const [label, headers] of [
      ['no token', {}],
      ['the master key', MASTER_AUTH],
      ['another provider\'s token', scim(ENTRA_TOKEN)],
    ] as const) {
      const refused = await harness.request(config, { headers });
      assert.equal(refused.status, 401, label);
      assert.equal(refused.headers.get('content-type'), 'application/scim+json', label);
    }
    assert.equal((await harness.request('/scim/v2/nobody/ServiceProviderConfig', { headers: scim(OKTA_TOKEN) })).status, 401, 'an unknown provider is refused as a wrong token is');
    const served = await harness.request(config, { headers: scim(OKTA_TOKEN) });
    assert.equal(served.status, 200);
    assert.equal((await harness.request(config, { headers: scim(OKTA_NEXT_TOKEN) })).status, 200, 'and the next token, during a rotation');
    assert.deepEqual((await json(served))['patch'], { supported: true });
 
    // From a public address, a spent window refuses even the right token, so a guess learns nothing.
    harness.peer = '203.0.113.9';
    try {
      for (let attempt = 0; attempt < 10; attempt += 1) assert.equal((await harness.request(config, { headers: scim(ENTRA_TOKEN) })).status, 401);
      assert.equal((await harness.request(config, { headers: scim(OKTA_TOKEN) })).status, 429);
    } finally {
      harness.peer = undefined;
    }
  });

  it('serves no Groups to a provider that takes none, and offers none in its discovery', async () => {
    const created = await harness.request('/scim/v2/okta/Groups', { method: 'POST', headers: scim(OKTA_TOKEN), body: JSON.stringify({ schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'], displayName: 'Team', members: [] }) });
    assert.equal(created.status, 404);
    const types = await json(await harness.request('/scim/v2/okta/ResourceTypes', { headers: scim(OKTA_TOKEN) }));
    assert.deepEqual((types['Resources'] as Record<string, unknown>[]).map((type) => type['id']), ['User']);
  });

  it('creates a person, links their first sign-in by the provider\'s claim, and disables them when the provider deactivates them', async () => {
    // Entra's connection test: a filter on a random value is an empty list, not a 404.
    const probe = await harness.request(`${users()}?filter=${encodeURIComponent('userName eq "nobody-7f3a@northwind.test"')}`, { headers: scim(OKTA_TOKEN) });
    assert.equal(probe.status, 200);
    assert.equal((await json(probe))['totalResults'], 0);

    const created = await post(user('grace@northwind.test', 'okta-grace'));
    assert.equal(created.status, 201, await created.clone().text());
    const resource = await json(created);
    const id = String(resource['id']);
    assert.match(id, /^scu_/);
    assert.equal(created.headers.get('location'), `${PLANE_ENV.TOKEDEX_PUBLIC_URL}/scim/v2/okta/Users/${id}`);
    const grace = personByEmail('grace@northwind.test')!;
    assert.equal(grace.via, 'scim');
    assert.equal(grace.emailVerified, false, 'a push never proves an address');
    assert.equal(grace.displayName, 'Grace Hopper');

    const found = await json(await harness.request(`${users()}?filter=${encodeURIComponent('userName eq "GRACE@northwind.test"')}`, { headers: scim(OKTA_TOKEN) }));
    assert.equal(found['totalResults'], 1);

    // Her first sign-in is joined to her by the provider's claim, not her address.
    const first = await signInThrough(harness, okta, 'okta', { sub: 'okta-grace', email: 'grace@northwind.test' });
    assert.notEqual(first.session, undefined, first.target);
    assert.equal(harness.runtime.service.model().identityLinks.get(grace.id)?.length, 1);
    const session = () => harness.request('/auth/v1/session', { headers: { cookie: first.session! } });
    assert.equal((await session()).status, 200);

    // Entra without aadOptscim062020: PascalCase op, a string boolean.
    const deactivate = [{ op: 'Replace', path: 'active', value: 'False' }];
    assert.equal((await patch(id, deactivate)).status, 200);
    assert.equal(person(grace.id)?.status, 'disabled');
    assert.notEqual((await session()).status, 200, 'her session ended');
    const events = await journaled(harness, (event) => event['eventType'] === 'control.change.completed' && (event['resource'] as Record<string, unknown>)['id'] === id);
    assert.deepEqual(events.map((event) => event['actor']), [
      { kind: 'identity_provider', id: 'okta', authMethod: 'bearer' },
      { kind: 'identity_provider', id: 'okta', authMethod: 'bearer' },
    ]);
    // A retry changes nothing and journals nothing.
    assert.equal((await patch(id, deactivate)).status, 200);
    assert.equal((await journaled(harness, (event) => event['eventType'] === 'control.change.completed' && (event['resource'] as Record<string, unknown>)['id'] === id)).length, 2);
    assert.equal((await signInThrough(harness, okta, 'okta', { sub: 'okta-grace', email: 'grace@northwind.test' })).target, '/#auth_error=user_disabled');
  });

  it('keeps an administrator\'s Disable when the provider says the person is active', async () => {
    const id = String((await json(await post(user('hold@northwind.test', 'okta-hold'))))['id']);
    const held = personByEmail('hold@northwind.test')!;
    const admin = await signIn(harness, ADMIN_USER);
    assert.equal((await harness.request(`/control/v1/users/${held.id}/disable`, { method: 'POST', headers: admin, body: '{}' })).status, 200);
    assert.equal(record(id)?.localHold, true);
    assert.equal((await patch(id, [{ op: 'replace', value: { active: true } }])).status, 200);
    assert.equal(person(held.id)?.status, 'disabled', 'the provider does not lift the hold');
    const view = await json(await harness.request(`/control/v1/users/${held.id}`, { headers: admin }));
    assert.deepEqual(view['managedBy'], { providerId: 'okta', recordId: id, idpActive: true, localHold: true, removed: false });
    assert.equal((await harness.request(`/control/v1/users/${held.id}/enable`, { method: 'POST', headers: admin, body: '{}' })).status, 200);
    assert.equal(person(held.id)?.status, 'active');
  });

  it('keeps a deleted identity from signing in after its person is enabled here, until it is cleared', async () => {
    const id = String((await json(await post(user('gone.local@northwind.test', 'okta-gone-local'))))['id']);
    const gone = personByEmail('gone.local@northwind.test')!;
    assert.notEqual((await signInThrough(harness, okta, 'okta', { sub: 'okta-gone-local', email: 'gone.local@northwind.test' })).session, undefined);
    assert.equal((await harness.request(`${users()}/${id}`, { method: 'DELETE', headers: scim(OKTA_TOKEN) })).status, 204);
    const admin = await signIn(harness, ADMIN_USER);
    assert.equal((await harness.request(`/control/v1/users/${gone.id}/enable`, { method: 'POST', headers: admin, body: '{}' })).status, 200);
    assert.equal((await signInThrough(harness, okta, 'okta', { sub: 'okta-gone-local', email: 'gone.local@northwind.test' })).target, '/#auth_error=user_disabled');
    // Clearing takes a recent interactive session: never an API key.
    const byKey = await harness.request(`/control/v1/sso-providers/okta/scim-users/${id}`, { method: 'DELETE', headers: MASTER_AUTH });
    assert.equal(await errorCode(byKey), 'session_required');
    assert.equal((await harness.request(`/control/v1/sso-providers/okta/scim-users/${id}`, { method: 'DELETE', headers: admin })).status, 200);
    assert.notEqual((await signInThrough(harness, okta, 'okta', { sub: 'okta-gone-local', email: 'gone.local@northwind.test' })).session, undefined);
  });

  it('keeps an administrator\'s hold through the provider\'s delete and a clear', async () => {
    const id = String((await json(await post(user('kept@northwind.test', 'okta-kept'))))['id']);
    const kept = personByEmail('kept@northwind.test')!;
    assert.notEqual((await signInThrough(harness, okta, 'okta', { sub: 'okta-kept', email: 'kept@northwind.test' })).session, undefined);
    // The provider deactivates them first, then an administrator holds them.
    assert.equal((await patch(id, [{ op: 'replace', path: 'active', value: false }])).status, 200);
    const admin = await signIn(harness, ADMIN_USER);
    assert.equal((await harness.request(`/control/v1/users/${kept.id}/disable`, { method: 'POST', headers: admin, body: '{}' })).status, 200);
    assert.equal(record(id)?.localHold, true);
    assert.equal((await harness.request(`${users()}/${id}`, { method: 'DELETE', headers: scim(OKTA_TOKEN) })).status, 204);
    assert.equal((await harness.request(`/control/v1/sso-providers/okta/scim-users/${id}`, { method: 'DELETE', headers: admin })).status, 200);
    const again = await json(await post(user('kept@northwind.test', 'okta-kept')));
    assert.equal(record(String(again['id']))?.userId, kept.id, 'joined to them again by their sign-in');
    assert.equal(person(kept.id)?.status, 'disabled', 'and still held');
  });

  it('never binds a record by address, and never lets externalId move to another identity', async () => {
    // Mo signs in through Okta once: his link is the only proof of who he is there.
    const mo = person(MEMBER_USER)!;
    const moPage = await signIn(harness, MEMBER_USER);
    assert.equal((await signInThrough(harness, okta, 'okta', { sub: 'okta-mo', email: mo.email }, 'link', moPage)).target, '/account/');

    // A record for his address under someone else's id waits: an address binds nobody.
    const stranger = await post({ ...user(mo.email, 'okta-recycled'), userName: 'recycled-login' });
    assert.equal(stranger.status, 201);
    const waiting = String((await json(stranger))['id']);
    assert.equal(record(waiting)?.userId, null);
    assert.equal(person(MEMBER_USER)?.displayName, mo.displayName);
    // The Sign-in tab counts it as waiting.
    const providers = await json(await harness.request('/control/v1/sso-providers', { headers: await signIn(harness, ADMIN_USER) }));
    const oktaView = (providers['data'] as Record<string, unknown>[]).find((provider) => provider['id'] === 'okta');
    assert.deepEqual(oktaView?.['scim'], { path: '/scim/v2/okta', waiting: 1, conflicts: 0, removedUnjoined: [] });
    // That id signing in is not Mo.
    assert.equal((await signInThrough(harness, okta, 'okta', { sub: 'okta-recycled', email: 'someone@northwind.test' })).session, undefined);

    // The record under his own id binds him: that is proof.
    const own = await post(user(mo.email, 'okta-mo'));
    assert.equal(own.status, 201);
    assert.equal(record(String((await json(own))['id']))?.userId, MEMBER_USER);

    for (const [label, response, status, scimType] of [
      ['a change of externalId', await patch(waiting, [{ op: 'replace', path: 'externalId', value: 'okta-mo' }]), 400, 'mutability'],
      ['a duplicate externalId', await post(user('dup@northwind.test', 'okta-mo')), 409, 'uniqueness'],
      ['no externalId', await post({ userName: 'none@northwind.test', emails: [{ value: 'none@northwind.test', primary: true }] }), 400, 'invalidValue'],
    ] as const) {
      assert.equal(response.status, status, label);
      assert.equal((await json(response))['scimType'], scimType, label);
    }
    assert.equal(record(waiting)?.externalId, 'okta-recycled');
  });

  it('applies a PATCH whole or not at all', async () => {
    const id = String((await json(await post(user('atomic@northwind.test', 'okta-atomic'))))['id']);
    const refused = await patch(id, [
      { op: 'replace', path: 'displayName', value: 'Renamed' },
      { op: 'replace', path: 'name.givenName', value: 'Renamed' },
      { op: 'replace', path: 'id', value: 'scu_01J9ZX000000000000000000ZZ' },
    ]);
    assert.equal(refused.status, 400);
    assert.equal((await json(refused))['scimType'], 'mutability');
    assert.equal(record(id)?.profile.displayName, null);
    assert.equal(personByEmail('atomic@northwind.test')?.displayName, 'Grace Hopper');
    // A character that is not visible text is the provider's mistake (400), never a store failure it would retry for ever.
    for (const value of ['a\u0000b', '\u202Eevil']) {
      const invisible = await patch(id, [{ op: 'replace', path: 'name.givenName', value }]);
      assert.deepEqual([invisible.status, (await json(invisible))['scimType']], [400, 'invalidValue'], JSON.stringify(value));
    }
    // The schema-qualified form of Entra's filtered email path is the same path.
    const qualified = await patch(id, [{ op: 'Replace', path: 'urn:ietf:params:scim:schemas:core:2.0:User:emails[type eq "work"].value', value: 'atomic.new@northwind.test' }]);
    assert.equal(qualified.status, 200);
    assert.equal(personByEmail('atomic.new@northwind.test')?.displayName, 'Grace Hopper');
    // Attributes the gateway does not keep are ignored, not refused.
    const ignored = await patch(id, [{ op: 'Add', path: 'title', value: 'Engineer' }, { op: 'Replace', path: 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department', value: 'R&D' }]);
    assert.equal(ignored.status, 200);
  });

  it('disables on DELETE and keeps the externalId from coming back', async () => {
    const id = String((await json(await post(user('leaver@northwind.test', 'okta-leaver'))))['id']);
    const leaver = personByEmail('leaver@northwind.test')!;
    assert.notEqual((await signInThrough(harness, okta, 'okta', { sub: 'okta-leaver', email: 'leaver@northwind.test' })).session, undefined);
    assert.equal((await harness.request(`${users()}/${id}`, { method: 'DELETE', headers: scim(OKTA_TOKEN) })).status, 204);
    assert.equal((await harness.request(`${users()}/${id}`, { headers: scim(OKTA_TOKEN) })).status, 404);
    assert.equal(person(leaver.id)?.status, 'disabled', 'disabled, never offboarded');
    const again = await post(user('leaver@northwind.test', 'okta-leaver'));
    assert.equal(again.status, 409);
    // An administrator clears the tombstone; the provider then provisions the same person again, proven by their link.
    const admin = await signIn(harness, ADMIN_USER);
    assert.equal((await harness.request(`/control/v1/sso-providers/okta/scim-users/${id}`, { method: 'DELETE', headers: admin })).status, 200);
    const back = await post(user('leaver@northwind.test', 'okta-leaver'));
    assert.equal(back.status, 201, await back.clone().text());
    assert.equal(record(String((await json(back))['id']))?.userId, leaver.id);
    assert.equal(person(leaver.id)?.status, 'active');
  });

  it('refuses a re-push of someone offboarded before they ever signed in', async () => {
    await post(user('early@northwind.test', 'okta-early'));
    const early = personByEmail('early@northwind.test')!;
    const admin = await signIn(harness, ADMIN_USER);
    const plan = await json(await harness.request(`/control/v1/users/${early.id}/offboarding`, { headers: admin }));
    const offboarded = await harness.request(`/control/v1/users/${early.id}/deprovision`, { method: 'POST', headers: admin, body: JSON.stringify({ planDigest: plan['planDigest'], keys: {} }) });
    assert.equal(offboarded.status, 200, await offboarded.clone().text());
    assert.equal((await post(user('early@northwind.test', 'okta-early'))).status, 409);
  });

  it('refuses a rename in the gateway of someone the provider manages', async () => {
    await post(user('named@northwind.test', 'okta-named'));
    const named = personByEmail('named@northwind.test')!;
    const admin = await signIn(harness, ADMIN_USER);
    const renamed = await harness.request(`/control/v1/users/${named.id}`, { method: 'PATCH', headers: admin, body: JSON.stringify({ displayName: 'Someone Else' }) });
    assert.equal(renamed.status, 409);
    assert.equal(await errorCode(renamed), 'managed_by_scim');
    const breakGlass = await harness.request(`/control/v1/users/${named.id}`, { method: 'PATCH', headers: admin, body: JSON.stringify({ breakGlass: true }) });
    assert.equal(await errorCode(breakGlass), 'managed_by_scim', 'nor is their emergency sign-in turned on');
    const own = await signIn(harness, named.id);
    const self = await harness.request('/control/v1/profile', { method: 'PATCH', headers: own, body: JSON.stringify({ displayName: 'Someone Else' }) });
    assert.equal(await errorCode(self), 'managed_by_scim');
  });

  it('binds an Entra record by the object id an earlier sign-in recorded', async () => {
    // Someone already signed in through Entra: their link records the oid their token carried.
    const ada = person(ADMIN_USER)!;
    const adaPage = await signIn(harness, ADMIN_USER);
    assert.equal((await signInThrough(harness, entra, 'entra', { sub: 'entra-pairwise-ada', email: ada.email, extra: { oid: 'oid-ada' } }, 'link', adaPage)).target, '/account/');
    const created = await post(user(ada.email, 'oid-ada'), 'entra', ENTRA_TOKEN);
    assert.equal(created.status, 201, await created.clone().text());
    assert.equal(record(String((await json(created))['id']), 'entra')?.userId, ADMIN_USER);
    // The object id a link recorded is never replaced: the same subject with another one is a conflict.
    assert.equal((await signInThrough(harness, entra, 'entra', { sub: 'entra-pairwise-ada', email: ada.email, extra: { oid: 'oid-impostor' } })).target, '/#auth_error=sso_account_exists');
    // Nor does it count as her re-authentication.
    const reauth = await signInThrough(harness, entra, 'entra', { sub: 'entra-pairwise-ada', email: ada.email, extra: { oid: 'oid-impostor' } }, 'reauth', adaPage);
    assert.match(reauth.target, /auth_error=sso_account_exists/);
    // Nor as a link of it from her account page.
    assert.match((await signInThrough(harness, entra, 'entra', { sub: 'entra-pairwise-ada', email: ada.email, extra: { oid: 'oid-impostor' } }, 'link', adaPage)).target, /auth_error=sso_account_exists/);
    // A token whose object id names another provisioned record proves nothing about it: refused, and that record is not marked.
    const other = String((await json(await post(user('other.oid@northwind.test', 'oid-other'), 'entra', ENTRA_TOKEN)))['id']);
    assert.equal((await signInThrough(harness, entra, 'entra', { sub: 'entra-pairwise-ada', email: ada.email, extra: { oid: 'oid-other' } })).target, '/#auth_error=sso_account_exists');
    assert.equal(record(other, 'entra')?.conflictUserId, null);
  });

  it('names no identity of another issuer with a record made under it', async () => {
    // The provider id once pointed at another issuer, whose record binds Mo under an id this issuer also uses.
    const id = newScimUserId(Date.now());
    await harness.runtime.service.mutate({ kind: 'system' }, {
      action: 'scim_user.create', resource: { type: 'scim_user', id }, changedFields: ['provisioning'],
      plan: (tx) => tx.scim.put({
        id, providerId: 'okta', issuer: 'https://old-issuer.example', externalId: 'okta-reused', userName: 'reused@northwind.test',
        profile: { givenName: null, familyName: null, displayName: null, emails: [] }, idpActive: true, localHold: false, userId: MEMBER_USER, state: 'live', conflictUserId: null, groupIds: [], groupBudgets: [],
      }),
    });
    // This issuer's identity with that id is not Mo, and the old record is not this provider's to read or change.
    const signedIn = await signInThrough(harness, okta, 'okta', { sub: 'okta-reused', email: 'reused@northwind.test' });
    assert.equal(signedIn.target, '/#auth_error=sso_no_account', 'neither refused as the old record binds someone, nor signed in as them');
    assert.ok(!harness.runtime.service.model().identityLinks.get(MEMBER_USER)?.some((entity) => entity.body['subject'] === 'okta-reused'));
    assert.equal((await harness.request(`${users()}/${id}`, { headers: scim(OKTA_TOKEN) })).status, 404);
    assert.equal((await patch(id, [{ op: 'replace', path: 'active', value: false }])).status, 409);
    assert.equal(person(MEMBER_USER)?.status, 'active');
  });

  it('never links an identity the provider provisions to anyone but its person', async () => {
    const created = await post(user('pat@northwind.test', 'okta-pat'));
    assert.equal(created.status, 201);
    const pat = personByEmail('pat@northwind.test')!;
    // Mo, signed in, tries to link Pat's identity to his own account.
    const moPage = await signIn(harness, MEMBER_USER);
    const refused = await signInThrough(harness, okta, 'okta', { sub: 'okta-pat', email: 'pat@northwind.test' }, 'link', moPage);
    assert.match(refused.target, /auth_error=sso_account_exists/);
    assert.ok(!harness.runtime.service.model().identityLinks.get(MEMBER_USER)?.some((entity) => entity.body['subject'] === 'okta-pat'));
    // Pat's own sign-in links Pat.
    assert.notEqual((await signInThrough(harness, okta, 'okta', { sub: 'okta-pat', email: 'pat@northwind.test' })).session, undefined);
    assert.equal(harness.runtime.service.model().identityLinks.get(pat.id)?.length, 1);
  });

  it('joins a provisioned person by the claim only while they have no link at the provider', async () => {
    await post(user('two@northwind.test', 'okta-two'));
    const two = personByEmail('two@northwind.test')!;
    // They link another identity at the provider first.
    assert.equal((await signInThrough(harness, okta, 'okta', { sub: 'okta-two-other', email: 'two@northwind.test' }, 'link', await signIn(harness, two.id))).target, '/account/');
    assert.equal((await signInThrough(harness, okta, 'okta', { sub: 'okta-two', email: 'two@northwind.test' })).target, '/#auth_error=sso_account_exists');
    assert.equal(harness.runtime.service.model().identityLinks.get(two.id)?.length, 1);
  });

  it('refuses a sign-in whose object id the provider provisions for another person, and lists the links a push cannot find', async () => {
    // Olive linked Entra before it sent object ids: her link has none.
    const olive = person(OTHER_MEMBER)!;
    const page = await signIn(harness, OTHER_MEMBER);
    assert.equal((await signInThrough(harness, entra, 'entra', { sub: 'entra-pairwise-olive', email: olive.email }, 'link', page)).target, '/account/');
    const admin = await signIn(harness, ADMIN_USER);
    const before = await json(await harness.request('/control/v1/sso-providers/entra/scim', { headers: admin }));
    assert.equal(before['linksWithoutDirectoryId'], 1);
    assert.ok((before['unmanaged'] as Record<string, unknown>[]).some((entry) => entry['id'] === OTHER_MEMBER));
    // Entra pushes her under her object id with a new address: nothing proves it is her, so it makes another person.
    const created = await post(user('olive.new@northwind.test', 'oid-olive'), 'entra', ENTRA_TOKEN);
    assert.notEqual(record(String((await json(created))['id']), 'entra')?.userId, OTHER_MEMBER);
    // Her token carries that object id: she is refused rather than signed in beside the person the provider manages.
    assert.equal((await signInThrough(harness, entra, 'entra', { sub: 'entra-pairwise-olive', email: olive.email, extra: { oid: 'oid-olive' } })).target, '/#auth_error=sso_account_exists');
    const link = harness.runtime.service.model().identityLinks.get(OTHER_MEMBER)?.find((entity) => entity.body['providerId'] === 'entra');
    assert.equal(link?.body['directoryId'], undefined, 'and her link does not take the object id');
    // That refusal proved the conflict: Entra's deactivation and delete fail where it shows them, and disable nobody.
    const id = String(record(scimRecordsIn(harness.runtime.service.model().entities, 'entra').find((candidate) => candidate.externalId === 'oid-olive')!.id, 'entra')?.id);
    const duplicate = record(id, 'entra')!.userId!;
    assert.equal((await patch(id, [{ op: 'Replace', path: 'active', value: 'False' }], 'entra', ENTRA_TOKEN)).status, 409);
    assert.equal((await harness.request(`${users('entra')}/${id}`, { method: 'DELETE', headers: scim(ENTRA_TOKEN) })).status, 409);
    // Any request that says active is refused, even one repeating what the record holds; a profile change is not.
    assert.equal((await patch(id, [{ op: 'Replace', value: { active: true } }], 'entra', ENTRA_TOKEN)).status, 409);
    assert.equal((await harness.request(`${users('entra')}/${id}`, { method: 'PUT', headers: scim(ENTRA_TOKEN), body: JSON.stringify({ ...user('olive.new@northwind.test', 'oid-olive'), active: true }) })).status, 409);
    assert.equal((await patch(id, [{ op: 'Replace', path: 'displayName', value: 'Olive N' }], 'entra', ENTRA_TOKEN)).status, 200);
    assert.deepEqual([person(duplicate)?.status, person(OTHER_MEMBER)?.status], ['active', 'active']);
    const after = await json(await harness.request('/control/v1/sso-providers/entra/scim', { headers: admin }));
    assert.deepEqual((after['conflicts'] as Record<string, unknown>[]).map((entry) => [entry['id'], (entry['signsInAs'] as Record<string, unknown>)['id']]), [[id, OTHER_MEMBER]]);
  });

  it('records the conflict a step-up re-authentication proves, and says so only once it is recorded', async () => {
    // Mo linked Entra before it sent object ids, then Entra pushed him under his object id with another address.
    const mo = person(MEMBER_USER)!;
    const page = await signIn(harness, MEMBER_USER);
    assert.equal((await signInThrough(harness, entra, 'entra', { sub: 'entra-pairwise-mo', email: mo.email }, 'link', page)).target, '/account/');
    const id = String((await json(await post(user('mo.new@northwind.test', 'oid-mo'), 'entra', ENTRA_TOKEN)))['id']);
    const service = harness.runtime.service;
    const mutate = service.mutate.bind(service);
    // The first step-up's mark cannot be written: refused, and the warning says it was not recorded.
    service.mutate = (async (...args: Parameters<typeof mutate>) => {
      if (args[1].action === 'scim_user.update') throw new Error('store unavailable');
      return mutate(...args);
    }) as typeof service.mutate;
    try {
      assert.match((await signInThrough(harness, entra, 'entra', { sub: 'entra-pairwise-mo', email: mo.email, extra: { oid: 'oid-mo' } }, 'reauth', page)).target, /auth_error=sso_account_exists/);
    } finally {
      service.mutate = mutate;
    }
    assert.equal(record(id, 'entra')?.conflictUserId, null);
    assert.ok(harness.warnings.some((line) => line.includes('scim_conflict_unrecorded')));
    // The next one records it, and Entra's deactivation then fails.
    assert.match((await signInThrough(harness, entra, 'entra', { sub: 'entra-pairwise-mo', email: mo.email, extra: { oid: 'oid-mo' } }, 'reauth', page)).target, /auth_error=sso_account_exists/);
    assert.equal(record(id, 'entra')?.conflictUserId, MEMBER_USER);
    assert.equal((await patch(id, [{ op: 'replace', path: 'active', value: false }], 'entra', ENTRA_TOKEN)).status, 409);
  });

  it('refuses a malformed resource id before anything is journaled, and a body over the cap however it is sent', async () => {
    const id = 'leaked-address@northwind.test';
    assert.equal((await patch(id, [{ op: 'replace', path: 'active', value: false }])).status, 404);
    assert.ok(!JSON.stringify(await harness.journal()).includes(id));
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`{"userName":"${'x'.repeat(1024 * 1024)}"}`));
        controller.close();
      },
    });
    const refused = await harness.request(users(), { method: 'POST', headers: scim(OKTA_TOKEN), body: oversized, duplex: 'half' } as RequestInit);
    assert.equal(refused.status, 413);
  });

  it('makes one record of two concurrent pushes of one externalId', async () => {
    const [first, second] = await Promise.all([post(user('twice@northwind.test', 'okta-twice')), post(user('twice@northwind.test', 'okta-twice'))]);
    assert.deepEqual([first!.status, second!.status].sort(), [201, 409]);
    assert.equal(scimRecordsIn(harness.runtime.service.model().entities, 'okta').filter((candidate) => candidate.externalId === 'okta-twice').length, 1);
  });

});

describe('SCIM provisioning on two replicas', () => {
  let r1: AccessHarness;
  let r2: AccessHarness;
  let idp: MockIdp;
  let dir: string;

  before(async () => {
    idp = await startMockIdp({ clientId: 'tokedex-okta', clientSecret: 'okta-client-secret' });
    dir = mkdtempSync(join(tmpdir(), 'aa-scim-replicas-'));
    const file = join(dir, 'providers.json');
    writeFileSync(file, JSON.stringify({
      providers: [{ id: 'okta', displayName: 'Okta', issuer: idp.issuer, clientId: idp.clientId, clientSecretEnv: 'TOKEDEX_OIDC_OKTA_SECRET', allowInsecureHttp: true, allowedEmailDomains: ['northwind.test'], scim: { tokenEnv: 'TOKEDEX_OIDC_OKTA_SCIM', linkClaim: 'sub' } }],
    }));
    const planeEnv = { ...PLANE_ENV, TOKEDEX_OIDC_PROVIDERS_FILE: file, TOKEDEX_OIDC_OKTA_SECRET: idp.clientSecret, TOKEDEX_OIDC_OKTA_SCIM: OKTA_TOKEN };
    r1 = await accessHarness({ planeEnv, shared: true });
    r1.now = Date.now();
    r2 = await accessReplica(r1, { planeEnv });
    r2.now = r1.now;
  });

  after(async () => {
    await r2.close();
    await r1.close();
    await idp.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('answers 503 from a replica that cannot read the store, and acts on what another replica committed once it can', async () => {
    const created = await r1.request('/scim/v2/okta/Users', { method: 'POST', headers: scim(OKTA_TOKEN), body: JSON.stringify({ userName: 'rep@northwind.test', externalId: 'okta-rep', emails: [{ value: 'rep@northwind.test', primary: true }] }) });
    assert.equal(created.status, 201);
    const id = String((await json(created))['id']);

    const store = r2.store as { revision: typeof r2.store.revision };
    const revision = store.revision;
    store.revision = () => Promise.reject(new Error('the database is unreachable'));
    const stale = await r2.request(`/scim/v2/okta/Users/${id}`, { headers: scim(OKTA_TOKEN) });
    assert.equal(stale.status, 503, 'never answered from a copy that may be stale');
    assert.equal(stale.headers.get('retry-after'), '5');
    store.revision = revision;

    const deactivated = await r2.request(`/scim/v2/okta/Users/${id}`, { method: 'PATCH', headers: scim(OKTA_TOKEN), body: JSON.stringify({ Operations: [{ op: 'replace', path: 'active', value: false }] }) });
    assert.equal(deactivated.status, 200, await deactivated.clone().text());
    const userId = scimRecordsIn(r2.runtime.service.model().entities, 'okta').find((record) => record.id === id)?.userId;
    assert.equal(r2.runtime.service.model().identity.users.get(userId!)?.status, 'disabled');
  });
});

describe('SCIM provisioning at a provider with JIT and initial role mapping', () => {
  let harness: AccessHarness;
  let idp: MockIdp;
  let contoso: MockIdp;
  let dir: string;
  const TOKEN = 'acme-scim-test-token-'.padEnd(48, '2');
  const CONTOSO_TOKEN = 'contoso-scim-test-token-'.padEnd(48, '3');
  const post = (body: Record<string, unknown>) => harness.request('/scim/v2/acme/Users', { method: 'POST', headers: scim(TOKEN), body: JSON.stringify(body) });
  const pushed = (email: string, externalId: string) => ({ userName: email, externalId, emails: [{ value: email, type: 'work', primary: true }], name: { givenName: 'Ivy', familyName: 'Lane' }, active: true });
  const people = (email: string) => [...harness.runtime.service.model().identity.users.values()].filter((user) => user.email === email);

  before(async () => {
    idp = await startMockIdp({ clientId: 'tokedex-acme', clientSecret: 'acme-client-secret' });
    contoso = await startMockIdp({ clientId: 'tokedex-contoso', clientSecret: 'contoso-client-secret' });
    dir = mkdtempSync(join(tmpdir(), 'aa-scim-jit-'));
    const file = join(dir, 'providers.json');
    writeFileSync(file, JSON.stringify({
      providers: [{
        id: 'acme', displayName: 'Acme', issuer: idp.issuer, clientId: idp.clientId, clientSecretEnv: 'TOKEDEX_OIDC_ACME_SECRET', allowInsecureHttp: true,
        allowedEmailDomains: ['northwind.test', 'example.test'], jit: true, roleMapping: { sync: 'initial', orgRoles: { member: ['staff'] } },
        scim: { tokenEnv: 'TOKEDEX_OIDC_ACME_SCIM', linkClaim: 'sub' },
      }, {
        id: 'contoso', displayName: 'Contoso', issuer: contoso.issuer, clientId: contoso.clientId, clientSecretEnv: 'TOKEDEX_OIDC_CONTOSO_SECRET', allowInsecureHttp: true,
        allowedEmailDomains: ['example.test'], scim: { tokenEnv: 'TOKEDEX_OIDC_CONTOSO_SCIM', linkClaim: 'oid' },
      }],
    }));
    harness = await accessHarness({ planeEnv: { ...PLANE_ENV, TOKEDEX_OIDC_PROVIDERS_FILE: file, TOKEDEX_OIDC_ACME_SECRET: idp.clientSecret, TOKEDEX_OIDC_ACME_SCIM: TOKEN, TOKEDEX_OIDC_CONTOSO_SECRET: contoso.clientSecret, TOKEDEX_OIDC_CONTOSO_SCIM: CONTOSO_TOKEN } });
    harness.now = Date.now();
  });

  after(async () => {
    await harness.close();
    await idp.close();
    await contoso.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('gives a person it provisioned the initial mapping and a proven address at their first sign-in', async () => {
    const created = await post(pushed('ivy@northwind.test', 'acme-ivy'));
    assert.equal(created.status, 201);
    const [ivy] = people('ivy@northwind.test');
    assert.equal(ivy?.emailVerified, false);
    assert.notEqual((await signInThrough(harness, idp, 'acme', { sub: 'acme-ivy', email: 'ivy@northwind.test', groups: ['staff'] })).session, undefined);
    assert.deepEqual((harness.runtime.service.model().identity.assignments.get(ivy!.id) ?? []).map((held) => `${held.role}@${held.providerId}`), ['member@acme']);
    assert.equal(harness.runtime.service.model().identity.users.get(ivy!.id)?.emailVerified, true);
    // A new address from the provider is unproven again.
    const moved = await harness.request(`/scim/v2/acme/Users/${String((await json(created))['id'])}`, { method: 'PATCH', headers: scim(TOKEN), body: JSON.stringify({ Operations: [{ op: 'replace', path: 'emails[type eq "work"].value', value: 'ivy.lane@northwind.test' }] }) });
    assert.equal(moved.status, 200);
    assert.deepEqual([harness.runtime.service.model().identity.users.get(ivy!.id)?.email, harness.runtime.service.model().identity.users.get(ivy!.id)?.emailVerified], ['ivy.lane@northwind.test', false]);
  });

  it('holds a provisioned person\'s first link to the provider\'s domain rules', async () => {
    assert.equal((await post(pushed('dan@northwind.test', 'acme-dan'))).status, 201);
    assert.equal((await signInThrough(harness, idp, 'acme', { sub: 'acme-dan', email: 'dan@elsewhere.test', groups: ['staff'] })).target, '/#auth_error=sso_domain_not_allowed');
  });

  it('keeps a deleted identity out of JIT, and a deleted waiting record reserved until an administrator clears it', async () => {
    assert.equal((await post(pushed('gone@northwind.test', 'acme-gone'))).status, 201);
    const record = (externalId: string) => scimRecordsIn(harness.runtime.service.model().entities, 'acme').find((entry) => entry.externalId === externalId)!;
    assert.equal((await harness.request(`/scim/v2/acme/Users/${record('acme-gone').id}`, { method: 'DELETE', headers: scim(TOKEN) })).status, 204);
    assert.equal((await signInThrough(harness, idp, 'acme', { sub: 'acme-gone', email: 'gone@northwind.test', groups: ['staff'] })).target, '/#auth_error=user_disabled');
    assert.equal(people('gone@northwind.test').length, 1, 'no second account');

    // Ada already holds this address, so the record waits; deleting it keeps its externalId reserved.
    const ada = harness.runtime.service.model().identity.users.get(ADMIN_USER)!;
    assert.equal((await post(pushed(ada.email, 'acme-waiting'))).status, 201);
    const waiting = record('acme-waiting').id;
    assert.equal((await harness.request(`/scim/v2/acme/Users/${waiting}`, { method: 'DELETE', headers: scim(TOKEN) })).status, 204);
    assert.equal((await post(pushed(ada.email, 'acme-waiting'))).status, 409);
    const admin = await signIn(harness, ADMIN_USER);
    const inventory = await json(await harness.request('/control/v1/sso-providers/acme/scim', { headers: admin }));
    assert.deepEqual((inventory['removed'] as Record<string, unknown>[]).map((entry) => entry['externalId']).sort(), ['acme-gone', 'acme-waiting']);
    assert.equal((await harness.request(`/control/v1/sso-providers/acme/scim-users/${waiting}`, { method: 'DELETE', headers: admin })).status, 200);
    assert.equal((await post(pushed(ada.email, 'acme-waiting'))).status, 201);
  });

  it('keeps a provisioned person\'s address from a JIT account or an invite when its externalId is not the sign-in claim', async () => {
    // The provider was mapped wrong: externalId is not the sub its tokens carry.
    assert.equal((await post(pushed('rowan@northwind.test', 'acme-not-the-sub'))).status, 201);
    const refused = await signInThrough(harness, idp, 'acme', { sub: 'acme-rowan', email: 'rowan@northwind.test', extra: { groups: ['staff'] } });
    assert.equal(refused.target, '/#auth_error=sso_account_exists');
    assert.equal(people('rowan@northwind.test').length, 1, 'no second account beside the one the provider deactivates');
    const admin = await signIn(harness, ADMIN_USER);
    const invited = await harness.request('/control/v1/invites', { method: 'POST', headers: admin, body: JSON.stringify({ target: { role: 'member' }, email: 'rowan@northwind.test', methods: { password: false, providers: ['acme'] } }) });
    assert.equal(await errorCode(invited), 'email_taken');
  });

  it('signs in the last Owner when a waiting record that would disable them names them', async () => {
    const ada = harness.runtime.service.model().identity.users.get(ADMIN_USER)!;
    const page = await signIn(harness, ADMIN_USER);
    assert.equal((await signInThrough(harness, contoso, 'contoso', { sub: 'contoso-pairwise-ada', email: ada.email }, 'link', page)).target, '/account/');
    const created = await harness.request('/scim/v2/contoso/Users', { method: 'POST', headers: scim(CONTOSO_TOKEN), body: JSON.stringify({ ...pushed(ada.email, 'oid-ada-owner'), active: false }) });
    assert.equal(created.status, 201);
    const waiting = String((await json(created))['id']);
    assert.equal(scimRecordsIn(harness.runtime.service.model().entities, 'contoso').find((candidate) => candidate.id === waiting)?.userId, null);
    assert.notEqual((await signInThrough(harness, contoso, 'contoso', { sub: 'contoso-pairwise-ada', email: ada.email, extra: { oid: 'oid-ada-owner' } })).session, undefined);
    assert.equal(harness.runtime.service.model().identity.users.get(ADMIN_USER)?.status, 'active');
    assert.equal(scimRecordsIn(harness.runtime.service.model().entities, 'contoso').find((candidate) => candidate.id === waiting)?.userId, null, 'the record keeps waiting');
    assert.ok(harness.warnings.some((line) => line.includes('left waiting (last_admin_kept)')));
  });

  it('keeps a person the provider deleted before they signed in from a JIT account when it pushes them again', async () => {
    const record = (externalId: string) => scimRecordsIn(harness.runtime.service.model().entities, 'acme').find((entry) => entry.externalId === externalId)!;
    assert.equal((await post(pushed('remade@northwind.test', 'acme-remade-1'))).status, 201);
    assert.equal((await harness.request(`/scim/v2/acme/Users/${record('acme-remade-1').id}`, { method: 'DELETE', headers: scim(TOKEN) })).status, 204);
    // Made again under a new id: the disabled person still holds the address, so the record waits.
    assert.equal((await post(pushed('remade@northwind.test', 'acme-remade-2'))).status, 201);
    assert.equal((await signInThrough(harness, idp, 'acme', { sub: 'acme-remade-2', email: 'remade@northwind.test', groups: ['staff'] })).target, '/#auth_error=sso_account_exists');
    assert.equal(people('remade@northwind.test').length, 1, 'no second account the provider never reaches');
    const invited = await harness.request('/control/v1/invites', { method: 'POST', headers: await signIn(harness, ADMIN_USER), body: JSON.stringify({ target: { role: 'member' }, email: 'remade@northwind.test', methods: { password: false, providers: ['acme'] } }) });
    assert.equal(await errorCode(invited), 'email_taken', 'nor an invited one');
  });

  it('keeps a person the provider made from a JIT account after an administrator clears their deleted record', async () => {
    const record = (externalId: string) => scimRecordsIn(harness.runtime.service.model().entities, 'acme').find((entry) => entry.externalId === externalId)!;
    assert.equal((await post(pushed('cleared@northwind.test', 'acme-cleared'))).status, 201);
    const id = record('acme-cleared').id;
    assert.equal((await harness.request(`/scim/v2/acme/Users/${id}`, { method: 'DELETE', headers: scim(TOKEN) })).status, 204);
    assert.equal((await harness.request(`/control/v1/sso-providers/acme/scim-users/${id}`, { method: 'DELETE', headers: await signIn(harness, ADMIN_USER) })).status, 200);
    // Pushed again: the disabled person the provider made still holds the address, so the record waits and the sign-in is refused.
    assert.equal((await post(pushed('cleared@northwind.test', 'acme-cleared'))).status, 201);
    assert.equal((await signInThrough(harness, idp, 'acme', { sub: 'acme-cleared', email: 'cleared@northwind.test', groups: ['staff'] })).target, '/#auth_error=sso_account_exists');
    assert.equal(people('cleared@northwind.test').length, 1);
  });

  it('never locks the last Owner out of signing in through the provider by its records alone', async () => {
    const ada = harness.runtime.service.model().identity.users.get(ADMIN_USER)!;
    const page = await signIn(harness, ADMIN_USER);
    assert.equal((await signInThrough(harness, idp, 'acme', { sub: 'acme-ada', email: ada.email }, 'link', page)).target, '/account/');
    // A record under her sub, with an address someone else holds, waits; then the provider deletes it.
    const other = harness.runtime.service.model().identity.users.get(MEMBER_USER)!;
    assert.equal((await post(pushed(other.email, 'acme-ada'))).status, 201);
    assert.equal((await harness.request(`/scim/v2/acme/Users/${scimRecordsIn(harness.runtime.service.model().entities, 'acme').find((entry) => entry.externalId === 'acme-ada')!.id}`, { method: 'DELETE', headers: scim(TOKEN) })).status, 204);
    assert.notEqual((await signInThrough(harness, idp, 'acme', { sub: 'acme-ada', email: ada.email })).session, undefined);
    assert.doesNotMatch((await signInThrough(harness, idp, 'acme', { sub: 'acme-ada', email: ada.email }, 'reauth', page)).target, /auth_error/);
    assert.ok(harness.warnings.some((line) => line.includes(`refuse ${ADMIN_USER}'s identity (user_disabled)`)));
    // With a second active Owner, she is not the last, and the refusal stands.
    await harness.runtime.service.mutate({ kind: 'system' }, {
      action: 'user.roles_set', resource: { type: 'user', id: MEMBER_USER }, changedFields: ['roleAssignments'],
      plan: (tx) => void tx.users.putAssignment(MEMBER_USER, { role: 'owner', scope: {} }, { source: 'manual' }),
    });
    assert.equal((await signInThrough(harness, idp, 'acme', { sub: 'acme-ada', email: ada.email })).target, '/#auth_error=user_disabled');
  });
});
