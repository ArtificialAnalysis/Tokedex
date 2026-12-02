// Pricing calls the gateway recorded with no price, once their model has one.
//
// A call to a model with no price settles as `unpriced` at no cost, keeping
// its usage (and what of it the token sums leave out: whether it is an
// estimate, its cache writes by TTL, its hosted tool calls). Once a price
// covers its upstream model, each such call is priced from that usage at the
// price in force now, through the same lookup a live call reads (the
// deployment's own price, then an override, then the catalogue's), and the
// cost lands in the windows it was admitted in. A call is priced once: the
// store skips one it no longer holds as unpriced, so a retry or a second
// price never charges it twice, and a call that was priced keeps its price.

import { saturateSpendAmount, type SpanCost, type SpendReprice, type SpendSettlement, type SpendStore } from '@tokedex/ports';
import type { HostedTool, PricedUsage } from '@tokedex/provider-configuration/pricing';
import { costCall, usdFromNano } from '../pricing/price-usage.js';
import type { CatalogueDeployment, PriceKey, Pricer } from '../pricing/types.js';
import type { SpendLedger } from './ledger.js';

/** What an unpriced call is priced by now. */
export interface RepriceSources {
  readonly pricer: Pricer;
  readonly deploymentOf: (deploymentId: string, recorded: Pick<PriceKey, 'provider' | 'model'>) => CatalogueDeployment | undefined;
  /** The instant whose prices apply. */
  readonly at: number;
}

/**
 * A deployment can be retargeted while keeping its ID. Its current price
 * and ProviderApi fallback apply only while it still serves the recorded
 * provider and upstream model.
 */
export function repriceKey(recorded: PriceKey, sources: RepriceSources): PriceKey {
  const deployment = recorded.deploymentId === undefined ? undefined : sources.deploymentOf(recorded.deploymentId, recorded);
  const matching = deployment?.provider === recorded.provider && deployment.model === recorded.model ? deployment : undefined;
  const providerApiId = recorded.providerApiId ?? matching?.providerApiId;
  return {
    provider: recorded.provider,
    model: recorded.model,
    ...(providerApiId === undefined ? {} : { providerApiId }),
    ...(matching === undefined ? {} : { deploymentId: matching.deploymentId }),
  };
}

/** The usage an unpriced attempt is priced from: its token sums and what it kept beside them. */
export function repriceUsage(settlement: SpendSettlement): PricedUsage | undefined {
  const usage = settlement.usage;
  if (usage === undefined) return undefined;
  const detail = settlement.usageDetail;
  return {
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    ...(usage.cachedInputTokens === undefined ? {} : { cachedInputTokens: usage.cachedInputTokens }),
    ...(usage.cacheCreationInputTokens === undefined ? {} : { cacheCreationInputTokens: usage.cacheCreationInputTokens }),
    ...(usage.reasoningOutputTokens === undefined ? {} : { reasoningOutputTokens: usage.reasoningOutputTokens }),
    ...(detail?.cacheCreationByTtl === undefined ? {} : { cacheCreationByTtl: detail.cacheCreationByTtl }),
    ...(detail?.toolCalls === undefined ? {} : { toolCalls: detail.toolCalls as Readonly<Partial<Record<HostedTool, number>>> }),
  };
}

/** What an unpriced attempt costs at the price in force now, or undefined while it still has none. */
export function repriceOf(settlement: SpendSettlement, sources: RepriceSources): SpendReprice | undefined {
  const usage = repriceUsage(settlement);
  if (usage === undefined || settlement.provider === undefined || settlement.model === undefined) return undefined;
  const { provider, model, deploymentId } = settlement;
  const providerApiId = settlement.usageDetail?.providerApiId;
  const key = repriceKey({ provider, model, ...(deploymentId === undefined ? {} : { deploymentId }), ...(providerApiId === undefined ? {} : { providerApiId }) }, sources);
  const cost = settlement.usageDetail?.estimated === true
    ? costCall({ key, at: sources.at, estimate: usage }, sources.pricer)
    : costCall({ key, at: sources.at, usage }, sources.pricer);
  if ((cost.pricing !== 'priced' && cost.pricing !== 'estimated') || cost.source === undefined || cost.version === undefined) return undefined;
  return { settlementId: settlement.settlementId, costNanoUsd: cost.costNanoUsd, pricing: cost.pricing, priceSource: cost.source, priceVersion: cost.version };
}

export interface RepriceOutcome {
  /** Calls priced (or, for a preview, that would be). */
  readonly calls: number;
  /** Those priced from an estimate of their usage. */
  readonly estimatedCalls: number;
  readonly costNanoUsd: number;
  /** Calls still without a price: no price covers them, or (priced meanwhile) another request priced them. */
  readonly unpricedCalls: number;
  /** The workspaces whose spend the priced calls added to, sorted. */
  readonly workspaceIds: readonly string[];
}

export interface RepriceRequest {
  readonly store: Pick<SpendStore, 'unpricedSettlements'>;
  readonly ledger: Pick<SpendLedger, 'reprice'>;
  readonly sources: RepriceSources;
  readonly provider: string;
  readonly model: string;
  /** Prices nothing: says what pricing would do. */
  readonly dryRun: boolean;
  /** What the priced calls cost, by request: their traces' costs. */
  readonly onRepriced?: (repriced: readonly SpendSettlement[]) => Promise<void>;
  readonly batch?: number;
}

const REPRICE_BATCH = 500;

/**
 * Prices one upstream model's unpriced calls, a batch at a time, each batch
 * atomic. A preview reads the same calls and prices nothing, so what it says
 * is what pricing would do now.
 */
export async function repriceUnpriced(request: RepriceRequest): Promise<RepriceOutcome> {
  let calls = 0;
  let estimatedCalls = 0;
  let costNanoUsd = 0;
  let unpricedCalls = 0;
  const workspaces = new Set<string>();
  let after: string | undefined;
  for (;;) {
    const page = await request.store.unpricedSettlements({ provider: request.provider, model: request.model, limit: request.batch ?? REPRICE_BATCH, ...(after === undefined ? {} : { after }) });
    if (page.length === 0) break;
    after = page[page.length - 1]!.settlementId;
    const entries = page.flatMap((settlement) => {
      const entry = repriceOf(settlement, request.sources);
      return entry === undefined ? [] : [entry];
    });
    unpricedCalls += page.length - entries.length;
    const priced = request.dryRun
      ? entries.flatMap((entry) => {
        const settlement = page.find((held) => held.settlementId === entry.settlementId)!;
        return [{ ...settlement, costNanoUsd: entry.costNanoUsd, pricing: entry.pricing }];
      })
      : entries.length === 0 ? [] : (await request.ledger.reprice(entries)).repriced;
    unpricedCalls += entries.length - priced.length;
    for (const settlement of priced) {
      calls += 1;
      estimatedCalls += settlement.pricing === 'estimated' ? 1 : 0;
      costNanoUsd = saturateSpendAmount(costNanoUsd + settlement.costNanoUsd);
      for (const scope of settlement.scopes) if (scope.kind === 'workspace') workspaces.add(scope.id);
    }
    if (!request.dryRun && priced.length > 0) await request.onRepriced?.(priced);
    if (page.length < (request.batch ?? REPRICE_BATCH)) break;
  }
  return { calls, estimatedCalls, costNanoUsd, unpricedCalls, workspaceIds: [...workspaces].sort() };
}

/**
 * What each request whose attempts were just priced costs, for its trace:
 * the sum of every attempt of the request priced from a reported usage, as a
 * trace's own cost is, once none of its attempts is left with no price; a
 * request one still lacks keeps no cost, never a partial one. An estimate
 * never set a trace's cost, so it does not now either.
 */
export async function traceCostsOf(repriced: readonly SpendSettlement[], attemptsOf: (requestId: string) => Promise<readonly SpendSettlement[]>): Promise<readonly SpanCost[]> {
  const requests = [...new Set(repriced.flatMap((settlement) => (settlement.requestId === undefined || settlement.pricing !== 'priced' ? [] : [settlement.requestId])))];
  const costs: SpanCost[] = [];
  for (const requestId of requests) {
    const attempts = (await attemptsOf(requestId)).filter((settlement) => settlement.kind === 'attempt' && settlement.requestId === requestId);
    if (attempts.some((settlement) => settlement.pricing === 'unpriced')) continue;
    const nano = attempts.reduce((total, settlement) => (settlement.pricing === 'priced' ? saturateSpendAmount(total + settlement.costNanoUsd) : total), 0);
    costs.push({ requestId, costUsd: usdFromNano(nano) });
  }
  return costs;
}
