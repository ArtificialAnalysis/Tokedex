// A reviewed change applies only to the store it was reviewed on, whichever
// replica applies it: a pause or an archive acknowledged before another
// replica added a key to the workspace is refused with 409 review_stale and
// writes nothing, and a replica that has not seen an archive mints no key
// into the archived workspace and gives nobody a role there.
//
// Standalone gateways over one Postgres schema, each through the production
// composition root (`createBackendsFromEnv` + `startStandaloneServer`), every
// step over HTTP. A and B follow the store, polling only when the test or the
// gate asks (`manualPolls`). `behind` never follows it, so it
// reviews and plans on a snapshot older than the others' commits, which is
// what a replica between two polls does, made deterministic: only the
// commit's revision precondition can refuse what it applies.

import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { sql } from 'kysely';
import { createPostgresDatabase } from '@tokedex/adapter-postgres';
import type { AccessStore } from '@tokedex/ports';
import { computeMasterKeyVerifier } from '../../auth/master-key.js';
import { initializeAdminState } from '../../compiled/admin-lifecycle.js';
import { testCredentialCustody } from '../../control-plane/credential-custody.fixtures.js';
import { accessStoresOf, createBackendsFromEnv, type Backends } from '../../runtime/backends.js';
import { startStandaloneServer, type StandaloneServer } from '../../runtime/standalone.js';
import { testEnv } from '../../test-env.fixtures.js';
import { userEntity } from '../control-plane.fixtures.js';
import { defaultTestAuthority } from '../../compiled/installed-authority.fixtures.js';

const DATABASE_URL = process.env.TOKEDEX_TEST_DATABASE_URL;
const MASTER = 'pause-review-replicas-master';

type Body = Record<string, unknown>;
interface Reply {
  readonly status: number;
  readonly body: Body;
}

describe('reviewed changes across replicas sharing one Postgres store', () => {
  const schema = `aa_pause_review_${randomBytes(6).toString('hex')}`;
  const root = mkdtempSync(join(tmpdir(), 'aa-pause-review-'));
  const env = testEnv({
    OPENAI_API_KEY: 'sk-test',
    TOKEDEX_DATABASE_URL: DATABASE_URL ?? '',
    TOKEDEX_DATABASE_SCHEMA: schema,
    TOKEDEX_FINGERPRINT_KEY: 'f'.repeat(64),
    TOKEDEX_KEK_DIR: join(root, 'kek'),
    TOKEDEX_OBSERVABILITY: '0',
  });
  const opened: Backends[] = [];
  const servers: StandaloneServer[] = [];
  let replicaA: StandaloneServer;
  let replicaB: StandaloneServer;
  let behind: StandaloneServer;
  let store: AccessStore;

  const open = async (follows: boolean): Promise<StandaloneServer> => {
    const backends = await createBackendsFromEnv(env, { installed: defaultTestAuthority(), warn: () => undefined });
    opened.push(backends);
    const composed = { ...backends, contract: { ...backends.contract, configShared: follows } };
    const server = await startStandaloneServer({
      store: composed.configStore,
      baseEnv: env,
      custody: testCredentialCustody(),
      compiled: defaultTestAuthority(),
      userManagement: await accessStoresOf(backends),
      backends: composed,
      manualPolls: true,
      dataPlane: { warn: () => undefined, logger: () => undefined },
    });
    servers.push(server);
    return server;
  };

  beforeAll(async () => {
    const first = await createBackendsFromEnv(env, { installed: defaultTestAuthority(), warn: () => undefined });
    opened.push(first);
    await first.configStore.write(initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, env) } } }, defaultTestAuthority()));
    store = (await accessStoresOf(first)).store;
    replicaA = await open(true);
    replicaB = await open(true);
    behind = await open(false);
  });

  afterAll(async () => {
    for (const server of servers) await server.close();
    for (const backends of opened) await backends.close();
    const admin = createPostgresDatabase({ url: DATABASE_URL!, schema: 'public', poolMax: 1 });
    await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(admin.db);
    await admin.close();
    rmSync(root, { recursive: true, force: true });
  });

  const call = async (replica: StandaloneServer, method: string, path: string, body?: unknown, token = MASTER): Promise<Reply> => {
    const response = await fetch(`http://127.0.0.1:${replica.port}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text === '' ? {} : JSON.parse(text)) as Body };
  };

  const ok = async (replica: StandaloneServer, method: string, path: string, body?: unknown): Promise<Body> => {
    const reply = await call(replica, method, path, body);
    assert.ok([200, 201].includes(reply.status), `${method} ${path}: ${reply.status} ${JSON.stringify(reply.body)}`);
    return reply.body;
  };

  const errorOf = (reply: Reply): Body | undefined => reply.body['error'] as Body | undefined;
  const createWorkspace = async (name: string): Promise<string> => String((await ok(replicaA, 'POST', '/control/v1/workspaces', { name, purpose: 'project' }))['id']);
  const mintIn = async (replica: StandaloneServer, workspaceId: string, name: string): Promise<string> =>
    String((await ok(replica, 'POST', '/control/v1/inference-keys', { name, owner: { kind: 'service', workspaceId }, allowedModels: null }))['id']);
  const suspendedIds = (review: unknown): string[] => (((review as Body | undefined)?.['keysSuspended'] as Body[] | undefined) ?? []).map((entry) => String(entry['keyId'])).sort();
  const reviewOf = async (replica: StandaloneServer, path: string, body: Body): Promise<Body> => (await ok(replica, 'POST', `${path}?dryRun=true`, body))['review'] as Body;
  const workspaceStatus = async (workspaceId: string): Promise<unknown> => (await store.getEntity('workspaces', 'workspace', workspaceId))?.body['status'];
  /** A replica's model brought to the store as it is now, as a poll would. */
  const sync = async (replica: StandaloneServer): Promise<void> => {
    const { service } = replica.userManagement;
    await service.serialiser.run(() => service.refreshUnserialized());
  };

  it('control, one replica: a key added after the review makes the acknowledgement stale', async () => {
    const workspaceId = await createWorkspace('Solo');
    const k1 = await mintIn(replicaA, workspaceId, 'solo-app');
    const path = `/control/v1/workspaces/${workspaceId}/pause`;
    const reviewed = await reviewOf(replicaA, path, { reason: 'incident' });
    const k2 = await mintIn(replicaA, workspaceId, 'solo-late');
    const applied = await call(replicaA, 'POST', path, { reason: 'incident', acknowledge: reviewed['digest'] });
    assert.deepEqual(suspendedIds(reviewed), [k1]);
    assert.deepEqual([applied.status, errorOf(applied)?.['code']], [409, 'review_stale']);
    assert.deepEqual(suspendedIds(errorOf(applied)?.['review']), [k1, k2].sort(), 'the refreshed review names the late key');
  });

  it('refuses a pause acknowledged on one replica after another added a key to the workspace', async () => {
    const workspaceId = await createWorkspace('Initech');
    const k1 = await mintIn(replicaA, workspaceId, 'initech-app');
    await sync(replicaB);
    const path = `/control/v1/workspaces/${workspaceId}/pause`;
    const reviewed = await reviewOf(replicaA, path, { reason: 'incident' });
    const k2 = await mintIn(replicaB, workspaceId, 'initech-late');
    const applied = await call(replicaA, 'POST', path, { reason: 'incident', acknowledge: reviewed['digest'] });
    assert.deepEqual(suspendedIds(reviewed), [k1]);
    assert.deepEqual([applied.status, errorOf(applied)?.['code']], [409, 'review_stale']);
    assert.deepEqual(suspendedIds(errorOf(applied)?.['review']), [k1, k2].sort());
    assert.equal(await workspaceStatus(workspaceId), 'active', 'nothing was written');
  });

  it('judges a write on a replica that has not polled against the store, once it knows who is asking', async () => {
    await sync(replicaB);
    const polled = replicaB.userManagement.service.model().revision;
    await createWorkspace('Hooli');
    const piedPiper = { name: 'Pied Piper', purpose: 'project' };
    // A caller it cannot identify makes it read nothing.
    assert.equal((await call(replicaB, 'POST', '/control/v1/workspaces', piedPiper, 'not-the-master-key')).status, 401);
    assert.equal(replicaB.userManagement.service.model().revision, polled);
    // A change that needs no acknowledgement is not refused as stale for the write it had not seen.
    assert.equal((await call(replicaB, 'POST', '/control/v1/workspaces', piedPiper)).status, 201);
  });

  it('refuses a pause a replica behind the store reviewed and acknowledged, once its commit finds the key it never saw', async () => {
    const workspaceId = await createWorkspace('Globex');
    const k1 = await mintIn(replicaA, workspaceId, 'globex-app');
    await sync(behind);
    const path = `/control/v1/workspaces/${workspaceId}/pause`;
    const reviewed = await reviewOf(behind, path, { reason: 'incident' });
    await sync(replicaB);
    const k2 = await mintIn(replicaB, workspaceId, 'globex-late');
    // Its own review still matches the acknowledgement: only the store knows of the late key.
    const applied = await call(behind, 'POST', path, { reason: 'incident', acknowledge: reviewed['digest'] });
    assert.deepEqual(suspendedIds(reviewed), [k1]);
    assert.deepEqual([applied.status, errorOf(applied)?.['code']], [409, 'review_stale']);
    assert.deepEqual(suspendedIds(errorOf(applied)?.['review']), [k1, k2].sort());
    assert.equal(await workspaceStatus(workspaceId), 'active', 'nothing was written');
  });

  it('refuses an archive reviewed as empty once another replica added a key and an admin key to the workspace', async () => {
    const workspaceId = await createWorkspace('Shortlived');
    await sync(behind);
    const path = `/control/v1/workspaces/${workspaceId}/archive`;
    const reviewed = await reviewOf(behind, path, {});
    await sync(replicaB);
    const inference = await mintIn(replicaB, workspaceId, 'shortlived-app');
    const admin = await ok(replicaB, 'POST', '/control/v1/management-keys', { name: 'ops', grants: [{ permissions: ['workspaces.read'], scope: { workspaceIds: [workspaceId] } }], owner: { kind: 'service', userId: null, workspaceId } });
    const applied = await call(behind, 'POST', path, { acknowledge: reviewed['digest'] });
    assert.deepEqual([applied.status, errorOf(applied)?.['code']], [409, 'review_stale']);
    assert.equal(await workspaceStatus(workspaceId), 'active', 'nothing was written');
    assert.equal((await store.getKey(inference))?.status, 'active');
    assert.equal((await store.getKey(String(admin['id'])))?.status, 'active');
    // The admin key still reads the workspace it was minted in.
    assert.equal((await call(replicaB, 'GET', `/control/v1/workspaces/${workspaceId}`, undefined, String(admin['token']))).status, 200);
  });


  it('gives no role in a workspace another replica archived, on a replica that has not seen the archive', async () => {
    const workspaceId = await createWorkspace('Atrium');
    const userId = 'usr_01J9ZX0000000000000000REMY';
    await store.commit(randomUUID(), [{ op: 'put_entity', entity: userEntity(userId, 'Remy'), expectedRevision: null }]);
    await sync(behind);
    await sync(replicaB);
    const path = `/control/v1/workspaces/${workspaceId}/archive`;
    const reviewed = await reviewOf(replicaA, path, {});
    assert.equal((await call(replicaA, 'POST', path, { acknowledge: reviewed['digest'] })).status, 200);
    const assign = async (replica: StandaloneServer) => {
      const reply = await call(replica, 'PUT', `/control/v1/users/${userId}/role-assignments`, { assignments: [{ role: 'workspace_viewer', scope: { workspaceId } }] });
      return [reply.status, errorOf(reply)?.['code']];
    };
    // Its plan sees the workspace open, but the commit lands only on the
    // store it was planned on, and planned again there it is refused.
    assert.deepEqual(await assign(behind), [409, 'workspace_archived']);
    assert.deepEqual(await assign(replicaB), [409, 'workspace_archived']);
    const roles = (await store.load({ namespaces: ['identity'] })).entities.filter((entity) => entity.kind === 'role_assignment' && entity.body['userId'] === userId);
    assert.deepEqual(roles, [], 'nothing was written');
  });
});
