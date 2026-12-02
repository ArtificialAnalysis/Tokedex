import type { NetworkErrorSubkind } from '../errors.js';
import type { RequestContext } from '../provider.js';

/** Classify transport failures without retaining provider-controlled prose. */
export function networkErrorSubkind(error: unknown, signal?: AbortSignal): NetworkErrorSubkind {
  if (signal?.aborted === true) {
    return signal.reason instanceof Error && signal.reason.name === 'TimeoutError' ? 'Timeout' : 'Abort';
  }
  let current = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if (current.name === 'TimeoutError' || current.name === 'APIConnectionTimeoutError') return 'Timeout';
    if (current.name === 'AbortError' || current.name === 'APIUserAbortError') return 'Abort';
    const cause = (current as Error & { readonly cause?: unknown }).cause;
    if (cause === current) break;
    current = cause;
  }
  return 'Other';
}

/**
 * Throws, immediately before a provider client sends its request, when the
 * call has ended: its signal fired, or its deadline has passed. Credentials
 * and serialization run after the router's own check and can outlast the
 * call's whole budget, and the deadline's timer cannot fire while they hold
 * the thread, so the time left is read once more here. Thrown inside the
 * client's transport `try`, the TimeoutError classifies as a Timeout.
 */
export function throwIfRequestEnded(ctx: Pick<RequestContext, 'signal' | 'remainingMs'>): void {
  ctx.signal.throwIfAborted();
  if (ctx.remainingMs !== undefined && ctx.remainingMs() <= 0) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
}
