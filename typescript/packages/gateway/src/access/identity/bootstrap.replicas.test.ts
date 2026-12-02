// The first-run "Create your account" (POST /control/v1/profile from a
// master-key session) makes exactly one account holding the super role,
// however many replicas it is sent to: every other attempt answers 409
// accounts_exist. The "no account yet" check is the plan's, over its
// replica's snapshot, and every record a bootstrap writes is new, so it holds
// only because the commit lands on the store revision the check was made at.
//
// Standalone gateways through the production composition root
// (`createBackendsFromEnv` + `startStandaloneServer`), each with its own pool,
// access service, coordinator and session manager, over one schema, driven
// over HTTP. Replicas that follow the store poll only when the test or the
// gate asks (`manualPolls`); `behind` never follows
// it, so it plans on a snapshot older than the others' commits, which is what
// a replica between two polls does, made deterministic.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, it } from 'vitest';
import { computeMasterKeyVerifier } from '../../auth/master-key.js';
import { initializeAdminState } from '../../compiled/admin-lifecycle.js';
import { testCredentialCustody } from '../../control-plane/credential-custody.fixtures.js';
import { accessStoresOf, createBackendsFromEnv, type Backends } from '../../runtime/backends.js';
import { startStandaloneServer, type StandaloneServer } from '../../runtime/standalone.js';
import { testEnv } from '../../test-env.fixtures.js';
import { defaultTestAuthority } from '../../compiled/installed-authority.fixtures.js';

const DATABASE_URL = process.env.TOKEDEX_TEST_DATABASE_URL;
const MASTER = 'bootstrap-replicas-master';
const PASSWORD = 'correct horse staple lantern';
const FATIMA = { displayName: 'Fatima Okafor', email: 'fatima@example.test' };
const SAM = { displayName: 'Sam Rivera', email: 'sam@example.test' };

interface Replica {
  readonly server: StandaloneServer;
  readonly base: string;
}

interface Cluster {
  readonly replicas: readonly Replica[];
  /** Active users, and who holds the super role across the org, as the store has them. */
  owners(): Promise<{ readonly users: readonly string[]; readonly owners: readonly string[] }>;
  close(): Promise<void>;
}

/** One gateway per entry, over one fresh store: Postgres, or an embedded store for a single replica. */
async function launch(replicas: readonly ('follows' | 'behind')[], options: { readonly postgres: boolean }): Promise<Cluster> {
  const schema = `aa_bootstrap_${randomBytes(6).toString('hex')}`;
  const dir = await mkdtemp(join(tmpdir(), 'aa-bootstrap-replicas-'));
  const installed = defaultTestAuthority();
  const env = testEnv({
    ...(options.postgres ? { TOKEDEX_DATABASE_URL: DATABASE_URL ?? '', TOKEDEX_DATABASE_SCHEMA: schema } : {}),
    TOKEDEX_FINGERPRINT_KEY: 'f'.repeat(64),
    TOKEDEX_KEK_DIR: join(dir, 'kek'),
    TOKEDEX_OBSERVABILITY: '0',
  });
  const started: Replica[] = [];
  const opened: Backends[] = [];
  const close = async () => {
    for (const replica of started) await replica.server.close().catch(() => undefined);
    for (const backends of opened) await backends.close().catch(() => undefined);
    if (options.postgres) {
      const { sql } = await import('kysely');
      const { createPostgresDatabase } = await import('@tokedex/adapter-postgres');
      const database = createPostgresDatabase({ url: DATABASE_URL ?? '', schema: 'public' });
      try {
        await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(database.db);
      } finally {
        await database.close();
      }
    }
    await rm(dir, { recursive: true, force: true });
  };
  try {
    for (const [index, kind] of replicas.entries()) {
      // Opened one after another: the first runs the migrations, the rest find them applied.
      const backends = await createBackendsFromEnv(env, { installed: defaultTestAuthority(), warn: () => undefined, ...(options.postgres ? {} : { storePath: join(dir, 'config.json') }) });
      opened.push(backends);
      if (index === 0) {
        await backends.configStore.write(initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, env) } } }, installed));
      }
      const composed = kind === 'behind' ? { ...backends, contract: { ...backends.contract, configShared: false } } : backends;
      const server = await startStandaloneServer({
        store: composed.configStore,
        baseEnv: env,
        compiled: installed,
        custody: testCredentialCustody(),
        userManagement: await accessStoresOf(backends),
        backends: composed,
        manualPolls: true,
        dataPlane: { warn: () => undefined },
      });
      started.push({ server, base: `http://127.0.0.1:${server.port}` });
    }
  } catch (error) {
    await close();
    throw error;
  }
  return {
    replicas: started,
    async owners() {
      const { store } = await accessStoresOf(opened[0]!);
      const live = (await store.load({ namespaces: ['identity'] })).entities.filter((entity) => entity.deletedAt === null);
      const users = live.filter((entity) => entity.kind === 'user' && entity.body['status'] === 'active').map((entity) => String(entity.body['email']));
      const owners = live.filter((entity) => entity.kind === 'role_assignment')
        .map((entity) => entity.body as { userId: string; role: string; scope: Record<string, unknown> })
        .filter((assignment) => assignment.role === 'owner' && Object.keys(assignment.scope).length === 0)
        .map((assignment) => assignment.userId);
      return { users, owners };
    },
    close,
  };
}

/** A browser page on this replica: the master key exchanged for a session, as the sign-in card does. */
async function masterPage(replica: Replica): Promise<Record<string, string>> {
  const response = await fetch(`${replica.base}/auth/v1/session`, {
    method: 'POST',
    headers: { origin: replica.base, 'content-type': 'application/json' },
    body: JSON.stringify({ credential: MASTER }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  const cookie = response.headers.get('set-cookie')!.split(';')[0]!;
  const csrf = String(((await response.json()) as { csrfToken: string }).csrfToken);
  return { cookie, 'x-tokedex-csrf': csrf, 'content-type': 'application/json' };
}

async function createAccount(replica: Replica, page: Record<string, string>, account: { readonly displayName: string; readonly email: string }): Promise<string> {
  const response = await fetch(`${replica.base}/control/v1/profile`, {
    method: 'POST',
    headers: { ...page, origin: replica.base },
    body: JSON.stringify({ ...account, password: PASSWORD }),
  });
  const body = (await response.json()) as { error?: { code: string } };
  return body.error === undefined ? String(response.status) : `${response.status} ${body.error.code}`;
}


describe('first-run bootstrap across replicas sharing one Postgres store', () => {
  const clusters: Cluster[] = [];
  afterAll(async () => {
    for (const cluster of clusters) await cluster.close();
  });

  it('makes one Owner of two operators, each on a different replica, submitting at once', async () => {
    const cluster = await launch(['follows', 'follows'], { postgres: true });
    clusters.push(cluster);
    const [a, b] = cluster.replicas as [Replica, Replica];
    const [pageA, pageB] = [await masterPage(a), await masterPage(b)];
    const results = await Promise.all([createAccount(a, pageA, FATIMA), createAccount(b, pageB, SAM)]);
    assert.deepEqual(results.sort(), ['201', '409 accounts_exist']);
    const held = await cluster.owners();
    assert.deepEqual([held.users.length, held.owners.length], [1, 1]);
  });

  it('refuses a second first account on another replica, whether it follows the store or is behind it', async () => {
    const cluster = await launch(['follows', 'follows', 'behind'], { postgres: true });
    clusters.push(cluster);
    const [a, b, behind] = cluster.replicas as [Replica, Replica, Replica];
    const pages = [await masterPage(a), await masterPage(b), await masterPage(behind)];
    assert.equal(await createAccount(a, pages[0]!, FATIMA), '201');
    assert.equal(await createAccount(b, pages[1]!, SAM), '409 accounts_exist');
    // Its snapshot holds no account, so only the store can refuse it.
    assert.equal(await createAccount(behind, pages[2]!, { displayName: 'Ana Lima', email: 'ana@example.test' }), '409 accounts_exist');
    assert.deepEqual((await cluster.owners()).users, [FATIMA.email]);
  });

  it('makes one account of one master session submitting the same form through two replicas, and it signs in', async () => {
    const cluster = await launch(['follows', 'follows'], { postgres: true });
    clusters.push(cluster);
    const [a, b] = cluster.replicas as [Replica, Replica];
    // One browser tab: its session lives in the shared store, so either replica accepts it.
    const page = await masterPage(a);
    const [won, lost] = (await Promise.all([createAccount(a, page, FATIMA), createAccount(b, page, FATIMA)])).sort();
    assert.equal(won, '201');
    // The other is judged again on the commit that won, and refused for the
    // account it made, or for the session both shared, which the winner's
    // sign-in replaced, when that lands first.
    assert.ok(lost === '409 accounts_exist' || lost === '401 Unauthorized', lost);
    assert.deepEqual((await cluster.owners()).users, [FATIMA.email]);
    const login = await fetch(`${a.base}/auth/v1/password/login`, {
      method: 'POST',
      headers: { origin: a.base, 'content-type': 'application/json' },
      body: JSON.stringify({ email: FATIMA.email, password: PASSWORD }),
    });
    await login.text();
    assert.equal(login.status, 200);
  });
});
