// The sign-in throttle as a unit: progressive delay per (client, subject),
// counted before the hash so a burst gets no more than a slow guesser, the
// address tier and when it must switch itself off, IPv6 buckets, what one
// address may have in flight, the flat delay a spray across addresses still
// pays, and the known-device cookie that keeps a stranger at a shared address
// from slowing the owner.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { Hono, type Context } from 'hono';
import { createInMemoryAccessStore } from '@tokedex/ports';
import { AccessApiError } from '../contract/index.js';
import { parseTrustedProxies } from './client-address.js';
import {
  ADDRESS_ATTEMPTS,
  IN_FLIGHT_PER_BUCKET,
  KNOWN_DEVICE_TTL_MS,
  PAIR_FREE_FAILURES,
  PAIR_MAX_DELAY_MS,
  SUBJECT_DELAY_MS,
  SUBJECT_FAILURE_THRESHOLD,
  createSignInThrottle,
  throttleKey,
  type Admission,
  type SignInThrottle,
} from './throttle.js';

const ROUTE = '/auth/v1/password/login';

/** Run `work` inside a real request from `peer`. */
async function from<T>(peer: string, work: (c: Context) => Promise<T>, headers: Record<string, string> = {}): Promise<T> {
  const app = new Hono<{ Bindings: { incoming: { socket: { remoteAddress: string } } } }>();
  let result: { value: T } | { error: unknown } | undefined;
  app.post('/', async (c) => {
    try {
      result = { value: await work(c) };
    } catch (error) {
      result = { error };
    }
    return c.body(null, 204);
  });
  await app.request('http://gateway.test/', { method: 'POST', headers }, { incoming: { socket: { remoteAddress: peer } } });
  if (result === undefined) throw new Error('the request never ran');
  if ('error' in result) throw result.error;
  return result.value;
}

function setup(options: { readonly trusted?: string } = {}) {
  const clock = { now: Date.UTC(2026, 8, 29, 12) };
  const slept: number[] = [];
  const warnings: string[] = [];
  const throttle: SignInThrottle = createSignInThrottle({
    ephemeral: createInMemoryAccessStore({ now: () => clock.now }).ephemeral,
    key: throttleKey('a'.repeat(64)),
    trusted: parseTrustedProxies(options.trusted),
    now: () => clock.now,
    sleep: async (ms) => {
      slept.push(ms);
    },
    warn: (message) => warnings.push(message),
  });
  return { clock, slept, warnings, throttle };
}

async function retryAfter(promise: Promise<unknown>): Promise<number | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    assert.ok(error instanceof AccessApiError && error.code === 'too_many_attempts', String(error));
    return error.details.extra?.['retryAfterSeconds'] as number;
  }
}

function admit(throttle: SignInThrottle, peer: string, subject: string, headers: Record<string, string> = {}): Promise<Admission> {
  return from(peer, (c) => throttle.admit(c, subject, ROUTE), headers);
}

/** One whole attempt from `peer`: admitted, then failed or succeeded, as a route does. */
async function attempt(throttle: SignInThrottle, peer: string, subject: string, outcome: 'fail' | 'ok', headers: Record<string, string> = {}): Promise<{ readonly distributed: boolean }> {
  const admission = await admit(throttle, peer, subject, headers);
  if (outcome === 'ok') {
    await from(peer, (c) => throttle.succeeded(c, subject, admission), headers);
    return { distributed: false };
  }
  return from(peer, (c) => throttle.failed(c, subject, admission), headers);
}

/** The `Cookie` header a browser sends back for a `Set-Cookie` value. */
function cookieOf(setCookie: string): Record<string, string> {
  return { cookie: setCookie.split(';')[0]! };
}

describe('the sign-in throttle', () => {
  it('delays progressively from the third attempt, caps the delay, and clears on success', async () => {
    const { clock, throttle } = setup();
    const peer = '203.0.113.5';
    for (let failure = 1; failure <= PAIR_FREE_FAILURES + 1; failure += 1) await attempt(throttle, peer, 'mo@example.test', 'fail');
    assert.equal(await retryAfter(admit(throttle, peer, 'mo@example.test')), 1);
    clock.now += 1_000;
    await attempt(throttle, peer, 'mo@example.test', 'fail');
    assert.equal(await retryAfter(admit(throttle, peer, 'mo@example.test')), 2);
    // Many failures later the wait stops growing: never a lockout.
    for (let failure = 0; failure < 10; failure += 1) {
      clock.now += PAIR_MAX_DELAY_MS;
      await attempt(throttle, peer, 'mo@example.test', 'fail');
    }
    assert.equal(await retryAfter(admit(throttle, peer, 'mo@example.test')), PAIR_MAX_DELAY_MS / 1000);
    clock.now += PAIR_MAX_DELAY_MS;
    await attempt(throttle, peer, 'mo@example.test', 'ok');
    await attempt(throttle, peer, 'mo@example.test', 'fail');
    await admit(throttle, peer, 'mo@example.test');
  });



  it('throttle-single-proxy-peer: behind an untrusted proxy the address tier switches itself off', async () => {
    const { throttle, warnings } = setup();
    // Every client arrives from docker-proxy's address: one bucket would shut everyone out.
    for (let index = 0; index < ADDRESS_ATTEMPTS + 5; index += 1) await attempt(throttle, '172.17.0.1', `user${index}@example.test`, 'fail');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /TOKEDEX_TRUSTED_PROXIES/);
  });

  it('counts per client address once the proxy is trusted', async () => {
    const { throttle } = setup({ trusted: '172.17.0.1' });
    for (let index = 0; index < ADDRESS_ATTEMPTS; index += 1) {
      await attempt(throttle, '172.17.0.1', `user${index}@example.test`, 'fail', { 'x-forwarded-for': '198.51.100.7' });
    }
    assert.notEqual(await retryAfter(admit(throttle, '172.17.0.1', 'late@example.test', { 'x-forwarded-for': '198.51.100.7' })), undefined);
    await admit(throttle, '172.17.0.1', 'late@example.test', { 'x-forwarded-for': '198.51.100.8' });
  });

  it('adds a flat delay, never a refusal, once one account is sprayed from many addresses', async () => {
    const { throttle, slept } = setup();
    let distributed = 0;
    for (let index = 0; index <= SUBJECT_FAILURE_THRESHOLD; index += 1) {
      const result = await attempt(throttle, `198.51.100.${index + 1}`, 'owner@example.test', 'fail');
      if (result.distributed) distributed += 1;
    }
    assert.equal(distributed, 1, 'the spray is reported once');
    slept.length = 0;
    await admit(throttle, '192.0.2.200', 'owner@example.test');
    assert.deepEqual(slept, [SUBJECT_DELAY_MS]);
  });

  it('pair-reserved-before-the-hash: a burst of concurrent guesses gets the free tries a slow one does, and no more', async () => {
    const { throttle } = setup();
    const burst = await Promise.allSettled(Array.from({ length: 30 }, () => admit(throttle, '198.51.100.9', 'owner@example.test')));
    assert.equal(burst.filter((result) => result.status === 'fulfilled').length, PAIR_FREE_FAILURES + 1, 'every other guess was refused before its hash');
    for (const result of burst) {
      if (result.status === 'rejected') assert.ok(result.reason instanceof AccessApiError && result.reason.code === 'too_many_attempts');
    }
  });

  it('known-device-escapes-a-shared-peer: a stranger at the same address never slows the owner\'s known browser', async () => {
    const { clock, throttle } = setup();
    const peer = '172.17.0.1';
    const known = cookieOf(await from(peer, (c) => Promise.resolve(throttle.knownDeviceCookie(c, 'owner@example.test'))));
    // The stranger keeps the address pair waiting, round after round.
    for (let round = 0; round < 5; round += 1) {
      clock.now += PAIR_MAX_DELAY_MS;
      await attempt(throttle, peer, 'owner@example.test', 'fail');
    }
    assert.notEqual(await retryAfter(admit(throttle, peer, 'owner@example.test')), undefined, 'a browser without the cookie waits');
    const admitted = await admit(throttle, peer, 'owner@example.test', known);
    assert.equal(admitted.lane, 'known', 'the owner\'s browser is admitted, into the priority lane');
    await from(peer, (c) => throttle.succeeded(c, 'owner@example.test', admitted), known);
    // Its own mistakes slow only it; a cookie for someone else, or one tampered with, is no escape.
    for (let failure = 0; failure <= PAIR_FREE_FAILURES; failure += 1) await attempt(throttle, peer, 'owner@example.test', 'fail', known);
    assert.notEqual(await retryAfter(admit(throttle, peer, 'owner@example.test', known)), undefined);
    const other = cookieOf(await from(peer, (c) => Promise.resolve(throttle.knownDeviceCookie(c, 'stranger@example.test'))));
    assert.notEqual(await retryAfter(admit(throttle, peer, 'owner@example.test', other)), undefined);
    const tampered = { cookie: `${known['cookie']!.slice(0, -2)}xx` };
    assert.notEqual(await retryAfter(admit(throttle, peer, 'owner@example.test', tampered)), undefined);
    clock.now += KNOWN_DEVICE_TTL_MS + PAIR_MAX_DELAY_MS;
    await attempt(throttle, peer, 'owner@example.test', 'fail');
    const expired = await admit(throttle, peer, 'owner@example.test', known).catch(() => undefined);
    assert.notEqual(expired?.lane, 'known', 'an expired cookie is none');
  });

  it('holds what one address has in flight, and lets the rest through as attempts end', async () => {
    const { throttle } = setup();
    const peer = '203.0.113.77';
    const held: Admission[] = [];
    for (let index = 0; index < IN_FLIGHT_PER_BUCKET; index += 1) held.push(await admit(throttle, peer, `user${index}@example.test`));
    assert.equal(await retryAfter(admit(throttle, peer, 'one-more@example.test')), 1);
    assert.ok(held.every((admission) => admission.lane === 'unknown'));
    held[0]!.release();
    held[0]!.release();
    assert.equal((await admit(throttle, peer, 'one-more@example.test')).lane, 'unknown');
    assert.equal(await retryAfter(admit(throttle, peer, 'and-another@example.test')), 1, 'a second release of one attempt frees nothing more');
    await admit(throttle, '203.0.113.78', 'another-address@example.test');
  });
});
