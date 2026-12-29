import type { TokedexRouter } from './router.js';
import type { ChatDelta, ChatRequest } from './types.js';
import type { FidelityPolicy } from './ir/fidelity-types.js';
import type { ChatRequestContext } from './provider.js';
import { ConfigurationError } from './errors.js';
import { runStreamCall } from './internal/run-stream-call.js';

/**
 * Explicit per-call options for `stream()`. Fields are listed in full
 * here (rather than via `extends RunStreamCallOptions`) so JSDoc +
 * autocomplete surface every consumer-visible knob at the public
 * boundary. Unlike `chat()`, no `sleep` field — streams have no retry
 * backoff (any pre-yield error advances to the next route; post-yield
 * errors propagate to the consumer immediately).
 */
export interface StreamCallOptions {
  /** Explicit caller namespace for provider prompt-cache affinity. */
  readonly promptCacheScope?: string;
  /**
   * AbortSignal forwarded to the provider stream. Aborting cancels the
   * in-flight HTTP request and ends the iterator.
   */
  readonly signal?: AbortSignal;
  /**
   * Per-call tags surfaced on lifecycle observer events and the hook ctx (sinks
   * see only the route's tags) for observability — e.g. `["arena-eval", "user-123"]`.
   */
  readonly tags?: ReadonlyArray<string>;
  /**
   * Overrides the request ID assigned to this call. Intended for tests
   * and deterministic logging; production callers should leave this
   * unset and let the runner mint a UUID.
   */
  readonly requestIdOverride?: string;
  /**
   * How strictly each route's provider is held to the request. Unset, a
   * provider admits at `best_effort`, as the translators it replaced did, and
   * reports what it degraded or dropped on `ChatResponse.fidelity`.
   */
  readonly fidelity?: FidelityPolicy;
  /** Vetoable admission of each route's fidelity decision before dispatch. */
  readonly admitFidelity?: ChatRequestContext['admitFidelity'];
}

/**
 * Input shape for the stream() entrypoint. `model` is intentionally
 * excluded — route.model is authoritative. To stream from a different
 * model, build a different router. (See chat.ts for the mirroring
 * reasoning.)
 */
export type StreamCallInput = string | Omit<ChatRequest, 'model'>;

/**
 * Public streaming entrypoint. Mirrors `chat()`:
 *   • Prompt-string shortcut → `{ messages: [{ role: "user", content: ... }] }`.
 *   • Request object passes through; `model` is set by the route, other
 *     fields pass through to the provider unchanged.
 * Returns an `AsyncIterable<ChatDelta>` — consume with `for await`.
 *
 * v0.1 limitations (delegated to the runner — see run-stream-call.ts):
 *   • No retry within a single route on stream errors.
 *   • Failover across routes only if the stream open fails before any
 *     delta yields. Post-first-yield errors propagate to the consumer.
 *   • Cache hits via `onCacheLookup` synthesize a single-delta stream
 *     that yields once + closes.
 */
export function stream(
  router: TokedexRouter,
  promptOrRequest: StreamCallInput,
  options: StreamCallOptions = {}
): AsyncIterable<ChatDelta> {
  const request = normalizeRequest(router, promptOrRequest);
  return runStreamCall(router, request, options);
}

function normalizeRequest(router: TokedexRouter, promptOrRequest: StreamCallInput): ChatRequest {
  const route = router.routes[0];
  if (route === undefined) {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: 'stream: router has no routes',
    });
  }
  if (typeof promptOrRequest === 'string') {
    return {
      model: route.model,
      messages: [{ role: 'user', content: promptOrRequest }],
      stream: true,
    };
  }
  // route.model fills in the required field; the runner re-overlays
  // route.model on every iteration anyway (see run-stream-call.ts:76).
  return { ...promptOrRequest, model: route.model };
}
