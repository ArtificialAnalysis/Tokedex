import type { RouterErrorData, ProviderErrorData } from '../errors.js';
import type { CanonicalResponseRequest } from '../ir/request.js';
import type { SensitiveValueResolver } from '../ir/provider-contract.js';
import type { FidelityPolicy, FidelityDecision } from '../ir/fidelity-types.js';
import type { ModelStreamEvent } from '../ir/stream-events.js';
import type { ResponseError, ModelInvocationResult } from '../ir/response.js';
import type { ProviderContinuationTarget, ContinuationLeaseStore } from '../ir/continuation-types.js';
import type { Route } from '../router.js';
import type { CanonicalRequestContext, PromptCachePlacement } from '../provider.js';
import type { LifecycleObserver, RouterLifecycleEvent } from '../observers.js';
import type { ContinuationLookupReference, OpenContinuation } from '../ir/continuation.js';

/** Per-candidate hooks an embedder applies around dispatch, shared by the call and stream options. */
export interface CandidateExecutionHooks {
  /**
   * Whether an attempt that failed with this error may fail over to the next
   * candidate route. Absent means every failure fails over (the SDK default)
   * except a cancellation, an invalid provider response or a request document
   * the router could not read: those end the request before this predicate is
   * consulted. A gateway passes its own classifier so, for example, a content
   * policy rejection stays terminal instead of being retried on a sibling.
   */
  readonly failover?: (error: RouterErrorData) => boolean;
  /**
   * Adjust the canonical request for one candidate route before fidelity
   * analysis and dispatch (the routed model is already set). An embedder uses it
   * for per-provider compatibility shaping that must not leak into the
   * public request.
   */
  readonly prepareCandidateRequest?: (request: CanonicalResponseRequest, route: Route) => CanonicalResponseRequest;
  /**
   * Receives the served attempt's parsed raw upstream response body
   * (non-stream), for audit. A failed attempt's body is never delivered.
   */
  readonly captureRaw?: (raw: unknown) => void;
  /**
   * Receives the served stream attempt's parsed raw upstream events, in order,
   * for audit. An attempt's events are held until it commits, so an attempt
   * that fails over before committing delivers none.
   */
  readonly captureRawEvent?: (raw: unknown) => void;
  /** Each attempt's usage as its provider reports it mid-stream, unheld (`CanonicalRequestContext.observeUsage`). */
  readonly observeUsage?: CanonicalRequestContext['observeUsage'];
  /**
   * The most serialized bytes of raw events one attempt may hold or deliver.
   * Past it that attempt's capture stops, and once it is the served attempt
   * `onRawEventsTruncated` is called, exactly once.
   */
  readonly rawEventBudgetBytes?: number;
  /** Called once when the served attempt's raw event capture stopped because it passed `rawEventBudgetBytes`. */
  readonly onRawEventsTruncated?: () => void;
  /**
   * `caller` when the public wire could already express prompt-cache
   * breakpoints (Anthropic Messages), so providers must not add their own.
   */
  readonly promptCachePlacement?: PromptCachePlacement;
  /** Handed to the provider unchanged; see `CanonicalRequestContext`. */
  readonly promptCacheScope?: string;
  /**
   * Decides, after an attempt on a route fails, whether to try the same route
   * again and how long to wait first. `attempt` is the zero-based number of
   * the attempt that failed. A number retries after that many milliseconds;
   * `undefined` moves on, and `failover` then decides whether the next route
   * is tried. Present, it replaces the router's retry policy for which
   * failures retry and how long each wait is; `retries.maxAttempts` still
   * bounds the attempts on one route. It is consulted for a stream too, but
   * only while the stream has committed nothing to the caller. Absent, a
   * response call retries by the router's retry policy and a stream never
   * retries.
   */
  readonly retryWait?: (error: RouterErrorData, attempt: number) => number | undefined;
  /** Waits out the backoff before a retry. Replaceable so tests need not wait in real time; defaults to a timer that honours the signal. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /**
   * Treats a response the provider itself marks as failed as the provider's
   * failure: the call throws it, and retries or moves on while nothing has
   * reached the caller. A buffered one that still holds an answer and names no
   * error stays a result. Without this option every failed response does, for
   * a caller whose API has failed responses of its own.
   */
  readonly failedResponseIsFailure?: boolean;
  /**
   * Milliseconds left before the call's deadline, when it has one. No native
   * call starts once none is left, even when the timer that aborts the
   * call's signal has yet to fire: the call ends as a Timeout. The provider
   * is handed it too, to read once more just before it sends.
   */
  readonly remainingMs?: () => number;
}

/** Options for a non-streaming canonical response call. */
export interface ResponseCallOptions extends CandidateExecutionHooks {
  /** Aborts the call. Cancellation ends the request without failover. */
  readonly signal?: AbortSignal;
  /** Per-call tags surfaced on lifecycle events. */
  readonly tags?: ReadonlyArray<string>;
  /** Deterministic lifecycle request ID override, primarily for tests. */
  readonly requestIdOverride?: string;
  /** Request-scoped resolver supplied by SDK authoring or public ingress. */
  readonly secrets?: SensitiveValueResolver;
  /** Request-scoped routing state; never enters the canonical graph or provider wire. */
  readonly continuation?: ResponseContinuationOptions;
  /** Trusted request-local staging; mutually exclusive with the ordinary lease writer. */
  readonly continuationSession?: ResponseContinuationSession;
  /** Additional canonical-aware observers for this invocation only. */
  readonly observers?: ReadonlyArray<LifecycleObserver<RouterLifecycleEvent>>;
  /** Reports the route that successfully served this invocation, at most once. */
  readonly onDeploymentSelected?: (
    selection: ResponseDeploymentSelection,
  ) => void;
  /** Gateway policy may rank/remove supplied routes after affinity resolution. */
  readonly routePolicy?: ResponseRouteSelectionPolicy;
  /** Strict wins over best_effort whether set here or on the request. */
  readonly fidelity?: FidelityPolicy;
  /**
   * Vetoable admission for the selected fidelity decision. Rejections are
   * propagated before provider invocation and are never treated as retries.
   */
  readonly admitFidelity?: ResponseFidelityAdmission;
}

/** Options for a streaming canonical response call. */
export interface ResponseStreamOptions extends CandidateExecutionHooks {
  /** Aborts the call. Cancellation ends the request without failover. */
  readonly signal?: AbortSignal;
  /** Per-call tags surfaced on lifecycle events. */
  readonly tags?: ReadonlyArray<string>;
  /** Deterministic lifecycle request ID override, primarily for tests. */
  readonly requestIdOverride?: string;
  /** Request-scoped resolver for sensitive values the request refers to by handle. */
  readonly secrets?: SensitiveValueResolver;
  /** Continuation settings for this request. Absent when the caller does not use continuation leases. */
  readonly continuation?: ResponseContinuationOptions;
  /** Trusted request-local staging; mutually exclusive with the ordinary lease writer. */
  readonly continuationSession?: ResponseContinuationSession;
  /** Additional canonical-aware observers for this invocation only. */
  readonly observers?: ReadonlyArray<LifecycleObserver<RouterLifecycleEvent>>;
  /** Reports the route whose first public event is emitted, at most once. */
  readonly onDeploymentSelected?: (
    selection: ResponseDeploymentSelection,
  ) => void;
  /** Gateway policy may rank/remove supplied routes after affinity resolution. */
  readonly routePolicy?: ResponseRouteSelectionPolicy;
  /** Strict wins over best_effort whether set here or on the request. */
  readonly fidelity?: FidelityPolicy;
  /** Vetoable admission before opening the provider stream. */
  readonly admitFidelity?: ResponseFidelityAdmission;
  /**
   * Returns whether one canonical event is visible in the caller's public
   * projection. Canonical callers omit this and commit on every event; a
   * compatibility projection may suppress framing events and therefore keeps
   * pre-output failover open until its first actual public frame. The state
   * flag is true only after this event persisted continuation affinity.
   */
  readonly commitsPublicOutput?: (event: ModelStreamEvent, state: {
    readonly continuationPersisted: boolean;
    /**
     * Opaque request-local identity for the actual native invocation that
     * produced this event. Embedders may use it to discard uncommitted projection
     * state before Core selects another route.
     */
    readonly attemptToken: string;
  }) => boolean;
  /**
   * Classifies a failure a provider reports in its stream, from the error the
   * provider's dialect decoded and the route that attempted the call. Without
   * it, or when it returns nothing, the failure is a server error.
   */
  readonly classifyStreamFailure?: (error: ResponseError, route: Route) => Pick<ProviderErrorData, 'subkind' | 'statusCode' | 'providerType'> | undefined;
}

/** Neutral route identity disclosed by canonical SDK execution. */
export interface ResponseDeploymentSelection {
  /** Identifier of the route's deployment. */
  readonly deploymentId: string;
  /** Provider named by the route's provider profile, or the client's name when it has no profile. */
  readonly provider: string;
  /** Model the route sends to the provider. */
  readonly model: string;
  /** Position of the route in the router's route list. */
  readonly routeIndex: number;
  /** Id of the provider profile behind the route. Absent when the provider has none. */
  readonly providerProfileId?: string;
}

/** Lets a gateway reorder or filter candidate routes after continuation affinity is resolved. */
export interface ResponseRouteSelectionPolicy {
  /** Returns the routes to try, in order. Receives the router's routes, the request and the continuation target, if any. */
  readonly select: (
    routes: ReadonlyArray<Route>,
    request: CanonicalResponseRequest,
    continuationTarget?: ProviderContinuationTarget,
  ) => ReadonlyArray<Route> | Promise<ReadonlyArray<Route>>;
}

/** Request-scoped settings for leasing continuation state, so a later request can resume this one. */
export interface ResponseContinuationOptions {
  /** Store the lease is written to and looked up in. */
  readonly store: ContinuationLeaseStore;
  /** Key of the lease owner; a lease is only found by the owner that wrote it. */
  readonly ownerKey: string;
  /** Public model group the request was addressed to; a lease is scoped to it. */
  readonly publicModelGroup: string;
  /** Continuation keys found in the request, in addition to the ones the router extracts itself. */
  readonly lookupReferences?: readonly ContinuationLookupReference[];
  /** Lifetime of a written lease in milliseconds. Must be positive and finite; defaults to five minutes. */
  readonly leaseTtlMs?: number;
  /** Clock returning the current time in epoch milliseconds, for tests. */
  readonly now?: () => number;
  /** Source of the random UUID used in lease ids, for tests. */
  readonly randomUuid?: () => string;
  /** Explicit admission to execute a zero-hit tool lookup without affinity or replay state. */
  readonly unleasedToolCalls?: 'refuse' | 'unpinned';
  /** Observation only, after successful execution of an actual unpinned zero-hit lookup. */
  readonly onUnleasedToolCallsServed?: () => void;
  /**
   * Beside at least one leased reference, a tool call no lease holds goes to
   * the codec as the caller sent it, pinned with the leased ones, and the
   * codec refuses or degrades it at its own loss point.
   */
  readonly toolCallLossPoint?: true;
}

/** A trusted execution owner stages affinity without committing provider state. */
export interface ResponseContinuationSession {
  /** Picks the route a request must go to, from state the owner already holds. Absent or undefined means no forced route. */
  readonly resolveDispatchTarget?: (
    request: CanonicalResponseRequest,
  ) => ProviderContinuationTarget | undefined | Promise<ProviderContinuationTarget | undefined>;
  /** Starts staging for one provider attempt on the given target. */
  readonly beginAttempt: (target: ProviderContinuationTarget) => ResponseContinuationAttempt;
}

/** Staging for one provider attempt. Nothing is persisted until the owner commits it. */
export interface ResponseContinuationAttempt {
  /** Trusted vetoes preserve their original error and never retry provider execution. */
  readonly validateResult: (result: ModelInvocationResult) => void;
  /** Checks one streamed event. Throwing vetoes the attempt. */
  readonly validateEvent: (event: ModelStreamEvent) => void;
  /** The owner binds the original validated value, never a caller-supplied ID. */
  readonly stage: (
    open: OpenContinuation,
    path: string,
    original: ModelInvocationResult | ModelStreamEvent,
  ) => void | Promise<void>;
  /** Readiness only: no persistence. Streams complete after validated exhaustion. */
  readonly complete: (result: ModelInvocationResult) => void | Promise<void>;
  /** Drops anything staged for this attempt, as when the attempt fails over. */
  readonly discard: () => void;
}

/**
 * A caller-owned, vetoable admission check for the selected canonical
 * fidelity decision. Observers remain informational; this hook runs just
 * before provider invocation/stream opening and its rejection is propagated
 * without retry or failover.
 */
export type ResponseFidelityAdmission = (
  decision: FidelityDecision,
) => FidelityDecision | void | Promise<FidelityDecision | void>;
