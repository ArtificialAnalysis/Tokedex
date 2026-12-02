// What the Usage and Observability pages add with user management on: the
// usage series as a chart, how much of it the providers reported, a banner
// when the range reaches past what retention kept, and a key's, person's or
// workspace's own usage one click from its row.

import Link from 'next/link';
import { useEffect, useState } from 'react';
import * as client from '../../../src/client.js';
import type { StoreStatus, UsageCoverage, UsageGroupBy, UsageSeriesResponse } from '../../../src/observability-dto.js';
import { coverageLine, formatUtc, scopedHref, seriesWindowFor, usageDimensionLabel, type SeriesMetric } from '../../../src/user-management/shared.js';
import { Drawer } from '../common.js';
import { useGateway } from '../gateway.js';
import { UsageChart } from './usage-chart.js';
import { UsagePanel } from './usage-panel.js';
import { usageDrawerSubject } from './usage-subject.js';
import { useWorkspaceScope } from './workspace-scope.js';

const METRICS: readonly (readonly [SeriesMetric, string])[] = [
  ['calls', 'Requests'],
  ['totalTokens', 'Tokens'],
  ['costUsd', 'Cost'],
];

/**
 * The Usage page's series for a group-by and range, read again on each
 * `revision`; null while it loads, when it cannot be read, and where `enabled`
 * is false (a gateway without user management serves no series).
 */
export function useUsageSeries(enabled: boolean, groupBy: UsageGroupBy, range: string, revision: number, workspaceId?: string): UsageSeriesResponse | null {
  const { request } = useGateway();
  const [series, setSeries] = useState<UsageSeriesResponse | null>(null);
  useEffect(() => {
    if (!enabled) {
      setSeries(null);
      return;
    }
    const abort = new AbortController();
    const span = seriesWindowFor(range, Date.now());
    request(client.usageSeriesRequest({ ...span, groupBy, top: 8, ...(workspaceId === undefined ? {} : { workspaceId }) }), abort.signal).then(
      (json) => !abort.signal.aborted && setSeries(client.parseUsageSeries(json)),
      () => !abort.signal.aborted && setSeries(null),
    );
    return () => abort.abort();
  }, [enabled, request, groupBy, range, revision, workspaceId]);
  return series;
}

export function UsageInsights({
  series,
  groupBy,
  range,
  coverage,
  status,
  since,
}: {
  series: UsageSeriesResponse | null;
  groupBy: UsageGroupBy;
  range: string;
  coverage: UsageCoverage | undefined;
  status: StoreStatus | null;
  since: string | undefined;
}) {
  const [metric, setMetric] = useState<SeriesMetric>('calls');
  const hidden = series?.money === 'hidden';
  const retention = status?.oldestStartedAt ?? null;
  const cut = since !== undefined && retention !== null && since < retention;
  const directory = series?.directory;
  const names = (name: string) => directory?.keys[name]?.name ?? directory?.users[name]?.name ?? directory?.workspaces[name]?.name ?? name;
  return (
    <div className="stack">
      {cut && (
        <p className="um-banner" role="status">
          Retention has removed calls before {formatUtc(retention)}, so this range starts there.
        </p>
      )}
      {coverageLine(coverage) !== null && <p className="notice">{coverageLine(coverage)}</p>}
      {/* A window of refusals alone has nothing to plot: they carry no calls, tokens or cost. */}
      {series !== null && series.series.length > 0 && series.summary.calls > 0 && (
        <div className="card card-body">
          <div className="row-between">
            <span className="section-title">Over time{range === 'all' ? ' (last 30 days)' : ''}</span>
            <div className="row" role="group" aria-label="Measure">
              {METRICS.filter(([id]) => !(hidden && id === 'costUsd')).map(([id, name]) => (
                <button key={id} type="button" className="chip chip-choice" aria-pressed={metric === id} onClick={() => setMetric(id)}>
                  {name}
                </button>
              ))}
            </div>
          </div>
          <UsageChart response={series} metric={hidden && metric === 'costUsd' ? 'calls' : metric} label={names} title={`Usage by ${usageDimensionLabel(groupBy).toLowerCase()} over time`} />
        </div>
      )}
    </div>
  );
}

/** A row of a report by key, person or workspace: that one's own usage. */
export function AttributedUsageDrawer({ groupBy, id, label, onClose }: { groupBy: 'key' | 'user' | 'workspace'; id: string; label: string; onClose: () => void }) {
  // The report is the selected workspace's, so a key's or a person's usage
  // here is theirs in it, as its row counts it; with every workspace
  // selected, theirs everywhere. Its keys are the workspace's too; with every
  // workspace selected, the API keys page lists them all.
  const scope = useWorkspaceScope();
  const subject = usageDrawerSubject(groupBy, id, scope?.id ?? null);
  return (
    <Drawer
      title={label}
      subtitle={`Usage of ${groupBy === 'key' ? 'this key' : 'this one'}`}
      wide
      onClose={onClose}
      footer={
        groupBy === 'key' ? (
          <Link className="btn btn-primary" href={scopedHref(`/api-keys/?${new URLSearchParams({ key: id, type: 'inference' }).toString()}`, scope?.id ?? null)}>
            Open the key
          </Link>
        ) : undefined
      }
    >
      <UsagePanel subject={subject} />
    </Drawer>
  );
}
