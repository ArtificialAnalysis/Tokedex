import type { ResponseDeploymentSelection, ResponseFidelityAdmission, CandidateExecutionHooks, ResponseCallOptions } from './options.js';
import type { Route, TokedexRouter } from '../router.js';
import { responseDeploymentSelection } from './route-selection.js';
import type { LifecycleObserver, RouterLifecycleEvent, LifecycleEventBase } from '../observers.js';
import { fanoutObservers, lifecycleBase, errorToData } from '../internal/runner-shared.js';
import { type ProviderErrorData, type RouterErrorData, extractRouterErrorData, materializeRouterError } from '../errors.js';
import type { FidelityDecision } from '../ir/fidelity-types.js';
import type { CanonicalResponseRequest } from '../ir/request.js';
import type { CanonicalResponse, ResponseError } from '../ir/response.js';
import { whileActive, cancelledRequest, throwIfCallEnded } from '../internal/cancellation.js';

/** Tells the caller a turn with unleased tool calls was served. A callback that throws changes nothing. */
export function notifyUnleasedToolCallsServed(callback: (() => void) | undefined): void {
  try {
    callback?.();
  } catch {
    // Serving observations cannot retry or reject a successful invocation.
  }
}

/** Tells the caller which deployment served. A callback that throws changes nothing. */
export function notifyDeploymentSelected(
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

/** Sends one lifecycle event to the router's observers, then to the call's own. */
export function fanoutResponseObservers(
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

/**
 * Whether a buffered response the provider marks as failed leaves the caller
 * nothing: it names an error, or holds no output. Gemini also ends a turn this
 * way after text it did write, and that text is the caller's answer.
 */
export function failedWithoutAnswer(response: CanonicalResponse): boolean {
  return response.status === 'failed' && (response.error != null || response.output.length === 0);
}

/** What a failed response says went wrong. */
export function failedResponseError(response: CanonicalResponse): ResponseError {
  return response.error ?? { code: 'provider_error', message: 'provider response failed' };
}

/** A failure the provider reported in an answer it had accepted, as the call's error. */
export function reportedFailure(
  route: Route,
  model: string,
  error: ResponseError,
  classified?: Pick<ProviderErrorData, 'subkind' | 'statusCode' | 'providerType'>,
): ProviderErrorData {
  return { kind: 'Provider', subkind: 'ServerError', provider: route.provider.name, model, message: error.message, providerCode: error.code, ...classified };
}

/**
 * A provider or network failure with `decision` as its admitted fidelity,
 * replacing any it carried. An abort never carries one. Other failures come
 * back as they are, except that with no decision the attempts inside an
 * AllRoutesFailed lose theirs too.
 */
export function admittedProviderFailure(data: RouterErrorData, decision: FidelityDecision | undefined): RouterErrorData {
  if (data.kind === 'AllRoutesFailed' && decision === undefined) {
    return { ...data, attempts: data.attempts.map((attempt) => ({ ...attempt, error: admittedProviderFailure(attempt.error, undefined) })) };
  }
  if (data.kind !== 'Provider' && data.kind !== 'Network') return data;
  const { admittedFidelity: _previous, ...original } = data;
  return extractRouterErrorData(materializeRouterError({ ...original,
    ...(decision === undefined || (data.kind === 'Network' && data.subkind === 'Abort') ? {} : { admittedFidelity: decision }),
  })) ?? original;
}

/** The error to throw for a failure outside an admitted attempt: one that carries no admitted decision. */
export function admissionVeto(error: unknown): unknown {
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
export async function admitRoute(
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
export function openAttempt(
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
export interface RetriedFailure {
  /** The error as it was thrown. */
  readonly error: unknown;
  /** The same failure, classified. */
  readonly data: RouterErrorData;
}

/**
 * Whether the walk may move on from a route whose retry in place was refused
 * before it was sent. The refusal ends the visit, and failover decides now,
 * on the failure the retry followed, exactly as it would have had that
 * failure not been retried: the next route is entered only where failover
 * moves on from it, so the call never ends on a later route's refusal.
 */
export function failoverAllows(options: Pick<CandidateExecutionHooks, "failover">, retried: RetriedFailure): boolean {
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
export async function waitBeforeRetry(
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
