// Replicas of user management over one shared store, for the
// `*.replicas.test.ts` files. Each is built as the standalone runtime builds
// one (and as `accessHarness` builds its single one): its own boot, access
// runtime, coordinator, control plane and gate over the stores it is handed.
// A session lives in the shared store's ephemeral table, so one session
// reaches every replica, as it does behind a load balancer. Every replica
// seals alert secrets with one in-memory key, as a deployment's replicas
// share one key-encryption key: what one seals another opens, and none writes
// a key file. A replica that follows the store reads it only when the test
// asks or a request makes it (`manualPolls`); one that never follows
// (composed as the store's only writer) plans every write on a snapshot older
// than the others' commits, which is what a replica between two polls does,
// made deterministic.

import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryKeyWrapper } from '@tokedex/credential-envelope';
import {
  ACCESS_STORE_MIGRATIONS,
  SPEND_ALERT_STORE_MIGRATIONS,
  SPEND_STORE_MIGRATIONS,
  createPostgresAccessStore,
  createPostgresDatabase,
  createPostgresSpendAlertStore,
  createPostgresSpendStore,
  runMigrations,
  runNamespacedMigrations,
  type PostgresDatabase,
} from '@tokedex/adapter-postgres';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import type { CompiledGroupManager } from '../compiled/group-authoring.js';
import { type InstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import { assembleStandaloneApp } from '../control-plane/assemble.js';
import { createTestCompiledController } from '../control-plane/controller-hosts.fixtures.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { createMutationCoordinator, type MutationCoordinator } from '../control-plane/mutation-coordinator.js';
import { createControlPlaneApp } from '../control-plane/router.js';
import type { SpendAlertsOptions } from './alerts/plane.js';
import { createAccessControlPlane, type AccessControlPlane } from './control-plane.js';
import { ENV, MASTER_VERIFIER, ORIGIN, PLANE_ENV, TEST_SCRYPT } from './control-plane.fixtures.js';
import { bootAccessAuthority, startAccessRuntime, type AccessRuntime, type AccessStores } from './runtime.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';

// The Postgres of the `@tokedex/gateway:database` project (../../vitest.services.ts),
// a database of this test file's own.
export const DATABASE_URL = process.env.TOKEDEX_TEST_DATABASE_URL;

const COMPILED_GROUPS: CompiledGroupManager = {
  mutateToggles: () => { throw new Error('not in this test'); },
  mutate: () => {
    throw new Error('not in this test');
  },
  group: () => {
    throw new Error('not in this test');
  },
};

export type Body = Record<string, unknown>;

/** The key-encryption key every replica's alert secrets are sealed with. */
const KEY_WRAPPER = new InMemoryKeyWrapper();

export interface Replica {
  readonly plane: AccessControlPlane;
  readonly runtime: AccessRuntime;
  /** Journals to a directory of its own, in `local-required` mode. */
  readonly coordinator: MutationCoordinator;
  /** A request to `path` at `origin`: the harness's own, unless the test reaches this replica by another name. */
  request(path: string, init?: RequestInit, origin?: string): Promise<Response>;
  /** One replication poll, as the interval timer runs it; a no-op on a replica that never follows. */
  poll(): Promise<void>;
  close(): Promise<void>;
}

/**
 * `planeEnv`: what its control plane is composed under instead of `PLANE_ENV`,
 * such as a providers file; `installed`: the authority it serves, the shipped
 * one by default; `alerts`: spend-alert seams, over the shared key.
 */
export async function openReplica(
  stores: AccessStores,
  follows: boolean,
  options: { readonly planeEnv?: Readonly<Record<string, string>>; readonly installed?: InstalledCompiledGatewayAuthority; readonly alerts?: SpendAlertsOptions } = {},
): Promise<Replica> {
  const installed = options.installed ?? defaultTestAuthority();
  const dir = mkdtempSync(join(tmpdir(), 'aa-replica-'));
  const clock = () => Date.now();
  const state = initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: MASTER_VERIFIER } } }, installed);
  const boot = await bootAccessAuthority(stores, clock(), { clock, warn: () => undefined });
  const coordinator = createMutationCoordinator({ journalDir: join(dir, 'journal'), mode: 'local-required' });
  const runtime = await startAccessRuntime(boot, { env: ENV, coordinator, shared: follows, pollIntervalMs: 2_000, manualPolls: true, now: clock, warn: () => undefined });
  const controller = createTestCompiledController(state, {
    baseEnv: ENV,
    installed,
    dataPlane: {
      now: clock,
      logger: () => undefined,
      fetchImpl: async () => {
        throw new Error('no upstream call in this test');
      },
      userManagement: { access: { current: () => runtime.holder.current() }, limits: runtime.limits.gate },
    },
  });
  const plane = await createAccessControlPlane(runtime, {
    masterKeyVerifier: MASTER_VERIFIER,
    env: options.planeEnv ?? PLANE_ENV,
    bindHost: '127.0.0.1',
    catalogue: (workspaceId?: string) => controller.catalogue?.(workspaceId),
    coordinator,
    now: clock,
    warn: () => undefined,
    peer: () => undefined,
    identity: { scrypt: TEST_SCRYPT, sleep: async () => undefined },
    alerts: { keyWrapper: () => KEY_WRAPPER, ...options.alerts },
  });
  const control = createControlPlaneApp({
    controller,
    masterKeyVerifier: MASTER_VERIFIER,
    persist: () => undefined,
    coordinator,
    custody: testCredentialCustody(),
    env: ENV,
    warn: () => undefined,
    compiledGroups: COMPILED_GROUPS,
    access: { api: plane.api, actor: plane.actor, stillAuthorized: plane.stillAuthorized, readsCredentials: plane.readsCredentials },
  });
  const app = assembleStandaloneApp(controller, control, { gate: plane.gate.middleware, auth: plane.auth, scim: plane.scim, leakReport: plane.leakReport.app });
  return {
    plane,
    runtime,
    coordinator,
    request: async (path, init, origin = ORIGIN) => app.request(`${origin}${path}`, init),
    poll: async () => {
      await runtime.replication?.poll();
    },
    close: async () => {
      await plane.alerts.close();
      await runtime.close();
      await coordinator.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function post(replica: Replica, headers: Record<string, string>, path: string, body: Body): Promise<{ readonly status: number; readonly body: Body }> {
  const response = await replica.request(path, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as Body };
}

/** A fresh schema with every migration applied, and the handle that made it, to drop it with. */
export async function openPostgresSchema(prefix: string): Promise<{ readonly schema: string; readonly admin: PostgresDatabase }> {
  const schema = `${prefix}_${randomBytes(6).toString('hex')}`;
  const admin = createPostgresDatabase({ url: DATABASE_URL!, schema, poolMax: 2 });
  await runMigrations(admin.db, schema, 'auto');
  await runNamespacedMigrations(admin.db, schema, 'auto', ACCESS_STORE_MIGRATIONS);
  await runNamespacedMigrations(admin.db, schema, 'auto', SPEND_STORE_MIGRATIONS);
  await runNamespacedMigrations(admin.db, schema, 'auto', SPEND_ALERT_STORE_MIGRATIONS);
  return { schema, admin };
}

/** A replica's own database handle and stores, as backends.ts opens them in database mode. */
export function postgresStores(schema: string, databases: PostgresDatabase[]): AccessStores {
  const database = createPostgresDatabase({ url: DATABASE_URL!, schema, poolMax: 4 });
  databases.push(database);
  return {
    store: createPostgresAccessStore(database.db, { location: database.location, now: Date.now }),
    spend: createPostgresSpendStore(database.db, { location: database.location }),
    alerts: createPostgresSpendAlertStore(database.db, { location: database.location }),
    spendShared: true,
  };
}
