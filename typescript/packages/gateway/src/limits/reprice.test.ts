// Pricing a call recorded with no price: the key and usage it is priced by,
// and what its trace is given once its request has a price.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { createInMemorySpendStore, type SpendSettlement } from '@tokedex/ports';
import { compilePriceCard } from '@tokedex/provider-configuration/pricing';
import type { PriceKey, Pricer } from '../pricing/types.js';
import { repriceKey, repriceOf, repriceUnpriced, type RepriceSources } from './reprice.js';

function unpriced(settlementId: string, overrides: Partial<SpendSettlement> = {}): SpendSettlement {
  return {
    settlementId, kind: 'attempt', admittedAt: 1_000, settledAt: 2_000, scopes: [{ kind: 'org', id: 'org_default' }], requestId: settlementId.split(':')[0]!,
    costNanoUsd: 0, pricing: 'unpriced', provider: 'acme', model: 'beta-1', usage: { inputTokens: 1_000_000, outputTokens: 0 }, ...overrides,
  };
}

/** Prices only a key on the named ProviderApi, as a catalogue route price does: $1 per million input tokens. */
function routePricer(providerApiId: string): Pricer {
  const input = { input: '1', output: '2' };
  return { prices: (key: PriceKey) => (key.providerApiId === providerApiId ? [{ input, card: compilePriceCard(input), source: 'catalogue', version: 'catalogue:test' }] : []) };
}

describe('pricing a call recorded with no price', () => {
  it('waits for a price covering hosted searches before repricing the whole attempt', () => {
    const call = unpriced('search:1', { usageDetail: { providerApiId: 'acme.chat', toolCalls: { web_search: 2 } } });
    const sources = { at: 3_000, deploymentOf: () => undefined, pricer: routePricer('acme.chat') };
    assert.equal(repriceOf(call, sources), undefined);
    const input = { input: '1', output: '2', toolCalls: { web_search: '0.01' } };
    const pricer: Pricer = { prices: () => [{ input, card: compilePriceCard(input), source: 'override', version: 'override:test' }] };
    assert.equal(repriceOf(call, { ...sources, pricer })?.costNanoUsd, 1_020_000_000);
  });

  it('prices a fallback model\'s call on the ProviderApi it recorded, which it has no deployment to read from', () => {
    const sources: RepriceSources = {
      pricer: routePricer('acme.chat'),
      deploymentOf: (deploymentId) => deploymentId === 'acme-beta' ? { deploymentId, provider: 'acme', model: 'beta-1', providerApiId: 'acme.chat' } : undefined,
      at: 3_000,
    };
    const fallback = unpriced('req-a:1.2', { usageDetail: { providerApiId: 'acme.chat' } });
    assert.deepEqual(repriceOf(fallback, sources), { settlementId: 'req-a:1.2', costNanoUsd: 1_000_000_000, pricing: 'priced', priceSource: 'catalogue', priceVersion: 'catalogue:test' });
    // A deployment still served gives its ProviderApi; one it no longer serves, and no record, give none.
    assert.deepEqual(repriceKey({ provider: 'acme', model: 'beta-1', deploymentId: 'acme-beta' }, sources), { provider: 'acme', model: 'beta-1', providerApiId: 'acme.chat', deploymentId: 'acme-beta' });
    assert.equal(repriceOf(unpriced('req-c:1', { deploymentId: 'retired' }), sources), undefined);
    assert.deepEqual(repriceKey({ provider: 'other', model: 'beta-1', deploymentId: 'acme-beta', providerApiId: 'other.chat' }, sources),
      { provider: 'other', model: 'beta-1', providerApiId: 'other.chat' });
    assert.equal(repriceOf(unpriced('req-d:1', { deploymentId: 'acme-beta', model: 'older-beta' }), sources), undefined);
  });

  it('counts only calls without a covering price when two reprices read the same page', async () => {
    const store = createInMemorySpendStore();
    await store.apply([
      unpriced('covered:1', { usageDetail: { providerApiId: 'acme.chat' } }),
      unpriced('uncovered:1'),
    ]);
    let release!: () => void;
    const bothRead = new Promise<void>((resolve) => { release = resolve; });
    let readers = 0;
    const request = {
      store: { unpricedSettlements: async (query: Parameters<typeof store.unpricedSettlements>[0]) => {
        const page = await store.unpricedSettlements(query);
        if (++readers === 2) release();
        await bothRead;
        return page;
      } },
      ledger: store,
      sources: { pricer: routePricer('acme.chat'), deploymentOf: () => undefined, at: 3_000 },
      provider: 'acme', model: 'beta-1', dryRun: false,
    };

    const outcomes = await Promise.all([repriceUnpriced(request), repriceUnpriced(request)]);

    assert.deepEqual(outcomes.map((result) => result.calls).sort(), [0, 1]);
    assert.deepEqual(outcomes.map((result) => result.unpricedCalls), [1, 1]);
    assert.equal(outcomes.reduce((total, result) => total + result.costNanoUsd, 0), 1_000_000_000);
    const remaining = await store.unpricedSettlements({ provider: request.provider, model: request.model, limit: 10 });
    assert.deepEqual(remaining.map((entry) => entry.settlementId), ['uncovered:1']);
    await store.close();
  });

});
