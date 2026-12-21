import type {
  CanonicalResponse,
  CanonicalResponseRequest,
  ContinuationLeaseStore,
  ContinuationLookupKey,
  ContinuationToolCallReplay,
  FidelityIssue,
  FidelityPolicy,
  FidelityDecision,
  FidelityDegradation,
  InputItem,
  InvocationMetadata,
  InvocationMetadataDelta,
  ModelInvocationResult,
  ModelStreamEvent,
  ProviderRequestAnalysis,
  ProviderRequestFeature,
  ProviderProfile,
  ProviderContinuationTarget,
  ResponseCoordinate,
  ResponseError,
  SensitiveValueResolver,
} from "./ir/types.js";
import { isCandidateModelStreamEvent } from './ir/types.js';
import { CanonicalValidationError, FidelityError, isCandidateLocalRefusal } from "./ir/errors.js";
import { sameToolArguments } from "./ir/serialize.js";
import {
  analyzeReasoningEffort,
  applyProviderDegradations,
  evaluateProviderDegradations,
  fidelityDecision,
  fidelityReport,
  mergeFidelityReports,
} from "./ir/fidelity.js";
import {
  continuableTerminalResponse,
  continuableTerminalResult,
  continuationLookup,
  continuationHistoryReferences,
  continuationLookupReferences,
  openContinuationFromOutputItem,
  openContinuationFromResponse,
  openContinuationFromResult,
  type ContinuationLookupReference,
  type OpenContinuation,
} from "./ir/continuation.js";
import {
  assertCanonicalResponseRequest,
  assertModelInvocationResult,
  assertModelStreamEvent,
} from "./ir/validate.js";
import type { TokedexRouter, Route } from "./router.js";
import type { CanonicalRequestContext, PromptCachePlacement, ProviderClient } from "./provider.js";
import type { LifecycleEventBase, LifecycleObserver, RouterLifecycleEvent } from "./observers.js";
import type {
  AttemptData,
  ConfigurationErrorData,
  ProviderErrorData,
  RouterErrorData,
} from "./errors.js";
import {
  AllRoutesFailedError,
  ConfigurationError,
  extractRouterErrorData,
  materializeRouterError,
  ProviderError,
} from "./errors.js";
import {
  backoffForAttempt,
  isDocumentInputFailure,
  isInvalidProviderResponse,
  isRetryable,
} from "./internal/retry.js";
import {
  defaultSleep,
  errorToData,
  fanoutObservers,
  generateRequestId,
  lifecycleBase,
} from "./internal/runner-shared.js";
import { continuationKeyId } from "./internal/continuation-key.js";
import { cancelledRequest, throwIfCallEnded, whileActive } from './internal/cancellation.js';
import { networkErrorSubkind } from './provider-utils/network-error.js';

function mergeInvocationMetadata(
  current: InvocationMetadata | undefined,
  delta: InvocationMetadataDelta,
): InvocationMetadata {
  const id = delta.id ?? current?.id;
  if (id === undefined)
    throw new TypeError(
      "stream invocation metadata requires an id before other fields",
    );
  if (
    current?.id !== undefined &&
    delta.id !== undefined &&
    current.id !== delta.id
  )
    throw new TypeError("stream invocation id changed");
  const stable = <T>(
    name: string,
    prior: T | undefined,
    next: T | undefined,
  ): T | undefined => {
    if (prior !== undefined && next !== undefined && prior !== next)
      throw new TypeError(`stream invocation ${name} changed`);
    return next ?? prior;
  };
  const providerInvocationId = stable(
    "providerInvocationId",
    current?.providerInvocationId,
    delta.providerInvocationId,
  );
  const model = stable("model", current?.model, delta.model);
  const createdAt = stable("createdAt", current?.createdAt, delta.createdAt);
  const fidelity = current?.fidelity ?? delta.fidelity;
  return {
    id,
    ...(providerInvocationId !== undefined ? { providerInvocationId } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(delta.usage !== undefined
      ? { usage: delta.usage }
      : current?.usage !== undefined
        ? { usage: current.usage }
        : {}),
    ...(fidelity !== undefined ? { fidelity } : {}),
  };
}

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
  /** Explicit policy for trusted callers; request.fidelity takes precedence. */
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
  /** Explicit policy for trusted callers; request.fidelity takes precedence. */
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
   * Classifies a provider's stream `error` event that arrives before anything
   * is committed, from the error the provider's dialect decoded and the route
   * that attempted the call. Without it, or when it returns nothing, the
   * failure is a server error.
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

function sessionReadyResult(result: ModelInvocationResult): boolean {
  return result.responses.length > 0 && result.responses.every((response) => response.status === 'completed' && response.termination?.reason !== 'error' && response.termination?.reason !== 'cancelled');
}

function unleasedResultServed(result: ModelInvocationResult): boolean {
  return result.responses.length > 0 && result.responses.every((response) =>
    (response.status === 'completed' || response.status === 'incomplete')
    && response.termination?.reason !== 'error' && response.termination?.reason !== 'cancelled');
}

function assertContinuationOwner(options: {
  readonly continuation?: ResponseContinuationOptions;
  readonly continuationSession?: ResponseContinuationSession;
}): void {
  if (options.continuation !== undefined && options.continuationSession !== undefined) {
    throw new ConfigurationError({ kind: "Configuration", subkind: "InvalidConfig", message: "continuation session and ordinary lease writer cannot be combined" });
  }
}

async function sessionDispatchTarget(
  router: TokedexRouter,
  request: CanonicalResponseRequest,
  session: ResponseContinuationSession | undefined,
): Promise<{ target: ProviderContinuationTarget; route: Route } | undefined> {
  const target = await session?.resolveDispatchTarget?.(request);
  if (target === undefined) return undefined;
  const matches = router.routes.filter((route) => sameLeaseTarget(responseContinuationTarget(route), target));
  if (matches.length !== 1) throw new FidelityError([
    continuationIssue("router.continuation.affinity_unavailable", "$.input", "continuation session dispatch must identify exactly one registered route"),
  ], "request");
  return { target: structuredClone(target), route: matches[0]! };
}

function sessionErrorData(error: unknown): RouterErrorData {
  const data = extractRouterErrorData(error) ?? { kind: "Configuration", subkind: "InvalidConfig", message: "trusted continuation session refused output" };
  return admittedProviderFailure(data, undefined);
}

interface ContinuationResolution {
  readonly unleasedToolCalls?: true;
  readonly references: readonly ContinuationLookupReference[];
  readonly lookup?: ReturnType<typeof continuationLookup>;
  readonly target?: ProviderContinuationTarget;
  readonly replayItems?: readonly ContinuationToolCallReplay[];
  readonly historicalReplayItems?: readonly ContinuationToolCallReplay[];
}

const DEFAULT_CONTINUATION_LEASE_TTL_MS = 5 * 60_000;
const UTF8 = new TextEncoder();

/** Describes a route as a continuation target: the deployment, provider profile and domain a lease is pinned to. */
export function responseContinuationTarget(route: Route): ProviderContinuationTarget {
  const originDeploymentId = route.deploymentId ?? stableRouteIdentity(route);
  const profile = route.provider.profile;
  return {
    originDeploymentId,
    providerProfileId: profile?.id ?? route.provider.name,
    provider: profile?.provider ?? route.provider.name,
    continuationDomain: profile?.continuationDomain ?? originDeploymentId,
    model: route.model,
  };
}

function responseDeploymentSelection(
  route: Route,
  routeIndex: number,
): ResponseDeploymentSelection {
  const profile = route.provider.profile;
  return {
    deploymentId: route.deploymentId ?? stableRouteIdentity(route),
    provider: profile?.provider ?? route.provider.name,
    model: route.model,
    routeIndex,
    ...(profile?.id !== undefined ? { providerProfileId: profile.id } : {}),
  };
}

function stableRouteIdentity(route: Route): string {
  const profile = route.provider.profile;
  return `route:${JSON.stringify([
    profile?.provider ?? route.provider.name,
    profile?.id ?? route.provider.name,
    route.model,
  ])}`;
}

function notifyUnleasedToolCallsServed(callback: (() => void) | undefined): void {
  try {
    callback?.();
  } catch {
    // Serving observations cannot retry or reject a successful invocation.
  }
}

function notifyDeploymentSelected(
  callback: ((selection: ResponseDeploymentSelection) => void) | undefined,
  route: Route,
  routeIndex: number,
): void {
  if (callback === undefined) return;
  try {
    callback(responseDeploymentSelection(route, routeIndex));
  } catch {
    // Disclosure is observational and must never turn a committed provider
    // result into a retry or a second invocation.
  }
}

function fanoutResponseObservers(
  router: TokedexRouter,
  observers: ReadonlyArray<LifecycleObserver<RouterLifecycleEvent>> | undefined,
  event: RouterLifecycleEvent,
): void {
  fanoutObservers(router.observers, event);
  for (const observer of observers ?? []) {
    try {
      Reflect.apply(observer, undefined, [event]);
    } catch {
      // Per-call observers have the same non-interference contract as router
      // observers; an observer cannot affect routing or provider execution.
    }
  }
}

interface SelectedRoute {
  readonly route: Route;
  readonly routeIndex: number;
}

async function selectRoutes(
  router: TokedexRouter,
  request: CanonicalResponseRequest,
  continuationTarget: ProviderContinuationTarget | undefined,
  policy: ResponseRouteSelectionPolicy | undefined,
): Promise<readonly SelectedRoute[]> {
  const selected =
    policy === undefined
      ? [...router.routes]
      : [...(await policy.select(router.routes, request, continuationTarget))];
  const indexes = new Map(
    router.routes.map((route, routeIndex) => [route, routeIndex]),
  );
  const seen = new Set<Route>();
  const routes: SelectedRoute[] = [];
  for (const route of selected) {
    const routeIndex = indexes.get(route);
    if (routeIndex === undefined || seen.has(route)) {
      throw new ConfigurationError({
        kind: "Configuration",
        subkind: "InvalidConfig",
        message:
          "canonical route selection policy returned an unregistered or duplicate route",
      });
    }
    seen.add(route);
    routes.push({ route, routeIndex });
  }
  // A gateway policy is authoritative for health, quota, context-fit, and
  // capability admission. Do not resurrect a continuation target that the
  // policy removed: the caller below will surface the stable affinity error
  // without dispatching an ineligible deployment.
  if (routes.length === 0) {
    if (continuationTarget !== undefined) return [];
    throw new ConfigurationError({
      kind: "Configuration",
      subkind: "InvalidConfig",
      message: "canonical route selection policy returned no eligible routes",
    });
  }
  return routes;
}

function sameLeaseTarget(
  left: ProviderContinuationTarget,
  right: ProviderContinuationTarget,
): boolean {
  return (
    left.originDeploymentId === right.originDeploymentId &&
    left.providerProfileId === right.providerProfileId &&
    left.provider === right.provider &&
    left.continuationDomain === right.continuationDomain &&
    left.model === right.model
  );
}

function routeMatchesLease(
  route: Route,
  target: ProviderContinuationTarget,
): boolean {
  const candidate = responseContinuationTarget(route);
  return (
    candidate.provider === target.provider &&
    candidate.model === target.model &&
    candidate.continuationDomain === target.continuationDomain
  );
}

function continuationIssue(
  code:
    | "router.continuation.affinity_missing"
    | "router.continuation.affinity_conflict"
    | "router.continuation.affinity_unavailable",
  path: string,
  reason: string,
  relatedPaths?: readonly string[],
  providerProfileId?: string,
): FidelityIssue {
  return {
    code,
    path,
    ...(relatedPaths !== undefined && relatedPaths.length > 0
      ? { relatedPaths }
      : {}),
    feature: "provider continuation affinity",
    fidelity: "unsupported",
    reason,
    ...(providerProfileId !== undefined ? { providerProfileId } : {}),
  };
}

function sameContinuationReplay(
  left: ContinuationToolCallReplay,
  right: ContinuationToolCallReplay,
): boolean {
  return (
    left.callId === right.callId &&
    left.name === right.name &&
    left.arguments === right.arguments &&
    left.providerState[0].signature === right.providerState[0].signature &&
    left.providerState[0].encoding === right.providerState[0].encoding
  );
}

function mergedContinuationReferences(
  request: CanonicalResponseRequest,
  context: ResponseContinuationOptions | undefined,
): readonly ContinuationLookupReference[] {
  const references = [
    ...continuationLookupReferences(request),
    ...(context?.lookupReferences ?? []),
  ];
  const seen = new Set<string>();
  return references.filter((reference) => {
    const id = continuationKeyId(reference.key);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/**
 * Older tool calls carry no wire state back, and an expired ledger record is
 * not a broken continuation, so this restore never fails the request.
 */
async function resolveHistoricalReplay(
  request: CanonicalResponseRequest,
  context: ResponseContinuationOptions | undefined,
  resolved: readonly ContinuationLookupReference[],
): Promise<Pick<ContinuationResolution, "historicalReplayItems">> {
  if (context === undefined) return {};
  const seen = new Set(resolved.map((reference) => continuationKeyId(reference.key)));
  const references = continuationHistoryReferences(request).filter(
    (reference) => !seen.has(continuationKeyId(reference.key)),
  );
  if (references.length === 0) return {};
  const leases = await context.store.resolve(
    continuationLookup(context.ownerKey, context.publicModelGroup, references),
  );
  const wanted = new Set(references.map((reference) => continuationKeyId(reference.key)));
  const replayItems = leases
    .flatMap((lease) => lease.replayItems ?? [])
    .filter((replay) => wanted.has(continuationKeyId({ type: "tool_call", callId: replay.callId })));
  return replayItems.length === 0 ? {} : { historicalReplayItems: replayItems };
}

async function resolveContinuation(
  router: TokedexRouter,
  request: CanonicalResponseRequest,
  context: ResponseContinuationOptions | undefined,
): Promise<ContinuationResolution> {
  const references = mergedContinuationReferences(request, context);
  if (references.length === 0) return { references, ...await resolveHistoricalReplay(request, context, references) };
  if (context === undefined) {
    if (router.routes.length === 1) return { references };
    throw new FidelityError([
      continuationIssue(
        "router.continuation.affinity_missing",
        references[0]?.path ?? "$.input",
        "a heterogeneous route group requires an owner-scoped continuation lease",
      ),
    ], "request");
  }
  const lookup = continuationLookup(
    context.ownerKey,
    context.publicModelGroup,
    references,
  );
  const leases = await context.store.resolve(lookup);
  if (context.unleasedToolCalls === 'unpinned' && leases.length === 0) {
    const unsupported = references.find((reference) => reference.key.type !== 'tool_call');
    if (unsupported !== undefined) throw new FidelityError([
      continuationIssue('router.continuation.affinity_missing', unsupported.path, 'No continuation lease resolves this item.'),
    ], 'request');
    return { references, lookup, unleasedToolCalls: true };
  }
  const missing = references.find(
    (reference) =>
      !(context.toolCallLossPoint === true && leases.length > 0 && reference.key.type === "tool_call") &&
      !leases.some((lease) =>
        lease.keys.some(
          (key) => continuationKeyId(key) === continuationKeyId(reference.key),
        ),
      ),
  );
  if (missing !== undefined) {
    if (context.unleasedToolCalls === undefined && router.routes.length === 1 && leases.length === 0)
      return { references, lookup, ...await resolveHistoricalReplay(request, context, references) };
    throw new FidelityError([
      continuationIssue(
        "router.continuation.affinity_missing",
        missing.path,
        "no unexpired continuation lease exists for this owner and public model group",
      ),
    ], "request");
  }
  const historical = await resolveHistoricalReplay(request, context, references);
  const target = leases[0]?.target;
  if (target === undefined) return { references, lookup, ...historical };
  const conflict = leases.find(
    (lease) => !sameLeaseTarget(lease.target, target),
  );
  if (conflict !== undefined) {
    const conflictPaths = references
      .filter((reference) =>
        conflict.keys.some(
          (key) => continuationKeyId(key) === continuationKeyId(reference.key),
        ),
      )
      .map((reference) => reference.path);
    throw new FidelityError([
      continuationIssue(
        "router.continuation.affinity_conflict",
        conflictPaths[0] ?? references[0]?.path ?? "$.input",
        "returned continuation keys resolve to different provider targets",
        references.map((reference) => reference.path),
      ),
    ], "request");
  }
  const replayItems = new Map<string, ContinuationToolCallReplay>();
  for (const lease of leases) {
    for (const replay of lease.replayItems ?? []) {
      const existing = replayItems.get(replay.callId);
      if (existing !== undefined && !sameContinuationReplay(existing, replay)) {
        throw new FidelityError([
          continuationIssue(
            "router.continuation.affinity_conflict",
            references.find(
              (reference) =>
                reference.key.type === "tool_call" &&
                reference.key.callId === replay.callId,
            )?.path ?? "$.input",
            "returned continuation leases contain conflicting provider replay state",
          ),
        ], "request");
      }
      replayItems.set(replay.callId, replay);
    }
  }
  return {
    references,
    lookup,
    target,
    ...historical,
    ...(replayItems.size === 0
      ? {}
      : { replayItems: [...replayItems.values()] }),
  };
}

function materializeContinuationReplay(
  request: CanonicalResponseRequest,
  resolution: ContinuationResolution,
): CanonicalResponseRequest {
  if (!Array.isArray(request.input)) return request;
  const historicalByCallId = new Map(
    (resolution.historicalReplayItems ?? []).map((item) => [item.callId, item]),
  );
  if (resolution.replayItems === undefined) {
    return historicalByCallId.size === 0
      ? request
      : restoredHistoricalReplay(request, historicalByCallId);
  }
  const replayByCallId = new Map(
    resolution.replayItems.map((item) => [item.callId, item]),
  );
  const seen = new Set<string>();
  const input = request.input.map((item, index) => {
    if (item.type !== "function_call") return item;
    const replay = replayByCallId.get(item.callId);
    if (replay === undefined) return historicalItem(item, historicalByCallId);
    seen.add(item.callId);
    if (item.name !== replay.name || !sameToolArguments(item.arguments, replay.arguments)) {
      throw new FidelityError([
        continuationIssue(
          "router.continuation.affinity_conflict",
          `$.input[${index}]`,
          "the replayed tool call does not match the provider-signed continuation state",
        ),
      ], "request");
    }
    if (item.providerState !== undefined) {
      const state = item.providerState[0];
      const expected = replay.providerState[0];
      if (
        state.type !== expected.type ||
        state.signature !== expected.signature ||
        state.encoding !== expected.encoding
      ) {
        throw new FidelityError([
          continuationIssue(
            "router.continuation.affinity_conflict",
            `$.input[${index}].providerState`,
            "the client-supplied provider replay state conflicts with the continuation lease",
          ),
        ], "request");
      }
      return { ...item, arguments: replay.arguments };
    }
    return { ...item, arguments: replay.arguments, providerState: replay.providerState };
  });
  const missing = resolution.replayItems.find((item) => !seen.has(item.callId));
  if (missing !== undefined) {
    throw new FidelityError([
      continuationIssue(
        "router.continuation.affinity_missing",
        resolution.references.find(
          (reference) =>
            reference.key.type === "tool_call" &&
            reference.key.callId === missing.callId,
        )?.path ?? "$.input",
        "the client omitted the provider-signed tool call required by this continuation",
      ),
    ], "request");
  }
  const materialized = { ...request, input };
  assertCanonicalResponseRequest(materialized);
  return materialized;
}

/**
 * A historical call the ledger no longer holds keeps its signature-less shape;
 * the target's own dialect decides whether that is fatal or degradable.
 */
function historicalItem(
  item: InputItem,
  replayItems: ReadonlyMap<string, ContinuationToolCallReplay>,
): InputItem {
  if (item.type !== "function_call" || item.providerState !== undefined)
    return item;
  const replay = replayItems.get(item.callId);
  if (
    replay === undefined ||
    item.name !== replay.name ||
    !sameToolArguments(item.arguments, replay.arguments)
  )
    return item;
  return { ...item, arguments: replay.arguments, providerState: replay.providerState };
}

function restoredHistoricalReplay(
  request: CanonicalResponseRequest,
  replayItems: ReadonlyMap<string, ContinuationToolCallReplay>,
): CanonicalResponseRequest {
  if (!Array.isArray(request.input)) return request;
  const original = request.input;
  const input = original.map((item) => historicalItem(item, replayItems));
  if (input.every((item, index) => item === original[index])) return request;
  const materialized = { ...request, input };
  assertCanonicalResponseRequest(materialized);
  return materialized;
}

class ContinuationLeaseWriter {
  private readonly keys = new Map<string, ContinuationLookupKey>();
  private readonly replayItems = new Map<string, ContinuationToolCallReplay>();
  private readonly leaseId: string;
  private readonly createdAt: number;
  private reason: OpenContinuation["reason"] | undefined;

  constructor(
    private readonly router: TokedexRouter,
    private readonly context: ResponseContinuationOptions | undefined,
    private readonly target: ProviderContinuationTarget,
  ) {
    this.leaseId = `lease_${(context?.randomUuid ?? (() => crypto.randomUUID()))()}`;
    this.createdAt = (context?.now ?? Date.now)();
  }

  async add(open: OpenContinuation | undefined, path: string): Promise<boolean> {
    if (open === undefined) return false;
    if (this.context === undefined) {
      if (this.router.routes.length === 1) return false;
      throw new FidelityError([
        continuationIssue(
          "router.continuation.affinity_unavailable",
          path,
          "the continuation lease could not be committed before response output",
          undefined,
          this.target.providerProfileId,
        ),
      ]);
    }
    for (const key of open.keys) this.keys.set(continuationKeyId(key), key);
    for (const replay of open.replayItems ?? [])
      this.replayItems.set(replay.callId, replay);
    if (this.reason === undefined || open.reason === "client_tool_calls")
      this.reason = open.reason;
    const ttl = this.context.leaseTtlMs ?? DEFAULT_CONTINUATION_LEASE_TTL_MS;
    if (!Number.isFinite(ttl) || ttl <= 0)
      throw new TypeError(
        "continuation leaseTtlMs must be positive and finite",
      );
    await this.context.store.put({
      schemaVersion: 1,
      leaseId: this.leaseId,
      ownerKey: this.context.ownerKey,
      publicModelGroup: this.context.publicModelGroup,
      target: this.target,
      reason: this.reason ?? open.reason,
      keys: [...this.keys.values()],
      ...(this.replayItems.size === 0
        ? {}
        : { replayItems: [...this.replayItems.values()] }),
      createdAt: this.createdAt,
      expiresAt: this.createdAt + ttl,
    });
    return true;
  }
}

function providerAuthorError(
  provider: AdmissionProvider,
  message: string,
): ConfigurationErrorData {
  return {
    kind: "Configuration",
    subkind: "ProviderAuthorBug",
    message: `${provider.name}: ${message}`,
  };
}

/** What admission reads from a provider: its declared profile and analyzer. */
export type AdmissionProvider = Pick<ProviderClient, "name" | "profile" | "analyzeRequest">;

function effectiveProviderProfile(provider: AdmissionProvider): ProviderProfile {
  return (
    provider.profile ?? {
      id: provider.name,
      provider: provider.name,
      dialect: "openai.responses",
      capabilities: {},
      usage: {
        inputTokens: "cache_inclusive",
        outputTokens: "reasoning_inclusive",
        streaming: "cumulative",
      },
      // Providers that predate ProviderProfile have no declared reasoning
      // semantics. Keep the legacy unprofiled route permissive while still
      // routing its analyzer output through the central admission boundary.
      reasoningEffort: {
        named: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
        numeric: {
          minimum: Number.MIN_SAFE_INTEGER,
          maximum: Number.MAX_SAFE_INTEGER,
        },
      },
    }
  );
}

function requestFidelityPolicy(
  request: CanonicalResponseRequest,
  explicit?: FidelityPolicy,
): FidelityPolicy {
  return request.fidelity ?? explicit ?? "strict";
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

function degradationMatches(
  candidate: FidelityDegradation,
  approved: FidelityDegradation,
): boolean {
  return (
    candidate.code === approved.code &&
    (candidate.path === approved.path ||
      approved.relatedPaths?.includes(candidate.path) === true)
  );
}

function unapprovedDegradationIssue(
  degradation: FidelityDegradation,
  profile: ProviderProfile,
): FidelityIssue {
  return {
    code: "provider.fidelity.unapproved_degradation",
    path: degradation.path,
    ...(degradation.relatedPaths !== undefined
      ? { relatedPaths: degradation.relatedPaths }
      : {}),
    feature: degradation.feature,
    fidelity: "unsupported",
    providerProfileId: profile.id,
    reason:
      "provider analyzer returned a degradation not declared by the selected provider profile",
  };
}

function normalizeAnalyzerFidelity(
  profile: ProviderProfile,
  providerAnalysis: ProviderRequestAnalysis,
  effort: ReturnType<typeof analyzeReasoningEffort>,
  policy: FidelityPolicy,
): ProviderRequestAnalysis {
  const approved = evaluateProviderDegradations(
    profile,
    providerAnalysis.features,
    policy,
  );
  const retained: FidelityDegradation[] = [];
  const analyzerIssues: FidelityIssue[] = [];
  for (const candidate of providerAnalysis.degradations) {
    const match = approved.find((entry) =>
      degradationMatches(candidate, entry),
    );
    if (match !== undefined) retained.push(match);
    else analyzerIssues.push(unapprovedDegradationIssue(candidate, profile));
  }

  // Analyzer reports are untrusted input to the central admission boundary.
  // A lossy issue is never implicitly admissible; an exact profile rule is the
  // only path by which best-effort may remove it below.
  const normalizedIssues = providerAnalysis.issues.map((issue) =>
    issue.fidelity === "lossy_transform"
      ? { ...issue, fidelity: "unsupported" as const }
      : issue,
  );
  const normalizedHasUnsupported = normalizedIssues.some(
    (issue) => issue.fidelity === "unsupported",
  );
  const normalizedHasLossy = providerAnalysis.degradations.length > 0;
  const scalarFidelityIssue =
    providerAnalysis.fidelity === "unsupported" && !normalizedHasUnsupported
      ? [
          {
            code: "provider.fidelity.invalid_analysis",
            path: "$",
            feature: "provider fidelity analysis",
            fidelity: "unsupported" as const,
            providerProfileId: profile.id,
            reason:
              "provider analyzer reported unsupported without a structured issue",
          },
        ]
      : providerAnalysis.fidelity === "lossy_transform" && !normalizedHasLossy
        ? [
            {
              code: "provider.fidelity.invalid_analysis",
              path: "$",
              feature: "provider fidelity analysis",
              fidelity: "unsupported" as const,
              providerProfileId: profile.id,
              reason:
                "provider analyzer reported a lossy mapping without a profile-approved degradation",
            },
          ]
        : [];
  const merged = mergeFidelityReports(
    {
      ...providerAnalysis,
      issues: [...normalizedIssues, ...analyzerIssues, ...scalarFidelityIssue],
    },
    effort,
  );
  const applied = applyProviderDegradations(
    profile,
    providerAnalysis.features,
    merged.issues,
    policy,
  );
  const degradations = [...retained, ...applied.degradations].filter(
    (entry, index, all) =>
      all.findIndex(
        (candidate) =>
          candidate.code === entry.code && candidate.path === entry.path,
      ) === index,
  );
  return {
    ...fidelityReport(applied.issues, policy, degradations),
    features: providerAnalysis.features,
  };
}

function prepareAndAnalyzeCandidate(
  route: Route,
  candidateRequest: CanonicalResponseRequest,
  policy: FidelityPolicy,
  options: CandidateExecutionHooks,
) {
  const routedRequest = localRequest(() =>
    options.prepareCandidateRequest?.(candidateRequest, route) ??
    candidateRequest);
  const analysis = localRequest(() => analyzeCandidate(route.provider, routedRequest, policy));
  return { routedRequest, analysis };
}

function analyzeCandidate(
  provider: AdmissionProvider,
  request: CanonicalResponseRequest,
  policy: FidelityPolicy,
): ProviderRequestAnalysis {
  const analyzeRequest = provider.analyzeRequest;
  const profile = provider.profile;
  if (
    analyzeRequest === undefined &&
    ((profile?.constraints?.length ?? 0) > 0 ||
      (profile?.degradations?.length ?? 0) > 0)
  ) {
    throw new ConfigurationError(
      providerAuthorError(
        provider,
        "declares provider constraints but does not implement canonical analyzeRequest()",
      ),
    );
  }
  const providerAnalysis =
    analyzeRequest !== undefined
      ? analyzeRequest.call(provider, request, policy)
      : { ...fidelityReport(), features: new Set<ProviderRequestFeature>() };
  const effectiveProfile = effectiveProviderProfile(provider);
  const effort = analyzeReasoningEffort(request, effectiveProfile);
  const existingCodes = new Set(
    providerAnalysis.issues
      .map((issue) => issue.code)
      .filter((code): code is string => code !== undefined),
  );
  const newEffortIssues = effort.issues.filter(
    (issue) => issue.code === undefined || !existingCodes.has(issue.code),
  );
  return normalizeAnalyzerFidelity(
    effectiveProfile,
    providerAnalysis,
    fidelityReport(newEffortIssues, policy),
    policy,
  );
}

function uniqueFidelityIssues(
  issues: readonly FidelityIssue[],
): FidelityIssue[] {
  const seen = new Set<string>();
  return issues.filter((issue) => {
    const key = JSON.stringify(issue);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function continuationRoutes(
  router: TokedexRouter,
  request: CanonicalResponseRequest,
  options: Pick<ResponseCallOptions, "continuation" | "continuationSession" | "routePolicy">,
) {
  const dispatch = await sessionDispatchTarget(router, request, options.continuationSession);
  const continuation: ContinuationResolution = dispatch !== undefined
    ? { references: mergedContinuationReferences(request, undefined) }
    : await resolveContinuation(router, request, options.continuation);
  request = materializeContinuationReplay(request, continuation);
  const selectedRoutes = (await selectRoutes(
    router,
    request,
    dispatch?.target ?? continuation.target,
    options.routePolicy,
  )).filter(({ route }) => dispatch === undefined || route === dispatch.route);
  if (dispatch !== undefined && selectedRoutes.length === 0) throw new FidelityError([
    continuationIssue("router.continuation.affinity_unavailable", "$.input", "continuation session dispatch was removed by route policy"),
  ], "request");
  return { request, continuation, selectedRoutes };
}

/** Canonical, non-streaming SDK execution with the router's ordered failover policy. */
export async function respond(
  router: TokedexRouter,
  request: CanonicalResponseRequest,
  options: ResponseCallOptions = {},
): Promise<ModelInvocationResult> {
  assertCanonicalResponseRequest(request);
  assertContinuationOwner(options);
  const signal = options.signal ?? new AbortController().signal;
  const policy = requestFidelityPolicy(request, options.fidelity);
  const sleep = options.sleep ?? defaultSleep;
  const attempts: AttemptData[] = [];
  const failedRouteIndexes = new Set<number>();
  let lastError: RouterErrorData | undefined;
  const requestId = options.requestIdOverride ?? generateRequestId();
  const unsupportedCandidates: FidelityIssue[] = [];
  const unavailablePaths: string[] = [];
  let eligibleCandidates = 0;
  const resolution = await continuationRoutes(router, request, options).catch((error: unknown) => { throw admissionVeto(error); });
  request = resolution.request;
  const { continuation, selectedRoutes } = resolution;

  for (const { route, routeIndex } of selectedRoutes) {
    if (
      continuation.target !== undefined &&
      !routeMatchesLease(route, continuation.target)
    )
      continue;
    const invoke = route.provider.invoke;
    if (invoke === undefined) {
      throw new ConfigurationError(
        providerAuthorError(route.provider, "does not implement canonical invoke()"),
      );
    }
    const candidateRequest: CanonicalResponseRequest = {
      ...request,
      model: route.model,
    };
    const { routedRequest, analysis } = prepareAndAnalyzeCandidate(
      route, candidateRequest, policy, options,
    );
    if (analysis.fidelity === "unsupported") {
      unsupportedCandidates.push(
        ...analysis.issues.filter((issue) => issue.fidelity === "unsupported"),
      );
      if (continuation.target !== undefined)
        unavailablePaths.push(...analysis.issues.map((issue) => issue.path));
      continue;
    }
    eligibleCandidates += 1;
    const selectedDecision = fidelityDecision(
      effectiveProviderProfile(route.provider),
      analysis,
      policy,
    );
    let attemptNumber = 0;
    // The failure `retryWait` last retried this route after, which failover has not yet seen.
    let retried: RetriedFailure | undefined;

    while (attemptNumber < router.retries.maxAttempts) {
      const { decision, ended } = await admitRoute(route, selectedDecision, signal, options);
      const eventBase = () =>
        lifecycleBase({
          route,
          attempt: attemptNumber,
          routeIndex,
          requestId,
          tags: options.tags,
        });
      openAttempt(router, options.observers, eventBase, route, routedRequest);
      const startedAt = new Date();
      let providerBoundary = false;
      let sessionVeto = false;
      let sessionCompleted = false;
      let sessionAttempt: ResponseContinuationAttempt | undefined;
      // Only the served attempt's body reaches the caller's audit record.
      let attemptRaw: { readonly value: unknown } | undefined;
      try {
        // A call that ended during admission records that ending on this attempt.
        if (ended !== undefined) throw ended;
        sessionVeto = true;
        sessionAttempt = options.continuationSession?.beginAttempt(responseContinuationTarget(route));
        sessionVeto = false;
        providerBoundary = true;
        const result = await invoke.call(route.provider, routedRequest, {
          signal,
          ...(options.remainingMs !== undefined ? { remainingMs: options.remainingMs } : {}),
          ...(options.secrets !== undefined
            ? { secrets: options.secrets }
            : {}),
          fidelity: decision,
          ...(options.captureRaw !== undefined
            ? { captureRaw: (raw: unknown) => { attemptRaw = { value: raw }; } }
            : {}),
          ...(options.promptCachePlacement !== undefined
            ? { promptCachePlacement: options.promptCachePlacement }
            : {}),
          ...(options.promptCacheScope !== undefined
            ? { promptCacheScope: options.promptCacheScope }
            : {}),
        });
        const withDecision: ModelInvocationResult = {
          ...result,
          fidelity: decision,
          ...(result.invocation !== undefined
            ? {
                invocation: {
                  ...result.invocation,
                  fidelity: decision,
                },
              }
            : {
                invocation: {
                  id: result.responses[0]?.id ?? requestId,
                  fidelity: decision,
                },
              }),
        };
        assertModelInvocationResult(withDecision);
        providerBoundary = false;
        sessionVeto = true;
        sessionAttempt?.validateResult(result);
        sessionVeto = false;
        if (continuableTerminalResult(withDecision)) {
          const target = responseContinuationTarget(route);
          const writer = new ContinuationLeaseWriter(
            router,
            options.continuation,
            target,
          );
          const open = openContinuationFromResult(result, target.provider);
          if (sessionAttempt !== undefined) {
            sessionVeto = true;
            if (open !== undefined) await sessionAttempt.stage(structuredClone(open), "$.output", result);
            sessionVeto = false;
          } else await writer.add(open, "$.output");
        }
        if (attemptRaw !== undefined) options.captureRaw?.(attemptRaw.value);
        if (sessionAttempt !== undefined && sessionReadyResult(result)) {
          if (signal.aborted) throw materializeRouterError({ kind: "Network", subkind: networkErrorSubkind(signal.reason, signal), provider: route.provider.name, model: route.model, message: "Continuation staging was cancelled." });
          sessionVeto = true;
          await sessionAttempt.complete(result);
          if (signal.aborted) throw materializeRouterError({ kind: "Network", subkind: networkErrorSubkind(signal.reason, signal), provider: route.provider.name, model: route.model, message: "Continuation staging was cancelled." });
          sessionCompleted = true;
          sessionVeto = false;
        }
        if (!sessionCompleted && sessionAttempt !== undefined) {
          sessionVeto = true;
          const attempt = sessionAttempt;
          sessionAttempt = undefined;
          attempt.discard();
          sessionVeto = false;
        }
        notifyDeploymentSelected(
          options.onDeploymentSelected,
          route,
          routeIndex,
        );
        fanoutResponseObservers(router, options.observers, {
          ...eventBase(),
          protocol: "responses",
          stage: "completion",
          result: withDecision,
          durationMs: Date.now() - startedAt.getTime(),
        });
        if (continuation.unleasedToolCalls === true && unleasedResultServed(withDecision)) notifyUnleasedToolCallsServed(options.continuation?.onUnleasedToolCallsServed);
        return withDecision;
      } catch (error) {
        if (!sessionCompleted && sessionAttempt !== undefined) {
          const attempt = sessionAttempt;
          sessionAttempt = undefined;
          try { attempt.discard(); }
          catch (discardError) { error = discardError; sessionVeto = true; providerBoundary = false; }
        }
        const data = sessionVeto ? sessionErrorData(error) : admittedProviderFailure(errorToData(error, route), providerBoundary ? decision : undefined);
        if (providerBoundary && !sessionVeto && isCandidateLocalRefusal(error) && lastError !== undefined) {
          fanoutResponseObservers(router, options.observers, {
            ...eventBase(), protocol: 'responses', stage: 'error', error: data,
            durationMs: Date.now() - startedAt.getTime(),
          });
          if (retried !== undefined && !failoverAllows(options, retried)) {
            if (retried.error instanceof FidelityError && retried.error.phase === "request") throw retried.error;
            throw materializeRouterError(retried.data);
          }
          break;
        }
        lastError = data;
        failedRouteIndexes.add(routeIndex);
        attempts.push({
          route: { provider: route.provider.name, model: route.model },
          error: data,
          durationMs: Date.now() - startedAt.getTime(),
          startedAt: startedAt.toISOString(),
        });
        fanoutResponseObservers(router, options.observers, {
          ...eventBase(),
          protocol: "responses",
          stage: "error",
          error: data,
          durationMs: Date.now() - startedAt.getTime(),
        });
        // A provider result that passed canonical validation must never be
        // submitted again merely because committing its continuation failed.
        // It still needs a terminal error event to close observers.
        if (sessionVeto || !providerBoundary || isCandidateLocalRefusal(error)) throw admissionVeto(error);
        // A fired signal ends the call whatever its reason; a deadline's own
        // Timeout is retryable in itself, but leaves nothing to retry with.
        if (signal.aborted || (data.kind === "Network" && data.subkind === "Abort")) {
          throw materializeRouterError(data);
        }
        if (isInvalidProviderResponse(data) || isDocumentInputFailure(data)) {
          throw materializeRouterError(data);
        }
        // An embedder's own retry decision comes before failover: it may
        // retry this route on a failure that would not move to the next.
        const retryWait = options.retryWait === undefined || attemptNumber + 1 >= router.retries.maxAttempts
          ? undefined
          : options.retryWait(data, attemptNumber);
        if (retryWait === undefined && options.failover !== undefined && !options.failover(data)) {
          if (error instanceof FidelityError && error.phase === "request") throw error;
          throw materializeRouterError(data);
        }
        if (options.retryWait !== undefined && retryWait === undefined) break;
        if (retryWait === undefined && !isRetryable(data)) break;
        if (attemptNumber + 1 >= router.retries.maxAttempts) {
          break;
        }
        const backoffMs = retryWait ?? backoffForAttempt(
          router.retries,
          attemptNumber,
          data,
        );
        attemptNumber += 1;
        retried = retryWait === undefined ? undefined : { error, data };
        await waitBeforeRetry(router, options, sleep, signal, { route, routeIndex, requestId, attempt: attemptNumber, error: data, backoffMs });
      }
    }
  }

  if (eligibleCandidates === 0 && continuation.target !== undefined) {
    throw new FidelityError([
      continuationIssue(
        "router.continuation.affinity_unavailable",
        continuation.references[0]?.path ?? "$.input",
        "the leased provider continuation target is unavailable or cannot faithfully encode the request",
        unavailablePaths,
        continuation.target.providerProfileId,
      ),
    ], "request");
  }
  if (eligibleCandidates === 0 && unsupportedCandidates.length > 0) {
    throw new FidelityError(uniqueFidelityIssues(unsupportedCandidates), "request");
  }
  if (lastError === undefined) {
    throw new ConfigurationError({
      kind: "Configuration",
      subkind: "InvalidConfig",
      message: "respond: router has no routes",
    });
  }
  if (failedRouteIndexes.size === 1) throw materializeRouterError(lastError);
  throw new AllRoutesFailedError({
    kind: "AllRoutesFailed",
    attempts,
    message: `All ${failedRouteIndexes.size} canonical provider routes failed after ${attempts.length} attempts`,
  });
}

/**
 * Admit a canonical request to one provider the way `respond` admits a route
 * candidate. A provider that serves the Chat lane's `chat()`/`stream()`
 * through its canonical encoder admits there with this, so both lanes refuse
 * the same requests and disclose the same transforms.
 */
export function admitProviderRequest(
  provider: AdmissionProvider,
  request: CanonicalResponseRequest,
  fidelity?: FidelityPolicy,
): FidelityDecision {
  assertCanonicalResponseRequest(request);
  const policy = requestFidelityPolicy(request, fidelity);
  return fidelityDecision(effectiveProviderProfile(provider), analyzeCandidate(provider, request, policy), policy);
}

/** Options for `countInputTokens`. */
export interface InputTokenCountOptions {
  /** Aborts the count. */
  readonly signal?: AbortSignal;
  /** Request-scoped resolver for sensitive values the request refers to by handle. */
  readonly secrets?: SensitiveValueResolver;
  /** Whether the caller's public wire already placed prompt-cache breakpoints, so providers must not add their own. */
  readonly promptCachePlacement?: PromptCachePlacement;
  /** The same vetoable admission `respond` applies to the selected decision. */
  readonly admitFidelity?: ResponseFidelityAdmission;
  /** Milliseconds left before the call's deadline, when it has one; no count starts once none is left, as in `respond`. */
  readonly remainingMs?: () => number;
}

/** Result of `countInputTokens`. */
export interface InputTokenCount {
  /** Number of input tokens the request would use. */
  readonly inputTokens: number;
  /** True when no provider count was available and this is a local estimate. */
  readonly estimated: boolean;
  /** Route the count was made for. */
  readonly route: Route;
}

/**
 * Count the input tokens the first route able to serve this request would be
 * sent. The route is chosen the way `respond` chooses its first candidate, and
 * the provider counts what its encoder would put on the wire. A provider with
 * no counting endpoint gets a local estimate, flagged as such.
 */
export async function countInputTokens(
  router: TokedexRouter,
  request: CanonicalResponseRequest,
  options: InputTokenCountOptions = {},
): Promise<InputTokenCount> {
  assertCanonicalResponseRequest(request);
  const signal = options.signal ?? new AbortController().signal;
  const policy = requestFidelityPolicy(request);
  const unsupported: FidelityIssue[] = [];
  for (const route of router.routes) {
    const routedRequest: CanonicalResponseRequest = { ...request, model: route.model };
    const analysis = localRequest(() => analyzeCandidate(route.provider, routedRequest, policy));
    if (analysis.fidelity === "unsupported") {
      unsupported.push(...analysis.issues.filter((issue) => issue.fidelity === "unsupported"));
      continue;
    }
    const selected = fidelityDecision(effectiveProviderProfile(route.provider), analysis, policy);
    const { decision, ended } = await admitRoute(route, selected, signal, options);
    if (ended !== undefined) throw admissionVeto(ended);
    const count = route.provider.countInputTokens;
    if (count === undefined) {
      return { inputTokens: estimateCanonicalInputTokens(routedRequest), estimated: true, route };
    }
    let inputTokens: number;
    try {
      inputTokens = await count.call(route.provider, routedRequest, {
        signal,
        ...(options.remainingMs !== undefined ? { remainingMs: options.remainingMs } : {}),
        fidelity: decision,
        ...(options.secrets !== undefined ? { secrets: options.secrets } : {}),
        ...(options.promptCachePlacement !== undefined ? { promptCachePlacement: options.promptCachePlacement } : {}),
      });
    } catch (error) {
      // A count only sizes the caller's context budget, so an unavailable
      // counter degrades to the estimate. A refusal of the request stays one,
      // and so does a call that has ended: once it is cancelled or past its
      // deadline, the caller gets that failure, not an estimate.
      const ended = signal.aborted || (options.remainingMs !== undefined && options.remainingMs() <= 0);
      if (ended || !countUnavailable(error)) {
        const data = extractRouterErrorData(error);
        if (data?.kind === 'Provider' || data?.kind === 'Network') throw materializeRouterError(admittedProviderFailure(data, decision));
        throw error;
      }
      return { inputTokens: estimateCanonicalInputTokens(routedRequest), estimated: true, route };
    }
    if (!Number.isSafeInteger(inputTokens) || inputTokens < 0) {
      throw new ProviderError({
        kind: "Provider",
        subkind: "ServerError",
        provider: route.provider.name,
        model: route.model,
        invalidResponse: true,
        admittedFidelity: decision,
        message: `${route.provider.name}: token count is not a nonnegative integer`,
      });
    }
    return { inputTokens, estimated: false, route };
  }
  if (unsupported.length > 0) throw new FidelityError(uniqueFidelityIssues(unsupported), "request");
  throw new ConfigurationError({
    kind: "Configuration",
    subkind: "InvalidConfig",
    message: "countInputTokens: router has no routes",
  });
}

// Roughly four characters a token for text. Inline media is counted at a flat
// rate instead: its encoded length says nothing about what a model charges.
// Signatures and encrypted reasoning are opaque replay state, not prompt text.
const CHARACTERS_PER_TOKEN = 4;
const INLINE_MEDIA_TOKENS = 1_600;
const OPAQUE_STATE_KEY = /signature|encrypted/iu;

function admittedProviderFailure(data: RouterErrorData, decision: FidelityDecision | undefined): RouterErrorData {
  if (data.kind === 'AllRoutesFailed' && decision === undefined) {
    return { ...data, attempts: data.attempts.map((attempt) => ({ ...attempt, error: admittedProviderFailure(attempt.error, undefined) })) };
  }
  if (data.kind !== 'Provider' && data.kind !== 'Network') return data;
  const { admittedFidelity: _previous, ...original } = data;
  return extractRouterErrorData(materializeRouterError({ ...original,
    ...(decision === undefined || (data.kind === 'Network' && data.subkind === 'Abort') ? {} : { admittedFidelity: decision }),
  })) ?? original;
}

function admissionVeto(error: unknown): unknown {
  const data = extractRouterErrorData(error);
  if (data?.kind !== 'AllRoutesFailed' && ((data?.kind !== 'Provider' && data?.kind !== 'Network') || data.admittedFidelity === undefined)) return error;
  return materializeRouterError(admittedProviderFailure(data, undefined));
}

/**
 * Asks the embedder's admission about one route before anything is recorded
 * for it. Admission is a trusted embedder-policy boundary, not provider code:
 * its veto reaches the caller as itself, outside retry and failover, and no
 * observer records a provider attempt that was never made. A call that ended
 * first (cancelled or out of time) is not a veto: the attempt still opens and
 * records that ending, as it would at any later step (`ended`).
 */
async function admitRoute(
  route: Route,
  selected: FidelityDecision,
  signal: AbortSignal,
  options: { readonly admitFidelity?: ResponseFidelityAdmission; readonly remainingMs?: () => number },
): Promise<{ readonly decision: FidelityDecision; readonly ended?: unknown }> {
  let decision: FidelityDecision;
  try {
    decision = await whileActive(signal, () => options.admitFidelity?.(selected), () => cancelledRequest(route.provider.name, route.model, signal)) ?? selected;
  } catch (error) {
    if (signal.aborted) return { decision: selected, ended: error };
    throw admissionVeto(error);
  }
  try {
    throwIfCallEnded(route.provider.name, route.model, signal, options.remainingMs);
  } catch (error) {
    return { decision, ended: error };
  }
  return { decision };
}

/** Opens an admitted attempt's lifecycle: the route it selected and the request it submits. */
function openAttempt(
  router: TokedexRouter,
  observers: ReadonlyArray<LifecycleObserver<RouterLifecycleEvent>> | undefined,
  eventBase: () => LifecycleEventBase,
  route: Route,
  request: CanonicalResponseRequest,
): void {
  fanoutResponseObservers(router, observers, { ...eventBase(), protocol: "responses", stage: "route-select", route });
  fanoutResponseObservers(router, observers, { ...eventBase(), protocol: "responses", stage: "pre-submit", request });
}

/**
 * A failure `retryWait` retried a route in place after. A retry is decided
 * before failover is asked, so whether the walk may move on from that failure
 * stays open until the retry settles it.
 */
interface RetriedFailure {
  readonly error: unknown;
  readonly data: RouterErrorData;
}

/**
 * Whether the walk may move on from a route whose retry in place was refused
 * before it was sent. The refusal ends the visit, and failover decides now,
 * on the failure the retry followed, exactly as it would have had that
 * failure not been retried: the next route is entered only where failover
 * moves on from it, so the call never ends on a later route's refusal.
 */
function failoverAllows(options: Pick<CandidateExecutionHooks, "failover">, retried: RetriedFailure): boolean {
  return options.failover === undefined || options.failover(retried.data);
}

/** One retry of a route: the attempt it starts, the failure it follows and the wait before it. */
interface RouteRetry {
  readonly route: Route;
  readonly routeIndex: number;
  readonly requestId: string;
  readonly attempt: number;
  readonly error: RouterErrorData;
  readonly backoffMs: number;
}

/**
 * Announces a retry of the same route and waits out its backoff. An abort
 * during the wait ends the call as cancelled; any other failure of the wait
 * ends the call with that failure, never with another attempt.
 */
async function waitBeforeRetry(
  router: TokedexRouter,
  options: Pick<ResponseCallOptions, "observers" | "tags">,
  sleep: (ms: number, signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
  { route, routeIndex, requestId, attempt, error, backoffMs }: RouteRetry,
): Promise<void> {
  fanoutResponseObservers(router, options.observers, {
    ...lifecycleBase({ route, attempt, routeIndex, requestId, tags: options.tags }),
    protocol: "responses",
    stage: "retry-attempt",
    error,
    backoffMs,
  });
  try {
    await sleep(backoffMs, signal);
  } catch (caught) {
    if (signal.aborted) throw cancelledRequest(route.provider.name, route.model, signal);
    const sleepError = errorToData(caught, route);
    if (sleepError.kind === "Network" && sleepError.subkind === "Abort") {
      throw materializeRouterError(admittedProviderFailure(sleepError, undefined));
    }
    throw admissionVeto(caught);
  }
}

function localRequest<T>(run: () => T): T {
  try { return run(); }
  catch (error) { throw admissionVeto(error); }
}

function countUnavailable(error: unknown): boolean {
  const data = extractRouterErrorData(error);
  if (data === undefined) return false;
  if (data.kind === "Network") return data.subkind !== "Abort";
  return data.kind === "Provider" && (
    data.invalidResponse === true
    || data.subkind === "RateLimit"
    || data.subkind === "ServerError"
    || data.subkind === "ServiceUnavailable"
  );
}

/** A provider-independent estimate of a request's input tokens. */
export function estimateCanonicalInputTokens(request: CanonicalResponseRequest): number {
  let characters = 0;
  let media = 0;
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      if (value.startsWith("data:")) media += 1;
      else characters += value.length;
    } else if (Array.isArray(value)) {
      for (const entry of value) visit(entry);
    } else if (value !== null && typeof value === "object") {
      if ((value as { type?: unknown }).type === "base64") {
        media += 1;
        return;
      }
      for (const [key, entry] of Object.entries(value)) {
        if (OPAQUE_STATE_KEY.test(key)) continue;
        characters += key.length;
        visit(entry);
      }
    }
  };
  visit(request.instructions);
  visit(request.input);
  visit(request.tools);
  return Math.ceil(characters / CHARACTERS_PER_TOKEN) + media * INLINE_MEDIA_TOKENS;
}

/**
 * Canonical item/event stream with failover permitted only before first yield.
 * A route is retried in place only when `retryWait` asks for it, and only
 * before the stream commits.
 */
export async function* streamResponse(
  router: TokedexRouter,
  request: CanonicalResponseRequest,
  options: ResponseStreamOptions = {},
): AsyncGenerator<ModelStreamEvent, void, void> {
  assertCanonicalResponseRequest(request);
  assertContinuationOwner(options);
  const signal = options.signal ?? new AbortController().signal;
  const policy = requestFidelityPolicy(request, options.fidelity);
  const requestId = options.requestIdOverride ?? generateRequestId();
  const sleep = options.sleep ?? defaultSleep;
  const attempts: AttemptData[] = [];
  const failedRouteIndexes = new Set<number>();
  let lastError: RouterErrorData | undefined;
  const unsupportedCandidates: FidelityIssue[] = [];
  const unavailablePaths: string[] = [];
  let eligibleCandidates = 0;
  let nextAttemptToken = 0;
  const resolution = await continuationRoutes(router, request, options).catch((error: unknown) => { throw admissionVeto(error); });
  request = resolution.request;
  const { continuation, selectedRoutes } = resolution;

  routes: for (const { route, routeIndex } of selectedRoutes) {
    if (
      continuation.target !== undefined &&
      !routeMatchesLease(route, continuation.target)
    )
      continue;
    const streamEvents = route.provider.streamEvents;
    if (streamEvents === undefined) {
      throw new ConfigurationError(
        providerAuthorError(
          route.provider,
          "does not implement canonical streamEvents()",
        ),
      );
    }
    const candidateRequest: CanonicalResponseRequest = {
      ...request,
      model: route.model,
      stream: true,
    };
    const { routedRequest, analysis } = prepareAndAnalyzeCandidate(
      route, candidateRequest, policy, options,
    );
    if (analysis.fidelity === "unsupported") {
      unsupportedCandidates.push(
        ...analysis.issues.filter((issue) => issue.fidelity === "unsupported"),
      );
      if (continuation.target !== undefined)
        unavailablePaths.push(...analysis.issues.map((issue) => issue.path));
      continue;
    }
    eligibleCandidates += 1;
    const routeDecision = fidelityDecision(
      effectiveProviderProfile(route.provider),
      analysis,
      policy,
    );
    // The failure `retryWait` last retried this route after, which failover has not yet seen.
    let retried: RetriedFailure | undefined;
    for (let attemptNumber = 0; ; attemptNumber += 1) {
      // Each native invocation, a retry included, has its own token, so an
      // embedder discards what an uncommitted attempt projected.
      const attemptToken = `${requestId}:${nextAttemptToken++}`;
      const { decision, ended } = await admitRoute(route, routeDecision, signal, options);
      const eventBase = () =>
        lifecycleBase({
          route,
          attempt: attemptNumber,
          routeIndex,
          requestId,
          tags: options.tags,
        });
      openAttempt(router, options.observers, eventBase, route, routedRequest);
      const startedAt = new Date();
      fanoutResponseObservers(router, options.observers, {
        ...eventBase(),
        protocol: "responses",
        stage: "stream-start",
      });

      let committed = false;
      // Held until this attempt commits, so an attempt that fails over before
      // committing never reaches the caller's audit record.
      const captureRawEvent = options.captureRawEvent;
      const heldRawEvents: unknown[] = [];
      let rawEventBytes = 0;
      let rawEventsTruncated = false;
      let truncationReported = false;
      const releaseRawEvents = (): void => {
        sessionVeto = true;
        if (captureRawEvent !== undefined) for (const raw of heldRawEvents.splice(0)) localRequest(() => captureRawEvent(raw));
        if (rawEventsTruncated && !truncationReported) {
          truncationReported = true;
          localRequest(() => options.onRawEventsTruncated?.());
        }
        sessionVeto = false;
      };
      const onRawEvent = (raw: unknown): void => {
        if (captureRawEvent === undefined || rawEventsTruncated) return;
        sessionVeto = true;
        if (options.rawEventBudgetBytes !== undefined) {
          rawEventBytes += UTF8.encode(JSON.stringify(raw)).byteLength;
          if (rawEventBytes > options.rawEventBudgetBytes) {
            rawEventsTruncated = true;
            if (committed) releaseRawEvents();
            sessionVeto = false;
            return;
          }
        }
        if (committed) {
          captureRawEvent(raw);
        }
        else heldRawEvents.push(raw);
        sessionVeto = false;
      };
      let streamExhausted = false;
      let errorData: RouterErrorData | undefined;
      let caughtError: unknown;
      const terminalResponses = new Map<
        number,
        {
          readonly response: CanonicalResponse;
          readonly coordinate: ResponseCoordinate;
        }
      >();
      let invocation: InvocationMetadata | undefined;
      let decisionAttached = false;
      let providerBoundary = false;
      let sessionVeto = false;
      let sessionCompleted = false;
      let sessionAttempt: ResponseContinuationAttempt | undefined;
      let terminalEventError: RouterErrorData | undefined;
      let candidateTerminalSeen = false;
      let streamErrorSeen = false;
      let sawCandidateEvent = false;
      const terminalCandidateIndexes = new Set<number>();
      let invocationTerminalResult: ModelInvocationResult | undefined;
      let completedResult: ModelInvocationResult | undefined;
      const target = responseContinuationTarget(route);
      const continuationWriter = new ContinuationLeaseWriter(
        router,
        options.continuation,
        target,
      );

      try {
        // A call that ended during admission records that ending on this attempt.
        if (ended !== undefined) throw ended;
        sessionVeto = true;
        sessionAttempt = options.continuationSession?.beginAttempt(target);
        sessionVeto = false;
        providerBoundary = true;
        const iterator = streamEvents.call(
          route.provider,
          routedRequest,
          {
            signal,
            ...(options.remainingMs !== undefined ? { remainingMs: options.remainingMs } : {}),
            ...(options.secrets !== undefined
              ? { secrets: options.secrets }
              : {}),
            fidelity: decision,
            ...(options.promptCachePlacement !== undefined
              ? { promptCachePlacement: options.promptCachePlacement }
              : {}),
            ...(options.promptCacheScope !== undefined
              ? { promptCacheScope: options.promptCacheScope }
              : {}),
            ...(captureRawEvent !== undefined ? { captureRawEvent: onRawEvent } : {}),
            ...(options.observeUsage !== undefined ? { observeUsage: options.observeUsage } : {}),
          },
        )[Symbol.asyncIterator]();
        let exhausted = false;
        let primaryFailure = false;
        try {
        while (true) {
          providerBoundary = true;
          const next = await iterator.next();
          if (next.done) { exhausted = true; break; }
          const rawEvent = next.value;
          if (invocationTerminalResult !== undefined || streamErrorSeen) {
            throw new CanonicalValidationError('$.stream', 'event after terminal invocation lifecycle');
          }
          if (!isCandidateModelStreamEvent(rawEvent)) {
            if (sawCandidateEvent) {
              throw new CanonicalValidationError('$.stream', 'cannot mix candidate events with an invocation terminal');
            }
            const result: ModelInvocationResult = {
              ...rawEvent.event.result,
              fidelity: decision,
              invocation: {
                ...rawEvent.event.result.invocation!,
                fidelity: decision,
              },
            };
            const event: ModelStreamEvent = {
              ...rawEvent,
              fidelity: decision,
              event: { ...rawEvent.event, result },
            };
            assertModelStreamEvent(event);
            providerBoundary = false;
            sessionVeto = true;
            sessionAttempt?.validateEvent(rawEvent);
            sessionVeto = false;
            const commitsPublicOutput = options.commitsPublicOutput?.(event, { continuationPersisted: false, attemptToken }) ?? true;
            if (!committed && commitsPublicOutput) {
              notifyDeploymentSelected(options.onDeploymentSelected, route, routeIndex);
              committed = true;
              releaseRawEvents();
            }
            fanoutResponseObservers(router, options.observers, { ...eventBase(), protocol: 'responses', stage: 'chunk', event });
            yield event;
            invocationTerminalResult = result;
            continue;
          }
          sawCandidateEvent = true;
          const event: ModelStreamEvent = !decisionAttached
            ? {
                ...rawEvent,
                fidelity: decision,
                invocation: {
                  ...(rawEvent.invocation ?? { id: rawEvent.event.responseId }),
                  fidelity: decision,
                },
              }
            : {
                ...rawEvent,
                ...(rawEvent.fidelity === undefined ? {} : { fidelity: decision }),
                ...(rawEvent.invocation === undefined ? {} : { invocation: { ...rawEvent.invocation, fidelity: decision } }),
              };
          decisionAttached = true;
          assertModelStreamEvent(event);
          providerBoundary = false;
          sessionVeto = true;
          sessionAttempt?.validateEvent(rawEvent);
          sessionVeto = false;
          providerBoundary = true;
          if (!isCandidateModelStreamEvent(event)) throw new CanonicalValidationError('$.stream', 'invocation terminal cannot be mixed with candidate handling');
          if (terminalCandidateIndexes.has(event.responseIndex)) {
            throw new CanonicalValidationError('$.stream', `received an event after candidate ${event.responseIndex} reached a terminal lifecycle`);
          }
          if (event.invocation !== undefined)
            invocation = mergeInvocationMetadata(invocation, event.invocation);
          providerBoundary = false;
          let continuationPersisted = false;
          if (event.event.type === "response.output_item.done") {
            const open = openContinuationFromOutputItem(event.event.item);
            if (sessionAttempt !== undefined) {
              sessionVeto = true;
              if (open !== undefined) await sessionAttempt.stage(structuredClone(open), `$.output[${event.event.outputIndex}]`, rawEvent);
              sessionVeto = false;
            } else continuationPersisted = await continuationWriter.add(open, `$.output[${event.event.outputIndex}]`);
          }
          if (
            (event.event.type === "response.completed" ||
              event.event.type === "response.incomplete") &&
            continuableTerminalResponse(event.event.response)
          ) {
            const open = openContinuationFromResponse(event.event.response, target.provider);
            if (sessionAttempt !== undefined) {
              sessionVeto = true;
              if (open !== undefined) await sessionAttempt.stage(structuredClone(open), "$.output", rawEvent);
              sessionVeto = false;
            } else continuationPersisted = await continuationWriter.add(open, "$.output");
          }
          const terminalResponse = terminalResponseFrom(event);
          if (terminalResponse !== undefined) {
            terminalResponses.set(event.responseIndex, {
              response: terminalResponse,
              coordinate: {
                responseIndex: event.responseIndex,
                inputIndex: event.inputIndex,
                candidateIndex: event.candidateIndex,
              },
            });
          }
          // A provider error event before anything reached the caller is the
          // provider's error, not output, so retry and failover apply to it.
          if (!committed && event.event.type === "error") {
            const error = event.event.error;
            providerBoundary = true;
            throw materializeRouterError({
              kind: "Provider",
              subkind: "ServerError",
              provider: route.provider.name,
              model: routedRequest.model,
              message: error.message,
              providerCode: error.code,
              ...options.classifyStreamFailure?.(error, route),
            });
          }
          // A successfully persisted lease is irreversible even when the
          // public projection below subsequently rejects the event. Latch this
          // before calling projection code so no retry path can cross-fallback
          // away from state that the continuation store now owns.
          if (!committed && continuationPersisted) {
            notifyDeploymentSelected(
              options.onDeploymentSelected,
              route,
              routeIndex,
            );
            committed = true;
            releaseRawEvents();
          }
          providerBoundary = false;
          const commitsPublicOutput =
            options.commitsPublicOutput?.(event, { continuationPersisted, attemptToken }) ?? true;
          if (!committed && commitsPublicOutput) {
            notifyDeploymentSelected(
              options.onDeploymentSelected,
              route,
              routeIndex,
            );
            committed = true;
            releaseRawEvents();
          }
          fanoutResponseObservers(router, options.observers, {
            ...eventBase(),
            protocol: "responses",
            stage: "chunk",
            event,
          });
          yield event;
          if (event.event.type === "error") {
            streamErrorSeen = true;
            terminalEventError = {
              kind: "Provider",
              subkind: "ServerError",
              provider: route.provider.name,
              model: routedRequest.model,
              message: event.event.error.message,
              ...(event.event.error.code !== undefined
                ? { providerCode: event.event.error.code }
                : {}),
            };
          }
          if (
            event.event.type === "response.completed" ||
            event.event.type === "response.incomplete" ||
            event.event.type === "response.failed"
          ) {
            candidateTerminalSeen = true;
            terminalCandidateIndexes.add(event.responseIndex);
          }
        }
        } catch (error) {
          primaryFailure = true;
          throw error;
        } finally {
          if (!exhausted) {
            const primaryProviderBoundary = providerBoundary;
            const primarySessionVeto = sessionVeto;
            try { await iterator.return?.(); }
            catch (error) {
              if (!primaryFailure) {
                providerBoundary = false;
                throw admissionVeto(error);
              }
            } finally {
              if (primaryFailure) {
                providerBoundary = primaryProviderBoundary;
                sessionVeto = primarySessionVeto;
              }
            }
          }
        }
        if (!candidateTerminalSeen && invocationTerminalResult === undefined && !streamErrorSeen) {
          providerBoundary = true;
          throw new ProviderError({
            kind: "Provider",
            subkind: "ServerError",
            provider: route.provider.name,
            model: routedRequest.model,
            message: "provider stream ended without a terminal event",
            invalidResponse: true,
          });
        }
        streamExhausted = true;
        if (terminalEventError === undefined && sessionAttempt !== undefined) {
          if (signal.aborted) throw materializeRouterError({ kind: "Network", subkind: networkErrorSubkind(signal.reason, signal), provider: route.provider.name, model: route.model, message: "Continuation staging was cancelled." });
          const ordered = [...terminalResponses.entries()].sort(([left], [right]) => left - right);
          completedResult = invocationTerminalResult ?? {
            fidelity: decision,
            invocation: { ...(invocation ?? { id: ordered[0]?.[1].response.id ?? requestId }), fidelity: decision },
            responses: ordered.map(([, terminal]) => terminal.response),
            coordinates: ordered.map(([, terminal]) => terminal.coordinate),
          };
          assertModelInvocationResult(completedResult);
          // Served auditing can throw; it must succeed before staged readiness.
          releaseRawEvents();
          if (sessionReadyResult(completedResult)) {
            sessionVeto = true;
            await sessionAttempt.complete(completedResult);
            if (signal.aborted) throw materializeRouterError({ kind: "Network", subkind: networkErrorSubkind(signal.reason, signal), provider: route.provider.name, model: route.model, message: "Continuation staging was cancelled." });
            sessionCompleted = true;
            sessionVeto = false;
          }
        }
        if (terminalEventError !== undefined) {
          providerBoundary = true;
          errorData = admittedProviderFailure(terminalEventError, decision);
          caughtError = materializeRouterError(errorData);
        }
      } catch (error) {
        caughtError = error;
        errorData = sessionVeto ? sessionErrorData(error) : admittedProviderFailure(errorToData(error, route), providerBoundary ? decision : undefined);
      } finally {
        const forcedClosure = !streamExhausted && errorData === undefined;
        let discardFailed = false;
        if (!sessionCompleted) {
          try { sessionAttempt?.discard(); }
          catch (error) {
            discardFailed = true;
            sessionVeto = true;
            providerBoundary = false;
            caughtError = admissionVeto(error);
            errorData = sessionErrorData(error);
          }
        }
        if (forcedClosure && errorData === undefined) {
          errorData = {
            kind: "Network",
            subkind: "Abort",
            provider: route.provider.name,
            model: routedRequest.model,
            message: "Stream consumption was cancelled.",
          };
        }

        fanoutResponseObservers(router, options.observers, {
          ...eventBase(),
          protocol: "responses",
          stage: "stream-end",
        });

        // Async-generator `return()` resumes only this finally block, so emit its
        // terminal abort here; the normal error path below is unreachable.
        if (forcedClosure && errorData !== undefined) {
          fanoutResponseObservers(router, options.observers, {
            ...eventBase(),
            protocol: "responses",
            stage: "error",
            error: errorData,
            durationMs: Date.now() - startedAt.getTime(),
          });
          if (discardFailed) throw caughtError;
        }
      }

      if (errorData === undefined) {
        if (invocationTerminalResult !== undefined) {
          assertModelInvocationResult(invocationTerminalResult);
          if (!committed) notifyDeploymentSelected(options.onDeploymentSelected, route, routeIndex);
          releaseRawEvents();
          fanoutResponseObservers(router, options.observers, {
            ...eventBase(),
            protocol: 'responses',
            stage: 'completion',
            result: invocationTerminalResult,
            durationMs: Date.now() - startedAt.getTime(),
          });
          if (continuation.unleasedToolCalls === true && unleasedResultServed(invocationTerminalResult)) notifyUnleasedToolCallsServed(options.continuation?.onUnleasedToolCallsServed);
          return;
        }
        const ordered = [...terminalResponses.entries()].sort(
          ([left], [right]) => left - right,
        );
        const result: ModelInvocationResult = {
          fidelity: decision,
          invocation: {
            ...(invocation ?? {
              id: [...terminalResponses.values()][0]?.response.id ?? requestId,
            }),
            fidelity: decision,
          },
          responses: ordered.map(([, terminal]) => terminal.response),
          coordinates: ordered.map(([, terminal]) => terminal.coordinate),
        };
        assertModelInvocationResult(result);
        // A trusted consumer may buffer every public frame until it can persist
        // replay state. Successful stream exhaustion still identifies the route
        // that served it, even though no frame or native lease committed early.
        if (!committed) notifyDeploymentSelected(options.onDeploymentSelected, route, routeIndex);
        releaseRawEvents();
        fanoutResponseObservers(router, options.observers, {
          ...eventBase(),
          protocol: "responses",
          stage: "completion",
          result,
          durationMs: Date.now() - startedAt.getTime(),
        });
        if (continuation.unleasedToolCalls === true && unleasedResultServed(result)) notifyUnleasedToolCallsServed(options.continuation?.onUnleasedToolCallsServed);
        return;
      }

      if (providerBoundary && !sessionVeto && !committed && isCandidateLocalRefusal(caughtError) && lastError !== undefined) {
        fanoutResponseObservers(router, options.observers, {
          ...eventBase(), protocol: 'responses', stage: 'error', error: errorData,
          durationMs: Date.now() - startedAt.getTime(),
        });
        if (retried !== undefined && !failoverAllows(options, retried)) {
          throw retried.data.kind === 'Provider' || retried.data.kind === 'Network' ? materializeRouterError(retried.data) : retried.error;
        }
        continue routes;
      }
      lastError = errorData;
      failedRouteIndexes.add(routeIndex);
      const durationMs = Date.now() - startedAt.getTime();
      attempts.push({
        route: { provider: route.provider.name, model: route.model },
        error: errorData,
        durationMs,
        startedAt: startedAt.toISOString(),
      });
      fanoutResponseObservers(router, options.observers, {
        ...eventBase(),
        protocol: "responses",
        stage: "error",
        error: errorData,
        durationMs,
      });

      // As in the synchronous path, a failure before the provider boundary
      // reaches the caller as itself, after the error that balances route selection.
      if (sessionVeto || !providerBoundary || isCandidateLocalRefusal(caughtError)) throw admissionVeto(caughtError);
      // A fired signal ends the call whatever its reason; a deadline's own
      // Timeout is retryable in itself, but leaves nothing to retry with.
      if (signal.aborted || (errorData.kind === "Network" && errorData.subkind === "Abort")) {
        throw materializeRouterError(errorData);
      }
      if (isInvalidProviderResponse(errorData) || isDocumentInputFailure(errorData)) {
        throw materializeRouterError(errorData);
      }
      if (committed) {
        throw errorData.kind === 'Provider' || errorData.kind === 'Network' ? materializeRouterError(errorData) : caughtError;
      }
      // Nothing reached the caller, so the embedder may retry this route before
      // failover decides whether the next is tried.
      const retryWait = options.retryWait === undefined || attemptNumber + 1 >= router.retries.maxAttempts
        ? undefined
        : options.retryWait(errorData, attemptNumber);
      if (retryWait === undefined && options.failover !== undefined && !options.failover(errorData)) {
        throw errorData.kind === 'Provider' || errorData.kind === 'Network' ? materializeRouterError(errorData) : caughtError;
      }
      if (retryWait === undefined) continue routes;
      retried = { error: caughtError, data: errorData };
      await waitBeforeRetry(router, options, sleep, signal, { route, routeIndex, requestId, attempt: attemptNumber + 1, error: errorData, backoffMs: retryWait });
    }
  }

  if (eligibleCandidates === 0 && continuation.target !== undefined) {
    throw new FidelityError([
      continuationIssue(
        "router.continuation.affinity_unavailable",
        continuation.references[0]?.path ?? "$.input",
        "the leased provider continuation target is unavailable or cannot faithfully encode the request",
        unavailablePaths,
        continuation.target.providerProfileId,
      ),
    ], "request");
  }
  if (eligibleCandidates === 0 && unsupportedCandidates.length > 0) {
    throw new FidelityError(uniqueFidelityIssues(unsupportedCandidates), "request");
  }
  if (lastError === undefined) {
    throw new ConfigurationError({
      kind: "Configuration",
      subkind: "InvalidConfig",
      message: "streamResponse: router has no routes",
    });
  }
  // A route retried in place still failed as one route, with its own error.
  if (failedRouteIndexes.size === 1) throw materializeRouterError(lastError);
  throw new AllRoutesFailedError({
    kind: "AllRoutesFailed",
    attempts,
    message: `All ${failedRouteIndexes.size} canonical provider streams failed before first public event`,
  });
}

function terminalResponseFrom(
  event: ModelStreamEvent,
): CanonicalResponse | undefined {
  switch (event.event.type) {
    case "response.completed":
    case "response.incomplete":
    case "response.failed":
      return event.event.response;
    default:
      return undefined;
  }
}
