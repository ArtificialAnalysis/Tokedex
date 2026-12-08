// The per-address limit on `/auth/v1` POSTs (and, in its own instance, on leak
// reports): a fixed window per (client bucket, route template), held in memory
// per replica. It slows guessing and flooding; it is never a lockout, because a
// window always ends.
//
// The tier is only as good as the address. Behind docker-proxy or a reverse
// proxy with no TOKEDEX_TRUSTED_PROXIES, every client arrives from the same
// private or loopback peer, and one bucket would let ten bogus requests a
// minute (`AUTH_ATTEMPTS_PER_WINDOW`) shut out every sign-in, break-glass
// included. So a private or loopback peer
// with no trusted proxy configured turns the tier off for that request, with
// one warning, rather than collapsing the install into a single bucket.
//
// The caller decides what counts: a master-key exchange is admitted without
// consuming anything, so a flood from a shared address can never keep the
// operator's recovery sign-in out.
//
// Memory is bounded without forgetting anyone's count, and without letting a
// spray shut out anyone else. A window is dropped only once it has ended:
// clearing live ones would let a spray of addresses (an IPv6 /48 holds 65,536
// /64s) reset every counter, its own included, at will. So once the live
// windows for addresses reach the bound, an address not yet seen counts in its
// network's window instead (a /24 or /48), and past that bound in its wider
// network's (a /16 or /32). A spray from one network ends up sharing that
// network's window, and an address anywhere else still gets one of its own.
// Only when all three are full do the rest share one window per route, which
// takes windows from ten thousand distinct /16s or /32s at once.

import type { Context } from 'hono';
import { addressBuckets, clientAddress, isPrivateOrLoopback, socketPeer, TRUSTED_PROXIES_ENV, type TrustedProxies } from './client-address.js';

export const AUTH_ATTEMPTS_PER_WINDOW = 10;
export const AUTH_WINDOW_MS = 60_000;

/** Bound on remembered buckets at each level, so a spray of addresses cannot grow memory without limit. */
export const MAX_AUTH_BUCKETS = 10_000;

export type LimitDecision =
  | { readonly allowed: true; readonly tier: 'ip' | 'off' }
  | { readonly allowed: false; readonly retryAfterSeconds: number };

export interface AuthLimiter {
  /** Counts one attempt at `routeTemplate` from this request's client. */
  admit(c: Context, routeTemplate: string): LimitDecision;
  /** Whether this client's window at `routeTemplate` is spent, counting nothing. */
  blocked(c: Context, routeTemplate: string): LimitDecision;
}

export interface AuthLimiterOptions {
  readonly trusted: TrustedProxies;
  readonly limit?: number;
  readonly windowMs?: number;
  readonly now?: () => number;
  readonly warn?: (message: string) => void;
  /** The socket peer; defaults to what `@hono/node-server` provides. */
  readonly peer?: (c: Context) => string | undefined;
  /** Test seam: the bound on remembered buckets at each level. */
  readonly maxBuckets?: number;
  /** What the limit guards, as its warning names it. */
  readonly surface?: string;
}

interface Window {
  readonly startedAt: number;
  count: number;
}

export function createAuthLimiter(options: AuthLimiterOptions): AuthLimiter {
  const limit = options.limit ?? AUTH_ATTEMPTS_PER_WINDOW;
  const windowMs = options.windowMs ?? AUTH_WINDOW_MS;
  const clock = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const peerOf = options.peer ?? ((c: Context) => socketPeer(c.env));
  const maxBuckets = options.maxBuckets ?? MAX_AUTH_BUCKETS;
  const surface = options.surface ?? 'sign-in requests to /auth/v1';
  // One map per bucket level, finest first, then the routes' shared windows.
  // Each map is kept in the order its windows started, so the ended ones are
  // at its head.
  const levels: readonly Map<string, Window>[] = [new Map(), new Map(), new Map()];
  const shared = new Map<string, Window>();
  let warned = false;

  /** Whether `windows` can take another window once the ended ones are dropped. */
  function hasRoom(windows: Map<string, Window>, now: number): boolean {
    if (windows.size < maxBuckets) return true;
    for (const [key, window] of windows) {
      if (now - window.startedAt < windowMs) break;
      windows.delete(key);
    }
    return windows.size < maxBuckets;
  }

  /** The window an attempt counts in: the finest bucket that has one or room for one, else the route's shared one. */
  function slotFor(buckets: readonly string[], routeTemplate: string, now: number): { readonly windows: Map<string, Window>; readonly key: string } {
    for (const [level, bucket] of buckets.entries()) {
      const windows = levels[level]!;
      const key = `${bucket} ${routeTemplate}`;
      if (windows.has(key) || hasRoom(windows, now)) return { windows, key };
    }
    return { windows: shared, key: routeTemplate };
  }

  function decide(c: Context, routeTemplate: string, count: boolean): LimitDecision {
      const peer = peerOf(c);
      const address = clientAddress(peer, c.req.header('x-forwarded-for'), options.trusted);
      if (address === undefined || (options.trusted.empty && isPrivateOrLoopback(address))) {
        if (!warned && address !== undefined) {
          warned = true;
          warn(`[tokedex] ${surface} arrive from a private or loopback address and ${TRUSTED_PROXIES_ENV} is unset, so their per-address limit is off: behind a proxy every client would share one bucket. Set ${TRUSTED_PROXIES_ENV} to the proxy's address or CIDR to turn it on.`);
        }
        return { allowed: true, tier: 'off' };
      }
      const now = clock();
      const { windows, key } = slotFor(addressBuckets(address), routeTemplate, now);
      let window = windows.get(key);
      if (window === undefined || now - window.startedAt >= windowMs) {
        window = { startedAt: now, count: 0 };
        // Re-inserted, so the map stays in start order.
        windows.delete(key);
        windows.set(key, window);
      }
      if (window.count >= limit) {
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((window.startedAt + windowMs - now) / 1000)) };
      }
      if (count) window.count += 1;
      return { allowed: true, tier: 'ip' };
  }

  return {
    admit: (c, routeTemplate) => decide(c, routeTemplate, true),
    blocked: (c, routeTemplate) => decide(c, routeTemplate, false),
  };
}
