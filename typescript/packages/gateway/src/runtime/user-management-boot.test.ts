// User Management at boot: the standalone runtime over the embedded store and
// over Postgres; one test boots through the composition root to prove the
// stores the backends open are bootable.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll as after, beforeAll as before, describe, it } from 'vitest';
import { GatewayError } from '@tokedex/engine';
import { AccessStoreUnavailableError, createInMemoryAccessStore, createInMemoryAuditJournal, createInMemorySpendAlertStore, createInMemorySpendStore, type AccessStore, type SpendStore, type StoredAccessKey } from '@tokedex/ports';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { runAdminCommand } from '../compiled/admin-command.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import type { InstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import type { ConfigStore } from '../config/store.js';
import { createTestFileStore } from '../config/file-store.fixtures.js';
import type { StoreState } from '../config/store-state.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { INFERENCE_DRAFT, MASTER as MASTER_PRINCIPAL, mintInferenceKey, workspacesComposition, workspacesService } from '../access/access.fixtures.js';
import { parsePepperRing } from '../access/identity/password-pepper.js';
import { createPasswordHasher } from '../access/identity/passwords.js';
import { bootAccessAuthority, closeAccess, type AccessStores } from '../access/runtime.js';
import { openSqliteAccessStore } from '../access/store/sqlite-access-store.js';
import { ROOT_ENV, testEnv } from '../test-env.fixtures.js';
import { accessStoresOf, createBackendsFromEnv, resolveBackendsContract, type Backends } from './backends.js';
import { startStandaloneServer, type StandaloneServer } from './standalone.js';
import { defaultTestAuthority, testCatalogueInstalledAuthority } from '../compiled/installed-authority.fixtures.js';

const ENV = testEnv({ OPENAI_API_KEY: 'sk-test', GEMINI_API_KEY: 'gemini-test' });
const MASTER = 'um-boot-master';
const MASTER_AUTH = { Authorization: `Bearer ${MASTER}` };
// One custody for the whole file: a sealed credential opens only under the KEK it was sealed with.
const CUSTODY = testCredentialCustody();

/** The master key, before the reviewed catalogue is installed. */
function configState(): StoreState {
  return {
    config: {
      server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) },
    },
  };
}

function initialState(): StoreState {
  return initializeAdminState(configState(), defaultTestAuthority());
}

/** A config store that counts its writes, so a test can prove a key mutation never touches it. */
function countingStore(inner: ConfigStore): ConfigStore & { writes(): number } {
  let writes = 0;
  return {
    ...inner,
    location: inner.location,
    async write(next, options) {
      writes += 1;
      await inner.write(next, options);
    },
    writes: () => writes,
  };
}

let root: string;
before(() => {
  root = mkdtempSync(join(tmpdir(), 'aa-um-boot-'));
});
after(() => {
  rmSync(root, { recursive: true, force: true });
});
let dirs = 0;
const freshDir = () => join(root, `run-${(dirs += 1)}`);

function bootEnv(dir: string) {
  return { ...ENV, TOKEDEX_OBSERVABILITY_STORE_PATH: join(dir, 'observability.sqlite') };
}

async function boot(options: {
  readonly dir: string;
  readonly store: ConfigStore;
  readonly userManagement: AccessStores;
  readonly baseEnv?: Record<string, string | undefined>;
  readonly backends?: Backends;
  /** Start no poll timers on a shared store: each poll is one the test drives. */
  readonly manualPolls?: boolean;
  /** Called once per data-plane app the runtime builds. */
  readonly onBuild?: () => void;
  /** The build the replica runs: the test authority unless given. */
  readonly compiled?: InstalledCompiledGatewayAuthority;
}): Promise<StandaloneServer> {
  return startStandaloneServer({
    store: options.store,
    baseEnv: options.baseEnv ?? bootEnv(options.dir),
    custody: CUSTODY,
    compiled: options.compiled ?? defaultTestAuthority(),
    userManagement: options.userManagement,
    ...(options.backends === undefined ? {} : { backends: options.backends }),
    ...(options.manualPolls === undefined ? {} : { manualPolls: options.manualPolls }),
    dataPlane: { warn: () => undefined, logger: () => undefined, ...(options.onBuild === undefined ? {} : { onBuild: options.onBuild }) },
  });
}

describe('user management at boot (embedded store)', () => {
  let dir: string;
  let store: ReturnType<typeof countingStore>;
  let access: AccessStore;
  let server: StandaloneServer;
  let builds = 0;

  before(async () => {
    dir = freshDir();
    store = countingStore(createTestFileStore(join(dir, 'config.json'), ENV, defaultTestAuthority()));
    await store.write(initialState());
    access = await openSqliteAccessStore({ path: join(dir, 'access.sqlite') });
    server = await boot({ dir, store, userManagement: workspacesComposition(access), onBuild: () => (builds += 1) });
  });

  after(async () => {
    await server.close();
    await access.close();
  });


  it('a key mutation swaps the holder and never prepares a build or writes the config store', async () => {
    const runtime = server.userManagement;
    const holder = runtime.holder;
    const writes = store.writes();
    const buildsBefore = builds;
    const before = holder.current();
    const { keyId, token } = await mintInferenceKey(runtime.service);
    assert.equal(runtime.holder, holder);
    assert.notEqual(holder.current(), before);
    assert.ok(holder.current().keys.has(keyId));
    assert.equal(store.writes(), writes, 'the config store is untouched');
    assert.equal(builds, buildsBefore, 'no app was rebuilt');
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/models`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200, 'the data plane serves the new key at once');
  });

  it('the holder survives a configuration rebuild', async () => {
    const runtime = server.userManagement;
    const holder = runtime.holder;
    const snapshot = holder.current();
    const writes = store.writes();
    const buildsBefore = builds;
    const toggled = await fetch(`http://127.0.0.1:${server.port}/control/observability`, {
      method: 'PUT',
      headers: { ...MASTER_AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(toggled.status, 200, await toggled.text());
    assert.equal(store.writes(), writes + 1, 'a configuration change is a config store write');
    // The runtime reuses its resolved authority while the authority inputs are
    // unchanged, so its resolve hook does not see a rebuild that only changes
    // a setting.
    assert.equal(builds, buildsBefore + 1, 'and one rebuild, which the key mutation test counts the absence of');
    assert.equal(runtime.holder, holder);
    assert.equal(holder.current(), snapshot, 'a rebuild neither replaces the holder nor rebuilds its snapshot');
  });


  it('enforces budgets through the gate it composed, before the body is read or anything is sent upstream', async () => {
    const runtime = server.userManagement;
    const { keyId, token } = await mintInferenceKey(runtime.service, { ...INFERENCE_DRAFT, allowedModels: null });
    await runtime.service.mutate(MASTER_PRINCIPAL, {
      action: 'budget.create',
      resource: { type: 'budget', id: 'bud_pending' },
      plan: (tx) => tx.budgets.put({ target: { kind: 'key', id: keyId }, window: 'day', limitNanoUsd: 1_000_000_000, unknownPrice: 'allow', alertThresholds: [], note: null }),
    });
    const now = Date.now();
    runtime.limits.ledger.settle({ settlementId: 'boot:1', kind: 'attempt', admittedAt: now, settledAt: now, scopes: [{ kind: 'key', id: keyId }], costNanoUsd: 2_000_000_000, pricing: 'priced' });
    const refused = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{"not json',
    });
    assert.equal(refused.status, 402, await refused.clone().text());
    assert.equal(refused.headers.get('x-should-retry'), 'false');
    const limits = await fetch(`http://127.0.0.1:${server.port}/v1/limits`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(limits.status, 200);
    assert.equal(((await limits.json()) as { budgets: { exhausted: boolean }[] }).budgets[0]?.exhausted, true);
  });

});

describe('user management at shutdown', () => {
  it('closes the ledger a boot opened when the start fails before the runtime exists', async () => {
    const inner = createInMemorySpendStore();
    let applies = 0;
    const spend: SpendStore = { ...inner, apply: async (entries) => {
      applies += 1;
      return inner.apply(entries);
    } };
    const booted = await bootAccessAuthority({ store: createInMemoryAccessStore(), spend, alerts: createInMemorySpendAlertStore() }, Date.now());
    const settle = async (settlementId: string) => {
      const now = Date.now();
      booted.limits.ledger.settle({ settlementId, kind: 'attempt', admittedAt: now, settledAt: now, scopes: [{ kind: 'key', id: 'K' }], costNanoUsd: 1, pricing: 'priced' });
      await new Promise((resolve) => setImmediate(resolve));
    };
    // The embedded ledger writes a settlement at once while it is open...
    await settle('open:1');
    assert.equal(applies, 1);
    await closeAccess(booted, undefined);
    // ...and nothing once it is closed.
    await settle('closed:1');
    assert.equal(applies, 1);
  });

  it('revokes a key reported just before the server closes, before the stores close', async () => {
    const dir = freshDir();
    const store = createTestFileStore(join(dir, 'config.json'), ENV, defaultTestAuthority());
    await store.write(initialState());
    const sqlite = await openSqliteAccessStore({ path: join(dir, 'access.sqlite') });
    // A commit that takes a while, so the revocation is still in flight when
    // the server is asked to close.
    let slow = false;
    const access = new Proxy(sqlite, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property);
        if (property !== 'commit' || typeof value !== 'function') return typeof value === 'function' ? value.bind(target) : value;
        return async (...args: unknown[]) => {
          if (slow) await new Promise((resolve) => setTimeout(resolve, 200));
          return Reflect.apply(value, target, args);
        };
      },
    });
    const server = await boot({ dir, store, userManagement: workspacesComposition(access) });
    try {
      const { keyId, token } = await mintInferenceKey(server.userManagement.service);
      slow = true;
      const reported = await fetch(`http://127.0.0.1:${server.port}/v1/keys/report-compromised`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
      assert.equal(reported.status, 202);
      await server.close();
      assert.equal((await sqlite.getKey(keyId))?.status, 'revoked', 'the report was acted on before shutdown finished');
    } finally {
      await server.close();
      await sqlite.close();
    }
  });
});




describe('user management boot refusals', () => {

  it('fails the boot when the access store cannot be read, rather than serve without its revocations', async () => {
    const dir = freshDir();
    const store = createTestFileStore(join(dir, 'config.json'), ENV, defaultTestAuthority());
    await store.write(initialState());
    const healthy = createInMemoryAccessStore();
    const unreadable: AccessStore = {
      ...healthy,
      load: async () => {
        throw new AccessStoreUnavailableError('database unreachable');
      },
    };
    await assert.rejects(
      boot({ dir, store, userManagement: workspacesComposition(unreadable) }),
      (error: unknown) => error instanceof GatewayError && /could not be read, so the gateway will not serve: database unreachable/.test(error.message),
    );
  });

  it('refuses a shared store composed with no poll interval, rather than serve keys revoked on other replicas', async () => {
    // resolveBackendsContract refuses this environment first; a contract
    // built any other way meets the same refusal when the runtime starts.
    const dir = freshDir();
    const store = createTestFileStore(join(dir, 'config.json'), ENV, defaultTestAuthority());
    await store.write(initialState());
    const backends = { contract: { configShared: true, configPollIntervalMs: 0, continuationTtlMs: 60_000 },
      auditJournal: createInMemoryAuditJournal(), journalDir: join(dir, 'events') } as unknown as Backends;
    await assert.rejects(
      async () => {
        const server = await boot({ dir, store, userManagement: workspacesComposition(createInMemoryAccessStore()), backends });
        await server.close();
      },
      (error: unknown) => error instanceof GatewayError && error.kind === 'Configuration'
        && /the access store is shared with other replicas, so TOKEDEX_CONFIG_POLL_INTERVAL_MS must be positive/.test(error.message),
    );
  });

  it('refuses a store holding records this build could not write back, naming them and the fix', async () => {
    const store = createInMemoryAccessStore();
    const { service } = await workspacesService({ store });
    const sound = await mintInferenceKey(service);
    const stamped = await mintInferenceKey(service);
    const contained = await mintInferenceKey(service);
    const rewrite = async (keyId: string, change: (key: Omit<StoredAccessKey, 'recordRevision'>) => Partial<StoredAccessKey>) => {
      const { recordRevision, ...key } = (await store.getKey(keyId))!;
      await store.commit(randomUUID(), [{ op: 'put_key', key: { ...key, ...change(key) }, expectedRevision: recordRevision }]);
    };
    // As an earlier build wrote them: a key stamped under another extension
    // namespace, one in a container this build has no id for, and an entity
    // in a namespace nothing here reads.
    await rewrite(stamped.keyId, () => ({ extensions: { um_workspaces: { template: 'tpl_1' } } }));
    await rewrite(contained.keyId, (key) => ({ owner: { ...key.owner, kind: 'service', workspaceId: 'svc_01J9ZX0000000000000000SVC1' } }));
    const at = new Date().toISOString();
    await store.commit(randomUUID(), [{
      op: 'put_entity',
      entity: { namespace: 'um_workspaces', kind: 'workspace', id: 'ws_01J9ZX0000000000000000OLD1', uniqueKey: null, parentId: null, status: null, body: {}, createdAt: at, updatedAt: at, deletedAt: null },
      expectedRevision: null,
    }]);
    await assert.rejects(bootAccessAuthority(workspacesComposition(store), Date.now()), (error: unknown) => {
      assert.ok(error instanceof GatewayError && error.kind === 'Configuration', String(error));
      assert.match(error.message, new RegExp(`^the access store at ${store.location} holds records this build cannot write back, so the gateway will not serve: `));
      assert.match(error.message, /the namespace "um_workspaces", which this build does not read/);
      assert.match(error.message, new RegExp(`key ${stamped.keyId}: extensions are keyed by namespace \\(workspaces\\)`));
      assert.match(error.message, new RegExp(`key ${contained.keyId}: owner.workspaceId must be a container id`));
      assert.doesNotMatch(error.message, new RegExp(sound.keyId), 'a key this build can write back is not named');
      assert.doesNotMatch(error.message, /pre-release/);
      return true;
    });
  });
});


const DATABASE_URL = process.env.TOKEDEX_TEST_DATABASE_URL;

const backendsRevision = async (backends: Backends) => (await backends.openAccess()).store.revision();

describe('user management over Postgres', () => {
  const schema = `aa_um_boot_${Date.now().toString(36)}`;
  const schemas = new Set<string>();
  const shared = (extra: Record<string, string> = {}, inSchema = schema) =>
    testEnv({
      OPENAI_API_KEY: 'sk-test',
      TOKEDEX_DATABASE_URL: DATABASE_URL ?? '',
      TOKEDEX_DATABASE_SCHEMA: (schemas.add(inSchema), inSchema),
      TOKEDEX_FINGERPRINT_KEY: 'f'.repeat(64),
      TOKEDEX_KEK_DIR: join(root, 'kek'),
      TOKEDEX_OBSERVABILITY: '0',
      ...extra,
    });
  const opened: Backends[] = [];
  const open = async (env: Record<string, string | undefined>, warn: (message: string) => void = () => undefined, installed = defaultTestAuthority()) => {
    const backends = await createBackendsFromEnv(env, { warn, installed });
    opened.push(backends);
    return backends;
  };

  after(async () => {
    for (const backends of opened) await backends.close();
    const { sql } = await import('kysely');
    const postgres = await import('@tokedex/adapter-postgres');
    const database = postgres.createPostgresDatabase({ url: DATABASE_URL ?? '', schema: 'public' });
    for (const name of schemas) await sql`DROP SCHEMA IF EXISTS ${sql.id(name)} CASCADE`.execute(database.db);
    await database.close();
  });

  it('migrates the access, limits and alerts namespaces, and describes them', async () => {
    const env = shared({ TOKEDEX_ACCESS_STORE_PATH: '/nowhere/access.sqlite' });
    assert.deepEqual(resolveBackendsContract(env).ignored, ['TOKEDEX_ACCESS_STORE_PATH']);
    const on = await open(env);
    assert.equal((await on.openAccess()).backend, 'postgres');
    assert.equal((await accessStoresOf(on)).spendShared, true, 'every replica writes the one ledger');
    assert.deepEqual(on.describe().filter((line) => /^(access store|spend ledger|spend alerts):/.test(line)), [
      'access store: postgres (migrations: 2 applied, 0 pending)',
      'spend ledger: postgres (migrations: 5 applied, 0 pending)',
      'spend alerts: postgres (migrations: 3 applied, 0 pending)',
    ]);
    const status = await on.migrate('check');
    assert.ok(['access/0001_access_store', 'access/0002_key_provider_limits', 'limits/0001_spend_ledger', 'limits/0004_provider_key', 'limits/0005_reprice', 'alerts/0001_spend_alerts'].every((name) => status.applied.includes(name)));
    assert.deepEqual(status.pending, []);
  });

  it('boots, and a second replica follows its key writes', { tags: 'manual' }, async () => {
    // The schema the migration test opened, which the last test here finds claimed.
    const env = shared();
    const first = await open(env);
    const second = await open(env);
    await first.configStore.write(initialState());
    // Replicas poll nothing on their own here, so each poll is one the test drives.
    const replicaA = await boot({ dir: freshDir(), store: first.configStore, userManagement: await accessStoresOf(first), baseEnv: env, backends: first, manualPolls: true });
    const replicaB = await boot({ dir: freshDir(), store: second.configStore, userManagement: await accessStoresOf(second), baseEnv: env, backends: second, manualPolls: true });
    try {
      const runtimeA = replicaA.userManagement;
      const runtimeB = replicaB.userManagement;
      assert.ok(runtimeA.replication !== undefined && runtimeB.replication !== undefined, 'a shared store is followed');
      const { keyId, token } = await mintInferenceKey(runtimeA.service);
      assert.ok(runtimeA.holder.current().keys.has(keyId), 'at once on the replica that wrote it');
      assert.equal(runtimeB.holder.current().keys.has(keyId), false);
      await runtimeB.replication!.poll();
      assert.ok(runtimeB.holder.current().keys.has(keyId), 'on the other replica after its next poll');
      assert.equal(runtimeB.holder.current().revision, runtimeA.holder.current().revision);
      assert.equal(runtimeB.replication!.snapshotAgeMs() < 1_000, true);

      // The direction that matters: a key replica B already serves is
      // disabled, then revoked, on replica A.
      const onB = async () => (await fetch(`http://127.0.0.1:${replicaB.port}/v1/models`, { headers: { Authorization: `Bearer ${token}` } })).status;
      const onA = async () => (await fetch(`http://127.0.0.1:${replicaA.port}/v1/models`, { headers: { Authorization: `Bearer ${token}` } })).status;
      const act = (action: 'disable' | 'revoke') => runtimeA.service.mutate(MASTER_PRINCIPAL, {
        action: `inference_key.${action}`,
        resource: { type: 'inference_key', id: keyId },
        plan: (tx) => (action === 'disable' ? tx.keys.disable(keyId) : tx.keys.revoke(keyId, 'operator')),
      });
      assert.equal(await onB(), 200);
      await act('disable');
      assert.equal(await onA(), 403);
      await runtimeB.replication!.poll();
      assert.equal(await onB(), 403, 'disabled on B after one poll');
      await act('revoke');
      // B writes without having polled: nothing it commits lands over A's
      // revoke, so by the time its own key serves, the revoke has reached it.
      const own = await mintInferenceKey(runtimeB.service);
      assert.ok(runtimeB.holder.current().keys.has(own.keyId));
      assert.equal(runtimeB.holder.current().revision, (await backendsRevision(second)).revision, 'B planned its mint over the revoke');
      assert.equal(await onB(), 401, 'revoked on B by the time its own commit lands');
    } finally {
      await replicaA.close();
      await replicaB.close();
    }
  });


  it('is not ready once another build rebuilds the stored catalogue, while a replica on that build is, and is ready again restarted on it', async () => {
    const env = shared({}, `${schema}_rebuild`);
    // Two builds, neither of which loads the catalogue the other stores.
    const older = defaultTestAuthority();
    const newer = testCatalogueInstalledAuthority();
    const status = async (replica: StandaloneServer, route: string) => {
      const response = await fetch(`http://127.0.0.1:${replica.port}${route}`);
      return [response.status, await response.json()];
    };
    const READY = [200, { ok: true, release: { environment: 'local' }, service: 'tokedex' }];
    const ALIVE = [200, { ok: true, service: 'tokedex' }];
    const outOfSync = /The stored catalogue and this gateway's catalogue are out of sync/u;

    const first = await open(env);
    await first.configStore.write(initialState());
    let running = await boot({ dir: freshDir(), store: first.configStore, userManagement: await accessStoresOf(first), baseEnv: env, backends: first, manualPolls: true });
    let onNewer: StandaloneServer | undefined;
    try {
      await running.configReplication!.poll();
      assert.deepEqual(await status(running, '/readyz'), READY);

      // The newer build's own process: it cannot load the stored catalogue, and rebuilds it as its refusal says to.
      const rebuilding = await open(env, undefined, newer);
      const refusal = await rebuilding.configStore.read().then(() => undefined, (error: unknown) => error);
      assert.ok(refusal instanceof Error && outOfSync.test(refusal.message), `the newer build refuses the stored catalogue, not ${String(refusal)}`);
      const acknowledge = /catalogue rebuild --acknowledge ([0-9a-f]{64})/u.exec(refusal.message)?.[1];
      assert.ok(acknowledge !== undefined);
      await runAdminCommand(['rebuild', '--acknowledge', acknowledge], rebuilding, env, newer);

      assert.deepEqual(await status(running, '/readyz'), READY, 'until the running replica polls');
      const { createPostgresDatabase } = await import('@tokedex/adapter-postgres');
      const database = createPostgresDatabase({ url: DATABASE_URL!, schema: `${schema}_rebuild` });
      try {
        const documents = () => database.db.selectFrom('aa_config_documents').selectAll().orderBy('name').execute();
        const before = await documents();
        const refused = await fetch(`http://127.0.0.1:${running.port}/control/observability`, {
          method: 'PUT', headers: { ...MASTER_AUTH, 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }),
        });
        assert.equal(refused.status, 503);
        assert.deepEqual(await refused.json(), { error: { message: 'this gateway cannot load the stored catalogue, so it changed nothing; its log has the detail.', type: 'api_error', code: 'ServiceUnavailable' } });
        assert.deepEqual(await documents(), before, 'the refused write changes no stored document bytes or metadata');
      } finally {
        await database.close();
      }
      await running.configReplication!.poll();
      assert.deepEqual([await status(running, '/readyz'), await status(running, '/healthz')],
        [[503, { ok: false, release: { environment: 'local' }, service: 'tokedex', unavailable: ['catalogue_out_of_sync'] }], ALIVE]);

      // A replica of the build that rebuilt it starts over the same store and is ready, before and after it polls.
      const second = await open(env, undefined, newer);
      onNewer = await boot({ dir: freshDir(), store: second.configStore, userManagement: await accessStoresOf(second), baseEnv: env, backends: second, manualPolls: true, compiled: newer });
      assert.deepEqual(await status(onNewer, '/readyz'), READY);
      await onNewer.configReplication!.poll();
      assert.deepEqual([await status(onNewer, '/readyz'), await status(running, '/readyz').then(([code]) => code)], [READY, 503]);

      // The stale replica restarts: the older build no longer starts on this store, and the newer one is ready on it.
      await running.close();
      const again = await open(env);
      await assert.rejects(boot({ dir: freshDir(), store: again.configStore, userManagement: await accessStoresOf(again), baseEnv: env, backends: again, manualPolls: true }), outOfSync);
      const restarted = await open(env, undefined, newer);
      running = await boot({ dir: freshDir(), store: restarted.configStore, userManagement: await accessStoresOf(restarted), baseEnv: env, backends: restarted, manualPolls: true, compiled: newer });
      await running.configReplication!.poll();
      assert.deepEqual([await status(running, '/readyz'), await status(running, '/healthz')], [READY, ALIVE]);
    } finally {
      await running.close();
      await onNewer?.close();
    }
  });

  it('refuses a replica whose password pepper differs from the one the stored passwords were made under', async () => {
    const pepperSchema = `${schema}_pepper`;
    const env = shared({}, pepperSchema);
    const first = await open(env);
    await first.configStore.write(initialState());
    const replicaA = await boot({ dir: freshDir(), store: first.configStore, userManagement: await accessStoresOf(first), baseEnv: env, backends: first, manualPolls: true });
    try {
      // A password replica A's pepper made, as a sign-in there would store it.
      const hashed = await createPasswordHasher({ pepper: parsePepperRing(ROOT_ENV.TOKEDEX_PASSWORD_PEPPER, 'test'), params: { ln: 4, r: 8, p: 1 }, forTests: true }).hash('a passphrase set on replica A');
      const at = new Date().toISOString();
      await replicaA.userManagement.service.store.commit(randomUUID(), [{
        op: 'put_entity',
        entity: {
          namespace: 'identity', kind: 'credential', id: 'usr_01J9ZX0000000000000000PEP1', uniqueKey: null, parentId: null, status: null,
          body: { password: { phc: hashed.phc, pepperVersion: hashed.pepperVersion, setAt: Date.now() }, reset: null },
          createdAt: at, updatedAt: at, deletedAt: null,
        },
        expectedRevision: null,
      }]);
      const other = shared({ TOKEDEX_PASSWORD_PEPPER: 'd'.repeat(64) }, pepperSchema);
      const second = await open(other);
      // A replica that boots after all is closed, so the failure is the assertion's.
      const refusal = await boot({ dir: freshDir(), store: second.configStore, userManagement: await accessStoresOf(second), baseEnv: other, backends: second, manualPolls: true })
        .then(async (server) => server.close(), (error: unknown) => error);
      assert.ok(refusal instanceof GatewayError, `refused at boot, not ${String(refusal)}`);
      assert.match(refusal.message, /binds password pepper version 1 to a different key than this replica's \(TOKEDEX_PASSWORD_PEPPER\), and 1 stored password is hashed under it/);
      // The pepper the passwords were made with still boots.
      const third = await open(env);
      const replicaC = await boot({ dir: freshDir(), store: third.configStore, userManagement: await accessStoresOf(third), baseEnv: env, backends: third, manualPolls: true });
      await replicaC.close();
    } finally {
      await replicaA.close();
    }
  });
});
