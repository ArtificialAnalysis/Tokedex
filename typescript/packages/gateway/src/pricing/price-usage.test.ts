import { strict as assert } from 'node:assert';
import { describe, it } from 'vitest';
import { GatewayError } from '@tokedex/engine';
import { FREE_PRICE, compilePriceCard, priceUsage, type PriceCardInput } from '@tokedex/provider-configuration/pricing';
import { billedKey, costCall, createSettlementClock, pricesFor } from './price-usage.js';
import { PRICED_AT, catalogueOf } from './catalogue-prices.fixtures.js';
import { createPricer, frozenPrice, installedDeploymentPrices, priceKeyId, takePriceSnapshot, type DeploymentPriceInput } from './pricer.js';
import type { PriceFacts, Pricer, ResolvedPrice } from './types.js';

const card = (input: PriceCardInput) => compilePriceCard(input);

function price(source: ResolvedPrice['source'], input: PriceCardInput): ResolvedPrice {
  return { input, card: card(input), source, version: `${source}:v` };
}

function fixedPricer(prices: readonly ResolvedPrice[]): Pricer {
  return { prices: () => prices };
}

const at = PRICED_AT;
const FACTS: PriceFacts = { at };

describe('pricing: costCall precedence', () => {
  const usage = { inputTokens: 1_000_000, outputTokens: 0 };
  const override = price('override', { input: '1', output: '1' });
  const book = price('catalogue', { input: '3', output: '3' });
  const key = { provider: 'openai', model: 'm' };

  it('distinguishes an unknown tool fee from zero calls and an explicit zero fee', () => {
    const searches = { ...usage, toolCalls: { web_search: 1 } };
    const unpriced = { costNanoUsd: 0, pricing: 'unpriced' };
    const freeSearch = price('catalogue', { input: '3', output: '3', toolCalls: { web_search: '0' } });
    assert.deepEqual(costCall({ key, at, usage: searches }, fixedPricer([book])), unpriced);
    assert.deepEqual(costCall({ key, at, estimate: searches }, fixedPricer([book])), unpriced);
    assert.deepEqual(costCall({ key, at, usage: searches }, fixedPricer([override, freeSearch])), unpriced, 'a token-only override replaces the whole card');
    assert.deepEqual(costCall({ key, at, usage: searches }, fixedPricer([freeSearch])),
      costCall({ key, at, usage: { ...usage, toolCalls: { web_search: 0 } } }, fixedPricer([book])));
    assert.equal(costCall({ key, at, usage: searches }, fixedPricer([freeSearch])).costNanoUsd, 3_000_000_000);
  });

  it('override > book > unpriced', () => {
    assert.deepEqual(costCall({ key, at, usage }, fixedPricer([override, book])), { costNanoUsd: 1_000_000_000, pricing: 'priced', source: 'override', version: 'override:v' });
    assert.equal(costCall({ key, at, usage }, fixedPricer([book, override])).source, 'override', 'whatever order a pricer lists them in');
    assert.deepEqual(costCall({ key, at, usage }, fixedPricer([book])), { costNanoUsd: 3_000_000_000, pricing: 'priced', source: 'catalogue', version: 'catalogue:v' });
    assert.deepEqual(costCall({ key, at, usage }, fixedPricer([])), { costNanoUsd: 0, pricing: 'unpriced' });
  });

  it('marks an estimate as estimated, and a free price as priced at zero, distinct from unknown', () => {
    assert.deepEqual(costCall({ key, at, estimate: { inputTokens: 1000, outputTokens: 0 } }, fixedPricer([book])), { costNanoUsd: 3_000_000, pricing: 'estimated', source: 'catalogue', version: 'catalogue:v' });
    assert.deepEqual(costCall({ key, at, estimate: { inputTokens: 1000, outputTokens: 0 } }, fixedPricer([])), { costNanoUsd: 0, pricing: 'unpriced' });
    assert.deepEqual(costCall({ key, at }, fixedPricer([book])), { costNanoUsd: 0, pricing: 'none' });
    const free = price('override', FREE_PRICE);
    assert.deepEqual(costCall({ key, at, usage }, fixedPricer([free])), { costNanoUsd: 0, pricing: 'priced', source: 'override', version: 'override:v' });
  });

});


describe('pricing: the instant a price is read for', () => {
  // $2/M in and $5/M out before the boundary, $3/M in and $11/M out from it on.
  const BOUNDARY = Date.UTC(2026, 10, 1);


  it('binds without reading, captures once on settlement, and gives each attempt its own instant', () => {
    let now = BOUNDARY - 1;
    let reads = 0;
    const clock = createSettlementClock(() => { reads++; return now++; });
    const attempt = {};
    const meter = clock(attempt);
    const recorder = clock(attempt);
    assert.equal(reads, 0);
    now = BOUNDARY;
    assert.deepEqual([meter(), recorder(), reads], [BOUNDARY, BOUNDARY, 1]);
    assert.deepEqual([clock({})(), reads], [BOUNDARY + 1, 2]);
  });
});

describe('pricing: a deployment\'s own price', () => {
  // Three rates apart, so each wrong order of the layers gives its own cost: $7/M, $3/M and $1/M of input.
  const usage = { inputTokens: 1_000_000, outputTokens: 0 };
  const deployment = (usdPerMTok: string, version: string): ResolvedPrice => ({ ...price('deployment', { input: usdPerMTok, output: '13' }), version });
  const near = deployment('7', 'deployment:near');
  const far = deployment('5', 'deployment:far');
  const override = price('override', { input: '3', output: '17' });
  const catalogue = catalogueOf([{ providerApiId: 'acme-chat', upstreamModelId: 'lark-2', prices: { input: 1, output: 19 } }]);
  const route = { provider: 'acme', providerApiId: 'acme-chat', model: 'lark-2' };
  const layered = (layers: { readonly deployments?: boolean; readonly overrides?: boolean } = {}) => createPricer({
    ...(layers.deployments === false ? {} : { deploymentPrices: new Map([['dep-near', near], ['dep-far', far]]) }),
    ...(layers.overrides === false ? {} : { overrides: new Map([[priceKeyId('acme', 'lark-2'), override]]) }),
    catalogue,
  });


  it('puts the deployment\'s price over the override, and the override over the catalogue', () => {
    const key = { ...route, deploymentId: 'dep-near' };
    assert.deepEqual(layered().prices(key, FACTS).map((entry) => entry.source), ['deployment', 'override', 'catalogue']);
    assert.equal(layered().prices(key, FACTS)[0], near, 'the entry is returned as the map gives it');
    assert.equal(costCall({ key, at, usage }, layered()).costNanoUsd, 7_000_000_000);
    assert.equal(costCall({ key, at, usage }, layered({ deployments: false })).costNanoUsd, 3_000_000_000);
    assert.equal(costCall({ key, at, usage }, layered({ deployments: false, overrides: false })).costNanoUsd, 1_000_000_000);
    // Whatever order a pricer lists them in.
    const listed = pricesFor(key, layered(), FACTS);
    assert.equal(costCall({ key, at, usage }, { prices: () => [...listed].reverse() }).source, 'deployment');
    assert.equal(costCall({ key, at, usage }, { prices: () => [listed[2]!, listed[1]!] }).source, 'override');
  });

  it('reports and ranks an installed deployment price as the deployment\'s, over the override and the catalogue', () => {
    // $7/M declared for the deployment, $3/M by the override, $1/M in the catalogue: 7, 3 or 1 billion nano a million tokens.
    const installed = installedDeploymentPrices(new Map([['dep-near', { input: { input: '7', output: '13' }, version: 'deployment:near' }]]));
    const key = { ...route, deploymentId: 'dep-near' };
    const pricer = createPricer(takePriceSnapshot({ deploymentPrices: installed, overrides: new Map([[priceKeyId('acme', 'lark-2'), override]]), catalogue }));
    assert.deepEqual(pricesFor(key, pricer, FACTS).map((entry) => [entry.source, entry.version]), [['deployment', 'deployment:near'], ['override', 'override:v'], ['catalogue', catalogue.at(route, FACTS)!.version]]);
    assert.deepEqual(costCall({ key, at, usage }, pricer), { costNanoUsd: 7_000_000_000, pricing: 'priced', source: 'deployment', version: 'deployment:near' });
    assert.deepEqual(installed.get('dep-near'), near);
    // The layer ranks a price, not its label: an index built by hand with another label is the deployment's all the same.
    const byHand = createPricer({ deploymentPrices: new Map([['dep-near', { ...near, source: 'catalogue' as const }]]), overrides: new Map([[priceKeyId('acme', 'lark-2'), override]]), catalogue });
    assert.deepEqual(costCall({ key, at, usage }, byHand), { costNanoUsd: 7_000_000_000, pricing: 'priced', source: 'deployment', version: 'deployment:near' });
  });

  it('prices a key that names no deployment, or one the map lacks, as before', () => {
    for (const key of [route, { ...route, deploymentId: 'dep-unlisted' }]) {
      assert.deepEqual(layered().prices(key, FACTS), layered({ deployments: false }).prices(route, FACTS), JSON.stringify(key));
      assert.deepEqual(costCall({ key, at, usage }, layered()), { costNanoUsd: 3_000_000_000, pricing: 'priced', source: 'override', version: 'override:v' }, JSON.stringify(key));
    }
    assert.deepEqual(costCall({ key: { provider: 'acme', model: 'lark-9', deploymentId: 'dep-unlisted' }, at, usage }, layered()), { costNanoUsd: 0, pricing: 'unpriced' });
  });



  it('prices a model billed within a call at the dispatched deployment\'s price only when it is the model that deployment serves', () => {
    const dispatched = { ...route, deploymentId: 'dep-near' };
    assert.equal(billedKey(dispatched, 'lark-2'), dispatched);
    assert.deepEqual(billedKey(dispatched, 'lark-2-mini'), { provider: 'acme', providerApiId: 'acme-chat', model: 'lark-2-mini' });
    assert.deepEqual(billedKey(route, 'lark-2-mini'), { provider: 'acme', providerApiId: 'acme-chat', model: 'lark-2-mini' });
    // The other model has no price of its own here: it is unpriced, never $7/M.
    assert.deepEqual(costCall({ key: billedKey(dispatched, 'lark-2-mini'), at, usage }, layered()), { costNanoUsd: 0, pricing: 'unpriced' });
  });
});

describe('pricing: the prices a gateway holds', () => {
  // A million tokens of input cost $7 at the price declared and $9 at any a caller puts in its place: 7 or 9 billion nano.
  const usage = { inputTokens: 1_000_000, outputTokens: 0 };
  const key = { provider: 'acme', model: 'lark-2', deploymentId: 'dep-near' };
  const declared = (): DeploymentPriceInput => ({ input: { input: '7', output: '13' }, version: 'deployment:near' });
  const declaredDearer = (): DeploymentPriceInput => ({ input: { input: '9', output: '13' }, version: 'deployment:dearer' });
  /** What the gateway holds for `declared()`: its input, the card compiled from it, and the deployment as its source. */
  const given = (): ResolvedPrice => ({ ...price('deployment', { input: '7', output: '13' }), version: 'deployment:near' });
  const dearer = (): ResolvedPrice => ({ ...price('deployment', { input: '9', output: '13' }), version: 'deployment:dearer' });
  const loose = (value: unknown) => value as Record<string, unknown>;
  const costOf = (prices: ReadonlyMap<string, ResolvedPrice>) => costCall({ key, at, usage }, createPricer(takePriceSnapshot({ deploymentPrices: prices })));
  const asGiven = { costNanoUsd: 7_000_000_000, pricing: 'priced', source: 'deployment', version: 'deployment:near' };


  it('hands out deployment prices nobody can change: an index with no mutators over prices frozen at every level', () => {
    const held = installedDeploymentPrices(new Map([['dep-near', declared()], ['dep-far', declaredDearer()]]));
    const entry = held.get('dep-near')!;
    const attempts: readonly (() => void)[] = [
      () => { (held as Map<string, ResolvedPrice>).set('dep-near', dearer()); },
      () => { (held as Map<string, ResolvedPrice>).delete('dep-near'); },
      () => { (held as Map<string, ResolvedPrice>).clear(); },
      () => { Map.prototype.set.call(held, 'dep-near', dearer()); },
      () => { Map.prototype.delete.call(held, 'dep-near'); },
      () => { Map.prototype.clear.call(held); },
      () => { loose(held)['get'] = () => dearer(); },
      () => { loose(entry)['card'] = dearer().card; },
      () => { loose(entry)['input'] = dearer().input; },
      () => { loose(entry)['version'] = 'deployment:dearer'; },
      () => { loose(entry)['source'] = 'catalogue'; },
      () => { loose(entry.input)['input'] = '9'; },
      () => { loose(entry.card)['base'] = dearer().card.base; },
      () => { loose(entry.card.base)['input'] = 9_000_000n; },
      () => { (entry.card.tiers as unknown[]).push({ ...dearer().card.base, aboveInputTokens: 1 }); },
      () => { loose(entry.card.toolCalls)['web_search'] = 1n; },
    ];
    for (const [index, attempt] of attempts.entries()) {
      assert.throws(attempt, TypeError, String(index));
      assert.deepEqual(costOf(held), asGiven, String(index));
    }
    // What iterating it yields is a fresh pair each time, over the same frozen prices.
    for (const pair of held) pair[1] = dearer();
    for (const pair of held.entries()) pair[1] = dearer();
    assert.deepEqual(costOf(held), asGiven);
    // It reads as the map it stands for.
    const visited: string[] = [];
    held.forEach((value, id, index) => visited.push(`${id}=${value.version}:${String(index === held)}`));
    assert.deepEqual([held.size, held.has('dep-far'), held.has('dep-none'), [...held.keys()], [...held.values()].map((value) => value.version), visited],
      [2, true, false, ['dep-near', 'dep-far'], ['deployment:near', 'deployment:dearer'], ['dep-near=deployment:near:true', 'dep-far=deployment:dearer:true']]);
    assert.equal(held.get('dep-near'), entry, 'one held price, never copied again for a lookup');
  });

  it('compiles a deployment\'s card from its declared input, as an override\'s is: a free price, tiers, cache rates and hosted-tool fees alike', () => {
    const rich: PriceCardInput = {
      input: '3', output: '11', cachedInput: '0.3', cacheWrite: '3.75', cacheWriteLong: '6', reasoningOutput: '12',
      tiers: [{ aboveInputTokens: 1_000, input: '5', output: '13', cachedInput: '0.5' }, { aboveInputTokens: 2_000, input: '6', output: '14' }, { aboveInputTokens: 3_000, input: '7', output: '15' }, { aboveInputTokens: 4_000, input: '8', output: '16' }],
      toolCalls: { web_search: '0.01' },
    };
    const held = installedDeploymentPrices(new Map([['dep-near', { input: rich, version: 'deployment:rich' }], ['dep-free', { input: FREE_PRICE, version: 'deployment:free' }]]));
    assert.deepEqual(held.get('dep-near'), { input: rich, card: card(rich), source: 'deployment', version: 'deployment:rich' });
    const pricer = createPricer(takePriceSnapshot({ deploymentPrices: held }));
    // 600 uncached at $3 a million, 100 cached at $0.3, 200 written at $3.75, 40 out at $11, 30 reasoning at $12, and two searches at a cent: 23,380,000,000 pico.
    const billed = { inputTokens: 900, outputTokens: 70, cachedInputTokens: 100, cacheCreationInputTokens: 200, reasoningOutputTokens: 30, toolCalls: { web_search: 2 } };
    assert.equal(600n * 3_000_000n + 100n * 300_000n + 200n * 3_750_000n + 40n * 11_000_000n + 30n * 12_000_000n + 2n * 10_000_000_000n, 23_380_000_000n);
    assert.deepEqual(costCall({ key, at, usage: billed }, pricer), { costNanoUsd: 23_380_000, pricing: 'priced', source: 'deployment', version: 'deployment:rich' });
    // Above the first tier only: 1,500 tokens in at 5 and 10 out at 13.
    assert.equal(costCall({ key, at, usage: { inputTokens: 1_500, outputTokens: 10 } }, pricer).costNanoUsd, 1_500 * 5_000 + 10 * 13_000);
    assert.deepEqual(costCall({ key: { ...key, deploymentId: 'dep-free' }, at, usage }, pricer), { costNanoUsd: 0, pricing: 'priced', source: 'deployment', version: 'deployment:free' });
  });

  it('refuses by its deployment id an entry whose input is not a price card, or whose version the spend store would not keep', () => {
    const whole = declared();
    const rate = { input: '9', output: '13' };
    const notAPrice: readonly (readonly [string, unknown])[] = [
      ['no entry', undefined],
      ['a card and no input', { card: given().card, source: 'deployment', version: 'v' }],
      ['an input with no output rate', { ...whole, input: { input: '7' } }],
      ['an input with a stray field', { ...whole, input: { ...whole.input, cachedInputs: '1' } }],
      ['an input with a rate that is no decimal string', { ...whole, input: { ...whole.input, output: 13 } }],
      ['an input with a negative rate', { ...whole, input: { ...whole.input, input: '-1' } }],
      ['an input with a tier at or below no tokens', { ...whole, input: { ...whole.input, tiers: [{ input: '0', output: '0', aboveInputTokens: -1 }] } }],
      ['an input whose tiers do not ascend', { ...whole, input: { ...whole.input, tiers: [{ ...rate, aboveInputTokens: 2_000_000 }, { input: '1', output: '13', aboveInputTokens: 10 }] } }],
      ['an input with a hole among its tiers', { ...whole, input: { ...whole.input, tiers: new Array<unknown>(1) } }],
      ['an input with more tiers than a price card takes', { ...whole, input: { ...whole.input, tiers: [1, 2, 3, 4, 5].map((step) => ({ ...rate, aboveInputTokens: step * 1_000 })) } }],
      ['an input holding something other than plain data', { ...whole, input: { ...whole.input, toolCalls: new Map() } }],
      ['no version', { input: whole.input }],
      ['an empty version', { input: whole.input, version: '' }],
      ['a version that is no string', { input: whole.input, version: 7 }],
      ['a version one character longer than the spend store keeps', { input: whole.input, version: 'v'.repeat(257) }],
      ['a version holding a NUL', { input: whole.input, version: 'deployment:\u0000' }],
      ['a version holding a lone surrogate', { input: whole.input, version: 'deployment:\uD800' }],
    ];
    for (const [what, entry] of notAPrice) {
      assert.throws(
        () => installedDeploymentPrices(new Map([['dep-near', declared()], ['dep-odd', entry as DeploymentPriceInput]])),
        (error: unknown) => error instanceof GatewayError && error.kind === 'Configuration' && error.message.includes('"dep-odd"') && !error.message.includes('"dep-near"'),
        what,
      );
    }
    for (const notAMap of [undefined, null, {}, [['dep-near', whole]]]) {
      assert.throws(() => installedDeploymentPrices(notAMap as never), (error: unknown) => error instanceof GatewayError && error.kind === 'Configuration', JSON.stringify(notAMap ?? String(notAMap)));
    }
    assert.equal(installedDeploymentPrices(new Map()).size, 0, 'no deployment with a price of its own is a map like any other');
    // The longest version the store keeps, and one holding a surrogate pair, are held as declared.
    for (const version of ['v'.repeat(256), 'deployment:\uD83D\uDD11']) {
      assert.equal(installedDeploymentPrices(new Map([['dep-near', { ...whole, version }]])).get('dep-near')?.version, version);
    }
  });

  // An entry declares its input and version and nothing else: a card, a source or a date beside them is refused, never read and never dropped.
  const zero = { input: 0n, output: 0n, cachedInput: 0n, cacheWrite: 0n, cacheWriteLong: 0n, reasoningOutput: 0n };
  const besideTheInput: readonly (readonly [string, string, () => Record<string, unknown>])[] = [
    ['a card compiled from another input', 'card', () => ({ card: dearer().card, source: 'catalogue' })],
    ['a card with a free tier below every request', 'card', () => ({ card: { ...given().card, tiers: [{ ...zero, aboveInputTokens: -1 }] }, source: 'catalogue' })],
    ['a card whose tiers do not ascend', 'card', () => ({ card: { ...given().card, tiers: [{ ...dearer().card.base, aboveInputTokens: 2_000_000 }, { ...card({ input: '1', output: '13' }).base, aboveInputTokens: 10 }] }, source: 'catalogue' })],
    ['a card with a hole among its tiers', 'card', () => ({ card: { ...given().card, tiers: new Array<unknown>(1) }, source: 'catalogue' })],
    ['the card its own input compiles to', 'card', () => ({ card: given().card })],
    ['a source', 'source', () => ({ source: 'deployment' })],
    ['a date to take effect from', 'effectiveFrom', () => ({ effectiveFrom: '2027-01-01' })],
    ['a field set to nothing', 'card', () => ({ card: undefined })],
  ];
  for (const [what, stray, beside] of besideTheInput) {
    it(`refuses by its deployment id an entry that carries anything beside its input and version: ${what}`, () => {
      assert.throws(
        () => installedDeploymentPrices(new Map([['dep-near', declared()], ['dep-odd', { ...declared(), ...beside() } as DeploymentPriceInput]])),
        (error: unknown) => error instanceof GatewayError && error.kind === 'Configuration' && error.message.includes('"dep-odd"') && !error.message.includes('"dep-near"')
          && error.message.includes(`${stray} is not a field of a deployment price`),
      );
    });
  }


  it('freezes a price at every level without changing what it bills: tiers, cache rates and hosted tools alike', () => {
    const input: PriceCardInput = {
      input: '3', output: '11', cachedInput: '0.3', cacheWrite: '3.75', cacheWriteLong: '6', reasoningOutput: '12',
      tiers: [{ aboveInputTokens: 1_000, input: '5', output: '13', cachedInput: '0.5' }],
      toolCalls: { web_search: '0.01' },
    };
    const original: ResolvedPrice = { input, card: card(input), source: 'override', version: 'override:v' };
    const frozen = frozenPrice(original);
    assert.deepEqual(frozen, original);
    const levels = [frozen, frozen.input, frozen.input.tiers, frozen.input.tiers?.[0], frozen.input.toolCalls, frozen.card, frozen.card.base, frozen.card.tiers, frozen.card.tiers[0], frozen.card.toolCalls];
    assert.deepEqual(levels.map((level) => Object.isFrozen(level)), levels.map(() => true));
    assert.ok(frozen !== original && frozen.card !== original.card && frozen.input !== original.input && !Object.isFrozen(original) && !Object.isFrozen(original.card.base), 'a copy: the price given is left as it was');
    for (const billed of [
      { inputTokens: 900, outputTokens: 70, cachedInputTokens: 100, cacheCreationInputTokens: 200, reasoningOutputTokens: 30, toolCalls: { web_search: 2 } },
      { inputTokens: 5_000, outputTokens: 70, cachedInputTokens: 100, cacheCreationInputTokens: 200, cacheCreationByTtl: [{ ttlSeconds: 3600, tokens: 200 }] },
    ]) {
      assert.equal(priceUsage(billed, frozen.card), priceUsage(billed, original.card), JSON.stringify(billed));
      assert.deepEqual(costCall({ key, at, usage: billed }, fixedPricer([frozen])), costCall({ key, at, usage: billed }, fixedPricer([original])));
    }
    // Below the tier: 600 uncached at 3, 100 cached at 0.3, 200 written at 3.75, 40 out at 11, 30 reasoning at 12, in millionths of a dollar a token, and two searches at a cent.
    assert.equal(priceUsage({ inputTokens: 900, outputTokens: 70, cachedInputTokens: 100, cacheCreationInputTokens: 200, reasoningOutputTokens: 30, toolCalls: { web_search: 2 } }, frozen.card),
      600n * 3_000_000n + 100n * 300_000n + 200n * 3_750_000n + 40n * 11_000_000n + 30n * 12_000_000n + 2n * 10_000_000_000n);
    assert.throws(() => frozenPrice({ ...original, card: { ...original.card, toolCalls: new Map() as never } }), TypeError, 'a price holds no value that cannot be frozen');
  });
});
