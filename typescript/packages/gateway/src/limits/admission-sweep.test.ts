// The gate's backstop for a gateway that never finishes an admission: once an
// hour has passed, the sweep finishes it for the gateway, charging its open
// attempt as a cancel at its upper bound and releasing its in-flight slots.
// An admission younger than that is a live request, and is left alone.

import { strict as assert } from 'node:assert';
import { describe, it, onTestFinished, vi } from 'vitest';
import type { RouterLifecycleEvent } from '@tokedex/core';
import { GatewayError } from '@tokedex/engine';
import { createInMemorySpendStore } from '@tokedex/ports';
import type { AccessAuthority, InferenceKeyAuth } from '../auth/access-types.js';
import { FREE_PRICE, compilePriceCard } from '@tokedex/provider-configuration/pricing';
import { priceKeyId, takePriceSnapshot } from '../pricing/pricer.js';
import type { Pricer, ResolvedPrice } from '../pricing/types.js';
import { ADMISSION_LEAK_MS, createLimitsGate } from './gate.js';
import { openSpendLedger } from './ledger.js';
import { LimitRefusal, type Admission } from './port.js';
import { EMPTY_LIMITS, type ExplicitBudgetRule, type LimitsSnapshot } from './snapshot.js';

const T0 = Date.UTC(2026, 8, 29, 12);
const SWEEP_EVERY_MS = 60_000;
const PRICE = { input: '1000', output: '2000' };
const pricer: Pricer = { prices: () => [{ input: PRICE, card: compilePriceCard(PRICE), source: 'catalogue', version: 'catalogue:test' }] };

/** A key with a budget of its own, so each admission holds a slot on it. */
const LIMITS: LimitsSnapshot = {
  ...EMPTY_LIMITS,
  explicit: new Map<string, readonly ExplicitBudgetRule[]>([['key:K', [{ budgetId: 'bud_k', scopeKind: 'key', scopeId: 'K', window: 'day', limitNanoUsd: 1_000_000_000_000, baselineNanoUsd: 0, unknownPrice: 'allow', overridesDefaults: true }]]]),
};
const authority = { current: () => ({ limits: LIMITS }) } as unknown as AccessAuthority;
const auth = { kind: 'inference', keyId: 'K', generation: 1, rateLimits: [], limitSubject: { keyId: 'K' } } as unknown as InferenceKeyAuth;

/** An admission whose one attempt is dispatched and never ends: 10 tokens in, at most 5 out. */
function dispatch(admission: Admission): void {
  admission.checkCandidates([], { inputTokens: 10, maxOutputTokens: 5 });
  admission.observer()({ stage: 'pre-submit', providerName: 'openai', model: 'gpt-test', attempt: 0, routeIndex: 0, requestId: 'core-1', at: new Date(T0).toISOString(), request: {} } as unknown as RouterLifecycleEvent);
}

describe('limits gate: the sweep for admissions the gateway never finished', () => {
  it('finishes one admitted an hour ago, charging its attempt its bound and freeing its slot, and leaves a live one alone', async (t) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    // node:test put its mock timers back after each case; so does this.
    onTestFinished(() => { vi.useRealTimers(); });
    let now = T0;
    const store = createInMemorySpendStore({ now: () => now });
    const ledger = await openSpendLedger({ store, mode: 'authoritative', now: () => now });
    const warnings: string[] = [];
    let requests = 0;
    const gate = createLimitsGate({
      authority, ledger, pricer, maxInFlightPerKey: 2, now: () => now,
      warn: (message) => warnings.push(message),
    });
    const admit = () => gate.admit(auth, { requestId: `req-${String(++requests)}`, prices: gate.priceSnapshot({}) });
    gate.start();
    try {
      dispatch(admit());
      now = T0 + ADMISSION_LEAK_MS - SWEEP_EVERY_MS;
      dispatch(admit());
      assert.throws(() => admit(), (error: unknown) => error instanceof LimitRefusal && error.code === 'rate_limited', 'both of the key\'s slots are held');

      now = T0 + ADMISSION_LEAK_MS - 1;
      vi.advanceTimersByTime(SWEEP_EVERY_MS);
      assert.deepEqual([gate.inFlight(), warnings.length], [2, 0], 'nothing has been open an hour yet');

      now = T0 + ADMISSION_LEAK_MS;
      vi.advanceTimersByTime(SWEEP_EVERY_MS);
      assert.equal(gate.inFlight(), 1, 'only the admission an hour old is finished');
      assert.deepEqual(warnings, ['[tokedex] an admitted request was never finished by the gateway; it is charged as cancelled and its in-flight slot released']);
      await ledger.flush();
      // The bound: the 10 tokens it was sent and all 5 it allowed, at $1000/M in and $2000/M out.
      assert.deepEqual((await store.settlements({ limit: 10 })).map((entry) => [entry.settlementId, entry.pricing, entry.costNanoUsd, entry.usage]), [
        ['req-1:1', 'estimated', 20_000_000, { inputTokens: 10, outputTokens: 5 }],
      ]);
      const next = admit();
      assert.equal(gate.inFlight(), 2, 'the freed slot admits the next request');

      vi.advanceTimersByTime(SWEEP_EVERY_MS);
      assert.deepEqual([gate.inFlight(), warnings.length], [2, 1], 'a finished admission is never swept twice, and the live ones stay');
      next.finish();
      assert.equal(gate.inFlight(), 1);
    } finally {
      gate.stop();
      await ledger.close();
    }
  });
});

describe('limits gate: a model\'s budgets, in the admission\'s window', () => {
  it('judges a body that arrives after a reset in the window its spend settles in, never the new one', async () => {
    const BEFORE_MIDNIGHT = Date.UTC(2026, 8, 29, 23, 59, 59);
    const model: LimitsSnapshot = {
      ...EMPTY_LIMITS,
      explicit: new Map<string, readonly ExplicitBudgetRule[]>([['model:org_default:acme/lark-2', [{ budgetId: 'bud_lark', scopeKind: 'model', scopeId: 'org_default:acme/lark-2', window: 'day', limitNanoUsd: 1_000, baselineNanoUsd: 0, unknownPrice: 'allow', overridesDefaults: true }]]]),
    };
    let now = BEFORE_MIDNIGHT;
    const store = createInMemorySpendStore({ now: () => now });
    const ledger = await openSpendLedger({ store, mode: 'authoritative', now: () => now });
    // The day's budget is spent before midnight.
    ledger.settle({ settlementId: 'spent:0', kind: 'attempt', admittedAt: now, settledAt: now, scopes: [{ kind: 'model', id: 'org_default:acme/lark-2' }], costNanoUsd: 1_000, pricing: 'priced' });
    const gate = createLimitsGate({ authority: { current: () => ({ limits: model }) } as unknown as AccessAuthority, ledger, pricer, now: () => now });
    const late = gate.admit(auth, { requestId: 'req-late', prices: gate.priceSnapshot({}) });
    // Its body names the model after midnight; its spend would settle in the spent day all the same.
    now = BEFORE_MIDNIGHT + 2_000;
    assert.throws(() => late.model('acme/lark-2'), (error: unknown) => error instanceof LimitRefusal && error.code === 'budget_exceeded');
    late.finish();
    assert.doesNotThrow(() => gate.admit(auth, { requestId: 'req-next', prices: gate.priceSnapshot({}) }).model('acme/lark-2'), 'one admitted in the new day is judged in it');
  });
});

describe('limits gate: what a request is priced by before it is dispatched', () => {
  const keyBudget = (limitNanoUsd: number, unknownPrice: ExplicitBudgetRule['unknownPrice']): LimitsSnapshot => ({
    ...EMPTY_LIMITS,
    explicit: new Map<string, readonly ExplicitBudgetRule[]>([['key:K', [{ budgetId: 'bud_k', scopeKind: 'key', scopeId: 'K', window: 'day', limitNanoUsd, baselineNanoUsd: 0, unknownPrice, overridesDefaults: true }]]]),
  });
  const lark = { provider: 'acme', providerApiId: 'acme-chat', model: 'lark-2' };


  it('admits a free deployment under a budget that refuses unknown prices, and settles it priced at nothing', async () => {
    const now = T0;
    const store = createInMemorySpendStore({ now: () => now });
    const ledger = await openSpendLedger({ store, mode: 'authoritative', now: () => now });
    const free: ResolvedPrice = { input: FREE_PRICE, card: compilePriceCard(FREE_PRICE), source: 'deployment', version: 'deployment:free' };
    const gate = createLimitsGate({
      authority: { current: () => ({ limits: keyBudget(1_000_000_000, 'block') }) } as unknown as AccessAuthority, ledger, now: () => now,
    });
    const prices = gate.priceSnapshot({ deploymentPrices: new Map([['dep-free', free]]) });
    const estimate = { inputTokens: 10, maxOutputTokens: 5 };
    const unpriced = gate.admit(auth, { requestId: 'req-unpriced', prices });
    assert.throws(() => unpriced.checkCandidates([{ key: lark }], estimate), (error: unknown) => error instanceof LimitRefusal && error.code === 'price_unavailable', 'the same model on no deployment has no price');
    unpriced.finish();

    assert.equal(gate.pricerFor(prices).prices({ ...lark, deploymentId: 'dep-free' }, { at: now })[0], free, 'the pricer spans are costed with reads it too');
    const admission = gate.admit(auth, { requestId: 'req-free', prices });
    assert.doesNotThrow(() => admission.checkCandidates([{ key: { ...lark, deploymentId: 'dep-free' } }], estimate));
    const observer = admission.observer();
    const event = { providerName: 'acme', model: 'lark-2', attempt: 0, routeIndex: 0, requestId: 'core-1', at: new Date(now).toISOString() };
    for (const stage of [
      { stage: 'route-select', route: { provider: { name: 'acme' }, model: 'lark-2', deploymentId: 'dep-free' } },
      { stage: 'pre-submit', request: {} },
      { stage: 'completion', durationMs: 1, response: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } },
    ]) observer({ ...event, ...stage } as unknown as RouterLifecycleEvent);
    admission.finish();
    await ledger.flush();
    assert.deepEqual((await store.settlements({ limit: 10 })).filter((entry) => entry.requestId === 'req-free').map((entry) => [entry.pricing, entry.costNanoUsd, entry.priceSource, entry.priceVersion, entry.deploymentId]), [
      ['priced', 0, 'deployment', 'deployment:free', 'dep-free'],
    ]);
    await ledger.close();
  });

  it('prices only from a price snapshot it took, never from none, one typed by hand or one taken elsewhere, and still from one that names no source', async () => {
    const now = T0;
    const store = createInMemorySpendStore({ now: () => now });
    const ledger = await openSpendLedger({ store, mode: 'authoritative', now: () => now });
    // An override prices the model, and the key's budget admits a model with no known price.
    const override: ResolvedPrice = { input: PRICE, card: compilePriceCard(PRICE), source: 'override', version: 'override:test' };
    const limits: LimitsSnapshot = { ...keyBudget(1_000_000_000_000, 'allow'), priceOverrides: new Map([[priceKeyId('acme', 'lark-2'), override]]) };
    const authority = { current: () => ({ limits }) } as unknown as AccessAuthority;
    const gate = createLimitsGate({ authority, ledger, now: () => now });
    const another = createLimitsGate({ authority, ledger, now: () => now });
    const misconfigured = (error: unknown) => error instanceof GatewayError && error.kind === 'Configuration' && /price snapshot it took/u.test(error.message);
    const notItsOwn: readonly unknown[] = [
      undefined, null, 'prices', {},
      // Its own shape and its own overrides, typed by hand or taken without it.
      Object.freeze({ deploymentPrices: undefined, overrides: limits.priceOverrides, catalogue: undefined }),
      takePriceSnapshot({ overrides: limits.priceOverrides }),
      { ...gate.priceSnapshot({}) },
      another.priceSnapshot({}),
    ];
    for (const prices of notItsOwn) {
      assert.throws(() => gate.admit(auth, { requestId: 'req-refused', prices } as never), misconfigured, JSON.stringify(prices));
      assert.throws(() => gate.pricerFor(prices as never), misconfigured, JSON.stringify(prices));
    }
    assert.throws(() => gate.admit(auth, { requestId: 'req-refused' } as never), misconfigured);
    assert.equal(gate.inFlight(), 0, 'none was admitted');

    const admission = gate.admit(auth, { requestId: 'req-own', prices: gate.priceSnapshot({}) });
    admission.checkCandidates([{ key: lark }], { inputTokens: 10, maxOutputTokens: 5 });
    const observer = admission.observer();
    const event = { providerName: 'acme', model: 'lark-2', attempt: 0, routeIndex: 0, requestId: 'core-1', at: new Date(now).toISOString() };
    for (const stage of [
      { stage: 'pre-submit', request: {} },
      { stage: 'completion', durationMs: 1, response: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } },
    ]) observer({ ...event, ...stage } as unknown as RouterLifecycleEvent);
    admission.finish();
    await ledger.flush();
    // 10 tokens in at 1,000,000 nano each and 5 out at 2,000,000: priced by the override, not unpriced at nothing.
    assert.deepEqual((await store.settlements({ limit: 10 })).map((entry) => [entry.requestId, entry.pricing, entry.costNanoUsd, entry.priceSource, entry.priceVersion]), [
      ['req-own', 'priced', 20_000_000, 'override', 'override:test'],
    ]);
    await ledger.close();
  });
});
