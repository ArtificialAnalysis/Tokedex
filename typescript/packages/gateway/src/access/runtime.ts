// User Management at boot, in the two halves the standalone runtime needs.
//
// `bootAccessAuthority` runs before the gateway is built: it opens the store,
// loads it (fail closed: a store that cannot be read is a boot failure, never
// a gateway that silently forgets revocations), refuses one holding a record
// this build could not write back, and creates the one authority holder every
// build of the gateway is handed.
// `startAccessRuntime` runs once the audited coordinator exists: the service,
// replication for a shared store, the last-use flusher and the sweep of
// expired ephemeral records (sessions nobody presents again).
//
// The spend ledger and the limits gate are opened at boot beside the holder,
// because the gateway is handed the gate when it is built; their timers start
// with the runtime. The spend-alert store is opened with the others and only
// passed through: what reads and writes it runs beside the control plane,
// never on the request path.

import { GatewayError, type EnvSource } from '@tokedex/engine';
import type { AccessStore, SpendAlertStore, SpendStore } from '@tokedex/ports';
import type { MutationCoordinator } from '../control-plane/mutation-coordinator.js';
import { createAccessAuthorityHolder } from './authority-holder.js';
import { assertKeyShape, describeError, type AccessAuthorityHolder } from './contract/index.js';
import { startAccessReplication, type AccessReplication } from './replication.js';
import { createAccessService, loadAccessModel, type AccessService } from './service.js';
import { ACCESS_NAMESPACES, type AccessModel } from './snapshot-builder.js';
import { createCoarseUsageRecorder, startUsageFlusher, type CoarseUsageRecorder, type UsageFlusher } from './usage-recorder.js';
import type { WorkspacesState } from './workspaces/index.js';
import { openLimitsRuntime, type LimitsRuntime } from '../limits/runtime.js';

/** The stores the composition root opened for User Management, handed to the standalone runtime. */
export interface AccessStores {
  readonly store: AccessStore;
  readonly spend: SpendStore;
  readonly alerts: SpendAlertStore;
  /** Other replicas write the same spend store (Postgres): the ledger follows them instead of being the truth. */
  readonly spendShared?: boolean;
  /** Where spend the store has not taken is kept across a restart; without one it lives in the process alone. */
  readonly spendSpillDir?: string;
}

export interface BootedAccessAuthority {
  readonly stores: AccessStores;
  readonly holder: AccessAuthorityHolder<WorkspacesState>;
  readonly initial: AccessModel;
  readonly recorder: CoarseUsageRecorder;
  /** The ledger, and the gate the gateway is handed. */
  readonly limits: LimitsRuntime;
}

export interface AccessRuntime {
  readonly holder: AccessAuthorityHolder<WorkspacesState>;
  readonly service: AccessService;
  readonly spend: SpendStore;
  readonly alertStore: SpendAlertStore;
  readonly limits: LimitsRuntime;
  /** Present when the store is shared with other replicas. */
  readonly replication?: AccessReplication;
  /** How long another replica may keep serving a key this one changed: one poll, and 0 with one writer. */
  readonly propagationBoundMs: number;
  readonly usage: UsageFlusher;
  /** Stops polling and sweeps and writes the last noted key uses; the stores belong to the composition root. */
  close(): Promise<void>;
}

export interface BootOptions {
  /** Where the ledger's knobs are read (`TOKEDEX_SPEND_*`, `TOKEDEX_LIMITS_*`). */
  readonly env?: EnvSource;
  readonly clock?: () => number;
  readonly warn?: (message: string) => void;
}

/** How many records a refused boot names; the rest are counted. */
const UNWRITABLE_NAMED = 5;

/**
 * The records this build could not write back: keys the contract would
 * refuse to rewrite (`assertKeyShape`), and entities in a namespace nothing
 * here loads. Such a key still authenticates from the snapshot, but no
 * revoke, disable or rotation of it could ever be written, so it could not be
 * stopped; such an entity is authority the gateway would silently ignore.
 */
function unwritableRecords(namespaces: readonly string[], model: AccessModel): readonly string[] {
  const problems = namespaces.filter((namespace) => !ACCESS_NAMESPACES.includes(namespace)).map((namespace) => `records in the namespace "${namespace}", which this build does not read`);
  for (const record of model.records.values()) {
    try {
      assertKeyShape(record);
    } catch (error) {
      problems.push(`key ${record.keyId}: ${describeError(error)}`);
    }
  }
  return problems;
}

export async function bootAccessAuthority(
  stores: AccessStores,
  now: number,
  bootOptions: BootOptions = {},
): Promise<BootedAccessAuthority> {
  const { store } = stores;
  let storeId: string;
  try {
    ({ storeId } = await store.revision());
  } catch (error) {
    throw new GatewayError('Configuration', `the access store at ${store.location} could not be opened, so the gateway will not serve: ${describeError(error)}`);
  }
  let initial: AccessModel;
  let namespaces: readonly string[];
  try {
    namespaces = await store.entityNamespaces();
    initial = await loadAccessModel(store, now);
  } catch (error) {
    throw new GatewayError('Configuration', `the access store at ${store.location} could not be read, so the gateway will not serve: ${describeError(error)}`);
  }
  // Every stored record is one this build can write back, or nothing is served from the store.
  const unwritable = unwritableRecords(namespaces, initial);
  if (unwritable.length > 0) {
    const named = unwritable.slice(0, UNWRITABLE_NAMED).join('; ');
    const more = unwritable.length > UNWRITABLE_NAMED ? `; and ${unwritable.length - UNWRITABLE_NAMED} more` : '';
    throw new GatewayError(
      'Configuration',
      `the access store at ${store.location} holds records this build cannot write back, so the gateway will not serve: ${named}${more}.`,
    );
  }
  const recorder = createCoarseUsageRecorder();
  const holder = createAccessAuthorityHolder(initial.snapshot, recorder);
  const limits = await openLimitsRuntime({
    spend: stores.spend,
    mode: stores.spendShared === true ? 'shared' : 'authoritative',
    // The spend ledger shares the access store's database or file, so its id
    // names the ledger however the database is reached or the file is moved.
    ...(stores.spendSpillDir === undefined ? {} : { spill: { dir: stores.spendSpillDir, storeId } }),
    authority: holder,
    env: bootOptions.env ?? {},
    ...(bootOptions.clock === undefined ? {} : { now: bootOptions.clock }),
    ...(bootOptions.warn === undefined ? {} : { warn: bootOptions.warn }),
  });
  return { stores, holder, initial, recorder, limits };
}

/**
 * Release what user management holds for a start being torn down: the
 * runtime, or, when the start failed before there was one, the ledger and
 * gate the boot opened. The stores belong to the composition root.
 */
export async function closeAccess(boot: BootedAccessAuthority | undefined, runtime: AccessRuntime | undefined): Promise<void> {
  if (runtime !== undefined) await runtime.close();
  else await boot?.limits.close();
}

export interface AccessRuntimeOptions {
  readonly env: EnvSource;
  /** Absent: mutations run unaudited (embedders and tests). */
  readonly coordinator?: MutationCoordinator;
  /**
   * Whether other replicas write the same store, and how often to follow
   * them. A shared store with no positive interval is refused: a key disabled
   * or revoked on another replica would keep working here until this one
   * restarts or makes a change of its own.
   */
  readonly shared: boolean;
  readonly pollIntervalMs: number;
  /** Test seam: start no poll timer, so a shared store is polled only when the test asks (`replication.poll()`) or a write catches up. */
  readonly manualPolls?: boolean;
  /** How often expired ephemeral records are deleted; defaults to five minutes. */
  readonly pruneIntervalMs?: number;
  readonly now?: () => number;
  readonly warn?: (message: string) => void;
}

export const EPHEMERAL_PRUNE_INTERVAL_MS = 5 * 60_000;
export const EPHEMERAL_PRUNE_BATCH = 1000;
// A store that kept answering full batches (a writer stamping records already
// expired) would otherwise hold one sweep forever; the next picks up the rest.
const EPHEMERAL_PRUNE_MAX_BATCHES = 1000;

/**
 * One sweep: every record expired by `at`, a batch at a time, yielding
 * between batches. Strangers write these records (each failed sign-in counts
 * into two throttle counters, each SSO start writes a transaction), and a
 * fixed batch per interval fell behind whenever they wrote faster, so the
 * table grew by the difference for as long as they kept on. Deleting whatever
 * expired since the last sweep bounds the table by what was written within
 * the longest expiry. What is written while it runs expires after `at`, so
 * it ends.
 */
export async function sweepExpiredEphemeral(store: AccessStore, at: string): Promise<number> {
  let pruned = 0;
  for (let batch = 0; batch < EPHEMERAL_PRUNE_MAX_BATCHES; batch += 1) {
    const deleted = await store.ephemeral.pruneExpired(at, EPHEMERAL_PRUNE_BATCH);
    pruned += deleted;
    if (deleted < EPHEMERAL_PRUNE_BATCH) break;
    // A batch of the embedded store is a synchronous delete: let requests in between.
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return pruned;
}

/**
 * Expired sessions, throttles and transactions are invisible to every read,
 * but a record nobody presents again is never deleted by a read either; this
 * bounds the table. Every replica sweeps, which is harmless: a delete of an
 * expired row is the same whoever makes it. A failing store warns once until
 * a sweep succeeds again.
 */
function startEphemeralPruning(store: AccessStore, intervalMs: number, now: () => number, warn: (message: string) => void): ReturnType<typeof setInterval> {
  let failing = false;
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void sweepExpiredEphemeral(store, new Date(now()).toISOString())
      .then(() => {
        failing = false;
      }, (error: unknown) => {
        if (!failing) warn(`[tokedex] expired sessions could not be pruned from the access store; retrying every ${Math.round(intervalMs / 1000)} s: ${describeError(error)}`);
        failing = true;
      })
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref?.();
  return timer;
}

export async function startAccessRuntime(boot: BootedAccessAuthority, options: AccessRuntimeOptions): Promise<AccessRuntime> {
  if (options.shared && !(options.pollIntervalMs > 0)) {
    throw new GatewayError(
      'Configuration',
      'the access store is shared with other replicas, so TOKEDEX_CONFIG_POLL_INTERVAL_MS must be positive: unpolled, a replica reads the others\' writes only when it restarts or makes one of its own, so a key disabled or revoked on one replica would keep working on the others',
    );
  }
  const { stores } = boot;
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const service = createAccessService({
    store: stores.store,
    holder: boot.holder,
    initial: boot.initial,
    env: options.env,
    ...(options.coordinator === undefined ? {} : { coordinator: options.coordinator }),
    shared: options.shared,
    now,
    warn,
    spendBaseline: boot.limits.baseline,
  });
  const replication = options.shared
    ? startAccessReplication({ service, intervalMs: options.manualPolls === true ? 0 : options.pollIntervalMs, now, warn })
    : undefined;
  const usage = startUsageFlusher({ recorder: boot.recorder, store: stores.store.usage, now, warn });
  const pruning = startEphemeralPruning(stores.store, options.pruneIntervalMs ?? EPHEMERAL_PRUNE_INTERVAL_MS, now, warn);
  boot.limits.start();
  return {
    holder: boot.holder,
    service,
    spend: stores.spend,
    alertStore: stores.alerts,
    limits: boot.limits,
    ...(replication === undefined ? {} : { replication }),
    propagationBoundMs: replication === undefined ? 0 : options.pollIntervalMs,
    usage,
    async close() {
      replication?.stop();
      clearInterval(pruning);
      const failures: unknown[] = [];
      // The ledger last, so every settlement is written before the stores close.
      for (const step of [() => usage.stop(), () => boot.limits.close()]) {
        try {
          await step();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) throw new AggregateError(failures, 'user management did not shut down cleanly');
    },
  };
}
