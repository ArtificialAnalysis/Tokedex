import { indexModelMetadata, rankingAsOfFor, scheduleEntryAt, sealArtifact, validateModelMetadataArtifact, type ModelMetadataArtifact, type ModelMetadataIndex, type ModelMetadataPrices } from '@tokedex/provider-configuration';
import { testCatalogueInstalledAuthority } from '../compiled/installed-authority.fixtures.js';
import type { InstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';

import { cataloguePrices, type CataloguePrices } from './catalogue-prices.js';
import { createPricer } from './pricer.js';
import type { PriceKey, Pricer } from './types.js';
import { contentDigest, type JsonValue } from '@tokedex/provider-configuration';

const ledgerDigest = (endpoints: ModelMetadataArtifact['endpoints']) => contentDigest('price-ledger.v1', {
  schemaVersion: 'price-ledger.v1', endpoints: endpoints.map(({ endpointId, schedule }) => ({ endpointId, entries: schedule })),
} as unknown as JsonValue);

/**
 * The rates the card rule applies to a call of `inputTokens`: the highest tier the input is above, else the base.
 * A rate a level omits falls back within that level: cache reads and writes to its input, an hour's write to its write.
 */
export function effectiveRates(card: Omit<ModelMetadataPrices, 'toolCalls'>, inputTokens: number) {
  const level = card.tiers.filter((tier) => inputTokens > tier.aboveInputTokens).at(-1) ?? card;
  const cacheWrite = level.cacheWrite ?? level.input;
  return { level, input: level.input, output: level.output, cachedInput: level.cachedInput ?? level.input, cacheWrite, cacheWriteLong: level.cacheWriteLong ?? cacheWrite };
}

/** A decimal USD rate in millionths: exact for the catalogue's rates. */
function micro(usd: string): bigint {
  const [whole, fraction = ''] = usd.split('.');
  if (fraction.length > 6) throw new Error(`${usd} has more than six decimal places`);
  return BigInt(`${whole}${fraction.padEnd(6, '0')}`);
}

/** What each count of tokens costs at its USD-per-million rate, summed and then rounded up to a nano-USD. */
export function tokenNano(...charges: readonly (readonly [tokens: number, usdPerMTok: string])[]): number {
  return Number((charges.reduce((sum, [tokens, rate]) => sum + BigInt(tokens) * micro(rate), 0n) + 999n) / 1000n);
}

/** A per-call USD fee in nano-USD. */
export function perCallNano(usd: string): number {
  return Number(micro(usd) * 1000n);
}

const DIGEST = (fill: string) => `sha256:${fill.repeat(64)}`;
const CAPTURED = { kind: 'capture', capturedAt: '2026-10-16' } as const;
const REVIEWED = { kind: 'reviewed', documentation: 'https://vendor.example/pricing', retrievedAt: '2026-10-16' } as const;

type Rate = number | string | null;
/** Route prices as a test writes them: numbers are spelled as decimals, absent cache rates are null. */
export interface FixturePrices {
  readonly input: Rate;
  readonly output: Rate;
  readonly cachedInput?: Rate;
  readonly cacheWrite?: Rate;
  readonly cacheWriteLong?: Rate;
  readonly tiers?: readonly ({ readonly aboveInputTokens: number } & Omit<FixturePrices, 'tiers' | 'toolCalls'>)[];
  readonly toolCalls?: ModelMetadataPrices['toolCalls'];
}

const decimal = (value: Rate | undefined) => (value === undefined || value === null ? null : String(value));
const rates = (prices: Omit<FixturePrices, 'tiers' | 'toolCalls'>) => ({
  input: decimal(prices.input)!, output: decimal(prices.output)!,
  cachedInput: decimal(prices.cachedInput), cacheWrite: decimal(prices.cacheWrite), cacheWriteLong: decimal(prices.cacheWriteLong),
});

/** An Endpoint's one card, as a test writes it: its prices at every instant. */
type InstalledEndpoint = Pick<ModelMetadataArtifact['endpoints'][number], 'endpointId' | 'prices' | 'sources'>;

/** Each card as its Endpoint's whole schedule, one entry with no known start. */
function undated(cards: readonly InstalledEndpoint[]): ModelMetadataArtifact['endpoints'] {
  return [...cards].sort((a, b) => (a.endpointId < b.endpointId ? -1 : 1))
    .map(({ endpointId, prices, sources }) => ({ endpointId, prices, sources, schedule: [{ start: { kind: 'unknown' as const }, prices, sources }] }));
}

/** A sealed synthetic model metadata artifact carrying only these Endpoints' prices. */
export function catalogueMetadata(priced: readonly { readonly endpointId: string; readonly prices: FixturePrices }[]): ModelMetadataIndex {
  const endpoints = undated(priced.map(({ endpointId, prices }) => {
    const tiers = (prices.tiers ?? []).map((tier) => ({ aboveInputTokens: tier.aboveInputTokens, ...rates(tier) }));
    const value = { ...rates(prices), tiers, toolCalls: prices.toolCalls ?? {} };
    return {
      endpointId,
      prices: value,
      sources: {
        rates: CAPTURED,
        ...(tiers.length > 0 ? { tiers: CAPTURED } : {}),
        ...(value.cacheWriteLong !== null || tiers.some((tier) => tier.cacheWriteLong !== null) ? { cacheWriteLong: REVIEWED } : {}),
        ...(Object.keys(value.toolCalls).length > 0 ? { toolCalls: REVIEWED } : {}),
      },
    };
  }));
  return indexModelMetadata(validateModelMetadataArtifact(sealArtifact('model-metadata.v3', {
    schemaVersion: 'model-metadata.v3',
    revisionInputs: {
      metadataSnapshotDigest: endpoints.length === 0 ? null : DIGEST('a'),
      projectionDigest: DIGEST('c'),
      priceLedgerDigest: ledgerDigest(endpoints),
      generatorContractVersion: 'model-metadata-generator.v5',
    },
    priceUnit: 'usd-per-million-tokens',
    qualityMetric: 'aa-intelligence-index.v5',
    rankingAsOf: rankingAsOfFor(endpoints),
    endpoints,
    models: [],
  })));
}

/** One route per entry, each its own Endpoint `<providerApiId>--<upstreamModelId>`. */
export function catalogueOf(routes: readonly { readonly providerApiId: string; readonly upstreamModelId: string; readonly prices: FixturePrices }[]): CataloguePrices {
  const deployments = routes.map((route) => ({ ...route, endpointId: `${route.providerApiId}--${route.upstreamModelId}` }));
  return cataloguePrices(catalogueMetadata(deployments), deployments)!;
}

/** `installed`'s metadata, or the full test catalogue's, with its Endpoints' cards edited, each then its Endpoint's whole schedule, and resealed. */
export function installedMetadataWith(edit: (endpoints: InstalledEndpoint[]) => InstalledEndpoint[],
  installed: Pick<InstalledCompiledGatewayAuthority, 'authoring'> = testCatalogueInstalledAuthority()): ModelMetadataIndex {
  const { revision: _revision, contentDigest: _contentDigest, ...body } = structuredClone(installed.authoring.modelMetadata) as ModelMetadataArtifact;
  const endpoints = undated(edit(body.endpoints.map(({ endpointId, prices, sources }) => ({ endpointId, prices, sources }))));
  return indexModelMetadata(validateModelMetadataArtifact(sealArtifact('model-metadata.v3', { ...body, revisionInputs: { ...body.revisionInputs, priceLedgerDigest: ledgerDigest(endpoints) }, rankingAsOf: rankingAsOfFor(endpoints), endpoints })));
}

/** One price of an Endpoint's schedule as a test writes it: USD per million tokens from `from` on, in epoch milliseconds, or with no known start. */
export interface FixtureScheduleEntry {
  readonly from?: number;
  readonly input: string;
  readonly output: string;
  readonly offPeak?: ModelMetadataArtifact['endpoints'][number]['schedule'][number]['offPeak'];
}

/**
 * `installed`'s metadata, or the full test catalogue's, in which each named Endpoint carries these schedule entries, in
 * order, each captured on the day it starts, and every other Endpoint keeps its own schedule; resealed. An Endpoint the
 * metadata does not have is added. Each Endpoint lists the card of its entry in effect at the metadata's `rankingAsOf`,
 * as generation writes it.
 */
export function scheduledMetadata(schedules: Readonly<Record<string, readonly FixtureScheduleEntry[]>>,
  installed: Pick<InstalledCompiledGatewayAuthority, 'authoring'> = testCatalogueInstalledAuthority()): ModelMetadataIndex {
  const { revision: _revision, contentDigest: _contentDigest, ...body } = structuredClone(installed.authoring.modelMetadata) as ModelMetadataArtifact;
  const scheduled = [
    ...body.endpoints.filter((endpoint) => schedules[endpoint.endpointId] === undefined).map(({ endpointId, schedule }) => ({ endpointId, schedule })),
    ...Object.entries(schedules).map(([endpointId, entries]) => ({
      endpointId,
      schedule: entries.map(({ from, input, output, offPeak }) => ({
        start: from === undefined ? { kind: 'unknown' as const } : { kind: 'first-observed' as const, at: new Date(from).toISOString() },
        prices: { input, output, cachedInput: null, cacheWrite: null, cacheWriteLong: null, tiers: [], toolCalls: {} },
        sources: { rates: from === undefined ? CAPTURED : { kind: 'capture' as const, capturedAt: new Date(from).toISOString().slice(0, 10) } },
        ...(offPeak === undefined ? {} : { offPeak }),
      })),
    })),
  ].sort((a, b) => (a.endpointId < b.endpointId ? -1 : 1));
  const rankingAsOf = rankingAsOfFor(scheduled);
  const endpoints = scheduled.map(({ endpointId, schedule }) => {
    const listed = scheduleEntryAt(schedule, Date.parse(rankingAsOf!))!;
    return { endpointId, prices: listed.prices, sources: listed.sources, schedule };
  });
  return indexModelMetadata(validateModelMetadataArtifact(sealArtifact('model-metadata.v3', { ...body, revisionInputs: { ...body.revisionInputs, priceLedgerDigest: ledgerDigest(endpoints) }, rankingAsOf, endpoints })));
}

/** A flat captured price of `usdPerMTok` for input and output, nothing else. */
export function flatEndpoint(endpointId: string, usdPerMTok: string): InstalledEndpoint {
  return {
    endpointId,
    prices: { input: usdPerMTok, output: usdPerMTok, cachedInput: null, cacheWrite: null, cacheWriteLong: null, tiers: [], toolCalls: {} },
    sources: { rates: CAPTURED },
  };
}

/** An instant a test prices at when its prices do not move: 2026-10-16T00:00:00Z. */
export const PRICED_AT = Date.UTC(2026, 9, 16);

/** A pricer and key for a catalogue that lists only `model`, on OpenAI Chat Completions, settled at `PRICED_AT`: the pricing a span is costed by. */
export function cataloguePricing(model: string, prices: FixturePrices): { readonly pricer: Pricer; readonly settledAt: () => number; readonly key: () => PriceKey } {
  const catalogue = catalogueOf([{ providerApiId: 'openai-chat', upstreamModelId: model, prices }]);
  return { pricer: createPricer({ catalogue }), settledAt: () => PRICED_AT, key: () => ({ provider: 'openai', providerApiId: 'openai-chat', model }) };
}
