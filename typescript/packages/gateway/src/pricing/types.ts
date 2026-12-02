// The gateway's pricing types: where a price came from, what a call is
// priced by, and what it cost. The card and the usage it prices live with the
// catalogue's schema in provider-configuration.

import type { PriceCard, PriceCardInput, PricedUsage } from '@tokedex/provider-configuration/pricing';

/** Where a price came from, in precedence order: the deployment's own price, then an operator's override, then the compiled catalogue. */
export type PriceSourceKind = 'deployment' | 'override' | 'catalogue';

/**
 * What a call is priced by. An operator override names `(providerId,
 * upstreamModelId)`; the catalogue prices a route, so it needs the ProviderApi
 * the call was dispatched on, and a key without one has no catalogue price.
 */
export interface PriceKey {
  readonly provider: string;
  readonly model: string;
  readonly providerApiId?: string;
  /**
   * The deployment the call was dispatched on, which a deployment's own price
   * names. Only on a key whose `model` is the one that deployment serves: a
   * deployment's price covers no other model billed within its call.
   */
  readonly deploymentId?: string;
}

/** A served deployment's identity for pricing and historical repricing. */
export interface CatalogueDeployment {
  readonly deploymentId: string;
  /** A pre-grouping custom deployment id retained for historical repricing. */
  readonly legacyDeploymentId?: string;
  readonly provider: string;
  readonly providerApiId: string;
  readonly model: string;
}

export interface ResolvedPrice {
  readonly input: PriceCardInput;
  readonly card: PriceCard;
  readonly source: PriceSourceKind;
  /** Recorded on each settlement, so a call's cost can be explained after prices move. */
  readonly version: string;
}

/**
 * One of the attempts a provider billed within a single call: Anthropic's
 * provider-managed fallbacks retry server-side and report each attempt's
 * model and usage. Each is priced at its own model on the call's provider.
 */
export interface BilledAttempt {
  /** Undefined when the provider did not name the model, which then has no price. */
  readonly model: string | undefined;
  readonly usage: PricedUsage;
}

export type SettlementPricing = 'priced' | 'estimated' | 'unpriced' | 'none';

export interface CallCost {
  /** A safe integer of nano-USD, never negative. */
  readonly costNanoUsd: number;
  readonly pricing: SettlementPricing;
  readonly source?: PriceSourceKind;
  readonly version?: string;
}

/** What a price is read by beside its key. */
export interface PriceFacts {
  /**
   * The instant the price is read for, in epoch milliseconds. For a call it is
   * when the attempt settled. Admission checks use the admission instant.
   */
  readonly at: number;
}

/** The layered price lookup. `prices` returns every source that prices the key at `facts.at`, highest precedence first. */
export interface Pricer {
  prices(key: PriceKey, facts: PriceFacts): readonly ResolvedPrice[];
}
