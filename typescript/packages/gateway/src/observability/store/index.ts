// Composition root for the embedded observability store (DASH1).
//
// Ties the three pieces together and owns their lifecycle:
//   - the SQLite store (sqlite-store.ts)         — persistence + migrations + perms
//   - the in-process drain (drain.ts)            — the OtelDrain seam + bounded queue
//   - retention pruning (store.prune)            — age / count / bytes under an
//                                                  injectable clock, on open + timer
//
// The returned handle exposes the `OtelDrain` to hand to the recorder's
// `otelDrains` (so it composes alongside external OTLP drains), the live store
// for the DASH2 read API to query, and a `status()` snapshot for `/status`.

import type { ObservabilityAttributionReadModel, ObservabilityReadModel, ObservabilityWriteStore } from '@tokedex/ports';
import type { OtelDrain } from '../otel.js';
import { serverTextCaptureFromEnv } from '../text-capture.js';
import { createSqliteReadModel } from '../read-api/sqlite-read-model.js';
import { createEmbeddedStoreDrain } from './drain.js';
import type { IngestHealth, RetentionBounds, StoreStats } from './records.js';
import { openObservabilityStore } from './sqlite-store.js';
import type { ObservabilityStore } from './sqlite-store.js';

export { defaultObservabilityStorePath } from './sqlite-store.js';
export type { ObservabilityStore } from './sqlite-store.js';
export type { StoredCall, StoreStats, IngestHealth, RetentionBounds } from './records.js';

// Defaults per DASH1: 30 days, 512 MiB, no explicit trace cap.
const DEFAULT_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;
const DEFAULT_PRUNE_INTERVAL_MS = 60_000;

export interface EmbeddedObservabilityOptions {
  // Store file path; defaults beside the config store
  // (~/.tokedex/observability.sqlite). `:memory:` for ephemeral/testing.
  readonly path?: string;
  // Server-side text-capture master switch. Default OFF — no prompt/completion/
  // tool text is persisted unless an operator turns this on.
  readonly captureText?: boolean;
  readonly queueCapacity?: number;
  readonly batchSize?: number;
  readonly flushIntervalMs?: number;
  readonly retention?: {
    readonly maxAgeSeconds?: number | null;
    readonly maxBytes?: number | null;
    readonly maxTraces?: number | null;
  };
  readonly pruneIntervalMs?: number;
  // Injectable clock — every retention decision reads this, so pruning is
  // deterministic under test.
  readonly now?: () => Date;
  readonly warn?: (message: string, error: unknown) => void;
}

// A snapshot the read API maps onto the wire `StoreStatus` DTO in DASH2. Kept as
// internal record types here so DASH1 stays decoupled from the (still-in-flux)
// DTO module.
export interface EmbeddedStoreStatus {
  readonly enabled: true;
  readonly captureText: boolean;
  readonly stats: StoreStats;
  readonly retention: RetentionBounds;
  readonly ingest: IngestHealth;
}

/**
 * The observability RUNTIME over any backend: the drain the recorder feeds,
 * the write store behind it, the read model the API queries, retention on a
 * timer, and the status snapshot. The composition root builds one over the
 * embedded SQLite store or over a shared backend's write store and read
 * model.
 */
export interface ObservabilityRuntime {
  readonly drain: OtelDrain;
  readonly write: ObservabilityWriteStore;
  readonly readModel: ObservabilityReadModel & ObservabilityAttributionReadModel;
  readonly captureText: boolean;
  readonly retention: RetentionBounds;
  status(): Promise<EmbeddedStoreStatus>;
  // Force-write any queued calls (test/shutdown seam).
  flush(): number;
  // Run retention now; returns traces deleted.
  prune(): Promise<number>;
  close(): Promise<void>;
}

/** The runtime over the embedded SQLite store, whose handle tests assert on directly. */
export interface EmbeddedObservability extends ObservabilityRuntime {
  readonly store: ObservabilityStore;
}

export interface ObservabilityBackend {
  readonly write: ObservabilityWriteStore;
  /** Every backend serves the attributed reads too, which user management's reports use. */
  readonly readModel: ObservabilityReadModel & ObservabilityAttributionReadModel;
}

export type ObservabilityRuntimeOptions = Omit<EmbeddedObservabilityOptions, 'path'>;

export async function createObservabilityRuntime(backend: ObservabilityBackend, options: ObservabilityRuntimeOptions = {}): Promise<ObservabilityRuntime> {
  const now = options.now ?? (() => new Date());
  const captureText = options.captureText === true;
  const retention: RetentionBounds = {
    maxAgeSeconds: resolveBound(options.retention?.maxAgeSeconds, DEFAULT_MAX_AGE_SECONDS),
    maxBytes: resolveBound(options.retention?.maxBytes, DEFAULT_MAX_BYTES),
    maxTraces: options.retention?.maxTraces ?? null,
  };
  const warn =
    options.warn ??
    ((message: string, error: unknown): void => {
      // eslint-disable-next-line no-console
      console.warn(message, error);
    });
  const drain = createEmbeddedStoreDrain(backend.write, {
    masterCapture: captureText,
    ...(options.queueCapacity !== undefined ? { queueCapacity: options.queueCapacity } : {}),
    ...(options.batchSize !== undefined ? { batchSize: options.batchSize } : {}),
    ...(options.flushIntervalMs !== undefined ? { flushIntervalMs: options.flushIntervalMs } : {}),
    warn,
  });

  async function prune(): Promise<number> {
    return backend.write.prune(now(), retention);
  }

  // Prune on open (fold away anything already expired), then on a recurring
  // timer. The timer is unref'd so it never keeps the process alive. A failed
  // timer prune is reported, never thrown into the event loop.
  await prune();
  const pruneTimer = setInterval(() => {
    prune().catch((error: unknown) => warn('[tokedex] observability retention prune failed', error));
  }, options.pruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS);
  pruneTimer.unref?.();

  async function status(): Promise<EmbeddedStoreStatus> {
    return { enabled: true, captureText, stats: await backend.write.stats(), retention, ingest: drain.health() };
  }

  async function close(): Promise<void> {
    clearInterval(pruneTimer);
    drain.stop();
    // A shared backend writes the final batch asynchronously; wait for it
    // before the store (and, after this, its connection pool) goes away.
    await drain.settled();
    await backend.write.close();
  }

  return { drain: drain.drain, write: backend.write, readModel: backend.readModel, captureText, retention, status, flush: drain.flush, prune, close };
}

export async function createEmbeddedObservability(
  options: EmbeddedObservabilityOptions = {}
): Promise<EmbeddedObservability> {
  const store = await openObservabilityStore({ ...(options.path !== undefined ? { path: options.path } : {}) });
  const { path: _path, ...runtimeOptions } = options;
  const runtime = await createObservabilityRuntime({ write: store, readModel: createSqliteReadModel(store.db) }, runtimeOptions);
  return { ...runtime, store };
}

function resolveBound(value: number | null | undefined, fallback: number): number | null {
  if (value === null) return null; // explicit opt-out
  if (value === undefined) return fallback;
  return value;
}

// --- env wiring -------------------------------------------------------------

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);
// Only ever consulted for the "typo'd value" diagnostic below — never for the
// decision itself, which is truthy-or-nothing.
const FALSY = new Set(['0', 'false', 'no', 'off']);

function isEnabled(value: string | undefined): boolean {
  return value !== undefined && TRUTHY.has(value.trim().toLowerCase());
}

// The canonical global observability switch, plus the original store-only
// spelling kept as a permanent alias (no deprecation, no removal) so existing
// deployments keep working. Canonical wins outright when both are present.
export const OBSERVABILITY_ENV_VAR = 'TOKEDEX_OBSERVABILITY';
export const OBSERVABILITY_ENV_VAR_ALIAS = 'TOKEDEX_OBSERVABILITY_STORE';

// Which layer decided the global switch. `default` means nothing asked for it
// either way — the difference matters at startup: an IMPLICIT default fails open
// if the store can't be opened, an EXPLICIT `env`/`config` request fails loud.
export interface ObservabilityEnablement {
  readonly enabled: boolean;
  readonly source: 'env' | 'config' | 'default';
}

// An env var counts as "present" only when it is defined AND not
// whitespace-only; an empty value falls through to the next layer.
function presentEnv(env: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const raw = env[name];
  return raw !== undefined && raw.trim() !== '' ? raw : undefined;
}

// The winning env value for the global switch, or `undefined` when neither var
// is present. Canonical beats the alias; the alias is not consulted at all when
// the canonical one is set.
function winningEnv(
  env: Readonly<Record<string, string | undefined>>
): { readonly name: string; readonly raw: string } | undefined {
  const canonical = presentEnv(env, OBSERVABILITY_ENV_VAR);
  if (canonical !== undefined) return { name: OBSERVABILITY_ENV_VAR, raw: canonical };
  const alias = presentEnv(env, OBSERVABILITY_ENV_VAR_ALIAS);
  if (alias !== undefined) return { name: OBSERVABILITY_ENV_VAR_ALIAS, raw: alias };
  return undefined;
}

// The effective startup decision for the global observability switch, following
// the house feature-toggle precedence — built-in default < config file <
// `TOKEDEX_*` env:
//   1. `TOKEDEX_OBSERVABILITY` (or the `_STORE` alias) PRESENT (non-empty) →
//      it DECIDES, with the existing truthy semantics (so `=0`/`=false` force it
//      OFF even if the config says on — an explicit operator override).
//   2. else the config value (`server.observability.enabled`), when set at all.
//   3. else ON (observability records out of the box; an absent config
//      key no longer means off).
// Pure + exported so the precedence is unit-tested and vector-driven directly.
export function resolveObservabilityEnabled(
  env: Readonly<Record<string, string | undefined>>,
  configEnabled: boolean | undefined
): ObservabilityEnablement {
  const winner = winningEnv(env);
  if (winner !== undefined) return { enabled: isEnabled(winner.raw), source: 'env' };
  if (configEnabled !== undefined) return { enabled: configEnabled, source: 'config' };
  return { enabled: true, source: 'default' };
}

// The one mandated startup warning (spec §1): an unrecognized non-empty env value
// resolves to DISABLED (present-decides + not-truthy), and since the default is
// now ON a typo silently turns recording off. Returns the message to route
// through the gateway's `warn` seam, or `undefined` when there is nothing to say.
// Pure so the conformance golden's `warns` flag is computed from the real rule.
export function observabilityEnvWarning(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const winner = winningEnv(env);
  if (winner === undefined) return undefined;
  const normalized = winner.raw.trim().toLowerCase();
  if (TRUTHY.has(normalized) || FALSY.has(normalized)) return undefined;
  return (
    `[tokedex] ${winner.name}="${winner.raw}" is not a recognized boolean — observability is DISABLED. ` +
    `Use 1/true/yes/on or 0/false/no/off.`
  );
}

// Build the embedded store from env, or `undefined` when it's not enabled.
// ON by default; opt OUT via `TOKEDEX_OBSERVABILITY=0` (or the
// `TOKEDEX_OBSERVABILITY_STORE` alias) or the persisted config toggle
// (`configEnabled`, from `server.observability.enabled: false`) — see
// `resolveObservabilityEnabled` for the precedence.
//   TOKEDEX_OBSERVABILITY_STORE_PATH   — override the sqlite path
//   TOKEDEX_OBSERVABILITY_TEXT_CAPTURE — server-side text-capture master switch
//   TOKEDEX_OBSERVABILITY_MAX_AGE_SECONDS / _MAX_BYTES / _MAX_TRACES — retention
/** The runtime options the env names (capture switch, retention), shared by every backend. */
export function observabilityRuntimeOptionsFromEnv(env: Readonly<Record<string, string | undefined>>): ObservabilityRuntimeOptions {
  const maxAgeSeconds = envNumber(env['TOKEDEX_OBSERVABILITY_MAX_AGE_SECONDS']);
  const maxBytes = envNumber(env['TOKEDEX_OBSERVABILITY_MAX_BYTES']);
  const maxTraces = envNumber(env['TOKEDEX_OBSERVABILITY_MAX_TRACES']);
  return {
    captureText: serverTextCaptureFromEnv(env),
    // Only pass overrides that were actually set, so unset ones fall back to the
    // built-in defaults (undefined) rather than disabling the bound (null).
    retention: {
      ...(maxAgeSeconds !== undefined ? { maxAgeSeconds } : {}),
      ...(maxBytes !== undefined ? { maxBytes } : {}),
      ...(maxTraces !== undefined ? { maxTraces } : {}),
    },
  };
}

export async function createEmbeddedObservabilityFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  configEnabled?: boolean
): Promise<EmbeddedObservability | undefined> {
  if (!resolveObservabilityEnabled(env, configEnabled).enabled) return undefined;
  const path = env['TOKEDEX_OBSERVABILITY_STORE_PATH'];
  return createEmbeddedObservability({
    ...(path !== undefined && path !== '' ? { path } : {}),
    ...observabilityRuntimeOptionsFromEnv(env),
  });
}

/** The runtime over a shared backend (a database), with the same env switches as the embedded store. */
export async function createObservabilityRuntimeFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  backend: ObservabilityBackend,
  configEnabled?: boolean
): Promise<ObservabilityRuntime | undefined> {
  if (!resolveObservabilityEnabled(env, configEnabled).enabled) return undefined;
  return createObservabilityRuntime(backend, observabilityRuntimeOptionsFromEnv(env));
}

// Parse a nonnegative safe-integer env override; absent/invalid → undefined (fall back to
// the default), not null (which would disable the bound).
function envNumber(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}
