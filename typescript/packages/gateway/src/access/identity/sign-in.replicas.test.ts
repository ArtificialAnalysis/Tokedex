// A sign-in on a replica that has not yet read another replica's change to
// the person is bound to them as the store holds them where it can be: a
// single sign-on reads the store once its provider has proved the identity,
// and again in the commit that synchronises their roles; a password sign-in
// reads it once the password has matched, and again in the commit that
// upgrades its hash. So a sign-out everywhere or a reset made on another
// replica since this one's last poll does not refuse a sign-in it would let
// in there, nor leave its session dead at the next poll, and a reset still
// refuses the password it replaced.
//
// Two replicas over one Postgres schema, composed by `openReplica`
// (replicas.fixtures.ts). Both follow the store, and read it only when the
// test asks or a request makes them.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll as after, beforeAll as before, describe, it, vi, onTestFinished } from 'vitest';
import { sql } from 'kysely';
import type { PostgresDatabase } from '@tokedex/adapter-postgres';
import { ADMIN_USER, MEMBER_USER, PLANE_ENV, seedIdentity, signIn } from '../control-plane.fixtures.js';
import { openPostgresSchema, openReplica, postgresStores, type Replica } from '../replicas.fixtures.js';
import { JSON_POST, json } from './identity.fixtures.js';
import { startMockIdp, type MockIdentity, type MockIdp } from './oidc/mock-idp.fixtures.js';
import { defaultTestAuthority } from '../../compiled/installed-authority.fixtures.js';

const installed = defaultTestAuthority();

const MO = 'mo@example.test';
const FIRST_PASSWORD = 'the first password mo chose';
const RESET_PASSWORD = 'the password a reset set elsewhere';

function hopTarget(html: string): string {
  const match = /content="0;url=([^"]*)"/.exec(html);
  return (match?.[1] ?? '').replace(/&#(\d+);/g, (_all, code: string) => String.fromCharCode(Number(code)));
}

function sessionCookie(response: Response): string | undefined {
  return response.headers.getSetCookie().find((value) => value.startsWith('tokedex_s_'))?.split(';')[0];
}

/** A single sign-on through `replica` as `identity`: where the hop page sends the browser, and the session cookie set. */
async function ssoRoundTrip(replica: Replica, idp: MockIdp, identity: MockIdentity): Promise<{ readonly target: string; readonly session: string | undefined }> {
  const started = await replica.request('/auth/v1/oidc/mock/start', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ intent: 'login' }) });
  assert.equal(started.status, 200, await started.clone().text());
  const transaction = started.headers.get('set-cookie')!.split(';')[0]!;
  const redirect = new URL(idp.authorize(String((await json(started))['authorizeUrl']), identity));
  const response = await replica.request(`${redirect.pathname}${redirect.search}`, { headers: { cookie: transaction } });
  return { target: hopTarget(await response.text()), session: sessionCookie(response) };
}

function passwordLogin(replica: Replica, password: string): Promise<Response> {
  return replica.request('/auth/v1/password/login', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ email: MO, password }) });
}

async function meStatus(replica: Replica, cookie: string): Promise<number> {
  return (await replica.request('/control/v1/me', { headers: { cookie } })).status;
}

/** Mo's password as the last reset set it. */
let moPassword = FIRST_PASSWORD;

/** Reset Mo's password on `replica`, as an administrator there would. */
async function resetMo(replica: Replica, password: string): Promise<void> {
  const issued = await replica.request(`/control/v1/users/${MEMBER_USER}/password-reset`, { method: 'POST', headers: await signIn(replica, ADMIN_USER), body: '{}' });
  assert.equal(issued.status, 201, await issued.clone().text());
  const url = String((await json(issued))['url']);
  const token = url.slice(url.indexOf('#reset=') + '#reset='.length);
  const done = await replica.request('/auth/v1/reset/complete', { method: 'POST', headers: JSON_POST, body: JSON.stringify({ token, password }) });
  assert.equal(done.status, 200, await done.clone().text());
  moPassword = password;
}

async function signOutEverywhere(replica: Replica, userId: string): Promise<void> {
  const ended = await replica.request(`/control/v1/users/${userId}/sessions`, { method: 'DELETE', headers: await signIn(replica, ADMIN_USER) });
  assert.equal(ended.status, 200, await ended.clone().text());
}

function epochOn(replica: Replica, userId: string): number {
  return replica.runtime.service.model().identity.users.get(userId as typeof MEMBER_USER)!.authEpoch;
}

describe('a sign-in on a replica a poll behind a change to the person', () => {
  let schema: string;
  let admin: PostgresDatabase;
  const databases: PostgresDatabase[] = [];
  let idp: MockIdp;
  let dir: string;
  let replicaA: Replica;
  let replicaB: Replica;

  before(async () => {
    idp = await startMockIdp();
    dir = mkdtempSync(join(tmpdir(), 'aa-sign-in-replicas-'));
    const providers = join(dir, 'providers.json');
    writeFileSync(providers, JSON.stringify({
      providers: [{
        id: 'mock',
        displayName: 'Mock IdP',
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecretEnv: 'TOKEDEX_OIDC_MOCK_SECRET',
        allowInsecureHttp: true,
        jit: true,
        allowedEmailDomains: ['northwind.test'],
        roleMapping: { sync: 'on_login', allowSuperRole: true, orgRoles: { owner: ['admins'], member: ['devs'] } },
      }],
    }));
    const planeEnv = { ...PLANE_ENV, TOKEDEX_OIDC_PROVIDERS_FILE: providers, TOKEDEX_OIDC_MOCK_SECRET: idp.clientSecret };
    ({ schema, admin } = await openPostgresSchema('aa_sign_in_lag'));
    const storesA = postgresStores(schema, databases);
    await seedIdentity(storesA.store);
    replicaA = await openReplica(storesA, true, { planeEnv, installed });
    replicaB = await openReplica(postgresStores(schema, databases), true, { planeEnv, installed });
    await resetMo(replicaA, FIRST_PASSWORD);
  });

  after(async () => {
    await replicaA?.close();
    await replicaB?.close();
    for (const database of databases) await database.close();
    await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(admin.db);
    await admin.close();
    await idp.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('signs a linked person in through single sign-on after another replica signed them out everywhere', async () => {
    const identity: MockIdentity = { sub: 'lagging-sso', email: 'lagging@northwind.test', groups: ['devs'] };
    assert.ok((await ssoRoundTrip(replicaB, idp, identity)).session !== undefined);
    await replicaA.poll();
    const userId = [...replicaA.runtime.service.model().identity.users.values()].find((user) => user.email === identity.email)!.id;
    await signOutEverywhere(replicaA, userId);
    assert.equal(epochOn(replicaB, userId) + 1, epochOn(replicaA, userId), 'B has not read the sign-out');

    const trip = await ssoRoundTrip(replicaB, idp, identity);
    assert.equal(trip.target, '/');
    assert.ok(trip.session !== undefined);
    assert.equal(await meStatus(replicaB, trip.session), 200);
    assert.equal(await meStatus(replicaA, trip.session), 200, 'bound to the epoch the sign-out wrote');
  });

  for (const rehash of [true, false]) {
    for (const [what, change] of [
      ['signed Mo out everywhere', () => signOutEverywhere(replicaA, MEMBER_USER)],
      ['reset Mo\'s password', () => resetMo(replicaA, rehash ? RESET_PASSWORD : `${RESET_PASSWORD} once more`)],
    ] as const) {
      it(`signs Mo in by password${rehash ? ', upgrading its hash,' : ''} after another replica ${what}`, async (t) => {
        await replicaB.poll();
        const before = epochOn(replicaB, MEMBER_USER);
        const replaced = moPassword;
        await change();
        assert.equal(epochOn(replicaB, MEMBER_USER), before, 'B has not read the change');
        // A hash made under an older pepper or parameters, upgraded by this sign-in.
        // node:test restored a case's `t.mock` replacements when the case ended.
        onTestFinished(() => { vi.restoreAllMocks(); });
        if (rehash) vi.spyOn(replicaB.plane.identity.hasher, 'needsRehash').mockImplementation(() => true);

        const reply = await passwordLogin(replicaB, moPassword);
        assert.equal(reply.status, 200, await reply.clone().text());
        const cookie = sessionCookie(reply)!;
        assert.equal(await meStatus(replicaB, cookie), 200);
        assert.equal(await meStatus(replicaA, cookie), 200, 'bound to the epoch the change wrote');
        await replicaB.poll();
        assert.equal(await meStatus(replicaB, cookie), 200, 'still signed in once B has read the change');
        if (replaced !== moPassword) assert.equal((await passwordLogin(replicaB, replaced)).status, 401, 'the reset password replaced the one before');
      });
    }
  }
});
