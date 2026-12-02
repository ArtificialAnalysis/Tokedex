import type { RouterErrorData } from '../errors.js';
import { isRetainedRedirect } from '../provider-utils/http-status.js';

/** How many times, and how slowly, a route is retried before the router gives up on it. */
export interface RetryPolicy {
  /**
   * Attempt budget, including the first attempt. For `chat()` it covers the whole call: retries on
   * any route draw on it, and failing over does not. `respond()` gives each route a fresh budget.
   * `streamResponse()` retries a route only when its caller passes `retryWait`, and only before the
   * stream commits; the chat lane's streams never retry.
   */
  readonly maxAttempts: number;
  /** Backoff before the first retry, in milliseconds. */
  readonly initialBackoffMs: number;
  /** Cap in milliseconds on the exponential backoff before jitter, and on a provider's Retry-After value. Jitter can push the wait past it. */
  readonly maxBackoffMs: number;
  /** Factor the backoff grows by after each attempt. */
  readonly backoffMultiplier: number;
  /** Fraction from 0 to 1 of the backoff randomly added or subtracted. */
  readonly jitter: number; // 0..1 — fraction of backoff added/subtracted randomly
}

/** Retry policy used when the router is not given one. */
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 3,
  initialBackoffMs: 250,
  maxBackoffMs: 8_000,
  backoffMultiplier: 2,
  jitter: 0.25,
};

// Pure predicate. Hooks/sinks consume RouterErrorData so retry decisions
// are deterministic and trivially unit-testable.
/** Returns true when the error is transient: rate limits, server errors, unavailability and non-abort network failures. */
export function isRetryable(error: RouterErrorData): boolean {
  // A caller cancellation is terminal: retrying cannot make an already
  // aborted signal usable, and must not turn cancellation into route churn.
  if (error.kind === 'Network') return error.subkind !== 'Abort';
  if (error.kind === 'Provider') {
    // A deterministic redirect cannot improve on the same route. Let ordinary
    // route failover proceed without retry backoff or honoring Retry-After.
    if (error.statusCode !== undefined && isRetainedRedirect(error.statusCode)) return false;
    // A successful upstream transport with an invalid provider payload is a
    // terminal fidelity failure. Retrying the same deployment can only repeat
    // or obscure the incompatible contract; a future explicit policy is
    // required before that behavior is widened.
    if (error.invalidResponse === true) return false;
    switch (error.subkind) {
      case 'RateLimit':
      case 'ServerError':
      case 'ServiceUnavailable':
        return true;
      default:
        return false;
    }
  }
  return false;
}

// An upstream 2xx that cannot satisfy the declared provider contract is not a
// normal availability failure. It is terminal for the selected deployment:
// routing it to a sibling can silently change provider/protocol semantics
// after a provider-invalid result. A future compiled route policy must opt in
// explicitly before any such recovery is introduced.
/** Returns true for a successful upstream reply whose payload broke the provider contract. Such errors are never retried or failed over. */
export function isInvalidProviderResponse(error: RouterErrorData): boolean {
  return error.kind === 'Provider' && error.invalidResponse === true;
}

// A request document that could not be read is the caller's to fix, and was
// refused before the provider was called. Another attempt or route would
// fetch the same URL and refuse it the same way, or send the document to a
// different provider, so the refusal reaches the caller as it is.
/** Returns true when a request document could not be read. Such errors reach the caller without retry or failover. */
export function isDocumentInputFailure(error: RouterErrorData): boolean {
  return error.kind === 'DocumentInput';
}

/** Returns the wait in milliseconds before retry number `attempt` (zero-based). A provider's Retry-After value wins, capped at the policy maximum; otherwise it is exponential with jitter. */
export function backoffForAttempt(
  policy: RetryPolicy,
  attempt: number,
  error: RouterErrorData,
  rng: () => number = Math.random
): number {
  // If the provider told us when to retry, honor that (with cap).
  if (error.kind === 'Provider' && error.retryAfterMs !== undefined) {
    return Math.min(error.retryAfterMs, policy.maxBackoffMs);
  }
  const base = Math.min(policy.initialBackoffMs * policy.backoffMultiplier ** attempt, policy.maxBackoffMs);
  const jitterRange = base * policy.jitter;
  // jitter in [-jitterRange, +jitterRange]
  const jitter = (rng() * 2 - 1) * jitterRange;
  return Math.max(0, Math.round(base + jitter));
}
