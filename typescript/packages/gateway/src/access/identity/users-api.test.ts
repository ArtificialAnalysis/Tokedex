// People administration through the assembled root: the directory and its
// scope filter, whom a reader administers and which of a person's roles it
// may change, disable and enable by projection, role assignments with the
// subset and last-admin rules (on one replica and across two), access ends
// and the admin keys a role change stops (also across two replicas), reset
// links, deprovisioning from a reviewed plan (also across two replicas), and
// what a scoped administrator may never do.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll as after, afterEach, beforeAll as before, beforeEach, describe, it, vi, onTestFinished } from 'vitest';
import type { TestContext } from 'vitest';
import { MASTER, workspacesService } from '../access.fixtures.js';
import {
  ADMIN_USER,
  PROJECT_WORKSPACE,
  DEFAULT_WORKSPACE_ID,
  MASTER_AUTH,
  MASTER_TOKEN,
  MEMBER_USER,
  ORIGIN,
  OTHER_MEMBER,
  PLANE_ENV,
  bearer,
  accessHarness,
  accessReplica,
  holdNextCommit,
  issueSession,
  mintManagementKey,
  personalOwner,
  sessionHeaders,
  signIn,
  userSubject,
  type AccessHarness,
  accessModels,
} from '../control-plane.fixtures.js';
import { STEP_UP_WINDOW_MS, type KeyOwner } from '../contract/index.js';
import { BOB, DAY_MS, ERIN, FRANK, GRACE, PRIYA, TARIQ, api, as, master as masterApi, ok, refusal, setUpNorthwind, workspacesHarness, type Api, type Body, type Northwind } from '../workspaces/workspaces.fixtures.js';
import { GOOD_PASSWORD, JSON_POST, errorCode, json, masterPage, pageOf, passwordLogin, refresh, setPassword } from './identity.fixtures.js';

const chatBody = () => ({ model: accessModels().model, messages: [{ role: 'user', content: 'hi' }] });

function chat(harness: AccessHarness, token: string): Promise<Response> {
  return harness.request('/v1/chat/completions', { method: 'POST', headers: bearer(token), body: JSON.stringify(chatBody()) });
}

/** A person's own key, in the workspace `owner` names. */
async function ownKey(harness: AccessHarness, page: Record<string, string>, owner: KeyOwner, name = 'mine'): Promise<{ readonly id: string; readonly token: string }> {
  const response = await harness.request('/control/v1/inference-keys', { method: 'POST', headers: page, body: JSON.stringify({ name, allowedModels: [accessModels().model], owner }) });
  const body = await json(response);
  assert.equal(response.status, 201, JSON.stringify(body));
  return { id: String(body['id']), token: String(body['token']) };
}

async function ownToken(harness: AccessHarness, page: Record<string, string>): Promise<{ readonly id: string; readonly token: string }> {
  const response = await harness.request('/control/v1/management-keys', { method: 'POST', headers: page, body: JSON.stringify({ name: 'pat', personal: true, grants: [{ permissions: ['management_keys.read'], scope: { self: true } }], expiresIn: '30d' }) });
  const body = await json(response);
  assert.equal(response.status, 201, JSON.stringify(body));
  return { id: String(body['id']), token: String(body['token']) };
}

function put(harness: AccessHarness, headers: Record<string, string>, userId: string, assignments: unknown[]): Promise<Response> {
  return harness.request(`/control/v1/users/${userId}/role-assignments`, { method: 'PUT', headers, body: JSON.stringify({ assignments }) });
}

describe('the user directory', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness();
    const master = await masterPage(harness);
    // Noor administers the people of one project workspace; Mo is that workspace's viewer too.
    assert.equal((await put(harness, master, OTHER_MEMBER, [{ role: 'workspace_admin', scope: { workspaceId: PROJECT_WORKSPACE } }])).status, 200);
    assert.equal((await put(harness, master, MEMBER_USER, [{ role: 'member' }, { role: 'workspace_viewer', scope: { workspaceId: PROJECT_WORKSPACE } }])).status, 200);
  });
  after(async () => {
    await harness.close();
  });



  it('rejects malformed directory page limits', async () => {
    const admin = await signIn(harness, ADMIN_USER);
    for (const limit of ['1.5', '2junk', '-1', '0', 'NaN', 'Infinity', '9007199254740992']) {
      const response = await harness.request(`/control/v1/users?limit=${limit}`, { headers: admin });
      assert.equal(response.status, 400, `limit=${limit}`);
      assert.deepEqual((await json(response))['error'], {
        code: 'validation_failed', type: 'invalid_request_error', message: 'limit must be a positive integer', param: 'limit',
      });
    }
  });

  it('defaults and caps directory page sizes while preserving cursor pagination', async () => {
    const admin = await signIn(harness, ADMIN_USER);
    for (const [query, limit] of [['', 50], ['?limit=', 50], ['?limit=201', 200]] as const) {
      const response = await harness.request(`/control/v1/users${query}`, { headers: admin });
      assert.equal(response.status, 200);
      assert.equal(((await json(response))['page'] as Body)['limit'], limit);
    }
    const first = await json(await harness.request('/control/v1/users?limit=1', { headers: admin }));
    const page = first['page'] as Body;
    assert.equal(page['limit'], 1);
    assert.equal(page['hasMore'], true);
    assert.equal((first['data'] as Body[]).length, 1);
    const second = await json(await harness.request(`/control/v1/users?limit=1&after=${encodeURIComponent(String(page['next']))}`, { headers: admin }));
    assert.equal((second['data'] as Body[]).length, 1);
    assert.notEqual((first['data'] as Body[])[0]!['id'], (second['data'] as Body[])[0]!['id']);
  });

  it('user-view-scope-filter: a scoped administrator sees only the people and assignments its scope reaches', async () => {
    const scoped = await signIn(harness, OTHER_MEMBER);
    const list = await json(await harness.request('/control/v1/users', { headers: scoped }));
    const data = list['data'] as { id: string; identities?: unknown; assignments: { role: string }[] }[];
    assert.deepEqual(data.map((user) => user.id).sort(), [MEMBER_USER, OTHER_MEMBER].sort());
    const mo = data.find((user) => user.id === MEMBER_USER)!;
    assert.deepEqual(mo.assignments.map((assignment) => assignment.role), ['workspace_viewer'], 'an org role is outside the workspace scope');
    assert.equal(mo.identities, undefined, 'identities are for install-scope readers only');
    // Anyone outside the scope is the 404 an unknown id is.
    const outside = await harness.request(`/control/v1/users/${ADMIN_USER}`, { headers: scoped });
    assert.equal(outside.status, 404);
    const unknown = await harness.request('/control/v1/users/usr_01J9ZX0000000000000000ZZZZ', { headers: scoped });
    assert.equal(unknown.status, 404);
    assert.equal(await outside.text(), await unknown.text());
    // A person always reads themselves in full.
    const self = await json(await harness.request(`/control/v1/users/${OTHER_MEMBER}`, { headers: scoped }));
    assert.ok(Array.isArray(self['identities']));
  });

  it('user-view-role-filter: ?role= matches only the assignments the reader is shown, so it is no oracle for hidden roles', async () => {
    const scoped = await signIn(harness, OTHER_MEMBER);
    const named = async (role: string) => ((await json(await harness.request(`/control/v1/users?role=${role}`, { headers: scoped })))['data'] as { id: string }[]).map((user) => user.id).sort();
    // Mo's org `member` role is outside Noor's workspace scope, so the view hides it and the filter cannot find it.
    assert.deepEqual(await named('member'), []);
    assert.deepEqual(await named('workspace_viewer'), [MEMBER_USER]);
    // Her own roles she reads in full, and finds herself by them.
    assert.deepEqual(await named('workspace_admin'), [OTHER_MEMBER]);
    const admin = await signIn(harness, ADMIN_USER);
    const everyone = ((await json(await harness.request('/control/v1/users?role=member', { headers: admin })))['data'] as { id: string }[]).map((user) => user.id);
    assert.ok(everyone.includes(MEMBER_USER), 'an install-scope reader still filters on every role');
  });

  it('asks whether a target is admin-grade only once the principal is known to reach it', async () => {
    // A stale session would be asked to step up for an admin-grade target:
    // asked of a target out of reach, that would tell who exists and who is an admin.
    const stale = await signIn(harness, OTHER_MEMBER, harness.now - STEP_UP_WINDOW_MS - 1);
    const outside = await put(harness, stale, ADMIN_USER, []);
    const unknown = await put(harness, stale, 'usr_01J9ZX0000000000000000ZZZZ', []);
    assert.equal(outside.status, 404);
    assert.equal(await outside.text(), await unknown.text());
    const master = await masterPage(harness);
    const created = await harness.request('/control/v1/invites', { method: 'POST', headers: master, body: JSON.stringify({ target: { role: 'admin' }, email: 'boss@example.test' }) });
    assert.equal(created.status, 201, await created.clone().text());
    const regenerate = (inviteId: string) => harness.request(`/control/v1/invites/${inviteId}/regenerate`, { method: 'POST', headers: stale, body: '{}' });
    const hidden = await regenerate(String((await json(created))['id']));
    const missing = await regenerate('inv_01J9ZX0000000000000000ZZZZ');
    assert.equal(hidden.status, 404);
    assert.equal(await hidden.text(), await missing.text());
  });

  it('scoped-admin-cannot-reset-or-deprovision: a scoped admin removes a membership and nothing more', async () => {
    const scoped = await signIn(harness, OTHER_MEMBER);
    for (const [method, path, body] of [
      ['POST', `/control/v1/users/${MEMBER_USER}/password-reset`, '{}'],
      ['POST', `/control/v1/users/${MEMBER_USER}/deprovision`, '{}'],
      ['GET', `/control/v1/users/${MEMBER_USER}/offboarding`, undefined],
      ['POST', `/control/v1/users/${MEMBER_USER}/disable`, '{}'],
      ['DELETE', `/control/v1/users/${MEMBER_USER}/sessions`, undefined],
      ['PATCH', `/control/v1/users/${MEMBER_USER}`, JSON.stringify({ displayName: 'Renamed' })],
    ] as const) {
      const response = await harness.request(path, { method, headers: scoped, ...(body === undefined ? {} : { body }) });
      assert.equal(response.status, 403, `${method} ${path}`);
    }
    // Granting an org role is out of reach; removing the workspace membership is not.
    const widen = await put(harness, scoped, MEMBER_USER, [{ role: 'admin' }]);
    assert.equal(widen.status, 403);
    const removed = await put(harness, scoped, MEMBER_USER, []);
    assert.equal(removed.status, 200, await removed.clone().text());
    const roles = harness.runtime.service.model().identity.assignments.get(MEMBER_USER)?.map((assignment) => assignment.role);
    assert.deepEqual(roles, ['member'], 'the org role the scoped admin cannot see stays');
  });
});

describe('a role-assignment change that names its places', () => {
  let harness: AccessHarness;
  let nw: Northwind;
  before(async () => {
    harness = await workspacesHarness();
    nw = await setUpNorthwind(harness);
  });
  after(async () => {
    await harness.close();
  });

  const put = (reader: Api, body: Body) => reader.put(`/control/v1/users/${GRACE}/role-assignments`, body);
  /** Grace's roles as Priya reads them: what, where, and until when. */
  const graces = async () =>
    ((await ok(await (await as(harness, PRIYA)).get(`/control/v1/users/${GRACE}`)))['assignments'] as Body[])
      .map((assignment) => [assignment['role'], (assignment['scope'] as Body)['workspaceId'] ?? null, assignment['expiresAt']])
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));

  it('replaces the caller\'s roles in the places it names alone', async () => {
    const priya = await as(harness, PRIYA);
    await ok(await put(priya, { assignments: [{ role: 'workspace_viewer', scope: { workspaceId: nw.support } }], places: [{ workspaceId: nw.support }] }));
    assert.deepEqual(await graces(), [['member', null, null], ['workspace_developer', nw.search, null], ['workspace_viewer', nw.support, null]]);
    // Naming no place changes nothing.
    await ok(await put(priya, { assignments: [], places: [] }));
    assert.equal((await graces()).length, 3);
  });

  it('refuses an assignment outside its places, a place the caller does not administer, and places that are not places', async () => {
    const outside = await refusal(await put(await as(harness, PRIYA), { assignments: [{ role: 'workspace_viewer', scope: { workspaceId: nw.search } }], places: [{ workspaceId: nw.support }] }));
    assert.deepEqual([outside.status, outside.code, outside.body['error'] && (outside.body['error'] as Body)['param']], [400, 'validation_failed', 'assignments[0]']);
    // Tariq runs Support, and administers nobody's roles in Search.
    const elsewhere = await refusal(await put(await as(harness, TARIQ), { assignments: [], places: [{ workspaceId: nw.search }] }));
    assert.deepEqual([elsewhere.status, elsewhere.code], [403, 'permission_denied']);
    for (const places of [{ workspaceId: nw.support }, [{ team: nw.support }], [{ workspaceId: 7 }], Array.from({ length: 65 }, () => ({}))]) {
      const malformed = await refusal(await put(await as(harness, PRIYA), { assignments: [], places }));
      assert.deepEqual([malformed.status, malformed.code], [400, 'validation_failed'], JSON.stringify(places).slice(0, 60));
    }
  });

  it('refuses with write_conflict, changing nothing, when the roles in its places are not those it expected', async () => {
    const priya = await as(harness, PRIYA);
    const support = { workspaceId: nw.support };
    const read = ((await ok(await priya.get(`/control/v1/users/${GRACE}`)))['assignments'] as Body[]).filter((assignment) => (assignment['scope'] as Body)['workspaceId'] === nw.support);
    const expected = read.map((assignment) => ({ id: assignment['id'], expiresAt: assignment['expiresAt'] }));
    const end = new Date(harness.now + 30 * DAY_MS).toISOString();
    await ok(await put(priya, { assignments: [{ role: 'workspace_viewer', scope: support, expiresAt: end }], places: [support], expected }));
    const before = await graces();
    // The same again: its end moved since it was read.
    for (const stale of [expected, [], [...expected, { id: 'rol_01J9ZX0000000000000000GONE', expiresAt: null }]]) {
      const conflict = await refusal(await put(priya, { assignments: [{ role: 'workspace_admin', scope: support }], places: [support], expected: stale }));
      assert.deepEqual([conflict.status, conflict.code], [409, 'write_conflict']);
    }
    assert.deepEqual(await graces(), before);
    // As read now, it goes through.
    await ok(await put(priya, { assignments: [{ role: 'workspace_admin', scope: support }], places: [support], expected: expected.map((role) => ({ ...role, expiresAt: end })) }));
    assert.deepEqual((await graces()).filter(([, place]) => place === nw.support), [['workspace_admin', nw.support, null]]);
    for (const malformed of [{ id: 7 }, { id: 'rol_1', expiresAt: 'soon' }, { id: 'rol_1', ends: null }]) {
      const refused = await refusal(await put(priya, { assignments: [], places: [support], expected: [malformed] }));
      assert.deepEqual([refused.status, refused.code], [400, 'validation_failed'], JSON.stringify(malformed));
    }
  });
});

describe('whom a reader administers', () => {
  let harness: AccessHarness;
  let nw: Northwind;
  before(async () => {
    harness = await workspacesHarness();
    nw = await setUpNorthwind(harness);
    // Frank develops in Support and holds no other role: everything he holds, Tariq holds too.
    await ok(await nw.priya.put(`/control/v1/users/${FRANK}/role-assignments`, { assignments: [{ role: 'workspace_developer', scope: { workspaceId: nw.support } }] }));
  });
  after(async () => {
    await harness.close();
  });

  const manageable = async (reader: Api, userId: string) => (await ok(await reader.get(`/control/v1/users/${userId}`)))['manageable'];
  /** What the reader is told it may do to the person: rename, disable and enable them; and the session-only actions besides. */
  const administration = async (reader: Api, userId: string) => {
    const view = await ok(await reader.get(`/control/v1/users/${userId}`));
    return [view['manageable'], view['signInManageable']];
  };
  const rename = (reader: Api, userId: string) => reader.patch(`/control/v1/users/${userId}`, { displayName: 'Renamed' });
  /** An admin key exchanged for a dashboard session, as its sign-in card does. */
  const adminKeySession = async (): Promise<Api> => {
    const minted = await ok(await masterApi(harness).post('/control/v1/management-keys', { name: 'ops', preset: 'admin', owner: { kind: 'none', userId: null, workspaceId: null } }), 201);
    const exchanged = await harness.request('/auth/v1/session', { method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN }, body: JSON.stringify({ credential: minted['token'] }) });
    assert.equal(exchanged.status, 200);
    const csrf = String(((await exchanged.json()) as Body)['csrfToken']);
    return api(harness, { cookie: exchanged.headers.get('set-cookie')!.split(';')[0]!, 'x-tokedex-csrf': csrf, origin: ORIGIN });
  };

  it('says on each person whether the reader may act on them, as the install-scope routes and the subset rule decide', async () => {
    // Tariq runs Support, where Grace and Frank develop: a workspace admin removes a membership, never acts on the person,
    // even one who holds nothing Tariq does not.
    const tariq = await as(harness, TARIQ);
    for (const userId of [GRACE, FRANK]) {
      assert.equal(await manageable(tariq, userId), false, userId);
      const refused = await refusal(await rename(tariq, userId));
      assert.deepEqual([refused.status, refused.code], [403, 'permission_denied'], userId);
    }
    // Bob, an org Admin, acts on Grace, but not on Priya, the Owner, who holds more than he does.
    const bob = await as(harness, BOB);
    assert.equal(await manageable(bob, GRACE), true);
    assert.equal((await rename(bob, GRACE)).status, 200);
    assert.equal(await manageable(bob, PRIYA), false);
    const outranked = await refusal(await rename(bob, PRIYA));
    assert.deepEqual([outranked.status, outranked.code], [403, 'grant_not_permitted']);
    // Reading everyone is not administering anyone.
    assert.equal(await manageable(await as(harness, ERIN), PRIYA), false);
    // The Owner acts on the Admin, and the master key's session on anyone, the session-only actions included.
    assert.deepEqual(await administration(await as(harness, PRIYA), BOB), [true, true]);
    assert.deepEqual(await administration(await as(harness, null), PRIYA), [true, true]);
    // The directory's rows say the same.
    const rows = (await ok(await bob.get('/control/v1/users')))['data'] as Body[];
    assert.deepEqual(rows.filter((row) => row['id'] === PRIYA || row['id'] === GRACE).map((row) => [row['id'], row['manageable'], row['signInManageable']]).sort(), [[GRACE, true, true], [PRIYA, false, false]].sort());
  });

  it('tells a key, one signed in to the dashboard included, only what a key may do to a person', async () => {
    // An admin key signed in to the dashboard, and the master key as a bearer.
    for (const reader of [await adminKeySession(), masterApi(harness)]) {
      // Grace holds no administrative authority: a key renames and disables her, and nothing that needs a session.
      assert.deepEqual(await administration(reader, GRACE), [true, false]);
      const reset = await refusal(await reader.post(`/control/v1/users/${GRACE}/password-reset`, {}));
      assert.deepEqual([reset.status, reset.code], [403, 'session_required']);
      const signOut = await refusal(await reader.delete(`/control/v1/users/${GRACE}/sessions`));
      assert.deepEqual([signOut.status, signOut.code], [403, 'session_required']);
      assert.equal((await rename(reader, GRACE)).status, 200);
      // Bob, an org Admin, does: only a session acts on him at all.
      assert.deepEqual(await administration(reader, BOB), [false, false]);
      const renamed = await refusal(await rename(reader, BOB));
      assert.deepEqual([renamed.status, renamed.code], [403, 'session_required']);
    }
  });

  /** Each role the reader is shown, where it is held, and whether the reader may change it. */
  const roles = async (reader: Api, userId: string) => {
    const places = new Map([[nw.search, 'Search'], [nw.support, 'Support'], [nw.sandbox, 'Sandbox']]);
    const view = await ok(await reader.get(`/control/v1/users/${userId}`));
    return (view['assignments'] as Body[]).map((assignment) => {
      const workspaceId = (assignment['scope'] as Body)['workspaceId'];
      return [assignment['role'], workspaceId === undefined ? 'org' : places.get(String(workspaceId)), assignment['changeable']];
    }).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  };
  const graces = (changeable: boolean) => [['member', 'org', changeable], ['workspace_developer', 'Search', changeable], ['workspace_developer', 'Support', changeable]];

  it('says of each role whether the reader may change when it ends, as the role route decides', async () => {
    // Tariq runs Support: he may move Grace's end there, and is not shown her other roles.
    assert.deepEqual(await roles(await as(harness, TARIQ), GRACE), [['workspace_developer', 'Support', true]]);
    // Bob, an org Admin, may move any of Grace's, but not the Owner's: it confers more than he holds.
    const bob = await as(harness, BOB);
    assert.deepEqual(await roles(bob, GRACE), graces(true));
    assert.deepEqual(await roles(bob, PRIYA), [['owner', 'org', false]]);
    // His session may move Tariq's, though Tariq holds administrative authority.
    assert.deepEqual(await roles(bob, TARIQ), [['member', 'org', true], ['workspace_admin', 'Support', true]]);
    // Reading everyone is not administering anyone.
    assert.deepEqual(await roles(await as(harness, ERIN), GRACE), graces(false));
    // A key, the master key as a bearer or an admin key signed in to the dashboard, moves Grace's, but not those of
    // Tariq, who holds administrative authority, which only a person's session changes.
    for (const reader of [masterApi(harness), await adminKeySession()]) {
      assert.deepEqual(await roles(reader, GRACE), graces(true));
      assert.deepEqual(await roles(reader, TARIQ), [['member', 'org', false], ['workspace_admin', 'Support', false]]);
    }
    // The directory's rows say the same.
    const rows = (await ok(await bob.get('/control/v1/users')))['data'] as Body[];
    const priya = rows.find((row) => row['id'] === PRIYA)!;
    assert.deepEqual((priya['assignments'] as Body[]).map((assignment) => assignment['changeable']), [false]);
    // A key that reads everyone and holds everything a developer's role confers anywhere, but administers people only in
    // Support, changes Grace's role there alone.
    const { token } = await mintManagementKey(harness, [
      { permissions: ['users.read', 'workspaces.read', 'budgets.read', 'inference_keys.read', 'inference_keys.manage', 'usage.read', 'spend.read', 'playground.use'], scope: {} },
      { permissions: ['users.manage'], scope: { workspaceIds: [nw.support] } },
    ]);
    const supportOnly = api(harness, bearer(token));
    assert.deepEqual(await roles(supportOnly, GRACE), [['member', 'org', false], ['workspace_developer', 'Search', false], ['workspace_developer', 'Support', true]]);
    const outside = await refusal(await supportOnly.put(`/control/v1/users/${GRACE}/role-assignments`, { assignments: [{ role: 'workspace_developer', scope: { workspaceId: nw.search }, expiresAt: new Date(harness.now + DAY_MS).toISOString() }] }));
    assert.deepEqual([outside.status, outside.code], [403, 'permission_denied']);
  });



});

describe('disable, enable and roles', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness();
  });
  after(async () => {
    await harness.close();
  });

  it('disables by projection: sessions end, personal keys and tokens stop, and enabling restores them', async () => {
    const mo = await signIn(harness, MEMBER_USER);
    const key = await ownKey(harness, mo, personalOwner(MEMBER_USER));
    const pat = await ownToken(harness, mo);
    assert.equal((await chat(harness, key.token)).status, 200);
    assert.equal((await harness.request('/control/v1/me', { headers: bearer(pat.token) })).status, 200);
    const keyRevision = harness.runtime.service.model().records.get(key.id)?.recordRevision;

    const admin = await signIn(harness, ADMIN_USER);
    const disabled = await harness.request(`/control/v1/users/${MEMBER_USER}/disable`, { method: 'POST', headers: admin, body: '{}' });
    assert.equal(disabled.status, 200, await disabled.clone().text());
    assert.equal((await json(disabled))['status'], 'disabled');
    assert.equal((await harness.request('/control/v1/me', { headers: mo })).status, 401, 'the session ended');
    const refused = await chat(harness, key.token);
    assert.equal(refused.status, 403);
    assert.match(await refused.text(), /key_suspended/);
    assert.equal((await harness.request('/control/v1/me', { headers: bearer(pat.token) })).status, 401);
    assert.equal(harness.runtime.service.model().records.get(key.id)?.recordRevision, keyRevision, 'no key was written');

    const enabled = await harness.request(`/control/v1/users/${MEMBER_USER}/enable`, { method: 'POST', headers: admin, body: '{}' });
    assert.equal(enabled.status, 200);
    assert.equal((await chat(harness, key.token)).status, 200);
    assert.equal((await harness.request('/control/v1/me', { headers: bearer(pat.token) })).status, 200);
  });

  it('keeps someone holding the super role: last_admin, except for the master key', async () => {
    const admin = await signIn(harness, ADMIN_USER);
    const self = await harness.request(`/control/v1/users/${ADMIN_USER}/disable`, { method: 'POST', headers: admin, body: '{}' });
    assert.equal(self.status, 409);
    assert.equal(await errorCode(self), 'last_admin');
    const demote = await put(harness, admin, ADMIN_USER, [{ role: 'member' }]);
    assert.equal(await errorCode(demote), 'last_admin');
    // Nor by giving the role an end: once it passed there would be nobody.
    const ending = await put(harness, admin, ADMIN_USER, [{ role: 'owner', expiresAt: new Date(harness.now + 60_000).toISOString() }]);
    assert.equal(await errorCode(ending), 'last_admin');
    const master = await masterPage(harness);
    assert.equal((await harness.request(`/control/v1/users/${ADMIN_USER}/disable`, { method: 'POST', headers: master, body: '{}' })).status, 200);
    assert.equal((await harness.request(`/control/v1/users/${ADMIN_USER}/enable`, { method: 'POST', headers: master, body: '{}' })).status, 200);
  });

  it('holds role changes to the actor\'s own grants, and steps up admin-grade ones', async () => {
    const master = await masterPage(harness);
    assert.equal((await put(harness, master, OTHER_MEMBER, [{ role: 'workspace_admin', scope: { workspaceId: PROJECT_WORKSPACE } }, { role: 'member' }])).status, 200);
    const scoped = await signIn(harness, OTHER_MEMBER);
    // Mo holds no role in Noor's project workspace, so to her he is not there at all.
    assert.equal((await put(harness, scoped, MEMBER_USER, [{ role: 'admin' }])).status, 404);
    const stale = await signIn(harness, ADMIN_USER, harness.now - STEP_UP_WINDOW_MS - 1);
    const promote = await put(harness, stale, MEMBER_USER, [{ role: 'admin' }]);
    assert.equal(await errorCode(promote), 'reauthentication_required');
    // A bearer key never grants an admin-grade role.
    const byKey = await put(harness, MASTER_AUTH, MEMBER_USER, [{ role: 'admin' }]);
    assert.equal(await errorCode(byKey), 'session_required');
    const invalid = await put(harness, master, MEMBER_USER, [{ role: 'workspace_viewer' }]);
    assert.equal(invalid.status, 400, 'a scoped role needs its scope');
  });

  it('time-limited-admin-keeps-their-end: an admin with an end date cannot remove or extend it themselves', async () => {
    const master = await masterPage(harness);
    const scope = { workspaceId: PROJECT_WORKSPACE };
    const at = (days: number) => new Date(harness.now + days * 86_400_000).toISOString();
    const heldEnd = async (userId: string, role: string) => {
      const body = await json(await harness.request(`/control/v1/users/${userId}`, { headers: master }));
      return (body['assignments'] as Array<Record<string, unknown>>).find((held) => held['role'] === role)?.['expiresAt'];
    };

    assert.equal((await put(harness, master, OTHER_MEMBER, [{ role: 'member' }, { role: 'workspace_admin', scope, expiresAt: at(30) }])).status, 200);
    const contractor = await signIn(harness, OTHER_MEMBER);
    for (const assignment of [{ role: 'workspace_admin', scope }, { role: 'workspace_admin', scope, expiresAt: at(31) }, { role: 'workspace_developer', scope }]) {
      const refused = await put(harness, contractor, OTHER_MEMBER, [assignment]);
      assert.equal(refused.status, 403);
      assert.equal(await errorCode(refused), 'grant_not_permitted');
    }
    assert.equal(await heldEnd(OTHER_MEMBER, 'workspace_admin'), at(30));

    // Ending sooner is theirs to do, and someone else may still extend it.
    assert.equal((await put(harness, contractor, OTHER_MEMBER, [{ role: 'workspace_admin', scope, expiresAt: at(10) }])).status, 200);
    assert.equal(await heldEnd(OTHER_MEMBER, 'workspace_admin'), at(10));
    assert.equal((await put(harness, master, OTHER_MEMBER, [{ role: 'member' }, { role: 'workspace_admin', scope, expiresAt: at(30) }])).status, 200);
    assert.equal(await heldEnd(OTHER_MEMBER, 'workspace_admin'), at(30));

    // An organisation Admin's end holds the same way, in the shape that keeps their other roles.
    assert.equal((await put(harness, master, MEMBER_USER, [{ role: 'admin', expiresAt: at(30) }])).status, 200);
    const orgAdmin = await signIn(harness, MEMBER_USER);
    const extended = await harness.request(`/control/v1/users/${MEMBER_USER}/role-assignments`, { method: 'PUT', headers: orgAdmin, body: JSON.stringify({ assignments: [{ role: 'admin' }], places: [{}] }) });
    assert.equal(await errorCode(extended), 'grant_not_permitted');
    assert.equal(await heldEnd(MEMBER_USER, 'admin'), at(30));

    assert.equal((await put(harness, master, OTHER_MEMBER, [{ role: 'member' }])).status, 200);
    assert.equal((await put(harness, master, MEMBER_USER, [{ role: 'member' }])).status, 200);
  });

  it('access-end-shortened-kills-keys: moving a role\'s end earlier ends the keys it carried', async () => {
    const master = await masterPage(harness);
    // The developer role is what lets Mo hold keys in the workspace; it ends.
    const developer = (expiresAt?: string) => [{ role: 'member' }, { role: 'workspace_developer', scope: { workspaceId: DEFAULT_WORKSPACE_ID }, ...(expiresAt === undefined ? {} : { expiresAt }) }];
    const later = new Date(harness.now + 30 * 86_400_000).toISOString();
    assert.equal((await put(harness, master, MEMBER_USER, developer(later))).status, 200);
    const mo = await signIn(harness, MEMBER_USER);
    const key = await ownKey(harness, mo, personalOwner(MEMBER_USER), 'contract work');
    assert.equal((await chat(harness, key.token)).status, 200);
    const soon = new Date(harness.now + 3_600_000).toISOString();
    assert.equal((await put(harness, master, MEMBER_USER, developer(soon))).status, 200);
    assert.equal((await chat(harness, key.token)).status, 200);
    harness.now += 3_600_001;
    const ended = await chat(harness, key.token);
    assert.equal(ended.status, 403);
    assert.match(await ended.text(), /key_expired/);
    harness.now -= 3_600_001;
    assert.equal((await put(harness, master, MEMBER_USER, developer())).status, 200);
  });
});

describe('disable, enable and roles across replicas', () => {
  let r1: AccessHarness;
  let r2: AccessHarness;
  /** Two replicas over one store; with `owners`, Ada and Mo are both lasting Owners before the second boots. */
  async function twoReplicas(owners: boolean): Promise<void> {
    r1 = await accessHarness({ shared: true });
    if (owners) assert.equal((await put(r1, await masterPage(r1), MEMBER_USER, [{ role: 'owner' }])).status, 200);
    r2 = await accessReplica(r1);
  }

  async function closeBoth(): Promise<void> {
    await r2.close();
    await r1.close();
  }

  /** Who is active and holds the owner role install-wide with no end, once both replicas have caught up. */
  async function lastingOwners(): Promise<readonly string[]> {
    await refresh(r1);
    await refresh(r2);
    const model = r1.runtime.service.model();
    return [ADMIN_USER, MEMBER_USER].filter((userId) => model.identity.users.get(userId)?.status === 'active'
      && (model.identity.assignments.get(userId) ?? []).some((held) => held.role === 'owner' && Object.keys(held.scope).length === 0 && held.expiresAt === null));
  }

  it('decides a disable on the store as it is, not on a replica\'s last poll that already showed it', async () => {
    await twoReplicas(false);
    try {
      const adaOnR2 = await signIn(r2, ADMIN_USER);
      const post = (on: AccessHarness, headers: Record<string, string>, verb: string) => on.request(`/control/v1/users/${OTHER_MEMBER}/${verb}`, { method: 'POST', headers, body: '{}' });
      assert.equal((await post(r2, adaOnR2, 'disable')).status, 200);
      await refresh(r1);
      assert.equal(r1.runtime.service.model().identity.users.get(OTHER_MEMBER)?.status, 'disabled', 'this replica saw the disable');
      assert.equal((await post(r2, adaOnR2, 'enable')).status, 200);
      // This replica has not seen the enable: its model still says disabled.
      const disabled = await post(r1, await signIn(r1, ADMIN_USER), 'disable');
      assert.equal(disabled.status, 200, await disabled.clone().text());
      assert.equal((await json(disabled))['status'], 'disabled');
      await refresh(r2);
      assert.equal(r2.runtime.service.model().identity.users.get(OTHER_MEMBER)?.status, 'disabled', 'and the store says so too');
    } finally {
      await closeBoth();
    }
  });


  it('refuses a role removal planned before another replica removed the role of the Owner asking for it', async () => {
    await twoReplicas(true);
    try {
      const ada = await signIn(r1, ADMIN_USER);
      const mo = await signIn(r2, MEMBER_USER);
      const hold = holdNextCommit(r1);
      const first = put(r1, ada, MEMBER_USER, [{ role: 'admin' }]);
      await hold.planned;
      const second = await put(r2, mo, ADMIN_USER, [{ role: 'admin' }]);
      assert.equal(second.status, 200, await second.clone().text());
      hold.release();
      // Planned again on Mo's change, which left her an Admin.
      const refused = await first;
      assert.equal(refused.status, 403);
      assert.equal(await errorCode(refused), 'grant_not_permitted');
      assert.deepEqual(await lastingOwners(), [MEMBER_USER]);
    } finally {
      await closeBoth();
    }
  });


  it('refuses the last Owner\'s step-down on a replica that has not seen the other\'s', async () => {
    await twoReplicas(true);
    try {
      const ada = await signIn(r1, ADMIN_USER);
      const mo = await signIn(r2, MEMBER_USER);
      assert.equal((await put(r1, ada, ADMIN_USER, [{ role: 'admin' }])).status, 200);
      assert.ok(r2.runtime.service.model().identity.assignments.get(ADMIN_USER)?.some((held) => held.role === 'owner'), 'r2 still has Ada as an Owner');
      const refused = await put(r2, mo, MEMBER_USER, [{ role: 'admin' }]);
      assert.equal(refused.status, 409);
      assert.equal(await errorCode(refused), 'last_admin');
      assert.deepEqual(await lastingOwners(), [MEMBER_USER]);
    } finally {
      await closeBoth();
    }
  });
});

describe('role changes and the admin keys whose secret the person holds', () => {
  let harness: AccessHarness;
  let master: Record<string, string>;
  beforeEach(async () => {
    harness = await accessHarness();
    master = await masterPage(harness);
  });
  afterEach(async () => {
    await harness.close();
  });

  const MEMBER = { role: 'member' };
  const IN_PROJECT = { workspaceId: PROJECT_WORKSPACE };
  const projectAdmin = (expiresAt?: number) => ({ role: 'workspace_admin', scope: IN_PROJECT, ...(expiresAt === undefined ? {} : { expiresAt: new Date(expiresAt).toISOString() }) });

  async function adminKey(page: Record<string, string>, body: Record<string, unknown>): Promise<{ readonly id: string; readonly token: string; readonly body: Record<string, unknown> }> {
    const response = await harness.request('/control/v1/management-keys', { method: 'POST', headers: page, body: JSON.stringify(body) });
    const minted = await json(response);
    assert.equal(response.status, 201, JSON.stringify(minted));
    return { id: String(minted['id']), token: String(minted['token']), body: minted };
  }
  const projectKey = (page: Record<string, string>, preset: string) => adminKey(page, { name: preset, preset, scope: { workspaceIds: [PROJECT_WORKSPACE] }, owner: { kind: 'service', workspaceId: PROJECT_WORKSPACE } });
  const readsProject = async (token: string) => (await harness.request(`/control/v1/workspaces/${PROJECT_WORKSPACE}`, { headers: bearer(token) })).status;
  const setRoles = async (headers: Record<string, string>, userId: string, assignments: unknown[]): Promise<Record<string, unknown>> => {
    const response = await put(harness, headers, userId, assignments);
    const body = await json(response);
    assert.equal(response.status, 200, JSON.stringify(body));
    return body;
  };
  const stopping = (body: Record<string, unknown>) => body['adminKeysStopping'] as Record<string, unknown>[] | undefined;

  it('narrowing or removing the role an admin key stands on stops it, the write says which, and the role coming back brings it back', async () => {
    await setRoles(master, OTHER_MEMBER, [MEMBER, projectAdmin()]);
    const noor = await signIn(harness, OTHER_MEMBER);
    const admin = await projectKey(noor, 'workspace-admin');
    const viewer = await projectKey(noor, 'workspace-viewer');
    // A personal access token acts with what she holds when it is used, so it never stops.
    const token = await adminKey(noor, { name: 'noor-cli', personal: true, expiresIn: '30d', grants: [{ permissions: ['management_keys.manage', 'management_keys.read'], scope: { workspaceIds: [PROJECT_WORKSPACE] } }] });
    assert.deepEqual([await readsProject(admin.token), await readsProject(viewer.token)], [200, 200]);

    const narrowed = await setRoles(master, OTHER_MEMBER, [MEMBER, { role: 'workspace_viewer', scope: IN_PROJECT }]);
    assert.deepEqual(stopping(narrowed), [{ keyId: admin.id, name: 'workspace-admin', workspaceId: PROJECT_WORKSPACE, stopsAt: new Date(harness.now).toISOString() }], `not her personal access token ${token.id}`);
    assert.equal(await readsProject(admin.token), 401, 'she no longer holds what the admin key can do');
    assert.equal(harness.runtime.service.model().snapshot.keys.get(admin.id)?.suspended, 'holder_no_authority');
    const minted = await harness.request('/control/v1/inference-keys', { method: 'POST', headers: bearer(admin.token), body: JSON.stringify({ name: 'after-hours', allowedModels: null, owner: { kind: 'service', workspaceId: PROJECT_WORKSPACE } }) });
    assert.equal(minted.status, 401, 'so it mints nothing in the workspace');
    assert.equal(await readsProject(viewer.token), 200, 'a workspace viewer still holds everything the viewer key does');

    const removed = await setRoles(master, OTHER_MEMBER, [MEMBER]);
    assert.deepEqual(stopping(removed)?.map((entry) => entry['keyId']), [viewer.id], 'only what this change stops');
    assert.equal(await readsProject(viewer.token), 401);

    const restored = await setRoles(master, OTHER_MEMBER, [MEMBER, projectAdmin()]);
    assert.equal(stopping(restored), undefined);
    assert.deepEqual([await readsProject(admin.token), await readsProject(viewer.token)], [200, 200]);
  });

  it('a demoted org admin\'s org-level admin key stops with the role', async () => {
    await setRoles(master, MEMBER_USER, [{ role: 'admin' }]);
    const mo = await signIn(harness, MEMBER_USER);
    const ops = await adminKey(mo, { name: 'mo-ops', preset: 'key-manager', owner: { kind: 'none' } });
    assert.equal(ops.body['expiresAt'], null, 'an org-level admin key may never expire');
    const listsKeys = async () => (await harness.request('/control/v1/inference-keys', { headers: bearer(ops.token) })).status;
    assert.equal(await listsKeys(), 200);
    const demoted = await setRoles(master, MEMBER_USER, [MEMBER, { role: 'workspace_developer', scope: { workspaceId: DEFAULT_WORKSPACE_ID } }]);
    assert.deepEqual(stopping(demoted), [{ keyId: ops.id, name: 'mo-ops', workspaceId: null, stopsAt: new Date(harness.now).toISOString() }]);
    assert.equal(await listsKeys(), 401);
  });


  it('a workspace admin\'s reply names only the admin keys they may read', async () => {
    await setRoles(master, OTHER_MEMBER, [MEMBER, projectAdmin()]);
    await setRoles(master, MEMBER_USER, [{ role: 'admin' }]);
    const mo = await signIn(harness, MEMBER_USER);
    const orgLevel = await adminKey(mo, { name: 'mo-project-reader', grants: [{ permissions: ['workspaces.read', 'inference_keys.read'], scope: { workspaceIds: [PROJECT_WORKSPACE] } }], owner: { kind: 'none' } });
    await setRoles(master, MEMBER_USER, [MEMBER, projectAdmin()]);
    const project = await projectKey(await signIn(harness, MEMBER_USER), 'workspace-viewer');
    assert.deepEqual([await readsProject(project.token), await readsProject(orgLevel.token)], [200, 200], 'his project role covers both');

    // A scoped administrator's list replaces only the roles inside its scope.
    const removed = await setRoles(await signIn(harness, OTHER_MEMBER), MEMBER_USER, []);
    assert.deepEqual(stopping(removed)?.map((entry) => entry['keyId']), [project.id], 'not the org-level key, which a workspace admin cannot read');
    assert.equal(await readsProject(orgLevel.token), 401, 'though it stopped too');
  });

  it('a caller demoted while the write waits its turn is shown only what they may read once judged again', async () => {
    await setRoles(master, OTHER_MEMBER, [{ role: 'admin' }, projectAdmin()]);
    await setRoles(master, MEMBER_USER, [{ role: 'admin' }]);
    const orgLevel = await adminKey(await signIn(harness, MEMBER_USER), { name: 'mo-project-reader', grants: [{ permissions: ['workspaces.read', 'inference_keys.read'], scope: { workspaceIds: [PROJECT_WORKSPACE] } }], owner: { kind: 'none' } });
    await setRoles(master, MEMBER_USER, [MEMBER, projectAdmin()]);
    const noor = await signIn(harness, OTHER_MEMBER);
    // Access writes wait their turn behind this until it is released.
    let release!: () => void;
    const held = harness.runtime.service.serialiser.run(() => new Promise<void>((resolve) => (release = resolve)));
    const from = harness.decisions.length;
    const decided = async (count: number): Promise<void> => {
      while (harness.decisions.length < from + count) await new Promise((resolve) => setImmediate(resolve));
      for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    };
    const demoting = put(harness, master, OTHER_MEMBER, [MEMBER, projectAdmin()]);
    await decided(1);
    // Judged while she is still an org Admin, planned once her demotion has landed.
    const removing = put(harness, noor, MEMBER_USER, [MEMBER]);
    await decided(2);
    release();
    await held;
    assert.equal((await demoting).status, 200);
    const removed = await removing;
    const body = await json(removed);
    assert.equal(removed.status, 200, JSON.stringify(body));
    assert.deepEqual(harness.decisions.slice(from).map((decision) => decision.outcome), ['allowed', 'allowed'], 'the gate let both through');
    assert.equal(stopping(body), undefined, 'not the org-level key, which she can no longer read');
    assert.equal(await readsProject(orgLevel.token), 401, 'though it stopped');
    assert.equal((await harness.request(`/control/v1/management-keys/${orgLevel.id}`, { headers: noor })).status, 404);
  });

  it('a key whose holder can no longer use it is re-secreted only with grace "now"', async () => {
    await setRoles(master, OTHER_MEMBER, [MEMBER, projectAdmin()]);
    const admin = await projectKey(await signIn(harness, OTHER_MEMBER), 'workspace-admin');
    await setRoles(master, OTHER_MEMBER, [MEMBER]);
    const graced = await harness.request(`/control/v1/management-keys/${admin.id}/rotate`, { method: 'POST', headers: master, body: JSON.stringify({ grace: '24h' }) });
    assert.equal(graced.status, 400, await graced.clone().text());
    assert.equal(await errorCode(graced), 'validation_failed');
    const rotated = await harness.request(`/control/v1/management-keys/${admin.id}/rotate`, { method: 'POST', headers: master, body: JSON.stringify({ grace: 'now' }) });
    assert.equal(rotated.status, 201, await rotated.clone().text());
    assert.equal(await readsProject(String((await json(rotated))['token'])), 200, 'the operator holds the new secret');
    assert.equal(await readsProject(admin.token), 401, 'and her old one ended with the rotation');
  });

  it('a rotation that hands a key\'s secret to someone else is refused a grace that outlasts the role its holder holds it by', async () => {
    const HOUR = 3_600_000;
    const ends = harness.now + 2 * HOUR;
    await setRoles(master, OTHER_MEMBER, [MEMBER, projectAdmin(ends)]);
    const noor = await signIn(harness, OTHER_MEMBER);
    const admin = await projectKey(noor, 'workspace-admin');
    const rotate = (headers: Record<string, string>, grace: string) =>
      harness.request(`/control/v1/management-keys/${admin.id}/rotate`, { method: 'POST', headers, body: JSON.stringify({ grace, endPreviousGrace: true }) });

    const outlasting = await rotate(master, '24h');
    assert.equal(outlasting.status, 400, await outlasting.clone().text());
    assert.equal(await errorCode(outlasting), 'validation_failed');
    // Rotated by her, the key stays hers and ends with her role, old secret and all.
    const own = await rotate(noor, '24h');
    assert.equal(own.status, 201, await own.clone().text());
    const hers = String((await json(own))['token']);

    const handed = await rotate(master, '1h');
    assert.equal(handed.status, 201, await handed.clone().text());
    const operators = String((await json(handed))['token']);
    assert.deepEqual([await readsProject(hers), await readsProject(operators)], [200, 200]);
    // Her old secret, in its grace, reveals no new one: a key it minted would
    // name the operator as its holder and outlive her role.
    const planted = await harness.request('/control/v1/management-keys', { method: 'POST', headers: bearer(hers), body: JSON.stringify({ name: 'planted', preset: 'workspace-admin', scope: { workspaceIds: [PROJECT_WORKSPACE] }, owner: { kind: 'service', workspaceId: PROJECT_WORKSPACE } }) });
    assert.equal(planted.status, 403, await planted.clone().text());
    assert.equal(await errorCode(planted), 'permission_denied');
    harness.now += HOUR;
    assert.deepEqual([await readsProject(hers), await readsProject(operators)], [401, 200], 'her old secret ended before her role did');
  });
});

describe('the admin keys whose secret the person holds, across replicas', () => {
  let r1: AccessHarness | undefined;
  let r2: AccessHarness | undefined;
  afterEach(async () => {
    await r2?.close();
    await r1?.close();
    r1 = r2 = undefined;
  });

  const MEMBER = { role: 'member' };
  const IN_PROJECT = { workspaceId: PROJECT_WORKSPACE };
  const PROJECT_ADMIN = { role: 'workspace_admin', scope: IN_PROJECT };

  /** Two replicas over one store, the second booted once `setUp` has run on the first with its master key's page. */
  async function twoReplicas(setUp: (on: AccessHarness, master: Record<string, string>) => Promise<void>): Promise<{ readonly r1: AccessHarness; readonly r2: AccessHarness }> {
    const first = await accessHarness({ shared: true });
    r1 = first;
    await setUp(first, await masterPage(first));
    r2 = await accessReplica(first);
    return { r1: first, r2 };
  }

  async function setRoles(on: AccessHarness, headers: Record<string, string>, userId: string, assignments: unknown[]): Promise<void> {
    const response = await put(on, headers, userId, assignments);
    assert.equal(response.status, 200, await response.text());
  }
  const projectAdmin = (on: AccessHarness, master: Record<string, string>) => setRoles(on, master, OTHER_MEMBER, [MEMBER, PROJECT_ADMIN]);

  async function adminKey(on: AccessHarness, page: Record<string, string>, body: Record<string, unknown>): Promise<{ readonly id: string; readonly token: string }> {
    const response = await on.request('/control/v1/management-keys', { method: 'POST', headers: page, body: JSON.stringify(body) });
    const minted = await json(response);
    assert.equal(response.status, 201, JSON.stringify(minted));
    return { id: String(minted['id']), token: String(minted['token']) };
  }
  const PROJECT_KEY = { preset: 'workspace-admin', scope: { workspaceIds: [PROJECT_WORKSPACE] }, owner: { kind: 'service', workspaceId: PROJECT_WORKSPACE } };
  const noorsKey = async (on: AccessHarness) => adminKey(on, await signIn(on, OTHER_MEMBER), { name: 'noor-project', ...PROJECT_KEY });
  const readsProject = async (on: AccessHarness, token: string) => (await on.request(`/control/v1/workspaces/${PROJECT_WORKSPACE}`, { headers: bearer(token) })).status;




  it('refuses a grace to a rotation planned before the key\'s holder lost the role it stands on, on another replica', async () => {
    const { r1, r2 } = await twoReplicas(projectAdmin);
    const key = await noorsKey(r1);
    const hold = holdNextCommit(r1);
    const rotating = r1.request(`/control/v1/management-keys/${key.id}/rotate`, { method: 'POST', headers: await masterPage(r1), body: JSON.stringify({ grace: '1h' }) });
    await hold.planned;
    await setRoles(r2, await masterPage(r2), OTHER_MEMBER, [MEMBER]);
    hold.release();
    // Given a grace, her secret would work on in a key that stands on nobody.
    const refused = await rotating;
    assert.equal(refused.status, 400, await refused.clone().text());
    assert.equal(await errorCode(refused), 'validation_failed');
    assert.equal(r1.runtime.service.model().records.get(key.id)?.secrets.length, 1, 'not rotated');
    assert.equal(await readsProject(r1, key.token), 401);
  });

  it('refuses a secret to a mint through an admin key\'s old secret, superseded on another replica while the mint waited', async () => {
    const { r1, r2 } = await twoReplicas(projectAdmin);
    const key = await noorsKey(r1);
    const hold = holdNextCommit(r1);
    const planting = r1.request('/control/v1/management-keys', { method: 'POST', headers: bearer(key.token), body: JSON.stringify({ name: 'planted', ...PROJECT_KEY }) });
    await hold.planned;
    const rotated = await r2.request(`/control/v1/management-keys/${key.id}/rotate`, { method: 'POST', headers: await masterPage(r2), body: JSON.stringify({ grace: '1h' }) });
    assert.equal(rotated.status, 201, await rotated.clone().text());
    hold.release();
    // The key's stamp now names nobody: a key minted through her old secret
    // would stand on nobody and outlive her role.
    const refused = await planting;
    assert.equal(refused.status, 403, await refused.clone().text());
    assert.equal(await errorCode(refused), 'permission_denied');
    assert.equal(await readsProject(r1, key.token), 200, 'her old secret, in its grace, still reads');
    assert.deepEqual([...r1.runtime.service.model().records.values()].filter((record) => record.name === 'planted'), []);
  });

  it('shows a caller demoted on another replica while their role change waited only the admin keys they may read once judged again', async () => {
    let orgLevel!: { readonly id: string; readonly token: string };
    const { r1, r2 } = await twoReplicas(async (on, master) => {
      await setRoles(on, master, OTHER_MEMBER, [{ role: 'admin' }, PROJECT_ADMIN]);
      await setRoles(on, master, MEMBER_USER, [{ role: 'admin' }]);
      orgLevel = await adminKey(on, await signIn(on, MEMBER_USER), { name: 'mo-project-reader', grants: [{ permissions: ['workspaces.read', 'inference_keys.read'], scope: { workspaceIds: [PROJECT_WORKSPACE] } }], owner: { kind: 'none' } });
      await setRoles(on, master, MEMBER_USER, [MEMBER, PROJECT_ADMIN]);
    });
    const noor = await signIn(r1, OTHER_MEMBER);
    const hold = holdNextCommit(r1);
    // Judged while she is still an org Admin, planned again once her demotion has landed.
    const removing = put(r1, noor, MEMBER_USER, [MEMBER]);
    await hold.planned;
    await setRoles(r2, await masterPage(r2), OTHER_MEMBER, [MEMBER, PROJECT_ADMIN]);
    hold.release();
    const removed = await removing;
    const body = await json(removed);
    assert.equal(removed.status, 200, JSON.stringify(body));
    assert.equal(body['adminKeysStopping'], undefined, 'not the org-level key, which she can no longer read');
    assert.equal(await readsProject(r1, orgLevel.token), 401, 'though it stopped');
  });
});

describe('reset links', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness();
    await setPassword(harness, MEMBER_USER);
  });
  after(async () => {
    await harness.close();
  });

  async function link(headers: Record<string, string>, body: Record<string, unknown> = {}): Promise<Response> {
    return harness.request(`/control/v1/users/${MEMBER_USER}/password-reset`, { method: 'POST', headers, body: JSON.stringify(body) });
  }

  function tokenOf(url: unknown): string {
    const text = String(url);
    return text.slice(text.indexOf('#reset=') + '#reset='.length);
  }

  function completeReset(token: string, password: string): Promise<Response> {
    return harness.request('/auth/v1/reset/complete', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ token, password }) });
  }

  /**
   * Hold every password hash until `count` have started. A complete hashes
   * only once its link passed the check before any work, so then that many
   * are past it and none has committed: only the check inside the commit is
   * left to refuse a link that is no longer the stored one.
   */
  function holdHashes(t: TestContext, count: number): { readonly started: Promise<void>; release(): void } {
    const hasher = harness.plane.identity.hasher;
    const original = hasher.hash;
    let reached!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { reached = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let seen = 0;
    // node:test restored a case's `t.mock` replacements when the case ended.
    onTestFinished(() => { vi.restoreAllMocks(); });
    vi.spyOn(hasher, 'hash').mockImplementation(async (...args: Parameters<typeof original>) => {
      seen += 1;
      if (seen === count) reached();
      await gate;
      return original.apply(hasher, args);
    });
    return { started, release };
  }

  /** The outcomes the journal recorded for password changes, in order. */
  async function passwordSetOutcomes(): Promise<readonly string[]> {
    return (await harness.journal())
      .filter((record) => record['eventType'] === 'control.change.completed' && (record['data'] as { action?: string }).action === 'user.password_set')
      .map((record) => String((record['data'] as { outcome?: string }).outcome));
  }

  it('is issued only from a fresh person\'s session, shown once, and verified before any state', async () => {
    assert.equal(await errorCode(await link(MASTER_AUTH)), 'session_required');
    const stale = await signIn(harness, ADMIN_USER, harness.now - STEP_UP_WINDOW_MS - 1);
    assert.equal(await errorCode(await link(stale)), 'reauthentication_required');
    const admin = await signIn(harness, ADMIN_USER);
    const issued = await link(admin);
    assert.equal(issued.status, 201, await issued.clone().text());
    assert.equal(issued.headers.get('cache-control'), 'no-store');
    const token = tokenOf((await json(issued))['url']);
    assert.match(token, /^tokedex_rs_/);
    const inspected = await json(await harness.request('/auth/v1/reset/inspect', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ token }) }));
    assert.equal(inspected['emailMasked'], 'm•••@example.test');
    const forged = await harness.request('/auth/v1/reset/inspect', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ token: `${token.slice(0, -8)}AAAAAAAA` }) });
    assert.equal(forged.status, 404);
    assert.equal(await errorCode(forged), 'invalid_link');
  });

  it('sets the password, signs the person in, ends every other session, and works once', async () => {
    const before = await pageOf(await passwordLogin(harness, 'mo@example.test', GOOD_PASSWORD));
    const admin = await signIn(harness, ADMIN_USER);
    const token = tokenOf((await json(await link(admin)))['url']);
    const complete = (password: string) => harness.request('/auth/v1/reset/complete', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ token, password }) });
    assert.equal(await errorCode(await complete('weak')), 'weak_password');
    const done = await complete('a reset and fresh passphrase');
    assert.equal(done.status, 200, await done.clone().text());
    await pageOf(done);
    assert.equal((await harness.request('/control/v1/me', { headers: before })).status, 401, 'the old session ended');
    assert.equal((await complete('another fresh passphrase')).status, 404, 'used once');
    assert.equal((await passwordLogin(harness, 'mo@example.test', 'a reset and fresh passphrase')).status, 200);
  });

  it('works once when two completes race past its first check: the commit refuses the second', async (t) => {
    const token = tokenOf((await json(await link(await signIn(harness, ADMIN_USER))))['url']);
    const earlier = (await passwordSetOutcomes()).length;
    const held = holdHashes(t, 2);
    const racing = Promise.all([completeReset(token, 'the left reset passphrase'), completeReset(token, 'the right reset passphrase')]);
    await held.started;
    held.release();
    const [left, right] = await racing;
    assert.deepEqual([left.status, right.status].sort(), [200, 404], `${left.status} ${right.status}`);
    const [winner, loser, winnerPassword, loserPassword] = left.status === 200
      ? [left, right, 'the left reset passphrase', 'the right reset passphrase']
      : [right, left, 'the right reset passphrase', 'the left reset passphrase'];
    assert.equal(await errorCode(loser), 'invalid_link');
    assert.equal(loser.headers.get('set-cookie'), null, 'the second is not signed in');
    assert.ok(winner.headers.get('set-cookie'));
    assert.deepEqual((await passwordSetOutcomes()).slice(earlier), ['committed', 'rejected'], 'the second reached its commit and was refused there');
    assert.equal((await passwordLogin(harness, 'mo@example.test', winnerPassword)).status, 200);
    assert.equal((await passwordLogin(harness, 'mo@example.test', loserPassword)).status, 401);
  });


  it('refuses in the commit a link that signing the person out everywhere ended while it was being completed', async (t) => {
    await setPassword(harness, MEMBER_USER);
    const admin = await signIn(harness, ADMIN_USER);
    const token = tokenOf((await json(await link(admin)))['url']);
    const earlier = (await passwordSetOutcomes()).length;
    const held = holdHashes(t, 1);
    const inFlight = completeReset(token, 'the ended link passphrase');
    await held.started;
    // That leaves the link stored: only its epoch, compared inside the
    // commit, says it has ended.
    const ended = await harness.request(`/control/v1/users/${MEMBER_USER}/sessions`, { method: 'DELETE', headers: admin });
    assert.equal(ended.status, 200, await ended.clone().text());
    held.release();
    const refused = await inFlight;
    assert.equal(refused.status, 410, await refused.clone().text());
    assert.equal(await errorCode(refused), 'link_expired');
    assert.equal(refused.headers.get('set-cookie'), null);
    assert.deepEqual((await passwordSetOutcomes()).slice(earlier), ['rejected']);
    assert.equal((await passwordLogin(harness, 'mo@example.test', 'the ended link passphrase')).status, 401);
    assert.equal((await passwordLogin(harness, 'mo@example.test', GOOD_PASSWORD)).status, 200, 'the password is still the one before the link');
  });

  it('opens no session for a completed reset whose person is signed out everywhere before its session is written', async (t) => {
    await setPassword(harness, MEMBER_USER);
    const admin = await signIn(harness, ADMIN_USER);
    const token = tokenOf((await json(await link(admin)))['url']);
    const service = harness.runtime.service;
    const original = service.mutate;
    let armed = true;
    // node:test restored a case's `t.mock` replacements when the case ended.
    onTestFinished(() => { vi.restoreAllMocks(); });
    vi.spyOn(service, 'mutate').mockImplementation(async (...args: Parameters<typeof original>) => {
      const result = await original.apply(service, args);
      // Once the reset has committed, and before it signs Mo in.
      if (armed && args[1].action === 'user.password_set' && args[1].resource.id === MEMBER_USER) {
        armed = false;
        const ended = await harness.request(`/control/v1/users/${MEMBER_USER}/sessions`, { method: 'DELETE', headers: admin });
        assert.equal(ended.status, 200, await ended.clone().text());
      }
      return result;
    });
    const done = await completeReset(token, 'the link set this passphrase');
    assert.equal(armed, false, 'the reset committed');
    assert.equal(done.status, 401, await done.clone().text());
    assert.equal(await errorCode(done), 'invalid_credentials');
    assert.equal(done.headers.get('set-cookie'), null);
    assert.deepEqual(await harness.plane.sessions.list(MEMBER_USER), []);
    assert.equal((await passwordLogin(harness, 'mo@example.test', 'the link set this passphrase')).status, 200, 'the reset itself committed');
  });

  it('expires, and a newer link replaces an older one', async () => {
    const admin = await signIn(harness, ADMIN_USER);
    const first = tokenOf((await json(await link(admin, { expiresInMinutes: 15 })))['url']);
    const second = tokenOf((await json(await link(admin, { expiresInMinutes: 15 })))['url']);
    const inspect = (token: string) => harness.request('/auth/v1/reset/inspect', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ token }) });
    assert.equal((await inspect(first)).status, 404);
    harness.now += 15 * 60_000;
    const expired = await inspect(second);
    assert.equal(expired.status, 410);
    assert.equal(await errorCode(expired), 'link_expired');
    harness.now -= 15 * 60_000;
  });
});

describe('deprovisioning from a reviewed plan', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness();
  });
  after(async () => {
    await harness.close();
  });

  it('reviews every key the person could still act through, refuses a stale plan, and applies the reviewed one in one commit', async () => {
    const ada = await signIn(harness, ADMIN_USER);
    const personal = await ownKey(harness, ada, personalOwner(ADMIN_USER), 'ada personal');
    // Her own key in the project workspace, which the project keeps when she goes.
    const transferred = await ownKey(harness, ada, { kind: 'personal', userId: ADMIN_USER, workspaceId: PROJECT_WORKSPACE }, 'ada moves to the project');
    const pat = await ownToken(harness, ada);
    // Automation the project workspace owns: an admin key scoped to that workspace alone.
    const projectKey = (name: string) => JSON.stringify({ name, preset: 'workspace-viewer', scope: { workspaceIds: [PROJECT_WORKSPACE] }, owner: { kind: 'service', userId: null, workspaceId: PROJECT_WORKSPACE } });
    const service = await json(await harness.request('/control/v1/management-keys', { method: 'POST', headers: ada, body: projectKey('support-ci') }));
    const automation = { id: String(service['id']), token: String(service['token']) };
    const retired = String((await json(await harness.request('/control/v1/management-keys', { method: 'POST', headers: ada, body: projectKey('old-ci') })))['id']);

    const master = await masterPage(harness);
    const plan = await json(await harness.request(`/control/v1/users/${ADMIN_USER}/offboarding`, { headers: master }));
    const ids = (field: string) => (plan[field] as { keyId: string }[]).map((row) => row.keyId).sort();
    assert.deepEqual(ids('personalKeys'), [personal.id, transferred.id].sort());
    assert.deepEqual(ids('personalTokens'), [pat.id]);
    assert.deepEqual(ids('automationKeys'), [automation.id, retired].sort());

    // Something changes after the review: the plan is stale.
    await ownKey(harness, ada, personalOwner(ADMIN_USER), 'minted after the review');
    const stale = await harness.request(`/control/v1/users/${ADMIN_USER}/deprovision`, { method: 'POST', headers: master, body: JSON.stringify({ planDigest: plan['planDigest'], keys: {} }) });
    assert.equal(stale.status, 409);
    assert.equal(await errorCode(stale), 'plan_stale');

    const fresh = await json(await harness.request(`/control/v1/users/${ADMIN_USER}/offboarding`, { headers: master }));
    const done = await harness.request(`/control/v1/users/${ADMIN_USER}/deprovision`, {
      method: 'POST',
      headers: master,
      body: JSON.stringify({
        planDigest: fresh['planDigest'],
        keys: {
          [transferred.id]: { action: 'transfer', to: { kind: 'service', workspaceId: PROJECT_WORKSPACE }, grace: '1h' },
          // A management key she held ends its old secret with her.
          [automation.id]: { action: 'rotate', grace: 'now' },
          [retired]: { action: 'revoke' },
        },
      }),
    });
    assert.equal(done.status, 200, await done.clone().text());
    assert.equal(done.headers.get('cache-control'), 'no-store');
    const body = await json(done);
    assert.equal(body['status'], 'deprovisioned');
    const revealed = body['revealed'] as { keyId: string; token: string }[];
    assert.deepEqual(revealed.map((entry) => entry.keyId).sort(), [transferred.id, automation.id].sort());

    const model = harness.runtime.service.model();
    assert.equal(model.records.get(personal.id)?.revokedReason, 'owner_offboarded');
    assert.equal(model.records.get(pat.id)?.status, 'revoked');
    // An automation key is not the leaver's: revoking it is the administrator's own act.
    assert.equal(model.records.get(retired)?.revokedReason, 'operator');
    assert.equal(model.records.get(transferred.id)?.owner.kind, 'service', 'the transferred key keeps its id');
    assert.equal(model.identity.assignments.get(ADMIN_USER)?.length ?? 0, 0);
    assert.equal((await chat(harness, personal.token)).status, 401);
    assert.equal((await harness.request('/control/v1/me', { headers: bearer(pat.token) })).status, 401);
    assert.equal((await harness.request('/control/v1/me', { headers: ada })).status, 401);
    // In grace, the old secrets still work; the revealed ones work too.
    const newTransferred = revealed.find((entry) => entry.keyId === transferred.id)!.token;
    assert.equal((await chat(harness, transferred.token)).status, 200);
    assert.equal((await chat(harness, newTransferred)).status, 200);
    assert.equal((await harness.request('/control/v1/me', { headers: bearer(revealed.find((entry) => entry.keyId === automation.id)!.token) })).status, 200);
    assert.equal((await harness.request('/control/v1/me', { headers: bearer(automation.token) })).status, 401, 'the management key\'s old secret, which she held, ended with her');
    // The address is free for a new account, and deprovisioning is terminal.
    assert.equal((await harness.request(`/control/v1/users/${ADMIN_USER}/enable`, { method: 'POST', headers: master, body: '{}' })).status, 409);
    const journal = await harness.journal();
    const change = journal.find((record) => record['eventType'] === 'control.change.completed' && (record['data'] as { action?: string }).action === 'user.deprovision');
    assert.equal((change?.['correlation'] as { correlationId?: string } | undefined)?.correlationId, fresh['planDigest']);
    assert.equal(JSON.stringify(journal).includes(newTransferred), false);
  });

  it('checks the reviewed plan again inside the commit, so a retry never applies it to keys nobody reviewed', async () => {
    const mo = await signIn(harness, MEMBER_USER);
    const reviewedKey = await ownKey(harness, mo, personalOwner(MEMBER_USER), 'reviewed');
    const master = await masterPage(harness);
    const plan = await json(await harness.request(`/control/v1/users/${MEMBER_USER}/offboarding`, { headers: master }));
    // Another replica mints Mo a key and renames him. This replica has seen
    // neither, so its first attempt conflicts on Mo's record and retries on
    // a model that holds the new key.
    const replica = (await workspacesService({ store: harness.store, now: () => harness.now })).service;
    await replica.mutate(MASTER, {
      action: 'inference_key.create',
      resource: { type: 'inference_key', id: MEMBER_USER },
      plan: (tx) => {
        tx.keys.create({ type: 'inference', name: 'minted elsewhere', owner: personalOwner(MEMBER_USER), expiresAt: null, allowedModels: [accessModels().model] }, { secretless: true });
        tx.users.updateUser(MEMBER_USER, (user) => ({ ...user, displayName: 'Mo Elsewhere' }));
      },
    });
    const stale = await harness.request(`/control/v1/users/${MEMBER_USER}/deprovision`, { method: 'POST', headers: master, body: JSON.stringify({ planDigest: plan['planDigest'], keys: {} }) });
    assert.equal(stale.status, 409, await stale.clone().text());
    assert.equal(await errorCode(stale), 'plan_stale');
    const model = harness.runtime.service.model();
    assert.equal(model.identity.users.get(MEMBER_USER)?.status, 'active');
    assert.equal(model.records.get(reviewedKey.id)?.status, 'active', 'nothing of the plan was applied');
  });
});

describe('deprovisioning across replicas', () => {
  let r1: AccessHarness;
  let r2: AccessHarness;
  before(async () => {
    r1 = await accessHarness({ shared: true });
    // Noor administers the org, so she can mint a key no person owns.
    assert.equal((await put(r1, await masterPage(r1), OTHER_MEMBER, [{ role: 'admin' }])).status, 200);
    r2 = await accessReplica(r1);
  });
  after(async () => {
    await r2.close();
    await r1.close();
  });

  type PlanRow = { readonly keyId: string; readonly holdsSecret: boolean; readonly defaultAction: string };
  const rows = (plan: Record<string, unknown>): readonly PlanRow[] => ['personalKeys', 'personalTokens', 'automationKeys', 'othersKeys'].flatMap((field) => plan[field] as PlanRow[]);
  const offboarding = async (userId: string, master: Record<string, string>) => json(await r1.request(`/control/v1/users/${userId}/offboarding`, { headers: master }));
  const deprovision = (userId: string, master: Record<string, string>, planDigest: unknown) => r1.request(`/control/v1/users/${userId}/deprovision`, { method: 'POST', headers: master, body: JSON.stringify({ planDigest, keys: {} }) });

  it('refuses a plan as plan_stale when the person minted a key on another replica before it committed, and applies the plan reviewed again', async () => {
    const master = await masterPage(r1);
    const reviewed = await offboarding(OTHER_MEMBER, master);
    assert.deepEqual(rows(reviewed), [], 'Noor holds no key when the plan is reviewed');
    // The deprovision is planned on r1, on the reviewed plan, and held there.
    const hold = holdNextCommit(r1);
    const first = deprovision(OTHER_MEMBER, master, reviewed['planDigest']);
    await hold.planned;
    // Meanwhile, on r2, Noor mints a key no person owns and is shown its token.
    const minted = await r2.request('/control/v1/inference-keys', { method: 'POST', headers: await signIn(r2, OTHER_MEMBER), body: JSON.stringify({ name: 'noor-bot', owner: { kind: 'none' }, allowedModels: null }) });
    assert.equal(minted.status, 201, await minted.clone().text());
    const key = await json(minted);
    const keyId = String(key['id']);
    const token = String(key['token']);
    assert.equal((await chat(r2, token)).status, 200);
    hold.release();
    const stale = await first;
    assert.equal(stale.status, 409, await stale.clone().text());
    assert.equal(await errorCode(stale), 'plan_stale');
    assert.equal(r1.runtime.service.model().identity.users.get(OTHER_MEMBER)?.status, 'active', 'nothing of the plan was applied');

    const again = await offboarding(OTHER_MEMBER, master);
    const row = rows(again).find((entry) => entry.keyId === keyId);
    assert.deepEqual([row?.holdsSecret, row?.defaultAction], [true, 'rotate'], 'the key she was shown is in the plan now');
    const done = await deprovision(OTHER_MEMBER, master, again['planDigest']);
    assert.equal(done.status, 200, await done.clone().text());
    assert.deepEqual(((await json(done))['revealed'] as { keyId: string }[]).map((entry) => entry.keyId), [keyId], 'rotated by default');
    assert.equal((await chat(r1, token)).status, 401, 'the secret she was shown no longer works');
    await refresh(r2);
    assert.equal((await chat(r2, token)).status, 401, 'on either replica');
  });

});

describe('sign-in settings', () => {
  let harness: AccessHarness;
  before(async () => {
    harness = await accessHarness();
  });
  after(async () => {
    await harness.close();
  });

  it('signs whoever signs everyone out back in as they had signed in, never more recently', async () => {
    const authenticatedAt = harness.now - 5 * 60_000;
    const ada = sessionHeaders(await issueSession(harness.plane, userSubject(harness.plane, ADMIN_USER), 'oidc', authenticatedAt));
    const mo = await signIn(harness, MEMBER_USER);
    const signedOut = await harness.request('/control/v1/identity-settings/sign-out-everyone', { method: 'POST', headers: ada, body: '{}' });
    assert.equal(signedOut.status, 200, await signedOut.clone().text());
    assert.equal((await harness.request('/control/v1/me', { headers: mo })).status, 401, 'everyone else is signed out');
    const again = await pageOf(signedOut);
    const session = (await json(await harness.request('/auth/v1/session', { headers: again })))['session'] as { method: string; authenticatedAt: string };
    assert.equal(session.method, 'oidc');
    assert.equal(Date.parse(session.authenticatedAt), authenticatedAt, 'the step-up window is not stretched');
  });

  it('signs no one back in whose own sessions were ended while they signed everyone out', async (t) => {
    const ada = await signIn(harness, ADMIN_USER);
    const mo = await signIn(harness, MEMBER_USER);
    const sessions = harness.plane.sessions;
    const original = sessions.issue;
    let armed = true;
    // node:test restored a case's `t.mock` replacements when the case ended.
    onTestFinished(() => { vi.restoreAllMocks(); });
    vi.spyOn(sessions, 'issue').mockImplementation(async (...args: Parameters<typeof original>) => {
      // Once everyone is signed out, and before Ada is signed back in, an administrator ends every session she has.
      if (armed && args[0].req.path.endsWith('/sign-out-everyone')) {
        armed = false;
        const ended = await harness.request(`/control/v1/users/${ADMIN_USER}/sessions`, { method: 'DELETE', headers: await signIn(harness, null) });
        assert.equal(ended.status, 200, await ended.clone().text());
      }
      return original.apply(sessions, args);
    });
    const signedOut = await harness.request('/control/v1/identity-settings/sign-out-everyone', { method: 'POST', headers: ada, body: '{}' });
    assert.equal(armed, false);
    assert.equal(signedOut.status, 401, await signedOut.clone().text());
    assert.equal(await errorCode(signedOut), 'invalid_credentials');
    assert.equal(signedOut.headers.get('set-cookie'), null);
    assert.deepEqual(await sessions.list(ADMIN_USER), [], 'her ended session was not replaced');
    assert.equal((await harness.request('/control/v1/me', { headers: mo })).status, 401, 'everyone else is still signed out');
  });

  it('refuses to require single sign-on while it cannot run, even with a provider configured', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aa-sso-off-'));
    const file = join(dir, 'providers.json');
    writeFileSync(file, JSON.stringify({ providers: [{ id: 'corp', displayName: 'Corp', issuer: 'https://idp.example.test', clientId: 'tokedex', clientSecretEnv: 'TOKEDEX_OIDC_CORP_SECRET' }] }));
    // No TOKEDEX_PUBLIC_URL: the provider is configured but SSO stays off,
    // and a browser reaches the gateway on a loopback address only.
    const { TOKEDEX_PUBLIC_URL: _unset, ...env } = PLANE_ENV;
    const offline = await accessHarness({ planeEnv: { ...env, TOKEDEX_OIDC_PROVIDERS_FILE: file, TOKEDEX_OIDC_CORP_SECRET: 'corp-secret' } });
    try {
      const local = 'http://127.0.0.1';
      const exchanged = await offline.app.request(`${local}/auth/v1/session`, { method: 'POST', headers: { origin: local, 'content-type': 'application/json' }, body: JSON.stringify({ credential: MASTER_TOKEN }) });
      const master = { ...(await pageOf(exchanged)), origin: local };
      const required = await offline.app.request(`${local}/control/v1/identity-settings`, { method: 'PUT', headers: master, body: JSON.stringify({ ssoRequired: true }) });
      assert.equal(required.status, 400, await required.clone().text());
      assert.match(await required.text(), /TOKEDEX_PUBLIC_URL/);
      const settings = await json(await offline.app.request(`${local}/control/v1/identity-settings`, { headers: master }));
      assert.equal(settings['ssoRequired'], false);
    } finally {
      await offline.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
