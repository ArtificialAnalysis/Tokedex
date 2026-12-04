import { strict as assert } from 'node:assert';
import { describe, it } from 'vitest';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { defaultTestAuthority, testCatalogueInstalledAuthority } from '../compiled/installed-authority.fixtures.js';
import { createInstalledCompiledGatewayAuthority, type InstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import { tieredPriceModels } from '../limits/limits.fixtures.js';
import { compilePriceCard } from '@tokedex/provider-configuration/pricing';
import { cataloguePrices } from './catalogue-prices.js';
import { PRICED_AT, catalogueMetadata, catalogueOf, effectiveRates, scheduledMetadata, tokenNano, type FixtureScheduleEntry } from './catalogue-prices.fixtures.js';
import { costCall, pricesFor } from './price-usage.js';
import { createPricer } from './pricer.js';
import { contentDigest, type JsonValue } from '@tokedex/provider-configuration';
import { PriceScheduleEntrySchema } from '@tokedex/provider-configuration/model-metadata';
const routesOf = (installed: InstalledCompiledGatewayAuthority) => {
  const compiled = installed.authority.input as CompiledProviderConfiguration;
  const metadata = installed.authority.modelMetadata!;
  return { compiled, metadata, prices: cataloguePrices(metadata, compiled.deployments)! };
};

/** The first deployment (by id) the authority prices, with a ProviderApi other deployments use and it does not. */
function pricedDeployment(installed: InstalledCompiledGatewayAuthority) {
  const { compiled, metadata } = routesOf(installed);
  const deployment = [...compiled.deployments].sort((left, right) => left.deploymentId.localeCompare(right.deploymentId))
    .find((candidate) => metadata.price(candidate.endpointId) !== undefined);
  assert.ok(deployment !== undefined, 'the authority prices no deployment');
  const elsewhere = compiled.deployments.map((candidate) => candidate.providerApiId).find((providerApiId) => providerApiId !== deployment.providerApiId);
  assert.ok(elsewhere !== undefined, 'the authority has one ProviderApi only');
  return { deployment, elsewhere };
}

describe('pricing: catalogue route prices', () => {
  it('holds alternate cards and UTC membership after choosing the dated entry', () => {
    const metadata = catalogueMetadata([{ endpointId: 'invented-endpoint', prices: { input: '2', output: '7', cachedInput: '0.5', cacheWrite: '3', cacheWriteLong: '4', toolCalls: { web_search: '0.01' } } }]);
    const base = structuredClone(metadata.schedule('invented-endpoint')![0]!);
    const start = '2026-11-02T00:00:00.000Z';
    const later = PriceScheduleEntrySchema.parse({ ...base, start: { kind: 'first-observed', at: start }, offPeak: {
      prices: { ...base.prices, input: '1', output: '3', cachedInput: '0.25', cacheWrite: '1.5', cacheWriteLong: '2' },
      windows: [{ day: 1, fromMinute: 0, toMinute: 480 }], dates: ['2026-12-25'],
      source: { kind: 'reviewed', documentation: 'https://example.com/alternate', retrievedAt: '2026-11-02', publishedZone: 'UTC+8' },
    } });
    const schedule = [base, later];
    const ledgerDigest = contentDigest('price-ledger.v1', { schemaVersion: 'price-ledger.v1', endpoints: [{ endpointId: 'invented-endpoint', entries: schedule }] } as unknown as JsonValue);
    const index = { ...metadata, priceLedgerDigest: ledgerDigest, schedule: () => schedule };
    const deployment = { endpointId: 'invented-endpoint', providerApiId: 'invented-api', upstreamModelId: 'invented-model' };
    const key = { provider: 'invented-provider', providerApiId: deployment.providerApiId, model: deployment.upstreamModelId };
    const prices = cataloguePrices(index, [deployment])!;
    const pricer = createPricer({ catalogue: prices });
    const bill = (at: string) => costCall({ key, at: Date.parse(at), usage: { inputTokens: 1000, outputTokens: 100, cachedInputTokens: 200, toolCalls: { web_search: 2 } } }, pricer);
    // Base: 800*2 + 200*0.5 + 100*7 micro-USD plus $0.02 tools. Alternate: 800*1 + 200*0.25 + 100*3 plus the same tools.
    for (const [at, nano, suffix] of [
      ['2026-11-01T23:59:59.999Z', 22_400_000, '@unknown'],
      [start, 21_150_000, `@${start}#off-peak`],
      ['2026-11-02T07:59:59.999Z', 21_150_000, `@${start}#off-peak`],
      ['2026-11-02T08:00:00.000Z', 22_400_000, `@${start}`],
      ['2026-12-25T12:00:00.000Z', 21_150_000, `@${start}#off-peak`],
    ] as const) { assert.equal(bill(at).costNanoUsd, nano); assert.equal(bill(at).version, `catalogue:${ledgerDigest}${suffix}`); }
    const writes = { inputTokens: 1000, outputTokens: 0, cacheCreationInputTokens: 1000 };
    assert.equal(costCall({ key, at: Date.parse(start), usage: writes }, pricer).costNanoUsd, 1_500_000);
    assert.equal(costCall({ key, at: Date.parse(start), usage: { ...writes, cacheCreationByTtl: [{ ttlSeconds: 3600, tokens: 1000 }] } }, pricer).costNanoUsd, 2_000_000);
    assert.equal(cataloguePrices({ ...index, priceLedgerDigest: 'd'.repeat(212) }, [deployment])!.at(key, { at: Date.parse(start) })!.version.length, 256);
    assert.throws(() => cataloguePrices({ ...index, priceLedgerDigest: 'd'.repeat(213) }, [deployment]), /cannot be stored/);
    assert.equal(prices.revision, metadata.modelMetadataContentDigest);
    assert.equal(prices.route(key)!.prices.input, '2');
    later.offPeak!.windows.length = 0;
    later.offPeak!.dates.length = 0;
    later.offPeak!.prices.input = '99';
    later.offPeak!.prices.toolCalls.web_search = '99';
    later.start = { kind: 'unknown' };
    index.priceLedgerDigest = 'sha256:changed';
    schedule.length = 0;
    assert.equal(bill(start).costNanoUsd, 21_150_000);
    assert.equal(bill('2026-12-25T12:00:00.000Z').costNanoUsd, 21_150_000);
    assert.equal(bill(start).version, `catalogue:${ledgerDigest}@${start}#off-peak`);
    const onlyDated = { ...metadata, schedule: () => [PriceScheduleEntrySchema.parse({ ...base, start: { kind: 'first-observed', at: '2026-10-16T00:00:00.000Z' } })] };
    assert.equal(cataloguePrices(onlyDated, [deployment])!.at(key, { at: 0 }), undefined);
  });


  it('changes version when ledger rates change and preserves flat numeric pricing', () => {
    const route = { providerApiId: 'acme-chat', upstreamModelId: 'invented-model' };
    const key = { provider: 'acme', ...route, model: route.upstreamModelId };
    const before = catalogueOf([{ ...route, prices: { input: '2', output: '7' } }]);
    const after = catalogueOf([{ ...route, prices: { input: '3', output: '7' } }]);
    assert.notEqual(before.at(key, { at: PRICED_AT })!.version, after.at(key, { at: PRICED_AT })!.version);
    const call = { key, at: PRICED_AT, usage: { inputTokens: 1000, outputTokens: 100 } };
    assert.equal(costCall(call, createPricer({ catalogue: before })).costNanoUsd, 2_700_000);
    assert.equal(costCall(call, createPricer({ catalogue: after })).costNanoUsd, 3_700_000);
  });

  // Kind 2: a property of the shipped catalogue's own price data, so it reads the shipped authority on purpose.
  it('the shipped catalogue prices every deployment a Group serves', () => {
    const { compiled, prices } = routesOf(createInstalledCompiledGatewayAuthority());
    const served = new Set(compiled.deploymentGroups.flatMap((group) => group.deploymentIds));
    const unpriced = compiled.deployments
      .filter((deployment) => served.has(deployment.deploymentId))
      .filter((deployment) => prices.route({ provider: deployment.providerId, providerApiId: deployment.providerApiId, model: deployment.upstreamModelId }) === undefined)
      .map((deployment) => deployment.deploymentId);
    assert.deepEqual(unpriced, []);
  });

  it('bills the shipped DeepSeek routes at half price outside the weekday peak windows and on public holidays', () => {
    const { compiled, metadata, prices } = routesOf(createInstalledCompiledGatewayAuthority());
    const deployments = compiled.deployments.filter(({ providerApiOrigin }) => new URL(providerApiOrigin).origin === 'https://api.deepseek.com');
    assert.ok(deployments.length > 0, 'the catalogue has no DeepSeek deployment');
    const pricer = createPricer({ catalogue: prices });
    const usage = { inputTokens: 2_000, cachedInputTokens: 1_000, outputTokens: 1_000 };
    const monday = '2026-12-07';
    for (const { deploymentId, endpointId, providerId, providerApiId, upstreamModelId } of deployments) {
      const key = { provider: providerId, providerApiId, model: upstreamModelId };
      const peak = metadata.schedule(endpointId)?.filter(({ start }) => start.kind === 'unknown'
        || Date.parse(start.at) <= Date.parse(monday)).at(-1)?.prices;
      assert.ok(peak && peak.cachedInput !== null, deploymentId);
      const full = tokenNano([1_000, peak.input], [1_000, peak.cachedInput], [1_000, peak.output]);
      assert.ok(full > 0, deploymentId);
      for (const [at, expected] of [
        [`${monday}T00:59:59.999Z`, full / 2],
        [`${monday}T01:00:00.000Z`, full],
        [`${monday}T04:00:00.000Z`, full / 2],
        [`${monday}T06:00:00.000Z`, full],
        [`${monday}T10:00:00.000Z`, full / 2],
        ['2026-12-12T02:00:00.000Z', full / 2],
        ['2027-01-01T02:00:00.000Z', full / 2],
      ] as const) {
        assert.equal(costCall({ key, at: Date.parse(at), usage }, pricer).costNanoUsd, expected, `${deploymentId} at ${at}`);
      }
    }
  });

  it('routes a priced deployment to its Endpoint, versioned by the ledger digest and the schedule entry that priced it', () => {
    const installed = defaultTestAuthority();
    const { metadata, prices } = routesOf(installed);
    const { deployment } = pricedDeployment(installed);
    const key = { provider: deployment.providerId, providerApiId: deployment.providerApiId, model: deployment.upstreamModelId };
    assert.equal(prices.route(key)!.endpointId, deployment.endpointId);
    assert.deepEqual(metadata.schedule(deployment.endpointId)?.map((entry) => entry.start), [{ kind: 'unknown' }], 'sanity: the Endpoint has one entry, with no known start');
    const price = prices.at(key, { at: PRICED_AT })!;
    assert.equal(price.version, `catalogue:${metadata.priceLedgerDigest}@unknown`);
    assert.equal(price.source, 'catalogue');
  });

  it('finds a model only on the ProviderApi the call was dispatched on', () => {
    const installed = defaultTestAuthority();
    const { prices } = routesOf(installed);
    const { deployment, elsewhere } = pricedDeployment(installed);
    const key = { provider: deployment.providerId, model: deployment.upstreamModelId };
    assert.notEqual(prices.route({ ...key, providerApiId: deployment.providerApiId }), undefined);
    assert.equal(prices.route({ ...key, providerApiId: elsewhere }), undefined);
    assert.equal(prices.route(key), undefined, 'a key with no ProviderApi names no route');
  });

  it('leaves a route two Endpoints reach unpriced rather than taking either price', () => {
    const metadata = catalogueMetadata([
      { endpointId: 'p-chat--m', prices: { input: 1, output: 1 } },
      { endpointId: 'p-chat--m-pinned', prices: { input: 9, output: 9 } },
    ]);
    const one = cataloguePrices(metadata, [{ endpointId: 'p-chat--m', providerApiId: 'p-chat', upstreamModelId: 'm' }])!;
    assert.equal(one.route({ provider: 'p', providerApiId: 'p-chat', model: 'm' })?.endpointId, 'p-chat--m');
    const both = cataloguePrices(metadata, [
      { endpointId: 'p-chat--m', providerApiId: 'p-chat', upstreamModelId: 'm' },
      { endpointId: 'p-chat--m', providerApiId: 'p-chat', upstreamModelId: 'm' },
      { endpointId: 'p-chat--m-pinned', providerApiId: 'p-chat', upstreamModelId: 'm' },
    ])!;
    assert.equal(both.route({ provider: 'p', providerApiId: 'p-chat', model: 'm' }), undefined);
    assert.equal(cataloguePrices(undefined, []), undefined);
  });

  it('holds each route\'s price frozen at every level, so nothing a route hands out changes what it bills', () => {
    // A million tokens of input cost $3 on the route: 3 billion nano, whatever is tried on what it hands out.
    const catalogue = catalogueOf([{ providerApiId: 'acme-chat', upstreamModelId: 'lark-2', prices: { input: 3, output: 11 } }]);
    const key = { provider: 'acme', providerApiId: 'acme-chat', model: 'lark-2' };
    const cost = () => costCall({ key, at: PRICED_AT, usage: { inputTokens: 1_000_000, outputTokens: 0 } }, createPricer({ catalogue })).costNanoUsd;
    const price = catalogue.at(key, { at: PRICED_AT })!;
    const loose = (value: unknown) => value as Record<string, unknown>;
    const dearer = compilePriceCard({ input: '9', output: '11' });
    for (const attempt of [
      () => { loose(catalogue)['at'] = () => ({ ...price, card: dearer }); },
      () => { loose(price)['card'] = dearer; },
      () => { loose(price)['version'] = 'catalogue:other'; },
      () => { loose(price.input)['input'] = '9'; },
      () => { loose(price.card)['base'] = dearer.base; },
      () => { loose(price.card.base)['input'] = 9_000_000n; },
      () => { (price.card.tiers as unknown[]).push({ ...dearer.base, aboveInputTokens: 1 }); },
    ]) {
      assert.throws(attempt, TypeError);
      assert.equal(cost(), 3_000_000_000);
    }
    assert.equal(catalogue.at(key, { at: PRICED_AT }), price, 'one held price a schedule entry');
    assert.equal(Object.hasOwn(catalogue.route(key)!, 'resolved'), false, 'a listing carries no price a call could be priced by');
  });

  it('bills an hour-long cache write above a tier at the tier\'s own write rate when the card lists no long write', () => {
    const installed = defaultTestAuthority();
    const { compiled, prices } = routesOf(installed);
    // Just above the first threshold, the level reached lists a cache write but no hour-long one.
    const selected = tieredPriceModels(installed).find((model) => {
      const reached = effectiveRates(model.prices, model.prices.tiers[0]!.aboveInputTokens + 1).level;
      return model.prices.cacheWriteLong === null && model.prices.cacheWrite !== null && reached.cacheWriteLong === null && reached.cacheWrite !== null
        && reached.cacheWrite !== model.prices.cacheWrite;
    });
    assert.ok(selected !== undefined, 'the catalogue has no tiered card whose base and first tier list distinct cache writes and no long write');
    const deployment = compiled.deployments.find((candidate) => candidate.providerId === selected.provider && candidate.upstreamModelId === selected.upstream)!;
    const pricer = createPricer({ catalogue: prices });
    const key = { provider: selected.provider, providerApiId: deployment.providerApiId, model: selected.upstream };
    const hourWrite = (inputTokens: number, writes: number) => costCall({
      key, at: PRICED_AT, usage: { inputTokens, outputTokens: 0, cacheCreationInputTokens: writes, cacheCreationByTtl: [{ ttlSeconds: 3600, tokens: writes }] },
    }, pricer).costNanoUsd;
    const expected = (inputTokens: number, writes: number) => {
      const rates = effectiveRates(selected.prices, inputTokens);
      return tokenNano([inputTokens - writes, rates.input], [writes, rates.cacheWriteLong]);
    };
    const threshold = selected.prices.tiers[0]!.aboveInputTokens;
    // At the threshold, the base rates; one token above it, the tier's. Every input token is a write at the first, half at the second.
    assert.equal(effectiveRates(selected.prices, threshold).level, selected.prices);
    assert.equal(hourWrite(threshold, threshold), expected(threshold, threshold));
    const above = threshold + 1;
    const writes = Math.ceil(above / 2);
    assert.equal(effectiveRates(selected.prices, above).cacheWriteLong, effectiveRates(selected.prices, above).level.cacheWrite);
    assert.equal(hourWrite(above, writes), expected(above, writes));
  });


  it('prices and bills each DeepInfra route at the rates its catalogue card captures', () => {
    const installed = testCatalogueInstalledAuthority();
    const { compiled, metadata, prices } = routesOf(installed);
    const deployments = compiled.deployments.filter((deployment) => deployment.providerId === 'deepinfra');
    assert.ok(deployments.length > 0, 'the catalogue has no DeepInfra deployment');
    assert.ok(deployments.some((deployment) => Number(metadata.price(deployment.endpointId)?.input ?? '0') > 0), 'no DeepInfra card charges input above zero, so its billing would be vacuous');
    const pricer = createPricer({ catalogue: prices });
    const million = 1_000_000;
    for (const deployment of deployments) {
      const key = { provider: deployment.providerId, providerApiId: deployment.providerApiId, model: deployment.upstreamModelId };
      const card = metadata.price(deployment.endpointId);
      assert.ok(card !== undefined, deployment.deploymentId);
      const route = prices.route(key);
      assert.deepEqual(route && { endpointId: route.endpointId, input: route.prices.input, output: route.prices.output, cachedInput: route.prices.cachedInput },
        { endpointId: deployment.endpointId, input: card.input, output: card.output, cachedInput: card.cachedInput }, deployment.deploymentId);
      // What the gateway bills: a million tokens of each kind, at the rates the card's tiers give that input.
      const atMillion = effectiveRates(card, million);
      const base = effectiveRates(card, 0);
      const billed = (usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number }) => costCall({ key, at: PRICED_AT, usage }, pricer);
      assert.deepEqual(
        {
          input: billed({ inputTokens: million, outputTokens: 0 }).costNanoUsd,
          output: billed({ inputTokens: 0, outputTokens: million }).costNanoUsd,
          cachedInput: billed({ inputTokens: million, outputTokens: 0, cachedInputTokens: million }).costNanoUsd,
        },
        { input: tokenNano([million, atMillion.input]), output: tokenNano([million, base.output]), cachedInput: tokenNano([million, atMillion.cachedInput]) },
        deployment.deploymentId,
      );
      assert.equal(billed({ inputTokens: million, outputTokens: 0 }).source, 'catalogue', deployment.deploymentId);
    }
  });
});

describe('pricing: catalogue prices dated by a schedule', () => {
  const ENDPOINT = 'acme-chat--lark-2';
  const key = { provider: 'acme', providerApiId: 'acme-chat', model: 'lark-2' };
  /** The route's schedule as given, over the test catalogue's metadata, and the pricer a call is costed by. */
  const scheduled = (entries: readonly FixtureScheduleEntry[]) => {
    const metadata = scheduledMetadata({ [ENDPOINT]: entries });
    const prices = cataloguePrices(metadata, [{ endpointId: ENDPOINT, providerApiId: 'acme-chat', upstreamModelId: 'lark-2' }])!;
    const version = (start: string) => `catalogue:${metadata.priceLedgerDigest}@${start}`;
    return { metadata, prices, pricer: createPricer({ catalogue: prices }), version };
  };
  // 1,000 tokens in and 100 out. At $2 a million in and $5 out: 1,000 × 2,000 + 100 × 5,000 nano. At $3 and $11:
  // 1,000 × 3,000 + 100 × 11,000. At $7 and $13: 1,000 × 7,000 + 100 × 13,000.
  const usage = { inputTokens: 1_000, outputTokens: 100 };
  const [FIRST, SECOND, THIRD] = [{ input: '2', output: '5' }, { input: '3', output: '11' }, { input: '7', output: '13' }] as const;
  const [FIRST_NANO, SECOND_NANO, THIRD_NANO] = [2_500_000, 4_100_000, 8_300_000];
  const START = Date.UTC(2026, 10, 3, 8);
  const LATER = Date.UTC(2026, 11, 1);
  const priced = (costNanoUsd: number, version: string) => ({ costNanoUsd, pricing: 'priced', source: 'catalogue', version });

  it('prices a call by the entry in effect at its instant: the earlier one up to a start, the later one from that start on', () => {
    const { pricer, version } = scheduled([FIRST, { from: START, ...SECOND }]);
    for (const at of [-1, 0, START - 1]) assert.deepEqual(costCall({ key, at, usage }, pricer), priced(FIRST_NANO, version('unknown')), String(at));
    for (const at of [START, START + 1]) assert.deepEqual(costCall({ key, at, usage }, pricer), priced(SECOND_NANO, version('2026-11-03T08:00:00.000Z')), String(at));
    assert.deepEqual(costCall({ key, at: START - 1, estimate: usage }, pricer), { ...priced(FIRST_NANO, version('unknown')), pricing: 'estimated' }, 'an estimate too');
  });


  it('has no price before a dated first entry, so a call then is unpriced, and prices from its start on', () => {
    const { prices, pricer, version } = scheduled([{ from: START, ...SECOND }, { from: LATER, ...THIRD }]);
    for (const at of [0, START - 1]) {
      assert.equal(prices.at(key, { at }), undefined, String(at));
      assert.deepEqual(pricesFor(key, pricer, { at }), [], String(at));
      assert.deepEqual(costCall({ key, at, usage }, pricer), { costNanoUsd: 0, pricing: 'unpriced' }, String(at));
      assert.deepEqual(costCall({ key, at, estimate: usage }, pricer), { costNanoUsd: 0, pricing: 'unpriced' }, String(at));
    }
    assert.deepEqual(costCall({ key, at: START, usage }, pricer), priced(SECOND_NANO, version('2026-11-03T08:00:00.000Z')));
    assert.deepEqual(costCall({ key, at: LATER, usage }, pricer), priced(THIRD_NANO, version('2026-12-01T00:00:00.000Z')));
  });




  it('refuses metadata whose price version a settlement could not keep, at the entry that makes it so', () => {
    const { metadata } = scheduled([FIRST, { from: START, ...SECOND }]);
    const deployments = [{ endpointId: ENDPOINT, providerApiId: 'acme-chat', upstreamModelId: 'lark-2' }];
    // A settlement keeps 256 characters. The dated entry's version is `catalogue:`, the digest, `@` and 24 characters of
    // start: 35 beside the digest, so a digest of 221 fits and one of 222 does not.
    const withDigest = (priceLedgerDigest: string) => cataloguePrices({ ...metadata, priceLedgerDigest }, deployments)!;
    const longest = withDigest('d'.repeat(221)).at(key, { at: START })!.version;
    assert.deepEqual([longest.length, longest.endsWith('@2026-11-03T08:00:00.000Z')], [256, true]);
    const refusal = { kind: 'Configuration', message: 'the catalogue price version of Endpoint "acme-chat--lark-2" cannot be stored on a settlement' };
    assert.throws(() => withDigest('d'.repeat(222)), refusal);
    assert.throws(() => withDigest('sha256:\u0000'), refusal, 'a NUL no store keeps');
  });

});
