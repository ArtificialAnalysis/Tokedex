// Every limit refusal, byte for byte, in every dialect the gateway serves. The
// statuses are the ones SDKs do not retry when retrying is futile (402 with
// `x-should-retry: false`), and do retry when waiting helps (429 with
// `retry-after`, a 503 only for keys a budget binds). A refusal names a scope
// by its kind, never its id, and shows amounts only for the key's and the
// user's own budgets. Each carries the gateway-minted request id, as every
// response does.

import { strict as assert } from 'node:assert';
import { describe, it } from 'vitest';
import { createInMemorySpendStore, SpendStoreUnavailableError, type SpendStore } from '@tokedex/ports';
import { NANO_USD_PER_USD } from '../access/contract/index.js';
import { installedMetadataWith } from '../pricing/catalogue-prices.fixtures.js';
import { limitsHarness, T0, WIRES, type LimitsHarness, type Wire } from './limits.fixtures.js';

const DOLLAR = '1000000';
const usd = (value: number) => Math.round(value * NANO_USD_PER_USD);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

interface Refusal {
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly limit?: Readonly<Record<string, string | number | null>>;
  readonly headers: Readonly<Record<string, string>>;
}

/** The exact bytes the gateway answers a refusal with, per dialect. */
function expectedBody(wire: Wire, refusal: Refusal): string {
  const limit = refusal.limit === undefined ? {} : { limit: refusal.limit };
  const openAiType = refusal.code === 'budget_exceeded' ? 'insufficient_quota' : refusal.code === 'rate_limited' ? 'rate_limit_error' : refusal.code === 'limits_unavailable' ? 'api_error' : 'invalid_request_error';
  const anthropicType = refusal.code === 'budget_exceeded' ? 'billing_error' : refusal.code === 'rate_limited' ? 'rate_limit_error' : refusal.code === 'limits_unavailable' ? 'api_error' : 'permission_error';
  if (wire === 'google') {
    const status = refusal.code === 'price_unavailable' ? 'PERMISSION_DENIED' : refusal.code === 'limits_unavailable' ? 'UNAVAILABLE' : 'RESOURCE_EXHAUSTED';
    const metadata = refusal.limit === undefined ? {} : { metadata: Object.fromEntries(Object.entries(refusal.limit).map(([name, value]) => [name, value === null ? 'never' : String(value)])) };
    return JSON.stringify({ error: { code: refusal.status, status, message: refusal.message, details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: refusal.code.toUpperCase(), domain: 'tokedex', ...metadata }] } });
  }
  return wire === 'messages'
    ? JSON.stringify({ type: 'error', error: { code: refusal.code, type: anthropicType, message: refusal.message, ...limit } })
    : JSON.stringify({ error: { code: refusal.code, message: refusal.message, type: openAiType, ...limit } });
}

async function assertRefusal(harness: LimitsHarness, wire: Wire, token: string, refusal: Refusal, body: Record<string, unknown> = {}): Promise<void> {
  const response = await harness.request(wire, token, body);
  const text = await response.text();
  const label = `${wire} ${refusal.code}`;
  assert.equal(response.status, refusal.status, `${label}: ${text}`);
  assert.equal(text, expectedBody(wire, refusal), label);
  for (const [name, value] of Object.entries(refusal.headers)) assert.equal(response.headers.get(name), value, `${label}: ${name}`);
  if (refusal.code !== 'budget_exceeded' && refusal.code !== 'price_unavailable') assert.equal(response.headers.get('x-should-retry'), null, `${label}: a retryable refusal does not forbid retrying`);
  const requestId = response.headers.get('x-tokedex-request-id');
  assert.match(requestId ?? '', UUID, `${label}: x-tokedex-request-id`);
  assert.deepEqual([response.headers.get('x-request-id'), response.headers.get('request-id')], [requestId, requestId], `${label}: the SDKs' request-id headers`);
}


const SPENT_ORG_BUDGET: Refusal = {
  status: 402,
  code: 'budget_exceeded',
  message: 'budget exceeded: the org budget for its lifetime is spent; it does not reset',
  limit: { scope: 'org', window: 'total', resets_at: null },
  headers: { 'x-should-retry': 'false', 'cache-control': 'no-store' },
};

const RATE_LIMITED: Refusal = {
  status: 429,
  code: 'rate_limited',
  message: 'rate limit exceeded: 1 requests per minute for this key; retry in 60 s',
  limit: { scope: 'key', retry_after_ms: 60_000 },
  headers: { 'retry-after': '60', 'retry-after-ms': '60000', 'cache-control': 'no-store' },
};

const LEDGER_DOWN: Refusal = {
  status: 503,
  code: 'limits_unavailable',
  message: 'spend limits cannot be checked right now; retry shortly',
  headers: { 'cache-control': 'no-store' },
};

/** A spend store that reads but, once told to, refuses every write. */
function brittleStore(): { readonly store: SpendStore; fail(): void } {
  const inner = createInMemorySpendStore({ now: () => T0 });
  let failing = false;
  return {
    store: { ...inner, apply: async (entries) => {
      if (failing) throw new SpendStoreUnavailableError('the disk is full');
      return inner.apply(entries);
    } },
    fail: () => {
      failing = true;
    },
  };
}

describe('limit envelopes', () => {

  it('402 for a spent org budget names the scope kind and nothing it spent', async () => {
    const harness = await limitsHarness();
    await harness.price(DOLLAR);
    const { token } = await harness.key();
    await harness.budget({ target: { kind: 'org' }, window: 'total', limitNanoUsd: usd(1) });
    assert.equal((await harness.request('google', token)).status, 200);
    for (const wire of WIRES) await assertRefusal(harness, wire, token, SPENT_ORG_BUDGET);
  });

  it('429 with when to retry, and success headers while under the limit', async () => {
    const harness = await limitsHarness();
    await harness.price(DOLLAR);
    const { keyId, token } = await harness.key({ limits: { rpm: 1 } });
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(1000) });
    const served = await harness.request('google', token);
    assert.equal(served.status, 200);
    assert.deepEqual(Object.fromEntries([...served.headers].filter(([name]) => name.startsWith('x-tokedex-budget') || name.startsWith('x-tokedex-ratelimit'))), {
      'x-tokedex-budget-limit-usd': '1000.000000',
      'x-tokedex-budget-remaining-usd': '1000.000000',
      'x-tokedex-budget-reset': '2026-10-01T00:00:00.000Z',
      'x-tokedex-budget-scope': 'key',
      'x-tokedex-budget-window': 'month',
      'x-tokedex-ratelimit-limit': '1',
      'x-tokedex-ratelimit-remaining': '0',
      'x-tokedex-ratelimit-reset-ms': '60000',
    });
    for (const wire of WIRES) await assertRefusal(harness, wire, token, RATE_LIMITED);
  });

  it('success headers name the caller\'s own tightest budget whatever a hidden one has left, so their presence reads nothing out', async () => {
    const harness = await limitsHarness();
    await harness.price(DOLLAR);
    const { keyId, token } = await harness.key();
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(1000) });
    // The org's has far less left than the key's own, and is not the caller's to see.
    await harness.budget({ target: { kind: 'org' }, window: 'month', limitNanoUsd: usd(20) });
    const wire = 'google';
    for (const remaining of ['1000.000000', '993.000000']) {
      const served = await harness.request(wire, token);
      assert.equal(served.status, 200, await served.clone().text());
      assert.deepEqual([served.headers.get('x-tokedex-budget-scope'), served.headers.get('x-tokedex-budget-remaining-usd'), served.headers.get('x-tokedex-budget-limit-usd')], ['key', remaining, '1000.000000']);
    }
  });

  it('503 only for a key a budget binds, while the ledger cannot vouch for its counters', async () => {
    const brittle = brittleStore();
    const harness = await limitsHarness({ spend: brittle.store });
    await harness.price(DOLLAR);
    const budgeted = await harness.key();
    const free = await harness.key({ owner: { kind: 'none', userId: null, workspaceId: null } });
    await harness.budget({ target: { kind: 'key', id: budgeted.keyId }, window: 'month', limitNanoUsd: usd(1000) });
    brittle.fail();
    const wire = 'google';
    assert.equal((await harness.request(wire, free.token)).status, 200, 'the settlement that fails is written after the answer');
    await new Promise((resolve) => setTimeout(resolve, 10));
    for (const each of WIRES) await assertRefusal(harness, each, budgeted.token, LEDGER_DOWN);
    assert.equal((await harness.request(wire, free.token)).status, 200, 'unbudgeted traffic is never refused on the ledger\'s account');
  });
});

describe('limit envelopes: price unavailable', () => {
  it('403 with x-should-retry: false, naming no model or price', async () => {
    const harness = await limitsHarness({ modelMetadata: installedMetadataWith(() => []) });
    const { keyId, token } = await harness.key();
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(10) });
    const refusal: Refusal = {
      status: 403,
      code: 'price_unavailable',
      message: 'this model has no known price, and a budget that applies to this key refuses unpriced models; ask the gateway operator to set its price',
      headers: { 'x-should-retry': 'false', 'cache-control': 'no-store' },
    };
    for (const wire of WIRES) await assertRefusal(harness, wire, token, refusal);
  });
});
