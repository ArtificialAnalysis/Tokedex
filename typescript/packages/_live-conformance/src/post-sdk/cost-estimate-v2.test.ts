import assert from 'node:assert/strict';
import { test } from 'vitest';
import { getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import { getModelMetadataSnapshot } from '@tokedex/provider-runtime-assets/model-metadata';
const MODEL_METADATA_SNAPSHOT = getModelMetadataSnapshot();
import { contentDigest } from '@tokedex/provider-configuration';
import { cardInputOf, compilePriceCard, nanoFromPicoCeil, priceUsage, type PricedUsage } from '@tokedex/provider-configuration/pricing';
import { assertAccountingPlanV3 } from './call-accounting-v3.js';
import { estimateStandardTokenCostV2 as estimate, POST_SDK_RATE_SNAPSHOT_DIGEST_V2 as digest } from './cost-estimate-v2.js';

const SHIPPED = COMPILED_PROVIDER_CONFIGURATION.contentDigest;
const priceOf = (endpointId: string) => MODEL_METADATA_SNAPSHOT.endpoints.find((entry) => entry.endpointId === endpointId)?.prices;
// A route's Endpoint, stated from the deployments apart from standardTokenRouteV2: the one priced Endpoint
// whose deployments serve the provider's model on that dialect, or none when there are several.
function endpointOf(providerId: string, providerDialectId: string, upstreamModelId: string) {
  const endpointIds = [...new Set(COMPILED_PROVIDER_CONFIGURATION.deployments
    .filter((d) => d.providerId === providerId && d.upstreamModelId === upstreamModelId && d.operations.some((operation) => operation.providerDialectId === providerDialectId))
    .map((d) => d.endpointId))];
  return endpointIds.length === 1 && priceOf(endpointIds[0]!) !== undefined ? endpointIds[0] : undefined;
}
// Routes picked by the trait each case needs, from what ships: the estimator prices only the shipped catalogue.
function routed(providerId: string, providerDialectIds: readonly string[], card: (prices: NonNullable<ReturnType<typeof priceOf>>) => boolean) {
  for (const upstreamModelId of new Set(COMPILED_PROVIDER_CONFIGURATION.deployments.filter((d) => d.providerId === providerId).map((d) => d.upstreamModelId))) {
    const endpoints = providerDialectIds.map((providerDialectId) => endpointOf(providerId, providerDialectId, upstreamModelId));
    const prices = endpoints[0] === undefined ? undefined : priceOf(endpoints[0]);
    if (endpoints.every((endpoint) => endpoint !== undefined) && prices !== undefined && card(prices)) return { upstreamModelId, endpoints: endpoints as string[] };
  }
  throw new Error(`the shipped catalogue has no ${providerId} route with the needed trait`);
}
const OPENAI = routed('openai', ['openai.responses', 'openai.chat-completions'], (prices) => prices.cacheWrite !== null && prices.tiers.length > 0);
const ANTHROPIC = routed('anthropic', ['anthropic.messages'], (prices) => prices.cacheWrite !== null && prices.cacheWriteLong !== null);
const GOOGLE = routed('google', ['google.generate-content'], () => true);
const openai = { compiledConfigurationDigest: SHIPPED, providerId: 'openai', upstreamModelId: OPENAI.upstreamModelId, providerDialectId: 'openai.responses', standardTextBillingContext: true, usageComplete: true, quantities: { inputTokens: 1_000, outputTokens: 50, cachedReadTokens: 100, cacheWriteTokens: 200, reasoningTokens: 20 } };
const anthropic = { ...openai, providerId: 'anthropic', upstreamModelId: ANTHROPIC.upstreamModelId, providerDialectId: 'anthropic.messages', quantities: { inputTokens: 1_000, outputTokens: 50, cachedReadTokens: 100, cacheWrite5mTokens: 200, cacheWrite1hTokens: 30, reasoningTokens: 20 } };
const google = { ...openai, providerId: 'google', upstreamModelId: GOOGLE.upstreamModelId, providerDialectId: 'google.generate-content', quantities: { inputTokens: 1_000, outputTokens: 50, cachedReadTokens: 100, reasoningTokens: 20 } };

// The native partitions, stated from the estimator's contract: OpenAI and Google input include cached input,
// Anthropic input excludes cache reads and writes, Google output excludes thoughts.
const usage = {
  openai: { inputTokens: 1_000, cachedInputTokens: 100, cacheCreationInputTokens: 200, outputTokens: 50 },
  anthropic: { inputTokens: 1_000 + 100 + 230, cachedInputTokens: 100, cacheCreationInputTokens: 230, cacheCreationByTtl: [{ ttlSeconds: 300, tokens: 200 }, { ttlSeconds: 3600, tokens: 30 }], outputTokens: 50 },
  google: { inputTokens: 1_000, cachedInputTokens: 100, outputTokens: 50 + 20 },
} satisfies Record<string, PricedUsage>;
const expectedNano = (endpointId: string, priced: PricedUsage) => Number(nanoFromPicoCeil(priceUsage(priced, compilePriceCard(cardInputOf(priceOf(endpointId)!), endpointId))));
const AMOUNTS = {
  openaiResponses: expectedNano(OPENAI.endpoints[0]!, usage.openai),
  openaiChat: expectedNano(OPENAI.endpoints[1]!, usage.openai),
  anthropic: expectedNano(ANTHROPIC.endpoints[0]!, usage.anthropic),
  google: expectedNano(GOOGLE.endpoints[0]!, usage.google),
};

test('native billing partitions price cached input and reasoning exactly once across four catalogue routes', () => {
  assert.ok(Object.values(AMOUNTS).every((amount) => amount > 0));
  assert.deepEqual(estimate({ ...openai, providerDialectId: 'openai.responses' }), { status: 'estimated', rateSnapshotDigest: digest, profileId: OPENAI.endpoints[0], amountNanoUsd: AMOUNTS.openaiResponses });
  assert.deepEqual(estimate({ ...openai, providerDialectId: 'openai.chat-completions' }), { status: 'estimated', rateSnapshotDigest: digest, profileId: OPENAI.endpoints[1], amountNanoUsd: AMOUNTS.openaiChat });
  assert.deepEqual(estimate(anthropic), { status: 'estimated', rateSnapshotDigest: digest, profileId: ANTHROPIC.endpoints[0], amountNanoUsd: AMOUNTS.anthropic });
  assert.deepEqual(estimate(google), { status: 'estimated', rateSnapshotDigest: digest, profileId: GOOGLE.endpoints[0], amountNanoUsd: AMOUNTS.google });
});

test('missing billing dimensions and incomplete usage never become zero cost', () => {
  for (const input of [openai, anthropic, google]) {
    assert.deepEqual(estimate({ ...input, usageComplete: false }), { status: 'unavailable', reason: 'incomplete-usage' });
    assert.deepEqual(estimate({ ...input, quantities: { inputTokens: 10, outputTokens: 2 } }), { status: 'unavailable', reason: 'missing-billing-quantities' });
  }
  for (const [input, key] of [[openai, 'cacheWriteTokens'], [anthropic, 'cacheWrite5mTokens'], [anthropic, 'cacheWrite1hTokens'], [google, 'reasoningTokens']] as const) {
    const quantities: Record<string, number> = { ...input.quantities };
    delete quantities[key];
    assert.deepEqual(estimate({ ...input, quantities }), { status: 'unavailable', reason: 'missing-billing-quantities' });
  }
});

test('unsupported routes and billing modes stay unpriced, and a long-context request is priced at its catalogue tier', () => {
  assert.deepEqual(estimate({ ...openai, upstreamModelId: 'another-model' }), { status: 'unavailable', reason: 'unsupported-route' });
  assert.deepEqual(estimate({ ...openai, providerDialectId: 'anthropic.messages' }), { status: 'unavailable', reason: 'unsupported-route' });
  assert.deepEqual(estimate({ ...openai, standardTextBillingContext: false }), { status: 'unavailable', reason: 'unsupported-billing-context' });
  const amount = (inputTokens: number) => {
    const result = estimate({ ...openai, quantities: { ...openai.quantities, inputTokens } });
    return result.status === 'estimated' ? result.amountNanoUsd : result.reason;
  };
  // Above a tier's threshold the whole request moves to that tier's rates (USD per million is nano-USD per token).
  const prices = priceOf(OPENAI.endpoints[0]!)!;
  const nano = (usdPerMillion: string | null) => Number(usdPerMillion) * 1_000;
  const atRates = (inputTokens: number, rates: { input: string; cachedInput: string | null; cacheWrite: string | null; output: string }) =>
    Math.ceil((inputTokens - 300) * nano(rates.input) + 100 * nano(rates.cachedInput) + 200 * nano(rates.cacheWrite) + 50 * nano(rates.output));
  const threshold = prices.tiers[0]!.aboveInputTokens;
  assert.equal(amount(threshold), atRates(threshold, prices));
  assert.equal(amount(threshold + 1), atRates(threshold + 1, prices.tiers[0]!));
});

test('a plan bound to another compiled configuration is never estimated, and paid accounting refuses it up front', () => {
  const other = `sha256:${'0'.repeat(64)}`;
  for (const input of [openai, anthropic, google]) assert.deepEqual(estimate({ ...input, compiledConfigurationDigest: other }), { status: 'unavailable', reason: 'unbound-configuration' });
  assert.throws(() => assertAccountingPlanV3([], other), /bind the compiled configuration/u);
  assert.doesNotThrow(() => assertAccountingPlanV3([], SHIPPED));
});
