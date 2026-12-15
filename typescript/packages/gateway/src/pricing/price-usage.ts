// The one pricing function: the budget ledger and the observability cost both
// call it, so a span's `cost_usd` and the spend a budget sees are the same
// number. Request-path safe: it imports only this directory and the shared card
// arithmetic in provider-configuration.

import type { RouterLifecycleEvent } from '@tokedex/core';
import { HOSTED_TOOLS, nanoFromPicoCeil, pricesHostedTools, priceUsage, type PricedUsage } from '@tokedex/provider-configuration/pricing';

import type { CallCost, PriceFacts, PriceKey, PriceSourceKind, Pricer, ResolvedPrice } from './types.js';

function safeNano(pico: bigint): number {
  const nano = nanoFromPicoCeil(pico);
  return nano > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(nano);
}

export interface CallCostInput {
  readonly key: PriceKey;
  /** When the attempt settled, in epoch milliseconds: the instant its price is read for. */
  readonly at: number;
  /** What the provider reported for the attempt; absent for a cancel or a missing usage frame. */
  readonly usage?: PricedUsage;
  /** The conservative stand-in when no usage arrived (input estimate plus streamed output). */
  readonly estimate?: PricedUsage;
}

const RANK: Readonly<Record<PriceSourceKind, number>> = { deployment: 0, override: 1, catalogue: 2 };

/** Every source that prices the key at `facts.at`, highest precedence first. */
export function pricesFor(key: PriceKey, pricer: Pricer, facts: PriceFacts): readonly ResolvedPrice[] {
  return [...pricer.prices(key, facts)].sort((left, right) => RANK[left.source] - RANK[right.source]);
}

/** A shared lazy settlement instant, keyed by the attempt's pre-submit event object. */
export interface SettlementClock {
  (attempt: object): () => number;
  /** Capture the active attempt before gateway cancellation or failure cleanup. */
  settle(): void;
}

/** Usage alone is not terminal: opening responses and legacy usage chunks may precede completion. */
export function isSettlementEvent(event: RouterLifecycleEvent): boolean {
  if (event.stage === 'completion' || event.stage === 'error') return true;
  if (event.stage !== 'chunk' || !('protocol' in event)) return false;
  const type = event.event.event.type;
  return type === 'response.completed' || type === 'response.incomplete' || type === 'response.failed' || type === 'invocation.completed' || type === 'error';
}

/** Bind at dispatch, read once at settlement, even when the meter and recorder finish in different orders. */
export function createSettlementClock(now: () => number): SettlementClock {
  const attempts = new WeakMap<object, () => number>();
  let active: (() => number) | undefined;
  const bind = (attempt: object): (() => number) => {
    let read = attempts.get(attempt);
    if (read === undefined) {
      let at: number | undefined;
      read = () => at ??= now();
      attempts.set(attempt, read);
    }
    active = read;
    return read;
  };
  return Object.assign(bind, { settle: () => { active?.(); } });
}

/**
 * What a model billed within a call is priced by: the dispatched key's
 * provider and ProviderApi, and its deployment only at the model that
 * deployment serves.
 */
export function billedKey(dispatched: PriceKey, model: string): PriceKey {
  if (model === dispatched.model) return dispatched;
  const { deploymentId: _deploymentId, ...route } = dispatched;
  return { ...route, model };
}

/**
 * What one attempt costs at the instant it settled, at its
 * deployment's own price, else an operator override's, else the compiled
 * catalogue's. Without usage an estimate is priced from the best card and
 * marked `estimated`; with no price at all the call is `unpriced` and costs 0,
 * which the unknown-price policy has already allowed.
 */
export function costCall(input: CallCostInput, pricer: Pricer): CallCost {
  const best = pricesFor(input.key, pricer, { at: input.at })[0];
  if (input.usage !== undefined) return best === undefined ? { costNanoUsd: 0, pricing: 'unpriced' } : priced(best, input.usage, 'priced');
  if (input.estimate === undefined) return { costNanoUsd: 0, pricing: 'none' };
  if (best === undefined) return { costNanoUsd: 0, pricing: 'unpriced' };
  return priced(best, input.estimate, 'estimated');
}

function priced(price: ResolvedPrice, usage: PricedUsage, pricing: 'priced' | 'estimated'): CallCost {
  // A budget may allow an unknown price. Do not settle a tool the provider
  // ran as free just because we know its token rates. Keep the whole attempt
  // available for repricing once a card covers both.
  if (usage.toolCalls !== undefined && !pricesHostedTools(price.card, HOSTED_TOOLS.filter((tool) => (usage.toolCalls?.[tool] ?? 0) > 0)))
    return { costNanoUsd: 0, pricing: 'unpriced' };
  return { costNanoUsd: safeNano(priceUsage(usage, price.card)), pricing, source: price.source, version: price.version };
}

/** A USD amount, for observability's `cost_usd`: nano-USD over a billion. */
export function usdFromNano(nano: number): number {
  return nano / 1_000_000_000;
}
