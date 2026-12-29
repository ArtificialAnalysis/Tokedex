// Public lifecycle-observer surface for @tokedex/core.
//
// Observers are pure read-only listeners. Unlike hooks (which transform
// values) and sinks (which carry a privacy-bounded subset for logging),
// observers see the FULL post-hook value at each lifecycle stage —
// requests, responses, deltas, errors. They exist so timeline UIs,
// debug overlays, and offline tracing can hook into the canonical
// pipeline without re-doing the runner's per-stage choreography.
//
// PRIVACY: observers see prompts, tool arguments, response text, raw
// errors — everything the runner sees. Do NOT pass an observer to
// untrusted code or ship one over a network boundary. The Sink interface
// (see `sinks.ts`) is the privacy-bounded counterpart; ship Sinks across
// boundaries, keep Observers in-process.
//
// Observers run AFTER any transforming hook chain for the stage (so the
// value reflects what the consumer actually saw / will receive), AFTER
// short-circuit decisions (cache hit / onError respond), and concurrently
// with sink emission. Observer errors are caught + logged; they never
// propagate into the user's call.

import type { ChatDelta, ChatRequest, ChatResponse } from './types.js';
import type { CanonicalResponseRequest } from './ir/request.js';
import type { ModelInvocationResult } from './ir/response.js';
import type { ModelStreamEvent } from './ir/stream-events.js';
import type { Route } from './router.js';
import type { RouterErrorData } from './errors.js';

/** A point in a call's lifecycle at which observers are notified. */
export type LifecycleStage =
  | 'route-select'
  | 'cache-lookup'
  | 'pre-submit'
  | 'stream-start'
  | 'chunk'
  | 'stream-end'
  | 'completion'
  | 'error'
  | 'retry-attempt';

/**
 * Fields present on every `LifecycleEvent`, pre-flattened (not nested)
 * so observers can destructure them without re-walking a `base` field.
 */
export interface LifecycleEventBase {
  /** Provider name from the route's ProviderClient (e.g. "openai"). */
  readonly providerName: string;
  /** Model the runner is using for this attempt (route.model overlay). */
  readonly model: string;
  /** Zero-based attempt number. `chat()` counts across the whole call: retries count and failover does not reset it. `respond()` restarts at 0 on each route, and so does `streamResponse()`, which retries only before it commits. Always 0 on the chat lane's stream calls. */
  readonly attempt: number;
  /**
   * Zero-based failover hop: which slot of `RouterConfig.routes` the runner is
   * attempting. Distinguishes a failover from a re-selection of the same route
   * when several routes share a provider and model — `providerName`/`model`
   * alone cannot.
   *
   * This indexes the SLOT, not the route that ran. An `onRouteSelect` hook
   * replaces the route for an attempt without changing the slot, so under an
   * override `providerName`/`model` describe the hook's route while
   * `routeIndex` still counts the hop — the two can disagree, and
   * `routes[routeIndex]` is then not the route that ran.
   */
  readonly routeIndex: number;
  /** Stable per-call request ID; same value across all events for one call. */
  readonly requestId: string;
  /** ISO 8601 timestamp the event was emitted. */
  readonly at: string;
  /** Route-level tags (from `Route.tags`), if set. */
  readonly routeTags?: ReadonlyArray<string>;
  /** Per-call tags (from chat/stream options.tags), if set. */
  readonly tags?: ReadonlyArray<string>;
}

/**
 * Discriminated-union event payload. Switch on `stage` to narrow.
 *
 * Stage timing notes:
 * - `route-select` — after the strategy + any `onRouteSelect` hooks pick the route.
 * - `cache-lookup` — fires ONLY when an `onCacheLookup` hook returns a hit
 *   (no event when no cache hooks are registered or all return undefined).
 * - `pre-submit` — after the `onPreSubmit` hook chain completes (post-hook request).
 * - `stream-start` — after `onStreamStart` hooks run, before the provider stream opens.
 * - `chunk` — for each delta yielded to the consumer (POST `onChunk` hooks).
 * - `stream-end` — after `onStreamEnd` hooks run; fires BEFORE `completion` on
 *   natural close so observers see the canonical close-then-assemble order.
 * - `completion` — after the `onCompletion` chain produces the final response.
 * - `error` — per provider attempt that errors (before retry/failover decision).
 * - `retry-attempt` — when the runner decides to retry the same route.
 */
export type LifecycleEvent =
  | (LifecycleEventBase & { readonly stage: 'route-select'; readonly route: Route })
  | (LifecycleEventBase & { readonly stage: 'cache-lookup'; readonly response: ChatResponse })
  | (LifecycleEventBase & { readonly stage: 'pre-submit'; readonly request: ChatRequest })
  | (LifecycleEventBase & { readonly stage: 'stream-start' })
  | (LifecycleEventBase & { readonly stage: 'chunk'; readonly delta: ChatDelta })
  | (LifecycleEventBase & { readonly stage: 'stream-end' })
  | (LifecycleEventBase & {
      readonly stage: 'completion';
      readonly response: ChatResponse;
      readonly durationMs: number;
    })
  | (LifecycleEventBase & {
      readonly stage: 'error';
      readonly error: RouterErrorData;
      readonly durationMs: number;
    })
  | (LifecycleEventBase & {
      readonly stage: 'retry-attempt';
      readonly error: RouterErrorData;
      readonly backoffMs: number;
    });

/**
 * Canonical Responses-IR lifecycle payloads emitted by `respond()` and
 * `streamResponse()`. The `protocol` discriminator keeps these payloads native:
 * observers never need a lossy Chat projection to inspect a canonical call.
 *
 * The stage names intentionally match the established chat lifecycle so
 * routing and health observers can share their attempt bookkeeping. Payload
 * fields are canonical at the data-bearing stages:
 * - `pre-submit.request` is the routed `CanonicalResponseRequest`.
 * - `chunk.event` is the exact `ModelStreamEvent` yielded to the caller.
 * - `completion.result` is the complete `ModelInvocationResult`.
 */
export type CanonicalLifecycleEvent =
  | (LifecycleEventBase & {
      readonly protocol: 'responses';
      readonly stage: 'route-select';
      readonly route: Route;
    })
  | (LifecycleEventBase & {
      readonly protocol: 'responses';
      readonly stage: 'pre-submit';
      readonly request: CanonicalResponseRequest;
    })
  | (LifecycleEventBase & {
      readonly protocol: 'responses';
      readonly stage: 'stream-start';
    })
  | (LifecycleEventBase & {
      readonly protocol: 'responses';
      readonly stage: 'chunk';
      readonly event: ModelStreamEvent;
    })
  | (LifecycleEventBase & {
      readonly protocol: 'responses';
      readonly stage: 'stream-end';
    })
  | (LifecycleEventBase & {
      readonly protocol: 'responses';
      readonly stage: 'completion';
      readonly result: ModelInvocationResult;
      readonly durationMs: number;
    })
  | (LifecycleEventBase & {
      readonly protocol: 'responses';
      readonly stage: 'error';
      readonly error: RouterErrorData;
      readonly durationMs: number;
    })
  | (LifecycleEventBase & {
      readonly protocol: 'responses';
      readonly stage: 'retry-attempt';
      readonly error: RouterErrorData;
      readonly backoffMs: number;
    });

/** Every lifecycle event an `TokedexRouter` observer can receive. */
export type RouterLifecycleEvent = LifecycleEvent | CanonicalLifecycleEvent;

/**
 * Read-only lifecycle listener. The default event parameter preserves the
 * legacy core `chat()` surface; canonical-aware observers should use
 * `LifecycleObserver<RouterLifecycleEvent>` so one router listener handles
 * both protocols. Sync — do NOT return a Promise; the runner won't await it.
 * If you need async work, schedule it inside the observer and absorb its
 * errors yourself.
 */
export type LifecycleObserver<Event extends RouterLifecycleEvent = LifecycleEvent> = (event: Event) => void;
