// The per-address sign-in limit: a window per (bucket, route), never a
// lockout, and off with a warning where the address says nothing about the
// client (throttle-single-proxy-peer).

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { Hono, type Context } from 'hono';
import { AUTH_ATTEMPTS_PER_WINDOW, AUTH_WINDOW_MS, MAX_AUTH_BUCKETS, createAuthLimiter, type AuthLimiter, type LimitDecision } from './auth-limiter.js';
import { parseTrustedProxies } from './client-address.js';

interface Probe {
  readonly limiter: AuthLimiter;
  readonly warnings: string[];
  now: number;
  peer: string | undefined;
  attempt(route?: string, headers?: Record<string, string>): Promise<LimitDecision>;
}

function probe(trustedProxies = '', maxBuckets?: number): Probe {
  const state = { now: 1_000_000, peer: undefined as string | undefined };
  const warnings: string[] = [];
  const limiter = createAuthLimiter({
    trusted: parseTrustedProxies(trustedProxies),
    now: () => state.now,
    warn: (message) => warnings.push(message),
    peer: () => state.peer,
    ...(maxBuckets === undefined ? {} : { maxBuckets }),
  });
  const attempt = async (route = '/auth/v1/session', headers: Record<string, string> = {}): Promise<LimitDecision> => {
    const app = new Hono();
    let decision: LimitDecision | undefined;
    app.post('/', (c: Context) => {
      decision = limiter.admit(c, route);
      return c.body(null, 204);
    });
    await app.request('http://gateway.test/', { method: 'POST', headers });
    return decision!;
  };
  return Object.assign(state, { limiter, warnings, attempt });
}

describe('auth limiter: a window per address and route', () => {
  it('admits the window\'s attempts, refuses the next with a retry time, and opens again', async () => {
    const p = probe();
    p.peer = '203.0.113.7';
    for (let index = 0; index < AUTH_ATTEMPTS_PER_WINDOW; index += 1) assert.deepEqual(await p.attempt(), { allowed: true, tier: 'ip' });
    p.now += 15_000;
    assert.deepEqual(await p.attempt(), { allowed: false, retryAfterSeconds: 45 });
    // Another route and another address have windows of their own.
    assert.equal((await p.attempt('/auth/v1/logout')).allowed, true);
    p.peer = '203.0.113.8';
    assert.equal((await p.attempt()).allowed, true);
    p.peer = '203.0.113.7';
    p.now += AUTH_WINDOW_MS;
    assert.equal((await p.attempt()).allowed, true, 'a window ends: never a lockout');
    assert.deepEqual(p.warnings, []);
  });


  it('never forgets a count to make room: past the bound, a spray shares its own network\'s window', async () => {
    const p = probe('', 3);
    p.peer = '203.0.113.1';
    for (let index = 0; index < AUTH_ATTEMPTS_PER_WINDOW; index += 1) await p.attempt();
    assert.equal((await p.attempt()).allowed, false);
    // A spray of fresh /64s from one /48 reaches the bound, then shares the /48's window.
    let admitted = 0;
    for (let index = 0; index < 5 * AUTH_ATTEMPTS_PER_WINDOW; index += 1) {
      p.peer = `2001:db8:0:${(index + 1).toString(16)}::1`;
      if ((await p.attempt()).allowed) admitted += 1;
    }
    assert.equal(admitted, 2 + AUTH_ATTEMPTS_PER_WINDOW, 'two addresses fill the bound, then all the rest share one window');
    p.peer = '203.0.113.1';
    assert.equal((await p.attempt()).allowed, false, 'the first address is still counted');
    p.peer = '2001:db8:0:ffff::1';
    assert.equal((await p.attempt()).allowed, false, 'and so is the spray, however fresh the address');
    // Nobody else is shut out: another network counts in a window of its own.
    for (const peer of ['198.51.100.9', '2001:db8:7:1::1']) {
      p.peer = peer;
      assert.equal((await p.attempt()).allowed, true, peer);
    }
    // Windows end, and with them the pressure.
    p.now += AUTH_WINDOW_MS;
    p.peer = '2001:db8:0:ffff::1';
    assert.equal((await p.attempt()).allowed, true);
  });

  it('falls back to wider networks, and to one window per route only when those are full too', async () => {
    const p = probe('', 2);
    // Two addresses fill the finest level, two /24s the next, two /16s the widest.
    for (const peer of ['203.0.113.1', '203.0.113.2', '198.51.100.1', '198.51.101.1', '192.0.2.1', '192.1.2.1']) {
      p.peer = peer;
      assert.equal((await p.attempt()).allowed, true, peer);
    }
    // Every level is full: the rest share the route's one window.
    let admitted = 0;
    for (let index = 0; index < 3 * AUTH_ATTEMPTS_PER_WINDOW; index += 1) {
      p.peer = `10${index % 9}.${index}.0.1`;
      if ((await p.attempt()).allowed) admitted += 1;
    }
    assert.equal(admitted, AUTH_ATTEMPTS_PER_WINDOW);
    // An address the finest level already knows keeps its own window.
    p.peer = '203.0.113.1';
    assert.equal((await p.attempt()).allowed, true);
  });

  it('keeps an unrelated client admitted after a spray fills the default bound from one prefix', () => {
    let peer = '';
    const limiter = createAuthLimiter({ trusted: parseTrustedProxies(''), now: () => 1_000_000, peer: () => peer });
    const request = { req: { header: () => undefined } } as unknown as Context;
    for (let index = 0; index < MAX_AUTH_BUCKETS + 10; index += 1) {
      peer = `2001:db8:1:${(index + 1).toString(16)}::1`;
      limiter.admit(request, '/auth/v1/session');
    }
    peer = '2001:db8:1:ffff::1';
    assert.equal(limiter.admit(request, '/auth/v1/session').allowed, false, 'the spray\'s own /48 is spent');
    peer = '203.0.113.7';
    assert.equal(limiter.admit(request, '/auth/v1/session').allowed, true, 'an unrelated IPv4 client is not');
    peer = '2001:db8:2:1::1';
    assert.equal(limiter.admit(request, '/auth/v1/session').allowed, true, 'nor is the next /48');
  });

  it('reads X-Forwarded-For only from a trusted proxy', async () => {
    const p = probe('10.0.0.0/8');
    p.peer = '10.0.0.2';
    for (let index = 0; index < AUTH_ATTEMPTS_PER_WINDOW; index += 1) assert.equal((await p.attempt('/auth/v1/session', { 'x-forwarded-for': '198.51.100.1' })).allowed, true);
    assert.equal((await p.attempt('/auth/v1/session', { 'x-forwarded-for': '198.51.100.1' })).allowed, false);
    assert.equal((await p.attempt('/auth/v1/session', { 'x-forwarded-for': '198.51.100.2' })).allowed, true, 'each client behind the proxy has its own window');
    // A client that is not a proxy cannot pick its bucket.
    p.peer = '203.0.113.9';
    for (let index = 0; index < AUTH_ATTEMPTS_PER_WINDOW; index += 1) await p.attempt('/auth/v1/session', { 'x-forwarded-for': `198.51.100.${100 + index}` });
    assert.equal((await p.attempt('/auth/v1/session', { 'x-forwarded-for': '198.51.100.200' })).allowed, false);
  });
});

describe('auth limiter: throttle-single-proxy-peer', () => {
  it('turns the address tier off, once warned, when every client arrives from one private peer', async () => {
    const p = probe();
    // docker-proxy: every client is the bridge gateway.
    p.peer = '172.17.0.1';
    for (let index = 0; index < 3 * AUTH_ATTEMPTS_PER_WINDOW; index += 1) assert.deepEqual(await p.attempt(), { allowed: true, tier: 'off' });
    p.peer = '::ffff:127.0.0.1';
    assert.deepEqual(await p.attempt(), { allowed: true, tier: 'off' });
    assert.equal(p.warnings.length, 1);
    assert.match(p.warnings[0]!, /TOKEDEX_TRUSTED_PROXIES is unset/);
  });

  it('keeps the tier on behind a trusted proxy, and has nothing to count without a peer', async () => {
    const p = probe('172.17.0.1');
    p.peer = '172.17.0.1';
    for (let index = 0; index < AUTH_ATTEMPTS_PER_WINDOW; index += 1) await p.attempt('/auth/v1/session', { 'x-forwarded-for': '198.51.100.1' });
    assert.equal((await p.attempt('/auth/v1/session', { 'x-forwarded-for': '198.51.100.1' })).allowed, false);
    const none = probe();
    assert.deepEqual(await none.attempt(), { allowed: true, tier: 'off' });
    assert.deepEqual(none.warnings, [], 'an in-process request with no socket is not a proxy');
  });
});
