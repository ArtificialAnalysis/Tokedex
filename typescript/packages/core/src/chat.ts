import type { TokedexRouter } from './router.js';
import type { ChatRequest, ChatResponse } from './types.js';
import type { FidelityPolicy } from './ir/fidelity-types.js';
import type { ChatRequestContext } from './provider.js';
import { ConfigurationError } from './errors.js';
import { runCall } from './internal/run-call.js';

/**
 * Explicit per-call options for `chat()`. Fields are listed in full
 * here (rather than via `extends RunCallOptions`) so JSDoc + autocomplete
 * surface every consumer-visible knob at the public boundary. Adding a
 * new field at the runner level requires adding it here too — the
 * duplication is intentional opacity prevention.
 */
export interface ChatCallOptions {
  /** Explicit caller namespace for provider prompt-cache affinity. */
  readonly promptCacheScope?: string;
  /**
   * AbortSignal forwarded to the provider call. Aborting cancels the
   * in-flight HTTP request and any pending retry backoff sleep.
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
   * Test seam: replace the retry-backoff sleep implementation. Receives
   * the backoff duration and the call's AbortSignal. Production callers
   * should leave this unset.
   */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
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
 * Input shape for the chat() entrypoint. `model` is intentionally
 * excluded — route.model is authoritative. To call a different model,
 * build a different router. (The earlier shape silently overrode a
 * user-supplied `model`, which was surprising; removing it surfaces
 * the policy at the type boundary.)
 */
export type ChatCallInput = string | Omit<ChatRequest, 'model'>;

/** Sends one request to the router and returns the full response, retrying and failing over per the router's policy. */
export async function chat(
  router: TokedexRouter,
  promptOrRequest: ChatCallInput,
  options: ChatCallOptions = {}
): Promise<ChatResponse> {
  const request = normalizeRequest(router, promptOrRequest);
  return runCall(router, request, options);
}

function normalizeRequest(router: TokedexRouter, promptOrRequest: ChatCallInput): ChatRequest {
  const route = router.routes[0];
  if (route === undefined) {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: 'chat: router has no routes',
    });
  }
  if (typeof promptOrRequest === 'string') {
    return {
      model: route.model,
      messages: [{ role: 'user', content: promptOrRequest }],
    };
  }
  // route.model fills in the required field; the runner re-overlays
  // route.model on every iteration anyway (see run-call.ts:99) so this
  // value is only load-bearing if no overlay runs (it always does).
  return { ...promptOrRequest, model: route.model };
}
