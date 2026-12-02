// Spend & budgets in words: the meter at the top of the page, what each budget
// applies to and how much of it is used, and the line beneath each name in the
// spend table. Whole-dollar limits are written without cents ("$1,000 a
// month"), as budgets are set; spend keeps its cents.

import { MONTH_NAMES, formatUsd, formatUtc, meterTone } from './shared.js';
import type { BudgetView, BudgetWindow } from './shared-dto.js';
import type { SpendGroup, SpendRowView } from './workspaces.js';

const PER_WINDOW: Readonly<Record<BudgetWindow, string>> = { day: 'a day', week: 'a week', month: 'a month', total: 'in total' };
const THIS_WINDOW: Readonly<Record<BudgetWindow, string>> = { day: 'today', week: 'this week', month: 'this month', total: 'in total' };
const WINDOW_ADJECTIVE: Readonly<Record<BudgetWindow, string>> = { day: 'daily', week: 'weekly', month: 'monthly', total: 'lifetime' };

/** What every budget on the page has in common, said once beneath the meter. */
export function budgetsStackNote(solo: boolean): string {
  return solo ? 'A request must fit every budget that applies to it.' : 'A request must fit every budget that applies to it: organization, workspace, person, key and model.';
}

/** A budget's amount: whole dollars without cents ("$1,000"), anything else as spend is written ("$12.50"). */
export function budgetAmount(amount: string | number): string {
  const value = typeof amount === 'number' ? amount : Number(amount);
  if (!Number.isFinite(value)) return '—';
  return Number.isInteger(value) ? `$${value.toLocaleString('en-US')}` : formatUsd(value);
}

/** A budget's limit and window, "$1,000 a month", or a dash where the reader is shown no amount. */
export function budgetLimitWords(budget: Pick<BudgetView, 'limit' | 'window'>): string {
  return budget.limit === null ? '—' : `${budgetAmount(budget.limit.amount)} ${PER_WINDOW[budget.window]}`;
}

/** When a budget starts again, briefly, for a table: "Resets Dec 1". */
export function budgetResetsShort(budget: Pick<BudgetView, 'window' | 'progress'>): string {
  if (budget.window === 'total') return 'Never resets';
  if (budget.window === 'day') return 'Resets at midnight UTC';
  const at = new Date(budget.progress?.resetsAt ?? '');
  return Number.isNaN(at.getTime()) ? '' : `Resets ${MONTH_NAMES[at.getUTCMonth()]!.slice(0, 3)} ${at.getUTCDate()}`;
}

/** When a budget starts again, in full, for the meter: "Resets Dec 1, 2026 00:00 UTC". */
function budgetResetsLong(budget: Pick<BudgetView, 'window' | 'progress'>): string {
  if (budget.window === 'total') return 'It never resets.';
  if (budget.window === 'day') return 'Resets every day at 00:00 UTC.';
  const at = budget.progress?.resetsAt ?? null;
  return at === null ? '' : `Resets ${formatUtc(at)}.`;
}

/** How much of a budget is used, as a meter shows it; null where the reader is shown no amount. */
export interface BudgetUse {
  /** "$412.80 of $1,000". */
  readonly text: string;
  /** Its window as a limit reads it: "a month". */
  readonly per: string;
  readonly percent: number;
  readonly tone: 'ok' | 'warn' | 'err';
  /** "Resets Dec 1", or "Used up · Resets Dec 1". */
  readonly sub: string;
}

export function budgetUse(budget: Pick<BudgetView, 'limit' | 'window' | 'progress'>): BudgetUse | null {
  const spent = Number(budget.progress?.spent?.amount ?? Number.NaN);
  const limit = Number(budget.limit?.amount ?? Number.NaN);
  if (!Number.isFinite(spent) || !Number.isFinite(limit) || limit <= 0) return null;
  const raw = (spent / limit) * 100;
  const state = budget.progress?.state;
  const usedUp = state === 'exceeded' || raw >= 100;
  const resets = budgetResetsShort(budget);
  return {
    text: `${formatUsd(spent)} of ${budgetAmount(limit)}`,
    per: PER_WINDOW[budget.window],
    percent: Math.max(0, Math.min(100, Math.round(raw))),
    // The gateway's state, which warns at the budget's own first alert, when it sends one.
    tone: usedUp ? 'err' : state === 'warning' ? 'warn' : state === 'ok' ? 'ok' : meterTone(raw),
    sub: usedUp ? `Used up${resets === '' ? '' : ` · ${resets}`}` : resets,
  };
}

/** The meter at the top of the page: the organisation's budget, or the workspace's, or the spend alone when there is none. */
export interface SpendMeterView {
  readonly title: string;
  readonly text: string;
  /** Null where the amounts are hidden from the reader: no track is drawn. */
  readonly percent: number | null;
  readonly tone: 'ok' | 'warn' | 'err';
  readonly sub: string;
  /** Whether a budget applies: its action is Edit budget, else Set budget. */
  readonly budgeted: boolean;
}

export function spendMeter(input: {
  /** The organisation's own budget, or the workspace's, in the window shown first; null for none. */
  readonly budget: BudgetView | null;
  /** `null`: the organisation. */
  readonly workspaceName: string | null;
  /** What was spent this month, where the reader may read it. */
  readonly monthSpent: string | null;
  readonly solo: boolean;
}): SpendMeterView {
  const { budget, workspaceName } = input;
  const stack = budgetsStackNote(input.solo);
  // Every workspace's budget: the organisation's, or a solo reader's budget for everything.
  const whole = input.solo ? 'everything' : 'the organization';
  if (budget === null) {
    const none = workspaceName === null ? `No budget for ${whole}` : `No budget for ${workspaceName}`;
    return {
      title: workspaceName === null ? (input.solo ? 'Budget for everything' : 'Organization budget') : 'Spend this month',
      // A reader shown no figure reads that there is no budget once, as the meter's own line.
      text: input.monthSpent === null ? none : `${formatUsd(input.monthSpent)} spent this month`,
      percent: input.monthSpent === null ? null : 0,
      tone: 'ok',
      sub: [input.monthSpent === null ? '' : `${none}.`, workspaceName === null ? 'Each workspace is held to its own.' : '', stack].filter((part) => part !== '').join(' '),
      budgeted: false,
    };
  }
  const title = workspaceName === null ? (input.solo ? 'Budget for everything' : 'Organization budget') : `Spend ${THIS_WINDOW[budget.window]}`;
  const alerting = budget.onLimit === 'alert' ? 'It only alerts: requests keep going. ' : '';
  const sub = [budgetResetsLong(budget), `${alerting}${stack}`].filter((part) => part !== '').join(' ');
  const use = budgetUse(budget);
  if (use === null) {
    return {
      title,
      text: budget.limit === null ? `A ${WINDOW_ADJECTIVE[budget.window]} budget applies; its amounts are hidden from you.` : `A budget of ${budgetLimitWords(budget)}; what is spent is hidden from you.`,
      percent: null,
      tone: budget.progress?.state === 'exceeded' ? 'err' : budget.progress?.state === 'warning' ? 'warn' : 'ok',
      sub,
      budgeted: true,
    };
  }
  return { title, text: `${use.text} ${THIS_WINDOW[budget.window]}`, percent: use.percent, tone: use.tone, sub, budgeted: true };
}

/** A budget's "Applies to" cell: who or what it caps, a line beneath, and the chips that say its level. */
export interface BudgetSubjectView {
  readonly label: string;
  readonly sub: string;
  readonly chips: readonly { readonly text: string; readonly accent: boolean }[];
  /** Ids and model names are set in the monospace face. */
  readonly mono: boolean;
  /** What the avatar beside it shows: the organisation's, a workspace's swatch, a person's initials, or none. */
  readonly avatar: 'org' | 'workspace' | 'person' | null;
  /** Its place among budgets of the same level: across every workspace after this one's. */
  readonly rank: number;
}

/** What the page has read to name a budget's subject; each answers undefined (or null) for what it does not know. */
export interface BudgetNames {
  readonly workspace: (workspaceId: string) => string;
  readonly person: (userId: string) => string | undefined;
  /** A key's name, and for a person's own key, its holder (null while unnamed). */
  readonly key: (keyId: string) => { readonly name: string; readonly personal: boolean; readonly holder: string | null } | undefined;
  /** "Anthropic", "Several providers", or null when unknown. */
  readonly modelProviders: (modelId: string) => string | null;
}

const ORG_WIDE = { text: 'Organization-wide', accent: true } as const;

export function budgetSubject(budget: Pick<BudgetView, 'target'>, names: BudgetNames, solo: boolean): BudgetSubjectView {
  const { kind, id, within } = budget.target;
  const level = (text: string) => ({ text, accent: false });
  const wide = (across: boolean) => (across && !solo ? [ORG_WIDE] : []);
  switch (kind) {
    case 'org':
      return { label: solo ? 'Everything' : 'The organization', sub: 'Every workspace', chips: wide(true), mono: false, avatar: 'org', rank: 1 };
    case 'workspace':
      return { label: id === null ? 'Workspace' : names.workspace(id), sub: 'Everything spent in it', chips: [level('Workspace')], mono: false, avatar: 'workspace', rank: 0 };
    case 'each':
      return id === null
        ? { label: 'Each key', sub: 'The default for every key', chips: [level('Key default'), ...wide(true)], mono: false, avatar: null, rank: 2 }
        : { label: `Each key in ${names.workspace(id)}`, sub: `The default for ${names.workspace(id)}'s keys`, chips: [level('Key default')], mono: false, avatar: null, rank: 3 };
    case 'user': {
      const label = (id === null ? undefined : names.person(id)) ?? 'A person';
      return within === null
        ? { label, sub: 'All of their keys, every workspace', chips: [level('Person'), ...wide(true)], mono: false, avatar: 'person', rank: 5 }
        : { label, sub: `All of their keys in ${names.workspace(within)}`, chips: [level('Person')], mono: false, avatar: 'person', rank: 4 };
    }
    case 'model': {
      const provider = (id === null ? null : names.modelProviders(id)) ?? 'Model';
      return within === null
        ? { label: id ?? 'A model', sub: `${provider} · everyone, every workspace`, chips: [level('Model'), ...wide(true)], mono: true, avatar: null, rank: 8 }
        : { label: id ?? 'A model', sub: `${provider} · everyone in ${names.workspace(within)}`, chips: [level('Model')], mono: true, avatar: null, rank: 7 };
    }
    default: {
      const key = id === null ? undefined : names.key(id);
      const sub = key === undefined ? 'API key' : !key.personal ? 'Workspace key' : key.holder === null ? 'Personal key' : `Held by ${key.holder}`;
      return { label: key?.name ?? 'API key', sub, chips: [level('Key')], mono: true, avatar: null, rank: 6 };
    }
  }
}

/** "Anthropic", "Several providers", or null for a model no provider serves. */
export function providersWords(providerIds: readonly string[], displayName: (providerId: string) => string | undefined): string | null {
  if (providerIds.length === 0) return null;
  if (providerIds.length > 1) return 'Several providers';
  return displayName(providerIds[0]!) ?? providerIds[0]!;
}

/**
 * All workspaces' rows: each listed workspace with each of its budgets (or
 * none) and what it spent, then what no listed workspace accounts for, so the
 * rows add up to the month's total as the report and its CSV do: the spend of
 * a workspace archived since (`gone`) and of calls outside any workspace
 * (`other`). `spent` is null until the report is read.
 */
export type WorkspaceSpendRow =
  | { readonly kind: 'workspace'; readonly workspaceId: string; readonly budget: BudgetView | null; readonly spent: string | null }
  | { readonly kind: 'gone'; readonly workspaceId: string; readonly name: string; readonly spent: string }
  | { readonly kind: 'other'; readonly name: string; readonly spent: string };

export function workspaceSpendRows(
  budgetRows: readonly { readonly workspaceId: string; readonly budget: BudgetView | null }[],
  report: { readonly rows: readonly Pick<SpendRowView, 'kind' | 'workspaceId' | 'name' | 'costUsd'>[]; readonly other: Pick<SpendRowView, 'name' | 'costUsd'> | null } | null,
): readonly WorkspaceSpendRow[] {
  const listed = new Set(budgetRows.map((row) => row.workspaceId));
  const spentBy = (workspaceId: string) => (report === null ? null : report.rows.find((row) => row.kind === 'line' && row.workspaceId === workspaceId)?.costUsd ?? '0');
  const gone = (report?.rows ?? []).flatMap((row): readonly WorkspaceSpendRow[] => (row.kind === 'line' && row.workspaceId !== null && !listed.has(row.workspaceId) ? [{ kind: 'gone', workspaceId: row.workspaceId, name: row.name, spent: row.costUsd }] : []));
  return [
    ...budgetRows.map((row): WorkspaceSpendRow => ({ kind: 'workspace', workspaceId: row.workspaceId, budget: row.budget, spent: spentBy(row.workspaceId) })),
    ...gone,
    ...(report?.other == null ? [] : [{ kind: 'other', name: report.other.name, spent: report.other.costUsd } as const]),
  ];
}

/** What the page has read to describe a spend row beneath its name. */
export interface SpendRowContext {
  /** A person's role in the workspace, "Developer"; null when unknown. */
  readonly role: (userId: string) => string | null;
  /** How many of the workspace's keys a person holds; null when unknown. */
  readonly keysHeld: (userId: string) => number | null;
  readonly modelProviders: (modelId: string) => string | null;
}

/** The line beneath a spend row's name: a key's holder, a person's role and keys, a model's provider. */
export function spendRowSub(row: Pick<SpendRowView, 'kind' | 'keyKind' | 'person' | 'heldBy' | 'userId' | 'model'>, groupBy: SpendGroup, context: SpendRowContext): string | null {
  if (row.kind !== 'line') return null;
  if (groupBy === 'key') {
    if (row.person !== null) return row.person;
    if (row.keyKind === 'workspace') return row.heldBy === null ? 'Workspace key' : `Workspace key · ${row.heldBy}`;
    return null;
  }
  if (groupBy === 'person') {
    if (row.userId === null) return null;
    const role = context.role(row.userId);
    const held = context.keysHeld(row.userId);
    const keys = held === null ? null : `${held} ${held === 1 ? 'key' : 'keys'}`;
    return [role, keys].filter((part): part is string => part !== null).join(' · ') || null;
  }
  if (groupBy === 'model') return row.model === null ? null : context.modelProviders(row.model);
  return null;
}

/** The page's line beneath its title. */
export function spendIntro(workspaceName: string | null, readsWholeWorkspace: boolean): string {
  if (workspaceName === null) return 'Spend and budgets across every workspace.';
  return readsWholeWorkspace ? `Spend and budgets for ${workspaceName}: its people, keys and models.` : `The budget for ${workspaceName}, and the budgets on you and your keys.`;
}
