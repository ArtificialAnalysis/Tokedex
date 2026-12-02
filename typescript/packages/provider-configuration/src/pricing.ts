// What a call costs, in integers: the price card a catalogue route or an
// operator states, and the one function that prices a usage against it.
//
// Prices are canonical decimal strings of USD per million tokens (at most six
// places), which convert exactly to pico-USD per token: $1/MTok is 1,000,000
// pico-USD a token and $0.000001/MTok is one. Every multiplication is a BigInt,
// and a call's cost is rounded up once, to whole nano-USD. No float ever holds
// money, so no sum drifts. Web-runtime portable: it imports only this package.

import { PRICED_HOSTED_TOOLS, parseUsdPerCall, parseUsdPerMTok, type ModelMetadataPrices, type PricedHostedTool } from './model-metadata.js';

/** USD per million tokens: `parseUsdPerMTok`'s grammar, at most six places. */
export type UsdPerMTok = string;

/** USD per call: `parseUsdPerCall`'s grammar, at most six places. */
export type UsdPerCall = string;

/**
 * The hosted tools a provider bills per call on top of tokens: a web search,
 * a file search, a code interpreter's container, an image generation. Each is
 * priced by its own rate or not at all: a call to one its card does not price
 * is an unknown price, which the caller decides.
 */
export type HostedTool = PricedHostedTool;

export const HOSTED_TOOLS: readonly HostedTool[] = PRICED_HOSTED_TOOLS;

export interface PriceRatesInput {
  readonly input: UsdPerMTok;
  readonly output: UsdPerMTok;
  /** A cache read. Absent: the input rate, which never undercharges. */
  readonly cachedInput?: UsdPerMTok;
  /** A cache write at the provider's default TTL (Anthropic's five minutes). Absent: the input rate. */
  readonly cacheWrite?: UsdPerMTok;
  /**
   * A one-hour cache write. Used only for tokens a usage report attributes to a
   * TTL of an hour or more (a complete TTL breakdown); until adapters
   * report one, every write is priced at `cacheWrite`.
   */
  readonly cacheWriteLong?: UsdPerMTok;
  /** Only when reasoning is billed apart from output; absent: the output rate. */
  readonly reasoningOutput?: UsdPerMTok;
}

/** A long-context tier: the whole request is repriced once its gross input passes the threshold. */
export interface PriceTierInput extends PriceRatesInput {
  /** Strictly greater input counts use this tier; safe integer > 0, ascending across tiers. */
  readonly aboveInputTokens: number;
}

export interface PriceCardInput extends PriceRatesInput {
  readonly tiers?: readonly PriceTierInput[];
  /** Per-call fees of the hosted tools this deployment serves; a tool absent here has no known price. */
  readonly toolCalls?: Readonly<Partial<Record<HostedTool, UsdPerCall>>>;
}

/** Pico-USD per token for each billed dimension, defaults resolved. */
export interface PriceRates {
  readonly input: bigint;
  readonly output: bigint;
  readonly cachedInput: bigint;
  readonly cacheWrite: bigint;
  readonly cacheWriteLong: bigint;
  readonly reasoningOutput: bigint;
}

export interface PriceCard {
  readonly base: PriceRates;
  /** Ascending by threshold. */
  readonly tiers: readonly (PriceRates & { readonly aboveInputTokens: number })[];
  /** Pico-USD per call of each hosted tool the card prices; the context tier never changes them. */
  readonly toolCalls: Readonly<Partial<Record<HostedTool, bigint>>>;
}

/**
 * The gross token counts: `inputTokens` includes cache reads and
 * writes, which are subsets of it, and `reasoningOutputTokens` is a subset of
 * `outputTokens`. An absent subset is priced as zero, so its tokens are billed
 * at the full input or output rate.
 */
export interface PricedUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly cacheCreationInputTokens?: number;
  /** A complete TTL breakdown of `cacheCreationInputTokens`, when a provider reports one. */
  readonly cacheCreationByTtl?: readonly { readonly ttlSeconds: number; readonly tokens: number }[];
  readonly reasoningOutputTokens?: number;
  /** Calls to each hosted tool, billed per call beside the tokens. */
  readonly toolCalls?: Readonly<Partial<Record<HostedTool, number>>>;
}

/** Pico-USD to nano-USD, rounded up: a call never costs less than it did. */
export function nanoFromPicoCeil(pico: bigint): bigint {
  return pico <= 0n ? 0n : (pico + 999n) / 1000n;
}

const RATE_FIELDS = ['input', 'output', 'cachedInput', 'cacheWrite', 'cacheWriteLong', 'reasoningOutput'] as const;

function ratesFrom(input: PriceRatesInput, path: string): PriceRates {
  const rate = (field: (typeof RATE_FIELDS)[number]): bigint | undefined => {
    const raw = input[field];
    if (raw === undefined) return undefined;
    const parsed = parseUsdPerMTok(raw);
    if (parsed === undefined) throw new PriceCardError(`${path}.${field} must be a decimal of USD per million tokens with at most six places, got ${JSON.stringify(raw)}`);
    return parsed;
  };
  const inputRate = rate('input');
  const outputRate = rate('output');
  if (inputRate === undefined || outputRate === undefined) throw new PriceCardError(`${path} needs input and output`);
  const cacheWrite = rate('cacheWrite') ?? inputRate;
  return {
    input: inputRate,
    output: outputRate,
    cachedInput: rate('cachedInput') ?? inputRate,
    cacheWrite,
    cacheWriteLong: rate('cacheWriteLong') ?? cacheWrite,
    reasoningOutput: rate('reasoningOutput') ?? outputRate,
  };
}

export class PriceCardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PriceCardError';
  }
}

const CARD_FIELDS: ReadonlySet<string> = new Set([...RATE_FIELDS, 'tiers', 'toolCalls']);
const TIER_FIELDS: ReadonlySet<string> = new Set([...RATE_FIELDS, 'aboveInputTokens']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A price card as an operator wrote it or the catalogue states it, checked strictly: an
 * unknown field is refused (a misspelt `cachedInput` would otherwise bill
 * cache reads at the full rate), and tiers ascend.
 */
export function parsePriceCardInput(raw: unknown, path = 'price'): PriceCardInput {
  if (!isRecord(raw)) throw new PriceCardError(`${path} must be an object`);
  const stray = Object.keys(raw).find((field) => !CARD_FIELDS.has(field));
  if (stray !== undefined) throw new PriceCardError(`${path}.${stray} is not a price field`);
  const rates: Record<string, string> = {};
  for (const field of RATE_FIELDS) {
    if (raw[field] === undefined) continue;
    if (typeof raw[field] !== 'string') throw new PriceCardError(`${path}.${field} must be a decimal string`);
    rates[field] = raw[field] as string;
  }
  let tiers: PriceCardInput['tiers'];
  if (raw['tiers'] !== undefined) {
    if (!Array.isArray(raw['tiers']) || raw['tiers'].length > 4) throw new PriceCardError(`${path}.tiers must be an array of at most four tiers`);
    tiers = raw['tiers'].map((tier: unknown, index) => {
      const at = `${path}.tiers[${index}]`;
      if (!isRecord(tier)) throw new PriceCardError(`${at} must be an object`);
      const strayTier = Object.keys(tier).find((field) => !TIER_FIELDS.has(field));
      if (strayTier !== undefined) throw new PriceCardError(`${at}.${strayTier} is not a tier field`);
      const threshold = tier['aboveInputTokens'];
      if (typeof threshold !== 'number' || !Number.isSafeInteger(threshold) || threshold <= 0) throw new PriceCardError(`${at}.aboveInputTokens must be a positive integer`);
      const tierRates: Record<string, string> = {};
      for (const field of RATE_FIELDS) {
        if (tier[field] === undefined) continue;
        if (typeof tier[field] !== 'string') throw new PriceCardError(`${at}.${field} must be a decimal string`);
        tierRates[field] = tier[field] as string;
      }
      return { ...(tierRates as unknown as PriceRatesInput), aboveInputTokens: threshold };
    });
  }
  let toolCalls: PriceCardInput['toolCalls'];
  if (raw['toolCalls'] !== undefined) {
    const calls = raw['toolCalls'];
    if (!isRecord(calls)) throw new PriceCardError(`${path}.toolCalls must be an object of USD per call by hosted tool`);
    const strayTool = Object.keys(calls).find((tool) => !(HOSTED_TOOLS as readonly string[]).includes(tool));
    if (strayTool !== undefined) throw new PriceCardError(`${path}.toolCalls.${strayTool} is not a hosted tool (${HOSTED_TOOLS.join(', ')})`);
    const fees: Partial<Record<HostedTool, string>> = {};
    for (const tool of HOSTED_TOOLS) {
      if (calls[tool] === undefined) continue;
      if (typeof calls[tool] !== 'string') throw new PriceCardError(`${path}.toolCalls.${tool} must be a decimal string`);
      fees[tool] = calls[tool] as string;
    }
    toolCalls = fees;
  }
  const input = { ...(rates as unknown as PriceRatesInput), ...(tiers === undefined ? {} : { tiers }), ...(toolCalls === undefined ? {} : { toolCalls }) };
  compilePriceCard(input, path);
  return input;
}

/** The card's rates in pico-USD per token; throws `PriceCardError` on a malformed card. */
export function compilePriceCard(input: PriceCardInput, path = 'price'): PriceCard {
  const base = ratesFrom(input, path);
  const tiers = (input.tiers ?? []).map((tier, index) => ({ ...ratesFrom(tier, `${path}.tiers[${index}]`), aboveInputTokens: tier.aboveInputTokens }));
  for (let index = 1; index < tiers.length; index += 1) {
    if (tiers[index]!.aboveInputTokens <= tiers[index - 1]!.aboveInputTokens) throw new PriceCardError(`${path}.tiers must ascend by aboveInputTokens`);
  }
  const toolCalls: Partial<Record<HostedTool, bigint>> = {};
  for (const [tool, fee] of Object.entries(input.toolCalls ?? {}) as [HostedTool, string][]) {
    const pico = parseUsdPerCall(fee);
    if (pico === undefined) throw new PriceCardError(`${path}.toolCalls.${tool} must be a decimal of USD per call with at most six places, got ${JSON.stringify(fee)}`);
    toolCalls[tool] = pico;
  }
  return { base, tiers, toolCalls };
}

/** A card that charges nothing: an operator's "Mark as free", distinct from an unknown price. */
export const FREE_PRICE: PriceCardInput = Object.freeze({ input: '0', output: '0' });

export function isFreeCard(card: PriceCard): boolean {
  const zero = (rates: PriceRates) => RATE_FIELDS.every((field) => rates[field] === 0n);
  return zero(card.base) && card.tiers.every(zero) && Object.values(card.toolCalls).every((fee) => fee === 0n);
}

/** Whether a card prices a call to every one of these hosted tools. */
export function pricesHostedTools(card: PriceCard, tools: readonly HostedTool[]): boolean {
  return tools.every((tool) => card.toolCalls[tool] !== undefined);
}

/** Token counts past this are not believed either: no single call is billed for a billion tokens. */
export const MAX_PRICED_TOKENS = 1_000_000_000;

function count(value: number | undefined): number {
  if (value === undefined || !Number.isSafeInteger(value) || value < 0) return 0;
  return Math.min(value, MAX_PRICED_TOKENS);
}

function ratesFor(card: PriceCard, inputTokens: number): PriceRates {
  let rates: PriceRates = card.base;
  for (const tier of card.tiers) if (inputTokens > tier.aboveInputTokens) rates = tier;
  return rates;
}

const LONG_TTL_SECONDS = 3600;

/**
 * Pico-USD for one call under the gross invariant: cache reads and
 * writes are subsets of `inputTokens`, reasoning a subset of `outputTokens`.
 * The tier is chosen by the gross input and reprices the whole request. A
 * subset reported larger than what contains it is clamped, never negative.
 */
export function priceUsage(usage: PricedUsage, card: PriceCard): bigint {
  const input = count(usage.inputTokens);
  const output = count(usage.outputTokens);
  const rates = ratesFor(card, input);
  const cached = Math.min(count(usage.cachedInputTokens), input);
  const writes = Math.min(count(usage.cacheCreationInputTokens), input - cached);
  const uncached = input - cached - writes;
  let writeCost = BigInt(writes) * rates.cacheWrite;
  const byTtl = usage.cacheCreationByTtl;
  // Only a complete breakdown reprices writes by TTL; a partial one is ignored.
  if (byTtl !== undefined && byTtl.reduce((sum, entry) => sum + count(entry.tokens), 0) === writes) {
    writeCost = byTtl.reduce((sum, entry) => sum + BigInt(count(entry.tokens)) * (entry.ttlSeconds >= LONG_TTL_SECONDS ? rates.cacheWriteLong : rates.cacheWrite), 0n);
  }
  const reasoning = Math.min(count(usage.reasoningOutputTokens), output);
  // A hosted tool the card does not price adds nothing here; a caller that
  // must not undercharge checks `pricesHostedTools` first.
  let toolCost = 0n;
  for (const [tool, calls] of Object.entries(usage.toolCalls ?? {}) as [HostedTool, number][]) toolCost += BigInt(count(calls)) * (card.toolCalls[tool] ?? 0n);
  return BigInt(uncached) * rates.input
    + BigInt(cached) * rates.cachedInput
    + writeCost
    + BigInt(output - reasoning) * rates.output
    + BigInt(reasoning) * rates.reasoningOutput
    + toolCost;
}

// A null cache or long-write rate is billed at the rate the card falls back
// to, which is what an absent card field means.
function catalogueRates(prices: Omit<ModelMetadataPrices, 'tiers' | 'toolCalls'>): PriceRatesInput {
  return {
    input: prices.input,
    output: prices.output,
    ...(prices.cachedInput === null ? {} : { cachedInput: prices.cachedInput }),
    ...(prices.cacheWrite === null ? {} : { cacheWrite: prices.cacheWrite }),
    ...(prices.cacheWriteLong === null ? {} : { cacheWriteLong: prices.cacheWriteLong }),
  };
}

/** A catalogue route's price as the card an operator would write for it. */
export function cardInputOf(prices: ModelMetadataPrices): PriceCardInput {
  return {
    ...catalogueRates(prices),
    ...(prices.tiers.length === 0 ? {} : { tiers: prices.tiers.map((tier) => ({ ...catalogueRates(tier), aboveInputTokens: tier.aboveInputTokens })) }),
    ...(Object.keys(prices.toolCalls).length === 0 ? {} : { toolCalls: Object.fromEntries(Object.entries(prices.toolCalls).filter(([, fee]) => fee !== undefined)) }),
  };
}
