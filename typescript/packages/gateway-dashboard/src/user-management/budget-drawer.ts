// The Set budget drawer on Spend & budgets, and the budget cells beside it:
// which levels a reader may cap from here, what a budget on each binds, the
// budget a target already has, who its alerts are told to, what the drawer
// says a budget will do, the budgets above it that every request it counts
// must also fit, and the request that saves it.
//
// A person's, a key's and a model's budget are written here, through the
// budgets route. The organisation's and a workspace's are policy, written
// only in Settings, where every reduction is reviewed: the drawer offers
// them, and sends the reader there.

import type { RequestSpec } from '../client.js';
import { controlRequests, formatUsd, meAllows, personBudgetTarget, usdInput, type BudgetTargetDraft } from './shared.js';
import type { BudgetAlertRecipient, BudgetView, BudgetWindow, MeView } from './shared-dto.js';

export type BudgetLevel = 'org' | 'workspace' | 'person' | 'key' | 'model';

/** Where the drawer is opened: one workspace, or every workspace (`workspaceId` null). */
export interface BudgetPlace {
  readonly workspaceId: string | null;
  readonly workspaceName: string;
  /** Whether the reader sets this workspace's own budget in its Settings. */
  readonly managesWorkspacePolicy: boolean;
  /** Whether the reader sets the organisation's budget, and every workspace's, in Settings. */
  readonly managesOrgPolicy: boolean;
}

export interface BudgetLevelChoice {
  readonly level: BudgetLevel;
  readonly title: string;
  readonly description: string;
  /** `settings`: a policy budget, set in Settings, where every reduction is reviewed. */
  readonly via: 'drawer' | 'settings';
}

type Me = Pick<MeView, 'kind' | 'id' | 'grants'> | null;

/**
 * The levels this reader may cap here, as the gateway takes the write: a
 * person's or a model's across every workspace, and a key's anywhere, with the
 * install's `budgets.manage`; a person's or a model's in one workspace with
 * `budgets.manage` there; the organisation's and a workspace's in Settings.
 */
export function budgetLevelChoices(me: Me, place: BudgetPlace): readonly BudgetLevelChoice[] {
  const install = meAllows(me, 'budgets.manage', {});
  if (place.workspaceId === null) {
    return [
      ...(place.managesOrgPolicy
        ? [
            { level: 'org', title: 'The organization', description: 'Everything spent, in every workspace', via: 'settings' },
            { level: 'workspace', title: 'A workspace', description: 'Everything spent in one workspace', via: 'settings' },
          ] as const
        : []),
      ...(install
        ? [
            { level: 'person', title: 'A person', description: 'Everything one person spends, across every workspace', via: 'drawer' },
            { level: 'model', title: 'A model', description: 'Everyone’s use of one model, across every workspace', via: 'drawer' },
          ] as const
        : []),
    ];
  }
  const here = meAllows(me, 'budgets.manage', { workspaceId: place.workspaceId });
  return [
    ...(place.managesWorkspacePolicy ? [{ level: 'workspace', title: 'This workspace', description: `Everything spent in ${place.workspaceName}`, via: 'settings' } as const] : []),
    ...(here ? [{ level: 'person', title: 'A person', description: 'Everything one person spends here, across all their keys', via: 'drawer' } as const] : []),
    ...(install ? [{ level: 'key', title: 'A key', description: 'One API key', via: 'drawer' } as const] : []),
    ...(here ? [{ level: 'model', title: 'A model', description: 'Everyone’s use of one model here', via: 'drawer' } as const] : []),
  ];
}

/** What a budget the drawer writes binds: a person or a model in the place (across every workspace when none), or one key. */
export function budgetTargetDraft(level: 'person' | 'key' | 'model', id: string, workspaceId: string | null): BudgetTargetDraft {
  if (level === 'key') return { kind: 'key', id };
  if (level === 'person') return personBudgetTarget(id, workspaceId);
  return workspaceId === null ? { kind: 'model', id } : { kind: 'model', id, within: { kind: 'workspace', id: workspaceId } };
}

/** Whether a budget binds this target: the organisation, a workspace or a key, or a person or a model in exactly this place. */
export function budgetBinds(budget: Pick<BudgetView, 'target'>, level: BudgetLevel, id: string | null, workspaceId: string | null): boolean {
  const { target } = budget;
  switch (level) {
    case 'org':
      return target.kind === 'org';
    case 'workspace':
      return target.kind === 'workspace' && target.id === id;
    case 'key':
      return target.kind === 'key' && target.id === id;
    case 'person':
      return target.kind === 'user' && target.id === id && target.within === workspaceId;
    case 'model':
      return target.kind === 'model' && target.id === id && target.within === workspaceId;
  }
}

/** The order a target's budgets are shown in when it has several: the month's first, as budgets are most often set. */
const WINDOW_PREFERENCE: readonly BudgetWindow[] = ['month', 'week', 'day', 'total'];

/** This target's budget in one window, or (no window) the one shown first; null for none. */
export function budgetOn(budgets: readonly BudgetView[], level: BudgetLevel, id: string | null, workspaceId: string | null, window?: BudgetWindow): BudgetView | null {
  const own = budgets.filter((budget) => budgetBinds(budget, level, id, workspaceId));
  if (window !== undefined) return own.find((budget) => budget.window === window) ?? null;
  for (const preferred of WINDOW_PREFERENCE) {
    const found = own.find((budget) => budget.window === preferred);
    if (found !== undefined) return found;
  }
  return null;
}

/**
 * The budget a meter shows for a target that has one in several windows: one
 * used up first, then one near its limit, then the one most used, so the meter
 * never reads green while another window refuses; the window shown first
 * (`budgetOn`) where nothing tells them apart, as when amounts are hidden.
 */
export function bindingBudgetOn(budgets: readonly BudgetView[], level: BudgetLevel, id: string | null, workspaceId: string | null): BudgetView | null {
  const own = budgets.filter((budget) => budgetBinds(budget, level, id, workspaceId));
  const state = (budget: BudgetView) => (budget.progress?.state === 'exceeded' ? 2 : budget.progress?.state === 'warning' ? 1 : 0);
  const used = (budget: BudgetView) => {
    const ratio = Number(budget.progress?.spent?.amount ?? Number.NaN) / Number(budget.limit?.amount ?? Number.NaN);
    return Number.isFinite(ratio) ? ratio : -1;
  };
  return [...own].sort((left, right) => state(right) - state(left) || used(right) - used(left) || WINDOW_PREFERENCE.indexOf(left.window) - WINDOW_PREFERENCE.indexOf(right.window))[0] ?? null;
}

/**
 * The budget a Group-by row shows: the row's own here, else, for a person or a
 * model, theirs across every workspace (`across`); null for none.
 */
export function rowBudget(budgets: readonly BudgetView[], level: 'person' | 'key' | 'model', id: string, workspaceId: string | null): { readonly budget: BudgetView; readonly across: boolean } | null {
  const here = budgetOn(budgets, level, id, workspaceId);
  if (here !== null) return { budget: here, across: false };
  if (level === 'key' || workspaceId === null) return null;
  const wide = budgetOn(budgets, level, id, null);
  return wide === null ? null : { budget: wide, across: true };
}

// ── The draft ────────────────────────────────────────────────────────────────

/** The thresholds the drawer offers, and those a new budget starts with. */
export const ALERT_THRESHOLD_CHOICES: readonly number[] = [50, 80, 100];
export const NEW_BUDGET_THRESHOLDS: readonly number[] = [80, 100];

/** The thresholds to offer: the drawer's, and any other the budget being edited already alerts at. */
export function thresholdChoices(existing: readonly number[] = []): readonly number[] {
  return [...new Set([...ALERT_THRESHOLD_CHOICES, ...existing])].sort((left, right) => left - right);
}

/** One of who the drawer may tell of a budget's alerts, as it names them. */
export interface RecipientChoice {
  readonly recipient: BudgetAlertRecipient;
  readonly label: string;
}

/**
 * Who the drawer offers to tell, as the gateway decides who they are: the
 * admins are whoever may change the budget (the organisation's for a key's,
 * or for a person's or a model's across every workspace; the workspace's, and
 * the organisation's, for one within it), and the person is the one it is
 * about: the person capped, or the key's holder. A model's budget, and a
 * workspace key's, has no person. `workspaceName` is null across every
 * workspace; the reader is named "You".
 */
export function recipientChoices(level: 'person' | 'key' | 'model', workspaceName: string | null, person: { readonly userId: string; readonly name: string } | null, meId: string | null): readonly RecipientChoice[] {
  const admins: RecipientChoice = { recipient: 'admins', label: level === 'key' || workspaceName === null ? 'Organization admins' : `${workspaceName} admins` };
  if (level === 'model' || person === null) return [admins];
  return [admins, { recipient: 'person', label: person.userId === meId ? 'You' : person.name }];
}

/**
 * Who a draft tells: the recipients chosen among those offered. A key's
 * `person` is offered only once its holder is known, so while that is read,
 * or when it could not be (`holderUnknown`), the choice is kept rather than
 * dropped from the save; only a key known to have no holder drops it.
 */
export function toldRecipients(recipients: readonly BudgetAlertRecipient[], choices: readonly RecipientChoice[], holderUnknown: boolean): readonly BudgetAlertRecipient[] {
  return recipients.filter((recipient) => choices.some((choice) => choice.recipient === recipient) || (recipient === 'person' && holderUnknown));
}

/** Who a new budget tells: everyone the drawer offers. */
export const NEW_BUDGET_RECIPIENTS: readonly BudgetAlertRecipient[] = ['admins', 'person'];

export interface BudgetDraft {
  readonly level: 'person' | 'key' | 'model';
  readonly targetId: string;
  /** As typed. */
  readonly limit: string;
  readonly window: BudgetWindow;
  readonly onLimit: 'refuse' | 'alert';
  readonly thresholds: readonly number[];
  readonly recipients: readonly BudgetAlertRecipient[];
}

/** What stops a draft from being saved, first problem first; null when it can be. */
export function draftProblem(draft: BudgetDraft): string | null {
  if (draft.targetId === '') return 'Choose what to cap.';
  if (usdInput(draft.limit) === null) return 'Enter a limit in dollars, such as 50 or 12.50.';
  if (draft.onLimit === 'alert' && draft.thresholds.length === 0) return 'A budget that only alerts needs at least one alert.';
  return null;
}

/**
 * The request that saves a draft: a change to the target's budget in that
 * window when it has one (`existing`), else a new budget. Null while the draft
 * cannot be saved.
 */
export function budgetSaveSpec(draft: BudgetDraft, existing: Pick<BudgetView, 'id'> | null, workspaceId: string | null): RequestSpec | null {
  const limit = usdInput(draft.limit);
  if (limit === null || draftProblem(draft) !== null) return null;
  const options = {
    onLimit: draft.onLimit,
    alertThresholds: [...draft.thresholds].sort((left, right) => left - right),
    // A model's budget is about no one person.
    alertRecipients: (['admins', 'person'] as const).filter((recipient) => draft.recipients.includes(recipient) && !(recipient === 'person' && draft.level === 'model')),
  };
  return existing === null
    ? controlRequests.createBudget(budgetTargetDraft(draft.level, draft.targetId, workspaceId), draft.window, limit, options)
    : controlRequests.updateBudget(existing.id, limit, options);
}

// ── What the drawer says ─────────────────────────────────────────────────────

const PER_WINDOW: Readonly<Record<BudgetWindow, string>> = { day: 'a day', week: 'a week', month: 'a month', total: 'in total' };
const RESETS: Readonly<Record<BudgetWindow, string>> = { day: 'at midnight UTC', week: 'on Monday at midnight UTC', month: 'on the 1st at midnight UTC', total: '' };

/** `a, b and c`. */
function listed(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)!}`;
}

/** A limit and its window: `$50.00 a month`, or `$… a month` while none is typed. */
export function limitWords(limit: string | null, window: BudgetWindow): string {
  return `${limit === null ? '$…' : formatUsd(limit)} ${PER_WINDOW[window]}`;
}

/**
 * What a draft does, in two sentences: what it caps, and what happens once it
 * is used up, with its alerts and who they are told to (`told`, as the
 * drawer labels them).
 */
export function budgetSummary(draft: Pick<BudgetDraft, 'level' | 'window' | 'onLimit' | 'thresholds'> & { readonly limit: string | null; readonly targetName: string; readonly workspaceName: string | null; readonly told: readonly string[] }): { readonly what: string; readonly then: string } {
  const cap = limitWords(draft.limit, draft.window);
  const where = draft.workspaceName === null ? null : draft.workspaceName;
  const what = draft.level === 'person'
    ? `${draft.targetName} can spend up to ${cap}${where === null ? ' across every workspace' : ` in ${where}`}, counting all of their keys.`
    : draft.level === 'key'
      ? `The key ${draft.targetName} can spend up to ${cap}.`
      : `Calls to ${draft.targetName}${where === null ? ' from every workspace' : ` in ${where}`} can cost up to ${cap} in total, whoever makes them.`;
  const stops = draft.level === 'person' ? 'their new requests are' : draft.level === 'key' ? 'new requests with it are' : 'new calls to it are';
  const used = draft.onLimit === 'alert'
    ? 'Once it is used up, requests keep going: it only alerts.'
    : draft.window === 'total'
      ? `Once it is used up, ${stops} refused for good: a lifetime budget never resets.`
      : `Once it is used up, ${stops} refused until it resets ${RESETS[draft.window]}.`;
  const at = listed([...draft.thresholds].sort((left, right) => left - right).map((threshold) => `${threshold}%`));
  const told = draft.told.map((label) => (label === 'You' ? 'you' : label));
  const alerts = draft.thresholds.length === 0 ? 'It raises no alerts.' : told.length === 0 ? `Alerts at ${at} show on the Alerts page only.` : `Alerts at ${at} go to ${listed(told)}.`;
  return { what, then: `${used} ${alerts}` };
}

/** One budget as the drawer names it among those above: `Search $500.00 a month`, or with its amount hidden. */
function aboveWords(label: string, budget: BudgetView): string {
  return budget.limit === null ? `${label} (amount hidden)` : `${label} ${limitWords(budget.limit.amount, budget.window)}`;
}

/**
 * The budgets above a target that every request it counts must also fit: a
 * key holder's (here and across every workspace), the same person's or
 * model's across every workspace, the workspace's and the organisation's.
 * Only those the reader is shown; `editing` is left out.
 */
export function budgetsAbove(
  budgets: readonly BudgetView[],
  target: { readonly level: BudgetLevel; readonly id: string; readonly name: string; readonly workspaceId: string | null; readonly editing: string | null; readonly holder: { readonly userId: string; readonly name: string } | null },
  workspaceName: (workspaceId: string) => string,
): readonly string[] {
  const out: string[] = [];
  const add = (label: string, found: BudgetView | null): void => {
    if (found !== null && found.id !== target.editing) out.push(aboveWords(label, found));
  };
  const { level, id, workspaceId, holder } = target;
  if (level === 'key' && holder !== null) {
    if (workspaceId !== null) add(`${holder.name} in ${workspaceName(workspaceId)}`, budgetOn(budgets, 'person', holder.userId, workspaceId));
    add(`${holder.name} (every workspace)`, budgetOn(budgets, 'person', holder.userId, null));
  }
  if ((level === 'person' || level === 'model') && workspaceId !== null) add(`${target.name} (every workspace)`, budgetOn(budgets, level, id, null));
  if (workspaceId !== null && level !== 'workspace' && level !== 'org') add(workspaceName(workspaceId), budgetOn(budgets, 'workspace', workspaceId, null));
  if (level !== 'org') add('Organization', budgetOn(budgets, 'org', null, null));
  return out;
}

// ── The budgets tables ───────────────────────────────────────────────────────

export type BudgetFilter = 'all' | 'workspace' | 'person' | 'key' | 'model';

export const BUDGET_FILTERS: readonly (readonly [BudgetFilter, string])[] = [['all', 'All'], ['workspace', 'Workspace'], ['person', 'People'], ['key', 'Keys'], ['model', 'Models']];

/** Which filter shows a budget: the organisation's and a workspace's under Workspace, a per-key default under Keys. */
export function budgetFilterOf(budget: Pick<BudgetView, 'target'>): Exclude<BudgetFilter, 'all'> {
  switch (budget.target.kind) {
    case 'org':
    case 'workspace':
      return 'workspace';
    case 'user':
      return 'person';
    case 'model':
      return 'model';
    default:
      return 'key';
  }
}

/** The budgets a filter shows, and how many each filter holds. */
export function filterBudgets(budgets: readonly BudgetView[], filter: BudgetFilter): { readonly shown: readonly BudgetView[]; readonly counts: Readonly<Record<BudgetFilter, number>> } {
  const counts: Record<BudgetFilter, number> = { all: budgets.length, workspace: 0, person: 0, key: 0, model: 0 };
  for (const budget of budgets) counts[budgetFilterOf(budget)] += 1;
  return { shown: filter === 'all' ? budgets : budgets.filter((budget) => budgetFilterOf(budget) === filter), counts };
}

/** What a budget does once used up, as its table cell says it: now, or when it comes to it, with its alerts beneath. */
export function budgetWhenUsedUp(budget: Pick<BudgetView, 'onLimit' | 'alertThresholds' | 'progress'>): { readonly label: string; readonly tone: 'chip-err' | 'chip-warn' | null; readonly alerts: string } {
  const over = budget.progress?.state === 'exceeded';
  const alerts = budget.alertThresholds.length === 0 ? 'No alerts' : `Alerts at ${listed(budget.alertThresholds.map((threshold) => `${threshold}%`))}`;
  if (budget.onLimit === 'alert') return over ? { label: 'Over: alerting', tone: 'chip-warn', alerts } : { label: 'Only alert', tone: null, alerts };
  return over ? { label: 'Refusing now', tone: 'chip-err', alerts } : { label: 'Refuse new requests', tone: null, alerts };
}

/** A budget's place in the "Budgets that apply here" order: the workspace's, the organisation's, people, keys, models, each here before across every workspace. */
export function budgetOrder(budget: Pick<BudgetView, 'target'>): number {
  const rank = { workspace: 0, org: 1, each: 2, user: 3, key: 4, model: 5 }[budget.target.kind] ?? 6;
  return rank * 2 + (budget.target.within === null && (budget.target.kind === 'user' || budget.target.kind === 'model') ? 1 : 0);
}

/**
 * Whether this reader changes a budget from Spend & budgets: a person's or a
 * model's with `budgets.manage` where it binds, a key's with the install's.
 * The organisation's, a workspace's and the per-key defaults are policy, set
 * in Settings.
 */
export function mayEditBudget(me: Me, budget: Pick<BudgetView, 'target'>): boolean {
  const { kind, within } = budget.target;
  if (kind === 'key') return meAllows(me, 'budgets.manage', {});
  if (kind === 'user' || kind === 'model') return meAllows(me, 'budgets.manage', within === null ? {} : { workspaceId: within });
  return false;
}

/** Where a budget the drawer changes binds: its workspace, or every workspace for one across the organisation. */
export function budgetPlaceOf(budget: Pick<BudgetView, 'target'>, here: BudgetPlace): BudgetPlace {
  const { kind, within } = budget.target;
  if ((kind === 'user' || kind === 'model') && within === null) return { workspaceId: null, workspaceName: 'every workspace', managesWorkspacePolicy: false, managesOrgPolicy: here.managesOrgPolicy };
  return here;
}
