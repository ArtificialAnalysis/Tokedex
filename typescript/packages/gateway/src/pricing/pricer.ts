// The layered lookup the gateway prices through: a deployment's own price
// first, then operator overrides, then the compiled catalogue. Every source
// comes from one snapshot, taken once when a request arrives, so an edit made
// while the request is in flight (a "Mark as free", say) applies from the next
// request on.

import { GatewayError } from '@tokedex/engine';
import { isStorableText } from '@tokedex/ports';
import { compilePriceCard, parsePriceCardInput, type PriceCardInput } from '@tokedex/provider-configuration/pricing';

import type { CataloguePrices } from './catalogue-prices.js';
import type { PriceFacts, PriceKey, Pricer, ResolvedPrice } from './types.js';

/** An override's id: overrides name `(providerId, upstreamModelId)`, whatever ProviderApi serves it. */
export function priceKeyId(provider: string, model: string): string {
  return `${provider}\u0000${model}`;
}

/** Overrides keyed by `priceKeyId(provider, model)`, compiled when the snapshot is built. */
export type PriceOverrideIndex = ReadonlyMap<string, ResolvedPrice>;

/**
 * A deployment's own price as it is declared: the card input an operator
 * writes, and the version its settlements record. The gateway compiles the
 * card from the input, so what a price list shows is what a call is charged.
 */
export interface DeploymentPriceInput {
  readonly input: PriceCardInput;
  readonly version: string;
}

/** Declared deployment prices by deployment id, as a gateway snapshot is given them. */
export type DeploymentPriceInputs = ReadonlyMap<string, DeploymentPriceInput>;

/**
 * Each deployment's own price as the gateway holds it (`installedDeploymentPrices`),
 * keyed by deployment id: two deployments of one provider and upstream model
 * are priced apart. Flat and undated, so it holds at any instant.
 */
export type DeploymentPriceIndex = ReadonlyMap<string, ResolvedPrice>;

/**
 * The sources one request is priced by, as they stood when it arrived: its
 * pre-check, every attempt's charge and its span costs read this one object.
 * It holds sources, not prices read at one instant; each lookup still reads
 * them for the instant its attempt was dispatched at.
 */
export interface PriceSnapshot {
  readonly deploymentPrices?: DeploymentPriceIndex | undefined;
  readonly overrides?: PriceOverrideIndex | undefined;
  /** The compiled catalogue's prices the request is served from; its deployments have no catalogue price without it. */
  readonly catalogue?: CataloguePrices | undefined;
}

/** Takes a snapshot: these sources, frozen. Each source is held as given, so it must be one nothing edits in place. */
export function takePriceSnapshot(sources: PriceSnapshot): PriceSnapshot {
  return Object.freeze({ deploymentPrices: sources.deploymentPrices, overrides: sources.overrides, catalogue: sources.catalogue });
}

/**
 * A deep copy of plain data with every level frozen: objects, arrays and
 * primitives, a card's exact integers among them. Anything else (a Map, a
 * class instance, a function) has no frozen form and is refused.
 */
function frozenCopy<T>(value: T): T {
  if (typeof value === 'function' || typeof value === 'symbol') throw new TypeError('a price holds only plain data');
  if (typeof value !== 'object' || value === null) return value;
  // `Array.from` fills a hole with undefined, so a sparse array never passes for a whole one.
  if (Array.isArray(value)) return Object.freeze(Array.from(value, (held: unknown) => frozenCopy(held))) as T;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new TypeError('a price holds only plain data');
  return Object.freeze(Object.fromEntries(Object.entries(value).map(([field, held]) => [field, frozenCopy(held)]))) as T;
}

/** A price as the gateway holds it: its own copy, frozen at every level, so nothing edits in place what a request is priced by. */
export function frozenPrice(price: ResolvedPrice): ResolvedPrice {
  return frozenCopy(price);
}

/**
 * A read-only index over its own copy of these entries. It has no mutators
 * and is not a Map, so no holder changes what it holds, through
 * `Map.prototype` either.
 */
export function readOnlyIndex<V>(entries: Iterable<readonly [string, V]>): ReadonlyMap<string, V> {
  const held = new Map(entries);
  const index: ReadonlyMap<string, V> = Object.freeze({
    get size() { return held.size; },
    get: (key: string) => held.get(key),
    has: (key: string) => held.has(key),
    forEach: (visit: (value: V, key: string, map: ReadonlyMap<string, V>) => void, thisArg?: unknown) => {
      for (const [key, value] of held) visit.call(thisArg, value, key, index);
    },
    entries: () => held.entries(),
    keys: () => held.keys(),
    values: () => held.values(),
    [Symbol.iterator]: () => held[Symbol.iterator](),
  });
  return index;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const DEPLOYMENT_PRICE_FIELDS: readonly string[] = ['input', 'version'];

// The spend store's limit on a settlement's price version, which records this one as given.
const STORED_VERSION_MAX = 256;

/** Whether the spend store keeps `version` on a settlement as given, so a call priced under it can be settled. */
export function isStorableVersion(version: string): boolean {
  return version.length <= STORED_VERSION_MAX && isStorableText(version);
}

/**
 * A declared deployment price as the gateway holds it, or why it is not one.
 * It carries an input and a version and nothing else, each read once: the
 * input is copied, parsed as strictly as an operator override's, and the card
 * compiled from it. The version is one the spend store keeps, so a call
 * priced by it can be settled.
 */
function heldDeploymentPrice(entry: unknown): ResolvedPrice | string {
  if (!isRecord(entry)) return 'it is not a price';
  const stray = Object.keys(entry).find((field) => !DEPLOYMENT_PRICE_FIELDS.includes(field));
  if (stray !== undefined) return `${stray} is not a field of a deployment price`;
  const version = entry['version'];
  if (typeof version !== 'string' || version === '') return 'it has no version';
  if (!isStorableVersion(version)) {
    return `its version must be a well-formed string of at most ${String(STORED_VERSION_MAX)} characters without NUL`;
  }
  try {
    const input = parsePriceCardInput(frozenCopy(entry['input']), 'input');
    return frozenPrice({ input, card: compilePriceCard(input, 'input'), source: 'deployment', version });
  } catch (error) {
    return error instanceof Error ? error.message : 'its input is not a price card';
  }
}

/**
 * The deployment prices a gateway snapshot holds: each compiled from its
 * declared input and frozen at every level, behind a read-only index. Nothing
 * done afterwards to the map given, to an entry of it, or to the index
 * returned changes a price in it. Throws a Configuration error naming the
 * deployment whose entry is not a price.
 */
export function installedDeploymentPrices(prices: DeploymentPriceInputs): DeploymentPriceIndex {
  if (typeof (prices as Partial<DeploymentPriceInputs> | null | undefined)?.entries !== 'function') {
    throw new GatewayError('Configuration', 'compiled gateway deploymentPrices must be a map of prices by deployment id');
  }
  const held: [string, ResolvedPrice][] = [];
  for (const [deploymentId, entry] of prices.entries() as Iterable<readonly [unknown, unknown]>) {
    const price = typeof deploymentId !== 'string' || deploymentId === '' ? 'its deployment id is not a string' : heldDeploymentPrice(entry);
    if (typeof price === 'string') throw new GatewayError('Configuration', `compiled gateway deploymentPrices entry for deployment ${JSON.stringify(deploymentId)} is not a price: ${price}`);
    held.push([deploymentId as string, price]);
  }
  return readOnlyIndex(held);
}

export function createPricer(snapshot: PriceSnapshot): Pricer {
  return {
    prices(key: PriceKey, facts: PriceFacts): readonly ResolvedPrice[] {
      const found: ResolvedPrice[] = [];
      const deployment = key.deploymentId === undefined ? undefined : snapshot.deploymentPrices?.get(key.deploymentId);
      if (deployment !== undefined) found.push(deployment.source === 'deployment' ? deployment : { ...deployment, source: 'deployment' });
      const override = snapshot.overrides?.get(priceKeyId(key.provider, key.model));
      if (override !== undefined) found.push(override);
      const catalogue = snapshot.catalogue?.at(key, facts);
      if (catalogue !== undefined) found.push(catalogue);
      return found;
    },
  };
}
