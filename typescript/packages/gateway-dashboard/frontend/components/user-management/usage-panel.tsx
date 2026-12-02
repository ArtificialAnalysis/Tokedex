import { useRouter } from 'next/router';
import { useEffect, useState } from 'react';
import * as client from '../../../src/client.js';
import type { CallSummary, UsageSeriesResponse } from '../../../src/observability-dto.js';
import { coverageLine, formatUsd, relativeTime, requestHref, seriesWindowFor, type SeriesMetric } from '../../../src/user-management/shared.js';
import { Stats, Tabs } from '../common.js';
import { useGateway } from '../gateway.js';
import { DataTable, type Column } from './data-table.js';
import { UsageChart } from './usage-chart.js';
import type { UsageSubject } from './usage-subject.js';
import { useWorkspaceScope } from './workspace-scope.js';

const RANGES = [
  ['7d', 'Last 7 days'],
  ['30d', 'Last 30 days'],
] as const;

const METRICS: readonly (readonly [SeriesMetric, string])[] = [
  ['calls', 'Requests'],
  ['totalTokens', 'Tokens'],
  ['costUsd', 'Cost'],
];

/**
 * One key's, person's or workspace's usage: the series by model, the totals
 * with how much of them the providers reported, the calls themselves, and a
 * server-side CSV of either.
 */
export function UsagePanel({ subject }: { subject: UsageSubject }) {
  const { request } = useGateway();
  const router = useRouter();
  const scopeId = useWorkspaceScope()?.id ?? null;
  const [range, setRange] = useState<'7d' | '30d'>('7d');
  const [metric, setMetric] = useState<SeriesMetric>('calls');
  const [series, setSeries] = useState<UsageSeriesResponse | null>(null);
  const [calls, setCalls] = useState<client.CallListView | null>(null);
  const [cursors, setCursors] = useState<readonly (string | undefined)[]>([undefined]);
  const [error, setError] = useState('');
  const [since] = useState(() => new Map(RANGES.map(([id]) => [id, seriesWindowFor(id, Date.now())])));
  const span = since.get(range)!;
  const cursor = cursors.at(-1);
  const subjectKey = JSON.stringify(subject);
  useEffect(() => {
    const abort = new AbortController();
    setError('');
    request(client.usageSeriesRequest({ interval: span.interval, since: span.since, groupBy: 'model', top: 6, ...subject }), abort.signal).then(
      (json) => setSeries(client.parseUsageSeries(json)),
      (e: unknown) => !abort.signal.aborted && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => abort.abort();
  }, [request, subjectKey, range]);
  useEffect(() => {
    const abort = new AbortController();
    request(client.callsRequest({ since: span.since, limit: 25, ...(cursor === undefined ? {} : { cursor }), ...subject }), abort.signal).then(
      (json) => setCalls(client.parseCallList(json)),
      (e: unknown) => !abort.signal.aborted && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => abort.abort();
  }, [request, subjectKey, range, cursor]);
  const hidden = series?.money === 'hidden';
  const summary = series?.summary;
  const columns: readonly Column<CallSummary>[] = [
    { id: 'when', header: 'When', cell: (call) => <span title={call.startedAt}>{relativeTime(call.startedAt, Date.now())}</span>, sort: (call) => call.startedAt },
    { id: 'model', header: 'Model', cell: (call) => <span className="mono">{call.model ?? '—'}</span>, sort: (call) => call.model ?? '' },
    {
      id: 'status',
      header: 'Status',
      cell: (call) =>
        call.status === 'ok' ? <span className="chip chip-ok">ok</span> : <span className="chip chip-err">{call.error?.code ?? call.error?.httpStatus ?? 'error'}</span>,
    },
    { id: 'tokens', header: 'Tokens', numeric: true, cell: (call) => (call.usageReported ? client.formatTokens(call.totalTokens) : '—'), sort: (call) => call.totalTokens },
    ...(hidden ? [] : [{ id: 'cost', header: 'Cost', numeric: true, cell: (call: CallSummary) => (call.costUsd === undefined ? '—' : formatUsd(call.costUsd)), sort: (call: CallSummary) => call.costUsd ?? 0 }]),
    { id: 'duration', header: 'Duration', numeric: true, cell: (call) => client.formatDuration(call.durationMs), sort: (call) => call.durationMs ?? 0 },
  ];
  const csv = (kind: 'series' | 'calls') => {
    const spec = kind === 'series'
      ? client.usageSeriesRequest({ interval: span.interval, since: span.since, groupBy: 'model', format: 'csv', ...subject })
      : client.callsRequest({ since: span.since, format: 'csv', ...subject });
    return spec.url;
  };
  return (
    <div className="stack">
      <div className="row-between">
        <Tabs values={RANGES.map(([, name]) => name)} active={RANGES.find(([id]) => id === range)![1]} onChange={(name) => {
          setRange(RANGES.find(([, label]) => label === name)![0]);
          setCursors([undefined]);
        }} />
        <div className="row" role="group" aria-label="Measure">
          {METRICS.filter(([id]) => !(hidden && id === 'costUsd')).map(([id, name]) => (
            <button key={id} type="button" className="chip chip-choice" aria-pressed={metric === id} onClick={() => setMetric(id)}>
              {name}
            </button>
          ))}
        </div>
      </div>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {summary !== undefined && (
        <Stats
          values={[
            ['Requests', client.formatNumber(summary.calls)],
            ['Tokens', client.formatTokens(summary.totalTokens)],
            ...(hidden ? [] : ([['Cost', formatUsd(summary.costUsd ?? 0)]] as const)),
            ['Refused', client.formatNumber(summary.rejected)],
          ]}
        />
      )}
      {summary !== undefined && coverageLine(summary) !== null && <p className="notice">{coverageLine(summary)}</p>}
      {series !== null && series.series.length > 0 ? (
        <UsageChart response={series} metric={hidden && metric === 'costUsd' ? 'calls' : metric} title={`Usage by model, ${RANGES.find(([id]) => id === range)![1].toLowerCase()}`} />
      ) : (
        series !== null && <p className="notice">No calls in this range.</p>
      )}
      <DataTable
        label="Calls"
        rows={calls?.data ?? []}
        columns={columns}
        rowKey={(call) => call.id}
        // A call opens as its request in Observability, in the workspace it was sent in.
        onRowClick={(call) => void router.push(requestHref(call.id, call.workspaceId ?? subject.workspaceId ?? scopeId))}
        loading={calls === null}
        empty={<p className="notice">No calls in this range.</p>}
        server={{
          hasNext: calls?.hasMore === true,
          hasPrevious: cursors.length > 1,
          onNext: () => calls?.next && setCursors([...cursors, calls.next]),
          onPrevious: () => setCursors(cursors.slice(0, -1)),
        }}
        toolbar={
          <span className="row">
            <a className="btn btn-ghost" href={csv('calls')} download>
              Calls CSV
            </a>
            <a className="btn btn-ghost" href={csv('series')} download>
              Series CSV
            </a>
          </span>
        }
      />
    </div>
  );
}
