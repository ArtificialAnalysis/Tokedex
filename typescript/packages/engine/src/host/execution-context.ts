import type {
  ModelStreamEvent,
  ModelInvocationResult,
  JsonObject,
  ContinuationLookupReference,
  FidelityDecision,
  Usage,
  CanonicalResponse,
  SensitiveValueResolver,
} from '@tokedex/core/ir';
import type { SearchReplay } from '../continuation/search-replay.js';
import type { ProviderConfinementLayer } from '../contracts/provider-confinement.js';
import type { ProviderFileUri } from '../files/provider-file-uris.js';
import type { CompiledServingReceipt, CompiledModelGroupAdmission, CompiledServingKey } from '../contracts/receipts.js';
import type { CompiledAuthenticationResolver } from '../bindings/compiled-bindings.js';
import type { RouterErrorData, LifecycleObserver, RouterLifecycleEvent } from '@tokedex/core';
import type { ResponseContinuationWriteReservation } from '../continuation/response-store.js';
import type { PublicToolReplayStore } from '../continuation/public-tool-replay.js';
import type { TrustedStreamProjection } from './engine-ports.js';
import type { NativeBatchOperation } from '../batch/native-batch-wire.js';

export interface CompiledProjectedStreamEvent {
  readonly event: ModelStreamEvent;
  readonly publicEvents: readonly unknown[];
  /** Engine-derived: public frames or a continuation lease actually persisted. */
  readonly committed: boolean;
  /** Engine already committed the canonical-history record for this packet's turn. */
  readonly canonicalHistoryPersisted?: true;
}

export interface CompiledPublicAddress {
  readonly tenantId: string;
  readonly clientDialectId: string;
  readonly publicModelId: string;
}

/** Request-derived values only; they cannot replace Engine execution authority. */
export interface CompiledProjectedResponse {
  readonly nativeResult: ModelInvocationResult;
  readonly publicResult: ModelInvocationResult;
  /** Request-scoped checked native encoding; commits owned state before returning JSON. */
  readonly finalizeNativeResponse?: (finalView: ModelInvocationResult) => Promise<string>;
  /** The same checked finalization, retaining structured data for in-process clients. */
  readonly finalizeNativeResponseObject?: (finalView: ModelInvocationResult) => Promise<JsonObject>;
}

export type CompiledExposureScope = { readonly kind: 'unrestricted' } | { readonly kind: 'models'; readonly publicModelIds: readonly string[] };

export interface CompiledExecutionContext {
  /** A fresh search-id encoder for each attempt, bound to the original public tools. */
  readonly searchReplay?: (deployment: string) => SearchReplay;
  /** Trusted authority layers; every layer must permit the dispatch provider. */
  readonly providerConfinement?: readonly ProviderConfinementLayer[];
  /**
   * The caller's provider order (`x-tokedex-provider-order`), most preferred
   * first. Within each DeploymentGroup the call reaches, the named providers'
   * members are tried first in this order and the rest follow in the Group's
   * own order. It is a preference: a named provider that cannot serve is
   * passed over, and router candidates and fallback Groups keep their order.
   * An id that is no provider here is refused as malformed.
   */
  readonly providerOrder?: readonly string[];
  /**
   * Milliseconds left before this call's deadline, when it has one. A
   * follow-up turn whose wait before an in-place retry is longer moves on
   * instead of waiting.
   */
  readonly remainingMs?: () => number;
  /** Authenticated gateway authority; absence never grants provider-managed targets. */
  readonly exposureScope?: CompiledExposureScope;
  /**
   * Upstream providers (`CompiledDeployment.providerId`) this call's authority
   * may not reach. For this call only, every DeploymentGroup member, fallback
   * Group, ModelGroup candidate, native-fallback target and Batch deployment on
   * one is treated as not ready: routing moves on to another provider, this
   * call never probes the excluded provider's credentials, and a continuation
   * pinned to one is refused. Inventory reads, such as a host's route
   * resolution, still probe every deployment. An empty list excludes nothing.
   */
  readonly excludedProviders?: readonly string[];
  /**
   * Deployments this call may not reach, by id, treated as an excluded
   * provider's are: a host leaves out the members another engine serves
   * (a router's custom members) without naming their providers, which
   * reviewed members may share. An empty list excludes nothing.
   */
  readonly excludedDeployments?: readonly string[];
  /**
   * Whose provider keys this call may use, such as a workspace. The engine
   * passes it unread to `authentication.candidates`; a host without that
   * method ignores it.
   */
  readonly credentialScope?: string;
  /** Host authorization for file references, including those replayed from stored history. */
  readonly authorizeProviderFiles?: (uris: readonly ProviderFileUri[]) => Promise<string | undefined>;
  readonly ownerKey: string;
  readonly lookupReferences?: readonly ContinuationLookupReference[];
  readonly signal?: AbortSignal;
  readonly requestIdOverride?: string;
  /** A stored Engine-issued receipt may pin native continuation replay. */
  readonly requiredServingReceipt?: CompiledServingReceipt;
  /** Gateway observation only; emitted after Core commits the selected route. */
  readonly onServingReceipt?: (receipt: CompiledServingReceipt) => void;
  /** A candidate attempt reached signing, even if signing fails before an identity is available. */
  readonly onProviderKeyAttempt?: () => void;
  /** Nonsecret identity after successful signing; observation never changes execution. */
  readonly onProviderKeySigned?: (key: CompiledServingKey) => void;
  /** Credential provenance after successful direct signing, when the resolver can attest to it. */
  readonly onCredentialSigned?: Parameters<CompiledAuthenticationResolver['resolve']>[2];
  /** A failed inner key attempt, before its replacement begins; Core observes the outer invocation only. */
  readonly onProviderKeyRetry?: (error: RouterErrorData) => void;
  /**
   * The caller's own admission of the complete decision a candidate would be
   * dispatched under, once the Group and its projection have admitted it.
   * Nothing is dispatched while it is pending. Returning nothing, or the same
   * decision, accepts it; returning it with policy `strict` holds the
   * candidate to no loss. Any other decision is refused, so a caller can
   * neither widen what the Group admits nor hide a loss. A throw or rejection
   * vetoes the call: no other member, fallback Group or ModelGroup candidate
   * is tried, and the call rejects with the caller's own error.
   */
  readonly admitFidelity?: (decision: FidelityDecision) => FidelityDecision | void | Promise<FidelityDecision | void>;
  /** Gateway observation only; the accepted decision, before provider dispatch. */
  readonly onFidelityDecision?: (decision: FidelityDecision) => void;
  /** Approved output loss combined with the served attempt's request decision, before projecting the affected public packet. */
  readonly onResponseProjectionReport?: (decision: FidelityDecision) => void;
  /** Gateway metadata only, after actual unpinned tool execution completes successfully. */
  readonly onUnleasedToolCallsServed?: () => void;
  /** Request-scoped, gateway-owned observation after public admission. */
  readonly observer?: LifecycleObserver<RouterLifecycleEvent>;
  /**
   * The served attempt's native payload, for a gateway audit: the buffered body,
   * or each native stream event in order. Honoured only when the Engine's
   * ports set `keepRaw`.
   */
  readonly captureRaw?: (raw: unknown) => void;
  readonly captureRawEvent?: (raw: unknown) => void;
  /** Each attempt's usage as its provider reports it mid-stream, for the spend meter; kept whatever `keepRaw` says. */
  readonly observeUsage?: (usage: Usage) => void;
  /** Gateway observation veto after checked native projection, before owned-state persistence. */
  readonly beforeNativeContinuationCommit?: (response: CanonicalResponse, receipt: CompiledServingReceipt) => void | Promise<void>;
  /** Called once if the served attempt's native events outgrow the buffered stream bound. */
  readonly onRawEventsTruncated?: () => void;
  /** Trusted host reservation for a stored canonical Responses stream. */
  readonly canonicalHistoryStorage?: {
    readonly ownerKey: string;
    readonly reservation: ResponseContinuationWriteReservation;
    readonly now: () => number;
    readonly ttlMs: number;
    readonly reservationExpiresAt: number;
  };
  /**
   * Trusted gateway hint: the caller asked to store this turn, it continues no
   * native handle, and its input alone outgrows the canonical-history record.
   * Only a target that keeps provider-native state can serve it, so a
   * canonical-history Group, or ModelGroup candidate, is refused before dispatch.
   */
  readonly storedTurnExceedsCanonicalHistory?: boolean;
  /** Include closed, per-deployment projection codes in the gateway's optional admission diagnostic. */
  readonly includeModelGroupMemberFidelity?: boolean;
  /**
   * Gateway observation only: every ModelGroup candidate's admission outcome, in
   * ranked order, reported once before dispatch.
   */
  readonly onModelGroupAdmission?: (outcomes: readonly CompiledModelGroupAdmission[]) => void;
  /** Trusted authenticated-principal custody, composed by the public gateway. */
  readonly publicToolReplayStorage?: {
    readonly ownerKey: string;
    readonly store: PublicToolReplayStore;
    readonly now: () => number;
    readonly ttlMs: number;
  };
  /**
   * This call's own sensitive values, answered in place of the `secrets` port,
   * so a reference resolves only through the call that issued it.
   */
  readonly secrets?: SensitiveValueResolver;
  /**
   * An in-process host that is its own client projection, as the SDK is. Its
   * sessions see each native event, its output is what a packet carries, and
   * that output, not the binding's wire frames, commits an attempt. Each
   * provider attempt starts a fresh session until one commits.
   */
  readonly hostStreamProjection?: () => TrustedStreamProjection;
}

export interface CompiledBatchDispatch {
  readonly publicModelId: string;
  readonly deploymentId: string;
  readonly providerId: string;
  readonly operation: NativeBatchOperation;
}

/** Submission honours `excludedProviders`; reopening an existing job ignores it. */
export type CompiledBatchContext = Pick<CompiledExecutionContext, 'exposureScope' | 'excludedProviders' | 'providerConfinement' | 'providerOrder' | 'credentialScope' | 'signal'> & {
  /** The account that owns the files named in this submission, when present. */
  readonly providerFileAccount?: string;
  /** Trusted metadata only, after admission and before provider dispatch. */
  readonly onBatchDispatch?: (identity: CompiledBatchDispatch) => void;
};

/** The authenticated call authority that public discovery uses to check credential readiness. */
export type CompiledDiscoveryContext = Pick<CompiledExecutionContext, 'excludedProviders' | 'providerConfinement' | 'credentialScope'>;
