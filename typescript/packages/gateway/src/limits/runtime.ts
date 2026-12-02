// Limits at boot: the ledger loaded from the spend store and the gate over the
// access holder, both created before the gateway is built (the gateway is handed
// the gate once, like the holder), so they survive every rebuild. The timers
// (flush, refresh, prune, the admission leak sweep) start with the access
// runtime and stop before the stores close.

import { GatewayError, type EnvSource } from '@tokedex/engine';
import type { SpendScope, SpendStore } from '@tokedex/ports';
import type { AccessAuthority } from '../auth/access-types.js';
import { createLimitsGate, DEFAULT_MAX_IN_FLIGHT_PER_KEY, DEFAULT_MAX_IN_FLIGHT_PER_SCOPE, type LimitsGateRuntime } from './gate.js';
import {
  DEFAULT_SPEND_MAX_STALENESS_MS, DEFAULT_SPEND_SYNC_INTERVAL_MS, SPEND_SETTLEMENT_RETENTION_MS, UNPRICED_SETTLEMENT_RETENTION_MS, openSpendLedger,
  type LedgerMode, type SpendLedger, type SpendLedgerOptions,
} from './ledger.js';

export const SPEND_SYNC_INTERVAL_ENV = 'TOKEDEX_SPEND_SYNC_INTERVAL_MS';
export const SPEND_MAX_STALENESS_ENV = 'TOKEDEX_SPEND_MAX_STALENESS_MS';
export const LIMITS_MAX_IN_FLIGHT_ENV = 'TOKEDEX_LIMITS_MAX_IN_FLIGHT_PER_KEY';
export const LIMITS_MAX_IN_FLIGHT_SCOPE_ENV = 'TOKEDEX_LIMITS_MAX_IN_FLIGHT_PER_SCOPE';

/**
 * Settlements are kept a little over a month (`SPEND_SETTLEMENT_RETENTION_MS`);
 * day counters a little over a year, and unpriced attempts as long, so a
 * price set later still lands in their days.
 */
const DAY_COUNTER_RETENTION_MS = UNPRICED_SETTLEMENT_RETENTION_MS;
const PRUNE_INTERVAL_MS = 60 * 60_000;
// Node reduces a longer timer delay to 1 ms instead of waiting longer.
const MAX_SYNC_INTERVAL_MS = 2_147_483_647;

export interface LimitsRuntime {
  readonly gate: LimitsGateRuntime;
  readonly ledger: SpendLedger;
  readonly spend: SpendStore;
  /** Rate buckets are per replica; nothing shares them across replicas yet. */
  readonly rateScope: 'replica';
  readonly maxInFlightPerKey: number;
  /** Shared by every key under a budgeted user, workspace or org. */
  readonly maxInFlightPerScope: number;
  /** A scope's lifetime counter now: the baseline a new `total` budget counts from. */
  baseline(scope: SpendScope): number;
  start(): void;
  close(): Promise<void>;
}

function positiveInteger(env: EnvSource, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new GatewayError('Configuration', `${name} must be a positive integer (got "${raw}")`);
  return value;
}

export interface LimitsRuntimeOptions {
  readonly spend: SpendStore;
  /** `shared` when other replicas write the same spend store (Postgres). */
  readonly mode: LedgerMode;
  /** Where spend the store has not taken is kept across a restart, and for which store (`SpendLedgerOptions.spill`). */
  readonly spill?: SpendLedgerOptions['spill'];
  readonly authority: AccessAuthority;
  readonly env: EnvSource;
  readonly now?: () => number;
  readonly warn?: (message: string) => void;
}

/**
 * Fails the boot when the spend store cannot be read, or cannot take the
 * spend an earlier start kept unwritten: budgets would otherwise start
 * without it.
 */
export async function openLimitsRuntime(options: LimitsRuntimeOptions): Promise<LimitsRuntime> {
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const syncIntervalMs = positiveInteger(options.env, SPEND_SYNC_INTERVAL_ENV, DEFAULT_SPEND_SYNC_INTERVAL_MS);
  if (syncIntervalMs > MAX_SYNC_INTERVAL_MS) throw new GatewayError('Configuration', `${SPEND_SYNC_INTERVAL_ENV} must be at most ${MAX_SYNC_INTERVAL_MS} milliseconds`);
  const maxStalenessMs = positiveInteger(options.env, SPEND_MAX_STALENESS_ENV, DEFAULT_SPEND_MAX_STALENESS_MS);
  const maxInFlightPerKey = positiveInteger(options.env, LIMITS_MAX_IN_FLIGHT_ENV, DEFAULT_MAX_IN_FLIGHT_PER_KEY);
  const maxInFlightPerScope = positiveInteger(options.env, LIMITS_MAX_IN_FLIGHT_SCOPE_ENV, DEFAULT_MAX_IN_FLIGHT_PER_SCOPE);
  let ledger: SpendLedger;
  try {
    ledger = await openSpendLedger({
      store: options.spend, mode: options.mode, now, syncIntervalMs, maxStalenessMs, warn,
      ...(options.spill === undefined ? {} : { spill: options.spill }),
    });
  } catch (error) {
    throw new GatewayError('Configuration', `the spend ledger at ${options.spend.location} could not be loaded, so budgets cannot be enforced and the gateway will not serve: ${error instanceof Error ? error.message : String(error)}`);
  }
  const gate = createLimitsGate({
    authority: options.authority, ledger, maxInFlightPerKey, maxInFlightPerScope, now, warn,
  });
  let prune: ReturnType<typeof setInterval> | undefined;
  return {
    gate,
    ledger,
    spend: options.spend,
    rateScope: 'replica',
    maxInFlightPerKey,
    maxInFlightPerScope,
    baseline: (scope) => ledger.spent(scope, 'total', now()),
    start() {
      ledger.start();
      gate.start();
      if (prune !== undefined) return;
      prune = setInterval(() => {
        const at = now();
        void options.spend.prune({ settlementsBefore: at - SPEND_SETTLEMENT_RETENTION_MS, unpricedSettlementsBefore: at - UNPRICED_SETTLEMENT_RETENTION_MS, dayCountersBefore: at - DAY_COUNTER_RETENTION_MS })
          .catch((error: unknown) => warn(`[tokedex] old spend settlements could not be pruned: ${error instanceof Error ? error.message : String(error)}`));
      }, PRUNE_INTERVAL_MS);
      prune.unref?.();
    },
    async close() {
      if (prune !== undefined) clearInterval(prune);
      gate.stop();
      await ledger.close();
    },
  };
}
