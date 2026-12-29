import type {
  InvocationMetadata,
  InvocationMetadataDelta,
  CanonicalResponse,
  ResponseCoordinate,
  ModelInvocationResult,
} from '../ir/response.js';
import type { CanonicalResponseRequest } from '../ir/request.js';
import { type ModelStreamEvent, isCandidateModelStreamEvent } from '../ir/stream-events.js';
import type { FidelityIssue } from '../ir/fidelity-types.js';
import type { TokedexRouter } from '../router.js';
import type { ResponseStreamOptions, ResponseContinuationAttempt } from './options.js';
import { assertCanonicalResponseRequest, assertModelStreamEvent, assertModelInvocationResult } from '../ir/validate.js';
import { assertContinuationOwner, sessionReadyResult, stagingCancelled, sessionErrorData, unleasedResultServed } from './continuation-session.js';
import {
  requestFidelityPolicy,
  providerAuthorError,
  prepareAndAnalyzeCandidate,
  effectiveProviderProfile,
  localRequest,
} from './provider-admission.js';
import { generateRequestId, defaultSleep, lifecycleBase, errorToData } from '../internal/runner-shared.js';
import { type AttemptData, type RouterErrorData, ConfigurationError, materializeRouterError, ProviderError } from '../errors.js';
import { continuationRoutes } from './continuation-routes.js';
import {
  admissionVeto,
  type RetriedFailure,
  admitRoute,
  openAttempt,
  fanoutResponseObservers,
  notifyDeploymentSelected,
  admittedProviderFailure,
  notifyUnleasedToolCallsServed,
  failoverAllows,
  waitBeforeRetry,
  failedResponseError,
  reportedFailure,
} from './attempt.js';
import { walkFailure } from './walk-failure.js';
import { routeMatchesLease, responseContinuationTarget } from './route-target.js';
import { fidelityDecision } from '../ir/fidelity.js';
import { ContinuationLeaseWriter } from './continuation-lease-writer.js';
import { CanonicalValidationError, isCandidateLocalRefusal } from '../ir/errors.js';
import { openContinuationFromOutputItem, continuableTerminalResponse, openContinuationFromResponse } from '../ir/continuation.js';
import { isInvalidProviderResponse, isDocumentInputFailure } from '../internal/retry.js';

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

const UTF8 = new TextEncoder();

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
          const reported = event.event.type === "error" ? event.event.error
            : event.event.type === "response.failed" && options.failedResponseIsFailure === true ? failedResponseError(event.event.response)
            : undefined;
          const failure = reported === undefined ? undefined
            : reportedFailure(route, routedRequest.model, reported, options.classifyStreamFailure?.(reported, route));
          // A failure the provider reports before anything reached the caller is
          // not output, so retry and failover apply to it.
          if (!committed && failure !== undefined) {
            providerBoundary = true;
            throw materializeRouterError(failure);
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
          if (failure !== undefined) {
            streamErrorSeen = true;
            terminalEventError = failure;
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
          if (signal.aborted) throw stagingCancelled(route, signal);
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
            if (signal.aborted) throw stagingCancelled(route, signal);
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

  throw walkFailure({ continuation, eligibleCandidates, unsupportedCandidates, unavailablePaths, lastError, failedRouteIndexes, attempts }, {
    noRoutes: "streamResponse: router has no routes",
    allFailed: `All ${failedRouteIndexes.size} canonical provider streams failed before first public event`,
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
