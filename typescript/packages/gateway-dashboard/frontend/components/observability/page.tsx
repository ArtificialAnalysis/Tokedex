import Link from 'next/link';
import { useRouter } from 'next/router';
import { useEffect, useId, useRef, useState } from 'react';
import * as client from '../../../src/client.js';
import type { StoreStatus, TraceSummary, UsageGroupBy, UsageRollupRow } from '../../../src/observability-dto.js';
import { directoryRef, usageDimensionLabel, usageDimensions } from '../../../src/user-management/shared.js';
import { Drawer, Empty, ErrorMessage, ExportMenu, Loading, PageHead, Stats, Tabs, readPreference, writePreference } from '../common.js';
import { DocumentationLink } from '../documentation-link.js';
import { Icon } from '../nav-icon.js';
import { useGateway } from '../gateway.js';
import { RefusedOnlyUsage } from '../refusals.js';
import { EntityName } from '../user-management/entity-name.js';
import { useUserManagement } from '../user-management/features.js';
import { ScopeBanner } from '../user-management/scope-guard.js';
import { useWorkspaceScope } from '../user-management/workspace-scope.js';
import { ALL_WORKSPACES } from '../../../src/user-management/workspaces.js';
import { AttributedUsageDrawer, UsageInsights, useUsageSeries } from '../user-management/usage-insights.js';
import { requestIdIn } from '../../../src/request-lookup.js';
import { HIDDEN_AMOUNT, columns, defaultColumns, dimensions, requestCell, requestColumns, requestValue, totalsStats, traceCell, traceValue } from './columns.js';
import { KeyValues, TimeRange, compare, rangeWindow } from './parts.js';
import { RequestNotFound } from './request-not-found.js';
import { TraceDrawer } from './trace-drawer.js';

type EnableState =
  { status: 'idle' | 'pending' } | { status: 'error'; error: string };

export function Observability({ kind }: { kind: 'traces' | 'usage' }) {
  const emptyId = useId();
  const searchHelpId = useId();
  const router = useRouter();
  const { sessionKey, request } = useGateway();
  const um = useUserManagement();
  // The workspace the sidebar has selected: its calls only, or every workspace's.
  // Nothing is read until it is chosen, so a page never shows one and then another.
  const scope = useWorkspaceScope();
  const scopeReady = scope === null || scope.id !== null;
  const workspaceId = scope === null || scope.id === null || scope.id === ALL_WORKSPACES ? undefined : scope.id;
  // With user management on, usage also groups by person and by workspace
  // once there is more than one person.
  const shownDimensions = usageDimensions(dimensions, um?.tier ?? null);
  const [attributed, setAttributed] = useState<{ readonly id: string; readonly label: string } | null>(null);
  const q = (key: string) =>
    typeof router.query[key] === 'string' ? (router.query[key] as string) : '';
  const range = q('range') || 'all';
  const groupBy = shownDimensions.includes(q('groupBy') as UsageGroupBy)
    ? (q('groupBy') as UsageGroupBy)
    : 'agent';
  const searchQuery = q('q');
  const [searchDraft, setSearchDraft] = useState({ query: searchQuery, value: searchQuery });
  // Reconcile before committing the input, not in a passive effect that can
  // overwrite typing into a newly mounted Requests/Sessions search control.
  if (searchDraft.query !== searchQuery) setSearchDraft({ query: searchQuery, value: searchQuery });
  const search = searchDraft.value;
  const setSearch = (value: string) => setSearchDraft({ query: searchQuery, value });
  const [revision, setRevision] = useState(0);
  const [cursor, setCursor] = useState<string | undefined>();
  const [previous, setPrevious] = useState<(string | undefined)[]>([]);
  const [traces, setTraces] = useState<client.TraceListView | null>(null);
  // The refusals behind the refused traces on this page, for their reasons.
  const [refusals, setRefusals] = useState<client.CallListView | null>(null);
  const [usage, setUsage] = useState<client.UsageView | null>(null);
  // The Requests view: one row per request, from the call list.
  const [calls, setCalls] = useState<client.CallListView | null>(null);
  // A request looked up by its id, while it is found or once it is not.
  const [lookup, setLookup] = useState<{ readonly id: string; readonly state: 'finding' | 'missing' } | null>(null);
  const [lookupRevision, setLookupRevision] = useState(0);
  const [status, setStatus] = useState<StoreStatus | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [enabling, setEnabling] = useState<EnableState>({ status: 'idle' });
  const enableController = useRef<AbortController | null>(null);
  useEffect(() => {
    setEnabling({ status: 'idle' });
    return () => {
      enableController.current?.abort();
      enableController.current = null;
    };
  }, [request, kind]);
  const [sort, setSort] = useState({
    key: kind === 'traces' ? 'created' : 'costUsd',
    asc: false,
  });
  const [visible, setVisible] = useState<string[]>(defaultColumns);
  const [menu, setMenu] = useState(false);
  const [usageDetail, setUsageDetail] = useState<UsageRollupRow | null>(null);
  // With user management on (the TypeScript gateway) Observability lists
  // requests, which every usage.read reader may see their own of, and the
  // sessions the gateway grouped; without it, the trace list as it was.
  const listView: 'traces' | 'requests' | 'sessions' =
    kind !== 'traces' || um === null ? 'traces' : q('view') === 'sessions' ? 'sessions' : 'requests';
  const requestId = listView === 'requests' ? requestIdIn(search) : null;
  const filtersKey = JSON.stringify([
    kind,
    workspaceId,
    listView,
    range,
    groupBy,
    q('q'),
    q('provider'),
    q('model'),
    q('agent'),
    q('project'),
    q('tag'),
    q('status'),
  ]);
  function query(changes: Record<string, string>) {
    const next = { ...router.query, ...changes };
    // A text filter replaces an exact request lookup. Clear it in this same
    // navigation, even if an earlier Dismiss has not committed its query yet.
    if ('q' in changes && !('request' in changes) && !next.trace) delete next.request;
    for (const key of Object.keys(next)) if (!next[key]) delete next[key];
    void router.replace({ pathname: router.pathname, query: next }, undefined, {
      shallow: true,
    });
  }
  useEffect(() => {
    const saved = readPreference<string[]>(
      'tokedex-observability-columns',
      defaultColumns,
    );
    const allowed = columns
      .map(([id]) => id)
      .filter((id) => saved.includes(id));
    setVisible(allowed.length ? allowed : defaultColumns);
  }, []);
  useEffect(() => {
    // An exact request lookup waits for submission. Session ids may also be
    // UUIDs, so Sessions keeps treating the input as an ordinary search.
    if (requestId !== null) return;
    const timer = setTimeout(() => {
      if (search !== q('q')) query({ q: search });
    }, 300);
    return () => clearTimeout(timer);
  }, [search, requestId, listView, router.query]);
  // `?request=<id>` alone looks the request up and opens it, in the selected
  // workspace only, as every list here is; one that is not found says why it
  // may not be. A link to a request in another workspace names that one.
  useEffect(() => {
    const id = q('request');
    if (listView === 'traces' || id === '' || q('trace') !== '' || !router.isReady || !sessionKey || !scopeReady) {
      setLookup(null);
      return;
    }
    const abort = new AbortController();
    setLookup({ id, state: 'finding' });
    request(client.callsRequest({ requestId: id, limit: 1, ...(workspaceId === undefined ? {} : { workspaceId }) }), abort.signal).then(
      (json) => {
        if (abort.signal.aborted) return;
        const found = client.parseCallList(json).data[0];
        if (found === undefined) setLookup({ id, state: 'missing' });
        else query({ trace: found.trajectoryId, request: found.id, view: 'requests' });
      },
      () => !abort.signal.aborted && setLookup({ id, state: 'missing' }),
    );
    return () => abort.abort();
  }, [router.isReady, router.query.request, router.query.trace, listView, sessionKey, request, lookupRevision, scopeReady, workspaceId]);
  useEffect(() => {
    setCursor(undefined);
    setPrevious([]);
  }, [filtersKey]);
  useEffect(() => {
    const abort = new AbortController();
    if (!router.isReady || !sessionKey || !scopeReady) {
      setTraces(null);
      setUsage(null);
      setCalls(null);
      setStatus(null);
      return;
    }
    setLoading(true);
    setError('');
    void (async () => {
      try {
        let health: StoreStatus | null = null;
        try {
          health = client.parseStoreStatus(
            await request(client.storeStatusRequest(), abort.signal),
          );
        } catch {
          /* A status outage does not hide existing data. */
        }
        if (abort.signal.aborted) return;
        setStatus(health);
        if (health?.state === 'disabled') {
          setTraces(null);
          setUsage(null);
          return;
        }
        const filters = {
          ...rangeWindow(range),
          search: q('q'),
          cursor,
          limit: 50,
          ...(workspaceId === undefined ? {} : { workspaceId }),
        };
        if (listView === 'requests') {
          const view = client.parseCallList(
            await request(
              client.callsRequest({
                ...filters,
                provider: q('provider'),
                model: q('model'),
                agent: q('agent'),
                project: q('project'),
                tag: q('tag'),
                status: q('status'),
              }),
              abort.signal,
            ),
          );
          if (!abort.signal.aborted) setCalls(view);
        } else if (kind === 'traces') {
          const view = client.parseTraceList(
            await request(
              client.tracesRequest({
                ...filters,
                provider: q('provider'),
                model: q('model'),
                agent: q('agent'),
                project: q('project'),
                tag: q('tag'),
                status: q('status'),
                ...(listView === 'sessions' ? { sessions: 'grouped' as const } : {}),
              }),
              abort.signal,
            ),
          );
          if (!abort.signal.aborted) setTraces(view);
        } else {
          const view = client.parseUsage(
            await request(client.usageRequest(groupBy, filters), abort.signal),
          );
          if (!abort.signal.aborted) setUsage(view);
        }
      } catch (e) {
        if (!abort.signal.aborted)
          setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!abort.signal.aborted) setLoading(false);
      }
    })();
    return () => abort.abort();
  }, [router.isReady, sessionKey, scopeReady, request, filtersKey, cursor, revision]);
  // The trace list says neither why a request was refused nor how many of a
  // trace's spans were refusals; the call list does (user management on),
  // over the window the page's errored traces span. A window holding more
  // refusals than one call page leaves the oldest traces named by their
  // titles and counted by all their spans.
  const userManagement = um !== null;
  // A trace's refusals never change, so the last ones read stay until the
  // next arrive; a trace they do not cover counts all its spans meanwhile.
  useEffect(() => {
    const within = userManagement && traces !== null ? client.refusalWindow(traces.data) : null;
    if (within === null) return;
    const abort = new AbortController();
    request(client.callsRequest({ kind: 'gateway_request_outcome', ...within, limit: 200, ...(workspaceId === undefined ? {} : { workspaceId }) }), abort.signal).then(
      (json) => !abort.signal.aborted && setRefusals(client.parseCallList(json)),
      // Without them a refused trace still reads as refused, by its title.
      () => undefined,
    );
    return () => abort.abort();
  }, [userManagement, traces, request, workspaceId]);
  const tally = refusals === null ? undefined : client.tallyRefusals(refusals);
  // Usage counts provider calls only; the series also counts refusals.
  const series = useUsageSeries(kind === 'usage' && userManagement && scopeReady, groupBy, range, revision, workspaceId);
  const refused = series?.summary.rejected ?? null;
  const view = listView === 'requests' ? calls : kind === 'traces' ? traces : usage;
  // A reader the server withholds amounts from sees none, never $0.00.
  const moneyHidden = view?.money === 'hidden';
  // The server lists requests newest first; a header click sorts the page.
  const requestRows = [...(calls?.data ?? [])].sort((a, b) =>
    requestColumns.some(([id]) => id === sort.key) ? compare(requestValue(a, sort.key), requestValue(b, sort.key), sort.asc) : 0,
  );
  const rows =
    kind === 'traces'
      ? [...(traces?.data ?? [])].sort((a, b) =>
          compare(traceValue(a, sort.key, tally), traceValue(b, sort.key, tally), sort.asc),
        )
      : [...(usage?.data ?? [])].sort((a, b) =>
          compare(
            a[sort.key as keyof UsageRollupRow] ?? a.name,
            b[sort.key as keyof UsageRollupRow] ?? b.name,
            sort.asc,
          ),
        );
  const count =
    listView === 'requests'
      ? (calls?.summary.calls ?? 0) + (calls?.summary.refused ?? 0)
      : kind === 'traces'
      ? (traces?.summary.trajectories ?? 0)
      : (usage?.summary.calls ?? 0);
  const noun = listView === 'requests' ? (['request', 'requests'] as const) : listView === 'sessions' ? (['session', 'sessions'] as const) : kind === 'traces' ? (['trace', 'traces'] as const) : (['call', 'calls'] as const);
  const headings: ReadonlyArray<readonly [string, string]> =
    listView === 'requests'
      ? requestColumns
      : kind === 'traces'
      ? columns.filter(([id]) => visible.includes(id)).map(([id, name]) => [id, um !== null && id === 'llm_calls' ? 'Requests' : name] as const)
      : [
          ['name', usageDimensionLabel(groupBy)],
          ['calls', 'Calls'],
          ['inputTokens', 'Input tokens'],
          ['cachedInputTokens', 'Cached input'],
          ['cacheCreationInputTokens', 'Cache write'],
          ['outputTokens', 'Output tokens'],
          ['reasoningOutputTokens', 'Reasoning tokens'],
          ['costUsd', 'Cost'],
        ];
  const reload = () => setRevision((v) => v + 1);
  // A key's, person's or container's row opens its own usage (user
  // management on); a reserved group (`__unassigned__`) has none to open.
  function openUsage(row: UsageRollupRow) {
    if (um !== null && attributedDimension(groupBy) && row.name !== '' && !row.name.startsWith('__')) {
      const entity = directoryRef(usage?.directory, groupBy, row.name);
      setAttributed({ id: row.name, label: entity?.name ?? row.name });
    } else setUsageDetail(row);
  }
  const toggleColumn = (id: string) => {
    const next = visible.includes(id)
      ? visible.filter((c) => c !== id)
      : [...visible, id];
    if (next.length) {
      setVisible(next);
      writePreference('tokedex-observability-columns', next);
    }
  };
  async function enable() {
    if (enableController.current) return;
    const abort = new AbortController();
    enableController.current = abort;
    setEnabling({ status: 'pending' });
    try {
      await request(client.enableObservabilityRequest(true), abort.signal);
      abort.signal.throwIfAborted();
      setEnabling({ status: 'idle' });
      reload();
    } catch (e) {
      if (!abort.signal.aborted)
        setEnabling({
          status: 'error',
          error: e instanceof Error ? e.message : String(e),
        });
    } finally {
      if (enableController.current === abort) enableController.current = null;
    }
  }
  return (
    <div
      id={`page-${kind === 'traces' ? 'observability' : 'usage'}`}
      className="page"
    >
      <PageHead
        title={kind === 'traces' ? 'Observability' : 'Usage'}
        actions={
          <>
            {kind === 'traces' ? <DocumentationLink slug="requests-and-sessions">Observability guide</DocumentationLink> : <DocumentationLink slug="spend-and-usage">Usage guide</DocumentationLink>}
            <TimeRange value={range} onChange={(range) => query({ range })} />
            <button
              className="btn btn-secondary"
              onClick={reload}
              disabled={loading}
            >
              Refresh
            </button>
            <ExportMenu
              filename={listView === 'traces' ? kind : listView}
              content={() =>
                listView === 'requests'
                  ? { csv: client.callListCsv(calls?.data ?? [], calls?.directory ?? { keys: {}, users: {}, workspaces: {} }), json: JSON.stringify({ calls: calls?.data ?? [] }, null, 2) }
                  : kind === 'traces'
                  ? client.tracesExport(traces?.data ?? [], tally, traces?.money)
                  : client.usageExport(
                      usage?.groupBy ?? groupBy,
                      usage?.data ?? [],
                      usage?.money,
                    )
              }
            />
          </>
        }
      >
        {loading
          ? 'Loading…'
          : `${client.formatCount(count, noun[0], noun[1])} ${um !== null ? 'in this range' : 'in scope'}`}
      </PageHead>
      <ScopeBanner />
      <>
          {status?.state === 'degraded' && (
            <div className="obs-banner" role="status">
              Observability store degraded —{' '}
              {client.formatCount(status.ingest.droppedEvents, 'dropped event', 'dropped events')};{' '}
              {um !== null ? 'backlog' : 'queue'} {status.ingest.queueDepth} /{' '}
              {status.ingest.queueCapacity}. Some traces may be incomplete.
            </div>
          )}
          {status?.state === 'disabled' ? (
            <>
              <Stats
                values={[
                  [kind === 'traces' ? 'Traces' : 'Calls', '0'],
                  ...totalsStats(),
                ]}
              />
              <div className="card">
                <Empty
                  title={
                    status.configEnabled
                      ? 'Observability enabled — restart pending'
                      : 'Observability store disabled'
                  }
                >
                  Restart the gateway after enabling observability to capture
                  traces, usage, and cost to a local SQLite file (nothing leaves
                  this machine).
                </Empty>
                <div className="enable-actions">
                  {!status.configEnabled && (
                    <button
                      className="btn btn-primary"
                      disabled={enabling.status === 'pending'}
                      onClick={() => void enable()}
                    >
                      {enabling.status === 'pending'
                        ? 'Enabling…'
                        : 'Enable observability'}
                    </button>
                  )}
                  <code className="enable-cmd">TOKEDEX_OBSERVABILITY=1</code>
                  <button
                    className="btn btn-ghost"
                    onClick={() =>
                      void navigator.clipboard?.writeText(
                        'TOKEDEX_OBSERVABILITY=1',
                      )
                    }
                  >
                    Copy
                  </button>
                </div>
                <ErrorMessage
                  error={enabling.status === 'error' ? enabling.error : ''}
                  retry={() => void enable()}
                />
              </div>
            </>
          ) : (loading || !scopeReady) && !view ? (
            // Until a workspace is chosen nothing is read: not an empty list.
            <Loading />
          ) : (
            <>
              <ErrorMessage error={error} retry={reload} />
              <Stats
                values={
                  listView === 'requests'
                    ? [
                        ['Requests', client.formatNumber(count)],
                        // Refused by the gateway, and failed at a provider: both are listed.
                        ['Refused', client.formatNumber(calls?.summary.refused ?? 0)],
                        ['Failed', client.formatNumber(calls?.summary.coverage.errored ?? 0)],
                        ...totalsStats({ ...(calls?.summary ?? zeroTotals), costUsd: calls?.summary.costUsd ?? 0 }, moneyHidden || calls?.summary.costUsd === undefined),
                      ]
                    : [
                  [
                    listView === 'sessions' ? 'Sessions' : kind === 'traces' ? 'Traces' : 'Calls',
                    client.formatNumber(count),
                  ],
                  ...(kind === 'traces'
                    ? ([['Failed', client.formatNumber(traces?.summary.errorTrajectories ?? 0)]] as const)
                    : []),
                  // An unbounded range reads the series' longest window.
                  ...(kind === 'usage' && refused !== null
                    ? ([[range === 'all' ? 'Refused (30 days)' : 'Refused', client.formatNumber(refused)]] as const)
                    : []),
                  ...totalsStats(kind === 'traces' ? traces?.summary : usage?.summary, moneyHidden),
                ]}
              />
              {kind === 'usage' && (
                <div className="groupby">
                  {shownDimensions.map((d) => (
                    <button
                      className="chip"
                      aria-pressed={d === groupBy}
                      key={d}
                      onClick={() => query({ groupBy: d })}
                    >
                      {usageDimensionLabel(d)}
                    </button>
                  ))}
                </div>
              )}
              {kind === 'usage' && um !== null && (
                <UsageInsights series={series} groupBy={groupBy} range={range} coverage={usage?.summary.coverage} status={status} since={rangeWindow(range).since} />
              )}
              {listView !== 'traces' && (
                <div className="observability-view-tabs">
                  <Tabs
                    values={['Requests', 'Sessions']}
                    active={listView === 'sessions' ? 'Sessions' : 'Requests'}
                    onChange={(name) => query({ view: name === 'Sessions' ? 'sessions' : '', trace: '', request: '', tab: '' })}
                  />
                </div>
              )}
              {lookup !== null && (
                <RequestNotFound lookup={lookup} status={status} place={workspaceId === undefined ? null : scope?.name ?? null} onRetry={() => setLookupRevision((v) => v + 1)} onDismiss={() => query({ request: '' })} />
              )}
              {kind === 'traces' && (
                <div className={`toolbar toolbar-spaced${listView === 'requests' ? ' request-toolbar' : ''}`}>
                  {listView === 'requests' && (
                    <form
                      className="request-search"
                      role="search"
                      aria-label="Search requests"
                      onSubmit={(event) => {
                        event.preventDefault();
                        if (requestId !== null) {
                          setSearch('');
                          query({ q: '', request: requestId, trace: '', tab: '', view: 'requests' });
                        } else {
                          query({ q: search });
                        }
                      }}
                    >
                      <div className="request-search-controls">
                        <Icon name="search" className="request-search-icon" />
                        <input
                          className="input"
                          aria-label="Search requests"
                          aria-describedby={searchHelpId}
                          placeholder="Search requests or paste an ID…"
                          autoComplete="off"
                          spellCheck={false}
                          value={search}
                          onChange={(event) => setSearch(event.target.value)}
                        />
                        {requestId !== null ? (
                          <button type="submit" className="btn btn-primary request-search-open">
                            Open request <span aria-hidden="true">↵</span>
                          </button>
                        ) : (
                          <kbd className="request-search-shortcut" aria-hidden="true">↵</kbd>
                        )}
                      </div>
                      <p className="request-search-help" id={searchHelpId}>
                        You can also paste an SDK error message.
                      </p>
                    </form>
                  )}
                  <div className="select">
                    <select
                      className="input"
                      aria-label="Provider"
                      value={q('provider')}
                      onChange={(e) => query({ provider: e.target.value })}
                    >
                      <option value="">All providers</option>
                      {[
                        ...new Set([
                          'openai',
                          'anthropic',
                          'google',
                          'openai-compatible',
                          ...(traces?.data.flatMap((r) => r.providers) ?? []),
                          q('provider'),
                        ]),
                      ]
                        .filter(Boolean)
                        .map((p) => (
                          <option key={p}>{p}</option>
                        ))}
                    </select>
                  </div>
                  <button
                    type="button"
                    className="chip chip-filter chip-toggle"
                    aria-pressed={q('status') === 'error'}
                    onClick={() => query({ status: q('status') === 'error' ? '' : 'error' })}
                  >
                    Errors only
                  </button>
                  {['model', 'agent', 'project', 'tag', 'status']
                    .filter((k) => q(k) && !(k === 'status' && q(k) === 'error'))
                    .map((key) => (
                      <button
                        key={key}
                        className="chip chip-filter"
                        onClick={() => query({ [key]: '' })}
                      >
                        {key === 'agent' ? 'model alias' : key}: {q(key)} ×
                      </button>
                    ))}
                  {(q('q') ||
                    [
                      'provider',
                      'model',
                      'agent',
                      'project',
                      'tag',
                      'status',
                    ].some((k) => q(k))) && (
                    <button
                      className="btn btn-ghost"
                      onClick={() => {
                        setSearch('');
                        query({
                          q: '',
                          provider: '',
                          model: '',
                          agent: '',
                          project: '',
                          tag: '',
                          status: '',
                        });
                      }}
                    >
                      Clear filters
                    </button>
                  )}
                </div>
              )}
              <div className="card">
                {listView !== 'requests' && (
                  <div className="tbl-bar">
                    <input
                      className="input"
                      aria-label={`Search ${noun[1]}`}
                      placeholder={`Search ${noun[1]}…`}
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                    />
                    {kind === 'traces' && (
                      <div
                        className="col-menu-wrap"
                        onBlur={(e) => {
                          if (!e.currentTarget.contains(e.relatedTarget as Node))
                            setMenu(false);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') setMenu(false);
                        }}
                      >
                        <button
                          className="btn btn-secondary"
                          aria-expanded={menu}
                          onClick={() => setMenu(!menu)}
                        >
                          Columns
                        </button>
                        {menu && (
                          <div className="col-menu">
                            {columns.map(([id, name]) => (
                              <label key={id}>
                                <input
                                  type="checkbox"
                                  checked={visible.includes(id)}
                                  onChange={() => toggleColumn(id)}
                                />
                                {name}
                              </label>
                            ))}
                            <button
                              className="btn btn-ghost"
                              onClick={() => {
                                setVisible(defaultColumns);
                                writePreference(
                                  'tokedex-observability-columns',
                                  defaultColumns,
                                );
                              }}
                            >
                              Reset columns
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
                <div className="tbl-scroll">
                  <table className={`tbl ${loading ? 'dimmed' : ''}`} aria-describedby={!(listView === 'requests' ? requestRows.length : rows.length) ? emptyId : undefined}>
                    <thead>
                      <tr>
                        {headings.map(([id, name]) => (
                          <th
                            key={id}
                            className={NUMERIC_COLUMNS.has(id) ? 'sortable num' : 'sortable'}
                            aria-sort={
                              sort.key === id
                                ? sort.asc
                                  ? 'ascending'
                                  : 'descending'
                                : 'none'
                            }
                          >
                            <button
                              className="th-sort"
                              onClick={() =>
                                setSort({
                                  key: id,
                                  asc: sort.key === id ? !sort.asc : true,
                                })
                              }
                            >
                              {name}
                              <span className="th-arrow" aria-hidden="true">
                                {sort.key === id && <Icon name={sort.asc ? 'chevron-up' : 'chevron-down'} className="action-icon" />}
                              </span>
                            </button>
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {listView === 'requests' && requestRows.map((row) => (
                        <tr
                          className="clickable"
                          key={row.id}
                          tabIndex={0}
                          onClick={() => query({ trace: row.trajectoryId, request: row.id, tab: '' })}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') query({ trace: row.trajectoryId, request: row.id, tab: '' });
                          }}
                        >
                          {headings.map(([id]) => (
                            <td key={id} className={NUMERIC_COLUMNS.has(id) ? 'num' : undefined}>{requestCell(row, id, calls?.directory, moneyHidden)}</td>
                          ))}
                        </tr>
                      ))}
                      {listView !== 'requests' && rows.map((row, i) => (
                        <tr
                          className="clickable"
                          key={
                            kind === 'traces'
                              ? (row as TraceSummary).id
                              : (row as UsageRollupRow).name || i
                          }
                          tabIndex={0}
                          onClick={() =>
                            kind === 'traces'
                              ? query({ trace: (row as TraceSummary).id })
                              : openUsage(row as UsageRollupRow)
                          }
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              if (kind === 'traces')
                                query({ trace: (row as TraceSummary).id });
                              else openUsage(row as UsageRollupRow);
                            }
                          }}
                        >
                          {headings.map(([id]) => (
                            <td key={id} className={NUMERIC_COLUMNS.has(id) ? 'num' : undefined}>
                              {kind === 'traces'
                                ? traceCell(row as TraceSummary, id, tally, moneyHidden)
                                : id === 'name' && um !== null && attributedDimension(groupBy)
                                  ? <EntityName id={(row as UsageRollupRow).name} entity={directoryRef(usage?.directory, groupBy, (row as UsageRollupRow).name)} kind={groupBy} />
                                  : id === 'costUsd'
                                  ? moneyHidden ? HIDDEN_AMOUNT : client.formatCostTotal(row.costUsd, (row as UsageRollupRow).unpricedCalls)
                                  : String(
                                      (row as UsageRollupRow)[
                                        id as keyof UsageRollupRow
                                      ] ?? '',
                                    )}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {!(listView === 'requests' ? requestRows.length : rows.length) && (
                  <div id={emptyId} className="tbl-empty">
                    {kind === 'usage' && !q('q') && usage?.summary.calls === 0 && refused !== null && refused > 0 ? (
                      <RefusedOnlyUsage
                        refused={refused}
                        link={
                          <Link className="doc-link" href={{ pathname: '/observability/', query: { status: 'error', range } }}>
                            See why in Observability
                          </Link>
                        }
                      />
                    ) : (
                      <Empty
                        title={
                          q('q') || q('provider')
                            ? 'No matching results'
                            : listView === 'sessions'
                              ? 'No sessions yet'
                              : listView === 'requests'
                              ? 'No requests yet'
                              : kind === 'traces'
                              ? 'No traces yet'
                              : 'No usage yet'
                        }
                      >
                        {listView === 'sessions'
                          ? 'A coding agent’s requests form a session when it sends its own session header (Claude Code, Codex, OpenCode and goose do), or when a client sends x-tokedex-trajectory-id.'
                          : 'Send a request through the gateway to record traffic here.'}
                      </Empty>
                    )}
                  </div>
                )}
              </div>
              <div className="pager">
                <span>{listView === 'requests' ? requestRows.length : rows.length} loaded</span>
                <button
                  className="btn btn-secondary"
                  disabled={!previous.length || loading}
                  onClick={() => {
                    setCursor(previous.at(-1));
                    setPrevious(previous.slice(0, -1));
                  }}
                >
                  Previous
                </button>
                <button
                  className="btn btn-secondary"
                  disabled={!view?.hasMore || loading}
                  onClick={() => {
                    setPrevious([...previous, cursor]);
                    setCursor(view?.next ?? undefined);
                  }}
                >
                  Next
                </button>
              </div>
            </>
          )}
      </>
      {kind === 'traces' && q('trace') && sessionKey && (
        <TraceDrawer
          id={q('trace')}
          request={q('request')}
          tab={q('tab')}
          onChange={query}
          onClose={() => query({ trace: '', request: '', tab: '' })}
        />
      )}
      {attributed !== null && (groupBy === 'key' || groupBy === 'user' || groupBy === 'workspace') && (
        <AttributedUsageDrawer groupBy={groupBy} id={attributed.id} label={attributed.label} onClose={() => setAttributed(null)} />
      )}
      {usageDetail && (
        <Drawer
          title={`Usage by ${usageDimensionLabel(groupBy).toLowerCase()}`}
          subtitle={usageDetail.name || '(none)'}
          onClose={() => setUsageDetail(null)}
          footer={
            <Link
              className="btn btn-primary"
              href={{
                pathname: '/observability/',
                query: {
                  [groupBy === 'key' || groupBy === 'project' ? 'q' : groupBy]:
                    usageDetail.name,
                  range,
                },
              }}
            >
              {um !== null ? 'Open matching requests in Observability' : 'Open matching traces in Observability'}
            </Link>
          }
        >
          <Stats
            values={[
              ['Calls', usageDetail.calls],
              ...totalsStats(usageDetail, moneyHidden),
              ['Cached', usageDetail.cachedInputTokens],
              ['Cache write', usageDetail.cacheCreationInputTokens],
            ]}
          />
          <KeyValues
            values={[
              ['Time range', range],
              ['Matched calls', usageDetail.calls],
            ]}
          />
        </Drawer>
      )}
    </div>
  );
}
// Figures read down a column: these align right, so their digits share a grid.
const NUMERIC_COLUMNS: ReadonlySet<string> = new Set([
  'input', 'output', 'duration', 'cost', 'llm_calls', 'tool_calls', 'errors', 'cached', 'cache_write', 'reasoning',
  'calls', 'inputTokens', 'cachedInputTokens', 'cacheCreationInputTokens', 'outputTokens', 'reasoningOutputTokens', 'costUsd',
]);
const zeroTotals = { inputTokens: 0, outputTokens: 0, nonCachedInputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 };

function attributedDimension(groupBy: UsageGroupBy): boolean {
  return groupBy === 'key' || groupBy === 'user' || groupBy === 'workspace';
}
