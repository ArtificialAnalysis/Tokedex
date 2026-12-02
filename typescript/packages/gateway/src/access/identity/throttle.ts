// Password guessing is slowed, never locked out, and a stranger cannot slow
// the owner.
//
// Four tiers, every one checked before a hash is computed:
//
//   pair     (client, subject): attempts in a 15-minute window; from the
//            third, the next attempt waits min(2^(f-3) s, 60 s). The attempt
//            is counted when it is admitted, before its hash, so a burst of
//            concurrent guesses gets the same three free tries a slow one
//            does; a success clears it. Shared across replicas through the
//            ephemeral store. The client is the browser's known-device
//            cookie when it carries one for this subject, and otherwise its
//            address bucket.
//   address  30 password attempts per client bucket per 10 minutes, per
//            replica (the `/auth/v1` per-address limiter's machinery with
//            its own window).
//            Off, with one warning, for a private or loopback peer when no
//            trusted proxy is configured: behind docker-proxy every client is
//            that peer, and one bucket would let a stranger shut everyone out.
//   in flight at most 8 unknown-device attempts in flight per bucket per
//            replica, so one address cannot fill the password hasher's queue.
//   subject  over 20 failures an hour against one account, from anywhere,
//            adds a flat 2 s to every unknown-device attempt: a spray across
//            many addresses still pays, and the owner still gets in.
//
// Behind a shared peer (docker-proxy with no trusted proxy) every stranger's
// bucket is the owner's, so the address pair would be the account itself, and
// guessing wrong on purpose would keep the owner waiting. A known device is
// the way out: a successful password sign-in sets a cookie, bound to that
// subject under the throttle key, and an attempt carrying it is counted on
// its own pair, skips the shared tiers, and hashes in the hasher's priority
// lane. A stranger has no such cookie and cannot mint one without the
// password; the master key's session exchange never passes through here.
//
// Nothing here ever refuses an attempt forever. A known and an unknown
// account are throttled identically, so the delay says nothing about whether
// one exists. The subject is keyed by an HMAC under a key derived from the
// verifier root, so the store never holds an address or an email.

import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Context } from 'hono';
import type { EphemeralStore } from '@tokedex/ports';
import { AccessApiError, iso } from '../contract/index.js';
import { createAuthLimiter, type AuthLimiter } from './auth-limiter.js';
import { addressBuckets, clientAddress, socketPeer, type TrustedProxies } from './client-address.js';
import type { HashLane } from './passwords.js';
import { readCookie } from './sessions.js';

export const THROTTLE_KIND = 'throttle';
const NAMESPACE = 'identity';

export const PAIR_WINDOW_MS = 15 * 60_000;
export const PAIR_FREE_FAILURES = 2;
export const PAIR_MAX_DELAY_MS = 60_000;
export const SUBJECT_WINDOW_MS = 60 * 60_000;
export const SUBJECT_FAILURE_THRESHOLD = 20;
export const SUBJECT_DELAY_MS = 2_000;
export const ADDRESS_ATTEMPTS = 30;
export const ADDRESS_WINDOW_MS = 10 * 60_000;
export const IN_FLIGHT_PER_BUCKET = 8;
export const KNOWN_DEVICE_TTL_MS = 90 * 24 * 3_600_000;

/** A subkey for throttle identifiers, separated by purpose from every other use of the root. */
export function throttleKey(root: string): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(root, 'hex'), Buffer.alloc(0), 'tokedex/identity/throttle/v1', 32));
}

interface Counter {
  readonly failures: number;
  readonly windowStart: number;
  readonly nextAllowedAt: number;
}

/** One admitted attempt: which hasher lane it uses, and its place in flight until it ends. */
export interface Admission {
  readonly lane: HashLane;
  /** Idempotent; `failed` and `succeeded` call it, and a caller calls it on any other way out. */
  release(): void;
}

export interface SignInThrottle {
  /**
   * Before any hash: counts the attempt, refuses (429 `too_many_attempts`)
   * inside the pair's delay, past the address tier or past the bucket's
   * attempts in flight, and waits out the subject tier's flat delay.
   * `subject` is what the attempt names: a normalised email or a user id.
   * `known` says the request is already bound to the subject (their own
   * session re-authenticating), which the known-device cookie says for a
   * sign-in.
   */
  admit(c: Context, subject: string, routeTemplate: string, options?: { readonly known?: boolean }): Promise<Admission>;
  /** A failed attempt; `distributed` when the account is now under a spray. */
  failed(c: Context, subject: string, admission: Admission): Promise<{ readonly distributed: boolean }>;
  succeeded(c: Context, subject: string, admission: Admission): Promise<void>;
  /** The `Set-Cookie` value that makes this browser a known device for `subject`. */
  knownDeviceCookie(c: Context, subject: string): string;
}

export interface KnownDeviceCookie {
  readonly name: string;
  /** `Path=/; HttpOnly; SameSite=Strict[; Secure]`, as the session cookie has. */
  attributes(c: Context): string;
}

export interface SignInThrottleOptions {
  readonly ephemeral: EphemeralStore;
  readonly key: Buffer;
  readonly trusted: TrustedProxies;
  readonly knownDevice?: KnownDeviceCookie;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly warn?: (message: string) => void;
  readonly peer?: (c: Context) => string | undefined;
}

function tooMany(retryAfterMs: number): AccessApiError {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  return new AccessApiError('too_many_attempts', 'too many sign-in attempts; wait and try again', { extra: { retryAfterSeconds: seconds } });
}

const DEFAULT_DEVICE_COOKIE: KnownDeviceCookie = { name: 'tokedex_kd', attributes: () => 'Path=/; HttpOnly; SameSite=Strict' };

export function createSignInThrottle(options: SignInThrottleOptions): SignInThrottle {
  const { ephemeral, key, trusted } = options;
  const clock = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const peerOf = options.peer ?? ((c: Context) => socketPeer(c.env));
  const device = options.knownDevice ?? DEFAULT_DEVICE_COOKIE;
  const address: AuthLimiter = createAuthLimiter({
    trusted,
    limit: ADDRESS_ATTEMPTS,
    windowMs: ADDRESS_WINDOW_MS,
    now: clock,
    ...(options.warn === undefined ? {} : { warn: options.warn }),
    ...(options.peer === undefined ? {} : { peer: options.peer }),
    surface: 'password sign-ins',
  });
  const inFlight = new Map<string, number>();

  function id(label: string, ...parts: string[]): string {
    return createHmac('sha256', key).update([label, ...parts].join('\n'), 'utf8').digest('base64url');
  }

  /** The finest bucket of the client (an IPv4 address, an IPv6 /64); `unknown` without one. */
  function bucketOf(c: Context): string {
    const client = clientAddress(peerOf(c), c.req.header('x-forwarded-for'), trusted);
    return client === undefined ? 'unknown' : addressBuckets(client)[0];
  }

  function signDevice(payload: string): string {
    return createHmac('sha256', key).update(`known-device\n${payload}`, 'utf8').digest('base64url');
  }

  /** The device id a valid known-device cookie names for `subject`, if the request carries one. */
  function knownDeviceOf(c: Context, subject: string): string | undefined {
    const values = readCookie(c.req.header('cookie'), device.name, 64);
    if (values.length === 0) return undefined;
    const bound = id('subject', subject);
    for (const value of values) {
      const [payload, mac] = value.split('.');
      if (payload === undefined || mac === undefined || payload.length > 256) continue;
      const expected = Buffer.from(signDevice(payload));
      const given = Buffer.from(mac);
      if (expected.length !== given.length || !timingSafeEqual(expected, given)) continue;
      try {
        const body = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
        if (body['s'] === bound && typeof body['d'] === 'string' && typeof body['e'] === 'number' && clock() < body['e']) return body['d'];
      } catch {
        continue;
      }
    }
    return undefined;
  }

  async function read(recordId: string, now: number): Promise<{ readonly counter: Counter; readonly version: number } | undefined> {
    const record = await ephemeral.get(NAMESPACE, THROTTLE_KIND, recordId, iso(now));
    if (record === undefined) return undefined;
    const { failures, windowStart, nextAllowedAt } = record.body as Record<string, unknown>;
    if (typeof failures !== 'number' || typeof windowStart !== 'number' || typeof nextAllowedAt !== 'number') return undefined;
    return { counter: { failures, windowStart, nextAllowedAt }, version: record.version };
  }

  function draftOf(recordId: string, counter: Counter, windowMs: number) {
    return { namespace: NAMESPACE, kind: THROTTLE_KIND, id: recordId, parentId: null, body: { ...counter }, expiresAt: iso(counter.windowStart + windowMs) };
  }

  /** Count one failure into a windowed counter; best effort under contention, never a refusal. */
  async function count(recordId: string, windowMs: number, delay: (failures: number) => number): Promise<Counter> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const now = clock();
      const found = await read(recordId, now);
      const fresh = found === undefined || now - found.counter.windowStart >= windowMs;
      const failures = fresh ? 1 : found.counter.failures + 1;
      const counter: Counter = { failures, windowStart: fresh ? now : found.counter.windowStart, nextAllowedAt: now + delay(failures) };
      const draft = draftOf(recordId, counter, windowMs);
      const written = found === undefined ? (await ephemeral.putIfAbsent(draft)) !== undefined : await ephemeral.compareAndSet(NAMESPACE, THROTTLE_KIND, recordId, found.version, draft);
      if (written) return counter;
    }
    return { failures: 0, windowStart: clock(), nextAllowedAt: 0 };
  }

  /**
   * Take the pair's next attempt, or refuse inside its delay: one
   * compare-and-set, so attempts that race each see the others' counts. A
   * pair contended past a few tries is a burst, and waits.
   */
  async function reserve(recordId: string): Promise<void> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const now = clock();
      const found = await read(recordId, now);
      const live = found !== undefined && now - found.counter.windowStart < PAIR_WINDOW_MS ? found : undefined;
      if (live !== undefined && now < live.counter.nextAllowedAt) throw tooMany(live.counter.nextAllowedAt - now);
      const failures = live === undefined ? 1 : live.counter.failures + 1;
      const counter: Counter = { failures, windowStart: live === undefined ? now : live.counter.windowStart, nextAllowedAt: now + pairDelay(failures) };
      const draft = draftOf(recordId, counter, PAIR_WINDOW_MS);
      const written = found === undefined ? (await ephemeral.putIfAbsent(draft)) !== undefined : await ephemeral.compareAndSet(NAMESPACE, THROTTLE_KIND, recordId, found.version, draft);
      if (written) return;
    }
    throw tooMany(1000);
  }

  function pairDelay(failures: number): number {
    return failures <= PAIR_FREE_FAILURES ? 0 : Math.min(2 ** (failures - PAIR_FREE_FAILURES - 1) * 1000, PAIR_MAX_DELAY_MS);
  }

  function pairId(c: Context, subject: string, deviceId: string | undefined): string {
    return deviceId === undefined ? id('pair', bucketOf(c), subject) : id('device', deviceId, subject);
  }

  /** Hold one of the bucket's attempts in flight until `release`. */
  function hold(bucket: string): () => void {
    const held = inFlight.get(bucket) ?? 0;
    if (held >= IN_FLIGHT_PER_BUCKET) throw tooMany(1000);
    inFlight.set(bucket, held + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (inFlight.get(bucket) ?? 1) - 1;
      if (left <= 0) inFlight.delete(bucket);
      else inFlight.set(bucket, left);
    };
  }

  return {
    async admit(c, subject, routeTemplate, admitOptions = {}) {
      const deviceId = knownDeviceOf(c, subject);
      const known = admitOptions.known === true || deviceId !== undefined;
      if (known) {
        await reserve(pairId(c, subject, deviceId));
        return { lane: 'known', release: () => undefined };
      }
      const limited = address.admit(c, routeTemplate);
      if (!limited.allowed) throw tooMany(limited.retryAfterSeconds * 1000);
      const release = hold(bucketOf(c));
      try {
        await reserve(pairId(c, subject, undefined));
        const now = clock();
        const spray = await read(id('subject', subject), now);
        if (spray !== undefined && now - spray.counter.windowStart < SUBJECT_WINDOW_MS && spray.counter.failures > SUBJECT_FAILURE_THRESHOLD) await sleep(SUBJECT_DELAY_MS);
      } catch (error) {
        release();
        throw error;
      }
      return { lane: 'unknown', release };
    },
    async failed(_c, subject, admission) {
      admission.release();
      // The pair counted this attempt when it was admitted.
      const spray = await count(id('subject', subject), SUBJECT_WINDOW_MS, () => 0);
      return { distributed: spray.failures === SUBJECT_FAILURE_THRESHOLD + 1 };
    },
    async succeeded(c, subject, admission) {
      admission.release();
      const recordId = pairId(c, subject, knownDeviceOf(c, subject));
      const found = await read(recordId, clock());
      if (found !== undefined) await ephemeral.compareAndSet(NAMESPACE, THROTTLE_KIND, recordId, found.version, null);
    },
    knownDeviceCookie(c, subject) {
      const expiresAt = clock() + KNOWN_DEVICE_TTL_MS;
      const payload = Buffer.from(JSON.stringify({ d: randomBytes(16).toString('base64url'), s: id('subject', subject), e: expiresAt }), 'utf8').toString('base64url');
      return `${device.name}=${payload}.${signDevice(payload)}; ${device.attributes(c)}; Max-Age=${KNOWN_DEVICE_TTL_MS / 1000}`;
    },
  };
}
