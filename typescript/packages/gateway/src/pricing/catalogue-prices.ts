// The compiled catalogue's route prices as the pricer reads them: each
// Endpoint's price schedule, every entry's card compiled once, found by the
// ProviderApi a call was dispatched on and the upstream model it named. A call
// is priced by the entry in effect at the instant it was dispatched.

import { GatewayError } from '@tokedex/engine';
import type { ModelMetadataIndex, ModelMetadataPrices, ModelMetadataPriceSources, PriceScheduleEntry } from '@tokedex/provider-configuration/model-metadata';

import { cardInputOf, compilePriceCard } from '@tokedex/provider-configuration/pricing';

import { frozenPrice, isStorableVersion } from './pricer.js';
import type { PriceFacts, PriceKey, ResolvedPrice } from './types.js';
import { isOffPeakAt } from '@tokedex/provider-configuration/model-metadata';

/** What the catalogue lists for a route, whatever the instant. Nothing is priced from it: `at` prices a call. */
export interface CatalogueRoutePrice {
  readonly endpointId: string;
  /** The card of the schedule entry in effect at the metadata's `rankingAsOf`, the one cost ranking reads. */
  readonly prices: ModelMetadataPrices;
  readonly sources: ModelMetadataPriceSources;
  /** Every price the route has had, ascending by start. */
  readonly schedule: readonly PriceScheduleEntry[];
}

export interface CataloguePrices {
  /** The model metadata's content digest, separate from ledger-based price versions. */
  readonly revision: string;
  route(key: PriceKey): CatalogueRoutePrice | undefined;
  /**
   * The price of the route's schedule entry in effect at `facts.at`. Undefined
   * for a key that names no priced route, before a dated first entry, and for
   * an instant that is not a finite number: no entry is in effect at one.
   */
  at(key: PriceKey, facts: PriceFacts): ResolvedPrice | undefined;
}

/** The deployment facts a route is found by; a compiled deployment carries them all. */
export interface CatalogueDeployment {
  readonly endpointId: string;
  readonly providerApiId: string;
  readonly upstreamModelId: string;
}

const routeKey = (providerApiId: string, upstreamModelId: string) => `${providerApiId}\u0000${upstreamModelId}`;

/**
 * Every priced route the deployments reach, compiled once. A route two
 * deployments reach through different Endpoints is ambiguous and stays
 * unpriced rather than taking either price.
 */
export function cataloguePrices(metadata: ModelMetadataIndex | undefined, deployments: readonly CatalogueDeployment[]): CataloguePrices | undefined {
  if (metadata === undefined) return undefined;
  const endpoints = new Map<string, string | null>();
  for (const deployment of deployments) {
    const key = routeKey(deployment.providerApiId, deployment.upstreamModelId);
    const current = endpoints.get(key);
    endpoints.set(key, current === undefined || current === deployment.endpointId ? deployment.endpointId : null);
  }
  // `startsAt` is the entry's start in epoch milliseconds, read once here; undefined for one with no known start.
  const routes = new Map<string, { readonly listed: CatalogueRoutePrice; readonly entries: readonly { readonly startsAt: number | undefined; readonly resolved: ResolvedPrice; readonly alternate: ResolvedPrice | undefined; readonly offPeak: PriceScheduleEntry['offPeak'] }[] }>();
  for (const [key, endpointId] of endpoints) {
    if (endpointId === null) continue;
    const prices = metadata.price(endpointId);
    const sources = metadata.sources(endpointId);
    const schedule = metadata.schedule(endpointId);
    if (prices === undefined || sources === undefined || schedule === undefined) continue;
    const entries = schedule.map(({ start, prices: card, offPeak }) => {
      const version = `catalogue:${metadata.priceLedgerDigest}@${start.kind === 'unknown' ? 'unknown' : start.at}`;
      // A settlement records the version as given, so one the spend store cannot keep is refused here, not when a call settles.
      if (!isStorableVersion(version) || (offPeak !== undefined && !isStorableVersion(`${version}#off-peak`))) throw new GatewayError('Configuration', `the catalogue price version of Endpoint ${JSON.stringify(endpointId)} cannot be stored on a settlement`);
      const input = cardInputOf(card);
      const held = offPeak === undefined ? undefined : structuredClone(offPeak);
      if (held !== undefined) {
        held.windows.forEach(Object.freeze);
        Object.freeze(held.windows);
        Object.freeze(held.dates);
        Object.freeze(held);
      }
      const alternateInput = held === undefined ? undefined : cardInputOf(held.prices);
      const alternate = alternateInput === undefined ? undefined : frozenPrice({ input: alternateInput, card: compilePriceCard(alternateInput, endpointId), source: 'catalogue', version: `${version}#off-peak` });
      return Object.freeze({ startsAt: start.kind === 'unknown' ? undefined : Date.parse(start.at), resolved: frozenPrice({ input, card: compilePriceCard(input, endpointId), source: 'catalogue', version }), alternate, offPeak: held });
    });
    // What a call is priced by, and from when, is held here and frozen at every level; `prices`, `sources` and `schedule` are the metadata's own, for display.
    routes.set(key, { listed: Object.freeze({ endpointId, prices, sources, schedule }), entries: Object.freeze(entries) });
  }
  const routeOf = (key: PriceKey) => (key.providerApiId === undefined ? undefined : routes.get(routeKey(key.providerApiId, key.model)));
  return Object.freeze({
    revision: metadata.modelMetadataContentDigest,
    route: (key: PriceKey) => routeOf(key)?.listed,
    at: (key: PriceKey, facts: PriceFacts) => {
      // An instant that is no finite number is priced by no entry, one with no known start included.
      if (!Number.isFinite(facts.at)) return undefined;
      // The last entry that has started, as `scheduleEntryAt` reads a schedule.
      const entry = routeOf(key)?.entries.findLast((candidate) => candidate.startsAt === undefined || candidate.startsAt <= facts.at);
      return entry?.offPeak !== undefined && isOffPeakAt(entry.offPeak, facts.at) ? entry.alternate : entry?.resolved;
    },
  });
}
