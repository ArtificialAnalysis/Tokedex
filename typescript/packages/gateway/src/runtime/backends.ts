// THE COMPOSITION ROOT for the gateway's state backends. This is the one
// place that reads the backend half of the environment contract and decides
// which implementation stands behind each port: embedded (a JSON file, the
// SQLite observability store, in-memory state) with nothing configured,
// Postgres for the SQL seams when `TOKEDEX_DATABASE_URL` is set, Redis for
// fleet state when `TOKEDEX_REDIS_URL` is set. The adapter packages are
// imported dynamically so an embedded gateway never loads a database driver.
//
// The contract (docs/self-host.md):
//   TOKEDEX_DATABASE_URL            postgres://… ; selects Postgres for config, audit, observability, continuation
//   TOKEDEX_DATABASE_SCHEMA         schema to create and search first (default public)
//   TOKEDEX_DATABASE_POOL_MAX       pg pool size
//   TOKEDEX_DATABASE_MIGRATE        auto (default) | check | off
//   TOKEDEX_REDIS_URL               redis://… ; selects Redis for fleet health and continuation
//   TOKEDEX_REDIS_KEY_PREFIX        key prefix (default tokedex:)
//   TOKEDEX_HEALTH_SYNC_INTERVAL_MS fleet health publish cadence (default 250)
//   TOKEDEX_REPLICA_ID              this replica's id (default host:pid:random)
//   TOKEDEX_CONFIG_POLL_INTERVAL_MS config and access store poll in database mode (default 2000; 1 to 2147483647)
//   TOKEDEX_CONTINUATION_TTL_SECONDS  stored-response lifetime (default 86400)
//   TOKEDEX_CONTINUATION_MAX_RECORDS / _MAX_RECORDS_PER_OWNER  continuation ceilings, every mode
//   TOKEDEX_CONTINUATION_MAX_BYTES / _MAX_BYTES_PER_OWNER      continuation ceilings, every mode
//   TOKEDEX_FILES_MAX_FILES_PER_KEY / _MAX_BYTES_PER_KEY       each key's Gemini Files ceilings, every mode
//   TOKEDEX_BLOB_DIR                local blob directory (default <state dir>/blobs)
//   TOKEDEX_CONTROL_JOURNAL_MAX_AGE_SECONDS / _MAX_EVENTS  database journal retention
//   TOKEDEX_ACCESS_STORE_PATH       embedded access store file (default <state dir>/access.sqlite)
//   TOKEDEX_SPEND_SPILL_DIR         spend the ledger has not taken yet, kept across a restart
//                                     (default spend-unwritten beside access.sqlite; <state dir>/spend-unwritten with a database)
//
// With a database, `TOKEDEX_FINGERPRINT_KEY` and `TOKEDEX_VERIFIER_ROOT`
// must be set (every replica must fingerprint and verify under the same
// keys), the KEK custody must be shareable (`kms`, or `file` with
// `TOKEDEX_KEK_DIR` on a shared volume), and the poll interval must be
// positive (replicas follow each other's writes, revocations included, by
// polling) and fit a Node timer. Set-but-ignored variables warn once.
// Behaviour matrix: neither URL = embedded; database only = Postgres SQL
// seams with per-replica health (warned); redis only = file config (warned)
// with Redis health and continuation; both = Postgres plus Redis.
//
// User management opens its access store, spend ledger and spend-alert store
// beside the config store: the SQLite file in the state directory, or the
// `access`, `limits` and `alerts` migration namespaces in the database. Spend
// the ledger could not write yet is kept in a local directory either way, so a
// restart does not lose it; replicas may share that directory.

import { existsSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Socket } from 'node:net';
import { dirname, join } from 'node:path';
import type { ContinuationLeaseStore } from '@tokedex/core/ir';
import type { EnvSource, HealthReplicationOptions, ReservableResponseContinuationStore } from '@tokedex/engine';
import { GatewayError } from '@tokedex/engine';
import { createInMemoryQueueFactory, type AccessStore, type AuditJournal, type BlobStore, type ProviderFileCapacity, type ProviderFileStore, type QueueFactory, type SpendAlertStore, type SpendStore } from '@tokedex/ports';
import type { ConfigStore } from '../config/store.js';
import { defaultStorePath } from '../config/store-path.js';
import { createFileDocumentPairStore } from '../config/file-document-pair.js';
import { assertCatalogueStartupSettings, createSplitConfigStore } from '../config/split-store.js';
import { assertInstalledAuthority, createInstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import type { AdminInstalledAuthority } from '../compiled/admin-lifecycle.js';
import { FINGERPRINT_KEY_ENV, installFingerprintKey } from '../fingerprint-key.js';
import { VERIFIER_ROOT_ENV } from '../auth/verifier-root.js';
import { KEK_DIR_ENV, resolveKekCustody } from '../control-plane/kek-custody.js';
import { masterKeySaveEnabled } from '../control-plane/master-key-provisioning.js';
import type { ObservabilityBackend } from '../observability/store/index.js';
import { createLocalBlobStore } from './local-blob-store.js';
import { describeError } from '../access/contract/http.js';
import { ACCESS_STORE_PATH_ENV, accessStorePath } from '../access/store/path.js';
import type { AccessStores } from '../access/runtime.js';
import { BACKEND_READINESS_TIMEOUT_MS, createBackendReadiness, type BackendProbe } from './backend-readiness.js';

export const DATABASE_URL_ENV = 'TOKEDEX_DATABASE_URL';
export const DATABASE_SCHEMA_ENV = 'TOKEDEX_DATABASE_SCHEMA';
export const DATABASE_POOL_MAX_ENV = 'TOKEDEX_DATABASE_POOL_MAX';
export const DATABASE_MIGRATE_ENV = 'TOKEDEX_DATABASE_MIGRATE';
export const REDIS_URL_ENV = 'TOKEDEX_REDIS_URL';
export const REDIS_KEY_PREFIX_ENV = 'TOKEDEX_REDIS_KEY_PREFIX';
export const HEALTH_SYNC_INTERVAL_ENV = 'TOKEDEX_HEALTH_SYNC_INTERVAL_MS';
export const REPLICA_ID_ENV = 'TOKEDEX_REPLICA_ID';
export const CONFIG_POLL_INTERVAL_ENV = 'TOKEDEX_CONFIG_POLL_INTERVAL_MS';
export const CONTINUATION_TTL_ENV = 'TOKEDEX_CONTINUATION_TTL_SECONDS';
export const CONTINUATION_MAX_RECORDS_ENV = 'TOKEDEX_CONTINUATION_MAX_RECORDS';
export const CONTINUATION_MAX_RECORDS_PER_OWNER_ENV = 'TOKEDEX_CONTINUATION_MAX_RECORDS_PER_OWNER';
export const CONTINUATION_MAX_BYTES_ENV = 'TOKEDEX_CONTINUATION_MAX_BYTES';
export const CONTINUATION_MAX_BYTES_PER_OWNER_ENV = 'TOKEDEX_CONTINUATION_MAX_BYTES_PER_OWNER';
export const FILES_MAX_FILES_PER_KEY_ENV = 'TOKEDEX_FILES_MAX_FILES_PER_KEY';
export const FILES_MAX_BYTES_PER_KEY_ENV = 'TOKEDEX_FILES_MAX_BYTES_PER_KEY';
export const BLOB_DIR_ENV = 'TOKEDEX_BLOB_DIR';
export const JOURNAL_MAX_AGE_ENV = 'TOKEDEX_CONTROL_JOURNAL_MAX_AGE_SECONDS';
export const JOURNAL_MAX_EVENTS_ENV = 'TOKEDEX_CONTROL_JOURNAL_MAX_EVENTS';
export const SPEND_SPILL_DIR_ENV = 'TOKEDEX_SPEND_SPILL_DIR';
/** The spill directory's name beside `access.sqlite`, or in the state directory with a database. */
export const SPEND_SPILL_DIR_NAME = 'spend-unwritten';

/** The longest delay a Node timer holds; it runs a longer one after 1 ms instead. */
const MAX_TIMER_INTERVAL_MS = 2_147_483_647;
const JOURNAL_PRUNE_INTERVAL_MS = 60_000;

export type BackendMode = 'embedded' | 'postgres' | 'redis' | 'postgres+redis';

import type { MigrateMode } from '@tokedex/adapter-postgres';
export type { MigrateMode };

/** Unset ceilings keep the store's own defaults rather than naming them twice. */
export interface ContinuationCapacityContract {
  readonly maxRecords?: number;
  readonly maxRecordsPerOwner?: number;
  readonly maxBytes?: number;
  readonly maxBytesPerOwner?: number;
}

export interface BackendsOptions {
  /** Explicit config file path for the embedded store; default `~/.tokedex/config.json`. */
  readonly storePath?: string;
  readonly warn?: (message: string) => void;
  /** Override the migrate mode the env names (the `migrate` verb passes `auto` or `check`). */
  readonly migrate?: MigrateMode;
  /** The wall clock every store reads; tests inject one. */
  readonly now?: () => number;
  /** The authority the config store admits against; the installed one unless a test gives another. */
  readonly installed?: AdminInstalledAuthority;
  /**
   * An open for reads only, such as catalogue preview, status and check: no audit journal is opened, so the
   * database gets no journal row and no retention prune, and Redis is not opened.
   */
  readonly readOnly?: true;
}

export interface BackendsContract {
  readonly mode: BackendMode;
  readonly databaseUrl: string | undefined;
  readonly databaseSchema: string;
  readonly databasePoolMax: number | undefined;
  readonly migrate: MigrateMode;
  readonly redisUrl: string | undefined;
  readonly redisKeyPrefix: string;
  readonly healthSyncIntervalMs: number;
  readonly replicaId: string;
  /** How often a replica polls the shared config and access stores; positive whenever `configShared`. */
  readonly configPollIntervalMs: number;
  readonly continuationTtlMs: number;
  /** Continuation ceilings. Applied by the in-memory store and by both shared stores. */
  readonly continuationCapacity: ContinuationCapacityContract;
  /** Each key's Gemini Files ceilings. Applied by the in-memory and Postgres stores alike. */
  readonly providerFileCapacity: Partial<ProviderFileCapacity>;
  readonly blobDir: string;
  /** Where the spend ledger keeps what its store has not taken yet, across a restart. */
  readonly spendSpillDir: string;
  readonly journalMaxAgeMs: number | undefined;
  readonly journalMaxEvents: number | undefined;
  /** Whether the configuration document lives in a store other replicas write too. */
  readonly configShared: boolean;
  /** Variables that were set but have no effect in this mode. */
  readonly ignored: ReadonlyArray<string>;
  /** Operational cautions for the boot banner (per-replica health, file config under Redis). */
  readonly cautions: ReadonlyArray<string>;
}

/** User management's stores. */
export interface AccessBackends {
  readonly store: AccessStore;
  readonly spend: SpendStore;
  readonly alerts: SpendAlertStore;
  readonly backend: 'sqlite' | 'postgres';
  /** Where the ledger keeps spend the store has not taken (`BackendsContract.spendSpillDir`). */
  readonly spillDir: string;
}

export interface Backends {
  readonly mode: BackendMode;
  readonly contract: BackendsContract;
  /** Fresh required-backend checks; a completed success is never cached. */
  readonly readiness: () => Promise<readonly string[]>;
  readonly configStore: ConfigStore;
  /** A pre-opened shared journal; absent means the file journal beside the store. */
  readonly auditJournal?: AuditJournal;
  /** The directory of the file journal, when the file journal is in use. */
  readonly journalDir: string;
  /** A shared observability backend; absent means the embedded SQLite store. */
  readonly observability?: ObservabilityBackend;
  readonly continuationLeaseStore?: ContinuationLeaseStore;
  readonly responseContinuationStore?: ReservableResponseContinuationStore;
  /** The shared Gemini Files store; absent means one in memory, per process. */
  readonly providerFileStore?: ProviderFileStore;
  readonly healthReplication?: HealthReplicationOptions;
  readonly blobStore: BlobStore;
  readonly queues: QueueFactory;
  /**
   * User management's stores. The embedded SQLite file is opened on first
   * use, so a command that never serves (a refused `master-key rotate` on an
   * empty machine) leaves no store behind. With a database the stores are
   * made with the backends, and the `access`, `limits` and `alerts` migrations
   * run with the others on every command, as `TOKEDEX_DATABASE_MIGRATE` says.
   */
  openAccess(): Promise<AccessBackends>;
  /**
   * The access store, opened only to read, for a catalogue review that must
   * leave every store as it found it. Embedded SQLite opens the existing file
   * read-only and refuses a missing one or a schema that is not current; the
   * caller closes it. Postgres hands over the store the backends already
   * opened: under `TOKEDEX_DATABASE_MIGRATE=off`, as `catalogue preview`
   * opens them, nothing was migrated and a pending migration was refused.
   */
  openAccessForReview(): Promise<{ readonly store: Pick<AccessStore, 'load'>; close(): Promise<void> }>;
  /**
   * Why opening the access stores to write would migrate them, or undefined when it would not. Embedded SQLite reads
   * the file without writing; Postgres says undefined, as its migrations ran or were refused with the backends.
   */
  accessMigrationPending(): Promise<string | undefined>;
  /** Banner lines describing what stands behind each port. */
  describe(): ReadonlyArray<string>;
  /** Apply or verify migrations (database modes); resolves the applied and pending names. */
  migrate(mode: MigrateMode): Promise<{ readonly applied: ReadonlyArray<string>; readonly pending: ReadonlyArray<string> }>;
  close(): Promise<void>;
}

/** The stores the backends opened for user management, as the standalone runtime takes them. */
export async function accessStoresOf(backends: Pick<Backends, 'openAccess'>): Promise<AccessStores> {
  const { store, spend, alerts, backend, spillDir } = await backends.openAccess();
  // Every replica writes the one Postgres ledger; the embedded one has this process alone.
  return { store, spend, alerts, spendShared: backend === 'postgres', spendSpillDir: spillDir };
}

function presentEnv(env: EnvSource, name: string): string | undefined {
  const raw = env[name];
  return raw !== undefined && raw.trim() !== '' ? raw.trim() : undefined;
}

const CONTINUATION_CAPACITY_ENV = [
  CONTINUATION_MAX_RECORDS_ENV, CONTINUATION_MAX_RECORDS_PER_OWNER_ENV, CONTINUATION_MAX_BYTES_ENV, CONTINUATION_MAX_BYTES_PER_OWNER_ENV,
] as const;

function continuationCapacity(env: EnvSource): ContinuationCapacityContract {
  const [maxRecords, maxRecordsPerOwner, maxBytes, maxBytesPerOwner] = CONTINUATION_CAPACITY_ENV.map((name) => envPositiveInteger(env, name));
  return {
    ...(maxRecords === undefined ? {} : { maxRecords }),
    ...(maxRecordsPerOwner === undefined ? {} : { maxRecordsPerOwner }),
    ...(maxBytes === undefined ? {} : { maxBytes }),
    ...(maxBytesPerOwner === undefined ? {} : { maxBytesPerOwner }),
  };
}

function providerFileCapacity(env: EnvSource): Partial<ProviderFileCapacity> {
  const maxFilesPerOwner = envPositiveInteger(env, FILES_MAX_FILES_PER_KEY_ENV);
  const maxBytesPerOwner = envPositiveInteger(env, FILES_MAX_BYTES_PER_KEY_ENV);
  return {
    ...(maxFilesPerOwner === undefined ? {} : { maxFilesPerOwner }),
    ...(maxBytesPerOwner === undefined ? {} : { maxBytesPerOwner }),
  };
}

function envPositiveInteger(env: EnvSource, name: string): number | undefined {
  const value = envOptionalInteger(env, name);
  if (value === 0) throw new GatewayError('Configuration', `${name} must be a positive integer (got "0")`);
  return value;
}

function envInteger(env: EnvSource, name: string, fallback: number): number {
  return envOptionalInteger(env, name) ?? fallback;
}

function envOptionalInteger(env: EnvSource, name: string): number | undefined {
  const raw = presentEnv(env, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new GatewayError('Configuration', `${name} must be a non-negative integer (got "${raw}")`);
  }
  return value;
}

export function envMigrateMode(env: EnvSource): MigrateMode {
  const raw = presentEnv(env, DATABASE_MIGRATE_ENV);
  if (raw === undefined) return 'auto';
  if (raw === 'auto' || raw === 'check' || raw === 'off') return raw;
  throw new GatewayError('Configuration', `${DATABASE_MIGRATE_ENV} must be auto, check or off (got "${raw}")`);
}

function assertUrl(name: string, value: string, protocols: ReadonlyArray<string>): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new GatewayError('Configuration', `${name} must be a URL`);
  }
  if (!protocols.includes(parsed.protocol)) {
    throw new GatewayError('Configuration', `${name} must use ${protocols.join(' or ')} (got ${parsed.protocol})`);
  }
}

/**
 * Resolve and validate the backend contract from the environment without
 * opening anything. Pure, so the CLI's `migrate --check` and the tests can
 * reason about a configuration before a connection is attempted.
 */
export function resolveBackendsContract(env: EnvSource, options: BackendsOptions = {}): BackendsContract {
  const databaseUrl = presentEnv(env, DATABASE_URL_ENV);
  const redisUrl = presentEnv(env, REDIS_URL_ENV);
  if (databaseUrl !== undefined) assertUrl(DATABASE_URL_ENV, databaseUrl, ['postgres:', 'postgresql:']);
  if (redisUrl !== undefined) assertUrl(REDIS_URL_ENV, redisUrl, ['redis:', 'rediss:']);
  const mode: BackendMode =
    databaseUrl !== undefined && redisUrl !== undefined ? 'postgres+redis' : databaseUrl !== undefined ? 'postgres' : redisUrl !== undefined ? 'redis' : 'embedded';

  const ignored: string[] = [];
  const cautions: string[] = [];
  const configPollIntervalMs = envInteger(env, CONFIG_POLL_INTERVAL_ENV, 2_000);
  const healthSyncIntervalMs = envInteger(env, HEALTH_SYNC_INTERVAL_ENV, 250);
  if (databaseUrl === undefined) {
    for (const name of [DATABASE_SCHEMA_ENV, DATABASE_POOL_MAX_ENV, DATABASE_MIGRATE_ENV, CONFIG_POLL_INTERVAL_ENV, JOURNAL_MAX_AGE_ENV, JOURNAL_MAX_EVENTS_ENV]) {
      if (presentEnv(env, name) !== undefined) ignored.push(name);
    }
  }
  if (redisUrl === undefined) {
    for (const name of [REDIS_KEY_PREFIX_ENV, HEALTH_SYNC_INTERVAL_ENV]) {
      if (presentEnv(env, name) !== undefined) ignored.push(name);
    }
  } else if (healthSyncIntervalMs > MAX_TIMER_INTERVAL_MS) {
    throw new GatewayError(
      'Configuration',
      `${HEALTH_SYNC_INTERVAL_ENV} must be at most ${MAX_TIMER_INTERVAL_MS} (about 24 days): a longer interval does not fit a timer, which would sync fleet health every millisecond instead`
    );
  }
  if (databaseUrl !== undefined && presentEnv(env, ACCESS_STORE_PATH_ENV) !== undefined) {
    ignored.push(ACCESS_STORE_PATH_ENV);
  }
  if (databaseUrl !== undefined || redisUrl !== undefined) {
    // The shared stores implement the reservable continuation port but not
    // public-tool replay custody, which the runtime discovers by duck-typing
    // the same object. Without this line the capability simply disappears
    // when a shared store is configured.
    cautions.push('shared continuation store: public tool replay custody is unavailable; it stays per replica only on the file backend');
  }
  if (databaseUrl !== undefined) {
    // Every replica must fingerprint principals and verify tokens under the
    // SAME keys, and open the same credential envelopes: a database shared by
    // replicas is only useful when those are shared too.
    const missing = [FINGERPRINT_KEY_ENV, VERIFIER_ROOT_ENV].filter((name) => presentEnv(env, name) === undefined);
    if (missing.length > 0) {
      throw new GatewayError(
        'Configuration',
        `${DATABASE_URL_ENV} is set, so ${missing.join(' and ')} must be set too: every replica must fingerprint and verify under one shared key`
      );
    }
    const custody = resolveKekCustody(env);
    if (custody.tier === 'file' && presentEnv(env, KEK_DIR_ENV) === undefined) {
      throw new GatewayError(
        'Configuration',
        `${DATABASE_URL_ENV} is set, so the credential KEK must be shareable: set ${KEK_DIR_ENV} to a directory every replica mounts, or use the kms custody tier`
      );
    }
    if (custody.tier !== 'file' && custody.tier !== 'kms') {
      throw new GatewayError('Configuration', `the ${custody.tier} KEK custody tier cannot be shared across replicas; use file (with ${KEK_DIR_ENV}) or kms`);
    }
    // Replicas follow each other's writes, revocations included, by polling:
    // unpolled, a replica reads the others' writes only when it restarts or
    // makes one of its own, so a key revoked elsewhere would keep working on it.
    if (configPollIntervalMs === 0) {
      throw new GatewayError(
        'Configuration',
        `${DATABASE_URL_ENV} is set, so ${CONFIG_POLL_INTERVAL_ENV} must be positive: at 0 a replica reads the others' writes only when it restarts or makes one of its own, so a key disabled or revoked on one replica would keep working on the others`
      );
    }
    if (configPollIntervalMs > MAX_TIMER_INTERVAL_MS) {
      throw new GatewayError(
        'Configuration',
        `${CONFIG_POLL_INTERVAL_ENV} must be at most ${MAX_TIMER_INTERVAL_MS} (about 24 days): a longer interval does not fit a timer, which would poll the database every millisecond instead`
      );
    }
    if (redisUrl === undefined) {
      cautions.push('database without Redis: provider key cooldowns stay per replica; set TOKEDEX_REDIS_URL to share them');
    }
  }
  if (redisUrl !== undefined && databaseUrl === undefined) {
    cautions.push('Redis without a database: the configuration store and audit journal stay local files; set TOKEDEX_DATABASE_URL to share them');
  }

  const storePath = options.storePath ?? (databaseUrl === undefined ? defaultStorePath() : undefined);
  const stateDir = storePath === undefined ? join(defaultStateDirSafe(), 'state') : dirname(storePath);
  // Embedded, beside the file it is the spend of, so moving or mounting that
  // file's directory takes it along; with a database, in the state directory.
  const spillBase = databaseUrl === undefined ? dirname(accessStorePath(env, stateDir)) : stateDir;
  const journalMaxAgeSeconds = envOptionalInteger(env, JOURNAL_MAX_AGE_ENV);
  return {
    mode,
    databaseUrl,
    databaseSchema: presentEnv(env, DATABASE_SCHEMA_ENV) ?? 'public',
    databasePoolMax: envOptionalInteger(env, DATABASE_POOL_MAX_ENV),
    migrate: options.migrate ?? envMigrateMode(env),
    redisUrl,
    redisKeyPrefix: presentEnv(env, REDIS_KEY_PREFIX_ENV) ?? 'tokedex:',
    healthSyncIntervalMs,
    replicaId: presentEnv(env, REPLICA_ID_ENV) ?? `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`,
    configPollIntervalMs,
    continuationTtlMs: envInteger(env, CONTINUATION_TTL_ENV, 86_400) * 1000,
    continuationCapacity: continuationCapacity(env),
    providerFileCapacity: providerFileCapacity(env),
    blobDir: presentEnv(env, BLOB_DIR_ENV) ?? join(stateDir, 'blobs'),
    spendSpillDir: presentEnv(env, SPEND_SPILL_DIR_ENV) ?? join(spillBase, SPEND_SPILL_DIR_NAME),
    journalMaxAgeMs: journalMaxAgeSeconds === undefined ? undefined : journalMaxAgeSeconds * 1000,
    journalMaxEvents: envOptionalInteger(env, JOURNAL_MAX_EVENTS_ENV),
    configShared: databaseUrl !== undefined,
    ignored,
    cautions,
  };
}

function defaultStateDirSafe(): string {
  try {
    return dirname(defaultStorePath());
  } catch {
    return join(process.cwd(), '.tokedex');
  }
}

/** Driver imports and short-lived diagnostic connections stay at the composition root. */
export async function createRequiredBackendReadiness(contract: Pick<BackendsContract, 'databaseUrl' | 'redisUrl'>): Promise<Backends['readiness']> {
  const probes: BackendProbe[] = [];
  if (contract.databaseUrl !== undefined) {
    const { default: pg } = await import('pg');
    probes.push({ name: 'postgres', check: async (signal) => {
      const socket = new Socket();
      const client = new pg.Client({ connectionString: contract.databaseUrl, stream: () => socket, connectionTimeoutMillis: BACKEND_READINESS_TIMEOUT_MS, query_timeout: BACKEND_READINESS_TIMEOUT_MS });
      client.on('error', () => undefined);
      const close = () => {
        // Client.end alone can wait on a server that never finishes its handshake.
        socket.destroy();
        void client.end().catch(() => undefined);
      };
      signal.addEventListener('abort', close, { once: true });
      try {
        signal.throwIfAborted();
        await client.connect();
        await client.query('SELECT 1');
      } finally {
        signal.removeEventListener('abort', close);
        close();
      }
    } });
  }
  if (contract.redisUrl !== undefined) {
    const { Redis } = await import('ioredis');
    probes.push({ name: 'redis', check: async (signal) => {
      const client = new Redis(contract.redisUrl!, {
        lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0,
        retryStrategy: () => null, connectTimeout: BACKEND_READINESS_TIMEOUT_MS, commandTimeout: BACKEND_READINESS_TIMEOUT_MS,
      });
      client.on('error', () => undefined);
      const close = () => {
        client.disconnect(false);
        client.stream?.destroy();
      };
      signal.addEventListener('abort', close, { once: true });
      try {
        signal.throwIfAborted();
        await client.connect();
        await client.ping();
      } finally {
        signal.removeEventListener('abort', close);
        close();
      }
    } });
  }
  return createBackendReadiness(probes);
}

/**
 * Open the backends the contract names. Adapter packages load only in the
 * modes that need them, so the embedded gateway never touches a driver.
 */
export async function createBackendsFromEnv(env: EnvSource, options: BackendsOptions = {}): Promise<Backends> {
  assertCatalogueStartupSettings(env);
  masterKeySaveEnabled(env);
  const installed = options.installed === undefined ? createInstalledCompiledGatewayAuthority() : assertInstalledAuthority(options.installed);
  const contract = resolveBackendsContract(env, options);
  const readiness = await createRequiredBackendReadiness(contract);
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const now = options.now ?? Date.now;
  for (const name of contract.ignored) warn(`[tokedex] ${name} is set but has no effect in ${contract.mode} mode`);
  for (const caution of contract.cautions) warn(`[tokedex] ${caution}`);

  // The file store path is only resolved when a file store is used: with a
  // database the config document and journal live there, and resolving a
  // home-relative default would make an unusable HOME a boot failure.
  const storePath = options.storePath ?? (contract.databaseUrl === undefined ? defaultStorePath() : undefined);
  const closers: Array<() => Promise<void>> = [];
  let closed = false;
  const closeQuietly = async (close: () => Promise<void>, what: string): Promise<void> => {
    await close().catch((error: unknown) => warn(`[tokedex] ${what} did not close cleanly: ${describeError(error)}`));
  };
  const lines: string[] = [];
  let configStore: ConfigStore;
  let auditJournal: AuditJournal | undefined;
  let observability: ObservabilityBackend | undefined;
  let continuationLeaseStore: ContinuationLeaseStore | undefined;
  let responseContinuationStore: ReservableResponseContinuationStore | undefined;
  let providerFileStore: ProviderFileStore | undefined;
  let healthReplication: HealthReplicationOptions | undefined;
  let openAccess: () => Promise<AccessBackends>;
  let openAccessForReview: Backends['openAccessForReview'];
  let accessMigrationPending: Backends['accessMigrationPending'] = async () => undefined;
  let migrate: Backends['migrate'] = async () => ({ applied: [], pending: [] });

  // A step that throws after a closer is registered would otherwise leave
  // its connections open, and an open pool or reconnecting client keeps a
  // short-lived command's process alive.
  let blobStore: ReturnType<typeof createLocalBlobStore>;
  let queues: ReturnType<typeof createInMemoryQueueFactory>;
  try {
    if (contract.databaseUrl !== undefined) {
      const postgres = await import('@tokedex/adapter-postgres');
      const database = postgres.createPostgresDatabase({
        url: contract.databaseUrl,
        schema: contract.databaseSchema,
        ...(contract.databasePoolMax === undefined ? {} : { poolMax: contract.databasePoolMax }),
        onConnectionError: (error) => warn(`[tokedex] a pooled Postgres connection was ended and is dropped: ${describeError(error)}`),
      });
      closers.push(() => database.close());
      const status = await postgres.runMigrations(database.db, database.schema, contract.migrate);
      // The access, limits and alerts namespaces keep their own histories beside the main list.
      const namespaced = [postgres.ACCESS_STORE_MIGRATIONS, postgres.SPEND_STORE_MIGRATIONS, postgres.SPEND_ALERT_STORE_MIGRATIONS];
      const namespacedStatus = [];
      for (const set of namespaced) namespacedStatus.push(await postgres.runNamespacedMigrations(database.db, database.schema, contract.migrate, set));
      migrate = async (mode) => {
        const main = await postgres.runMigrations(database.db, database.schema, mode);
        const applied = [...main.applied];
        const pending = [...main.pending];
        for (const set of namespaced) {
          const each = await postgres.runNamespacedMigrations(database.db, database.schema, mode, set);
          applied.push(...each.applied.map((name) => `${set.namespace}/${name}`));
          pending.push(...each.pending.map((name) => `${set.namespace}/${name}`));
        }
        return { applied, pending };
      };
      lines.push(`config store: postgres ${database.location} (migrations: ${status.applied.length} applied, ${status.pending.length} pending)`);
      configStore = createSplitConfigStore(postgres.createPostgresConfigDocumentPairStore(database.db, { location: database.location, lockedAccess: true }), env, installed, warn);
      if (options.readOnly === true) lines.push('audit journal: not opened (read-only)');
      else {
        const postgresJournal = await postgres.openPostgresAuditJournal(database.db, {
          replicaId: contract.replicaId,
          fingerprintKey: installFingerprintKey(env),
          now: () => new Date(now()),
          retention: {
            ...(contract.journalMaxAgeMs === undefined ? {} : { maxAgeMs: contract.journalMaxAgeMs }),
            ...(contract.journalMaxEvents === undefined ? {} : { maxEvents: contract.journalMaxEvents }),
          },
        });
        auditJournal = postgresJournal;
        await postgresJournal.prune();
        let retentionPass: Promise<void> | undefined;
        const retentionIntervalMs = Math.max(1_000, Math.min(JOURNAL_PRUNE_INTERVAL_MS, contract.journalMaxAgeMs ?? JOURNAL_PRUNE_INTERVAL_MS));
        const retentionTimer = setInterval(() => {
          retentionPass ??= postgresJournal.prune().catch((error: unknown) => {
            warn(`[tokedex] audit journal retention prune failed: ${describeError(error)}`);
          }).finally(() => { retentionPass = undefined; });
        }, retentionIntervalMs);
        retentionTimer.unref();
        closers.push(async () => {
          clearInterval(retentionTimer);
          await retentionPass;
          await postgresJournal.close();
        });
        lines.push('audit journal: postgres (shared, sequence under a row lock)');
      }
      observability = { write: postgres.createPostgresObservabilityWriteStore(database.db), readModel: postgres.createPostgresObservabilityReadModel(database.db) };
      lines.push('observability: postgres');
      if (contract.redisUrl === undefined) {
        continuationLeaseStore = postgres.createPostgresContinuationLeaseStore(database.db, { now });
        responseContinuationStore = postgres.createPostgresResponseContinuationStore(database.db, { now, ...contract.continuationCapacity });
        lines.push('continuation: postgres');
      }
      providerFileStore = postgres.createPostgresProviderFileStore(database.db, { now, ...contract.providerFileCapacity });
      lines.push('files: postgres');
      const [accessStatus, limitsStatus, alertsStatus] = namespacedStatus;
      const store = postgres.createPostgresAccessStore(database.db, { location: database.location, now });
      const spend = postgres.createPostgresSpendStore(database.db, { location: database.location });
      const alerts = postgres.createPostgresSpendAlertStore(database.db, { location: database.location });
      closers.push(() => store.close(), () => spend.close(), () => alerts.close());
      const access: AccessBackends = { store, spend, alerts, backend: 'postgres', spillDir: contract.spendSpillDir };
      openAccess = async () => access;
      openAccessForReview = async () => ({ store, close: async () => {} });
      lines.push(`access store: postgres (migrations: ${accessStatus!.applied.length} applied, ${accessStatus!.pending.length} pending)`);
      lines.push(`spend ledger: postgres (migrations: ${limitsStatus!.applied.length} applied, ${limitsStatus!.pending.length} pending)`);
      lines.push(`spend alerts: postgres (migrations: ${alertsStatus!.applied.length} applied, ${alertsStatus!.pending.length} pending)`);
      lines.push(`unwritten spend: ${contract.spendSpillDir}`);
    } else {
      configStore = createSplitConfigStore(createFileDocumentPairStore(storePath!), env, installed, warn);
      lines.push(`config store: file ${storePath}`);
      lines.push('audit journal: file (single writer)');
      lines.push('observability: embedded sqlite');
      const accessPath = accessStorePath(env, dirname(storePath ?? defaultStorePath()));
      let opened: Promise<AccessBackends> | undefined;
      // Each try opens every store or none, so a failed one can be tried again.
      const openAll = async (): Promise<AccessBackends> => {
        const [{ openSqliteAccessStore }, { openSqliteSpendStore }, { openSqliteSpendAlertStore }] = await Promise.all([
          import('../access/store/sqlite-access-store.js'),
          import('../access/store/sqlite-spend-store.js'),
          import('../access/store/sqlite-spend-alert-store.js'),
        ]);
        // Last opened, first closed, as the backends' own closers run.
        const held: Array<readonly [() => Promise<void>, string]> = [];
        const closeHeld = async () => {
          for (const [close, what] of [...held].reverse()) await closeQuietly(close, what);
        };
        let stores: AccessBackends;
        try {
          const store = await openSqliteAccessStore({ path: accessPath, now });
          held.push([() => store.close(), 'access store']);
          const spend = await openSqliteSpendStore({ path: accessPath, now });
          held.push([() => spend.close(), 'spend ledger']);
          const alerts = await openSqliteSpendAlertStore({ path: accessPath, now });
          held.push([() => alerts.close(), 'spend alert store']);
          stores = { store, spend, alerts, backend: 'sqlite', spillDir: contract.spendSpillDir };
        } catch (error) {
          await closeHeld();
          throw error;
        }
        // A close that ran while they opened has already run the closers it had.
        if (closed) {
          await closeHeld();
          throw new GatewayError('Configuration', 'the backends were closed while the access store was opening');
        }
        closers.push(...held.map(([close]) => close));
        lines.push(`access store: sqlite ${accessPath}`);
        lines.push(`spend ledger: sqlite ${accessPath}`);
        lines.push(`spend alerts: sqlite ${accessPath}`);
        lines.push(`unwritten spend: ${contract.spendSpillDir}`);
        return stores;
      };
      // With no -wal file the store is read as immutable, so a gateway that starts writing during the read could
      // tear it. The file is stamped around the read; a changed stamp reads once more, then refuses.
      openAccessForReview = async () => {
        const { openSqliteAccessStore } = await import('../access/store/sqlite-access-store.js');
        const stamp = () => {
          if (existsSync(`${accessPath}-wal`)) return 'shared';
          try { const { size, mtimeMs } = statSync(accessPath); return `${size}:${mtimeMs}`; } catch { return 'missing'; }
        };
        const readOnce = async (query: Parameters<AccessStore['load']>[0]) => {
          const before = stamp();
          const store = await openSqliteAccessStore({ path: accessPath, now, readOnly: true });
          try {
            const loaded = await store.load(query);
            return before === 'shared' || stamp() === before ? loaded : undefined;
          } finally { await store.close(); }
        };
        return { store: { async load(query) {
          const loaded = await readOnce(query) ?? await readOnce(query);
          if (loaded === undefined) throw new GatewayError('Configuration', 'the access store changed while the catalogue review read it');
          return loaded;
        } }, close: async () => {} };
      };
      accessMigrationPending = async () => {
        if (opened !== undefined) return undefined;
        const [{ openOwnerOnlyDatabase }, { assertNamespacedSqliteSchemaCurrent }, { ACCESS_SQLITE_MIGRATIONS }, { SPEND_SQLITE_MIGRATIONS }, { SPEND_ALERT_SQLITE_MIGRATIONS }] = await Promise.all([
          import('../sqlite/owner-only-database.js'),
          import('../sqlite/namespaced-migrations.js'),
          import('../access/store/sqlite-access-store.js'),
          import('../access/store/sqlite-spend-store.js'),
          import('../access/store/sqlite-spend-alert-store.js'),
        ]);
        try {
          const db = await openOwnerOnlyDatabase({ path: accessPath, synchronous: 'FULL', readOnly: true, initialize: (handle) => {
            assertNamespacedSqliteSchemaCurrent(handle, 'access', ACCESS_SQLITE_MIGRATIONS);
            assertNamespacedSqliteSchemaCurrent(handle, 'limits', SPEND_SQLITE_MIGRATIONS);
            assertNamespacedSqliteSchemaCurrent(handle, 'alerts', SPEND_ALERT_SQLITE_MIGRATIONS);
          } });
          db.close();
          return undefined;
        } catch (error) {
          return `the access store at ${accessPath} is not current (${describeError(error)})`;
        }
      };
      openAccess = () => {
        opened ??= openAll().catch((error: unknown) => {
          opened = undefined;
          throw error;
        });
        return opened;
      };
    }

    // A read, such as catalogue check before an upgrade, needs no fleet state: Redis is not opened, so its outage
    // (or a Redis the upgrade brings) does not fail the read.
    if (contract.redisUrl !== undefined && options.readOnly === true) {
      lines.push('continuation: not opened (read-only)');
    } else if (contract.redisUrl !== undefined) {
      const redisAdapter = await import('@tokedex/adapter-redis');
      const client = redisAdapter.createRedisClient({ url: contract.redisUrl, keyPrefix: contract.redisKeyPrefix });
      closers.push(() => client.close());
      await client.redis.ping();
      continuationLeaseStore = redisAdapter.createRedisContinuationLeaseStore(client, { now });
      responseContinuationStore = redisAdapter.createRedisResponseContinuationStore(client, { now, ...contract.continuationCapacity });
      healthReplication = {
        store: redisAdapter.createRedisHealthStateStore(client, { staleAfterMs: contract.healthSyncIntervalMs * 10 }),
        replicaId: contract.replicaId,
        intervalMs: contract.healthSyncIntervalMs,
        warn: (message, error) => warn(`${message}: ${error instanceof Error ? error.message : String(error)}`),
      };
      lines.push(`continuation: redis ${client.location}`);
      lines.push(`fleet health: redis (replica ${contract.replicaId}, every ${contract.healthSyncIntervalMs} ms)`);
    } else if (contract.databaseUrl === undefined) {
      lines.push('continuation: in-memory (single process)');
    }
    if (healthReplication === undefined) lines.push('fleet health: per replica');
    if (providerFileStore === undefined) lines.push('files: in-memory (single process)');

    blobStore = createLocalBlobStore(contract.blobDir, now);
    lines.push(`blob store: local ${contract.blobDir}`);
    queues = createInMemoryQueueFactory({ now });
    lines.push('queue: in-memory');
  } catch (error) {
    closed = true;
    for (const closer of [...closers].reverse()) await closeQuietly(closer, 'a backend');
    throw error;
  }

  return {
    mode: contract.mode,
    contract,
    readiness,
    configStore,
    ...(auditJournal === undefined ? {} : { auditJournal }),
    journalDir: join(storePath === undefined ? join(defaultStateDirSafe(), 'state') : dirname(storePath), 'events'),
    ...(observability === undefined ? {} : { observability }),
    ...(continuationLeaseStore === undefined ? {} : { continuationLeaseStore }),
    ...(responseContinuationStore === undefined ? {} : { responseContinuationStore }),
    ...(providerFileStore === undefined ? {} : { providerFileStore }),
    ...(healthReplication === undefined ? {} : { healthReplication }),
    blobStore,
    queues,
    openAccess: () => openAccess(),
    openAccessForReview: () => openAccessForReview(),
    accessMigrationPending: () => accessMigrationPending(),
    describe: () => lines,
    migrate,
    close: async () => {
      closed = true;
      // Last opened, first closed; every closer runs, and one that fails is logged.
      for (const closer of [...closers].reverse()) await closeQuietly(closer, 'a backend');
    },
  };
}

/** The journal a short-lived control coordinator over these backends records to: the shared one, or the local directory. */
export function coordinatorBackendOf(backends: Backends): { readonly journal?: NonNullable<Backends['auditJournal']>; readonly journalDir?: string } {
  return {
    ...(backends.auditJournal === undefined ? {} : { journal: backends.auditJournal }),
    journalDir: backends.journalDir,
  };
}
