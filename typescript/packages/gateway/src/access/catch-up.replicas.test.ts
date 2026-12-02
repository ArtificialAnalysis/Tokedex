// A replica that has not read another replica's latest commit reads the store
// before it acts on a write: who is asking, and what they ask, are judged on
// what the store holds rather than on a snapshot up to a poll old; a write
// that wins its commit is journaled once; a session ended on it takes with it
// the playground keys it minted on another replica; and an SSO sign-in
// chooses between a pending invite and JIT on what the store holds.
//
// Two replicas over one Postgres schema, composed by `openReplica`
// (replicas.fixtures.ts). Both follow the store, and read it only when the
// test asks or a request makes them. B's store can hold a poll after it has
// read the store revision, as a timer poll still running when a request
// arrives would be.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { sql } from 'kysely';
import type { PostgresDatabase } from '@tokedex/adapter-postgres';
import type { AccessStore } from '@tokedex/ports';
import { holdingStore } from './access.fixtures.js';
import { ADMIN_USER, DEFAULT_WORKSPACE_ID, MASTER_TOKEN, MEMBER_USER, accessModels, OTHER_MEMBER, PLANE_ENV, PROJECT_WORKSPACE, bearer, issueSession, seedIdentity, sessionHeaders, userSubject } from './control-plane.fixtures.js';
import { JSON_POST, json } from './identity/identity.fixtures.js';
import { startMockIdp, type MockIdentity, type MockIdp } from './identity/oidc/mock-idp.fixtures.js';
import { REPORT_COMPROMISED_PATH } from './leak-report.js';
import { openPostgresSchema, openReplica, post, postgresStores, type Body, type Replica } from './replicas.fixtures.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';

const installed = defaultTestAuthority();
const { model: MODEL } = accessModels(installed);

const MASTER = bearer(MASTER_TOKEN);
const SERVICE_OWNER = { kind: 'service', workspaceId: DEFAULT_WORKSPACE_ID };
const UNKNOWN_WORKSPACE = 'ws_01J9ZX000000000000000N0NE1';

/** Each event a replica journaled after its first `from`, with the outcome it records. */
async function journaledSince(replica: Replica, from: number): Promise<readonly (string | null)[][]> {
  return (await replica.coordinator.journal!.readAll()).slice(from).map((entry) => {
    const event = entry.record as Record<string, unknown>;
    return [String(event['eventType']), (event['data'] as { outcome?: string }).outcome ?? null];
  });
}

describe('a replica behind a shared Postgres store', () => {
  let schema: string;
  let admin: PostgresDatabase;
  let store: AccessStore;
  const databases: PostgresDatabase[] = [];
  let replicaA: Replica;
  let replicaB: Replica;
  let holding: ReturnType<typeof holdingStore>;

  beforeAll(async () => {
    ({ schema, admin } = await openPostgresSchema('aa_catch_up'));
    const storesA = postgresStores(schema, databases);
    store = storesA.store;
    await seedIdentity(store);
    replicaA = await openReplica(storesA, true, { installed });
    const storesB = postgresStores(schema, databases);
    holding = holdingStore(storesB.store);
    replicaB = await openReplica({ ...storesB, store: holding.store }, true, { installed });
  });

  afterAll(async () => {
    await replicaA?.close();
    await replicaB?.close();
    for (const database of databases) await database.close();
    await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(admin.db);
    await admin.close();
  });

  const named = async (name: string): Promise<boolean> => (await store.load({ namespaces: ['access'] })).keys.some((key) => key.name === name);

  it('refuses a write from a management key another replica revoked, once it has read the revocation', async () => {
    const minted = await post(replicaA, MASTER, '/control/v1/management-keys', { name: 'ops', grants: [{ permissions: ['inference_keys.manage'], scope: {} }] });
    assert.equal(minted.status, 201, JSON.stringify(minted.body));
    const ops = bearer(String(minted.body['token']));
    const mint = (replica: Replica, name: string) => post(replica, ops, '/control/v1/inference-keys', { name, owner: SERVICE_OWNER, allowedModels: null });
    await replicaB.poll();
    assert.equal((await mint(replicaB, 'ops-before')).status, 201);

    const revoked = await post(replicaA, MASTER, `/control/v1/management-keys/${String(minted.body['id'])}/revoke`, {});
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    // B still holds the key as active until it reads the store, which it does before authorizing a write.
    const late = await mint(replicaB, 'ops-after');
    assert.equal(late.status, 401, JSON.stringify(late.body));
    assert.equal((await mint(replicaA, 'ops-after')).status, 401, 'as on the replica that revoked it');
    assert.equal(await named('ops-after'), false);
  });

  it('refuses a write from a management key another replica revoked after this one had judged it', async () => {
    const minted = await post(replicaA, MASTER, '/control/v1/management-keys', { name: 'ops-raced', grants: [{ permissions: ['inference_keys.manage'], scope: {} }] });
    assert.equal(minted.status, 201, JSON.stringify(minted.body));
    const ops = bearer(String(minted.body['token']));
    await replicaB.poll();
    const hold = holding.holdNextRead();
    const minting = post(replicaB, ops, '/control/v1/inference-keys', { name: 'ops-raced-key', owner: SERVICE_OWNER, allowedModels: null });
    // The gate's catch-up has read the store, and comes back once released.
    await hold.read;
    assert.equal((await post(replicaA, MASTER, `/control/v1/management-keys/${String(minted.body['id'])}/revoke`, {})).status, 200);
    hold.release();
    // Judged on what that read said, the key is live; the write's own read
    // finds the revocation, and it is judged again on that.
    const late = await minting;
    assert.equal(late.status, 401, JSON.stringify(late.body));
    assert.equal(await named('ops-raced-key'), false);
  });

  it('refuses a write from a person whose role another replica removed, once it has read the removal', async () => {
    const owner = sessionHeaders(await issueSession(replicaA.plane, userSubject(replicaA.plane, ADMIN_USER), 'password'));
    const roles = (assignments: readonly Body[]) => replicaA.request(`/control/v1/users/${MEMBER_USER}/role-assignments`, { method: 'PUT', headers: owner, body: JSON.stringify({ assignments }) });
    assert.equal((await roles([{ role: 'admin' }])).status, 200);
    const session = sessionHeaders(await issueSession(replicaA.plane, userSubject(replicaA.plane, MEMBER_USER), 'password'));
    // Only the administrator's grants let a workspace be created: nothing in its plan asks again.
    const create = (name: string) => post(replicaB, session, '/control/v1/workspaces', { name, purpose: 'project' });
    await replicaB.poll();
    assert.equal((await create('Admin before')).status, 201);

    assert.equal((await roles([{ role: 'member' }])).status, 200);
    const late = await create('Admin after');
    assert.equal(late.status, 403, JSON.stringify(late.body));
    const workspaces = (await store.load({ namespaces: ['workspaces'] })).entities.map((entity) => entity.body['name']);
    assert.equal(workspaces.includes('Admin after'), false);
  });

  it('refuses a person whose last workspace role another replica removed alike for a workspace that exists and one that does not', async () => {
    const owner = sessionHeaders(await issueSession(replicaA.plane, userSubject(replicaA.plane, ADMIN_USER), 'password'));
    const roles = (assignments: readonly Body[]) => replicaA.request(`/control/v1/users/${MEMBER_USER}/role-assignments`, { method: 'PUT', headers: owner, body: JSON.stringify({ assignments }) });
    assert.equal((await roles([{ role: 'member' }, { role: 'workspace_admin', scope: { workspaceId: DEFAULT_WORKSPACE_ID } }])).status, 200);
    const session = sessionHeaders(await issueSession(replicaA.plane, userSubject(replicaA.plane, MEMBER_USER), 'password'));
    const rules = async (workspaceId: string): Promise<readonly [number, string]> => {
      const response = await replicaB.request(`/control/v1/workspaces/${workspaceId}/rules`, { method: 'PUT', headers: session, body: JSON.stringify({ rules: {} }) });
      return [response.status, await response.text()];
    };
    await replicaB.poll();
    // Admin of Default only: the project workspace is the 404 an unknown one is.
    const hidden = await rules(PROJECT_WORKSPACE);
    assert.equal(hidden[0], 404, hidden[1]);
    assert.deepEqual(await rules(UNKNOWN_WORKSPACE), hidden);

    assert.equal((await roles([{ role: 'member' }])).status, 200);
    // B reads the removal before it judges the first of these, and refuses
    // the person it then finds, who holds the permission nowhere.
    const denied = await rules(PROJECT_WORKSPACE);
    assert.equal(denied[0], 403, denied[1]);
    assert.equal((JSON.parse(denied[1]) as { error: Body }).error['permission'], 'workspace_rules.manage');
    assert.deepEqual(await rules(UNKNOWN_WORKSPACE), denied);
  });

  it('judges a write against a commit made after the poll it was sent during had read the store', async () => {
    await replicaB.poll();
    const hold = holding.holdNextRead();
    const timer = replicaB.poll();
    await hold.read;
    assert.equal((await post(replicaA, MASTER, '/control/v1/workspaces', { name: 'Hooli', purpose: 'project' })).status, 201);
    const creating = post(replicaB, MASTER, '/control/v1/workspaces', { name: 'Pied Piper', purpose: 'project' });
    // Nothing between the request and the gate's catch-up waits on the store
    // for the master key, so by now the gate has asked for one.
    await new Promise((resolve) => setImmediate(resolve));
    hold.release();
    await timer;
    // Reviewed on the running poll's snapshot, it would be refused as stale.
    const created = await creating;
    assert.equal(created.status, 201, JSON.stringify(created.body));
  });

  it('journals a write outside the gate as one change, committed, though another replica committed since its last poll', async () => {
    const leaked = await post(replicaA, MASTER, '/control/v1/inference-keys', { name: 'leaked', owner: SERVICE_OWNER, allowedModels: null });
    assert.equal(leaked.status, 201, JSON.stringify(leaked.body));
    await replicaB.poll();
    assert.equal((await post(replicaA, MASTER, '/control/v1/inference-keys', { name: 'unrelated', owner: SERVICE_OWNER, allowedModels: null })).status, 201);
    const from = (await replicaB.coordinator.journal!.readAll()).length;

    const reported = await replicaB.request(REPORT_COMPROMISED_PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: leaked.body['token'] }) });
    assert.equal(reported.status, 202);
    await replicaB.plane.leakReport.settled();
    assert.equal((await store.getKey(String(leaked.body['id'])))?.status, 'revoked');
    assert.deepEqual(await journaledSince(replicaB, from), [['control.change.requested', null], ['control.change.completed', 'committed']]);
  });

  it('revokes at sign-out the playground keys its session minted on another replica', async () => {
    const session = sessionHeaders(await issueSession(replicaA.plane, userSubject(replicaA.plane, OTHER_MEMBER), 'password'));
    await replicaB.poll();
    const minted = await post(replicaA, session, '/control/v1/playground-keys', { workspaceId: 'ws_default', allowedModels: [MODEL] });
    assert.equal(minted.status, 201, JSON.stringify(minted.body));
    const keyId = String(minted.body['id']);
    assert.equal(replicaB.runtime.service.model().records.has(keyId), false, 'B has not read the key');

    const signedOut = await replicaB.request('/auth/v1/logout', { method: 'POST', headers: session });
    assert.equal(signedOut.status, 204, await signedOut.text());
    const key = await store.getKey(keyId);
    assert.deepEqual([key?.status, key?.revokedReason], ['revoked', 'policy']);
  });
});

// The invite and the workspace it is for were made on A. B has not read them,
// and takes the invite up all the same, rather than making the account JIT
// would: that account would be linked to the identity, and a linked sign-in
// never looks for an invite again, so the invited role would never be given.
// Shown or accepted through its link, the invite is not refused as one into
// an archived workspace either.
describe('invites on a replica that has not read the workspace they are for', () => {
  let schema: string;
  let admin: PostgresDatabase;
  let store: AccessStore;
  const databases: PostgresDatabase[] = [];
  let replicaA: Replica;
  let replicaB: Replica;
  let idp: MockIdp;
  let dir: string;

  beforeAll(async () => {
    idp = await startMockIdp();
    dir = mkdtempSync(join(tmpdir(), 'aa-sso-replicas-'));
    const file = join(dir, 'providers.json');
    writeFileSync(file, JSON.stringify({
      providers: [{
        id: 'mock',
        displayName: 'Mock IdP',
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecretEnv: 'TOKEDEX_OIDC_MOCK_SECRET',
        allowInsecureHttp: true,
        jit: true,
        allowedEmailDomains: ['northwind.test'],
        roleMapping: { orgRoles: { member: ['devs'] } },
      }],
    }));
    const planeEnv = { ...PLANE_ENV, TOKEDEX_OIDC_PROVIDERS_FILE: file, TOKEDEX_OIDC_MOCK_SECRET: idp.clientSecret };
    ({ schema, admin } = await openPostgresSchema('aa_sso_catch_up'));
    const storesA = postgresStores(schema, databases);
    store = storesA.store;
    await seedIdentity(store);
    replicaA = await openReplica(storesA, true, { planeEnv, installed });
    replicaB = await openReplica(postgresStores(schema, databases), true, { planeEnv, installed });
  });

  afterAll(async () => {
    await replicaA?.close();
    await replicaB?.close();
    for (const database of databases) await database.close();
    await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(admin.db);
    await admin.close();
    await idp.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A login round trip through B, as a browser makes it; where its hop page sends the browser. */
  async function signInOnB(identity: MockIdentity): Promise<string> {
    const started = await replicaB.request('/auth/v1/oidc/mock/start', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ intent: 'login' }) });
    assert.equal(started.status, 200, await started.clone().text());
    const cookie = started.headers.get('set-cookie')!.split(';')[0]!;
    const redirect = new URL(idp.authorize(String((await json(started))['authorizeUrl']), identity));
    const hop = await replicaB.request(`${redirect.pathname}${redirect.search}`, { headers: { cookie } });
    return /content="0;url=([^"]*)"/.exec(await hop.text())?.[1] ?? '';
  }

  /** A workspace and a developer invite into it, through the provider unless `methods` says otherwise, made on A. */
  async function invitedOnA(name: string, email: string, methods: Body = { password: false, providers: ['mock'] }): Promise<{ readonly workspaceId: string; readonly inviteId: string; readonly token: string }> {
    const workspace = await post(replicaA, MASTER, '/control/v1/workspaces', { name, purpose: 'project' });
    assert.equal(workspace.status, 201, JSON.stringify(workspace.body));
    const workspaceId = String(workspace.body['id']);
    const invite = await post(replicaA, MASTER, '/control/v1/invites', { email, target: { workspaceId, role: 'developer' }, methods });
    assert.equal(invite.status, 201, JSON.stringify(invite.body));
    assert.equal(replicaB.runtime.service.model().snapshot.workspaces.workspaces.has(workspaceId), false, 'B has not read the workspace');
    const url = String(invite.body['url']);
    return { workspaceId, inviteId: String(invite.body['id']), token: url.slice(url.indexOf('#invite=') + '#invite='.length) };
  }

  /** The person with this address, how they came, and the roles they hold, as the store has them. */
  async function stored(email: string): Promise<{ readonly via: unknown; readonly roles: readonly string[] }> {
    const live = (await store.load({ namespaces: ['identity'] })).entities.filter((entity) => entity.deletedAt === null);
    const user = live.find((entity) => entity.kind === 'user' && entity.body['email'] === email);
    const roles = live.filter((entity) => entity.kind === 'role_assignment' && entity.body['userId'] === user?.id)
      .map((entity) => `${String(entity.body['role'])}@${String((entity.body['scope'] as Body)['workspaceId'] ?? 'org')}/${String(entity.body['source'])}`);
    return { via: user?.body['via'], roles };
  }

  it('takes up an invite into a workspace made on another replica, not JIT\'s roles', async () => {
    const { workspaceId, inviteId } = await invitedOnA('Lab', 'sam@northwind.test');
    assert.equal(await signInOnB({ sub: 'sam-1', email: 'sam@northwind.test', groups: ['devs'] }), '/');
    assert.deepEqual(await stored('sam@northwind.test'), { via: 'invite', roles: [`workspace_developer@${workspaceId}/invite`] });
    assert.equal((await store.getEntity('identity', 'invite', inviteId))?.status, 'accepted');
  });


  it('control: still passes over an invite into a workspace another replica archived', async () => {
    const { workspaceId, inviteId } = await invitedOnA('Attic', 'attic@northwind.test');
    const archive = (query: string, body: Body) => post(replicaA, MASTER, `/control/v1/workspaces/${workspaceId}/archive${query}`, body);
    const preview = await archive('?dryRun=true', {});
    assert.equal((await archive('', { acknowledge: (preview.body['review'] as Body)['digest'] })).status, 200);
    // The archive revoked it. Put back as pending, it is one that escaped the
    // archive, and B, once it reads the archive, passes it over all the same.
    const { recordRevision, ...invite } = (await store.getEntity('identity', 'invite', inviteId))!;
    await store.commit(randomUUID(), [{ op: 'put_entity', entity: { ...invite, status: 'pending' }, expectedRevision: recordRevision }]);
    assert.equal(await signInOnB({ sub: 'attic-1', email: 'attic@northwind.test', groups: ['devs'] }), '/');
    assert.deepEqual(await stored('attic@northwind.test'), { via: 'jit', roles: ['member@org/idp'] });
    assert.equal((await store.getEntity('identity', 'invite', inviteId))?.status, 'pending');
  });
});
