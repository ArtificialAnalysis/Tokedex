import { describe, it, vi } from 'vitest';
import type { TestContext } from 'vitest';
import assert from 'node:assert/strict';

import type { RouterErrorData } from '@tokedex/core';

import { createInMemoryHealthStateStore, type HealthStateStore, type ReplicaKeyCooldown } from './health-state.js';
import { KEY_COOLDOWN_POLICY } from './key-cooldown-policy.js';
import { createHealthTracker, type HealthTracker, type KeyAttempt, type KeyPick } from './tracker.js';

const { refusalStepMs: STEP, refusalStepFactor: FACTOR, refusalStepCapMs: STEP_CAP, retryAfterCapMs: RETRY_CAP } = KEY_COOLDOWN_POLICY;

/** The cooldown a refusal sets after `doublings` refused trials in a row, from the rule: the step, multiplied each time, never above the cap. */
const stepAfter = (doublings: number): number => Math.min(STEP * FACTOR ** doublings, STEP_CAP);

const START = 1_000_000;
function fakeClock() {
  let at = START;
  return { now: () => at, advance: (ms: number) => { at += ms; } };
}

// Invented ids, built the way a caller builds them: the key and its generation are part of each.
function pickOf(options: { key?: string; deployment?: string; generation?: number; claims?: boolean } = {}): KeyPick {
  const { key = 'key-1', deployment = 'deployment-a', generation = 0, claims = true } = options;
  return {
    slot: JSON.stringify(['key', 'slot-1', key, generation]),
    route: JSON.stringify(['key', deployment, key, generation]),
    claims,
  };
}

type ProviderFailure = Extract<RouterErrorData, { kind: 'Provider' }>;
const provider = { kind: 'Provider' as const, provider: 'fixture', model: 'm', message: 'fixture' };
const INVALID: ProviderFailure = { ...provider, subkind: 'Authentication', statusCode: 401 };
const EXHAUSTED: ProviderFailure = { ...provider, subkind: 'BadRequest', statusCode: 402 };
const REFUSED: ProviderFailure = { ...provider, subkind: 'PermissionDenied', statusCode: 403 };
const SERVER_ERROR: ProviderFailure = { ...provider, subkind: 'ServerError', statusCode: 500 };
const ABORT: RouterErrorData = { kind: 'Network', subkind: 'Abort', provider: 'fixture', model: 'm', message: 'fixture' };
const rateLimit = (retryAfterMs?: number): ProviderFailure => ({ ...provider, subkind: 'RateLimit', statusCode: 429, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });

const cooling = (tracker: HealthTracker, id: string): boolean => tracker.snapshot().get(id)?.cooledDown === true;
const cooledUntil = (tracker: HealthTracker, id: string): number | undefined => tracker.snapshot().get(id)?.cooledDownUntil;
const trialHeld = (tracker: HealthTracker, id: string): boolean => tracker.snapshot().get(id)?.trialHeld === true;

/** Picks the key and returns the attempt's report function; the pick must not be refused. */
function attempt(tracker: HealthTracker, pick: KeyPick): KeyAttempt {
  const report = tracker.attemptKey(pick);
  assert.ok(report !== undefined, 'the pick was refused');
  return report;
}
const fail = (tracker: HealthTracker, pick: KeyPick, error: RouterErrorData): void => attempt(tracker, pick)({ error });

describe('provider key health: cooldown scopes', () => {
  it('a permission refusal cools the key on that deployment only, at once, for the first step', () => {
    const clock = fakeClock();
    const tracker = createHealthTracker({ now: clock.now });
    const here = pickOf();
    const elsewhere = pickOf({ deployment: 'deployment-b' });
    fail(tracker, here, REFUSED);
    assert.equal(cooling(tracker, here.route), true);
    assert.equal(cooledUntil(tracker, here.route), START + STEP);
    assert.equal(cooling(tracker, here.slot), false, 'the key is not cooled across its slot');
    assert.equal(cooling(tracker, elsewhere.route), false, 'nor on the slot\'s other deployment');
    assert.equal(tracker.snapshot().get(here.slot), undefined);
    clock.advance(STEP - 1);
    assert.equal(cooling(tracker, here.route), true);
    clock.advance(1);
    assert.equal(cooling(tracker, here.route), false, 'the cooldown ends at its exact boundary');
  });

  it('an authentication failure, an account refusal and the credential-fault marker each cool the key across its slot', () => {
    const marked: RouterErrorData = { ...REFUSED, credentialFault: true };
    for (const [name, error] of [['authentication', INVALID], ['account', EXHAUSTED], ['marker', marked]] as const) {
      const clock = fakeClock();
      const tracker = createHealthTracker({ now: clock.now });
      const here = pickOf();
      const elsewhere = pickOf({ deployment: 'deployment-b' });
      fail(tracker, here, error);
      assert.equal(here.slot, elsewhere.slot, 'one key has one slot identity on every deployment');
      assert.equal(cooling(tracker, elsewhere.slot), true, name);
      assert.equal(cooledUntil(tracker, elsewhere.slot), START + STEP, name);
      assert.equal(cooling(tracker, here.route), false, `${name}: no cooldown is recorded for the one deployment`);
      assert.equal(cooling(tracker, pickOf({ key: 'key-2' }).slot), false, `${name}: another key of the slot is untouched`);
    }
  });

  it('a retry-after cools the key on that deployment for the provider\'s time, capped, and reads no step', () => {
    const clock = fakeClock();
    const tracker = createHealthTracker({ now: clock.now });
    const short = pickOf({ key: 'key-short' });
    const long = pickOf({ key: 'key-long' });
    fail(tracker, short, rateLimit(RETRY_CAP - 1));
    fail(tracker, long, rateLimit(RETRY_CAP + 1));
    assert.equal(cooledUntil(tracker, short.route), START + RETRY_CAP - 1, 'the provider\'s own time below the cap');
    assert.equal(cooledUntil(tracker, long.route), START + RETRY_CAP, 'the cap above it');
    assert.equal(cooling(tracker, short.route) && cooling(tracker, long.route), true);
    assert.equal(cooling(tracker, short.slot), false, 'a rate limit never cools the key across its slot');
    assert.notEqual(RETRY_CAP - 1, STEP, 'the fixture tells the provider\'s time from the step');
  });

  it('a rate limit without a retry-after sets no key cooldown', () => {
    for (const error of [rateLimit(), rateLimit(0), rateLimit(-1)]) {
      const tracker = createHealthTracker({ now: fakeClock().now });
      const pick = pickOf();
      for (let n = 0; n < 5; n += 1) fail(tracker, pick, error);
      assert.equal(tracker.snapshot().get(pick.route), undefined, `${JSON.stringify(error)}: no key cooldown on the deployment`);
      assert.equal(tracker.snapshot().get(pick.slot), undefined, `${JSON.stringify(error)}: no key cooldown across the slot`);
    }
  });

  it('a malformed authentication failure or rate limit cools nothing, counts nothing and leaves a trial undecided', () => {
    const clock = fakeClock();
    const tracker = createHealthTracker({ now: clock.now });
    const pick = pickOf();
    const malformed: readonly RouterErrorData[] = [
      { ...INVALID, invalidResponse: true },
      { ...rateLimit(RETRY_CAP), invalidResponse: true },
      { ...rateLimit(), invalidResponse: true },
      { ...REFUSED, credentialFault: true, invalidResponse: true },
    ];
    for (const error of malformed) fail(tracker, pick, error);
    for (const id of [pick.slot, pick.route]) assert.equal(tracker.snapshot().get(id), undefined);
    // As the trial holder's outcome it neither decides the trial nor counts as a rate limit met.
    fail(tracker, pick, REFUSED);
    clock.advance(STEP);
    for (const error of malformed) {
      fail(tracker, pick, error);
      assert.equal(trialHeld(tracker, pick.route), false, 'the claim was released');
      assert.equal(cooledUntil(tracker, pick.route), START + STEP, 'the ended cooldown still awaits its trial');
    }
    fail(tracker, pick, REFUSED);
    assert.equal(cooledUntil(tracker, pick.route), clock.now() + stepAfter(1), 'a malformed rate limit did not hold back the doubling');
  });
});

describe('provider key health: the recovery trial', () => {
  it('after a cooldown ends, of several picks exactly one claims the trial, and reading health never claims it', () => {
    const clock = fakeClock();
    const tracker = createHealthTracker({ now: clock.now });
    const pick = pickOf();
    fail(tracker, pick, REFUSED);
    assert.equal(typeof tracker.attemptKey({ ...pick, claims: false }), 'function', 'while it cools there is no trial to hold');
    clock.advance(STEP);
    for (let read = 0; read < 3; read += 1) {
      assert.equal(cooling(tracker, pick.route), false);
      assert.equal(trialHeld(tracker, pick.route), false);
    }
    const picks = [tracker.attemptKey(pick), tracker.attemptKey(pick), tracker.attemptKey(pick)];
    assert.deepEqual(picks.map((report) => typeof report), ['function', 'undefined', 'undefined']);
    assert.equal(trialHeld(tracker, pick.route), true);
    assert.equal(cooling(tracker, pick.route), true, 'a key whose trial is held reads as cooling');
    assert.equal(cooledUntil(tracker, pick.route), START + STEP, 'the claim is not a cooldown expiry');
  });

  it('a trial of the key across its slot is held on every deployment of the slot, and a pick that awaits two trials takes both or none', () => {
    const clock = fakeClock();
    const tracker = createHealthTracker({ now: clock.now });
    const here = pickOf();
    const elsewhere = pickOf({ deployment: 'deployment-b' });
    // Two requests sent together: one is refused authentication, the other permission on the other deployment.
    const early = attempt(tracker, elsewhere);
    fail(tracker, here, INVALID);
    early({ error: REFUSED });
    assert.equal(cooledUntil(tracker, here.slot), START + STEP);
    assert.equal(cooledUntil(tracker, elsewhere.route), START + STEP);
    clock.advance(STEP);
    const trial = attempt(tracker, here);
    assert.equal(trialHeld(tracker, here.slot), true);
    assert.equal(tracker.attemptKey(elsewhere), undefined, 'the slot trial is held, so the same key is refused on the other deployment');
    assert.equal(trialHeld(tracker, elsewhere.route), false, 'a refused pick claims nothing, not even the trial that was free');
    trial();
    const both = attempt(tracker, elsewhere);
    assert.equal(trialHeld(tracker, elsewhere.slot) && trialHeld(tracker, elsewhere.route), true);
    assert.equal(tracker.attemptKey(here), undefined);
    both({ ok: true });
    assert.equal(typeof tracker.attemptKey(here), 'function');
  });

  it('releases the claim on success and settles the scope', () => {
    const clock = fakeClock();
    const tracker = createHealthTracker({ now: clock.now });
    const pick = pickOf();
    fail(tracker, pick, REFUSED);
    clock.advance(STEP);
    attempt(tracker, pick)({ ok: true });
    assert.deepEqual(tracker.snapshot().get(pick.route), { cooledDown: false }, 'no cooldown, no expiry and no trial remain');
    const next = [tracker.attemptKey(pick), tracker.attemptKey(pick)];
    assert.deepEqual(next.map((report) => typeof report), ['function', 'function'], 'a settled key has no trial to refuse a pick for');
  });

  it('releases the claim on a failure of its own scope, which cools the scope again', () => {
    const clock = fakeClock();
    const tracker = createHealthTracker({ now: clock.now });
    const pick = pickOf();
    fail(tracker, pick, REFUSED);
    clock.advance(STEP);
    fail(tracker, pick, REFUSED);
    assert.equal(trialHeld(tracker, pick.route), false);
    assert.equal(cooling(tracker, pick.route), true);
    clock.advance(stepAfter(1));
    assert.equal(typeof tracker.attemptKey(pick), 'function', 'the next cooldown ends in a trial again');
    assert.equal(tracker.attemptKey(pick), undefined);
  });

  it('releases the claim undecided on a failure that is not about the key, on an abort, and when the attempt ends with nothing to report', () => {
    const outcomes: readonly (readonly [string, Parameters<KeyAttempt>[0]])[] = [
      ['server error', { error: SERVER_ERROR }],
      ['timeout', { error: { kind: 'Network', subkind: 'Timeout', provider: 'fixture', model: 'm', message: 'fixture' } }],
      ['abort', { error: ABORT }],
      ['caller error', { error: { ...provider, subkind: 'BadRequest', statusCode: 400 } }],
      ['nothing to report', undefined],
    ];
    for (const [name, outcome] of outcomes) {
      const clock = fakeClock();
      const tracker = createHealthTracker({ now: clock.now });
      const pick = pickOf();
      fail(tracker, pick, REFUSED);
      clock.advance(STEP);
      const trial = attempt(tracker, pick);
      assert.equal(tracker.attemptKey(pick), undefined, name);
      trial(outcome);
      assert.equal(trialHeld(tracker, pick.route), false, `${name}: released`);
      assert.equal(cooling(tracker, pick.route), false, `${name}: no cooldown was set`);
      assert.equal(cooledUntil(tracker, pick.route), START + STEP, `${name}: the ended cooldown is unchanged`);
      // The next pick is the trial: it claims, and its refusal doubles the step because nothing decided the trial before it.
      const next = attempt(tracker, pick);
      assert.equal(tracker.attemptKey(pick), undefined, `${name}: the next pick is the trial`);
      next({ error: REFUSED });
      assert.equal(cooledUntil(tracker, pick.route), clock.now() + stepAfter(1), name);
    }
  });

  it('a pinned request or a count on a key that awaits its trial takes no claim', () => {
    const clock = fakeClock();
    const tracker = createHealthTracker({ now: clock.now });
    const pick = pickOf();
    const unclaiming = { ...pick, claims: false };
    fail(tracker, pick, INVALID);
    clock.advance(STEP);
    const pinned = attempt(tracker, unclaiming);
    assert.equal(trialHeld(tracker, pick.slot), false);
    const trial = attempt(tracker, pick);
    assert.equal(trialHeld(tracker, pick.slot), true, 'the next claiming pick is still the trial');
    assert.equal(tracker.attemptKey(pick), undefined);
    pinned();
    assert.equal(trialHeld(tracker, pick.slot), true, 'an attempt that holds nothing releases nothing');
    trial();
  });

  it('a pinned request or a count is never refused by a held trial', () => {
    const clock = fakeClock();
    const tracker = createHealthTracker({ now: clock.now });
    const pick = pickOf();
    fail(tracker, pick, INVALID);
    fail(tracker, pickOf({ deployment: 'deployment-b' }), SERVER_ERROR);
    clock.advance(STEP);
    const trial = attempt(tracker, pick);
    assert.equal(tracker.attemptKey(pick), undefined, 'a claiming pick is refused');
    for (let n = 0; n < 3; n += 1) assert.equal(typeof tracker.attemptKey({ ...pick, claims: false }), 'function');
    trial();
  });

  it('while a scope cools or awaits its trial, only the trial\'s outcome changes it; on a fresh scope any attempt\'s refusal cools', () => {
    const clock = fakeClock();
    const tracker = createHealthTracker({ now: clock.now });
    const pick = pickOf();
    const unclaiming = { ...pick, claims: false };
    const inFlight = attempt(tracker, pick);
    attempt(tracker, unclaiming)({ error: REFUSED });
    assert.equal(cooledUntil(tracker, pick.route), START + STEP, 'a pinned request\'s or a count\'s refusal cools a fresh scope');
    const others: readonly Parameters<KeyAttempt>[0][] = [{ ok: true }, { error: REFUSED }, { error: rateLimit(RETRY_CAP) }, { error: INVALID }];
    // Cooling, then ended and awaiting its trial: the same holds in both.
    for (const elapsed of [1, STEP]) {
      clock.advance(elapsed);
      for (const outcome of others.slice(0, 3)) {
        attempt(tracker, unclaiming)(outcome);
        assert.equal(cooledUntil(tracker, pick.route), START + STEP, `a pinned or count outcome ${JSON.stringify(outcome)} changed the cooled scope`);
      }
    }
    // A request already in flight when the scope cooled is not its trial either.
    inFlight({ error: REFUSED });
    assert.equal(cooledUntil(tracker, pick.route), START + STEP);
    assert.equal(cooling(tracker, pick.route), false);
    // A failure of the other scope is still recorded there.
    attempt(tracker, unclaiming)(others[3]);
    assert.equal(cooledUntil(tracker, pick.slot), clock.now() + STEP);
    // The step was neither reset nor doubled meanwhile: the trial's refusal doubles it exactly once.
    clock.advance(STEP);
    fail(tracker, pick, REFUSED);
    assert.equal(cooledUntil(tracker, pick.route), clock.now() + stepAfter(1));
  });

  it('a success decides every trial the attempt holds and leaves the key\'s other cooldown running', () => {
    const clock = fakeClock();
    const tracker = createHealthTracker({ now: clock.now });
    const pick = pickOf();
    // Two requests sent before either failed: one is refused permission, the other authentication.
    const first = attempt(tracker, pick);
    const second = attempt(tracker, pick);
    first({ error: REFUSED });
    second({ error: INVALID });
    assert.equal(cooledUntil(tracker, pick.route), START + STEP);
    assert.equal(cooledUntil(tracker, pick.slot), START + STEP);
    clock.advance(STEP);
    const trial = attempt(tracker, pick);
    assert.equal(trialHeld(tracker, pick.slot) && trialHeld(tracker, pick.route), true, 'it claims both trials');
    trial({ ok: true });
    assert.deepEqual(tracker.snapshot().get(pick.slot), { cooledDown: false });
    assert.deepEqual(tracker.snapshot().get(pick.route), { cooledDown: false });

    // The same, with the permission refusal a moment later, so that cooldown still runs when the other ends.
    const early = attempt(tracker, pick);
    const late = attempt(tracker, pick);
    const cooledAt = clock.now();
    early({ error: INVALID });
    clock.advance(1);
    late({ error: REFUSED });
    clock.advance(STEP - 1);
    const slotTrial = attempt(tracker, pick);
    assert.equal(trialHeld(tracker, pick.slot), true);
    assert.equal(trialHeld(tracker, pick.route), false, 'a cooldown that still runs has no trial to claim');
    slotTrial({ ok: true });
    assert.deepEqual(tracker.snapshot().get(pick.slot), { cooledDown: false });
    assert.deepEqual(tracker.snapshot().get(pick.route), { cooledDown: true, cooledDownUntil: cooledAt + 1 + STEP }, 'the cooldown on the deployment keeps running');
  });

  it('a failure of the key\'s other scope is recorded there and leaves this trial undecided', () => {
    const clock = fakeClock();
    const tracker = createHealthTracker({ now: clock.now });
    const pick = pickOf();
    fail(tracker, pick, REFUSED);
    clock.advance(STEP);
    fail(tracker, pick, INVALID);
    assert.equal(cooledUntil(tracker, pick.slot), clock.now() + STEP, 'the slot scope was fresh, so it cools for the first step');
    assert.equal(cooledUntil(tracker, pick.route), START + STEP, 'the route scope still awaits its trial');
    assert.equal(trialHeld(tracker, pick.route), false);
    clock.advance(STEP);
    const trial = attempt(tracker, pick);
    assert.equal(trialHeld(tracker, pick.slot) && trialHeld(tracker, pick.route), true);
    trial({ error: REFUSED });
    assert.equal(cooledUntil(tracker, pick.route), clock.now() + stepAfter(1), 'the route trial failed after a step-set cooldown');
    assert.equal(trialHeld(tracker, pick.slot), false, 'the slot trial was released undecided');
    assert.equal(cooledUntil(tracker, pick.slot), START + STEP + STEP);
  });
});

describe('provider key health: the doubling rule', () => {
  /** Refuses the key, then waits out the cooldown and has the next request, the trial, meet `error`. Returns the cooldown the last one set. */
  function sequence(scope: 'slot' | 'route', errors: readonly RouterErrorData[]): { readonly tracker: HealthTracker; readonly pick: KeyPick; readonly lengths: readonly (number | undefined)[]; readonly now: () => number } {
    const clock = fakeClock();
    const tracker = createHealthTracker({ now: clock.now });
    const pick = pickOf();
    const lengths: (number | undefined)[] = [];
    for (const error of errors) {
      // Wait until neither scope cools, so the next pick is the trial of every scope that has cooled.
      const wait = Math.max(cooledUntil(tracker, pick.slot) ?? 0, cooledUntil(tracker, pick.route) ?? 0) - clock.now();
      if (wait > 0) clock.advance(wait);
      fail(tracker, pick, error);
      const until = cooledUntil(tracker, pick[scope]);
      lengths.push(until !== undefined && until > clock.now() ? until - clock.now() : undefined);
    }
    return { tracker, pick, lengths, now: clock.now };
  }

  it('an authentication failure, a rate limit with a retry-after, an authentication failure: the second cooldown is not doubled', () => {
    assert.deepEqual(sequence('slot', [INVALID, rateLimit(RETRY_CAP), INVALID]).lengths, [STEP, undefined, STEP]);
    assert.deepEqual(sequence('slot', [EXHAUSTED, rateLimit(RETRY_CAP), EXHAUSTED]).lengths, [STEP, undefined, STEP]);
    assert.deepEqual(sequence('slot', [INVALID, INVALID]).lengths, [STEP, stepAfter(1)], 'without the rate limit it doubles');
  });

  it('a permission refusal, a rate limit with a retry-after, a permission refusal: the second cooldown is not doubled', () => {
    assert.deepEqual(sequence('route', [REFUSED, rateLimit(RETRY_CAP - 1), REFUSED]).lengths, [STEP, RETRY_CAP - 1, STEP]);
    assert.deepEqual(sequence('route', [REFUSED, REFUSED]).lengths, [STEP, stepAfter(1)], 'without the rate limit it doubles');
    // A cooldown the provider's time set was not set by the step, so the refused trial after it does not double either.
    assert.deepEqual(sequence('route', [rateLimit(RETRY_CAP), REFUSED, REFUSED]).lengths, [RETRY_CAP, STEP, stepAfter(1)]);
  });

  it('a retry-after that cools a key with no history, then a refused trial: the trial cools for the first step, and the trial after it for the doubled step', () => {
    const wait = RETRY_CAP / 5;
    assert.notEqual(wait, STEP, 'the fixture tells the provider\'s time from the step');
    assert.deepEqual(sequence('route', [rateLimit(wait), REFUSED, REFUSED]).lengths, [wait, STEP, stepAfter(1)]);
  });

  it('a rate limit without a retry-after holds back the next doubling only: refusal, rate limit, refusal, refusal doubles at the fourth', () => {
    assert.deepEqual(sequence('route', [REFUSED, rateLimit(), REFUSED, REFUSED]).lengths, [STEP, undefined, STEP, stepAfter(1)]);
    assert.deepEqual(sequence('slot', [INVALID, rateLimit(), INVALID, INVALID]).lengths, [STEP, undefined, STEP, stepAfter(1)]);
    assert.deepEqual(sequence('route', [REFUSED, rateLimit(RETRY_CAP), REFUSED, REFUSED]).lengths, [STEP, RETRY_CAP, STEP, stepAfter(1)]);
  });

  it('a rate limit keeps the step: refusal, refusal, rate limit, refusal cools for the doubled step, neither reset nor doubled again', () => {
    assert.deepEqual(sequence('route', [REFUSED, REFUSED, rateLimit(), REFUSED]).lengths, [STEP, stepAfter(1), undefined, stepAfter(1)]);
    assert.deepEqual(sequence('slot', [INVALID, INVALID, rateLimit(), INVALID]).lengths, [STEP, stepAfter(1), undefined, stepAfter(1)]);
    assert.deepEqual(sequence('slot', [INVALID, INVALID, rateLimit(RETRY_CAP), INVALID, INVALID]).lengths, [STEP, stepAfter(1), undefined, stepAfter(1), stepAfter(2)]);
    assert.notEqual(stepAfter(1), STEP, 'the fixture tells a kept step from a reset one');
    assert.notEqual(stepAfter(2), stepAfter(1), 'and from one doubled again');
  });

  it('only a rate limit met by the trial holder holds back the doubling: a pinned, count or late one is ignored', () => {
    for (const error of [rateLimit(), rateLimit(RETRY_CAP)]) {
      for (const sender of ['trial holder', 'pinned request or count', 'request sent before the cooldown'] as const) {
        const clock = fakeClock();
        const tracker = createHealthTracker({ now: clock.now });
        const pick = pickOf();
        const early = attempt(tracker, pick);
        fail(tracker, pick, REFUSED);
        clock.advance(STEP);
        if (sender === 'trial holder') fail(tracker, pick, error);
        else if (sender === 'pinned request or count') fail(tracker, { ...pick, claims: false }, error);
        else early({ error });
        const waited = (cooledUntil(tracker, pick.route) ?? 0) - clock.now();
        if (sender !== 'trial holder') assert.ok(waited <= 0, `${sender}: its retry-after set no cooldown on a scope that had cooled`);
        if (waited > 0) clock.advance(waited);
        fail(tracker, pick, REFUSED);
        const context = `${sender}, ${JSON.stringify(error)}`;
        assert.equal(cooledUntil(tracker, pick.route), clock.now() + (sender === 'trial holder' ? STEP : stepAfter(1)), context);
      }
    }
  });

  it('a rate limit without a retry-after on the trial sets no cooldown, releases the claim, leaves the next pick as the trial and is not a success', () => {
    const clock = fakeClock();
    const tracker = createHealthTracker({ now: clock.now });
    const pick = pickOf();
    fail(tracker, pick, INVALID);
    clock.advance(STEP);
    fail(tracker, pick, INVALID);
    clock.advance(stepAfter(1));
    fail(tracker, pick, rateLimit());
    assert.equal(cooling(tracker, pick.slot), false, 'no cooldown');
    assert.equal(cooling(tracker, pick.route), false, 'no cooldown on the deployment either');
    assert.equal(trialHeld(tracker, pick.slot), false, 'the claim is released');
    assert.equal(cooledUntil(tracker, pick.slot), START + STEP + stepAfter(1), 'the ended cooldown is not cleared, as a success would clear it');
    // Not a success: the scope still awaits its trial, so an attempt that is not the trial cannot cool it.
    fail(tracker, { ...pick, claims: false }, INVALID);
    assert.equal(cooling(tracker, pick.slot), false);
    const trial = attempt(tracker, pick);
    assert.equal(tracker.attemptKey(pick), undefined, 'the next pick is the trial');
    trial({ error: INVALID });
    assert.equal(cooledUntil(tracker, pick.slot), clock.now() + stepAfter(1), 'the step was neither reset nor doubled');
  });

  it('the step doubles on each refused trial up to the cap and stays there', () => {
    const doublingsToCap = Math.ceil(Math.log(STEP_CAP / STEP) / Math.log(FACTOR));
    assert.ok(doublingsToCap >= 1, 'the policy leaves room to double');
    const refusals = doublingsToCap + 3;
    for (const [scope, error] of [['route', REFUSED], ['slot', INVALID]] as const) {
      const { lengths } = sequence(scope, Array.from({ length: refusals }, () => error));
      assert.deepEqual(lengths, Array.from({ length: refusals }, (_unused, index) => stepAfter(index)));
      assert.equal(lengths.at(-1), STEP_CAP);
      assert.equal(lengths.at(-2), STEP_CAP);
    }
  });

  it('only a trial\'s success resets the step, to the first step', () => {
    const clock = fakeClock();
    const tracker = createHealthTracker({ now: clock.now });
    const pick = pickOf();
    fail(tracker, pick, REFUSED);
    clock.advance(STEP);
    fail(tracker, pick, REFUSED);
    clock.advance(stepAfter(1));
    attempt(tracker, pick)({ ok: true });
    fail(tracker, pick, REFUSED);
    assert.equal(cooledUntil(tracker, pick.route), clock.now() + STEP, 'the first step again');
    clock.advance(STEP);
    fail(tracker, pick, REFUSED);
    assert.equal(cooledUntil(tracker, pick.route), clock.now() + stepAfter(1), 'and it doubles from there');
  });

  it('a rate limit met before a trial succeeded holds back no doubling after it', () => {
    const clock = fakeClock();
    const tracker = createHealthTracker({ now: clock.now });
    const pick = pickOf();
    fail(tracker, pick, INVALID);
    clock.advance(STEP);
    fail(tracker, pick, rateLimit());
    attempt(tracker, pick)({ ok: true });
    fail(tracker, pick, INVALID);
    assert.equal(cooledUntil(tracker, pick.slot), clock.now() + STEP);
    clock.advance(STEP);
    fail(tracker, pick, INVALID);
    assert.equal(cooledUntil(tracker, pick.slot), clock.now() + stepAfter(1), 'no rate limit was met on a trial since this cooldown ended');
  });

  it('a stream that succeeds at its first chunk and is refused later cools for the first step every time', () => {
    const clock = fakeClock();
    const tracker = createHealthTracker({ now: clock.now });
    const pick = pickOf();
    fail(tracker, pick, INVALID);
    for (let round = 0; round < 3; round += 1) {
      clock.advance(STEP);
      const stream = attempt(tracker, pick);
      stream({ ok: true });
      assert.equal(cooling(tracker, pick.slot), false);
      stream({ error: INVALID });
      assert.equal(cooledUntil(tracker, pick.slot), clock.now() + STEP, `round ${round}`);
    }
  });
});

describe('provider key health: generations and memory', () => {
  it('a new generation starts with no state, and an attempt sent under the old one cannot cool it', () => {
    const clock = fakeClock();
    const tracker = createHealthTracker({ now: clock.now });
    const old = pickOf({ generation: 0 });
    const replaced = pickOf({ generation: 1 });
    const inFlight = attempt(tracker, old);
    fail(tracker, old, REFUSED);
    for (const id of [replaced.slot, replaced.route]) assert.equal(tracker.snapshot().get(id), undefined);
    assert.equal(typeof tracker.attemptKey(replaced), 'function');
    inFlight({ error: INVALID });
    assert.equal(cooling(tracker, old.slot), true, 'the old generation takes its own failure');
    assert.equal(cooling(tracker, replaced.slot), false);
    assert.equal(cooling(tracker, replaced.route), false);
    fail(tracker, replaced, REFUSED);
    assert.equal(cooledUntil(tracker, replaced.route), clock.now() + STEP, 'the new generation starts from the first step');
  });

  it('keeps 4096 key scopes by default and forgets the least recently written one above that', () => {
    const clock = fakeClock();
    const tracker = createHealthTracker({ now: clock.now });
    const picks = Array.from({ length: 4096 }, (_unused, index) => pickOf({ key: `key-${index}` }));
    for (const pick of picks) fail(tracker, pick, REFUSED);
    assert.equal(picks.filter((pick) => cooling(tracker, pick.route)).length, 4096, 'every one is retained');
    const overflow = pickOf({ key: 'key-overflow' });
    fail(tracker, overflow, REFUSED);
    assert.equal(tracker.snapshot().get(picks[0]!.route), undefined, 'the first written is forgotten');
    assert.equal(picks.slice(1).filter((pick) => cooling(tracker, pick.route)).length, 4095, 'and no other');
    assert.equal(cooling(tracker, overflow.route), true);
  });

  it('evicts by last write, not by first, and a key that was cooling when it was evicted is usable again at once', () => {
    const clock = fakeClock();
    const tracker = createHealthTracker({ now: clock.now, limits: { maxKeyScopes: 3 } });
    const [first, second, third, fourth] = ['key-1', 'key-2', 'key-3', 'key-4'].map((key) => pickOf({ key })) as [KeyPick, KeyPick, KeyPick, KeyPick];
    fail(tracker, first, REFUSED);
    clock.advance(STEP);
    fail(tracker, second, REFUSED);
    fail(tracker, third, REFUSED);
    // The first key's trial is refused: its state is now the most recently written.
    fail(tracker, first, REFUSED);
    const secondUntil = cooledUntil(tracker, second.route);
    assert.equal(secondUntil, clock.now() + STEP);
    clock.advance(1);
    fail(tracker, fourth, REFUSED);
    assert.ok(clock.now() < secondUntil, 'the second key\'s cooldown had not ended');
    assert.equal(tracker.snapshot().get(second.route), undefined, 'the least recently written state is forgotten');
    assert.equal(cooling(tracker, second.route), false, 'so the key is usable before its cooldown would have ended');
    assert.equal(typeof tracker.attemptKey(second), 'function');
    for (const kept of [first, third, fourth]) assert.equal(cooling(tracker, kept.route), true);
    assert.equal(cooledUntil(tracker, first.route), clock.now() - 1 + stepAfter(1), 'the first key kept its doubled step');
  });

  it('a claim whose state is forgotten while it is held is gone: the next pick is free, and the old attempt reports as on a key with no history', () => {
    const clock = fakeClock();
    const tracker = createHealthTracker({ now: clock.now, limits: { maxKeyScopes: 2 } });
    const [first, second, third] = ['key-1', 'key-2', 'key-3'].map((key) => pickOf({ key })) as [KeyPick, KeyPick, KeyPick];
    fail(tracker, first, REFUSED);
    clock.advance(STEP);
    const trial = attempt(tracker, first);
    assert.equal(tracker.attemptKey(first), undefined, 'the trial is held');
    // Two other keys cool, and the first key's state, written longest ago, is forgotten with its claim.
    fail(tracker, second, REFUSED);
    fail(tracker, third, REFUSED);
    assert.equal(tracker.snapshot().get(first.route), undefined);
    const next = attempt(tracker, first);
    assert.equal(trialHeld(tracker, first.route), false, 'the next pick is not refused and is no trial');
    // The old attempt's success has no trial left to settle.
    trial({ ok: true });
    assert.equal(tracker.snapshot().get(first.route), undefined);
    assert.deepEqual([second, third].map((pick) => cooling(tracker, pick.route)), [true, true]);
    // Its refusal cools the key as a first refusal does: the step-set cooldown it was the trial of is forgotten too.
    trial({ error: REFUSED });
    assert.equal(cooledUntil(tracker, first.route), clock.now() + stepAfter(0));
    // The later attempt claimed nothing, so its success ends no cooldown.
    next({ ok: true });
    assert.equal(cooling(tracker, first.route), true);
  });

  it('refuses a limit that is not a positive integer', () => {
    for (const maxKeyScopes of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => createHealthTracker({ limits: { maxKeyScopes } }), new RangeError('maxKeyScopes must be a positive integer'));
    }
  });
});

describe('provider key health: sharing between replicas', () => {
  const INTERVAL_MS = 250;

  /** Two replicas on one store, with the replication timer driven by hand. */
  function fleet(t: TestContext) {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    t.onTestFinished(() => { vi.useRealTimers(); });
    const clock = fakeClock();
    const calls: string[] = [];
    const published = new Map<string, Readonly<Record<string, ReplicaKeyCooldown>>>();
    const inner = createInMemoryHealthStateStore();
    const store: HealthStateStore = {
      publish: (replicaId, view, at) => { calls.push('publish'); published.set(replicaId, view); return inner.publish(replicaId, view, at); },
      fetch: (replicaId, at) => { calls.push('fetch'); return inner.fetch(replicaId, at); },
    };
    const replica = (replicaId: string): HealthTracker => createHealthTracker({
      now: clock.now, replication: { store, replicaId, intervalMs: INTERVAL_MS },
    });
    const a = replica('a');
    const b = replica('b');
    const sync = async (): Promise<void> => {
      // Twice, so each replica has read what the other published in this round.
      for (let round = 0; round < 2; round += 1) {
        vi.advanceTimersByTime(INTERVAL_MS);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    };
    return { clock, calls, published, a, b, sync, close: () => { a.close(); b.close(); } };
  }

  it('shares only a key cooldown\'s expiry, through publish and fetch alone', async (t) => {
    const { clock, calls, published, a, b, sync, close } = fleet(t);
    try {
      const pick = pickOf();
      fail(a, pick, REFUSED);
      fail(a, pick, INVALID);
      await sync();
      const expiry = { cooledDownUntil: START + STEP };
      assert.deepEqual(published.get('a'), { [pick.route]: expiry, [pick.slot]: expiry });
      assert.equal(cooling(b, pick.route), true, 'the other replica learned the cooldown');
      assert.equal(cooledUntil(b, pick.route), START + STEP);
      assert.equal(cooling(b, pick.slot), true);
      // A held trial and a doubled step change nothing in what is published but the expiry itself.
      clock.advance(STEP);
      await sync();
      const trial = attempt(a, pick);
      await sync();
      assert.deepEqual(published.get('a'), { [pick.route]: expiry, [pick.slot]: expiry }, 'the claim is not published');
      assert.equal(trialHeld(b, pick.route), false, 'and is not held on the other replica');
      assert.equal(typeof b.attemptKey(pick), 'function', 'which runs its own trial');
      trial({ error: REFUSED });
      await sync();
      const doubled = { cooledDownUntil: clock.now() + stepAfter(1) };
      assert.deepEqual(published.get('a'), { [pick.route]: doubled, [pick.slot]: expiry });
      assert.deepEqual([...new Set(calls)].sort(), ['fetch', 'publish']);
    } finally { close(); }
  });

  it('a replica that learned a cooldown runs its own trial when it ends and does not double for it', async (t) => {
    const { clock, a, b, sync, close } = fleet(t);
    try {
      const pick = pickOf();
      fail(a, pick, REFUSED);
      await sync();
      // Not its trial: the learner's own attempts change nothing while the learned cooldown runs.
      fail(b, { ...pick, claims: false }, REFUSED);
      assert.equal(cooledUntil(b, pick.route), START + STEP);
      clock.advance(STEP);
      await sync();
      assert.equal(cooling(b, pick.route), false);
      const learnerTrial = attempt(b, pick);
      assert.equal(b.attemptKey(pick), undefined, 'one trial on the learning replica');
      const ownerTrial = attempt(a, pick);
      learnerTrial({ error: REFUSED });
      ownerTrial({ error: REFUSED });
      assert.equal(a.snapshot().get(pick.route)?.cooledDownUntil, clock.now() + stepAfter(1), 'the replica whose step set the cooldown doubles');
      assert.equal(b.snapshot().get(pick.route)?.cooledDownUntil, clock.now() + STEP, 'the replica that learned it does not');
      await sync();
      assert.equal(cooledUntil(b, pick.route), clock.now() + stepAfter(1), 'the later of its own and the learned cooldown holds the key back');
    } finally { close(); }
  });

  it('where its own cooldown and a learned one overlap, the later one just ended, and on a tie it is its own', async (t) => {
    for (const ownerDelay of [0, 1]) {
      const { clock, a, b, sync, close } = fleet(t);
      try {
        const pick = pickOf();
        fail(b, pick, REFUSED);
        clock.advance(ownerDelay);
        fail(a, pick, REFUSED);
        await sync();
        assert.equal(cooledUntil(b, pick.route), START + ownerDelay + STEP);
        clock.advance(STEP);
        await sync();
        fail(b, pick, REFUSED);
        const expected = ownerDelay === 0 ? stepAfter(1) : STEP;
        assert.equal(b.snapshot().get(pick.route)?.cooledDownUntil, clock.now() + expected, ownerDelay === 0 ? 'a tie is its own, so it doubles' : 'the learned one ended last, so it does not');
      } finally { close(); vi.useRealTimers(); }
    }
  });

  it('a trial\'s success settles a learned cooldown on that replica, although the other replica still reports it', async (t) => {
    const { clock, a, b, sync, close } = fleet(t);
    try {
      const pick = pickOf();
      fail(a, pick, INVALID);
      await sync();
      clock.advance(STEP);
      await sync();
      attempt(b, pick)({ ok: true });
      await sync();
      assert.deepEqual(b.snapshot().get(pick.slot), { cooledDown: false });
      assert.equal(typeof b.attemptKey(pick), 'function');
      assert.equal(typeof b.attemptKey(pick), 'function', 'no trial is left to refuse a pick for');
      // Settled means fresh: an attempt that is no trial cools it again, from the first step.
      fail(b, { ...pick, claims: false }, INVALID);
      assert.equal(cooledUntil(b, pick.slot), clock.now() + STEP);
      assert.equal(cooledUntil(a, pick.slot), START + STEP, 'the other replica still awaits its own trial');
      assert.equal(trialHeld(a, pick.slot), false);
    } finally { close(); }
  });

  it('a held trial of a learned cooldown is the only thing that decides its scope, though the other replica stops reporting that cooldown', async (t) => {
    for (const decided of ['served', 'refused'] as const) {
      const { clock, a, b, sync, close } = fleet(t);
      try {
        const pick = pickOf();
        fail(a, pick, INVALID);
        await sync();
        clock.advance(STEP);
        await sync();
        const learnerTrial = attempt(b, pick);
        // The replica that cooled the key settles it with its own trial, and no longer reports the cooldown.
        attempt(a, pick)({ ok: true });
        await sync();
        clock.advance(1);
        const held = b.snapshot().get(pick.slot);
        assert.equal(held?.trialHeld, true);
        fail(b, { ...pick, claims: false }, INVALID);
        assert.deepEqual(b.snapshot().get(pick.slot), held, 'an attempt that is not the trial changes nothing');
        assert.equal(b.attemptKey(pick), undefined, 'a second pick that would claim is refused');
        assert.equal(trialHeld(b, pick.slot), true);
        clock.advance(1);
        if (decided === 'served') {
          learnerTrial({ ok: true });
          assert.deepEqual(b.snapshot().get(pick.slot), { cooledDown: false });
          assert.equal(typeof b.attemptKey(pick), 'function');
        } else {
          learnerTrial({ error: INVALID });
          assert.equal(cooledUntil(b, pick.slot), clock.now() + STEP, 'the trial cools it, for the first step');
          assert.equal(trialHeld(b, pick.slot), false);
        }
      } finally { close(); vi.useRealTimers(); }
    }
  });
});
