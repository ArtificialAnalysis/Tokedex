import type { SpendSettlement, SpendStore } from '@tokedex/ports';
import type { SpendLedger } from '../../limits/ledger.js';
import { NativeQualificationFailure } from './qualification-suite.js';

/**
 * Activation reads facts back from the ONE ordinary ledger, never from an
 * HTTP success or a second cost calculation. A failed flush, missing attempt,
 * fallback/sub-attempt, estimate or missing deployment price refuses enable.
 */
export async function confirmQualificationAccounting(input: {
  readonly ledger: Pick<SpendLedger, 'mode' | 'flush' | 'health'>;
  readonly spend: Pick<SpendStore, 'settlements'>;
  readonly requestIds: readonly string[];
  readonly keyId: string;
  readonly workspaceId: string;
  readonly userId?: string;
  readonly deploymentId: string;
  readonly upstreamModelId: string;
  readonly priceVersion: string;
  readonly capNanoUsd: number;
  readonly maximumOutputTokens?: number;
}): Promise<{ readonly calls: 4; readonly costNanoUsd: number }> {
  const fail = (): never => { throw new NativeQualificationFailure(); };
  const maximum = input.maximumOutputTokens ?? 128;
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 128 || input.ledger.mode !== 'authoritative' || input.requestIds.length !== 4 || new Set(input.requestIds).size !== 4
    || input.requestIds.some((id) => id === '') || !Number.isSafeInteger(input.capNanoUsd) || input.capNanoUsd <= 0) return fail();
  try { await input.ledger.flush(); } catch { return fail(); }
  if (input.ledger.health().state !== 'ok') return fail();
  let costNanoUsd = 0;
  for (const requestId of input.requestIds) {
    let entries: readonly SpendSettlement[];
    try { entries = await input.spend.settlements({ requestId, scope: { kind: 'key', id: input.keyId }, limit: 2 }); } catch { return fail(); }
    const entry = entries[0];
    if (entries.length !== 1 || entry === undefined || entry.kind !== 'attempt' || entry.requestId !== requestId || entry.settlementId !== `${requestId}:1`
      || entry.deploymentId !== input.deploymentId || entry.model !== input.upstreamModelId || entry.pricing !== 'priced'
      || entry.priceSource !== 'deployment' || entry.priceVersion !== input.priceVersion || !Number.isSafeInteger(entry.costNanoUsd) || entry.costNanoUsd < 0
      || !entry.scopes.some((scope) => scope.kind === 'key' && scope.id === input.keyId)
      || !entry.scopes.some((scope) => scope.kind === 'workspace' && scope.id === input.workspaceId)
      || (input.userId !== undefined && !entry.scopes.some((scope) => scope.kind === 'user' && scope.id === input.userId))) return fail();
    const usage = entry.usage;
    if (usage === undefined || typeof usage.inputTokens !== 'number' || !Number.isSafeInteger(usage.inputTokens) || usage.inputTokens <= 0
      || typeof usage.outputTokens !== 'number' || !Number.isSafeInteger(usage.outputTokens) || usage.outputTokens <= 0 || usage.outputTokens > maximum) return fail();
    costNanoUsd += entry.costNanoUsd;
    if (!Number.isSafeInteger(costNanoUsd)) return fail();
    if (costNanoUsd > input.capNanoUsd) throw new NativeQualificationFailure('cap_exceeded');
  }
  return { calls: 4, costNanoUsd };
}

/** Shared admission reads the ordinary durable rows and counters, never the cache. */
export async function readSharedQualificationAccounting(input: {
  readonly ledger: Pick<SpendLedger, 'flush'>;
  readonly spend: Pick<SpendStore, 'settlements' | 'counters'>;
  readonly requestIds: readonly string[];
  readonly keyId: string;
  readonly workspaceId: string;
  readonly userId?: string;
  readonly deploymentId: string;
  readonly upstreamModelId: string;
  readonly priceVersion: string;
  readonly capNanoUsd: number;
  readonly bounds: readonly { readonly inputTokens: number; readonly outputTokens: number; readonly costNanoUsd: number }[];
  readonly nextBoundNanoUsd: number;
  readonly priceUsage: (usage: NonNullable<SpendSettlement['usage']> & { readonly inputTokens: number; readonly outputTokens: number }) => number;
}): Promise<number> {
  const fail = (): never => { throw new NativeQualificationFailure(); };
  if (input.requestIds.length > 4 || input.requestIds.some((id) => id === '') || new Set(input.requestIds).size !== input.requestIds.length
    || !Number.isSafeInteger(input.capNanoUsd) || input.capNanoUsd <= 0 || !Number.isSafeInteger(input.nextBoundNanoUsd) || input.nextBoundNanoUsd < 0) return fail();
  await input.ledger.flush();
  let attempts = 0;
  for (const [index, requestId] of input.requestIds.entries()) {
    const entries = await input.spend.settlements({ requestId, scope: { kind: 'key', id: input.keyId }, limit: 2 });
    const row = entries[0];
    const bound = input.bounds[index];
    if (entries.length !== 1 || row === undefined || bound === undefined || row.kind !== 'attempt' || row.requestId !== requestId || row.settlementId !== `${requestId}:1`
      || row.deploymentId !== input.deploymentId || row.model !== input.upstreamModelId || row.pricing !== 'priced' || row.priceSource !== 'deployment' || row.priceVersion !== input.priceVersion
      || !Number.isSafeInteger(row.costNanoUsd) || row.costNanoUsd < 0 || row.costNanoUsd > bound.costNanoUsd
      || !row.scopes.some((scope) => scope.kind === 'key' && scope.id === input.keyId)
      || !row.scopes.some((scope) => scope.kind === 'workspace' && scope.id === input.workspaceId)
      || (input.userId !== undefined && !row.scopes.some((scope) => scope.kind === 'user' && scope.id === input.userId))) return fail();
    const usage = row.usage;
    if (usage === undefined || typeof usage.inputTokens !== 'number' || !Number.isSafeInteger(usage.inputTokens) || usage.inputTokens <= 0 || usage.inputTokens > bound.inputTokens
      || typeof usage.outputTokens !== 'number' || !Number.isSafeInteger(usage.outputTokens) || usage.outputTokens <= 0 || usage.outputTokens > bound.outputTokens) return fail();
    if (Object.values(usage).some((value) => typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
      || (usage.cachedInputTokens ?? 0) > usage.inputTokens || (usage.cacheCreationInputTokens ?? 0) > usage.inputTokens
      || (usage.reasoningOutputTokens ?? 0) > usage.outputTokens || input.priceUsage({ ...usage, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens }) !== row.costNanoUsd) return fail();
    attempts += row.costNanoUsd;
    if (!Number.isSafeInteger(attempts)) return fail();
  }
  const counters = await input.spend.counters({ scopeKind: 'key', scopeIds: [input.keyId], window: 'total', from: 0, to: 0 });
  if (counters.length > 1) return fail();
  const counter = counters[0];
  if (counter !== undefined && (counter.scope.kind !== 'key' || counter.scope.id !== input.keyId || counter.window !== 'total' || counter.windowStart !== 0
    || !Number.isSafeInteger(counter.spentNanoUsd))) return fail();
  const durable = counter?.spentNanoUsd ?? 0;
  if ((input.requestIds.length === 0 && durable !== 0) || (input.requestIds.length > 0 && counter === undefined)
    || !Number.isSafeInteger(Math.max(attempts, durable) + input.nextBoundNanoUsd)) return fail();
  if (Math.max(attempts, durable) + input.nextBoundNanoUsd > input.capNanoUsd) throw new NativeQualificationFailure('cap_exceeded');
  return attempts;
}
