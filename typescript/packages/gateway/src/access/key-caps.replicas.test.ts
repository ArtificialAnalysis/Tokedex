// The hard key caps hold across replicas sharing one Postgres store: a
// person's personal access tokens (PRINCIPAL_CAPS.personalTokensPerUser), a
// developer's own inference keys (DEVELOPER_MAX_KEYS), an org administrator's
// own inference keys (PRINCIPAL_CAPS.inferenceKeysPerUser) and one session's
// playground keys (PRINCIPAL_CAPS.playgroundKeysPerSession). Each is a count
// a plan takes over its replica's snapshot, so it holds only because the
// commit lands on the store revision that count was taken at. The first three
// refuse at the cap; a playground mint at the cap revokes the session's oldest
// key instead, and still never leaves more than the cap live.
//
// The composed replicas are `openReplica`'s (replicas.fixtures.ts): two that
// follow the store, and one that never does, so it plans every write on a
// snapshot older than the others' commits.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { sql } from 'kysely';
import { createPostgresDatabase, type PostgresDatabase } from '@tokedex/adapter-postgres';
import type { AccessStore } from '@tokedex/ports';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { accessStoresOf, createBackendsFromEnv, type Backends } from '../runtime/backends.js';
import { startStandaloneServer, type StandaloneServer } from '../runtime/standalone.js';
import { testEnv } from '../test-env.fixtures.js';
import { PRINCIPAL_CAPS, countHolderKeys, isPlaygroundKey, type AccessKeyRecord, type KeyOwner } from './contract/index.js';
import {
  ADMIN_USER,
  DEFAULT_WORKSPACE_ID,
  MEMBER_USER,
  accessModels,
  OTHER_MEMBER,
  issueSession,
  personalOwner,
  seedIdentity,
  sessionHeaders,
  userSubject,
} from './control-plane.fixtures.js';
import { playgroundSessionTag } from './playground-keys.js';
import { keyRecordFromStored } from './records.js';
import { DATABASE_URL, openPostgresSchema, openReplica, post, postgresStores, type Body, type Replica } from './replicas.fixtures.js';
import type { AccessStores } from './runtime.js';
import { openSqliteAccessStore } from './store/sqlite-access-store.js';
import { openSqliteSpendAlertStore } from './store/sqlite-spend-alert-store.js';
import { openSqliteSpendStore } from './store/sqlite-spend-store.js';
import { DEVELOPER_MAX_KEYS } from './workspaces/roles.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';

const installed = defaultTestAuthority();
const { model: MODEL } = accessModels(installed);

const personal = (userId: `usr_${string}`): KeyOwner => ({ kind: 'personal', userId, workspaceId: null });

/** Every key the store holds, as the gateway reads it. */
async function storedKeys(store: AccessStore): Promise<readonly AccessKeyRecord[]> {
  return (await store.load({ namespaces: ['access'] })).keys.map(keyRecordFromStored);
}

interface CapCase {
  readonly label: string;
  readonly cap: number;
  readonly path: string;
  readonly user: `usr_${string}`;
  readonly body: (index: number) => Body;
  /** How many keys the cap counts, in the store. */
  held(store: AccessStore, sessionTag: string): Promise<number>;
}

const CASES: readonly CapCase[] = [
  {
    label: `personal access tokens (${PRINCIPAL_CAPS.personalTokensPerUser})`,
    cap: PRINCIPAL_CAPS.personalTokensPerUser,
    path: '/control/v1/management-keys',
    user: MEMBER_USER,
    body: (index) => ({ name: `pat-${index}`, personal: true, expiresIn: '7d', grants: [{ permissions: ['usage.read'], scope: { workspaceIds: [DEFAULT_WORKSPACE_ID], self: true } }] }),
    held: async (store) => countHolderKeys(await storedKeys(store), { keyId: '', type: 'management', owner: personal(MEMBER_USER) }, Date.now()),
  },
  {
    label: `a developer's own inference keys (${DEVELOPER_MAX_KEYS})`,
    cap: DEVELOPER_MAX_KEYS,
    path: '/control/v1/inference-keys',
    user: OTHER_MEMBER,
    body: (index) => ({ name: `dev-${index}`, allowedModels: null, owner: personalOwner(OTHER_MEMBER) }),
    held: async (store) => countHolderKeys(await storedKeys(store), { keyId: '', type: 'inference', owner: personal(OTHER_MEMBER) }, Date.now()),
  },
  {
    label: `an org administrator's own inference keys (${PRINCIPAL_CAPS.inferenceKeysPerUser})`,
    cap: PRINCIPAL_CAPS.inferenceKeysPerUser,
    path: '/control/v1/inference-keys',
    user: ADMIN_USER,
    body: (index) => ({ name: `admin-${index}`, allowedModels: null, owner: personalOwner(ADMIN_USER) }),
    held: async (store) => countHolderKeys(await storedKeys(store), { keyId: '', type: 'inference', owner: personal(ADMIN_USER) }, Date.now()),
  },
];

const PLAYGROUND_CAP = PRINCIPAL_CAPS.playgroundKeysPerSession;

/** A session's playground keys in the store, oldest first. */
async function playgroundKeys(store: AccessStore, sessionTag: string): Promise<readonly AccessKeyRecord[]> {
  return (await storedKeys(store))
    .filter((record) => isPlaygroundKey(record) && record.tags.includes(sessionTag))
    .sort((left, right) => left.createdAt - right.createdAt || (left.keyId < right.keyId ? -1 : 1));
}

async function livePlaygroundKeys(store: AccessStore, sessionTag: string): Promise<number> {
  return (await playgroundKeys(store, sessionTag)).filter((record) => record.status === 'active' && (record.expiresAt === null || record.expiresAt > Date.now())).length;
}

function mintPlayground(replica: Replica, headers: Record<string, string>) {
  return post(replica, headers, '/control/v1/playground-keys', { workspaceId: 'ws_default', allowedModels: [MODEL] });
}

/** A user's real cookie session, issued through one replica into the shared store. */
async function sessionOf(replica: Replica, userId: `usr_${string}`): Promise<{ readonly headers: Record<string, string>; readonly tag: string }> {
  const issued = await issueSession(replica.plane, userSubject(replica.plane, userId), 'password');
  return { headers: sessionHeaders(issued), tag: playgroundSessionTag(issued.sessionId) };
}

async function fill(replica: Replica, capCase: CapCase, headers: Record<string, string>, count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    const created = await post(replica, headers, capCase.path, capCase.body(index));
    assert.equal(created.status, 201, `fill ${index}: ${JSON.stringify(created.body)}`);
  }
}

function refusedAtCap(reply: { readonly status: number; readonly body: Body }): boolean {
  const error = reply.body['error'] as Body | undefined;
  return reply.status === 403 && error?.['code'] === 'permission_denied' && /at most/.test(String(error['message']));
}

describe('key caps across replicas sharing one Postgres store', () => {
  let schema: string;
  let admin: PostgresDatabase;
  let store: AccessStore;
  const databases: PostgresDatabase[] = [];
  let replicaA: Replica;
  let replicaB: Replica;
  /** Never follows the store, so each of its writes is planned on a snapshot the others' commits have passed. */
  let behind: Replica;

  beforeAll(async () => {
    ({ schema, admin } = await openPostgresSchema('aa_key_caps'));
    const storesA = postgresStores(schema, databases);
    store = storesA.store;
    await seedIdentity(store);
    replicaA = await openReplica(storesA, true, { installed });
    replicaB = await openReplica(postgresStores(schema, databases), true, { installed });
    behind = await openReplica(postgresStores(schema, databases), false, { installed });
  });

  afterAll(async () => {
    await replicaA?.close();
    await replicaB?.close();
    await behind?.close();
    for (const database of databases) await database.close();
    await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(admin.db);
    await admin.close();
  });

  for (const capCase of CASES) {
    it(`holds ${capCase.label} against two replicas minting at once, and against one behind the store`, async () => {
      const { headers, tag } = await sessionOf(replicaA, capCase.user);
      await fill(replicaA, capCase, headers, capCase.cap - 1);
      await replicaB.poll();

      const raced = await Promise.all([
        post(replicaA, headers, capCase.path, capCase.body(capCase.cap)),
        post(replicaB, headers, capCase.path, capCase.body(capCase.cap + 1)),
      ]);
      assert.deepEqual(raced.map((reply) => reply.status).sort(), [201, 403], JSON.stringify(raced.map((reply) => reply.body)));
      assert.ok(raced.some(refusedAtCap), 'the loser is refused at the cap');

      // Its snapshot holds none of these keys, so only the store can refuse it.
      const late = await post(behind, headers, capCase.path, capCase.body(capCase.cap + 2));
      assert.ok(refusedAtCap(late), `${late.status} ${JSON.stringify(late.body)}`);
      assert.equal(await capCase.held(store, tag), capCase.cap);
    });
  }

  it(`keeps one session's playground keys at ${PLAYGROUND_CAP} against two replicas minting at once, and against one behind the store`, async () => {
    const { headers, tag } = await sessionOf(replicaA, MEMBER_USER);
    for (let index = 0; index < PLAYGROUND_CAP; index += 1) assert.equal((await mintPlayground(replicaA, headers)).status, 201);
    await replicaB.poll();
    const raced = await Promise.all([mintPlayground(replicaA, headers), mintPlayground(replicaB, headers)]);
    assert.deepEqual(raced.map((reply) => reply.status), [201, 201], JSON.stringify(raced.map((reply) => reply.body)));
    // Its snapshot holds none of these keys, so only the store's revision
    // check sends it back to plan over the keys the others minted.
    assert.equal((await mintPlayground(behind, headers)).status, 201);
    assert.equal(await livePlaygroundKeys(store, tag), PLAYGROUND_CAP);
  });

  it('holds a burst of playground keys from an empty session to the cap, not the cap per replica', async () => {
    const { headers, tag } = await sessionOf(replicaA, MEMBER_USER);
    const burst = await Promise.all([replicaA, replicaB, behind].flatMap((replica) => Array.from({ length: PLAYGROUND_CAP }, () => mintPlayground(replica, headers))));
    assert.ok(burst.every((reply) => reply.status === 201), JSON.stringify(burst.filter((reply) => reply.status !== 201).map((reply) => reply.body)));
    assert.equal(await livePlaygroundKeys(store, tag), PLAYGROUND_CAP);
  });
});

describe('key caps on one embedded store', () => {
  let dir: string;
  let stores: AccessStores;
  let replica: Replica;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aa-key-caps-sqlite-'));
    const path = join(dir, 'access.sqlite');
    stores = { store: await openSqliteAccessStore({ path }), spend: await openSqliteSpendStore({ path }), alerts: await openSqliteSpendAlertStore({ path }) };
    await seedIdentity(stores.store);
    replica = await openReplica(stores, false, { installed });
  });

  afterAll(async () => {
    await replica?.close();
    await stores?.alerts.close();
    await stores?.spend.close();
    await stores?.store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  for (const capCase of CASES) {
    it(`holds ${capCase.label} when two creations arrive together at the last free place`, async () => {
      const { headers, tag } = await sessionOf(replica, capCase.user);
      await fill(replica, capCase, headers, capCase.cap - 1);
      const raced = await Promise.all([post(replica, headers, capCase.path, capCase.body(capCase.cap)), post(replica, headers, capCase.path, capCase.body(capCase.cap + 1))]);
      assert.deepEqual(raced.map((reply) => reply.status).sort(), [201, 403]);
      assert.equal(await capCase.held(stores.store, tag), capCase.cap);
    });
  }

  it(`revokes a session's oldest playground key to mint past ${PLAYGROUND_CAP}`, async () => {
    const { headers, tag } = await sessionOf(replica, MEMBER_USER);
    for (let index = 0; index < PLAYGROUND_CAP; index += 1) assert.equal((await mintPlayground(replica, headers)).status, 201);
    const oldest = (await playgroundKeys(stores.store, tag))[0]!;
    const next = await mintPlayground(replica, headers);
    assert.equal(next.status, 201, JSON.stringify(next.body));
    const keys = await playgroundKeys(stores.store, tag);
    const replaced = keys.find((record) => record.keyId === oldest.keyId)!;
    assert.deepEqual([replaced.status, replaced.revokedReason], ['revoked', 'policy'], 'the oldest made room, revoked by the system');
    assert.equal(await livePlaygroundKeys(stores.store, tag), PLAYGROUND_CAP);
    assert.ok(keys.some((record) => record.keyId === next.body['id'] && record.status === 'active'), 'the new key is live');
  });

});

// The production composition: standalone servers, each over its own
// `createBackendsFromEnv` in database mode (one schema), on random ports, with
// the default access poll. The master key offers secretless keys to one
// person, which only PRINCIPAL_CAPS.inferenceKeysPerUser holds.
describe('key caps across standalone servers over Postgres', () => {
  const schema = `aa_key_caps_${randomBytes(6).toString('hex')}`;
  const root = mkdtempSync(join(tmpdir(), 'aa-key-caps-standalone-'));
  const masterToken = 'key-caps-master';
  const env = testEnv({
    OPENAI_API_KEY: 'sk-test',
    TOKEDEX_DATABASE_URL: DATABASE_URL ?? '',
    TOKEDEX_DATABASE_SCHEMA: schema,
    TOKEDEX_FINGERPRINT_KEY: 'f'.repeat(64),
    TOKEDEX_KEK_DIR: join(root, 'kek'),
    TOKEDEX_OBSERVABILITY: '0',
  });
  const cap = PRINCIPAL_CAPS.inferenceKeysPerUser;
  const opened: Backends[] = [];
  const servers: StandaloneServer[] = [];
  let store: AccessStore;

  beforeAll(async () => {
    for (let index = 0; index < 3; index += 1) opened.push(await createBackendsFromEnv(env, { warn: () => undefined, installed }));
    const first = opened[0]!;
    assert.equal(first.contract.configPollIntervalMs, 2_000, 'the default replication poll');
    await first.configStore.write(initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(masterToken, env) } } }, installed));
    store = (await accessStoresOf(first)).store;
    await seedIdentity(store);
    for (const backends of opened) {
      servers.push(await startStandaloneServer({
        store: backends.configStore,
        baseEnv: env,
        custody: testCredentialCustody(),
        compiled: installed,
        userManagement: await accessStoresOf(backends),
        backends,
        dataPlane: { warn: () => undefined, logger: () => undefined },
      }));
    }
  });

  afterAll(async () => {
    for (const server of servers) await server.close();
    for (const backends of opened) await backends.close();
    const admin = createPostgresDatabase({ url: DATABASE_URL!, schema: 'public', poolMax: 1 });
    await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(admin.db);
    await admin.close();
    rmSync(root, { recursive: true, force: true });
  });

  const offer = async (server: StandaloneServer, userId: `usr_${string}`, name: string): Promise<number> => {
    const response = await fetch(`http://127.0.0.1:${server.port}/control/v1/inference-keys`, {
      method: 'POST',
      headers: { authorization: `Bearer ${masterToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name, allowedModels: null, owner: personalOwner(userId), secretless: true }),
    });
    await response.text();
    return response.status;
  };
  const held = async (userId: `usr_${string}`) => countHolderKeys(await storedKeys(store), { keyId: '', type: 'inference', owner: personal(userId) }, Date.now());
  const fillFor = async (userId: `usr_${string}`) => {
    for (let index = 0; index < cap - 1; index += 1) assert.equal(await offer(servers[0]!, userId, `fill-${index}`), 201);
  };


  it('lands only the first of three mints made one after another across the servers within one poll interval', async () => {
    await fillFor(MEMBER_USER);
    const statuses: number[] = [];
    for (const [index, server] of servers.entries()) statuses.push(await offer(server, MEMBER_USER, `next-${index}`));
    assert.deepEqual(statuses, [201, 403, 403]);
    assert.equal(await held(MEMBER_USER), cap);
  });
});
