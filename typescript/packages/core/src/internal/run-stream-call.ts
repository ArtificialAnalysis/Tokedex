import type { TokedexRouter } from '../router.js';
import type { ChatDelta, ChatRequest, ChatResponse } from '../types.js';
import type { StreamCallOptions } from '../stream.js';
import type { ChunkHook, HookCtx, StreamState, StreamStatePatch } from './hooks.js';
import { runHookChain } from './hooks.js';
import type { RouterErrorData, AttemptData } from '../errors.js';
import { AllRoutesFailedError, ConfigurationError, materializeRouterError } from '../errors.js';
import { safeSinkInvoke, summarizeRequest } from './sinks.js';
import { FidelityAdmissionVeto } from '../provider.js';
import { newStreamAccumulator, snapshotToChatResponse } from '../provider-utils/stream-accumulator.js';
import { isDocumentInputFailure, isInvalidProviderResponse } from './retry.js';
import type { LifecycleEvent } from '../observers.js';
import {
  ctxFor,
  describeError,
  emitLifecycle,
  errorToData,
  fanoutObservers,
  generateRequestId,
  lifecycleBase,
  projectToSink,
} from './runner-shared.js';

/**
 * Stream-side pipeline. v0.1 limitations (documented):
 *   - NO retry-within-route. Stream errors don't consume a retry budget;
 *     they trigger failover instead. (Retry mid-stream is N-open-ended;
 *     no clean v0.1 semantics.)
 *   - Failover-across-routes is supported ONLY before the first delta
 *     yields. Once even one delta has reached the consumer, errors
 *     propagate via the iterator (the consumer has partial output and
 *     restarting at the head would be incoherent).
 *   - `onCacheLookup` returning a ChatResponse synthesizes a single-delta
 *     stream that yields once with text + finishReason + usage, then
 *     closes. This makes cache hits transparent to a `for await` consumer.
 */
export async function* runStreamCall(
  router: TokedexRouter,
  initialRequest: ChatRequest,
  opts: StreamCallOptions = {}
): AsyncGenerator<ChatDelta, ChatResponse, void> {
  const requestId = opts.requestIdOverride ?? generateRequestId();
  const signal = opts.signal ?? new AbortController().signal;

  const attempts: AttemptData[] = [];
  let request = initialRequest;
  let routeIndex = 0;
  let distinctRoutesAttempted = 0;
  let lastAttemptedRouteIndex = -1;

  while (routeIndex < router.routes.length) {
    const strategyRoute = router.routes[routeIndex];
    if (strategyRoute === undefined) break;

    if (routeIndex !== lastAttemptedRouteIndex) {
      distinctRoutesAttempted += 1;
      lastAttemptedRouteIndex = routeIndex;
    }

    // ── onRouteSelect override (per-attempt) ───────────────────────────
    let selectedRoute = strategyRoute;
    for (const hook of router.hooks.onRouteSelect) {
      const picked = await hook(
        router.routes,
        request,
        ctxFor({ route: strategyRoute, attempt: 0, signal, requestId, tags: opts.tags })
      );
      if (picked !== undefined) {
        selectedRoute = picked;
        break;
      }
    }
    const route = selectedRoute;
    // Snapshot per iteration: the forced-closure `finally` below can resume
    // after the failover loop has already advanced `routeIndex`.
    const selectedRouteIndex = routeIndex;
    // Stream calls have no retry budget — `attempt` is always 0.
    const ctx = ctxFor({ route, attempt: 0, signal, requestId, tags: opts.tags });

    // ── observer: route-select (post-hook selection) ─────────────────
    fanoutObservers(router.observers, {
      ...lifecycleBase({ route, attempt: 0, routeIndex: selectedRouteIndex, requestId, tags: opts.tags }),
      stage: 'route-select',
      route,
    });

    const startedAt = new Date();
    const startedAtIso = startedAt.toISOString();
    const startedAtMs = startedAt.getTime();

    // Overlay route.model BEFORE onPreSubmit. Failover may have moved
    // us to a route with a different model; without this overlay the
    // new provider would receive the wrong model. Hooks may still
    // override.
    const baseForRoute: ChatRequest = { ...request, model: route.model };

    // ── onPreSubmit ────────────────────────────────────────────────────
    const preparedRequest = await runHookChain(router.hooks.onPreSubmit, baseForRoute, ctx);

    // ── observer: pre-submit (post-hook request) ─────────────────────
    fanoutObservers(router.observers, {
      ...lifecycleBase({ route, attempt: 0, routeIndex: selectedRouteIndex, requestId, tags: opts.tags }),
      stage: 'pre-submit',
      request: preparedRequest,
    });

    // ── onCacheLookup ──────────────────────────────────────────────────
    // Cache hit short-circuits the entire route loop. Synthesize a
    // single-delta stream so the consumer's `for await` sees text +
    // finishReason + usage, then closes.
    let cached: ChatResponse | undefined;
    for (const hook of router.hooks.onCacheLookup) {
      const result = await hook(preparedRequest, ctx);
      if (result !== undefined) {
        cached = result;
        break;
      }
    }
    if (cached !== undefined) {
      // ── observer: cache-lookup (hit only) ─────────────────────────
      // Built once and reused for the post-yield sink projection below.
      // Unlike the chat path, the observer fanout and the sink emission
      // are NOT adjacent here — the cached deltas must yield BETWEEN them
      // (observer fires before the consumer sees anything; the sink
      // `onResponse` fires after the stream is fully drained). So this
      // stays a split fanout + projected sink rather than a single
      // `emitLifecycle` call, preserving the observable timing.
      const cacheEvent: LifecycleEvent = {
        ...lifecycleBase({ route, attempt: 0, routeIndex: selectedRouteIndex, requestId, tags: opts.tags }),
        stage: 'cache-lookup',
        response: cached,
      };
      fanoutObservers(router.observers, cacheEvent);
      // Emit any cached tool-calls as toolCallDeltas BEFORE the terminal
      // delta. Otherwise a cached tool-calling response would silently
      // become "model decided to stop" when re-served from cache.
      for (let index = 0; index < cached.toolCalls.length; index += 1) {
        const call = cached.toolCalls[index];
        if (call === undefined) continue;
        yield {
          toolCallDelta: {
            index,
            id: call.id,
            name: call.name,
            argumentsChunk: JSON.stringify(call.arguments),
            // Carry the per-call thought signature through cache replay so a
            // cached signed Gemini response served via stream() keeps its
            // signature — matching the live-stream path. Only when set, so
            // unsigned replay stays byte-identical.
            ...(call.signature !== undefined ? { signature: call.signature } : {}),
          },
        };
      }
      yield {
        text: cached.text,
        ...(cached.refusal !== undefined ? { refusal: cached.refusal } : {}),
        ...(cached.reasoning !== undefined ? { reasoning: cached.reasoning } : {}),
        finishReason: cached.finishReason,
        usage: cached.usage,
      };
      // Mirror the chat-path cache-hit sink emission so cached stream
      // responses don't disappear from observability. Reuses the shared
      // `projectToSink` mapping (durationMs: 0) against the same event the
      // observer saw — single source of truth for the cache→onResponse
      // shape. No `onCompletion` chain runs — the hook is taking full
      // responsibility for the synthesized response.
      const invoke = projectToSink(cacheEvent, { route, requestModel: preparedRequest.model });
      if (invoke !== undefined) {
        await safeSinkInvoke(router.sinks, invoke);
      }
      return cached;
    }

    // Provider must declare `streaming` capability AND implement stream().
    // The capability backstop in createRouter caught the no-method case;
    // this guard is for the no-capability case (provider supports chat
    // only).
    if (route.provider.stream === undefined) {
      throw new ConfigurationError({
        kind: 'Configuration',
        subkind: 'InvalidConfig',
        message: `Provider "${route.provider.name}" does not implement stream() — declare the "streaming" capability and add the method`,
      });
    }
    const providerStream = route.provider.stream;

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

    // ── onStreamStart → initial state ──────────────────────────────────
    let state: StreamState = {};
    for (const hook of router.hooks.onStreamStart) {
      const patch: StreamStatePatch | undefined = await hook(preparedRequest, ctx);
      if (patch !== undefined) state = { ...state, ...patch };
    }

    // ── observer: stream-start (after onStreamStart hooks) ───────────
    fanoutObservers(router.observers, {
      ...lifecycleBase({ route, attempt: 0, routeIndex: selectedRouteIndex, requestId, tags: opts.tags }),
      stage: 'stream-start',
    });
    await safeSinkInvoke(router.sinks, (sink) =>
      sink.onStreamStart?.({
        requestId,
        provider: route.provider.name,
        model: preparedRequest.model,
        startedAt: startedAtIso,
      })
    );

    let yieldedAtLeastOne = false;
    let errorData: RouterErrorData | undefined;
    let vetoed: { readonly error: unknown } | undefined;
    const accumulator = newStreamAccumulator();
    let chunkCount = 0;
    let textChars = 0;
    let reasoningChars = 0;
    let toolArgumentChars = 0;
    let timeToFirstChunkMs: number | undefined;
    let timeToFirstTokenMs: number | undefined;
    let streamExhausted = false;

    try {
      // Open the provider stream lazily — fetch fires on first iter.
      const upstream = providerStream(preparedRequest, {
        signal,
        ...(opts.promptCacheScope !== undefined ? { promptCacheScope: opts.promptCacheScope } : {}),
        ...(opts.fidelity !== undefined ? { fidelity: opts.fidelity } : {}),
        ...(opts.admitFidelity !== undefined ? { admitFidelity: opts.admitFidelity } : {}),
      });

      // ── onStreamTransform chain ──────────────────────────────────────
      // Each transform consumes the upstream iterable and produces a new
      // downstream iterable. We thread them via reduce.
      let stream: AsyncIterable<ChatDelta> = upstream;
      for (const transform of router.hooks.onStreamTransform) {
        stream = transform(stream, state, ctx);
      }

      // ── Per-chunk processing: onChunk chain ──────────────────────────
      // Accumulate POST-onChunk so the synthesized ChatResponse handed
      // to `onCompletion` + sink `onResponse` reflects what the consumer
      // actually saw — not the raw upstream. A redaction/transform hook
      // would otherwise produce logs/metrics that disagree with the
      // visible stream.
      for await (const rawDelta of stream) {
        const { deltas, nextState } = await applyChunkHooks(rawDelta, state, ctx, router.hooks.onChunk);
        state = nextState;
        for (const d of deltas) {
          yieldedAtLeastOne = true;
          accumulator.accumulate(d);
          const elapsedMs = Date.now() - startedAtMs;
          const textDeltaChars = d.text?.length ?? 0;
          const reasoningDeltaChars = d.reasoning?.length ?? 0;
          const toolArgumentDeltaChars = d.toolCallDelta?.argumentsChunk?.length ?? 0;
          if (timeToFirstChunkMs === undefined) timeToFirstChunkMs = elapsedMs;
          if (
            timeToFirstTokenMs === undefined &&
            (textDeltaChars > 0 || reasoningDeltaChars > 0 || toolArgumentDeltaChars > 0)
          ) {
            timeToFirstTokenMs = elapsedMs;
          }
          chunkCount += 1;
          textChars += textDeltaChars;
          reasoningChars += reasoningDeltaChars;
          toolArgumentChars += toolArgumentDeltaChars;
          // ── observer: chunk (POST-onChunk, what the consumer sees) ──
          fanoutObservers(router.observers, {
            ...lifecycleBase({ route, attempt: 0, routeIndex: selectedRouteIndex, requestId, tags: opts.tags }),
            stage: 'chunk',
            delta: d,
          });
          void safeSinkInvoke(router.sinks, (sink) =>
            sink.onStreamChunk?.({
              requestId,
              provider: route.provider.name,
              model: preparedRequest.model,
              chunkIndex: chunkCount - 1,
              elapsedMs,
              textDeltaChars,
              reasoningDeltaChars,
              toolArgumentDeltaChars,
              hasFinishReason: d.finishReason !== undefined,
              hasUsage: d.usage !== undefined,
            })
          );
          yield d;
        }
      }
      streamExhausted = true;
    } catch (e) {
      if (e instanceof FidelityAdmissionVeto) vetoed = { error: e.vetoed };
      errorData = errorToData(vetoed?.error ?? e, route);
    } finally {
      const forcedClosure = !streamExhausted && errorData === undefined;
      if (forcedClosure) {
        errorData = {
          kind: 'Network',
          subkind: 'Abort',
          provider: route.provider.name,
          model: preparedRequest.model,
          message: 'Stream consumption was cancelled.',
        };
      }
      // onStreamEnd always fires — for both natural and error closures.
      // Errors here are swallowed (observation-only).
      for (const hook of router.hooks.onStreamEnd) {
        try {
          await hook(state, ctx);
        } catch (hookError) {
          // eslint-disable-next-line no-console
          console.warn('[tokedex] onStreamEnd hook threw — suppressed:', hookError);
        }
      }
      // ── observer: stream-end (canonical: fires BEFORE completion) ──
      fanoutObservers(router.observers, {
        ...lifecycleBase({ route, attempt: 0, routeIndex: selectedRouteIndex, requestId, tags: opts.tags }),
        stage: 'stream-end',
      });
      await safeSinkInvoke(router.sinks, (sink) =>
        sink.onStreamEnd?.({
          requestId,
          provider: route.provider.name,
          model: preparedRequest.model,
          durationMs: Date.now() - startedAtMs,
          chunkCount,
          textChars,
          reasoningChars,
          toolArgumentChars,
          ...(timeToFirstChunkMs !== undefined ? { timeToFirstChunkMs } : {}),
          ...(timeToFirstTokenMs !== undefined ? { timeToFirstTokenMs } : {}),
          ...(errorData !== undefined ? { error: errorData } : {}),
        })
      );
      if (forcedClosure && errorData !== undefined) {
        // Async-generator `return()` resumes only this finally block and then
        // exits, so the normal error path below is unreachable. Emit the abort
        // terminal here to balance observer-owned in-flight state.
        const durationMs = Date.now() - startedAtMs;
        await emitLifecycle(
          router,
          {
            ...lifecycleBase({ route, attempt: 0, routeIndex: selectedRouteIndex, requestId, tags: opts.tags }),
            stage: 'error',
            error: errorData,
            durationMs,
          },
          { route, requestModel: preparedRequest.model }
        );
      }
    }

    if (errorData === undefined) {
      // Happy path — stream closed naturally. Synthesize a ChatResponse
      // from the accumulator, run it through `onCompletion`, and emit a
      // sink `onResponse` event with real usage / finishReason.
      const durationMs = Date.now() - startedAtMs;
      const assembled = snapshotToChatResponse(accumulator.snapshot(), {
        id: requestId,
        provider: route.provider.name,
        model: preparedRequest.model,
      });
      // `onCompletion` errors propagate (same contract as the chat path).
      const finalAssembled = await runHookChain(router.hooks.onCompletion, assembled, ctx);
      // ── lifecycle: completion (post-hook, post-stream-end) ────────
      await emitLifecycle(
        router,
        {
          ...lifecycleBase({ route, attempt: 0, routeIndex: selectedRouteIndex, requestId, tags: opts.tags }),
          stage: 'completion',
          response: finalAssembled,
          durationMs,
        },
        { route, requestModel: preparedRequest.model }
      );
      return finalAssembled;
    }

    // Error path: record + emit
    const errorDurationMs = Date.now() - startedAtMs;
    attempts.push({
      route: { provider: route.provider.name, model: preparedRequest.model },
      error: errorData,
      durationMs: errorDurationMs,
      startedAt: startedAtIso,
    });
    // ── lifecycle: error (stream open or mid-stream failure) ───────
    await emitLifecycle(
      router,
      {
        ...lifecycleBase({ route, attempt: 0, routeIndex: selectedRouteIndex, requestId, tags: opts.tags }),
        stage: 'error',
        error: errorData,
        durationMs: errorDurationMs,
      },
      { route, requestModel: preparedRequest.model }
    );

    // The caller refused the decision; no other route is asked. Its own
    // error propagates unchanged, even when it is abort-shaped.
    if (vetoed !== undefined) throw vetoed.error;

    // A cancelled stream must never open another upstream route, even when
    // cancellation happens before the first delta is visible. A fired signal
    // ends the call whatever its reason: a deadline's own Timeout leaves nothing
    // to retry with.
    if (signal.aborted || (errorData.kind === 'Network' && errorData.subkind === 'Abort')) {
      throw materializeRouterError(errorData);
    }

    if (isInvalidProviderResponse(errorData) || isDocumentInputFailure(errorData)) {
      throw materializeRouterError(errorData);
    }

    // Post-yield error → can't failover; throw to consumer immediately.
    // Failover would require restarting at the head, which the consumer
    // has already seen partially — incoherent.
    if (yieldedAtLeastOne) {
      throw materializeRouterError(errorData);
    }

    // Pre-yield error → failover to next route. v0.1 stream policy:
    // no retry-within-route (any error advances routeIndex). Retryable
    // and non-retryable both failover here.
    //
    // Seed the next iteration from `initialRequest`, NOT `preparedRequest`:
    // if we carried preparedRequest forward, a mutating onPreSubmit hook
    // (e.g. one that prepends a system message) would re-apply on top of
    // its own previous output every failover, doubling/tripling the
    // injection. onPreSubmit is meant to run exactly once per route
    // iteration. (Mirrors the chat-path fix at run-call.ts.)
    routeIndex += 1;
    request = initialRequest;
  }

  // Loop exited naturally — every configured route's stream open failed
  // before yielding a delta.
  const lastError = attempts[attempts.length - 1]?.error;
  if (lastError === undefined) {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'Other',
      message: 'runStreamCall: exhausted route loop without recording any attempts',
    });
  }
  if (distinctRoutesAttempted > 1) {
    throw new AllRoutesFailedError({
      kind: 'AllRoutesFailed',
      attempts,
      message: `All ${distinctRoutesAttempted} routes failed to open a stream; last error: ${describeError(lastError)}`,
    });
  }
  throw materializeRouterError(lastError);
}

interface ChunkApplyResult {
  readonly deltas: ReadonlyArray<ChatDelta>;
  readonly nextState: StreamState;
}

interface ChunkHookWrapper {
  readonly delta?: ChatDelta | ReadonlyArray<ChatDelta>;
  readonly state?: StreamStatePatch;
}

async function applyChunkHooks(
  initial: ChatDelta,
  initialState: StreamState,
  ctx: HookCtx,
  hooks: ReadonlyArray<ChunkHook>
): Promise<ChunkApplyResult> {
  let deltas: ReadonlyArray<ChatDelta> = [initial];
  let state = initialState;
  for (const hook of hooks) {
    const next: ChatDelta[] = [];
    for (const delta of deltas) {
      const result = await hook(delta, state, ctx);
      if (result === undefined) continue; // 1→0 drop
      const consumed = consumeHookResult(result, delta, state);
      for (const d of consumed.deltas) next.push(d);
      state = consumed.nextState;
    }
    deltas = next;
  }
  return { deltas, nextState: state };
}

// Discriminate the four ChunkHook return shapes against a single
// narrow-or-fallback. Routes through a `ReadonlyArray<unknown>` predicate
// so TS narrowing is clean without `as` casts.
function consumeHookResult(
  result: ChatDelta | ReadonlyArray<ChatDelta> | ChunkHookWrapper,
  originalDelta: ChatDelta,
  currentState: StreamState
): { deltas: ReadonlyArray<ChatDelta>; nextState: StreamState } {
  if (isReadonlyArray(result)) {
    return { deltas: result, nextState: currentState };
  }
  if (isWrapper(result)) {
    const out: ChatDelta[] = [];
    if (result.delta !== undefined) {
      if (isReadonlyArray(result.delta)) {
        for (const d of result.delta) out.push(d);
      } else {
        out.push(result.delta);
      }
    } else {
      // State-only patch — pass the original delta through unchanged.
      out.push(originalDelta);
    }
    const nextState = result.state !== undefined ? { ...currentState, ...result.state } : currentState;
    return { deltas: out, nextState };
  }
  // Plain ChatDelta — 1→1 replace.
  return { deltas: [result], nextState: currentState };
}

function isReadonlyArray<T>(v: T | ReadonlyArray<T>): v is ReadonlyArray<T> {
  return Array.isArray(v);
}

// Wrapper discriminant: the wrapper has only `delta` and/or `state` keys
// (or is empty). A `ChatDelta` has at least one canonical content field
// (text / refusal / reasoning / toolCallDelta / finishReason / usage) — all of
// which are outside the wrapper key set, so a single foreign key flips
// the discriminant. No casts; closes over Object.keys.
function isWrapper(v: ChatDelta | ChunkHookWrapper): v is ChunkHookWrapper {
  for (const key of Object.keys(v)) {
    if (key !== 'delta' && key !== 'state') return false;
  }
  return true;
}
