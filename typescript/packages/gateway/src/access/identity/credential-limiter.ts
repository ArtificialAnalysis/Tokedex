// How often one credential may be exchanged for a session, per replica.
//
// A management key's exchange costs one HMAC, and each one issues a session
// and journals a sign-in. Unbounded, a key that may only read status could do
// that as fast as the process answers and flood the bounded journal until it
// evicts real history. The per-address tier cannot hold it: a key works from
// anywhere, and behind docker-proxy that tier is off. So each credential has
// a window of its own, counted only once its secret matched: a stranger naming
// someone's key id with a wrong secret spends nothing of that key's window,
// and the windows kept are bounded by the credentials that exist.

export const EXCHANGES_PER_CREDENTIAL = 10;
export const EXCHANGE_WINDOW_MS = 10 * 60_000;

/** Past this many remembered windows, the ended ones are dropped before another is opened. */
const MAX_WINDOWS = 10_000;

export type CredentialDecision = { readonly allowed: true } | { readonly allowed: false; readonly retryAfterSeconds: number };

export interface CredentialLimiter {
  /** Counts one exchange by `credentialId`; refused once its window is spent. */
  admit(credentialId: string): CredentialDecision;
}

export function createCredentialLimiter(options: { readonly limit?: number; readonly windowMs?: number; readonly now?: () => number } = {}): CredentialLimiter {
  const limit = options.limit ?? EXCHANGES_PER_CREDENTIAL;
  const windowMs = options.windowMs ?? EXCHANGE_WINDOW_MS;
  const clock = options.now ?? Date.now;
  // Kept in the order the windows started, so the ended ones are at its head.
  const windows = new Map<string, { readonly startedAt: number; count: number }>();

  return {
    admit(credentialId) {
      const now = clock();
      let window = windows.get(credentialId);
      if (window === undefined || now - window.startedAt >= windowMs) {
        if (windows.size >= MAX_WINDOWS) {
          for (const [id, open] of windows) {
            if (now - open.startedAt < windowMs) break;
            windows.delete(id);
          }
        }
        window = { startedAt: now, count: 0 };
        windows.delete(credentialId);
        windows.set(credentialId, window);
      }
      if (window.count >= limit) return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((window.startedAt + windowMs - now) / 1000)) };
      window.count += 1;
      return { allowed: true };
    },
  };
}
