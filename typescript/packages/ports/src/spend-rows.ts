// How ledger records map onto the relational tables the embedded SQLite
// ledger and the Postgres adapter share, so a settlement round-trips the same
// through both: optional fields absent in, absent out; money and counts as
// integers (pg returns int8 as text, hence `Number`).

import type { SpendScope, SpendSettlement, SpendCounter, SpendModelCounter, SpendUnpricedGroup } from './spend.js';
import type { RowAsRead } from './access-store-rows.js';
import { assertSpendProviderKey, assertSpendUsageDetail, type SpendCounterDelta, type SpendModelCounterDelta } from './spend-support.js';

export interface SpendTokenColumns {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cached_input_tokens: number;
  readonly cache_creation_input_tokens: number;
  readonly reasoning_output_tokens: number;
}

export interface SpendCounterRowValues extends SpendTokenColumns {
  readonly scope_kind: SpendScope['kind'];
  readonly scope_id: string;
  readonly window_kind: SpendCounter['window'];
  readonly window_start: number;
  readonly spent_nano_usd: number;
  readonly calls: number;
  readonly unpriced_calls: number;
  readonly estimated_calls: number;
  readonly updated_at: number;
}

export interface SpendModelCounterRowValues extends SpendTokenColumns {
  readonly scope_kind: SpendScope['kind'];
  readonly scope_id: string;
  readonly day: number;
  readonly provider: string;
  readonly model: string;
  readonly spent_nano_usd: number;
  readonly calls: number;
  readonly updated_at: number;
}

export interface SpendSettlementRowValues {
  readonly settlement_id: string;
  readonly kind: SpendSettlement['kind'];
  readonly request_id: string | null;
  readonly admitted_at: number;
  readonly settled_at: number;
  readonly scopes: string;
  readonly windows: string | null;
  readonly cost_nano_usd: number;
  readonly pricing: SpendSettlement['pricing'];
  readonly provider: string | null;
  readonly model: string | null;
  readonly deployment_id: string | null;
  readonly provider_key: string | null;
  readonly price_source: string | null;
  readonly price_version: string | null;
  readonly usage: string | null;
  readonly usage_detail: string | null;
  readonly reason_code: NonNullable<SpendSettlement['reasonCode']> | null;
  readonly repriced_at: number | null;
}

/** One `unpricedUsage` group as both backends select it. */
export interface SpendUnpricedGroupRowValues extends SpendTokenColumns {
  readonly provider: string;
  readonly model: string;
  readonly deployment_id: string | null;
  readonly provider_api_id: string | null;
  readonly has_usage: boolean;
  /** Comma-separated positive-count tool ids. The id grammar excludes commas. */
  readonly tools: string;
  readonly calls: number;
  readonly estimated_calls: number;
  readonly cache_creation_long_input_tokens: number;
  readonly first_settled_at: number;
  readonly last_settled_at: number;
}

export const SPEND_TOKEN_COLUMNS = [
  'input_tokens', 'output_tokens', 'cached_input_tokens', 'cache_creation_input_tokens', 'reasoning_output_tokens',
] as const satisfies readonly (keyof SpendTokenColumns)[];
/** What a counter upsert adds to the stored row: `SPEND_COUNTER_AMOUNTS` as columns. */
export const SPEND_COUNTER_AMOUNT_COLUMNS = [
  'spent_nano_usd', 'calls', 'unpriced_calls', 'estimated_calls', ...SPEND_TOKEN_COLUMNS,
] as const satisfies readonly (keyof SpendCounterRowValues)[];
export const SPEND_MODEL_COUNTER_AMOUNT_COLUMNS = ['spent_nano_usd', 'calls', ...SPEND_TOKEN_COLUMNS] as const satisfies readonly (keyof SpendModelCounterRowValues)[];
/** Every column in table order: the primary key, the amounts, then `updated_at`. */
export const SPEND_COUNTER_COLUMNS = [
  'scope_kind', 'scope_id', 'window_kind', 'window_start', ...SPEND_COUNTER_AMOUNT_COLUMNS, 'updated_at',
] as const satisfies readonly (keyof SpendCounterRowValues)[];
export const SPEND_MODEL_COUNTER_COLUMNS = [
  'scope_kind', 'scope_id', 'day', 'provider', 'model', ...SPEND_MODEL_COUNTER_AMOUNT_COLUMNS, 'updated_at',
] as const satisfies readonly (keyof SpendModelCounterRowValues)[];

function tokenColumns(delta: SpendCounterDelta | SpendModelCounterDelta): SpendTokenColumns {
  return {
    input_tokens: delta.inputTokens,
    output_tokens: delta.outputTokens,
    cached_input_tokens: delta.cachedInputTokens,
    cache_creation_input_tokens: delta.cacheCreationInputTokens,
    reasoning_output_tokens: delta.reasoningOutputTokens,
  };
}

function tokenFields(row: RowAsRead<SpendTokenColumns>) {
  return {
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    cachedInputTokens: Number(row.cached_input_tokens),
    cacheCreationInputTokens: Number(row.cache_creation_input_tokens),
    reasoningOutputTokens: Number(row.reasoning_output_tokens),
  };
}

/** The row a counter upsert inserts, or adds to an existing row. */
export function spendCounterDeltaRowValues(delta: SpendCounterDelta, updatedAt: number): SpendCounterRowValues {
  return {
    scope_kind: delta.scope.kind,
    scope_id: delta.scope.id,
    window_kind: delta.window,
    window_start: delta.windowStart,
    spent_nano_usd: delta.spentNanoUsd,
    calls: delta.calls,
    unpriced_calls: delta.unpricedCalls,
    estimated_calls: delta.estimatedCalls,
    ...tokenColumns(delta),
    updated_at: updatedAt,
  };
}

export function spendModelCounterDeltaRowValues(delta: SpendModelCounterDelta, updatedAt: number): SpendModelCounterRowValues {
  return {
    scope_kind: delta.scope.kind,
    scope_id: delta.scope.id,
    day: delta.day,
    provider: delta.provider,
    model: delta.model,
    spent_nano_usd: delta.spentNanoUsd,
    calls: delta.calls,
    ...tokenColumns(delta),
    updated_at: updatedAt,
  };
}

export function spendCounterFromRow(row: RowAsRead<SpendCounterRowValues>): SpendCounter {
  return {
    scope: { kind: String(row.scope_kind) as SpendScope['kind'], id: String(row.scope_id) },
    window: String(row.window_kind) as SpendCounter['window'],
    windowStart: Number(row.window_start),
    spentNanoUsd: Number(row.spent_nano_usd),
    calls: Number(row.calls),
    unpricedCalls: Number(row.unpriced_calls),
    estimatedCalls: Number(row.estimated_calls),
    ...tokenFields(row),
    updatedAt: Number(row.updated_at),
  };
}

export function spendModelCounterFromRow(row: RowAsRead<SpendModelCounterRowValues>): SpendModelCounter {
  return {
    scope: { kind: String(row.scope_kind) as SpendScope['kind'], id: String(row.scope_id) },
    day: Number(row.day),
    provider: String(row.provider),
    model: String(row.model),
    spentNanoUsd: Number(row.spent_nano_usd),
    calls: Number(row.calls),
    ...tokenFields(row),
    updatedAt: Number(row.updated_at),
  };
}

export function spendSettlementRowValues(settlement: SpendSettlement): SpendSettlementRowValues {
  if (settlement.providerKey !== undefined) assertSpendProviderKey(settlement.providerKey);
  return {
    settlement_id: settlement.settlementId,
    kind: settlement.kind,
    request_id: settlement.requestId ?? null,
    admitted_at: settlement.admittedAt,
    settled_at: settlement.settledAt,
    scopes: JSON.stringify(settlement.scopes.map((scope) => ({ kind: scope.kind, id: scope.id }))),
    windows: settlement.windows === undefined ? null : JSON.stringify(settlement.windows),
    cost_nano_usd: settlement.costNanoUsd,
    pricing: settlement.pricing,
    provider: settlement.provider ?? null,
    model: settlement.model ?? null,
    deployment_id: settlement.deploymentId ?? null,
    provider_key: settlement.providerKey === undefined ? null : JSON.stringify({ id: settlement.providerKey.id, slot: settlement.providerKey.slot, origin: settlement.providerKey.origin }),
    price_source: settlement.priceSource ?? null,
    price_version: settlement.priceVersion ?? null,
    usage: settlement.usage === undefined ? null : JSON.stringify(settlement.usage),
    usage_detail: settlement.usageDetail === undefined ? null : JSON.stringify(settlement.usageDetail),
    reason_code: settlement.reasonCode ?? null,
    repriced_at: settlement.repricedAt ?? null,
  };
}

/** `json` reads a JSON column as the driver returns it (text for SQLite, parsed for pg). */
export function spendSettlementFromRow(row: RowAsRead<SpendSettlementRowValues>, json: (value: unknown) => unknown): SpendSettlement {
  const optional = <K extends string>(key: K, value: unknown): { [P in K]?: string } =>
    (value === null || value === undefined ? {} : { [key]: String(value) }) as { [P in K]?: string };
  const providerKey = row.provider_key == null ? undefined : json(row.provider_key);
  if (providerKey !== undefined) assertSpendProviderKey(providerKey);
  const usageDetail = row.usage_detail == null ? undefined : json(row.usage_detail);
  if (usageDetail !== undefined) assertSpendUsageDetail(usageDetail);
  return {
    settlementId: String(row.settlement_id),
    kind: String(row.kind) as SpendSettlement['kind'],
    admittedAt: Number(row.admitted_at),
    settledAt: Number(row.settled_at),
    scopes: json(row.scopes) as SpendScope[],
    ...(row.windows === null || row.windows === undefined ? {} : { windows: json(row.windows) as SpendSettlement['windows'] & object }),
    costNanoUsd: Number(row.cost_nano_usd),
    pricing: String(row.pricing) as SpendSettlement['pricing'],
    ...optional('requestId', row.request_id),
    ...optional('provider', row.provider),
    ...optional('model', row.model),
    ...optional('deploymentId', row.deployment_id),
    ...(providerKey === undefined ? {} : { providerKey }),
    ...optional('priceSource', row.price_source),
    ...optional('priceVersion', row.price_version),
    ...(row.usage === null || row.usage === undefined ? {} : { usage: json(row.usage) as NonNullable<SpendSettlement['usage']> }),
    ...(usageDetail === undefined ? {} : { usageDetail }),
    ...(row.reason_code === null || row.reason_code === undefined ? {} : { reasonCode: String(row.reason_code) as NonNullable<SpendSettlement['reasonCode']> }),
    ...(row.repriced_at === null || row.repriced_at === undefined ? {} : { repricedAt: Number(row.repriced_at) }),
  };
}

export function spendUnpricedGroupFromRow(row: RowAsRead<SpendUnpricedGroupRowValues>): SpendUnpricedGroup {
  return {
    provider: String(row.provider),
    model: String(row.model),
    ...(row.deployment_id === null || row.deployment_id === undefined ? {} : { deploymentId: String(row.deployment_id) }),
    ...(row.provider_api_id === null || row.provider_api_id === undefined ? {} : { providerApiId: String(row.provider_api_id) }),
    hasUsage: Boolean(row.has_usage),
    tools: row.tools === '' ? [] : String(row.tools).split(','),
    calls: Number(row.calls),
    estimatedCalls: Number(row.estimated_calls),
    cacheCreationLongInputTokens: Number(row.cache_creation_long_input_tokens),
    ...tokenFields(row),
    firstSettledAt: Number(row.first_settled_at),
    lastSettledAt: Number(row.last_settled_at),
  };
}
