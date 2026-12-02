// Shared utilities between the chat runner (`run-call.ts`) and the
// stream runner (`run-stream-call.ts`). DRY's their previously-duplicated
// error classification, ctx construction, and request-id minting.

import type { TokedexRouter, Route } from '../router.js';
import type { HookCtx } from './hooks.js';
import type {
  LifecycleEvent,
  LifecycleEventBase,
  LifecycleObserver,
  RouterLifecycleEvent,
} from '../observers.js';
import type { RouterErrorData } from '../errors.js';
import { extractRouterErrorData } from '../errors.js';
import type { Sink } from './sinks.js';
import { safeSinkInvoke, sinkWarn } from './sinks.js';

/** Inputs to `ctxFor`. */
export interface CtxForArgs {
  /** Route being attempted. */
  readonly route: Route;
  /** Zero-based attempt number for the whole call. Retries count and failover does not reset it. Always 0 on stream calls. */
  readonly attempt: number;
  /** Caller's abort signal. */
  readonly signal: AbortSignal;
  /** Id of the request. */
  readonly requestId: string;
  /** Tags the caller passed with the request, if any. */
  readonly tags: ReadonlyArray<string> | undefined;
}

/** Builds the hook context for a route attempt. */
export function ctxFor(args: CtxForArgs): HookCtx {
  return {
    provider: args.route.provider,
    signal: args.signal,
    attempt: args.attempt,
    route: args.route,
    requestId: args.requestId,
    ...(args.route.tags !== undefined ? { routeTags: args.route.tags } : {}),
    ...(args.tags !== undefined ? { tags: args.tags } : {}),
  };
}

/** Returns a short label for an error: the provider subkind, or the error kind otherwise. */
export function describeError(err: RouterErrorData): string {
  if (err.kind === 'Provider') return err.subkind;
  return err.kind;
}

/** Normalises anything thrown into error data. Typed router errors pass through, aborts and timeouts become network errors, and untyped throws become a provider-author configuration error. */
export function errorToData(e: unknown, route: Route): RouterErrorData {
  const typed = extractRouterErrorData(e);
  if (typed !== undefined) return typed;
  const message = e instanceof Error ? e.message : String(e);
  if (e instanceof Error && e.name === 'AbortError') {
    return {
      kind: 'Network',
      subkind: 'Abort',
      provider: route.provider.name,
      model: route.model,
      message,
      cause: e,
    };
  }
  if (e instanceof Error && e.name === 'TimeoutError') {
    return {
      kind: 'Network',
      subkind: 'Timeout',
      provider: route.provider.name,
      model: route.model,
      message,
      cause: e,
    };
  }
  // Untyped throw from a provider: treat as a provider-author bug, not
  // a transient server signal. Don't retry — Configuration is non-
  // retryable; user code fails fast.
  return {
    kind: 'Configuration',
    subkind: 'ProviderAuthorBug',
    message: `Provider "${route.provider.name}" threw an untyped error: ${message}. Providers should throw RouterError or a subclass.`,
    cause: e,
  };
}

/** Returns a new request id of the form `req_<uuid>`. */
export function generateRequestId(): string {
  // Web-standard; available on Node 20+, Deno, Bun, Workers.
  return `req_${crypto.randomUUID()}`;
}

/** What `lifecycleBase` needs to know about a route attempt. */
export interface LifecycleBaseArgs {
  /** Route being attempted. */
  readonly route: Route;
  /** Zero-based attempt number. `chat()` counts across the whole call: retries count and failover does not reset it. `respond()` restarts at 0 on each route, and so does `streamResponse()`, which retries only before it commits. Always 0 on the chat lane's stream calls. */
  readonly attempt: number;
  /** Position of the route in the router's route list. */
  readonly routeIndex: number;
  /** Id of the request. */
  readonly requestId: string;
  /** Tags the caller passed with the request, if any. */
  readonly tags: ReadonlyArray<string> | undefined;
}
/**
 * Builds the fields shared by every lifecycle event for a route attempt, stamped with the current time.
 * Centralized here so chat + stream runners can't drift on field shape
 * or omit a tag accidentally.
 */
export function lifecycleBase(args: LifecycleBaseArgs): LifecycleEventBase {
  return {
    providerName: args.route.provider.name,
    model: args.route.model,
    attempt: args.attempt,
    routeIndex: args.routeIndex,
    requestId: args.requestId,
    at: new Date().toISOString(),
    ...(args.route.tags !== undefined ? { routeTags: args.route.tags } : {}),
    ...(args.tags !== undefined ? { tags: args.tags } : {}),
  };
}

/**
 * Sync fan-out to every observer. Each observer is wrapped in try/catch
 * so one throwing doesn't block the others, and the suppressed error is
 * routed through the shared sink-warn seam (matches the sink-throw
 * suppression shape). The runner never awaits an observer, so if observers
 * need async work they own their own scheduling + error absorption.
 */
export function fanoutObservers(observers: ReadonlyArray<LifecycleObserver>, event: RouterLifecycleEvent): void {
  for (const observer of observers) {
    try {
      // RouterConfig predates the canonical IR and its default observer type is
      // intentionally source-compatible with legacy chat observers. JavaScript
      // listeners are protocol-agnostic at invocation; canonical-aware users
      // opt into RouterLifecycleEvent at their callback boundary.
      Reflect.apply(observer, undefined, [event]);
    } catch (e) {
      sinkWarn('[tokedex] observer threw — suppressed:', e);
    }
  }
}

/**
 * Context the privacy-bounded sink event needs but the public
 * `LifecycleEvent` intentionally omits:
 *   - `route`: the full Route object (with its ProviderClient), needed by
 *     `onRetryAttempt`. The observer event carries only `providerName`.
 *   - `requestModel`: the post-`onPreSubmit` model actually sent to the
 *     provider, reported by `onError`. The observer event's `model` is the
 *     route.model overlay (pre-hook), which a model-mutating onPreSubmit can
 *     diverge from. Keeping `requestModel` preserves byte-for-byte sink shape.
 */
export interface SinkProjectionCtx {
  /** Route being attempted. */
  readonly route: Route;
  /** Model sent to the provider, after pre-submit hooks. */
  readonly requestModel: string;
}

type SinkInvoke = (sink: Sink) => void | Promise<void>;

// Pure projection from the full observer `LifecycleEvent` to the
// privacy-bounded sink call it corresponds to. Returns `undefined` for the
// observer-only stages that have no sink counterpart (route-select /
// pre-submit / stream-start / chunk / stream-end). The sink event is a
// metadata subset of the observer event; `ctx` supplies the two fields the
// public event deliberately doesn't carry (see `SinkProjectionCtx`).
/** Maps a lifecycle event to the sink call that should observe it. Returns undefined for events sinks do not see. */
export function projectToSink(event: LifecycleEvent, ctx: SinkProjectionCtx): SinkInvoke | undefined {
  switch (event.stage) {
    case 'completion':
      return (sink) =>
        sink.onResponse?.({
          requestId: event.requestId,
          provider: event.providerName,
          model: event.response.model,
          durationMs: event.durationMs,
          usage: event.response.usage,
          finishReason: event.response.finishReason,
        });
    case 'cache-lookup':
      // Cache hit is reported as a response with `durationMs: 0` (no provider
      // round-trip). Mirrors the chat/stream cache-hit convention.
      return (sink) =>
        sink.onResponse?.({
          requestId: event.requestId,
          provider: event.providerName,
          model: event.response.model,
          durationMs: 0,
          usage: event.response.usage,
          finishReason: event.response.finishReason,
        });
    case 'error':
      return (sink) =>
        sink.onError?.({
          requestId: event.requestId,
          provider: event.providerName,
          model: ctx.requestModel,
          data: event.error,
        });
    case 'retry-attempt':
      return (sink) =>
        sink.onRetryAttempt?.({
          requestId: event.requestId,
          route: ctx.route,
          attempt: event.attempt,
          error: event.error,
          backoffMs: event.backoffMs,
        });
    case 'route-select':
    case 'pre-submit':
    case 'stream-start':
    case 'chunk':
    case 'stream-end':
      return undefined;
  }
}

/**
 * Single lifecycle emit point. Fans the full event out to observers FIRST
 * (pure observation before any sink emission, preserving the documented
 * "observe before sink" ordering), then derives + invokes the matching sink
 * call. Both sides are fire-and-forget with third-party errors swallowed
 * (observers via `fanoutObservers`, sinks via `safeSinkInvoke`).
 */
export async function emitLifecycle(router: TokedexRouter, event: LifecycleEvent, ctx: SinkProjectionCtx): Promise<void> {
  fanoutObservers(router.observers, event);
  const invoke = projectToSink(event, ctx);
  if (invoke !== undefined) {
    await safeSinkInvoke(router.sinks, invoke);
  }
}

/** Waits for `ms` milliseconds. Rejects with an `AbortError` as soon as the signal aborts, and returns at once when `ms` is zero or less. */
export function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    if (signal.aborted) {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
