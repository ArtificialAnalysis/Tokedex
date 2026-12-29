import type { TokedexRouter } from '../router.js';
import type { CanonicalResponseRequest } from '../ir/request.js';
import type { ModelInvocationResult } from '../ir/response.js';
import type { FidelityIssue } from '../ir/fidelity-types.js';
import type { ResponseCallOptions, ResponseContinuationAttempt } from './options.js';
import { assertCanonicalResponseRequest, assertModelInvocationResult } from '../ir/validate.js';
import { assertContinuationOwner, sessionReadyResult, stagingCancelled, unleasedResultServed, sessionErrorData } from './continuation-session.js';
import {
  requestFidelityPolicy,
  providerAuthorError,
  prepareAndAnalyzeCandidate,
  effectiveProviderProfile,
} from './provider-admission.js';
import { defaultSleep, generateRequestId, lifecycleBase, errorToData } from '../internal/runner-shared.js';
import { type AttemptData, type RouterErrorData, ConfigurationError, materializeRouterError } from '../errors.js';
import { continuationRoutes } from './continuation-routes.js';
import {
  admissionVeto,
  type RetriedFailure,
  admitRoute,
  openAttempt,
  notifyDeploymentSelected,
  fanoutResponseObservers,
  notifyUnleasedToolCallsServed,
  admittedProviderFailure,
  failoverAllows,
  waitBeforeRetry,
  failedResponseError,
  failedWithoutAnswer,
  reportedFailure,
} from './attempt.js';
import { walkFailure } from './walk-failure.js';
import { routeMatchesLease, responseContinuationTarget } from './route-target.js';
import { fidelityDecision } from '../ir/fidelity.js';
import { continuableTerminalResult, openContinuationFromResult } from '../ir/continuation.js';
import { ContinuationLeaseWriter } from './continuation-lease-writer.js';
import { isCandidateLocalRefusal, FidelityError } from '../ir/errors.js';
import { isInvalidProviderResponse, isDocumentInputFailure, isRetryable, backoffForAttempt } from '../internal/retry.js';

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
        const failed = options.failedResponseIsFailure === true ? withDecision.responses.find(failedWithoutAnswer) : undefined;
        if (failed !== undefined) throw materializeRouterError(reportedFailure(route, routedRequest.model, failedResponseError(failed)));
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
          if (signal.aborted) throw stagingCancelled(route, signal);
          sessionVeto = true;
          await sessionAttempt.complete(result);
          if (signal.aborted) throw stagingCancelled(route, signal);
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

  throw walkFailure({ continuation, eligibleCandidates, unsupportedCandidates, unavailablePaths, lastError, failedRouteIndexes, attempts }, {
    noRoutes: "respond: router has no routes",
    allFailed: `All ${failedRouteIndexes.size} canonical provider routes failed after ${attempts.length} attempts`,
  });
}
