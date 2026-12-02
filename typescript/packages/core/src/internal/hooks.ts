import type { ChatDelta, ChatRequest, ChatResponse } from '../types.js';
import type { ProviderClient } from '../provider.js';
import type { Route } from '../router.js';
import type { RouterErrorData } from '../errors.js';

/** A value or a promise of it; hooks may return either. */
export type MaybeAsync<T> = T | Promise<T>;

/** Context passed to every hook for the route attempt being run. */
export interface HookCtx {
  /** Provider client of the route this hook call belongs to. */
  readonly provider: ProviderClient;
  /** Caller's abort signal for the request; hooks doing slow work should honour it. */
  readonly signal: AbortSignal;
  /** Zero-based attempt number for the whole call. It counts retries and is not reset on failover. Always 0 on stream calls. */
  readonly attempt: number;
  /** Route being attempted. */
  readonly route: Route;
  /** Tags configured on the route. Absent when the route has none. */
  readonly routeTags?: ReadonlyArray<string>;
  /** Tags the caller passed with this request. Absent when none were passed. */
  readonly tags?: ReadonlyArray<string>;
  /** Id of this request, shared by every hook and sink event for it. */
  readonly requestId: string;
}

/**
 * Decision an `onError` hook returns for a failed chat attempt.
 * `respond` returns the given response to the caller, skipping `onCompletion` hooks and the sink response event.
 * `retry` runs another attempt on the same route at once, with no backoff, optionally with a replacement request.
 * It counts against the retry budget, and the error is thrown instead when the budget is spent.
 * `undefined` defers to the next hook, then to the default retry and failover handling.
 */
export type OnErrorDecision =
  | { readonly action: 'respond'; readonly response: ChatResponse }
  | { readonly action: 'retry'; readonly request?: ChatRequest }
  | undefined;

/** Runs before a request is sent on a route. Returns the request to send; hooks run in order, each seeing the previous result. */
export type PreSubmitHook = (req: ChatRequest, ctx: HookCtx) => MaybeAsync<ChatRequest>;
/** Runs on a successful chat response. Returns the response to hand on; hooks run in order, each seeing the previous result. */
export type CompletionHook = (res: ChatResponse, ctx: HookCtx) => MaybeAsync<ChatResponse>;
/** Runs when a chat attempt fails, except for aborts, invalid provider responses and unreadable request documents. Returns a decision, or undefined to defer to the next hook. */
export type ErrorHook = (err: RouterErrorData, req: ChatRequest, ctx: HookCtx) => MaybeAsync<OnErrorDecision>;

/** Runs after `onPreSubmit`. Returning a response serves it without calling the provider; undefined continues to the next hook. */
export type CacheLookupHook = (req: ChatRequest, ctx: HookCtx) => MaybeAsync<ChatResponse | undefined>;
/** Runs before each route attempt. Returning a route uses it instead of the strategy's choice; undefined continues to the next hook. */
export type RouteSelectHook = (
  routes: ReadonlyArray<Route>,
  req: ChatRequest,
  ctx: HookCtx
) => MaybeAsync<Route | undefined>;

/** Keys a stream hook returns to merge into the shared stream state. */
export type StreamStatePatch = Readonly<Record<string, unknown>>;
/** Per-stream state built from `onStreamStart` patches and updated by `onChunk` hooks. */
export type StreamState = Readonly<Record<string, unknown>>;

/** Runs once when a stream starts. Returns a patch merged into the initial stream state, or undefined for none. */
export type StreamStartHook = (req: ChatRequest, ctx: HookCtx) => MaybeAsync<StreamStatePatch | undefined>;
/** Wraps the delta stream. Receives the source iterable and returns the iterable the rest of the pipeline consumes. */
export type StreamTransformHook = (
  src: AsyncIterable<ChatDelta>,
  state: StreamState,
  ctx: HookCtx
) => AsyncIterable<ChatDelta>;
/**
 * Runs on every delta, after any stream transforms.
 * Returns the delta or deltas to emit, undefined to drop the delta, or an object with an optional `delta` and an optional `state` patch.
 * An object without `delta` passes the original delta through.
 */
export type ChunkHook = (
  delta: ChatDelta,
  state: StreamState,
  ctx: HookCtx
) => MaybeAsync<
  | ChatDelta
  | ReadonlyArray<ChatDelta>
  | undefined
  | {
      readonly delta?: ChatDelta | ReadonlyArray<ChatDelta>;
      readonly state?: StreamStatePatch;
    }
>;
/** Runs once when a stream closes, whether it finished, failed or was cancelled. Errors it throws are suppressed. */
export type StreamEndHook = (state: StreamState, ctx: HookCtx) => MaybeAsync<void>;

/** Describes a retry that is about to happen on the same route. Not built for an `onError` hook's `retry` decision. */
export interface RetryAttemptEvent {
  /** Id of the request being retried. */
  readonly requestId: string;
  /** Route that failed and will be retried. */
  readonly route: Route;
  /** Number of the upcoming attempt, counting from 1 for the first retry. */
  readonly attempt: number;
  /** Error that made the previous attempt fail. */
  readonly error: RouterErrorData;
  /** Delay in milliseconds before the next attempt starts. */
  readonly backoffMs: number;
}

/** Observes a retry. It cannot change the outcome, and errors it throws are suppressed. */
export type RetryAttemptHook = (attempt: RetryAttemptEvent, ctx: HookCtx) => void;

/** Extension points that run inside a request. Each list runs in order and each entry is optional. */
export interface Hooks {
  /** Hooks run before each attempt on a route, after the route's model is applied, to rewrite the request. */
  readonly onPreSubmit?: ReadonlyArray<PreSubmitHook>;
  /** Hooks run on a successful chat response, not when `onCacheLookup` or `onError` supplied it, to rewrite it. */
  readonly onCompletion?: ReadonlyArray<CompletionHook>;
  /**
   * Runs on the chat path only. Stream errors do NOT invoke this hook
   * chain — they surface directly via the consumer's `for await` iterator
   * and via `Sink.onError`. This is by design for v0.1: there is no
   * retry-within-route on streams, and once a delta has yielded, the
   * consumer has partial output that can't be coherently replayed. See
   * `internal/run-stream-call.ts:17-24` for the v0.1 stream-retry policy.
   */
  readonly onError?: ReadonlyArray<ErrorHook>;
  /** Hooks run after `onPreSubmit`; the first to return a response serves it without calling the provider. */
  readonly onCacheLookup?: ReadonlyArray<CacheLookupHook>;
  /** Hooks run before each route attempt; the first to return a route overrides the strategy's choice. */
  readonly onRouteSelect?: ReadonlyArray<RouteSelectHook>;
  /** Hooks run once when a stream starts; their patches are merged into the stream state. */
  readonly onStreamStart?: ReadonlyArray<StreamStartHook>;
  /** Hooks that wrap the delta stream, applied in order. */
  readonly onStreamTransform?: ReadonlyArray<StreamTransformHook>;
  /** Hooks run on every delta, in order; they can rewrite, split or drop it and patch the stream state. */
  readonly onChunk?: ReadonlyArray<ChunkHook>;
  /** Hooks run once when a stream closes, on success, error or cancellation. */
  readonly onStreamEnd?: ReadonlyArray<StreamEndHook>;
  /** Hooks run when the default handling schedules a retry on the same route, before the backoff wait. Not run for an `onError` hook's `retry` decision. */
  readonly onRetryAttempt?: ReadonlyArray<RetryAttemptHook>;
}

// Generic reduce-over helper used by onPreSubmit, onCompletion, and any
// "thread a value through an array of async transformers" flow. Short-
// circuiting hooks (onCacheLookup, onRouteSelect, onError) drive their
// own iteration because their semantics differ.
/** Threads a value through the hooks in order, awaiting each, and returns the final value. */
export async function runHookChain<T>(
  hooks: ReadonlyArray<(value: T, ctx: HookCtx) => MaybeAsync<T>>,
  initial: T,
  ctx: HookCtx
): Promise<T> {
  let acc = initial;
  for (const hook of hooks) {
    acc = await hook(acc, ctx);
  }
  return acc;
}
