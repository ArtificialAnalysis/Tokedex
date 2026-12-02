import { NetworkError } from '../errors.js';
import { networkErrorSubkind } from '../provider-utils/network-error.js';

/** Stop waiting on caller-owned work and remove the request's abort listener. */
export async function whileActive<T>(signal: AbortSignal, run: () => T | PromiseLike<T>, cancelled: () => unknown = () => new DOMException('Request aborted', 'AbortError')): Promise<T> {
  if (signal.aborted) throw cancelled();
  let abort!: () => void;
  const interrupted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(cancelled());
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    const work = Promise.resolve().then(() => {
      if (signal.aborted) throw cancelled();
      return run();
    });
    const result = await Promise.race([work, interrupted]);
    if (signal.aborted) throw cancelled();
    return result;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/** Builds the network error for a request that was aborted or timed out, deciding which from the signal's reason. */
export function cancelledRequest(provider: string, model: string, signal?: AbortSignal): NetworkError {
  const subkind = signal?.aborted === true ? networkErrorSubkind(signal.reason, signal) : 'Abort';
  return new NetworkError({ kind: 'Network', subkind, provider, model, message: subkind === 'Timeout' ? 'Request timed out' : 'Request aborted' });
}

/**
 * Throws when a call has ended before its next native call starts: its signal
 * fired, or no time is left before its deadline. A deadline's timer can fire
 * after the moment it names, when the event loop is busy, so the time left is
 * read here too, and a call past its deadline ends as a Timeout without
 * reaching the provider.
 */
export function throwIfCallEnded(provider: string, model: string, signal: AbortSignal, remainingMs: (() => number) | undefined): void {
  if (signal.aborted) throw cancelledRequest(provider, model, signal);
  if (remainingMs !== undefined && remainingMs() <= 0) {
    throw new NetworkError({ kind: 'Network', subkind: 'Timeout', provider, model, message: 'Request timed out' });
  }
}
