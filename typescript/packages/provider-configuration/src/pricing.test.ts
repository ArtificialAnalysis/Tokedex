import { strict as assert } from 'node:assert';
import { describe, it } from 'vitest';

import { FREE_PRICE, cardInputOf, compilePriceCard, isFreeCard, nanoFromPicoCeil, parsePriceCardInput, PriceCardError, priceUsage, pricesHostedTools, type PriceCardInput } from './pricing.js';
import { parseUsdPerCall, parseUsdPerMTok } from './model-metadata.js';

const card = (input: PriceCardInput) => compilePriceCard(input);
const nano = (pico: bigint) => Number(nanoFromPicoCeil(pico));

describe('pricing: decimals', () => {
  it('parse a canonical USD-per-million decimal exactly into pico-USD a token', () => {
    assert.equal(parseUsdPerMTok('1'), 1_000_000n);
    assert.equal(parseUsdPerMTok('0.175'), 175_000n);
    assert.equal(parseUsdPerMTok('0.000001'), 1n);
    assert.equal(parseUsdPerMTok('9999999.999999'), 9_999_999_999_999n);
    for (const bad of ['', '01', '1.', '.5', '1.0000001', '-1', '1e3', ' 1', 1 as unknown as string]) assert.equal(parseUsdPerMTok(bad), undefined, String(bad));
  });

  it('price each hosted tool call at its own fee, strictly parsed, and a tool no fee names at nothing', () => {
    assert.equal(parseUsdPerCall('0.01'), 10_000_000_000n);
    assert.equal(parseUsdPerCall('9999.999999'), 9_999_999_999_000_000n);
    for (const bad of ['', '10000', '0.0000001', '-1', 1 as unknown as string]) assert.equal(parseUsdPerCall(bad), undefined, String(bad));
    const searching = { input: '1', output: '1', toolCalls: { web_search: '0.01' } };
    assert.deepEqual(parsePriceCardInput(searching), searching);
    assert.throws(() => parsePriceCardInput({ input: '1', output: '1', toolCalls: { web_fetch: '0.01' } }), PriceCardError);
    assert.throws(() => parsePriceCardInput({ input: '1', output: '1', toolCalls: { web_search: 0.01 } }), PriceCardError);
    // One token each way at $1/M, three searches at a cent, and a file search the card does not price.
    assert.equal(nano(priceUsage({ inputTokens: 1, outputTokens: 1, toolCalls: { web_search: 3, file_search: 2 } }, card(searching))), 2_000 + 30_000_000);
    assert.equal(pricesHostedTools(card(searching), ['web_search']), true);
    assert.equal(pricesHostedTools(card(searching), ['web_search', 'code_interpreter']), false);
    assert.equal(isFreeCard(card({ ...FREE_PRICE, toolCalls: { web_search: '0.01' } })), false, 'a card that charges for a tool is not free');
  });

  it('round a call up to a whole nano-USD, never down', () => {
    assert.equal(nanoFromPicoCeil(0n), 0n);
    assert.equal(nanoFromPicoCeil(1n), 1n);
    assert.equal(nanoFromPicoCeil(1000n), 1n);
    assert.equal(nanoFromPicoCeil(1001n), 2n);
  });

  it('refuse a card with an unknown field, a float, or descending tiers', () => {
    assert.deepEqual(parsePriceCardInput({ input: '1', output: '2', cachedInput: '0.1' }), { input: '1', output: '2', cachedInput: '0.1' });
    assert.throws(() => parsePriceCardInput({ input: '1', output: '2', cachedInput: '0.1', cachedinput: '0.1' }), PriceCardError);
    assert.throws(() => parsePriceCardInput({ input: 1, output: '2' }), PriceCardError);
    assert.throws(() => parsePriceCardInput({ input: '1' }), PriceCardError);
    assert.throws(() => parsePriceCardInput({ input: '1', output: '2', tiers: [{ aboveInputTokens: 200, input: '2', output: '3' }, { aboveInputTokens: 100, input: '3', output: '4' }] }), PriceCardError);
    assert.equal(isFreeCard(card(FREE_PRICE)), true);
    assert.equal(isFreeCard(card({ input: '0', output: '0.000001' })), false);
  });
});

describe('pricing: priceUsage (gross input)', () => {
  const opus = card({ input: '5', output: '25', cachedInput: '0.5', cacheWrite: '6.25', cacheWriteLong: '10' });



  it('prices writes by TTL only with a complete breakdown', () => {
    const usage = { inputTokens: 1000, outputTokens: 0, cacheCreationInputTokens: 1000 };
    assert.equal(priceUsage({ ...usage, cacheCreationByTtl: [{ ttlSeconds: 300, tokens: 400 }, { ttlSeconds: 3600, tokens: 600 }] }, opus), 400n * 6_250_000n + 600n * 10_000_000n);
    assert.equal(priceUsage({ ...usage, cacheCreationByTtl: [{ ttlSeconds: 3600, tokens: 600 }] }, opus), 1000n * 6_250_000n, 'a partial breakdown is ignored');
  });


  it('reprices the whole request above a long-context threshold, strictly above it', () => {
    const tiered = card({ input: '2', output: '12', cachedInput: '0.2', tiers: [{ aboveInputTokens: 200_000, input: '4', output: '18', cachedInput: '0.4' }] });
    assert.equal(priceUsage({ inputTokens: 200_000, outputTokens: 1 }, tiered), 200_000n * 2_000_000n + 12_000_000n);
    assert.equal(priceUsage({ inputTokens: 200_001, outputTokens: 1 }, tiered), 200_001n * 4_000_000n + 18_000_000n);
  });

});

describe('pricing: a catalogue price as a card', () => {
  it('drops null cache rates so they fall back as an absent card field does, and keeps tiers and tool fees', () => {
    const input = cardInputOf({
      input: '2', output: '10', cachedInput: '0.2', cacheWrite: null, cacheWriteLong: null,
      tiers: [{ aboveInputTokens: 272_000, input: '4', output: '15', cachedInput: '0.4', cacheWrite: null, cacheWriteLong: '8' }],
      toolCalls: { web_search: '0.01' },
    });
    assert.deepEqual(input, {
      input: '2', output: '10', cachedInput: '0.2',
      tiers: [{ aboveInputTokens: 272_000, input: '4', output: '15', cachedInput: '0.4', cacheWriteLong: '8' }],
      toolCalls: { web_search: '0.01' },
    });
    assert.deepEqual(cardInputOf({ input: '1', output: '1', cachedInput: null, cacheWrite: null, cacheWriteLong: null, tiers: [], toolCalls: {} }), { input: '1', output: '1' });
  });
});
