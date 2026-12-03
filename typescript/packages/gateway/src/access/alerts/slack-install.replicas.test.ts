// Add to Slack across two replicas over one Postgres schema, composed by
// `openReplica` (replicas.fixtures.ts) on an https public URL. Both follow
// the store, read it only when the test asks or a request makes them, seal
// with one key, and redeem codes at one mocked slack.com. The Slack app
// connected on one is the other's once it has read the store; a round trip
// started on one finishes, or is cancelled, on the other, through the shared
// ephemeral store, and is used once whichever replica asks; and a person
// whose role another replica removed is refused at the gate.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { sql } from 'kysely';
import type { PostgresDatabase } from '@tokedex/adapter-postgres';
import { ADMIN_USER, PLANE_ENV, assignmentEntity, issueSession, seedIdentity, sessionHeaders, userEntity, userSubject } from '../control-plane.fixtures.js';
import { openPostgresSchema, openReplica, postgresStores, type Body, type Replica } from '../replicas.fixtures.js';
import { slackHookUrl, slackJsonReply, slackOauthAccess, startSlackApiMock, startSlackMock, type SlackMock } from './alerts.fixtures.js';

const HTTPS = 'https://gateway.test';
const HTTPS_ENV = { ...PLANE_ENV, TOKEDEX_PUBLIC_URL: HTTPS };
const ORG_ADMIN: `usr_${string}` = 'usr_01J9ZX0000000000000000ADM2';
const CLIENT_ID = '1234567890.9876543210';
const CODE = 'canary-code.replicas';

interface Reply {
  readonly status: number;
  readonly body: Body;
  readonly headers: Headers;
}

async function call(replica: Replica, method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Reply> {
  const response = await replica.request(`/control/v1${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, HTTPS);
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Body), headers: response.headers };
}

describe('Add to Slack across replicas sharing a Postgres store', () => {
  let schema: string;
  let admin: PostgresDatabase;
  const databases: PostgresDatabase[] = [];
  let api: SlackMock;
  let hooks: SlackMock;
  let replicaA: Replica;
  let replicaB: Replica;
  /** A page at the public URL, signed in as `userId` through replica A; a session reaches every replica. */
  let page: (userId: `usr_${string}`) => Promise<Record<string, string>>;

  beforeAll(async () => {
    ({ schema, admin } = await openPostgresSchema('aa_slack_install'));
    api = startSlackApiMock();
    hooks = startSlackMock();
    const alerts = { slackApiDispatcher: api.dispatcher, slackDispatcher: hooks.dispatcher };
    const storesA = postgresStores(schema, databases);
    await seedIdentity(storesA.store);
    await storesA.store.commit(randomUUID(), [
      { op: 'put_entity', entity: userEntity(ORG_ADMIN, 'Ari'), expectedRevision: null },
      { op: 'put_entity', entity: assignmentEntity('rol_01J9ZX0000000000000000RA11', ORG_ADMIN, 'admin'), expectedRevision: null },
    ]);
    replicaA = await openReplica(storesA, true, { planeEnv: HTTPS_ENV, alerts });
    replicaB = await openReplica(postgresStores(schema, databases), true, { planeEnv: HTTPS_ENV, alerts });
    page = async (userId) => sessionHeaders(await issueSession(replicaA.plane, userSubject(replicaA.plane, userId), 'password'), HTTPS);
  });

  afterAll(async () => {
    await replicaA?.close();
    await replicaB?.close();
    for (const database of databases) await database.close();
    await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(admin.db);
    await admin.close();
    await api?.close();
    await hooks?.close();
  });

  async function start(replica: Replica, headers: Record<string, string>): Promise<{ readonly state: string; readonly completionKey: string }> {
    const reply = await call(replica, 'POST', '/alert-slack/installs', headers, {});
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    return { state: String(reply.body['state']), completionKey: String(reply.body['completionKey']) };
  }

  const complete = (replica: Replica, headers: Record<string, string>, started: { readonly state: string; readonly completionKey: string }) =>
    call(replica, 'POST', '/alert-slack/installs/complete', headers, { ...started, code: CODE });

  it('serves on one replica the Slack app another connected, once it has read the store', async () => {
    const owner = await page(ADMIN_USER);
    const connected = await call(replicaA, 'PUT', '/alert-slack/app', owner, { clientId: CLIENT_ID, clientSecret: 'canaryReplicaSecret3c4d5e' });
    assert.equal(connected.status, 200, JSON.stringify(connected.body));
    await replicaB.poll();
    const settings = await call(replicaB, 'GET', '/alert-settings', owner);
    const slack = settings.body['slack'] as Body;
    assert.deepEqual([slack['install'], (slack['app'] as Body)['clientId']], [{ available: true }, CLIENT_ID]);
  });

  it('finishes on one replica a round trip another started, and uses it once whichever asks', async () => {
    const owner = await page(ADMIN_USER);
    api.respond = () => slackJsonReply(slackOauthAccess(slackHookUrl('canaryAcrossReplicas')));
    const started = await start(replicaA, owner);
    const finished = await complete(replicaB, owner, started);
    assert.equal(finished.status, 201, JSON.stringify(finished.body));
    await replicaA.poll();
    assert.ok(replicaA.runtime.service.model().limitsRecords.alertChannels.some((channel) => channel.channelId === finished.body['id']));
    assert.deepEqual([(await complete(replicaA, owner, started)).status, (await complete(replicaB, owner, started)).status], [410, 410]);

    // Two replicas finishing the same round trip at once: one exchange, one channel.
    const raced = await start(replicaB, owner);
    const exchanged = api.received.length;
    const replies = await Promise.all([complete(replicaA, owner, raced), complete(replicaB, owner, raced)]);
    assert.deepEqual(replies.map((reply) => reply.status).sort(), [201, 410], JSON.stringify(replies.map((reply) => reply.body)));
    assert.equal(api.received.length, exchanged + 1);
  });

  it('refuses on one replica a round trip cancelled on another', async () => {
    const owner = await page(ADMIN_USER);
    const started = await start(replicaA, owner);
    const exchanged = api.received.length;
    assert.equal((await call(replicaB, 'POST', '/alert-slack/installs/cancel', owner, started)).status, 204);
    assert.equal((await complete(replicaA, owner, started)).status, 410);
    assert.equal(api.received.length, exchanged);
  });

  it('sends one test when two replicas race on the same Slack connection', async () => {
    const owner = await page(ADMIN_USER);
    const created = await call(replicaA, 'POST', '/alert-channels', owner, { kind: 'slack', name: 'Ops', url: slackHookUrl('canaryTestAcrossReplicas') });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    await replicaB.poll();
    const path = `/alert-channels/${String(created.body['id'])}/test`;
    const before = hooks.received.length;
    const replies = await Promise.all([call(replicaA, 'POST', path, owner), call(replicaB, 'POST', path, owner)]);
    assert.deepEqual(replies.map((reply) => reply.status).sort(), [200, 429], JSON.stringify(replies.map((reply) => reply.body)));
    const throttled = replies.find((reply) => reply.status === 429)!;
    const retry = Number(throttled.headers.get('retry-after'));
    assert.ok(retry > 0 && retry <= 30);
    assert.equal((throttled.body['error'] as Body)['code'], 'test_send_throttled');
    assert.equal(hooks.received.length, before + 1);
  });

  it('refuses at the gate a person whose alert administration another replica removed between start and complete', async () => {
    const owner = await page(ADMIN_USER);
    const ari = await page(ORG_ADMIN);
    const started = await start(replicaA, ari);
    await replicaB.poll();
    const demoted = await call(replicaA, 'PUT', `/users/${ORG_ADMIN}/role-assignments`, owner, { assignments: [{ role: 'member' }] });
    assert.equal(demoted.status, 200, JSON.stringify(demoted.body));
    const exchanged = api.received.length;
    const refused = await complete(replicaB, ari, started);
    assert.deepEqual([refused.status, (refused.body['error'] as Body)['code']], [403, 'permission_denied']);
    assert.equal(api.received.length, exchanged);
  });
});
