// Spend & budgets: what the selected workspace, or every workspace, spent in a
// month and every budget that holds it. Its head picks the month and exports
// the view; beneath it the budget meter, then (in a workspace) the grouping,
// the month's figures, each day's spend, a row per key, person or model with
// its budget, and every budget that applies there. All workspaces shows the
// organisation's budget, each workspace's, and the budgets on a person or a
// model across every workspace. Spend is read from the ledger alone, so it is
// the same with tracing off. The month, the grouping and a key's models are
// query parameters (`month`, `by`, `spendKey`), so a view can be linked; the
// CSV is the view on screen.

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react';
import {
  BUDGET_FILTERS,
  bindingBudgetOn,
  budgetLevelChoices,
  budgetOrder,
  budgetPlaceOf,
  budgetWhenUsedUp,
  filterBudgets,
  mayEditBudget,
  rowBudget,
  type BudgetFilter,
  type BudgetPlace,
} from '../../../src/user-management/budget-drawer.js';
import { controlRequests, formatUsd, monthLabel, parseBudgetList, parseKeyList, parseSubjectLimits, parseUser, parseUserList, scopedHref } from '../../../src/user-management/shared.js';
import type { BudgetView, UserView } from '../../../src/user-management/shared-dto.js';
import { budgetLimitWords, budgetSubject, budgetUse, providersWords, spendIntro, spendMeter, spendRowSub, workspaceSpendRows, type BudgetNames, type SpendRowContext, type WorkspaceSpendRow } from '../../../src/user-management/spend-page.js';
import {
  membersOf,
  parseSpendReport,
  parseWorkspaceAvailability,
  readsWholeWorkspace,
  showsWorkspaceBudgetMeter,
  spendChartSeries,
  spendCoverageText,
  spendCsvFilename,
  spendGroups,
  spendPeriods,
  spendQuery,
  spendReportAnswers,
  spendRowChange,
  spendRowLabel,
  spendRowTarget,
  spendShare,
  spendSummary,
  workspaceBudgetRows,
  workspaceInitial,
  workspaceSwatch,
  workspacesRequests,
  type SpendGroupChoice,
  type SpendRowView,
  type WorkspaceView,
} from '../../../src/user-management/workspaces.js';
import { ErrorMessage, PageHead, Stats } from '../common.js';
import { DocumentationLink } from '../documentation-link.js';
import { useGateway } from '../gateway.js';
import { Icon } from '../nav-icon.js';
import { MeterFill, UnpricedModelsWarning } from './budget-meter.js';
import { DataTable, type Column } from './data-table.js';
import { EmptyState } from './empty-state.js';
import { useRequiredUserManagement } from './features.js';
import { useFileDownload } from './file-download.js';
import { UserManagementPage, useQueryState } from './page.js';
import { ScopeBanner, ScopeFallback, scopeStateOf } from './scope-guard.js';
import { SetBudgetDrawer, type SetBudgetOpening } from './set-budget-drawer.js';
import { UsageChart } from './usage-chart.js';
import { ReadBoundary, useAction, useLoaded } from './use-loaded.js';
import type { ChosenScope } from './scoped-pages.js';
import { useWorkspaceScope } from './workspace-scope.js';
import { workspaceNameOf } from './workspaces/data.js';
import { BUDGET_ANCHOR } from './workspaces/policy.js';


const TITLE = 'Spend & budgets';
const UTC_DAY_MS = 24 * 60 * 60_000;
const count = (value: number): string => value.toLocaleString('en-US');

function utcDayStart(now: number): number {
  return Math.floor(now / UTC_DAY_MS) * UTC_DAY_MS;
}

/** Every budget window that resets does so at a UTC midnight. */
function useUtcDayStart(): number {
  const [day, setDay] = useState(() => utcDayStart(Date.now()));
  useEffect(() => {
    let timer: number | undefined;
    const update = () => {
      window.clearTimeout(timer);
      const now = Date.now();
      const midnight = utcDayStart(now);
      setDay(midnight);
      timer = window.setTimeout(update, midnight + UTC_DAY_MS - now);
    };
    update();
    window.addEventListener('focus', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);
  return day;
}

function guide(): ReactNode {
  return <DocumentationLink slug="budgets">Budgets guide</DocumentationLink>;
}

export function SpendPage() {
  const scope = useWorkspaceScope();
  const state = scope === null ? null : scopeStateOf(scope);
  const chosen = state !== null && (state.kind === 'all' || state.kind === 'workspace') ? (scope as ChosenScope) : null;
  return (
    <UserManagementPage id="spend" title={TITLE}>
      <div id="page-spend" className="page">
        {chosen === null ? (
          <>
            <PageHead title={TITLE} actions={guide()}>
              {''}
            </PageHead>
            <ScopeFallback scope={scope} state={state ?? { kind: 'loading' }} />
          </>
        ) : (
          <SpendAndBudgets key={chosen.id ?? 'all'} scope={chosen} />
        )}
      </div>
    </UserManagementPage>
  );
}

/** Where a workspace's budget is set (`all`: the organisation's): its Settings, opened on the budget. */
function budgetSettingsHref(scopeId: string): string {
  return `${scopedHref('/settings/', scopeId)}#${BUDGET_ANCHOR}`;
}

/** A workspace's swatch and initial, as the selector shows it. */
function WorkspaceAvatar({ id, name }: { id: string; name: string }) {
  return (
    <span className={`scope-av sm ws-swatch-${workspaceSwatch(id)}`} aria-hidden="true">
      {workspaceInitial(name)}
    </span>
  );
}

/** A name with a line beneath it, as the tables show who or what a row is. */
function Named({ name, sub, mono = false, strong = true }: { name: ReactNode; sub: string | null; mono?: boolean; strong?: boolean }) {
  return (
    <span className="stack-tight spend-named">
      <span className={`${strong ? 'row-strong' : ''}${mono ? ' mono' : ''}`}>{name}</span>
      {sub !== null && sub !== '' && <span className="muted models-row-note">{sub}</span>}
    </span>
  );
}

/**
 * The page once the workspace, or every workspace, is chosen: one read of the
 * spend report and one of the budgets, shared by every part. Read again at
 * UTC midnight, and refresh budgets and their meter after an edit.
 */
function SpendAndBudgets({ scope }: { scope: ChosenScope }) {
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const query = useQueryState();
  const download = useFileDownload();
  const action = useAction();
  const workspace = scope.workspace;
  // A one-person install reads no organisation or person words, whatever its stage.
  const solo = scope.data.disclosure.soloWords;
  const readable = um.can('budgets.read');

  // The month and the grouping, from the address. All workspaces shows each workspace's spend beside its budget.
  const day = useUtcDayStart();
  const periods = useMemo(() => spendPeriods(day), [day]);
  const rollover = { automaticRevision: day };
  const groups: readonly SpendGroupChoice[] = workspace === null ? [{ id: 'workspace', label: 'Workspace' }] : spendGroups(scope.data.disclosure, true);
  const asked = spendQuery({ month: query.get('month'), by: query.get('by'), spendKey: workspace === null ? '' : query.get('spendKey') }, periods, groups);
  const { period, groupBy, keyId } = asked;
  const spec = useMemo(() => workspacesRequests.spendReport({ period, groupBy, keyId }, workspace?.id), [period, groupBy, keyId, workspace?.id]);
  const report = useLoaded(spec, parseSpendReport, undefined, rollover);
  // Only a report of the query on screen: the last one read stays behind while the next is read, or after it failed.
  const value = report.error === '' && report.value !== null && spendReportAnswers(report.value, asked) ? report.value : null;
  const current = period === periods[0]?.id;
  const month = monthLabel(period);

  // Every budget the reader is shown here, read again after the drawer saves or the window may have reset.
  const [revision, setRevision] = useState(0);
  const [opening, setOpening] = useState<SetBudgetOpening | null>(null);
  const [done, setDone] = useState('');
  const budgetList = useLoaded(readable ? (workspace === null ? controlRequests.allBudgets() : controlRequests.budgetsIn(workspace.id)) : null, parseBudgetList, `${scope.id ?? 'all'}#${revision}`, rollover);
  const budgets = budgetList.value ?? [];
  const place: BudgetPlace = useMemo(() => ({
    workspaceId: workspace?.id ?? null,
    workspaceName: workspace === null ? 'every workspace' : scope.name,
    managesWorkspacePolicy: workspace?.detail?.access.manage === true,
    managesOrgPolicy: scope.orgAdmin,
  }), [workspace?.id, scope.name, workspace?.detail?.access.manage, scope.orgAdmin]);
  const choices = budgetLevelChoices(um.me, place);
  const open = (next: SetBudgetOpening) => {
    setDone('');
    setOpening(next);
  };
  const canSet = (level: 'person' | 'key' | 'model') => choices.some((choice) => choice.level === level && choice.via === 'drawer');
  const canEdit = (budget: BudgetView) => mayEditBudget(um.me, budget);
  // Whether the reader sets a budget from this page's drawer: what the empty tables tell them to do.
  const setsHere = choices.some((choice) => choice.via === 'drawer');

  // What names the rows: the workspace's keys and people, anyone else a budget here binds, and the providers behind each model.
  const keys = useLoaded(workspace !== null && um.can('inference_keys.read') ? controlRequests.keys('inference', { workspaceId: workspace.id, limit: 200 }) : null, parseKeyList);
  const people = useLoaded(um.can('users.read') ? controlRequests.users({ ...(workspace === null ? {} : { workspaceId: workspace.id }), limit: 200 }) : null, parseUserList);
  const personNames = usePersonNames(people.value?.data ?? null, budgets, request);
  const wantsProviders = workspace !== null && (groupBy === 'model' || budgets.some((budget) => budget.target.kind === 'model'));
  const availability = useLoaded(wantsProviders && workspace !== null ? workspacesRequests.availability(workspace.id) : null, parseWorkspaceAvailability);
  const modelProviders = useCallback((modelId: string): string | null => {
    const found = availability.value?.models.find((model) => model.id === modelId);
    return found === undefined ? null : providersWords(found.providers, (providerId) => availability.value?.providers.find((provider) => provider.id === providerId)?.displayName);
  }, [availability.value]);
  const names: BudgetNames = {
    workspace: (id) => workspaceNameOf(scope.data, id),
    // A developer, who reads no one's name, still reads their own.
    person: (id) => personNames.get(id) ?? (id === um.me?.id ? um.me.name : undefined),
    key: (id) => {
      const key = keys.value?.data.find((entry) => entry.id === id);
      if (key === undefined) return undefined;
      const holder = key.owner.userId === null ? null : key.owner.userId === um.me?.id ? 'you' : personNames.get(key.owner.userId) ?? null;
      return { name: key.name, personal: key.owner.kind === 'personal', holder };
    },
    modelProviders,
  };

  // This month's spend, for a meter with no budget: the organisation's, or the workspace's for whoever reads all of it.
  const monthSubject = workspace === null ? (um.canInstallWide('spend.read') ? { scopeKind: 'org' as const } : null) : showsWorkspaceBudgetMeter(workspace.detail?.access) ? { workspaceId: workspace.id } : null;
  const monthSpend = useLoaded(monthSubject === null ? null : controlRequests.spendSubject(monthSubject), parseSubjectLimits, `${JSON.stringify(monthSubject)}#${revision}`, rollover);

  const readsAll = workspace === null || (workspace.detail !== null && readsWholeWorkspace(scope.data.disclosure, workspace.detail.access));
  const members = useMemo(() => (workspace === null ? [] : membersOf(people.value?.data ?? [], workspace.id, Date.now())), [people.value, workspace?.id]);
  const context: SpendRowContext = {
    role: (userId) => {
      const role = members.find((row) => row.user.id === userId)?.role;
      return role === undefined ? null : `${role.charAt(0).toUpperCase()}${role.slice(1)}`;
    },
    keysHeld: (userId) => (keys.value === null ? null : keys.value.data.filter((key) => key.status === 'active' && key.owner.kind === 'personal' && key.owner.userId === userId).length),
    modelProviders,
  };
  const rows = useMemo(() => (value === null ? [] : [...value.rows, ...(value.other === null ? [] : [value.other])]), [value]);
  const exportView = () => void action.run(() => download(workspacesRequests.spendReport({ period, groupBy, keyId, format: 'csv' }, workspace?.id), spendCsvFilename(workspace?.slug ?? null, period, groupBy)));
  const drawerPlace = opening !== null && 'budget' in opening ? budgetPlaceOf(opening.budget, place) : place;

  return (
    <>
      <PageHead
        title={TITLE}
        actions={
          <>
            {guide()}
            <select className="input" aria-label="Month" value={period} onChange={(event) => query.set({ month: event.target.value === periods[0]?.id ? '' : event.target.value })}>
              {periods.map((choice) => (
                <option key={choice.id} value={choice.id}>
                  {choice.label}
                </option>
              ))}
            </select>
            {/* Off, not gone, for a month with nothing in it, so the head keeps its shape as the month changes. */}
            <button type="button" className="btn btn-secondary" disabled={action.pending || rows.length === 0} onClick={exportView}>
              Export CSV
            </button>
            {choices.length > 0 && (
              <button type="button" className="btn btn-primary" onClick={() => open({})}>
                + Set budget
              </button>
            )}
          </>
        }
      >
        {spendIntro(workspace === null ? null : scope.name, readsAll)}
      </PageHead>
      <ScopeBanner />
      <div className="spend-done" role="status" aria-live="polite">
        {done !== '' && <p className="notice">{done}</p>}
      </div>
      <div className="stack">
        {readable && budgetList.value !== null && (
          <SpendMeterCard
            budget={workspace === null ? bindingBudgetOn(budgets, 'org', null, null) : bindingBudgetOn(budgets, 'workspace', workspace.id, null)}
            workspaceName={workspace === null ? null : scope.name}
            monthSpent={monthSpend.value?.spend.month?.amount ?? null}
            solo={solo}
            href={workspace === null ? (scope.orgAdmin && scope.id !== null ? budgetSettingsHref(scope.id) : null) : workspace.detail?.access.manage === true ? budgetSettingsHref(workspace.id) : null}
          />
        )}
        {/* A failed export says so here; the report it exported stays on screen. */}
        <ErrorMessage error={action.error} />
        <ReadBoundary>
          <SpendReportView
            scope={scope}
            groups={groups}
            asked={asked}
            value={value}
            rows={rows}
            error={report.error}
            retry={report.reload}
            current={current}
            month={month}
            budgets={readable && workspace !== null ? { budgets, open, canSet, canEdit } : null}
            context={context}
          />
        </ReadBoundary>
        {workspace === null ? (
          <>
            {readable && <WorkspaceBudgets scope={scope} budgets={budgetList.value} error={budgetList.error} retry={budgetList.reload} report={value === null ? null : { rows: value.rows, other: value.other }} current={current} month={month} onOpen={(workspaceId) => query.set({ ws: workspaceId, month: period, by: '', spendKey: '' })} />}
            {readable && <BudgetsTable kind="other" scope={scope} budgets={budgetList.value} error={budgetList.error} retry={budgetList.reload} names={names} solo={solo} setsHere={setsHere} canEdit={canEdit} onEdit={open} />}
          </>
        ) : (
          readable && <BudgetsTable kind="applied" scope={scope} budgets={budgetList.value} error={budgetList.error} retry={budgetList.reload} names={names} solo={solo} setsHere={setsHere} canEdit={canEdit} onEdit={open} />
        )}
      </div>
      {opening !== null && (
        <SetBudgetDrawer
          place={drawerPlace}
          scopeId={scope.id ?? ''}
          workspaces={(scope.data.workspaces ?? []).map((entry) => ({ id: entry.id, name: workspaceNameOf(scope.data, entry.id) }))}
          budgets={budgets}
          opening={opening}
          onClose={() => setOpening(null)}
          onSaved={(message) => {
            setOpening(null);
            setDone(message);
            setRevision((next) => next + 1);
          }}
        />
      )}
    </>
  );
}

/**
 * Everyone a budget here names: the people listed, then anyone else a budget
 * binds (someone budgeted across the organisation with no role here), each
 * read on their own. A person this reader may not read stays unnamed: their
 * read is refused, and nothing is shown by id.
 */
function usePersonNames(listed: readonly UserView[] | null, budgets: readonly BudgetView[], request: ReturnType<typeof useGateway>['request']): ReadonlyMap<string, string> {
  const listedNames = useMemo(() => new Map((listed ?? []).map((user) => [user.id, user.displayName])), [listed]);
  const unnamed = useMemo(
    () => (listed === null ? [] : [...new Set(budgets.flatMap((budget) => (budget.target.kind === 'user' && budget.target.id !== null && !listedNames.has(budget.target.id) ? [budget.target.id] : [])))].sort()),
    [budgets, listedNames, listed],
  );
  const [moreNames, setMoreNames] = useState<ReadonlyMap<string, string>>(new Map());
  useEffect(() => {
    if (unnamed.length === 0) return;
    const controller = new AbortController();
    void Promise.all(unnamed.map((id) => request(controlRequests.user(id), controller.signal).then((json) => parseUser(json), () => null))).then((users) => {
      if (!controller.signal.aborted) setMoreNames(new Map(users.flatMap((user) => (user === null ? [] : [[user.id, user.displayName] as const]))));
    });
    return () => controller.abort();
  }, [unnamed.join(' '), request]);
  return useMemo(() => new Map([...moreNames, ...listedNames]), [listedNames, moreNames]);
}

/** The budget at the top of the page, or the month's spend alone when none applies, with where it is set for whoever sets it. */
function SpendMeterCard({ budget, workspaceName, monthSpent, solo, href }: { budget: BudgetView | null; workspaceName: string | null; monthSpent: string | null; solo: boolean; href: string | null }) {
  const meter = spendMeter({ budget, workspaceName, monthSpent, solo });
  const textId = `spend-meter-${workspaceName === null ? 'org' : 'workspace'}`;
  return (
    <section className="card card-body stack-tight" aria-label={meter.title}>
      <div className="row-between">
        <h3 className="section-title">{meter.title}</h3>
        {href !== null && (
          <Link className="btn btn-secondary" href={href}>
            {meter.budgeted ? 'Edit budget' : 'Set budget'}
          </Link>
        )}
      </div>
      <div className="meter">
        <span className="meter-text" id={textId}>
          {meter.text}
        </span>
        {meter.percent !== null && (
          <span className="meter-track" role="meter" aria-labelledby={textId} aria-valuemin={0} aria-valuemax={100} aria-valuenow={meter.percent} aria-valuetext={meter.text}>
            <MeterFill percent={meter.percent} tone={meter.tone} />
          </span>
        )}
        <span className="meter-sub">{meter.sub}</span>
      </div>
      {meter.budgeted && <UnpricedModelsWarning />}
    </section>
  );
}

/** How much of a budget is used, as a table cell: the amounts, a short meter and (unless `resets` is false) when it resets; a dash where the amounts are hidden. */
function UsedCell({ budget, resets = true }: { budget: BudgetView; resets?: boolean }) {
  const use = budgetUse(budget);
  if (use === null) return <span className="muted">—</span>;
  return (
    <div className="budget-cell">
      <span className="meter-text">{use.text}</span>
      <span className="meter-track">
        <MeterFill percent={use.percent} tone={use.tone} />
      </span>
      {resets && use.sub !== '' && <span className="meter-sub">{use.sub}</span>}
    </div>
  );
}

/** The budgets a spend row shows beside it, and how the reader sets or changes one. */
interface RowBudgets {
  readonly budgets: readonly BudgetView[];
  readonly open: (opening: SetBudgetOpening) => void;
  readonly canSet: (level: 'person' | 'key' | 'model') => boolean;
  readonly canEdit: (budget: BudgetView) => boolean;
}

/** A row's budget in the spend table: how much of it is spent, whether it is the organisation's, and its Edit. */
function RowBudgetCell({ budget, across, onEdit }: { budget: BudgetView; across: boolean; onEdit: (() => void) | null }) {
  const use = budgetUse(budget);
  return (
    <div className="budget-cell">
      <span className="meter-text">{use === null ? budgetLimitWords(budget) : `${use.text} ${use.per}`}</span>
      {use !== null && (
        <span className="meter-track">
          <MeterFill percent={use.percent} tone={use.tone} />
        </span>
      )}
      {across && <span className="meter-sub">Organization-wide</span>}
      {onEdit !== null && (
        <span>
          <button type="button" className="link-button" onClick={onEdit}>
            Edit
          </button>
        </span>
      )}
    </div>
  );
}

/**
 * The month in figures and a row per key, person or model (in a workspace),
 * or the month's figures and chart across every workspace, whose rows are
 * each workspace's budget beneath.
 */
function SpendReportView({ scope, groups, asked, value, rows, error, retry, current, month, budgets, context }: {
  scope: ChosenScope;
  groups: readonly SpendGroupChoice[];
  asked: ReturnType<typeof spendQuery>;
  value: ReturnType<typeof parseSpendReport> | null;
  rows: readonly SpendRowView[];
  error: string;
  retry: () => void;
  current: boolean;
  month: string;
  budgets: RowBudgets | null;
  context: SpendRowContext;
}) {
  const um = useRequiredUserManagement();
  const query = useQueryState();
  const workspace = scope.workspace;
  const { period, groupBy, keyId } = asked;
  const place = workspace === null ? null : scope.name;
  const across = workspace === null && scope.data.disclosure.stage !== 'solo';
  // The key a drill-down opened from, named before its models arrive.
  const [opened, setOpened] = useState<{ readonly keyId: string; readonly name: string } | null>(null);
  // The workspaces a row may open; one the list leaves out was archived since it spent.
  const known = useMemo(() => (scope.data.workspaces === null ? null : new Set(scope.data.workspaces.map((entry) => entry.id))), [scope.data.workspaces]);
  const label = useCallback((row: SpendRowView) => spendRowLabel(row, groupBy, across, known), [groupBy, across, known]);
  const chart = useMemo(() => (value === null ? null : spendChartSeries(value)), [value]);
  const chartLabel = useCallback((group: string) => {
    const row = value?.rows.find((entry) => entry.group === group);
    return row === undefined ? group : label(row);
  }, [value, label]);
  const follow = (row: SpendRowView) => {
    const target = spendRowTarget(row, groupBy, period, known);
    if (target === null) return;
    if ('workspaceId' in target) query.set({ ws: target.workspaceId, month: target.month, by: '', spendKey: '' });
    else {
      setOpened({ keyId: target.keyId, name: row.keyName ?? row.name });
      query.set({ by: 'model', spendKey: target.keyId });
    }
  };
  const nameCell = (row: SpendRowView) => {
    const target = spendRowTarget(row, groupBy, period, known);
    if (row.kind === 'other') return <span className="muted">{label(row)}</span>;
    const sub = spendRowSub(row, groupBy, context);
    const mono = groupBy === 'model';
    if (target === null) return <Named name={label(row)} sub={sub} mono={mono} />;
    return (
      <Named
        name={
          <button type="button" className="link-button" onClick={() => follow(row)}>
            {label(row)}
          </button>
        }
        sub={sub}
        mono={mono}
        strong={false}
      />
    );
  };
  const total = value?.total.costUsd ?? '0';
  const compare = value?.compare ?? null;
  const quiet = (row: SpendRowView, node: ReactNode): ReactNode => (row.kind === 'other' ? <span className="muted">{node}</span> : node);
  // A row's budget: a key's, a person's, or a model's when the rows name the model requests name.
  const budgetLevel = budgets === null || keyId !== null ? null : groupBy === 'key' ? 'key' : groupBy === 'person' ? 'person' : groupBy === 'model' && value?.modelIds === 'public' ? 'model' : null;
  const budgetCell = (row: SpendRowView): ReactNode => {
    if (budgets === null || budgetLevel === null || row.kind !== 'line') return null;
    const id = budgetLevel === 'key' ? row.keyId : budgetLevel === 'person' ? row.userId : row.model;
    if (id === null) return null;
    const name = budgetLevel === 'key' ? row.keyName ?? row.name : row.name;
    const hit = rowBudget(budgets.budgets, budgetLevel, id, workspace?.id ?? null);
    if (hit !== null) return <RowBudgetCell budget={hit.budget} across={hit.across} onEdit={budgets.canEdit(hit.budget) ? () => budgets.open({ budget: hit.budget, targetName: name }) : null} />;
    if (budgets.canSet(budgetLevel)) {
      return (
        <button type="button" className="link-button" onClick={() => budgets.open({ level: budgetLevel, targetId: id, targetName: name })}>
          Set budget
        </button>
      );
    }
    return <span className="muted">No budget</span>;
  };
  const columns: readonly Column<SpendRowView>[] = [
    { id: 'name', header: groups.find((group) => group.id === groupBy)?.label ?? 'Model', cell: nameCell, sort: (row) => label(row).toLowerCase() },
    { id: 'calls', header: 'Calls', numeric: true, cell: (row) => quiet(row, count(row.calls)), sort: (row) => row.calls },
    { id: 'cost', header: 'Cost', numeric: true, cell: (row) => quiet(row, formatUsd(row.costUsd)), sort: (row) => Number(row.costUsd) },
    { id: 'share', header: 'Share', numeric: true, cell: (row) => quiet(row, spendShare(row.costUsd, total)), sort: (row) => Number(row.costUsd) },
    { id: 'change', header: 'Change', numeric: true, cell: (row) => quiet(row, spendRowChange(row, compare)) },
    ...(budgetLevel === null ? [] : [{ id: 'budget', header: 'Budget', cell: budgetCell }]),
  ];
  const summary = value === null ? null : spendSummary(value);
  const coverage = value === null ? null : spendCoverageText(value.coverage);
  const drilled = keyId === null ? null : value?.rows.find((row) => row.keyId === keyId && row.keyName !== null)?.keyName ?? (opened?.keyId === keyId ? opened.name : keyId);

  return (
    <>
      {workspace !== null && groups.length > 1 && (
        <span className="groupby" role="group" aria-label="Group by">
          {groups.map((group) => (
            <button key={group.id} type="button" className="chip" aria-pressed={keyId === null ? groupBy === group.id : group.id === 'key'} onClick={() => query.set({ by: group.id, spendKey: '' })}>
              {group.label}
            </button>
          ))}
        </span>
      )}
      {drilled !== null && (
        <nav className="row" aria-label="Breadcrumb">
          <button type="button" className="link-button" onClick={() => query.set({ by: 'key', spendKey: '' })}>
            All keys
          </button>
          <span aria-hidden="true">›</span>
          <span className="row-strong" aria-current="page">
            {drilled}
          </span>
        </nav>
      )}
      {value !== null && summary !== null && (value.total.calls > 0 || value.total.previousCostUsd !== null) && (
        <Stats
          values={[
            ['Spent', summary.spent],
            [
              'Change',
              summary.changeNote === null ? (
                summary.change
              ) : (
                <>
                  {summary.change}
                  <span className="field-hint">{summary.changeNote}</span>
                </>
              ),
            ],
            ...(summary.pace === null ? [] : ([['On pace for', summary.pace]] as const)),
          ]}
        />
      )}
      {/* Said only when some of the month's cost is unknown or estimated: complete costs need no note. */}
      {coverage !== null && (coverage.unpriced !== null || coverage.estimated !== null) && (
        <p className={coverage.unpriced !== null ? 'um-banner warn' : 'notice'} role="status">
          {/* One span: the banner is a flex row, which would space each text piece apart. */}
          <span>
            {coverage.known}
            {coverage.unpriced !== null && (
              <>
                {' '}
                {um.can('pricing.read') ? (
                  <>
                    {coverage.unpriced.slice(0, coverage.unpriced.lastIndexOf('Pricing'))}
                    <Link className="link-button" href={scopedHref('/pricing/', scope.id)}>
                      Pricing
                    </Link>
                    .
                  </>
                ) : (
                  coverage.unpriced
                )}
              </>
            )}
            {coverage.estimated !== null && ` ${coverage.estimated}`}
          </span>
        </p>
      )}
      <ErrorMessage error={error} retry={retry} />
      {chart !== null && chart.series.length > 0 && (
        <section className="card card-body stack-tight" aria-label="Spend per day">
          <h3 className="section-title">Spend per day</h3>
          <UsageChart response={chart} metric="costUsd" label={chartLabel} otherLabel="Other" title={`Spend each day, ${month}`} />
        </section>
      )}
      {/* Every workspace's spend is in its budget's row beneath; a workspace's own is a row per key, person or model. */}
      {workspace !== null && error === '' && (
        <DataTable
          label={`${place} spend`}
          rows={rows}
          columns={columns}
          rowKey={(row) => `${row.kind}-${row.group}`}
          last={(row) => row.kind === 'other'}
          loading={value === null}
          empty={
            current ? (
              <EmptyState title={`No spend in ${month} yet`}>{`Send a request with any ${place} key; it appears within a minute.`}</EmptyState>
            ) : (
              <EmptyState title={`No spend in ${month}`} />
            )
          }
        />
      )}
      {workspace === null && current && value !== null && value.total.calls === 0 && value.total.previousCostUsd === null && (
        <EmptyState title={`No spend in ${month} yet`}>Send a request with any key; it appears within a minute.</EmptyState>
      )}
      {workspace === null && !current && value !== null && value.total.calls === 0 && <EmptyState title={`No spend in ${month}`} />}
    </>
  );
}

/** A budget's Edit: the drawer for one the reader changes here; a link to Settings for a policy budget they set there. */
function editCell(budget: BudgetView, label: string, scope: ChosenScope, canEdit: (budget: BudgetView) => boolean, onEdit: (opening: SetBudgetOpening) => void): ReactNode {
  if (canEdit(budget)) {
    return (
      <button type="button" className="link-button" onClick={() => onEdit({ budget, targetName: label })}>
        Edit
      </button>
    );
  }
  return <PolicyBudgetEdit budget={budget} scope={scope} />;
}

/**
 * Where a policy budget is changed, for whoever changes it: the
 * organisation's budget and every key's default with All workspaces selected,
 * a workspace's own budget in its Settings (the organisation's to set), and
 * its keys' default with its policies (its admin's too).
 */
function PolicyBudgetEdit({ budget, scope }: { budget: BudgetView; scope: ChosenScope }) {
  const { kind, id } = budget.target;
  const access = scope.workspace?.id === id ? scope.workspace?.detail?.access : undefined;
  const settings =
    kind === 'org' || (kind === 'each' && id === null)
      ? scope.orgAdmin
        ? budgetSettingsHref('all')
        : null
      : kind === 'workspace' && id !== null && (scope.orgAdmin || access?.manage === true)
        ? budgetSettingsHref(id)
        : kind === 'each' && id !== null && (scope.orgAdmin || access?.manage === true || access?.editRules === true)
          ? scopedHref('/settings/', id)
          : null;
  return settings === null ? (
    <span className="muted">Admins set this</span>
  ) : (
    <Link className="link-button" href={settings}>
      Edit
    </Link>
  );
}

/** What a budget does once used up, and its alerts beneath. */
function WhenUsedUp({ budget }: { budget: BudgetView }) {
  const when = budgetWhenUsedUp(budget);
  return (
    <span className="stack-tight spend-named">
      {when.tone === null ? <span>{when.label}</span> : <span className={`chip ${when.tone}`}>{when.label}</span>}
      <span className="muted models-row-note">{when.alerts}</span>
    </span>
  );
}

/**
 * A table of budgets: every budget a request in this workspace must fit
 * (`applied`), narrowed to one level by the chips above it, or, across every
 * workspace, the budgets on a person or a model there (`other`).
 */
function BudgetsTable({ kind, scope, budgets, error, retry, names, solo, setsHere, canEdit, onEdit }: {
  kind: 'applied' | 'other';
  scope: ChosenScope;
  budgets: readonly BudgetView[] | null;
  error: string;
  retry: () => void;
  names: BudgetNames;
  solo: boolean;
  /** Whether the reader sets a budget from the page's drawer. */
  setsHere: boolean;
  canEdit: (budget: BudgetView) => boolean;
  onEdit: (opening: SetBudgetOpening) => void;
}) {
  const [filter, setFilter] = useState<BudgetFilter>('all');
  const listed = useMemo(
    () => (kind === 'other' ? (budgets ?? []).filter((budget) => (budget.target.kind === 'user' || budget.target.kind === 'model') && budget.target.within === null) : budgets ?? []),
    [budgets, kind],
  );
  const { shown, counts } = useMemo(() => filterBudgets(listed, kind === 'other' ? 'all' : filter), [listed, filter, kind]);
  const subject = (budget: BudgetView) => budgetSubject(budget, names, solo);
  const rows = [...shown].sort((left, right) => budgetOrder(left) - budgetOrder(right) || subject(left).rank - subject(right).rank);
  const columns: readonly Column<BudgetView>[] = [
    {
      id: 'applies',
      header: 'Applies to',
      cell: (budget) => {
        const view = subject(budget);
        const avatar = view.avatar === 'workspace' && budget.target.id !== null ? (
          <WorkspaceAvatar id={budget.target.id} name={view.label} />
        ) : view.avatar === 'org' ? (
          <span className="scope-av sm ws-swatch-all" aria-hidden="true">
            <Icon name="all-workspaces" />
          </span>
        ) : view.avatar === 'person' ? (
          <span className="scope-av sm person-av" aria-hidden="true">
            {view.label.split(/\s+/).map((part) => part.charAt(0)).join('').slice(0, 2).toUpperCase()}
          </span>
        ) : null;
        const name = <span className={`row-strong${view.mono ? ' mono' : ''}`}>{view.label}</span>;
        return (
          <span className="stack-tight spend-named">
            {avatar === null ? name : <span className="av-cell">{avatar}{name}</span>}
            {view.chips.length > 0 && (
              <span className="cell-chips">
                {view.chips.map((chip) => (
                  <span key={chip.text} className={`chip ${chip.accent ? 'chip-accent' : 'chip-neutral'}`}>
                    {chip.text}
                  </span>
                ))}
              </span>
            )}
            <span className="muted models-row-note">{view.sub}</span>
          </span>
        );
      },
    },
    { id: 'limit', header: 'Limit', cell: (budget) => budgetLimitWords(budget) },
    { id: 'used', header: 'Used', cell: (budget) => <UsedCell budget={budget} /> },
    { id: 'when', header: 'When used up', cell: (budget) => <WhenUsedUp budget={budget} /> },
    { id: 'edit', header: '', cell: (budget) => editCell(budget, subject(budget).label, scope, canEdit, onEdit) },
  ];
  const title = kind === 'other' ? 'Other budgets' : 'Budgets that apply here';
  return (
    <section className="stack-tight" aria-label={title}>
      <div className="row-between">
        <h3 className="section-title">{title}</h3>
        <DocumentationLink slug="budgets" anchor="budget-types">
          How budgets stack
        </DocumentationLink>
      </div>
      {kind === 'other' ? (
        <p className="notice">Budgets on a person or a model across every workspace. They hold on top of each workspace&apos;s own budget.</p>
      ) : (
        <span className="groupby" role="group" aria-label="Show budgets">
          {BUDGET_FILTERS.map(([id, label]) => (
            <button key={id} type="button" className="chip" aria-pressed={filter === id} onClick={() => setFilter(id)}>
              {label}
              <span className="models-filter-count">{counts[id]}</span>
            </button>
          ))}
        </span>
      )}
      <ErrorMessage error={error} retry={retry} />
      <DataTable
        label={title}
        rows={rows}
        columns={columns}
        rowKey={(budget) => budget.id}
        loading={budgets === null && error === ''}
        empty={
          kind === 'other' ? (
            <EmptyState title="No other budgets">{setsHere ? 'Use Set budget to cap a person or a model across every workspace.' : 'Admins set budgets here.'}</EmptyState>
          ) : (
            // The filter's id is its level's own word: "No person budgets here".
            <EmptyState title={filter === 'all' ? 'No budgets here' : `No ${filter} budgets here`}>{setsHere ? 'Use Set budget, or Set budget on a row above.' : 'Admins set budgets here.'}</EmptyState>
          )
        }
      />
    </section>
  );
}

/**
 * Every workspace's own budget across the organisation: its limit, what it
 * spent in the month shown, how much of the budget is used, and where an
 * organisation admin sets or changes it, then the spend no listed workspace
 * accounts for, so the rows add up to the total. A workspace's row opens its
 * own report for the same month.
 */
function WorkspaceBudgets({ scope, budgets, error, retry, report, current, month, onOpen }: {
  scope: ChosenScope;
  budgets: readonly BudgetView[] | null;
  /** The budgets' read: until it succeeds no workspace is said to have no budget. */
  error: string;
  retry: () => void;
  /** The month's report by workspace, null until read. */
  report: { readonly rows: readonly SpendRowView[]; readonly other: SpendRowView | null } | null;
  current: boolean;
  month: string;
  /** Opens a workspace's own report, for the same month. */
  onOpen: (workspaceId: string) => void;
}) {
  const rows = useMemo(() => (budgets === null ? [] : workspaceSpendRows(workspaceBudgetRows(scope.data.workspaces ?? [], budgets), report)), [scope.data.workspaces, budgets, report]);
  const nameOf = (row: WorkspaceSpendRow) => (row.kind === 'workspace' ? workspaceNameOf(scope.data, row.workspaceId) : row.kind === 'gone' ? `${row.name} (archived)` : row.name);
  const columns: readonly Column<WorkspaceSpendRow>[] = [
    {
      id: 'workspace',
      header: 'Workspace',
      cell: (row) =>
        row.kind === 'other' ? (
          <span className="muted">{nameOf(row)}</span>
        ) : (
          <span className="av-cell">
            <WorkspaceAvatar id={row.workspaceId} name={row.kind === 'workspace' ? nameOf(row) : row.name} />
            <span className={row.kind === 'workspace' ? 'row-strong' : 'muted'}>{nameOf(row)}</span>
          </span>
        ),
    },
    {
      id: 'budget',
      header: 'Budget',
      cell: (row) =>
        row.kind !== 'workspace' ? (
          <span className="muted">—</span>
        ) : row.budget === null ? (
          <span className="muted">No budget</span>
        ) : (
          <Named name={budgetLimitWords(row.budget)} sub={row.budget.onLimit === 'alert' ? 'Only alerts' : null} strong={false} />
        ),
    },
    { id: 'spent', header: current ? 'Spent this month' : `Spent in ${month}`, numeric: true, cell: (row) => formatUsd(row.spent) },
    { id: 'used', header: 'Used', cell: (row) => (row.kind !== 'workspace' || row.budget === null ? <span className="muted">—</span> : <UsedCell budget={row.budget} resets={false} />) },
    {
      id: 'edit',
      header: '',
      cell: (row) =>
        scope.orgAdmin && row.kind === 'workspace' ? (
          <Link className="link-button" href={budgetSettingsHref(row.workspaceId)} onClick={(event: MouseEvent<HTMLAnchorElement>) => event.stopPropagation()}>
            {row.budget === null ? 'Set budget' : 'Edit'}
          </Link>
        ) : null,
    },
  ];
  return (
    <section className="stack-tight" aria-label="Workspace budgets">
      <h3 className="section-title">Workspace budgets</h3>
      <ErrorMessage error={error} retry={retry} />
      {error === '' && (
      <DataTable
        label="Workspace budgets"
        rows={rows}
        columns={columns}
        rowKey={(row) => (row.kind === 'workspace' ? `${row.workspaceId}-${row.budget?.id ?? 'none'}` : row.kind === 'gone' ? `gone-${row.workspaceId}` : 'other')}
        last={(row) => row.kind === 'other'}
        loading={budgets === null || scope.data.workspaces === null}
        // An archived workspace has no page to open, and the rest is in none.
        onRowClick={(row) => {
          if (row.kind === 'workspace') onOpen(row.workspaceId);
        }}
        empty={<EmptyState title="No workspaces yet">Each workspace can have a budget of its own.</EmptyState>}
      />
      )}
    </section>
  );
}
