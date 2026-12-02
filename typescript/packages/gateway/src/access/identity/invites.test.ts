// Invites through the assembled root: copy links that work once, for one
// target, within what the inviter holds at create, at accept and at
// regenerate; admin-grade invites bound to one address, short-lived and
// issued only from a stepped-up person's session. The live ones are read
// from the store starting at the first id one can have, never every invite
// the install has sent.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { afterAll, beforeAll, describe, it, vi, onTestFinished } from 'vitest';
import { serve } from '@hono/node-server';
import {
  ADMIN_USER,
  PROJECT_WORKSPACE,
  MASTER_TOKEN,
  MEMBER_USER,
  OTHER_MEMBER,
  bearer,
  accessHarness,
  accessReplica,
  assignmentEntity,
  holdNextCommit,
  mintManagementKey,
  signIn,
  T0,
  userEntity,
  type AccessHarness,
} from '../control-plane.fixtures.js';
import { generateKeyId, keyIdTimePrefix } from '../../auth/key-id.js';
import { STEP_UP_WINDOW_MS } from '../contract/index.js';
import { GOOD_PASSWORD, JSON_POST, errorCode, json, masterPage, pageOf } from './identity.fixtures.js';
import { INVITE_MAX_TTL_HOURS, liveInviteFloor, mintInviteToken } from './invites.js';

function tokenOf(url: unknown): string {
  const text = String(url);
  return text.slice(text.indexOf('#invite=') + '#invite='.length);
}

async function invite(harness: AccessHarness, headers: Record<string, string>, body: Record<string, unknown>): Promise<Response> {
  return harness.request('/control/v1/invites', { method: 'POST', headers, body: JSON.stringify(body) });
}

function accept(harness: AccessHarness, token: string, extra: Record<string, unknown> = {}): Promise<Response> {
  return harness.request('/auth/v1/invites/accept', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ token, displayName: 'Sam Rivera', password: GOOD_PASSWORD, ...extra }) });
}

function inspect(harness: AccessHarness, token: string): Promise<Response> {
  return harness.request('/auth/v1/invites/inspect', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ token }) });
}

async function assertFirstAccountRequired(response: Response): Promise<void> {
  assert.equal(response.status, 409, await response.clone().text());
  assert.equal(await errorCode(response), 'first_account_required');
}

describe('invitations require the first account', () => {
  it('refuses a real HTTP master bearer before bootstrap and permits it after bootstrap', async () => {
    const harness = await accessHarness({ fresh: true });
    const server = serve({ fetch: harness.app.fetch, hostname: '127.0.0.1', port: 0 });
    try {
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address !== null && typeof address !== 'string');
      const create = () => fetch(`http://127.0.0.1:${address.port}/control/v1/invites`, {
        method: 'POST', headers: bearer(MASTER_TOKEN, { host: 'gateway.test' }), body: JSON.stringify({ target: { role: 'member' } }),
      });
      const revision = harness.runtime.service.model().revision;
      const refused = await create();
      await assertFirstAccountRequired(refused);
      assert.equal(harness.runtime.service.model().revision, revision);
      assert.deepEqual(await harness.plane.identity.liveInvites(), []);
      const bootstrap = await harness.request('/control/v1/profile', { method: 'POST', headers: await masterPage(harness), body: JSON.stringify({ displayName: 'First Owner', email: 'first@example.test', password: GOOD_PASSWORD }) });
      assert.equal(bootstrap.status, 201, await bootstrap.clone().text());
      const created = await create();
      assert.equal(created.status, 201, await created.clone().text());
      assert.equal(harness.upstream.calls, 0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await harness.close();
    }
  });

  const cases = [
    { name: 'an active Owner', status: 'active', role: 'owner', scope: {}, expiresAt: null, exists: true },
    { name: 'a disabled Owner', status: 'disabled', role: 'owner', scope: {}, expiresAt: null, exists: true },
    { name: 'a live expiring Owner', status: 'active', role: 'owner', scope: {}, expiresAt: T0 + 60_000, exists: true },
    { name: 'a disabled live expiring Owner', status: 'disabled', role: 'owner', scope: {}, expiresAt: T0 + 60_000, exists: true },
    { name: 'an Owner expiring exactly now', status: 'active', role: 'owner', scope: {}, expiresAt: T0, exists: false },
    { name: 'a deprovisioned Owner', status: 'deprovisioned', role: 'owner', scope: {}, expiresAt: null, exists: false },
    { name: 'a scoped Owner', status: 'active', role: 'owner', scope: { workspaceId: PROJECT_WORKSPACE }, expiresAt: null, exists: false },
    { name: 'an administrator without an Owner', status: 'active', role: 'admin', scope: {}, expiresAt: null, exists: false },
  ] as const;

  for (const sample of cases) {
    it(`uses the profile predicate for ${sample.name}, not the last-admin predicate`, async () => {
      const harness = await accessHarness({ seed: async (store) => {
        const person = userEntity(ADMIN_USER, 'Ada');
        await store.commit(randomUUID(), [
          { op: 'put_entity', entity: { ...person, body: { ...person.body, status: sample.status } }, expectedRevision: null },
          { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA01', ADMIN_USER, sample.role, sample.scope, sample.expiresAt), expectedRevision: null },
        ]);
      } });
      try {
        const master = await masterPage(harness);
        assert.equal((await json(await harness.request('/control/v1/profile', { headers: master })))['accountsExist'], sample.exists);
        const revision = harness.runtime.service.model().revision;
        for (const headers of [bearer(MASTER_TOKEN), master]) {
          const response = await invite(harness, headers, { target: { role: 'member' } });
          if (sample.exists) {
            assert.equal(response.status, 201, await response.clone().text());
            const accepted = await accept(harness, tokenOf((await json(response))['url']), { email: `member-${headers === master ? 'session' : 'bearer'}@example.test` });
            assert.equal(accepted.status, 201, await accepted.clone().text());
          } else {
            await assertFirstAccountRequired(response);
          }
        }
        if (!sample.exists) {
          if (sample.role === 'admin') {
            const response = await invite(harness, await signIn(harness, ADMIN_USER), { target: { role: 'member' } });
            await assertFirstAccountRequired(response.clone());
            assert.match(String(((await json(response))['error'] as { message: string }).message), /ask the master-key holder to create the first Owner account/);
          }
          assert.equal(harness.runtime.service.model().revision, revision);
          assert.deepEqual(await harness.plane.identity.liveInvites(), []);
          assert.equal(harness.runtime.service.model().identity.users.size, 1);
        }
      } finally {
        await harness.close();
      }
    });
  }

  async function removeOwner(harness: AccessHarness): Promise<void> {
    const removed = await harness.request(`/control/v1/users/${ADMIN_USER}/role-assignments`, { method: 'PUT', headers: await masterPage(harness), body: JSON.stringify({ assignments: [{ role: 'admin' }] }) });
    assert.equal(removed.status, 200, await removed.clone().text());
  }

  it('refuses regeneration and password acceptance of old links without revoking or consuming them, and permits recovery and revocation', async () => {
    const harness = await accessHarness();
    try {
      const master = await masterPage(harness);
      const created = await json(await invite(harness, master, { target: { role: 'member' } }));
      const another = await json(await invite(harness, bearer(MASTER_TOKEN), { target: { role: 'member' } }));
      const token = tokenOf(created['url']);
      await removeOwner(harness);
      const revision = harness.runtime.service.model().revision;
      const original = await harness.plane.identity.readInvite(String(created['id']));
      for (const headers of [bearer(MASTER_TOKEN), master]) {
        const refused = await harness.request(`/control/v1/invites/${String(created['id'])}/regenerate`, { method: 'POST', headers, body: '{}' });
        await assertFirstAccountRequired(refused);
        const issue = await invite(harness, headers, { target: { role: 'member' } });
        await assertFirstAccountRequired(issue);
      }
      const refused = await accept(harness, token, { email: 'late@example.test' });
      await assertFirstAccountRequired(refused);
      assert.equal(refused.headers.has('set-cookie'), false);
      assert.equal(harness.runtime.service.model().revision, revision);
      assert.deepEqual(await harness.plane.identity.readInvite(String(created['id'])), original);
      assert.equal((await inspect(harness, token)).status, 200);
      const revoked = await harness.request(`/control/v1/invites/${String(another['id'])}`, { method: 'DELETE', headers: master });
      assert.equal(revoked.status, 200, await revoked.clone().text());
      assert.equal(await errorCode(await inspect(harness, tokenOf(another['url']))), 'invite_revoked');
      const bootstrap = await harness.request('/control/v1/profile', { method: 'POST', headers: master, body: JSON.stringify({ displayName: 'Recovered Owner', email: 'recovered@example.test', password: GOOD_PASSWORD }) });
      assert.equal(bootstrap.status, 201, await bootstrap.clone().text());
      assert.equal((await accept(harness, token, { email: 'late@example.test' })).status, 201);
      const late = [...harness.runtime.service.model().identity.users.values()].find((user) => user.email === 'late@example.test')!;
      assert.deepEqual(harness.runtime.service.model().identity.assignments.get(late.id)?.map((assignment) => assignment.role), ['member']);
    } finally {
      await harness.close();
    }
  });

  for (const operation of ['create', 'regenerate', 'accept'] as const) {
    it(`refuses ${operation} when another replica removes the Owner after the invitation was planned`, async () => {
      const harness = await accessHarness();
      const replica = await accessReplica(harness);
      try {
        const original = await json(await invite(harness, bearer(MASTER_TOKEN), { target: { role: 'member' } }));
        const token = tokenOf(original['url']);
        const hold = holdNextCommit(harness);
        const pending = operation === 'create'
          ? invite(harness, bearer(MASTER_TOKEN), { target: { role: 'member' } })
          : operation === 'regenerate'
            ? harness.request(`/control/v1/invites/${String(original['id'])}/regenerate`, { method: 'POST', headers: bearer(MASTER_TOKEN), body: '{}' })
            : accept(harness, token, { email: 'racing@example.test' });
        await hold.planned;
        try {
          await removeOwner(replica);
        } finally {
          hold.release();
        }
        const response = await pending;
        await assertFirstAccountRequired(response);
        assert.equal(response.headers.has('set-cookie'), false);
        assert.equal(harness.runtime.service.model().revision, replica.runtime.service.model().revision);
        assert.equal((await harness.plane.identity.readInvite(String(original['id'])))?.status, 'pending');
        assert.deepEqual((await harness.plane.identity.liveInvites()).map((entry) => entry.id), [original['id']]);
        assert.equal([...harness.runtime.service.model().identity.users.values()].some((user) => user.email === 'racing@example.test'), false);
      } finally {
        await replica.close();
        await harness.close();
      }
    });
  }
});

describe('invites', () => {
  let harness: AccessHarness;
  beforeAll(async () => {
    harness = await accessHarness();
  });
  afterAll(async () => {
    await harness.close();
  });

  it('issues a copy link shown once, which the invitee inspects and accepts exactly once', async () => {
    const admin = await signIn(harness, ADMIN_USER);
    const created = await invite(harness, admin, { target: { role: 'member' } });
    assert.equal(created.status, 201, await created.clone().text());
    assert.equal(created.headers.get('cache-control'), 'no-store');
    const body = await json(created);
    assert.match(String(body['url']), /^http:\/\/gateway\.test\/#invite=tokedex_iv_/);
    const token = tokenOf(body['url']);
    // The link's secret never comes back.
    const listed = await harness.request('/control/v1/invites', { headers: admin });
    assert.equal((await listed.text()).includes(token), false);

    const inspected = await json(await inspect(harness, token));
    assert.equal(inspected['targetLabel'], 'Member');
    assert.equal(inspected['inviter'], 'Ada');
    assert.equal(inspected['emailLocked'], false);

    const missingEmail = await accept(harness, token);
    assert.equal(missingEmail.status, 400, 'an unbound invite needs an address typed in');
    const accepted = await accept(harness, token, { email: 'sam@example.test' });
    assert.equal(accepted.status, 201, await accepted.clone().text());
    const page = await pageOf(accepted);
    const me = await json(await harness.request('/control/v1/me', { headers: page }));
    const userId = String(me['id']);
    const user = harness.runtime.service.model().identity.users.get(userId);
    assert.equal(user?.emailVerified, false, 'holding a link proves no mailbox');
    assert.deepEqual(harness.runtime.service.model().identity.assignments.get(userId)?.map((assignment) => [assignment.role, assignment.source]), [['member', 'invite']]);

    const again = await accept(harness, token, { email: 'sam2@example.test' });
    assert.equal(again.status, 410);
    assert.equal(await errorCode(again), 'invite_revoked');
    const journal = JSON.stringify(await harness.journal());
    assert.equal(journal.includes(token), false);
    assert.equal(journal.includes('sam@example.test'), false);
  });

  it('refuses a weak password on accepting, saying why, and leaves the link usable', async () => {
    const admin = await signIn(harness, ADMIN_USER);
    const token = tokenOf((await json(await invite(harness, admin, { target: { role: 'member' } })))['url']);
    const weak = await accept(harness, token, { email: 'weak-first@example.test', password: 'password1234' });
    assert.equal(weak.status, 400);
    const refusal = ((await weak.json()) as { error: { code: string; message: string; param: string } }).error;
    assert.equal(refusal.code, 'weak_password');
    assert.equal(refusal.param, 'password');
    assert.match(refusal.message, /^that password is one of the first that attackers try\./);
    assert.equal((await accept(harness, token, { email: 'weak-first@example.test' })).status, 201, 'the refusal did not use the link up');
  });

  it('refuses to invite an address someone already holds, to the inviter, before any link exists', async () => {
    const admin = await signIn(harness, ADMIN_USER);
    const first = tokenOf((await json(await invite(harness, admin, { target: { role: 'member' } })))['url']);
    const accepted = await accept(harness, first, { email: 'already-here@example.test' });
    assert.equal(accepted.status, 201);
    const userId = (await json(await harness.request('/control/v1/me', { headers: await pageOf(accepted) })))['id'];
    for (const email of ['already-here@example.test', 'Already-Here@Example.test']) {
      const again = await invite(harness, admin, { target: { role: 'member' }, email, methods: { password: true, providers: [] } });
      assert.equal(again.status, 409, email);
      const refusal = ((await again.json()) as { error: { code: string; param: string; userId: string } }).error;
      assert.deepEqual([refusal.code, refusal.param, refusal.userId], ['email_taken', 'email', userId], 'the authorised inviter can open the existing person’s access');
    }
    assert.equal((await invite(harness, admin, { target: { role: 'member' }, email: 'someone-new@example.test' })).status, 201);
  });

  it('verifies the secret before saying anything about the invite', async () => {
    const admin = await signIn(harness, ADMIN_USER);
    const token = tokenOf((await json(await invite(harness, admin, { target: { role: 'member' } })))['url']);
    const forged = `${token.slice(0, -10)}AAAAAAAAAA`;
    const unknown = token.replace(/tokedex_iv_[0-9A-Z]{26}/, 'tokedex_iv_01J9ZX00000000000000000000');
    const replies = new Set<string>();
    for (const candidate of [forged, unknown, 'not-a-token', `${token}x`]) {
      const response = await inspect(harness, candidate);
      assert.equal(response.status, 404, candidate);
      replies.add(await response.text());
    }
    assert.equal(replies.size, 1, [...replies].join('\n'));
    assert.match([...replies][0]!, /invalid_link/);
  });

  it('answers a malformed link as it answers a wrong one, on every route that reads one', async () => {
    const admin = await signIn(harness, ADMIN_USER);
    const token = tokenOf((await json(await invite(harness, admin, { target: { role: 'member' } })))['url']);
    const bodies: Readonly<Record<string, (candidate: string) => Record<string, unknown>>> = {
      '/auth/v1/invites/inspect': (candidate) => ({ token: candidate }),
      '/auth/v1/invites/accept': (candidate) => ({ token: candidate, displayName: 'Sam Rivera', password: GOOD_PASSWORD, email: 'malformed@example.test' }),
      '/auth/v1/reset/inspect': (candidate) => ({ token: candidate }),
      '/auth/v1/reset/complete': (candidate) => ({ token: candidate, password: GOOD_PASSWORD }),
    };
    const replies = new Set<string>();
    for (const [path, body] of Object.entries(bodies)) {
      // Each is a token no verifier can be computed for, or a forged one to compare against.
      for (const candidate of ['', 'a b', 'a,b', 'tokedex_iv_é', 'tokedex_rs_é', 'x'.repeat(300), `${token.slice(0, -10)}AAAAAAAAAA`]) {
        const response = await harness.request(path, { method: 'POST', headers: JSON_POST, body: JSON.stringify(body(candidate)) });
        assert.equal(response.status, 404, `${path} ${JSON.stringify(candidate)}`);
        replies.add(await response.text());
      }
    }
    assert.equal(replies.size, 1, [...replies].join('\n'));
    assert.match([...replies][0]!, /invalid_link/);
    assert.equal((await inspect(harness, token)).status, 200, 'the real link still works');
  });



  it('invite-admin-grade-step-up: an admin-grade invite needs a fresh session, one address and at most 24 hours', async () => {
    const stale = await signIn(harness, ADMIN_USER, harness.now - STEP_UP_WINDOW_MS - 1);
    const refused = await invite(harness, stale, { target: { role: 'admin' }, email: 'new-admin@example.test' });
    assert.equal(refused.status, 403);
    assert.equal(await errorCode(refused), 'reauthentication_required');
    // A stale session still invites what is not admin-grade.
    assert.equal((await invite(harness, stale, { target: { role: 'member' } })).status, 201);

    const fresh = await signIn(harness, ADMIN_USER);
    const unbound = await invite(harness, fresh, { target: { role: 'admin' } });
    assert.equal(unbound.status, 400);
    assert.equal((await json(unbound) as { error: { param: string } }).error.param, 'email');
    const long = await invite(harness, fresh, { target: { role: 'admin' }, email: 'new-admin@example.test', expiresInHours: 48 });
    assert.equal(long.status, 400);
    const ok = await invite(harness, fresh, { target: { role: 'admin' }, email: 'new-admin@example.test' });
    assert.equal(ok.status, 201, await ok.clone().text());
    const body = await json(ok);
    assert.equal(body['adminGrade'], true);
    assert.ok(Date.parse(String(body['expiresAt'])) - harness.now <= 24 * 3_600_000);

    // A key, however broad, never issues an admin-grade invite: that would
    // outlive the key's revocation as an account.
    const { token } = await mintManagementKey(harness, [{ permissions: ['invites.create', 'users.read', 'inference_keys.read', 'inference_keys.manage', 'management_keys.read', 'management_keys.manage', 'usage.read', 'spend.read', 'budgets.read', 'playground.use'], scope: {} }], { kind: 'none', userId: null, workspaceId: null });
    const byKey = await invite(harness, bearer(token), { target: { role: 'admin' }, email: 'via-key@example.test' });
    assert.equal(byKey.status, 403);
    assert.equal(await errorCode(byKey), 'session_required');
  });

  it('invite-regenerate-subset: regenerating is a new invite by whoever regenerates, held to their grants', async () => {
    const master = await masterPage(harness);
    const original = await json(await invite(harness, master, { target: { role: 'member' } }));
    const oldToken = tokenOf(original['url']);
    // A key that may invite, but holds nothing a member is given.
    const narrow = await mintManagementKey(harness, [{ permissions: ['invites.create', 'users.read'], scope: {} }], { kind: 'none', userId: null, workspaceId: null });
    const refused = await harness.request(`/control/v1/invites/${String(original['id'])}/regenerate`, { method: 'POST', headers: bearer(narrow.token), body: '{}' });
    assert.equal(refused.status, 403);
    assert.equal(await errorCode(refused), 'grant_not_permitted');
    assert.equal((await inspect(harness, oldToken)).status, 200, 'a refused regenerate leaves the invite alone');

    // One that holds them regenerates: the new invite is its own, and the old link dies.
    const able = await mintManagementKey(harness, [{ permissions: ['invites.create', 'users.read', 'inference_keys.read', 'inference_keys.manage', 'management_keys.read', 'management_keys.manage', 'usage.read', 'spend.read', 'budgets.read', 'playground.use'], scope: {} }], { kind: 'none', userId: null, workspaceId: null });
    const regenerated = await harness.request(`/control/v1/invites/${String(original['id'])}/regenerate`, { method: 'POST', headers: bearer(able.token), body: '{}' });
    assert.equal(regenerated.status, 201, await regenerated.clone().text());
    const body = await json(regenerated);
    assert.notEqual(body['id'], original['id']);
    assert.deepEqual(body['createdBy'], { kind: 'management_key', id: able.keyId });
    assert.equal(await errorCode(await inspect(harness, oldToken)), 'invite_revoked');
    assert.equal((await inspect(harness, tokenOf(body['url']))).status, 200);
  });


  it('dies with its inviter\'s authority: a disabled person\'s, and a disabled or revoked key\'s, invites cannot be accepted', async () => {
    const master = await masterPage(harness);
    const refused = async (token: string, why: string): Promise<void> => {
      const response = await accept(harness, token);
      assert.equal(response.status, 410, why);
      assert.equal(await errorCode(response), 'invite_revoked', why);
    };

    // Mo is made an administrator, invites, and is disabled with the role still held.
    const promoted = await harness.request(`/control/v1/users/${MEMBER_USER}/role-assignments`, { method: 'PUT', headers: master, body: JSON.stringify({ assignments: [{ role: 'admin' }] }) });
    assert.equal(promoted.status, 200, await promoted.clone().text());
    const byPerson = tokenOf((await json(await invite(harness, await signIn(harness, MEMBER_USER), { target: { role: 'member' }, email: 'from-disabled@example.test' })))['url']);
    assert.equal((await harness.request(`/control/v1/users/${MEMBER_USER}/disable`, { method: 'POST', headers: master, body: '{}' })).status, 200);
    await refused(byPerson, 'a disabled person');

    // Keys stay in the snapshot when disabled, so the key's own standing is what refuses.
    const grants = [{ permissions: ['invites.create', 'users.read', 'inference_keys.read', 'inference_keys.manage', 'management_keys.read', 'management_keys.manage', 'usage.read', 'spend.read', 'budgets.read', 'playground.use'], scope: {} }] as const;
    for (const end of ['disable', 'revoke'] as const) {
      const key = await mintManagementKey(harness, grants, { kind: 'none', userId: null, workspaceId: null });
      const created = await invite(harness, bearer(key.token), { target: { role: 'member' }, email: `from-${end}d-key@example.test` });
      assert.equal(created.status, 201, await created.clone().text());
      const token = tokenOf((await json(created))['url']);
      assert.equal((await inspect(harness, token)).status, 200);
      const ended = await harness.request(`/control/v1/management-keys/${key.keyId}/${end}`, { method: 'POST', headers: bearer(MASTER_TOKEN), body: '{}' });
      assert.equal(ended.status, 200, await ended.clone().text());
      await refused(token, `a ${end}d key`);
    }
  });

  it('lets a scoped administrator invite only into its own workspace, and see only those invites', async () => {
    const master = await masterPage(harness);
    const put = await harness.request(`/control/v1/users/${OTHER_MEMBER}/role-assignments`, { method: 'PUT', headers: master, body: JSON.stringify({ assignments: [{ role: 'workspace_admin', scope: { workspaceId: PROJECT_WORKSPACE } }] }) });
    assert.equal(put.status, 200, await put.clone().text());
    const scoped = await signIn(harness, OTHER_MEMBER);
    const viewer = await invite(harness, scoped, { target: { workspaceId: PROJECT_WORKSPACE, role: 'viewer' }, email: 'reader@example.test' });
    assert.equal(viewer.status, 201, await viewer.clone().text());
    const member = await invite(harness, scoped, { target: { role: 'member' } });
    assert.equal(member.status, 403);
    const listed = (await json(await harness.request('/control/v1/invites', { headers: scoped })))['data'] as { id: string; targetLabel: string }[];
    assert.deepEqual(listed.map((entry) => entry.targetLabel), ['Viewer of Project']);
    const targets = (await json(await harness.request('/control/v1/invites/targets', { headers: scoped })))['data'] as { label: string }[];
    assert.deepEqual(targets.map((target) => target.label), ['Admin of Project', 'Developer of Project', 'Viewer of Project'], 'a workspace admin reaches its own workspace\'s roles, and no org role');
    // Whether an address has an account is the directory's to say, and a workspace admin does not read it: not told here either.
    const hidden = await invite(harness, scoped, { target: { workspaceId: PROJECT_WORKSPACE, role: 'viewer' }, email: 'ada@example.test' });
    assert.equal(hidden.status, 201);
    assert.equal((await hidden.text()).includes(ADMIN_USER), false, 'the scoped inviter is given no existing user id');
    const known = await invite(harness, await signIn(harness, ADMIN_USER), { target: { workspaceId: PROJECT_WORKSPACE, role: 'viewer' }, email: 'ada@example.test' });
    assert.equal(known.status, 409, 'an inviter who reads everyone is');
    assert.equal(((await json(known))['error'] as { userId: string }).userId, ADMIN_USER);
    // The master key as a bearer still manages invites, and never needs a session for a member.
    assert.equal((await invite(harness, bearer(MASTER_TOKEN), { target: { role: 'member' } })).status, 201);
    // Narrowed to a workspace, the list leaves out invites to an org role and to other workspaces.
    const admin = await signIn(harness, ADMIN_USER);
    const inProject = (await json(await harness.request(`/control/v1/invites?workspaceId=${PROJECT_WORKSPACE}`, { headers: admin })))['data'] as { targetLabel: string }[];
    assert.ok(inProject.length > 0 && inProject.every((entry) => entry.targetLabel.endsWith('of Project')), JSON.stringify(inProject));
    const inDefault = (await json(await harness.request('/control/v1/invites?workspaceId=ws_default', { headers: admin })))['data'] as unknown[];
    assert.deepEqual(inDefault, []);
  });
});

describe('invites into a role that ends', () => {
  const HOUR_MS = 3_600_000;
  let harness: AccessHarness;
  beforeAll(async () => {
    harness = await accessHarness();
  });
  afterAll(async () => {
    await harness.close();
  });

  const developerUntil = (ends: number) => ({ workspaceId: PROJECT_WORKSPACE, role: 'developer', accessEndsAt: new Date(ends).toISOString() });
  const listedStatus = async (inviteId: unknown): Promise<unknown> =>
    ((await json(await harness.request('/control/v1/invites', { headers: await signIn(harness, ADMIN_USER) })))['data'] as Record<string, unknown>[]).find((entry) => entry['id'] === inviteId)?.['status'];

  it('expires when the first role it hands out ends, so past that end it is dead like any expired link', async () => {
    const admin = await signIn(harness, ADMIN_USER);
    const ends = harness.now + HOUR_MS;
    const created = await json(await invite(harness, admin, { target: developerUntil(ends) }));
    assert.equal(Date.parse(String(created['expiresAt'])), ends, 'the role\'s end, not the 72 hour default');
    // A role that ends after the link's own lifetime leaves it alone, as does one with no end.
    const later = await json(await invite(harness, admin, { target: developerUntil(harness.now + 100 * HOUR_MS), expiresInHours: 2 }));
    assert.equal(Date.parse(String(later['expiresAt'])), harness.now + 2 * HOUR_MS);
    const lasting = await json(await invite(harness, admin, { target: { role: 'member' } }));
    assert.equal(Date.parse(String(lasting['expiresAt'])), harness.now + 72 * HOUR_MS);

    const start = harness.now;
    try {
      // At the very end the link is expired, not a live invite whose accept the assignment rule refuses.
      harness.now = ends;
      const atTheEnd = await accept(harness, tokenOf(created['url']), { email: 'cam@example.test' });
      assert.deepEqual([atTheEnd.status, await errorCode(atTheEnd)], [410, 'link_expired']);
      harness.now = ends + HOUR_MS;
      const inspected = await inspect(harness, tokenOf(created['url']));
      assert.deepEqual([inspected.status, await errorCode(inspected)], [410, 'link_expired']);
      assert.equal(await listedStatus(created['id']), 'expired');
      assert.equal([...harness.runtime.service.model().identity.users.values()].some((user) => user.email === 'cam@example.test'), false);
    } finally {
      harness.now = start;
    }
  });

  it('regenerates within the role\'s end too, and the role still ends on time', async () => {
    const ends = harness.now + 5 * HOUR_MS;
    const created = await json(await invite(harness, await signIn(harness, ADMIN_USER), { target: developerUntil(ends), expiresInHours: 1 }));
    assert.equal(Date.parse(String(created['expiresAt'])), harness.now + HOUR_MS);
    const start = harness.now;
    try {
      // The link lapses with three hours of the role left; regenerated with the default 72 hours, it lives only those three.
      harness.now = start + 2 * HOUR_MS;
      const regenerated = await harness.request(`/control/v1/invites/${String(created['id'])}/regenerate`, { method: 'POST', headers: await signIn(harness, ADMIN_USER), body: '{}' });
      assert.equal(regenerated.status, 201, await regenerated.clone().text());
      const body = await json(regenerated);
      assert.equal(Date.parse(String(body['expiresAt'])), ends);
      const accepted = await accept(harness, tokenOf(body['url']), { email: 'dee@example.test' });
      assert.equal(accepted.status, 201, await accepted.clone().text());
      const dee = [...harness.runtime.service.model().identity.users.values()].find((user) => user.email === 'dee@example.test')!;
      assert.deepEqual((harness.runtime.service.model().identity.assignments.get(dee.id) ?? []).map((assignment) => [assignment.role, assignment.expiresAt]), [['workspace_developer', ends]]);
    } finally {
      harness.now = start;
    }
  });
});

describe('the live invites', () => {
  let harness: AccessHarness;
  beforeAll(async () => {
    harness = await accessHarness();
  });
  afterAll(async () => {
    await harness.close();
  });

  const LIFETIME_MS = INVITE_MAX_TTL_HOURS * 3_600_000;

  it('sorts an invite after the floor of every time it can be live at, and before the floor of every later one', () => {
    const at = Date.UTC(2026, 9, 15, 12);
    assert.ok(generateKeyId(at).startsWith(keyIdTimePrefix(at)), 'a key id begins with the time it was minted');
    const { inviteId } = mintInviteToken(at);
    assert.ok(inviteId > liveInviteFloor(at), 'read as soon as it is made');
    assert.ok(inviteId > liveInviteFloor(at + LIFETIME_MS), 'and while it can still be live');
    assert.ok(inviteId < liveInviteFloor(at + LIFETIME_MS + 1), 'and passed over once it cannot');
    assert.equal(liveInviteFloor(0), `inv_${keyIdTimePrefix(0)}`, 'a clock earlier than the longest life reads from the first id');
  });

  it('reads only the invites made within the longest life, however many were sent before', async (t) => {
    const old = await json(await invite(harness, await signIn(harness, ADMIN_USER), { target: { role: 'member' }, expiresInHours: INVITE_MAX_TTL_HOURS }));
    const lapsed = await json(await invite(harness, await signIn(harness, ADMIN_USER), { target: { role: 'member' }, expiresInHours: 1 }));
    harness.now += LIFETIME_MS + 60_000;
    const live = await json(await invite(harness, await signIn(harness, ADMIN_USER), { target: { role: 'member' } }));
    // Both earlier ones are still pending in the store: nothing moves an expired invite out of it.
    for (const entry of [old, lapsed]) assert.equal((await harness.store.getEntity('identity', 'invite', String(entry['id'])))?.status, 'pending');

    // node:test restored a case's `t.mock` replacements when the case ended.
    onTestFinished(() => { vi.restoreAllMocks(); });
    const reads = vi.spyOn(harness.runtime.service.store, 'listEntities');
    const invites = await harness.plane.identity.liveInvites();
    assert.deepEqual(invites.map((entry) => entry.id), [live['id']]);
    const floor = liveInviteFloor(harness.now);
    const queries = reads.mock.calls.map((call) => call[2] as { readonly afterId?: string; readonly status?: string });
    assert.ok(queries.length > 0 && queries.every((query) => query.status === 'pending' && query.afterId !== undefined && query.afterId >= floor), JSON.stringify(queries));
    assert.ok(String(old['id']) < floor && String(lapsed['id']) < floor, 'so neither earlier invite is read at all');
  });
});
