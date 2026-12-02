import { getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import { getModelMetadataSnapshot, createTrustedModelMetadata } from '@tokedex/provider-runtime-assets/model-metadata';
const MODEL_METADATA_SNAPSHOT = getModelMetadataSnapshot();
import { contentDigest } from '@tokedex/provider-configuration';
import { MAX_PRICED_TOKENS, cardInputOf, compilePriceCard, nanoFromPicoCeil, priceUsage, type PricedUsage } from '@tokedex/provider-configuration/pricing';
import * as z from 'zod';

const METADATA = createTrustedModelMetadata(MODEL_METADATA_SNAPSHOT);

/**
 * Every estimate is priced from the shipped catalogue: its model metadata
 * gives the price, its compiled configuration the route. The recorded digest
 * binds both.
 */
export const POST_SDK_RATE_SNAPSHOT_DIGEST_V2 = contentDigest('post-sdk.rate-snapshot.v2', {
  modelMetadataContentDigest: METADATA.modelMetadataContentDigest,
  compiledConfigurationDigest: COMPILED_PROVIDER_CONFIGURATION.contentDigest,
});

/** Whether a run's plan is bound to the compiled configuration this estimator routes by. */
export function estimatesConfigurationV2(compiledConfigurationDigest: string): boolean {
  return compiledConfigurationDigest === COMPILED_PROVIDER_CONFIGURATION.contentDigest;
}

/**
 * The catalogue Endpoint a native call was billed on: the one Endpoint whose
 * deployments serve this upstream model for this provider in this dialect.
 * Undefined when none does, when two do, or when the catalogue has no price.
 */
export function standardTokenRouteV2(
  route: { readonly providerId: string; readonly providerDialectId: string; readonly upstreamModelId: string },
  deployments: readonly (typeof COMPILED_PROVIDER_CONFIGURATION.deployments)[number][] = COMPILED_PROVIDER_CONFIGURATION.deployments,
): string | undefined {
  const endpointIds = new Set(deployments
    .filter((deployment) => deployment.providerId === route.providerId && deployment.upstreamModelId === route.upstreamModelId
      && deployment.operations.some((operation) => operation.providerDialectId === route.providerDialectId))
    .map((deployment) => deployment.endpointId));
  const [endpointId] = endpointIds;
  return endpointIds.size === 1 && METADATA.price(endpointId!) !== undefined ? endpointId : undefined;
}

const Counter = z.number().int().nonnegative().max(1_000_000_000);
/** Presence is evidence. No omitted counter is defaulted to zero. */
export const NativeBillingQuantitiesV2Schema = z.strictObject({
  inputTokens: Counter,
  outputTokens: Counter,
  cachedReadTokens: Counter.optional(),
  cacheWriteTokens: Counter.optional(),
  cacheWrite5mTokens: Counter.optional(),
  cacheWrite1hTokens: Counter.optional(),
  reasoningTokens: Counter.optional(),
  totalTokens: Counter.optional(),
  cacheCreationInputTokens: Counter.optional(),
});
export type NativeBillingQuantitiesV2 = z.infer<typeof NativeBillingQuantitiesV2Schema>;
export type StandardTokenEstimateV2 =
  | { readonly status: 'estimated'; readonly rateSnapshotDigest: string; readonly profileId: string; readonly amountNanoUsd: number }
  | { readonly status: 'unavailable'; readonly reason: 'unbound-configuration' | 'unsupported-route' | 'unsupported-billing-context' | 'incomplete-usage' | 'invalid-quantities' | 'missing-billing-quantities' };

/** Pure calculation. Callers must establish these facts from the sealed request
 * and native response; this function does not authorize or execute a paid call.
 * OpenAI/Google input includes cached input; Anthropic input excludes it.
 * Google output excludes thoughts; OpenAI/Anthropic output already includes them.
 * The usage is priced as the gateway prices it, against the catalogue route's
 * card, tiers included; `profileId` names that route's Endpoint. A plan bound
 * to another compiled configuration is not estimated: its routes may differ.
 */
export function estimateStandardTokenCostV2(input: {
  readonly compiledConfigurationDigest: string;
  readonly providerId: string;
  readonly providerDialectId: string;
  readonly upstreamModelId: string;
  readonly standardTextBillingContext: boolean;
  readonly usageComplete: boolean;
  readonly quantities: unknown;
}): StandardTokenEstimateV2 {
  if (!estimatesConfigurationV2(input.compiledConfigurationDigest)) return { status: 'unavailable', reason: 'unbound-configuration' };
  const endpointId = standardTokenRouteV2(input);
  if (endpointId === undefined) return { status: 'unavailable', reason: 'unsupported-route' };
  if (!input.standardTextBillingContext) return { status: 'unavailable', reason: 'unsupported-billing-context' };
  if (!input.usageComplete) return { status: 'unavailable', reason: 'incomplete-usage' };
  const parsed = NativeBillingQuantitiesV2Schema.safeParse(input.quantities);
  if (!parsed.success) return { status: 'unavailable', reason: 'invalid-quantities' };
  const q = parsed.data;
  if (q.cachedReadTokens === undefined) return { status: 'unavailable', reason: 'missing-billing-quantities' };
  let usage: PricedUsage;
  if (input.providerId === 'openai') {
    if (q.cacheWriteTokens === undefined) return { status: 'unavailable', reason: 'missing-billing-quantities' };
    if (q.cacheCreationInputTokens !== undefined || q.cacheWrite5mTokens !== undefined || q.cacheWrite1hTokens !== undefined || q.cachedReadTokens + q.cacheWriteTokens > q.inputTokens || (q.reasoningTokens !== undefined && q.reasoningTokens > q.outputTokens) || (q.totalTokens !== undefined && q.totalTokens !== q.inputTokens + q.outputTokens)) return { status: 'unavailable', reason: 'invalid-quantities' };
    usage = { inputTokens: q.inputTokens, cachedInputTokens: q.cachedReadTokens, cacheCreationInputTokens: q.cacheWriteTokens, outputTokens: q.outputTokens };
  } else if (input.providerId === 'anthropic') {
    if (q.cacheWrite5mTokens === undefined || q.cacheWrite1hTokens === undefined) return { status: 'unavailable', reason: 'missing-billing-quantities' };
    if (q.totalTokens !== undefined || q.cacheWriteTokens !== undefined || (q.reasoningTokens !== undefined && q.reasoningTokens > q.outputTokens) || (q.cacheCreationInputTokens !== undefined && q.cacheCreationInputTokens !== q.cacheWrite5mTokens + q.cacheWrite1hTokens)) return { status: 'unavailable', reason: 'invalid-quantities' };
    const writes = q.cacheWrite5mTokens + q.cacheWrite1hTokens;
    usage = {
      inputTokens: q.inputTokens + q.cachedReadTokens + writes, cachedInputTokens: q.cachedReadTokens, cacheCreationInputTokens: writes,
      cacheCreationByTtl: [{ ttlSeconds: 300, tokens: q.cacheWrite5mTokens }, { ttlSeconds: 3600, tokens: q.cacheWrite1hTokens }], outputTokens: q.outputTokens,
    };
  } else {
    if (q.reasoningTokens === undefined) return { status: 'unavailable', reason: 'missing-billing-quantities' };
    if (q.cacheCreationInputTokens !== undefined || q.cacheWriteTokens !== undefined || q.cacheWrite5mTokens !== undefined || q.cacheWrite1hTokens !== undefined || q.cachedReadTokens > q.inputTokens || (q.totalTokens !== undefined && q.totalTokens !== q.inputTokens + q.outputTokens + q.reasoningTokens)) return { status: 'unavailable', reason: 'invalid-quantities' };
    usage = { inputTokens: q.inputTokens, cachedInputTokens: q.cachedReadTokens, outputTokens: q.outputTokens + q.reasoningTokens };
  }
  // The shared pricing clamps a larger count, which would undercharge it.
  if (usage.inputTokens > MAX_PRICED_TOKENS || usage.outputTokens > MAX_PRICED_TOKENS) return { status: 'unavailable', reason: 'invalid-quantities' };
  const nano = nanoFromPicoCeil(priceUsage(usage, compilePriceCard(cardInputOf(METADATA.price(endpointId)!), endpointId)));
  if (nano > BigInt(Number.MAX_SAFE_INTEGER)) return { status: 'unavailable', reason: 'invalid-quantities' };
  return { status: 'estimated', rateSnapshotDigest: POST_SDK_RATE_SNAPSHOT_DIGEST_V2, profileId: endpointId, amountNanoUsd: Number(nano) };
}

/** A priced subtotal is never presented as a full estimate when calls are missing. */
export function totalStandardTokenEstimatesV2(estimates: readonly StandardTokenEstimateV2[]) {
  let subtotalNanoUsd = 0;
  let pricedCalls = 0;
  for (const estimate of estimates) {
    if (estimate.status !== 'estimated') continue;
    if (estimate.rateSnapshotDigest !== POST_SDK_RATE_SNAPSHOT_DIGEST_V2 || !Number.isSafeInteger(estimate.amountNanoUsd) || estimate.amountNanoUsd < 0 || METADATA.price(estimate.profileId) === undefined) throw new Error('invalid standard token estimate');
    subtotalNanoUsd += estimate.amountNanoUsd;
    if (!Number.isSafeInteger(subtotalNanoUsd)) throw new Error('standard token subtotal exceeds exact integer range');
    pricedCalls += 1;
  }
  const unpricedCalls = estimates.length - pricedCalls;
  return Object.freeze({ currency: 'USD' as const, unit: 'nano-usd' as const, pricedCalls, unpricedCalls, subtotalNanoUsd, estimatedTotalNanoUsd: unpricedCalls === 0 ? subtotalNanoUsd : null, actualBilledTotalNanoUsd: null });
}
