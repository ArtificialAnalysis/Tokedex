import * as z from 'zod';

import { assertArtifactDigest } from './artifact-digests.js';
import { canonicalJson, derivedOnce, freezeJson, isFrozenJson, type JsonValue } from './canonical-json.js';
import { ContentDigestSchema, OpaqueIdSchema, OutputTokensPerSecondSchema, ReasoningEffortSchema, RegistryIdSchema } from './schemas.js';
import { assertSecretFreeArtifact } from './secret-safety.js';

export const MODEL_METADATA_DOMAIN = 'model-metadata.v3';

/** The quality measure the metadata seals, pinned to one index version. */
export const AA_INTELLIGENCE_INDEX_METRIC = 'aa-intelligence-index.v5';

// USD decimals: no sign or exponent, no leading zero, at most six places. A
// price becomes an exact integer of pico-USD, so no float ever holds money.
const USD_PER_MTOK = /^(0|[1-9]\d{0,6})(?:\.(\d{1,6}))?$/;
const USD_PER_CALL = /^(0|[1-9]\d{0,3})(?:\.(\d{1,6}))?$/;
const PICO_PER_USD = 1_000_000_000_000n;
const PICO_PER_TOKEN_PER_USD_PER_MTOK = 1_000_000n;

function parseDecimal(pattern: RegExp, value: unknown, unit: bigint): bigint | undefined {
  if (typeof value !== 'string') return undefined;
  const match = pattern.exec(value);
  if (match === null) return undefined;
  const fraction = BigInt((match[2] ?? '').padEnd(6, '0'));
  return BigInt(match[1]!) * unit + fraction * (unit / 1_000_000n);
}

/** USD per million tokens as pico-USD per token; undefined when it is not such a decimal. */
export function parseUsdPerMTok(value: unknown): bigint | undefined {
  return parseDecimal(USD_PER_MTOK, value, PICO_PER_TOKEN_PER_USD_PER_MTOK);
}

/** An exact input/output price blend. The common divisor is omitted for ordering. */
export function blendedTokenPrice(price: { readonly input: string; readonly output: string } | undefined, blend: { readonly inputWeight: number; readonly outputWeight: number }): bigint | undefined {
  if (price === undefined) return undefined;
  const input = parseUsdPerMTok(price.input);
  const output = parseUsdPerMTok(price.output);
  return input === undefined || output === undefined ? undefined : BigInt(blend.inputWeight) * input + BigInt(blend.outputWeight) * output;
}

/** USD per call as pico-USD per call; undefined when it is not such a decimal. */
export function parseUsdPerCall(value: unknown): bigint | undefined {
  return parseDecimal(USD_PER_CALL, value, PICO_PER_USD);
}

/** The catalogue's spelling: one decimal has one spelling, so it seals one digest. */
const canonical = (value: string) => !value.includes('.') || !value.endsWith('0');

/** USD per million tokens, as a canonical decimal string. */
export const UsdPerMTokSchema = z.string().refine((value) => parseUsdPerMTok(value) !== undefined && canonical(value), 'a canonical decimal of USD per million tokens with at most six places');
/** USD per call, as a canonical decimal string. */
export const UsdPerCallSchema = z.string().refine((value) => parseUsdPerCall(value) !== undefined && canonical(value), 'a canonical decimal of USD per call with at most six places');
/**
 * USD per task, as a canonical positive decimal string. Zero is refused: a
 * capture can hold it as a placeholder, and nothing yet confirms a real zero.
 */
export const UsdPerTaskSchema = z.string().refine((value) => (parseUsdPerCall(value) ?? 0n) > 0n && canonical(value), 'a canonical positive decimal of USD per task with at most six places');

/**
 * The canonical decimal of a captured number of USD per million tokens, or
 * undefined when the number has no exact decimal of at most six places (the
 * shortest round-trip spelling is what a capture stored).
 */
export function canonicalUsdPerMTok(value: number): string | undefined {
  if (!Number.isFinite(value)) return undefined;
  const spelled = String(value);
  return parseUsdPerMTok(spelled) === undefined ? undefined : spelled;
}

/** The hosted tools a route can bill per call on top of tokens. */
export const PRICED_HOSTED_TOOLS = ['web_search', 'file_search', 'code_interpreter', 'image_generation'] as const;
export type PricedHostedTool = (typeof PRICED_HOSTED_TOOLS)[number];

const RateFields = {
  input: UsdPerMTokSchema,
  output: UsdPerMTokSchema,
  /** Null: billed at the input rate. */
  cachedInput: UsdPerMTokSchema.nullable(),
  /** The provider's default cache TTL. Null: billed at the input rate. */
  cacheWrite: UsdPerMTokSchema.nullable(),
  /** A cache write with extended retention. Null: billed at `cacheWrite`. */
  cacheWriteLong: UsdPerMTokSchema.nullable(),
};

export const ModelMetadataPriceTierSchema = z.strictObject({
  /** The whole request uses this tier once its input, cache reads and writes included, is strictly greater. */
  aboveInputTokens: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  ...RateFields,
});

export const ModelMetadataPricesSchema = z.strictObject({
  ...RateFields,
  /** Ascending by threshold; empty for a flat price. */
  tiers: z.array(ModelMetadataPriceTierSchema),
  /** Per-call fees of the hosted tools the route bills; a tool absent here has no known price. */
  toolCalls: z.strictObject(Object.fromEntries(PRICED_HOSTED_TOOLS.map((tool) => [tool, UsdPerCallSchema.optional()])) as Record<PricedHostedTool, z.ZodOptional<typeof UsdPerCallSchema>>),
}).superRefine((prices, context) => {
  for (let index = 1; index < prices.tiers.length; index += 1) {
    if (!(prices.tiers[index - 1]!.aboveInputTokens < prices.tiers[index]!.aboveInputTokens)) {
      context.addIssue({ code: 'custom', path: ['tiers'], message: 'tiers must ascend by aboveInputTokens' });
      return;
    }
  }
});

const DateSchema = z.iso.date();

export const CapturedPriceSourceSchema = z.strictObject({ kind: z.literal('capture'), capturedAt: DateSchema });
export const ReviewedPriceSourceSchema = z.strictObject({
  kind: z.literal('reviewed'),
  documentation: z.url({ protocol: /^https$/ }),
  retrievedAt: DateSchema,
});

/**
 * Where each group of an Endpoint's prices came from; a group is listed only when it is set. The
 * rates come from a capture, or from the provider's cited pricing page for an offering the capture
 * cannot hold.
 */
export const ModelMetadataPriceSourcesSchema = z.strictObject({
  rates: z.discriminatedUnion('kind', [CapturedPriceSourceSchema, ReviewedPriceSourceSchema]),
  tiers: z.discriminatedUnion('kind', [CapturedPriceSourceSchema, ReviewedPriceSourceSchema]).optional(),
  cacheWriteLong: ReviewedPriceSourceSchema.optional(),
  toolCalls: ReviewedPriceSourceSchema.optional(),
  /** A reviewed confirmation that a zero input and output price is a real zero. */
  free: ReviewedPriceSourceSchema.optional(),
});

type Issues = Pick<z.core.$RefinementCtx, 'addIssue'>;

/** Each group of a card's prices is set exactly when it has a source. */
function checkPriceSources(card: { readonly prices: z.infer<typeof ModelMetadataPricesSchema>; readonly sources: z.infer<typeof ModelMetadataPriceSourcesSchema> }, context: Issues): void {
  const { prices, sources } = card;
  const claims = (group: string, set: boolean, sourced: boolean) => {
    if (set !== sourced) context.addIssue({ code: 'custom', path: ['sources', group], message: set ? `${group} is set without a source` : `${group} has a source but is not set` });
  };
  claims('tiers', prices.tiers.length > 0, sources.tiers !== undefined);
  claims('cacheWriteLong', prices.cacheWriteLong !== null || prices.tiers.some((tier) => tier.cacheWriteLong !== null), sources.cacheWriteLong !== undefined);
  claims('toolCalls', Object.keys(prices.toolCalls).length > 0, sources.toolCalls !== undefined);
  if (sources.free !== undefined && !(prices.input === '0' && prices.output === '0')) {
    context.addIssue({ code: 'custom', path: ['sources', 'free'], message: 'only a zero input and output price can be confirmed free' });
  }
}

/** A UTC instant spelled as `Date.prototype.toISOString` spells it: one instant has one spelling, so it seals one digest. */
const InstantSchema = z.string().refine((value) => {
  const at = Date.parse(value);
  return Number.isFinite(at) && new Date(at).toISOString() === value;
}, 'a UTC instant with milliseconds, such as 2026-01-01T00:00:00.000Z');

/**
 * When a schedule entry's prices took effect. `unknown`: at every earlier
 * instant. `first-observed`: when a capture or review first showed them.
 * `documented`: the instant the cited page gives.
 */
export const PriceScheduleStartSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('unknown') }),
  z.strictObject({ kind: z.literal('first-observed'), at: InstantSchema }),
  z.strictObject({ kind: z.literal('documented'), at: InstantSchema, documentation: z.url({ protocol: /^https$/ }) }),
]);

/** The latest UTC day any of a card's sources was captured or retrieved. */
function latestSourceDate(sources: z.infer<typeof ModelMetadataPriceSourcesSchema>): string {
  return Object.values(sources)
    .flatMap((source) => (source === undefined ? [] : [source.kind === 'capture' ? source.capturedAt : source.retrievedAt]))
    .reduce((latest, date) => (date > latest ? date : latest));
}

const endOfUtcDay = (date: string): string => `${date}T23:59:59.999Z`;

/** A half-open UTC weekday interval, Monday = 1, Sunday = 7. */
export const PriceWindowSchema = z.strictObject({
  day: z.number().int().min(1).max(7),
  fromMinute: z.number().int().min(0).max(1439),
  toMinute: z.number().int().min(1).max(1440),
}).refine((window) => window.fromMinute < window.toMinute, 'window must have a positive duration');

/** A whole alternate card and the reviewed UTC policy selecting it. */
export const OffPeakPriceSchema = z.strictObject({
  prices: ModelMetadataPricesSchema,
  windows: z.array(PriceWindowSchema),
  dates: z.array(DateSchema),
  source: ReviewedPriceSourceSchema.extend({ publishedZone: z.string().trim().min(1) }),
}).superRefine((alternate, context) => {
  if (alternate.prices.tiers.length > 0) context.addIssue({ code: 'custom', path: ['prices', 'tiers'], message: 'tiered offPeak prices are unsupported' });
  for (let i = 1; i < alternate.windows.length; i += 1) {
    const previous = alternate.windows[i - 1]!;
    const current = alternate.windows[i]!;
    if (previous.day > current.day || (previous.day === current.day && previous.toMinute >= current.fromMinute)) {
      context.addIssue({ code: 'custom', path: ['windows', i], message: 'windows must be sorted, disjoint and adjacency merged' });
    }
  }
  for (let i = 1; i < alternate.dates.length; i += 1) {
    if (alternate.dates[i - 1]! >= alternate.dates[i]!) context.addIssue({ code: 'custom', path: ['dates', i], message: 'dates must be sorted and unique' });
  }
});

/** UTC membership only; generation has already complemented the authored peak windows. */
export function isOffPeakAt(alternate: z.infer<typeof OffPeakPriceSchema>, at: number): boolean {
  const instant = new Date(at);
  if (!Number.isFinite(at) || !Number.isFinite(instant.getTime())) return false;
  if (alternate.dates.includes(instant.toISOString().slice(0, 10))) return true;
  const day = instant.getUTCDay() || 7;
  const minute = instant.getUTCHours() * 60 + instant.getUTCMinutes();
  return alternate.windows.some((window) => window.day === day && window.fromMinute <= minute && minute < window.toMinute);
}

/** Latest source day of both cards; holiday occurrence dates are not source dates. */
export function priceEntrySourceDay(entry: { readonly sources: z.infer<typeof ModelMetadataPriceSourcesSchema>; readonly offPeak?: z.infer<typeof OffPeakPriceSchema> | undefined }): string {
  const base = latestSourceDate(entry.sources);
  const alternate = entry.offPeak?.source.retrievedAt;
  return alternate !== undefined && alternate > base ? alternate : base;
}

/** One complete card of an Endpoint's prices, in effect from its start until the next entry's. */
export const PriceScheduleEntrySchema = z.strictObject({
  start: PriceScheduleStartSchema,
  prices: ModelMetadataPricesSchema,
  sources: ModelMetadataPriceSourcesSchema,
  offPeak: OffPeakPriceSchema.optional(),
}).superRefine((entry, context) => {
  checkPriceSources(entry, context);
  if (entry.offPeak !== undefined) {
    if (entry.prices.tiers.length > 0) context.addIssue({ code: 'custom', path: ['offPeak'], message: 'tiered routes with offPeak are unsupported' });
    if (PRICED_HOSTED_TOOLS.some((tool) => entry.offPeak!.prices.toolCalls[tool] !== entry.prices.toolCalls[tool])) {
      context.addIssue({ code: 'custom', path: ['offPeak', 'prices', 'toolCalls'], message: 'offPeak must inherit the base tool prices' });
    }
  }
  // Nothing read from a source says what a price will be after it was read.
  if (entry.start.kind !== 'unknown' && Date.parse(entry.start.at) > Date.parse(endOfUtcDay(priceEntrySourceDay(entry)))) {
    context.addIssue({ code: 'custom', path: ['start', 'at'], message: 'a price cannot start after the latest day its sources are dated' });
  }
});

const EndpointPricesSchema = z.strictObject({
  endpointId: OpaqueIdSchema,
  /** The card of the schedule entry in effect at the artifact's `rankingAsOf`. */
  prices: ModelMetadataPricesSchema,
  sources: ModelMetadataPriceSourcesSchema,
  /** Ascending by start; only the first entry may start at an unknown instant. */
  schedule: z.array(PriceScheduleEntrySchema).min(1),
}).superRefine((entry, context) => {
  checkPriceSources(entry, context);
  for (let index = 1; index < entry.schedule.length; index += 1) {
    const { start } = entry.schedule[index]!;
    const previous = entry.schedule[index - 1]!.start;
    if (start.kind === 'unknown') {
      context.addIssue({ code: 'custom', path: ['schedule', index, 'start'], message: 'only the first schedule entry may have an unknown start' });
    } else if (previous.kind !== 'unknown' && !(Date.parse(previous.at) < Date.parse(start.at))) {
      context.addIssue({ code: 'custom', path: ['schedule', index, 'start'], message: 'schedule entries must ascend strictly by start' });
    }
  }
});

type PriceSchedule = readonly { readonly start: z.infer<typeof PriceScheduleStartSchema> }[];

/**
 * The schedule entry in effect at `at`, in epoch milliseconds: the last one
 * that has started by then. Undefined before a dated first entry.
 */
export function scheduleEntryAt<Schedule extends PriceSchedule>(schedule: Schedule, at: number): Schedule[number] | undefined {
  for (let index = schedule.length - 1; index >= 0; index -= 1) {
    const { start } = schedule[index]!;
    if (start.kind === 'unknown' || Date.parse(start.at) <= at) return schedule[index];
  }
  return undefined;
}

/**
 * The instant cost ranking reads prices at: the end of the latest UTC day any
 * schedule entry's sources are dated, whatever the entry's start. Null when
 * no Endpoint is priced.
 */
export function rankingAsOfFor(endpoints: readonly { readonly schedule: readonly { readonly sources: z.infer<typeof ModelMetadataPriceSourcesSchema>; readonly offPeak?: z.infer<typeof OffPeakPriceSchema> | undefined }[] }[]): string | null {
  const dates = endpoints.flatMap((endpoint) => endpoint.schedule.map(priceEntrySourceDay));
  return dates.length === 0 ? null : endOfUtcDay(dates.reduce((latest, date) => (date > latest ? date : latest)));
}

export const IntelligenceIndexValueSchema = z.strictObject({
  value: z.number().finite().nonnegative()
    .refine((value) => Math.round(value * 10) / 10 === value, 'an intelligence index is published to one decimal place'),
  estimated: z.boolean(),
});

/** The effort label a measurement carries; the catalogue never measures `none` or `minimal`. */
export const MeasuredEffortSchema = ReasoningEffortSchema.exclude(['none', 'minimal']);

/**
 * The USD cost per task of the Intelligence Index that `qualityMetric` names, for this model
 * at this effort: the sum over the index components of (component cost / component task
 * count) × component index weight.
 */
export const CostPerTaskValueSchema = z.strictObject({ usd: UsdPerTaskSchema });

/**
 * An estimate of seconds per task over those same components, not measured wall time: the
 * sum over components of ((answer + reasoning tokens) / task count / output speed) ×
 * component index weight, published to one decimal place.
 */
export const TimePerTaskValueSchema = z.strictObject({
  seconds: z.number().finite().positive()
    .refine((value) => Math.round(value * 10) / 10 === value, 'time per task is published to one decimal place'),
});

export const ModelMetadataArtifactSchema = z.strictObject({
  schemaVersion: z.literal(MODEL_METADATA_DOMAIN),
  revision: ContentDigestSchema,
  revisionInputs: z.strictObject({
    metadataSnapshotDigest: ContentDigestSchema.nullable(),
    projectionDigest: ContentDigestSchema,
    priceLedgerDigest: ContentDigestSchema,
    generatorContractVersion: z.literal('model-metadata-generator.v5'),
  }),
  contentDigest: ContentDigestSchema,
  priceUnit: z.literal('usd-per-million-tokens'),
  qualityMetric: z.literal(AA_INTELLIGENCE_INDEX_METRIC),
  /** Sealed so cost ranking reads one card per Endpoint, the same on every host: `rankingAsOfFor(endpoints)`. */
  rankingAsOf: InstantSchema.nullable(),
  endpoints: z.array(EndpointPricesSchema),
  models: z.array(z.strictObject({
    modelId: OpaqueIdSchema,
    variants: z.array(z.strictObject({
      variantId: RegistryIdSchema,
      /** The effort label of the measurement the variant is published from; null when the measurement has none. */
      effort: MeasuredEffortSchema.nullable(),
      /** Whether the measured model is a reasoning model. */
      reasoning: z.boolean(),
      intelligenceIndex: IntelligenceIndexValueSchema.nullable(),
      /** Null unless every component is complete for this model and effort. */
      costPerTask: CostPerTaskValueSchema.nullable(),
      /** Null unless every component is complete for this model and effort. */
      timePerTask: TimePerTaskValueSchema.nullable(),
      /** AA's published output tokens per second for the model: the speed its time per task divides by. */
      outputTokensPerSecond: OutputTokensPerSecondSchema.optional(),
    })).min(1),
  })),
}).superRefine((artifact, context) => {
  const ordered = (ids: readonly string[], path: readonly (string | number)[], label: string) => {
    for (let index = 1; index < ids.length; index += 1) {
      if (!(ids[index - 1]! < ids[index]!)) {
        context.addIssue({ code: 'custom', path: [...path], message: `${label} must be unique and sorted by id` });
        return;
      }
    }
  };
  ordered(artifact.endpoints.map((entry) => entry.endpointId), ['endpoints'], 'endpoints');
  ordered(artifact.models.map((entry) => entry.modelId), ['models'], 'models');
  artifact.models.forEach((model, index) => ordered(model.variants.map((entry) => entry.variantId), ['models', index, 'variants'], 'variants'));
  if (artifact.revisionInputs.metadataSnapshotDigest === null && (artifact.endpoints.length > 0 || artifact.models.length > 0)) {
    context.addIssue({ code: 'custom', path: ['revisionInputs', 'metadataSnapshotDigest'], message: 'model metadata without a metadata snapshot must be empty' });
  }
  const { rankingAsOf } = artifact;
  if (rankingAsOf !== rankingAsOfFor(artifact.endpoints)) {
    context.addIssue({ code: 'custom', path: ['rankingAsOf'], message: 'rankingAsOf must be the end of the latest UTC day any schedule entry\'s sources are dated' });
  }
  artifact.endpoints.forEach((endpoint, index) => {
    const ranked = rankingAsOf === null ? undefined : scheduleEntryAt(endpoint.schedule, Date.parse(rankingAsOf));
    const card = (value: Pick<typeof endpoint, 'prices' | 'sources'>) => canonicalJson({ prices: value.prices, sources: value.sources } as JsonValue);
    if (ranked === undefined || card(endpoint) !== card(ranked)) {
      context.addIssue({ code: 'custom', path: ['endpoints', index, 'prices'], message: 'prices and sources must be those of the schedule entry in effect at rankingAsOf' });
    }
  });
});

export type ModelMetadataArtifact = z.infer<typeof ModelMetadataArtifactSchema>;
export type ModelMetadataPrices = z.infer<typeof ModelMetadataPricesSchema>;
export type ModelMetadataPriceTier = z.infer<typeof ModelMetadataPriceTierSchema>;
export type ModelMetadataPriceSources = z.infer<typeof ModelMetadataPriceSourcesSchema>;
export type PriceScheduleStart = z.infer<typeof PriceScheduleStartSchema>;
export type PriceScheduleEntry = z.infer<typeof PriceScheduleEntrySchema>;
export type IntelligenceIndexValue = z.infer<typeof IntelligenceIndexValueSchema>;
export type ModelMetadataVariant = ModelMetadataArtifact['models'][number]['variants'][number];

export function validateModelMetadataArtifact(input: unknown): ModelMetadataArtifact {
  return isFrozenJson(input) ? derivedOnce(input, MODEL_METADATA_DOMAIN, () => freezeJson(validateArtifact(input))) : validateArtifact(input);
}

function validateArtifact(input: unknown): ModelMetadataArtifact {
  const artifact = ModelMetadataArtifactSchema.parse(input);
  assertArtifactDigest(MODEL_METADATA_DOMAIN, artifact);
  assertSecretFreeArtifact(artifact as unknown as JsonValue);
  return artifact;
}

/**
 * Read-only lookups over a validated artifact, shaped as the engine's trusted
 * model metadata port so a host can install it directly.
 */
export interface ModelMetadataIndex {
  readonly modelMetadataContentDigest: string;
  /** Full authored price history identity, including retired Endpoints. */
  readonly priceLedgerDigest: string;
  readonly publishedMetrics: readonly string[];
  /** The instant `price` and `sources` are read at; null when no Endpoint is priced. */
  readonly rankingAsOf: string | null;
  price(endpointId: string): ModelMetadataPrices | undefined;
  sources(endpointId: string): ModelMetadataPriceSources | undefined;
  /** An Endpoint's dated prices, ascending by start; undefined for an unpriced Endpoint. */
  schedule(endpointId: string): readonly PriceScheduleEntry[] | undefined;
  /** Null for a known variant with no published index; undefined for an unknown variant. */
  intelligence(modelId: string, variantId: string): IntelligenceIndexValue | null | undefined;
  /** Null for a known variant with no published cost per task; undefined for an unknown variant. */
  costPerTask(modelId: string, variantId: string): ModelMetadataVariant['costPerTask'] | undefined;
  /** Null for a known variant with no published time per task; undefined for an unknown variant. */
  timePerTask(modelId: string, variantId: string): ModelMetadataVariant['timePerTask'] | undefined;
  /** A known model's sealed variants, sorted by id; undefined for an unknown model. */
  variants(modelId: string): readonly ModelMetadataVariant[] | undefined;
}

export function indexModelMetadata(artifact: ModelMetadataArtifact): ModelMetadataIndex {
  const endpoints = new Map(artifact.endpoints.map((entry) => [entry.endpointId, entry] as const));
  const byVariant = new Map(artifact.models.flatMap((model) => model.variants.map((variant) =>
    [`${model.modelId}\0${variant.variantId}`, variant] as const)));
  const variants = new Map(artifact.models.map((model) => [model.modelId, model.variants] as const));
  return {
    modelMetadataContentDigest: artifact.contentDigest,
    priceLedgerDigest: artifact.revisionInputs.priceLedgerDigest,
    publishedMetrics: Object.freeze([artifact.qualityMetric]),
    rankingAsOf: artifact.rankingAsOf,
    price: (endpointId) => endpoints.get(endpointId)?.prices,
    sources: (endpointId) => endpoints.get(endpointId)?.sources,
    schedule: (endpointId) => endpoints.get(endpointId)?.schedule,
    intelligence: (modelId, variantId) => byVariant.get(`${modelId}\0${variantId}`)?.intelligenceIndex,
    costPerTask: (modelId, variantId) => byVariant.get(`${modelId}\0${variantId}`)?.costPerTask,
    timePerTask: (modelId, variantId) => byVariant.get(`${modelId}\0${variantId}`)?.timePerTask,
    variants: (modelId) => variants.get(modelId),
  };
}
