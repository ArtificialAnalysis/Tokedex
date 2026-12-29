import type { ObservabilityBase, AuditSink } from '../../observability/request-context.js';
import type { CompiledGatewayAuthConfiguration, CompiledGatewaySnapshotInput } from './snapshot.js';
import {
  type EnvSource,
  type ReservableResponseContinuationStore,
  type PublicToolReplayStore,
  type HealthTracker,
  GatewayError,
  DEFAULT_CONTINUATION_TTL_MS,
  createInMemoryResponseContinuationStore,
  ResponseContinuationStoreUnavailableError,
  type StoredResponseContinuation,
  type ResponseContinuationWriteReservation,
} from '@tokedex/engine';
import type { GatewayObservability } from '../../observability/observability-recorder.js';
import type { Sink } from '@tokedex/core';
import { type GatewayLogger, defaultLogger } from '../../logging/logger.js';
import { type ReleaseIdentity, type StatusRouteDeps, releaseIdentity } from '../../status/routes.js';
import type { GatewayUserManagement, LimitsGate } from '../../limits/port.js';
import type { CompiledFailureMetadata } from '../errors.js';
import type { ProviderFileStore } from '@tokedex/ports';
import type { AccessAuthority, KeyUsageRecorder } from '../../auth/access-types.js';
import { validateAuthConfiguration } from '../../config/validate-auth.js';
import { VERIFIER_ROOT_ENV, VERIFIER_ROOT_DIR_ENV } from '../../auth/verifier-root.js';
import { DEFAULT_MAX_REQUEST_BYTES } from '../../config/request-body-limit.js';

/**
 * A request's observability context with nothing its caller chose: no trace it
 * named, and the gateway's default for whether it is recorded, since a caller
 * that has not authenticated may not opt its refusal out of the record.
 */
export function withoutCallerChoices({ trajectoryId: _trajectoryId, traceId: _traceId, session: _session, ...context }: ObservabilityBase, traceByDefault: boolean): ObservabilityBase {
  return { ...context, traceEnabled: traceByDefault };
}

interface GatewayInputsSnapshot {
  readonly tenantId: string;
  readonly auth: CompiledGatewayAuthConfiguration;
  readonly authEnv: EnvSource;
  readonly maxRequestBytes: number;
  readonly responseContinuations: ReservableResponseContinuationStore;
  readonly publicToolReplayStore?: PublicToolReplayStore;
  readonly now: () => number;
  readonly continuationTtlMs: number;
  readonly observability?: GatewayObservability;
  readonly observabilityEnabled: boolean;
  readonly traceByDefault: boolean;
  readonly sinks: readonly Sink[];
  readonly audit?: AuditSink;
  readonly basePath?: string;
  readonly logger: GatewayLogger;
  readonly upstreamErrorMessages: boolean;
  readonly modelGroupAdmissionLog: boolean;
  readonly release: ReleaseIdentity;
  readonly readiness?: StatusRouteDeps['readiness'];
  readonly userManagement?: GatewayUserManagement;
}

export interface CompiledGatewayDeps extends CompiledGatewaySnapshotInput {
  /** Private qualification seam; receives only closed, metadata-only failure facts. */
  readonly onQualificationFailure?: (metadata: CompiledFailureMetadata) => void;
  readonly tenantId: string;
  readonly auth: CompiledGatewayAuthConfiguration;
  /** The environment used only for bearer-verifier checks, never provider credentials. */
  readonly authEnv: EnvSource;
  /** Maximum decoded request-body bytes; `0` disables this gateway-side cap. */
  readonly maxRequestBytes?: number;
  /** Owner-scoped native Responses handle records; defaults to process-local storage. */
  readonly responseContinuationStore?: ReservableResponseContinuationStore;
  /** Who owns each Gemini file uploaded through this gateway; defaults to process-local storage. */
  readonly providerFileStore?: ProviderFileStore;
  /**
   * The origin callers reach this gateway at (`TOKEDEX_PUBLIC_URL`), for the
   * upload URLs it hands out; absent means the request's own origin, which
   * behind a TLS-terminating proxy names the inner hop.
   */
  readonly publicOrigin?: string;
  readonly continuationTtlMs?: number;
  readonly now?: () => number;
  readonly observability?: GatewayObservability;
  readonly observabilityEnabled?: boolean;
  readonly traceByDefault?: boolean;
  /** Structured, metadata-only terminal request records. */
  readonly logger?: GatewayLogger;
  /** Core sinks fed metadata for every canonical call, whatever the observability switch says. */
  readonly sinks?: ReadonlyArray<Sink>;
  /**
   * The verbatim public request and the serving provider's native response
   * of every call a provider served, keyed by the gateway's response id: the
   * buffered body, or a stream's native events, recorded once the stream is
   * complete. Configuring it is what turns native capture on; the payload
   * reaches nothing else.
   */
  readonly audit?: AuditSink;
  /** Invoked once with the health tracker every admitted Engine reports to. */
  readonly onTracker?: (tracker: HealthTracker) => void;
  /** Mount prefix for embedding, e.g. `/api/ai` under a Next.js catch-all route. */
  readonly basePath?: string;
  /** See `GatewayConfig.upstreamErrorMessages`; absent means on, as there. */
  readonly upstreamErrorMessages?: boolean;
  /**
   * Diagnostic, off unless a composition turns it on: each ModelGroup
   * request's log line also carries `requestDigest` and every candidate's
   * admission (`modelGroupAdmissions`). The endpoint harness turns it on to
   * tie admissions to the requests its cells sent.
   */
  readonly modelGroupAdmissionLog?: boolean;
  /** Served on `/readyz` and `/version`; absent reports a local, unversioned build. */
  readonly release?: ReleaseIdentity;
  /** Required state-backend probes supplied by the host composition. */
  readonly readiness?: StatusRouteDeps['readiness'];
  /**
   * User Management's access snapshot and budget and rate gate, which a
   * store-mode gateway always hands in. A gateway input like the continuation
   * stores: the same pair across every candidate, so a key mutation swaps what
   * the next request reads without a rebuild, and buckets and in-flight counts
   * survive every candidate. Absent means off, and no response changes.
   */
  readonly userManagement?: GatewayUserManagement;
}

/**
 * The access authority as the gateway holds it: its methods captured now, so a
 * caller-owned object cannot swap them later, and last-use noting that can
 * never fail a request.
 */
function capturedAccessAuthority(supplied: unknown): AccessAuthority {
  const current = typeof supplied === 'object' && supplied !== null ? (supplied as Partial<AccessAuthority>).current : undefined;
  if (typeof current !== 'function') throw new GatewayError('Configuration', 'compiled gateway access must implement current()');
  const usage: unknown = (supplied as Partial<AccessAuthority>).usage;
  if (usage !== undefined && (typeof usage !== 'object' || usage === null || typeof (usage as Partial<KeyUsageRecorder>).record !== 'function')) {
    throw new GatewayError('Configuration', 'compiled gateway access usage must implement record()');
  }
  const record = usage === undefined ? undefined : (usage as KeyUsageRecorder).record;
  // Captured once, like the gateway's other inputs; `authenticate` swallows a
  // recorder that throws, so a noted use never changes how a request is served.
  return Object.freeze({
    current: () => Reflect.apply(current, supplied, []),
    ...(record === undefined ? {} : {
      usage: Object.freeze({
        record: (keyId: string, generation: number, nowMs: number): void => {
          Reflect.apply(record, usage, [keyId, generation, nowMs]);
        },
      }),
    }),
  });
}

/** User Management as the gateway holds it: the authority, then the gate, each captured now. */
function capturedUserManagement(supplied: unknown): GatewayUserManagement | undefined {
  if (supplied === undefined) return undefined;
  if (typeof supplied !== 'object' || supplied === null) throw new GatewayError('Configuration', 'compiled gateway userManagement must carry access and limits');
  const { access, limits } = supplied as Partial<GatewayUserManagement>;
  return Object.freeze({ access: capturedAccessAuthority(access), limits: capturedLimitsGate(limits) });
}

/** The limits gate as the gateway holds it: its methods captured now, like the access authority's. */
function capturedLimitsGate(supplied: unknown): LimitsGate {
  const gate = supplied as Partial<LimitsGate> | null;
  if (typeof gate !== 'object' || gate === null || typeof gate.admit !== 'function' || typeof gate.selfView !== 'function' || typeof gate.estimateInputTokens !== 'function' || typeof gate.priceSnapshot !== 'function' || typeof gate.pricerFor !== 'function') {
    throw new GatewayError('Configuration', 'compiled gateway limits must implement admit, selfView, estimateInputTokens, priceSnapshot and pricerFor');
  }
  const { admit, selfView, estimateInputTokens, priceSnapshot, pricerFor } = gate as LimitsGate;
  return Object.freeze({
    admit: (auth: Parameters<LimitsGate['admit']>[0], options: Parameters<LimitsGate['admit']>[1]) => Reflect.apply(admit, supplied, [auth, options]),
    selfView: (auth: Parameters<LimitsGate['selfView']>[0]) => Reflect.apply(selfView, supplied, [auth]),
    estimateInputTokens: (bodyBytes: number) => Reflect.apply(estimateInputTokens, supplied, [bodyBytes]),
    priceSnapshot: (sources: Parameters<LimitsGate['priceSnapshot']>[0]) => Reflect.apply(priceSnapshot, supplied, [sources]),
    pricerFor: (prices: Parameters<LimitsGate['pricerFor']>[0]) => Reflect.apply(pricerFor, supplied, [prices]),
  });
}

export function snapshotGatewayInputs(deps: CompiledGatewayDeps): GatewayInputsSnapshot {
  validateAuthConfiguration(deps.auth);
  const server = Object.freeze({
    port: deps.auth.server.port,
    masterKeyVerifier: deps.auth.server.masterKeyVerifier,
    ...(deps.auth.server.observability === undefined ? {} : { observability: Object.freeze({ ...deps.auth.server.observability }) }),
  });
  const virtualKeys = deps.auth.virtualKeys?.map((key) => Object.freeze({
    ...(key.keyId === undefined ? {} : { keyId: key.keyId }),
    ...(key.verifier === undefined ? {} : { verifier: key.verifier }),
    ...(key.allowedModels === undefined ? {} : { allowedModels: Object.freeze([...key.allowedModels]) }),
  }));
  // Authentication uses only these verifier-root controls. Do not enumerate a
  // gateway's broader environment: it may expose provider credentials through
  // getters, and compiled admission must precede any provider secret access.
  const verifierRoot = deps.authEnv[VERIFIER_ROOT_ENV];
  const verifierRootDir = deps.authEnv[VERIFIER_ROOT_DIR_ENV];
  const authEnv = Object.freeze({
    ...(verifierRoot === undefined ? {} : { [VERIFIER_ROOT_ENV]: verifierRoot }),
    ...(verifierRootDir === undefined ? {} : { [VERIFIER_ROOT_DIR_ENV]: verifierRootDir }),
  });
  const suppliedMaxRequestBytes: unknown = deps.maxRequestBytes;
  const maxRequestBytes = suppliedMaxRequestBytes === undefined ? DEFAULT_MAX_REQUEST_BYTES : suppliedMaxRequestBytes;
  if (typeof maxRequestBytes !== 'number' || !Number.isSafeInteger(maxRequestBytes) || maxRequestBytes < 0) {
    throw new GatewayError('Configuration', 'compiled gateway maxRequestBytes must be a nonnegative safe integer');
  }
  const suppliedNow: unknown = deps.now ?? Date.now;
  if (typeof suppliedNow !== 'function') throw new GatewayError('Configuration', 'compiled gateway clock must be a function');
  const now = (): number => {
    const value = Reflect.apply(suppliedNow, undefined, []) as unknown;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new GatewayError('Configuration', 'compiled gateway clock must return a nonnegative safe integer');
    }
    return value;
  };
  const suppliedContinuationTtlMs: unknown = deps.continuationTtlMs ?? DEFAULT_CONTINUATION_TTL_MS;
  if (typeof suppliedContinuationTtlMs !== 'number' || !Number.isSafeInteger(suppliedContinuationTtlMs) || suppliedContinuationTtlMs <= 0) {
    throw new GatewayError('Configuration', 'compiled gateway continuationTtlMs must be a positive safe integer');
  }
  const observabilityEnabled = deps.observabilityEnabled !== false;
  const sinks: unknown = deps.sinks ?? [];
  if (!Array.isArray(sinks)) throw new GatewayError('Configuration', 'compiled gateway sinks must be an array');
  const audit: unknown = deps.audit;
  if (audit !== undefined && typeof audit !== 'function') throw new GatewayError('Configuration', 'compiled gateway audit must be a function');
  const basePath: unknown = deps.basePath;
  if (basePath !== undefined && (typeof basePath !== 'string' || !/^(\/[^/?#]+)+$/u.test(basePath))) {
    throw new GatewayError('Configuration', 'compiled gateway basePath must be an absolute path with no trailing slash, such as /api/ai');
  }
  const logger = deps.logger ?? defaultLogger;
  if (typeof logger !== 'function') throw new GatewayError('Configuration', 'compiled gateway logger must be a function');
  const userManagement = capturedUserManagement(deps.userManagement);
  now();
  const responseContinuations: unknown = deps.responseContinuationStore ?? createInMemoryResponseContinuationStore({ now });
  if (typeof responseContinuations !== 'object' || responseContinuations === null) {
    throw new GatewayError('Configuration', 'compiled gateway responseContinuationStore must implement get and put');
  }
  const get = (responseContinuations as ReservableResponseContinuationStore).get;
  const put = (responseContinuations as ReservableResponseContinuationStore).put;
  const reserveWrite = (responseContinuations as ReservableResponseContinuationStore).reserveWrite;
  if (typeof get !== 'function' || typeof put !== 'function' || typeof reserveWrite !== 'function') {
    throw new GatewayError('Configuration', 'compiled gateway responseContinuationStore must implement get, put, and reserveWrite');
  }
  const toolGet = (responseContinuations as Partial<PublicToolReplayStore>).getPublicToolTurn;
  const toolReserve = (responseContinuations as Partial<PublicToolReplayStore>).reservePublicToolTurn;
  const publicToolReplayStore: PublicToolReplayStore | undefined = typeof toolGet === 'function' && typeof toolReserve === 'function' ? Object.freeze({
    getPublicToolTurn: (id: string, owner: string) => Reflect.apply(toolGet, responseContinuations, [id, owner]),
    reservePublicToolTurn: async (request: Parameters<PublicToolReplayStore['reservePublicToolTurn']>[0]) => {
      const candidate = await Reflect.apply(toolReserve, responseContinuations, [request]);
      if (typeof candidate !== 'object' || candidate === null || typeof candidate.commit !== 'function' || typeof candidate.release !== 'function') {
        throw new ResponseContinuationStoreUnavailableError(new TypeError('Public tool continuation reservation is invalid.'));
      }
      const commit = candidate.commit;
      const release = candidate.release;
      return Object.freeze({
        commit: (record: Parameters<typeof commit>[0]) => Reflect.apply(commit, candidate, [record]),
        release: () => Reflect.apply(release, candidate, []),
      });
    },
  }) : undefined;
  return Object.freeze({
    tenantId: deps.tenantId,
    auth: Object.freeze({ server, ...(virtualKeys === undefined ? {} : { virtualKeys: Object.freeze(virtualKeys) }) }),
    authEnv,
    maxRequestBytes,
    ...(publicToolReplayStore === undefined ? {} : { publicToolReplayStore }),
    responseContinuations: Object.freeze({
      get: (responseId: string, owner: string) => Reflect.apply(get, responseContinuations, [responseId, owner]),
      put: (record: StoredResponseContinuation) => Reflect.apply(put, responseContinuations, [record]),
      reserveWrite: async (request: Parameters<ReservableResponseContinuationStore['reserveWrite']>[0]) => {
        const candidate = await Reflect.apply(reserveWrite, responseContinuations, [request]) as unknown;
        if (typeof candidate !== 'object' || candidate === null) throw new ResponseContinuationStoreUnavailableError(new TypeError('Response continuation reservation is invalid.'));
        const commit = (candidate as ResponseContinuationWriteReservation).commit;
        const release = (candidate as ResponseContinuationWriteReservation).release;
        if (typeof commit !== 'function' || typeof release !== 'function') throw new ResponseContinuationStoreUnavailableError(new TypeError('Response continuation reservation is invalid.'));
        // Capture adapter methods now. A caller-owned reservation object cannot
        // swap its commit/release behavior after pre-egress admission.
        return Object.freeze({
          commit: (record: StoredResponseContinuation) => Reflect.apply(commit, candidate, [record]),
          release: () => Reflect.apply(release, candidate, []),
        });
      },
    }),
    now,
    continuationTtlMs: suppliedContinuationTtlMs,
    ...(deps.observability === undefined ? {} : { observability: deps.observability }),
    observabilityEnabled,
    traceByDefault: observabilityEnabled && (deps.traceByDefault ?? true),
    sinks: Object.freeze([...sinks as readonly Sink[]]),
    ...(audit === undefined ? {} : { audit: audit as AuditSink }),
    ...(basePath === undefined ? {} : { basePath }),
    logger,
    upstreamErrorMessages: deps.upstreamErrorMessages !== false,
    modelGroupAdmissionLog: deps.modelGroupAdmissionLog === true,
    release: Object.freeze({ ...(deps.release ?? releaseIdentity({})) }),
    ...(deps.readiness === undefined ? {} : { readiness: deps.readiness }),
    ...(userManagement === undefined ? {} : { userManagement }),
  });
}
