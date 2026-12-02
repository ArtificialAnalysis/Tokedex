import type { TokedexRouter } from '../router.js';
import type { ChatRequest, ChatResponse } from '../types.js';
import type { ChatCallOptions } from '../chat.js';
import type { OnErrorDecision } from './hooks.js';
import { PACKAGE_VERSION } from './package-version.js';
import { runHookChain } from './hooks.js';
import type { RouterErrorData, AttemptData } from '../errors.js';
import { AllRoutesFailedError, ConfigurationError, materializeRouterError } from '../errors.js';
import { safeSinkInvoke, summarizeRequest } from './sinks.js';
import { FidelityAdmissionVeto } from '../provider.js';
import { networkErrorSubkind } from '../provider-utils/network-error.js';
import { backoffForAttempt, isDocumentInputFailure, isInvalidProviderResponse, isRetryable } from './retry.js';
import {
  ctxFor,
  defaultSleep,
  describeError,
  emitLifecycle,
  errorToData,
  fanoutObservers,
  generateRequestId,
  lifecycleBase,
} from './runner-shared.js';

const DEFAULT_USER_AGENT = `tokedex/${PACKAGE_VERSION}`;

/**
 * Pipeline: walks routes in order (built-in Failover strategy). Retries
 * happen WITHIN a route on retryable errors and consume the per-call
 * attempt budget (`policy.maxAttempts`, total across the call). A
 * non-retryable error advances to the next route without consuming the
 * budget.
 *
 * Throw shape:
 *   - Single route configured + non-retryable error: throw the typed
 *     error (AuthenticationError, ContextWindowExceededError, etc.).
 *   - Single route + retryable budget exhaustion: throw the typed error
 *     of that route's last failure.
 *   - Multiple routes, all exhausted via non-retryable: AllRoutesFailedError
 *     with `attempts[]`.
 *   - Multiple routes but only the first ever tried (retryable budget
 *     exhausted on it before failover could fire): throw that route's
 *     typed error, since there was no failover to summarize.
 */
export async function runCall(
  router: TokedexRouter,
  initialRequest: ChatRequest,
  opts: ChatCallOptions = {}
): Promise<ChatResponse> {
  const requestId = opts.requestIdOverride ?? generateRequestId();
  const signal = opts.signal ?? new AbortController().signal;
  const sleep = opts.sleep ?? defaultSleep;

  // `createRouter` enforces routes.length > 0; the loop below is safe
  // to enter under that invariant.
  const policy = router.retries;
  const attempts: AttemptData[] = [];
  let request = initialRequest;
  let attemptNumber = 0;
  let routeIndex = 0;
  // Tracks distinct routes actually attempted. Used at the natural loop
  // exit to choose between AllRoutesFailedError (>1) and typed error (==1).
  let distinctRoutesAttempted = 0;
  let lastAttemptedRouteIndex = -1;

  while (routeIndex < router.routes.length) {
    const strategyRoute = router.routes[routeIndex];
    if (strategyRoute === undefined) {
      // Unreachable under the loop condition; satisfies
      // noUncheckedIndexedAccess narrowing.
      break;
    }

    if (routeIndex !== lastAttemptedRouteIndex) {
      distinctRoutesAttempted += 1;
      lastAttemptedRouteIndex = routeIndex;
    }

    // ── onRouteSelect ─────────────────────────────
    // First non-undefined return overrides the strategy's pick for this
    // iteration. Failover routeIndex bookkeeping still increments based
    // on the configured routes array — onRouteSelect is per-attempt
    // tactical, not a strategy replacement.
    let selectedRoute = strategyRoute;
    for (const hook of router.hooks.onRouteSelect) {
      const picked = await hook(
        router.routes,
        request,
        ctxFor({ route: strategyRoute, attempt: attemptNumber, signal, requestId, tags: opts.tags })
      );
      if (picked !== undefined) {
        selectedRoute = picked;
        break;
      }
    }
    const route = selectedRoute;
    // Snapshot per iteration: `routeIndex` advances on failover, and observer
    // events must report the slot they were emitted for.
    const selectedRouteIndex = routeIndex;

    const ctx = ctxFor({ route, attempt: attemptNumber, signal, requestId, tags: opts.tags });

    // ── observer: route-select (post-hook selection) ─────────────────
    fanoutObservers(router.observers, {
      ...lifecycleBase({ route, attempt: attemptNumber, routeIndex: selectedRouteIndex, requestId, tags: opts.tags }),
      stage: 'route-select',
      route,
    });

    const startedAt = new Date();
    const startedAtIso = startedAt.toISOString();
    const startedAtMs = startedAt.getTime();

    // Overlay route.model BEFORE onPreSubmit runs. Failover may have
    // advanced to a route whose model differs from the user's request
    // — without this overlay we'd silently send the wrong model to the
    // new provider. Hooks see (and may override) the route's model.
    const baseForRoute: ChatRequest = { ...request, model: route.model };

    // ── onPreSubmit chain ──────────────────────────────────────────────
    // Re-runs per iteration so per-provider transforms (e.g. reasoning
    // effort mapping) adapt when failover moves us to a different
    // provider. Hook errors propagate.
    const preparedRequest = await runHookChain(router.hooks.onPreSubmit, baseForRoute, ctx);

    // ── observer: pre-submit (post-hook request) ─────────────────────
    fanoutObservers(router.observers, {
      ...lifecycleBase({ route, attempt: attemptNumber, routeIndex: selectedRouteIndex, requestId, tags: opts.tags }),
      stage: 'pre-submit',
      request: preparedRequest,
    });

    // ── onCacheLookup ─────────────────────────────
    // First non-undefined response short-circuits the call (cache hit).
    // No `onRequestStart` sink event fires on cache hit — observers see
    // only the `onResponse` event (with `durationMs: 0`). No
    // `onCompletion` chain runs either — the hook is taking full
    // responsibility for the synthesized response.
    let cached: ChatResponse | undefined;
    for (const hook of router.hooks.onCacheLookup) {
      const result = await hook(preparedRequest, ctx);
      if (result !== undefined) {
        cached = result;
        break;
      }
    }
    if (cached !== undefined) {
      // ── lifecycle: cache-lookup (hit only — no event when no hook ─
      // returned a value; observer-first to match the spec's "fire
      // BEFORE sink emission for pure observation" ordering)
      await emitLifecycle(
        router,
        {
          ...lifecycleBase({ route, attempt: attemptNumber, routeIndex: selectedRouteIndex, requestId, tags: opts.tags }),
          stage: 'cache-lookup',
          response: cached,
        },
        { route, requestModel: preparedRequest.model }
      );
      return cached;
    }

    await safeSinkInvoke(router.sinks, (sink) =>
      sink.onRequestStart?.({
        requestId,
        provider: route.provider.name,
        model: preparedRequest.model,
        startedAt: startedAtIso,
        ...(route.tags !== undefined ? { routeTags: route.tags } : {}),
        requestSummary: summarizeRequest(preparedRequest),
      })
    );

    // ── Provider call ──────────────────────────────────────────────────
    let response: ChatResponse | undefined;
    let errorData: RouterErrorData | undefined;
    let vetoed: { readonly error: unknown } | undefined;
    try {
      response = await route.provider.chat(preparedRequest, {
        signal,
        ...(opts.promptCacheScope !== undefined ? { promptCacheScope: opts.promptCacheScope } : {}),
        ...(opts.fidelity !== undefined ? { fidelity: opts.fidelity } : {}),
        ...(opts.admitFidelity !== undefined ? { admitFidelity: opts.admitFidelity } : {}),
      });
    } catch (e) {
      if (e instanceof FidelityAdmissionVeto) vetoed = { error: e.vetoed };
      errorData = errorToData(vetoed?.error ?? e, route);
    }

    const durationMs = Date.now() - startedAtMs;

    // ── Happy path: run onCompletion, emit response sink, return ───────
    if (response !== undefined) {
      const finalResponse = await runHookChain(router.hooks.onCompletion, response, ctx);
      // ── lifecycle: completion (post-hook response) ───────────────
      await emitLifecycle(
        router,
        {
          ...lifecycleBase({ route, attempt: attemptNumber, routeIndex: selectedRouteIndex, requestId, tags: opts.tags }),
          stage: 'completion',
          response: finalResponse,
          durationMs,
        },
        { route, requestModel: preparedRequest.model }
      );
      return finalResponse;
    }

    // ── Error path: onError hooks decide retry / respond / propagate ───
    const err: RouterErrorData = errorData ?? {
      kind: 'Configuration',
      subkind: 'ProviderAuthorBug',
      message: 'Provider returned no response and no error — bug in provider client',
    };

    attempts.push({
      route: { provider: route.provider.name, model: preparedRequest.model },
      error: err,
      durationMs,
      startedAt: startedAtIso,
    });

    // ── lifecycle: error (per-attempt; before retry / failover decision) ──
    await emitLifecycle(
      router,
      {
        ...lifecycleBase({ route, attempt: attemptNumber, routeIndex: selectedRouteIndex, requestId, tags: opts.tags }),
        stage: 'error',
        error: err,
        durationMs,
      },
      { route, requestModel: preparedRequest.model }
    );

    // The caller refused the decision; no other route is asked. Its own
    // error propagates unchanged, even when it is abort-shaped.
    if (vetoed !== undefined) throw vetoed.error;

    // Cancellation is a terminal control signal, not provider health or a
    // recoverable route failure. Do not let hooks, retries, or failover turn
    // an aborted call into more upstream work. A fired signal ends the call
    // whatever its reason: a deadline's own Timeout leaves nothing to retry with.
    if (signal.aborted || (err.kind === 'Network' && err.subkind === 'Abort')) {
      throw materializeRouterError(err);
    }

    // An invalid provider success payload is terminal before hook policy: a
    // hook-driven retry would still create a second native attempt without an
    // explicit compiled route authority for that loss of fidelity.
    if (isInvalidProviderResponse(err)) {
      throw materializeRouterError(err);
    }

    // A request document that could not be read is terminal before hook
    // policy too: no hook, retry or sibling route can read it for the caller.
    if (isDocumentInputFailure(err)) {
      throw materializeRouterError(err);
    }

    let decision: OnErrorDecision;
    for (const hook of router.hooks.onError) {
      const result = await hook(err, preparedRequest, ctx);
      if (result !== undefined) {
        decision = result;
        break;
      }
    }

    if (decision !== undefined) {
      if (decision.action === 'respond') {
        // Skip onCompletion chain — the hook is taking full responsibility
        // for the response. (Matches `onCacheLookup` semantics.)
        return decision.response;
      }
      // action === "retry" — hook-driven same-route retry, consumes budget.
      // Fall back to `initialRequest` (not `preparedRequest`) when the hook
      // doesn't supply its own request override — same reasoning as the
      // failover seed below: mutating onPreSubmit hooks must run exactly
      // once per iteration, not compound on prior iterations' output.
      request = decision.request ?? initialRequest;
      attemptNumber += 1;
      if (attemptNumber >= policy.maxAttempts) {
        throw materializeRouterError(err);
      }
      continue;
    }

    // No hook intervention — classify and act.
    if (isRetryable(err)) {
      if (attemptNumber + 1 >= policy.maxAttempts) {
        // Budget exhausted on this route — single-route throw, no
        // failover (the configured-but-untried routes downstream don't
        // get a chance, by design: budget is a hard ceiling).
        throw materializeRouterError(err);
      }
      const backoffMs = backoffForAttempt(policy, attemptNumber, err);
      attemptNumber += 1;
      for (const hook of router.hooks.onRetryAttempt) {
        try {
          hook({ requestId, route, attempt: attemptNumber, error: err, backoffMs }, ctx);
        } catch (e) {
          // eslint-disable-next-line no-console
          console.warn('[tokedex] onRetryAttempt hook threw — suppressed:', e);
        }
      }
      // ── lifecycle: retry-attempt (post-decision; same data as sink) ──
      await emitLifecycle(
        router,
        {
          ...lifecycleBase({ route, attempt: attemptNumber, routeIndex: selectedRouteIndex, requestId, tags: opts.tags }),
          stage: 'retry-attempt',
          error: err,
          backoffMs,
        },
        { route, requestModel: preparedRequest.model }
      );
      // Wrap the backoff sleep so a signal abort surfaces as a typed
      // NetworkError instead of a raw DOMException escaping the runner.
      try {
        await sleep(backoffMs, signal);
      } catch (e) {
        if (e instanceof Error && e.name === 'AbortError') {
          throw materializeRouterError({
            kind: 'Network',
            subkind: networkErrorSubkind(e, signal),
            provider: route.provider.name,
            model: preparedRequest.model,
            message: 'aborted during retry backoff',
            cause: e,
          });
        }
        throw e;
      }
      // Seed the next iteration from `initialRequest`, NOT `preparedRequest`:
      // re-running onPreSubmit on its own prior output would let a mutating
      // hook (e.g. one that prepends a system message) fire N times across
      // N retries. Same rationale as the failover seed below.
      request = initialRequest;
      continue; // same route
    }

    // Non-retryable: failover to the next route. Attempt budget is NOT
    // consumed — the budget gates retries, not route exhaustion.
    //
    // Seed the next iteration from `initialRequest`, NOT `preparedRequest`:
    // if we carried preparedRequest forward, a mutating onPreSubmit hook
    // (e.g. one that prepends a system message) would re-apply on top of
    // its own previous output every failover, doubling/tripling the
    // injection. onPreSubmit is meant to run exactly once per route
    // iteration.
    routeIndex += 1;
    request = initialRequest;
  }

  // Loop exited naturally — every configured route was attempted and
  // failed with a non-retryable error.
  const lastError = attempts[attempts.length - 1]?.error;
  if (lastError === undefined) {
    // Unreachable: routes.length > 0 guarantees ≥ 1 attempt before exit.
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'Other',
      message: 'runCall: exhausted route loop without recording any attempts',
    });
  }
  if (distinctRoutesAttempted > 1) {
    throw new AllRoutesFailedError({
      kind: 'AllRoutesFailed',
      attempts,
      message: `All ${distinctRoutesAttempted} routes failed; last error: ${describeError(lastError)}`,
    });
  }
  return materializeAndThrow(lastError);
}

function materializeAndThrow(err: RouterErrorData): never {
  throw materializeRouterError(err);
}

/** User-Agent header value other modules may import. */
export const USER_AGENT = DEFAULT_USER_AGENT;
