import { useEffect, useState } from 'react';
import { sessionSourceLabel } from '../../../src/request-lookup.js';
import { CopyButton } from '../user-management/copy-button.js';
import * as client from '../../../src/client.js';
import type { SpanDetail, TraceDetail } from '../../../src/observability-dto.js';
import { tokenBreakdown } from '../../../src/token-breakdown.js';
import { Drawer, Empty, ErrorMessage, Loading, Stats, Tabs } from '../common.js';
import { FixLinkContext, fixReaderOf } from '../failure-help.js';
import { useGateway } from '../gateway.js';
import { RefusalKey, RefusedCard, refusalFixKey, refusalTitle } from '../refusals.js';
import { TokenBreakdownCard } from '../token-breakdown.js';
import { useUserManagement } from '../user-management/features.js';
import { HIDDEN_AMOUNT, costStat } from './columns.js';
import { FixPageLink, KeyValues, Raw, SmallTable, TimelineBar } from './parts.js';
import { SpanPane } from './span-pane.js';

const NO_REFUSAL_CALLS: client.TraceRefusalCalls = { calls: new Map(), directory: { keys: {}, users: {}, workspaces: {} } };

/** A trace's drawer, whose fix buttons are the dashboard's client-side links. */
interface TraceDrawerProps {
  readonly id: string;
  /** The request shown in the Requests tab; its first when empty. */
  readonly request: string;
  /** The open tab; Summary, or Requests when a request is named, when empty. */
  readonly tab: string;
  readonly onChange: (changes: Record<string, string>) => void;
  readonly onClose: () => void;
}

export function TraceDrawer(props: TraceDrawerProps) {
  return (
    <FixLinkContext.Provider value={FixPageLink}>
      <TraceDrawerContent {...props} />
    </FixLinkContext.Provider>
  );
}

function TraceDrawerContent({ id, request: selected, tab: openTab, onChange, onClose }: TraceDrawerProps) {
  const { request } = useGateway();
  const um = useUserManagement();
  const attributed = um !== null;
  const reader = fixReaderOf(um);
  const [detail, setDetail] = useState<TraceDetail | null>(null);
  // This trace's refusals from the call list, which names their keys.
  const [refusalCalls, setRefusalCalls] = useState<client.TraceRefusalCalls | null>(null);
  // With user management on a span is a request; the Python and Rust
  // gateways keep the words they had.
  const tabs = attributed ? ['Summary', 'Requests', 'Timeline', 'Raw'] : ['Summary', 'Spans', 'Timeline', 'Raw'];
  const callsTab = tabs[1]!;
  // The tab and the request are in the URL, so a link opens the drawer on them.
  const tab = tabs.includes(openTab) ? openTab : selected !== '' ? callsTab : 'Summary';
  const setTab = (name: string) => onChange({ tab: name });
  const spanId = selected;
  const setSpanId = (requestId: string) => onChange({ request: requestId, tab: callsTab });
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    setDetail(null);
    setError('');
    void request(client.traceDetailRequest(id), abort.signal)
      .then(client.parseTraceDetail)
      .then((value) => {
        if (!abort.signal.aborted) setDetail(value);
      })
      .catch((e: unknown) => {
        if (!abort.signal.aborted) setError(e instanceof Error ? e.message : 'The request failed.');
      });
    return () => abort.abort();
  }, [id, request, revision]);
  const refused = detail?.calls.filter(client.isRefusal) ?? [];
  const providerCalls = detail?.calls.filter((call) => !client.isRefusal(call)) ?? [];
  const refusedOnly = refused.length > 0 && providerCalls.length === 0;
  useEffect(() => {
    setRefusalCalls(null);
    const spans = detail?.calls.filter(client.isRefusal) ?? [];
    if (!attributed || detail === null || spans.length === 0) return;
    const abort = new AbortController();
    client.readTraceRefusalCalls(detail.id, spans, (spec) => request(spec, abort.signal)).then(
      (calls) => !abort.signal.aborted && setRefusalCalls(calls),
      // Without them each refusal still shows its status, code, API and the span's own key, and points at the key list.
      () => !abort.signal.aborted && setRefusalCalls(NO_REFUSAL_CALLS),
    );
    return () => abort.abort();
  }, [attributed, detail, request]);
  const callOf = (span: SpanDetail) => refusalCalls?.calls.get(span.id);
  // The refused keys are being read: no fix link names one until they are.
  const keysPending = attributed && refused.length > 0 && refusalCalls === null;
  const span = detail?.calls.find((s) => s.id === spanId) ?? detail?.calls[0];
  const moneyHidden = detail?.money === 'hidden';
  const models = new Map<
    string,
    { calls: number; input: number; output: number; cost: number }
  >();
  const tools = new Map<string, number>();
  for (const call of providerCalls) {
    const name = `${call.provider} / ${call.model}`;
    const sums = models.get(name) ?? { calls: 0, input: 0, output: 0, cost: 0 };
    sums.calls++;
    sums.input += call.inputTokens;
    sums.output += call.outputTokens;
    sums.cost += call.costUsd;
    models.set(name, sums);
    for (const name of call.toolCallNames ?? [])
      tools.set(name, (tools.get(name) ?? 0) + 1);
  }
  const start = detail ? Date.parse(detail.startedAt) : 0;
  const duration = Math.max(
    1,
    ...(detail?.calls.map(
      (c) => Date.parse(c.endedAt ?? c.startedAt) - start,
    ) ?? [1]),
  );
  return (
    <Drawer
      title={refusedOnly ? refusalTitle(refused[0]!) : detail?.title || (attributed ? 'Request details' : 'Trace details')}
      subtitle={attributed ? <DrawerId detail={detail} id={id} /> : id}
      onClose={onClose}
      wide
    >
      <Tabs values={tabs} active={tab} onChange={setTab} />
      <ErrorMessage error={error} retry={() => setRevision((v) => v + 1)} />
      {!detail && !error ? (
        <Loading />
      ) : (
        detail && (
          <div className="obs-tabpane">
            {tab === 'Summary' && (
              <>
                <KeyValues
                  values={[
                    ['Project', detail.projectName || detail.projectId],
                    ['Model alias', detail.agentName],
                    ['API', detail.endpoint],
                  ]}
                />
                <Stats
                  values={[
                    [attributed ? 'Requests' : 'LLM calls', detail.callCount - refused.length],
                    costStat(detail, moneyHidden),
                    [
                      'Response time',
                      client.formatDuration(detail.responseTimeMs),
                    ],
                    ['Tool calls', detail.toolCalls],
                  ]}
                />
                <TokenBreakdownCard breakdown={tokenBreakdown(providerCalls)} />
                {refused.length > 0 && (
                  <RefusedCard
                    refusals={refused.map((span) => ({ span, call: callOf(span) }))}
                    directory={refusalCalls?.directory}
                    reader={reader}
                    keysPending={keysPending}
                  />
                )}
                {!refusedOnly && (
                  <>
                    <SmallTable
                      title="Models"
                      headers={['Model', 'Calls', 'Input', 'Output', 'Cost']}
                      rows={[...models].map(([name, sums]) => [
                        name,
                        sums.calls,
                        sums.input,
                        sums.output,
                        moneyHidden ? HIDDEN_AMOUNT : client.formatCost(sums.cost),
                      ])}
                    />
                    <SmallTable
                      title="Tools Used"
                      headers={['Tool', 'Calls']}
                      rows={
                        providerCalls.some((c) => c.toolCallNames !== undefined)
                          ? [...tools].map(([name, count]) => [name, count])
                          : providerCalls
                              .filter((c) => (c.requestSummary?.toolCount ?? 0) > 0)
                              .map((c) => [
                                `${c.provider} / ${c.model}`,
                                c.requestSummary?.toolCount,
                              ])
                      }
                    />
                    <SmallTable
                      title="Tool Activity"
                      headers={['At', 'Stage', 'Provider / model']}
                      rows={detail.events.map((e) => [
                        client.formatAbsoluteDate(e.at),
                        e.stage,
                        `${e.provider} / ${e.model}`,
                      ])}
                    />
                  </>
                )}
              </>
            )}
            {tab === callsTab && (
              <div className="spans-layout">
                <div className="spans-sidebar">
                  {detail.calls.map((call) => (
                    <button
                      key={call.id}
                      className={`span-item ${call.id === span?.id ? 'active' : ''}`}
                      onClick={() => setSpanId(call.id)}
                    >
                      {client.isRefusal(call) ? 'Refused' : call.model}
                      <span className="span-sub">
                        {client.isRefusal(call)
                          ? (client.refusalReason(call.error) ?? call.status)
                          : `${call.provider} · ${call.status}`}{' '}
                        · {client.formatDuration(call.durationMs)}
                      </span>
                    </button>
                  ))}
                </div>
                {span ? (
                  <SpanPane
                    span={span}
                    moneyHidden={moneyHidden}
                    reader={reader}
                    fixKey={refusalFixKey(callOf(span), refusalCalls?.directory, keysPending)}
                    keyName={
                      client.isRefusal(span) ? (
                        <RefusalKey span={span} call={callOf(span)} directory={refusalCalls?.directory} />
                      ) : (
                        span.keyLabel || span.keyHash
                      )
                    }
                  />
                ) : (
                  <Empty title={attributed ? 'No requests recorded' : 'No spans recorded'} />
                )}
              </div>
            )}
            {tab === 'Timeline' && (
              <>
                <div className="timeline">
                  {detail.calls.map((call) => (
                    <div className="timeline-row" key={call.id}>
                      <span className="timeline-label" title={spanName(call)}>
                        {spanName(call)}
                      </span>
                      <div className="timeline-track">
                        <TimelineBar
                          className={`timeline-bar ${call.status === 'error' ? 'err' : ''}`}
                          left={(Math.max(0, Date.parse(call.startedAt) - start) / duration) * 100}
                          width={(Math.max(0, call.durationMs ?? 0) / duration) * 100}
                        />
                      </div>
                    </div>
                  ))}
                </div>
                <SmallTable
                  title="Events"
                  headers={['At', 'Stage', 'Provider', 'Model']}
                  rows={detail.events.map((e) => [
                    client.formatAbsoluteDate(e.at),
                    e.stage,
                    e.provider,
                    e.model,
                  ])}
                />
              </>
            )}
            {tab === 'Raw' && <Raw value={detail} />}
          </div>
        )
      )}
    </Drawer>
  );
}
/** What the drawer is of: a session, named by where it came from, or one request, with its id to copy. */
function DrawerId({ detail, id }: { detail: TraceDetail | null; id: string }) {
  const label = detail?.sessionSource !== undefined
    ? `${sessionSourceLabel(detail.sessionSource)} session`
    : detail !== null && detail.calls.length > 1 ? 'Session' : 'Request';
  return (
    <span className="row drawer-id">
      <span>{label}</span>
      <span className="mono">{detail?.clientTrajectoryId ?? id}</span>
      <CopyButton text={detail?.clientTrajectoryId ?? id} label="Copy id" className="btn btn-ghost" />
    </span>
  );
}

function spanName(call: SpanDetail): string {
  return client.isRefusal(call) ? refusalTitle(call) : (call.model ?? '—');
}
