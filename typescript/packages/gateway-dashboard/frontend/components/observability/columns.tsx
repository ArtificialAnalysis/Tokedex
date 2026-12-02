import type { ReactNode } from 'react';
import * as client from '../../../src/client.js';
import type { AttributionDirectoryView, CallSummary, TokenTotals, TraceSummary, UsageGroupBy } from '../../../src/observability-dto.js';
import { RefusedTraceName } from '../refusals.js';
import { EntityName } from '../user-management/entity-name.js';

export const columns = [
  ['created', 'Last activity'],
  ['name', 'Name'],
  ['agent', 'Model alias'],
  ['project', 'Project'],
  ['input', 'Input tokens'],
  ['output', 'Output tokens'],
  ['tags', 'Tags'],
  ['duration', 'Response time'],
  ['llm_calls', 'LLM calls'],
  ['tool_calls', 'Tool calls'],
  ['errors', 'Errors'],
  ['cached', 'Cached input tokens'],
  ['cache_write', 'Cache write tokens'],
  ['reasoning', 'Reasoning output tokens'],
  ['cost', 'Estimated cost'],
  ['start', 'Created'],
] as const;
export const defaultColumns = columns
  .map(([id]) => id)
  .filter((id) => !['cached', 'cache_write', 'start'].includes(id));
export const dimensions: UsageGroupBy[] = [
  'agent',
  'model',
  'provider',
  'key',
  'tag',
  'project',
];
export function traceValue(row: TraceSummary, key: string, refusals: client.RefusalTally | undefined): string | number {
  switch (key) {
    case 'created':
      return row.endedAt ?? row.startedAt;
    case 'start':
      return row.startedAt;
    case 'name':
      return row.title || row.id;
    case 'agent':
      return row.agentName ?? '—';
    case 'project':
      return row.projectName || row.projectId || '—';
    case 'input':
      return row.inputTokens;
    case 'output':
      return row.outputTokens;
    case 'tags':
      return row.tags.join(', ');
    case 'duration':
      return row.responseTimeMs ?? 0;
    case 'llm_calls':
      return client.llmCallCount(row, refusals);
    case 'tool_calls':
      return row.toolCalls;
    case 'errors':
      return row.errors;
    case 'cached':
      return row.cachedInputTokens;
    case 'cache_write':
      return row.cacheCreationInputTokens;
    case 'reasoning':
      return row.reasoningOutputTokens;
    case 'cost':
      return row.costUsd;
    default:
      return '';
  }
}
// What an amount reads as when its reader may not see it: never $0.00.
export const HIDDEN_AMOUNT = '—';

export function traceCell(row: TraceSummary, key: string, refusals: client.RefusalTally | undefined, moneyHidden = false): ReactNode {
  const value = traceValue(row, key, refusals);
  if (key === 'created' || key === 'start')
    return (
      <span title={client.formatAbsoluteDate(String(value))}>
        {client.formatRelativeDate(String(value), Date.now())}
      </span>
    );
  if (key === 'cost') return moneyHidden ? HIDDEN_AMOUNT : client.formatCost(Number(value));
  if (key === 'duration') return client.formatDuration(row.responseTimeMs);
  if (key === 'name' && client.isRefusedTrace(row)) return <RefusedTraceName trace={row} refusal={refusals?.newest.get(row.id)} />;
  if (key === 'name')
    return (
      <>
        <span className={`chip chip-${row.status === 'error' ? 'err' : 'ok'}`}>
          {row.status}
        </span>{' '}
        {value}
      </>
    );
  if (key === 'input')
    return client.formatInputTokensWithCached(
      Number(value),
      row.cachedInputTokens,
    );
  return typeof value === 'number' ? client.formatNumber(value) : value;
}
export function totalsStats(t?: TokenTotals & { readonly unpricedCalls?: number }, moneyHidden = false) {
  return [
    ['Input tokens', client.formatTokens(t?.inputTokens ?? 0)],
    ['Output tokens', client.formatTokens(t?.outputTokens ?? 0)],
    ['Reasoning tokens', client.formatTokens(t?.reasoningOutputTokens ?? 0)],
    costStat(t, moneyHidden),
  ] as const;
}
// A trace's and a call's tokens are in their breakdown, whose input counts the cache too.
export function costStat(t?: Pick<TokenTotals, 'costUsd'> & { readonly unpricedCalls?: number }, moneyHidden = false) {
  return ['Estimated cost', moneyHidden ? HIDDEN_AMOUNT : client.formatCostTotal(t?.costUsd ?? 0, t?.unpricedCalls)] as const;
}

// The Requests view: one row per request, read from the call list, which
// holds only what its reader may see.
export const requestColumns = [
  ['when', 'When'],
  ['status', 'Status'],
  ['model', 'Model'],
  ['key', 'Key'],
  ['input', 'Input tokens'],
  ['output', 'Output tokens'],
  ['duration', 'Duration'],
  ['cost', 'Cost'],
] as const;

export function requestValue(row: CallSummary, key: string): string | number {
  switch (key) {
    case 'when':
      return row.startedAt;
    case 'status':
      return row.status === 'ok' ? 'ok' : (row.error?.code ?? 'error');
    case 'model':
      return row.model ?? '';
    case 'key':
      return row.keyId ?? '';
    case 'input':
      return row.inputTokens;
    case 'output':
      return row.outputTokens;
    case 'duration':
      return row.durationMs ?? 0;
    case 'cost':
      return row.costUsd ?? 0;
    default:
      return '';
  }
}

export function requestCell(row: CallSummary, key: string, directory: AttributionDirectoryView | undefined, moneyHidden: boolean): ReactNode {
  switch (key) {
    case 'when':
      return <span className="nowrap" title={client.formatAbsoluteDate(row.startedAt)}>{client.formatRelativeDate(row.startedAt, Date.now())}</span>;
    case 'status':
      if (row.status === 'ok') return <span className="chip chip-ok">ok</span>;
      return <span className="chip chip-err">{row.kind === 'gateway_request_outcome' ? `refused ${row.error?.httpStatus ?? ''} ${row.error?.code ?? ''}`.trim() : (row.error?.code ?? row.error?.httpStatus ?? 'failed')}</span>;
    case 'model':
      return row.provider === null ? '—' : <span className="mono">{row.provider} / {row.model}</span>;
    case 'key':
      return row.keyId === null ? '—' : <EntityName id={row.keyId} entity={directory?.keys[row.keyId]} kind="key" />;
    case 'input':
      return row.usageReported ? client.formatInputTokensWithCached(row.inputTokens, row.cachedInputTokens) : '—';
    case 'output':
      return row.usageReported ? client.formatTokens(row.outputTokens) : '—';
    case 'duration':
      return client.formatDuration(row.durationMs);
    case 'cost':
      return moneyHidden || row.costUsd === undefined ? HIDDEN_AMOUNT : client.formatCost(row.costUsd);
    default:
      return '';
  }
}
