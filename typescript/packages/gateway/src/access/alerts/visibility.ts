// Who may see a spend alert: in the inbox, in its badge, and in an email to a
// person.
//
// An alert shows its budget's limit and the amount spent, so it is seen
// exactly where both are: the budget is one `GET /budgets` lists for the
// reader (`budgets.read` over `budgetReadResource`), the reader sees raw money
// for the budget's limit (`budgetView`'s rule) and for the scope that spent,
// and an alert a per-member default raised needs `spend.read` over that
// member, as the members route does. Money a reader would see hidden hides the
// whole alert rather than showing it without amounts.
//
// It is judged against who the alert was about when it was detected (the
// stored workspace and key holder), and the reader's grants now: a key moved
// to another workspace or purged still shows its alert to the readers it was
// raised for, and a role taken away hides it at once. A key with no access
// record (a config virtual key) has no container in the subject, so only
// install-wide readers see its alerts, as only they see its budget.
//
// The inbox asks the store for a superset first (`alertPrefilter`): the rows
// whose budget and money the reader could see at all, by the denormalised
// columns. A developer, whose `budgets.read` covers their workspace but whose
// `spend.read` covers only their own keys, is handed their workspace's
// budgets and their own keys' alerts, never every key alert in the workspace
// nor a per-key default's, whose limit is the org's money, so their own are
// not crowded out of a bounded scan by alerts they may never see.

import type { SpendAlert, SpendAlertPrefilter, SpendAlertPrefilterClause, SpendScope } from '@tokedex/ports';
import {
  defaultAlertRecipients,
  principalUserId,
  requirementAllows,
  scopeFilterFor,
  withBaseline,
  type AuthzResource,
  type BudgetAlertRecipient,
  type BudgetTarget,
  type ControlPrincipal,
  type GrantStatement,
  type ScopeFilter,
  type UserRecord,
} from '../contract/index.js';
import { userGrants } from '../principal-grants.js';
import type { AccessModel } from '../snapshot-builder.js';
import { budgetResource, redactMoney, type WorkspacesState } from '../workspaces/index.js';
import { ORG_SCOPE, targetScope } from '../../limits/budget-evaluation.js';

/** Whoever an alert is shown to: a principal reading the inbox, or a person an email goes to. */
export type AlertReader =
  | { readonly kind: 'master' }
  | { readonly kind: 'management_key'; readonly userId: string | null; readonly grants: readonly GrantStatement[] }
  | { readonly kind: 'user'; readonly userId: string; readonly grants: readonly GrantStatement[] };

/** The reader that holds every permission everywhere: what a Slack channel or an external address is sent, links included. */
export const ORG_READER: AlertReader = { kind: 'master' };

export function readerOf(principal: ControlPrincipal): AlertReader {
  switch (principal.kind) {
    case 'master':
      return ORG_READER;
    case 'management_key':
      return { kind: 'management_key', userId: principal.owner.userId, grants: principal.grants };
    case 'user':
      return { kind: 'user', userId: principal.userId, grants: principal.grants };
  }
}

/** A person as an email recipient, with what their roles grant now; undefined unless they are active. */
export function readerOfUser(user: UserRecord, model: Pick<AccessModel, 'identity' | 'snapshot'>, now: number): AlertReader | undefined {
  if (user.status !== 'active') return undefined;
  return { kind: 'user', userId: user.id, grants: userGrants(user, model, now) };
}

/**
 * Whose read state a principal reads and writes: a person's (their sessions
 * and personal access tokens share it), a service key's own, or the one the
 * master key shares across its sessions.
 */
export function readerIdOf(principal: ControlPrincipal): string {
  switch (principal.kind) {
    case 'master':
      return 'master';
    case 'management_key':
      return `key:${principal.keyId}`;
    case 'user':
      return principal.userId;
  }
}

/** As the gate judges it (`principalAllows`): the master key holds everything. */
export function readerCan(reader: AlertReader, permission: string, resource: AuthzResource): boolean {
  if (reader.kind === 'master') return true;
  return requirementAllows(permission, { grants: reader.grants, resource, principalUserId: reader.userId, unrestricted: false });
}

/**
 * The affected key as its access record placed it when the alert was raised
 * (null fields for a key with no record), or the person a person's budget
 * binds, in its workspace or across the organisation.
 */
function keyResourceOf(subject: SpendAlert['subject']): AuthzResource {
  return { workspaceId: subject.workspaceId, userId: subject.keyOwnerUserId };
}

/** What the affected scope is authorized as (`scopeResource`, from the subject). */
function scopeResourceOf(alert: Pick<SpendAlert, 'scope' | 'subject'>): AuthzResource {
  switch (alert.scope.kind) {
    case 'key':
    case 'member':
      return keyResourceOf(alert.subject);
    case 'workspace':
      return { workspaceId: alert.scope.id };
    case 'user':
      return { userId: alert.scope.id };
    case 'model':
      return alert.subject.budgetWorkspaceId === null ? {} : { workspaceId: alert.subject.budgetWorkspaceId };
    case 'org':
      return {};
  }
}

/** The scope a budget's limit is shown as (`limitScopeOf`): its own counter's, or the org's for a default. */
function limitScopeOfTarget(target: BudgetTarget): SpendScope {
  return targetScope(target) ?? ORG_SCOPE;
}

/** Whether `reader` sees this alert; exactly what `GET /budgets` and the members route let them see of it. */
export function alertVisible(reader: AlertReader, alert: Pick<SpendAlert, 'scope' | 'subject'>, model: Pick<AccessModel, 'snapshot'>, now: number): boolean {
  if (reader.kind === 'master') return true;
  const target = alert.subject.target as unknown as BudgetTarget;
  // `budgetReadResource`: a key's own budget is read as the key by a reader
  // of its spend, and a person's as the person; anyone else reads a person's
  // as the install.
  const subject = target.kind === 'key' || target.kind === 'user' ? keyResourceOf(alert.subject) : undefined;
  const readAs = subject !== undefined && readerCan(reader, 'spend.read', subject) ? subject : target.kind === 'user' ? {} : budgetResource(target);
  if (!readerCan(reader, 'budgets.read', readAs)) return false;
  const vs = model.snapshot.workspaces;
  if (redactMoney(reader, limitScopeOfTarget(target), vs, now).mode !== 'raw') return false;
  if (redactMoney(reader, alert.scope, vs, now).mode !== 'raw') return false;
  if (alert.subject.appliesVia === 'default' && !readerCan(reader, 'spend.read', scopeResourceOf(alert))) return false;
  return true;
}

/**
 * Whether an alert is told to `reader`, shown unread and in the badge, by
 * who its budget tells (`alertRecipients`): `admins`, whoever may change the
 * budget (`budgets.manage` over its `budgetResource`, the master key
 * included), and `person`, the person it was raised about (the key's holder,
 * or the person a person's budget binds), through their own sessions and
 * tokens. Anyone else who may see it finds it already read. It is judged as
 * the budget is now, so a changed choice changes what is unread at once; a
 * removed budget's alerts tell whom a new one on its target would.
 */
export function alertToldTo(reader: AlertReader, alert: Pick<SpendAlert, 'subject'>, recipients: readonly BudgetAlertRecipient[]): boolean {
  if (recipients.includes('admins') && readerCan(reader, 'budgets.manage', budgetResource(alert.subject.target as unknown as BudgetTarget))) return true;
  return recipients.includes('person') && reader.kind === 'user' && alert.subject.keyOwnerUserId !== null && reader.userId === alert.subject.keyOwnerUserId;
}

/** Who each alert's budget tells (`alertToldTo`), from the budgets as they are now. */
export function alertRecipientsIn(model: Pick<AccessModel, 'limitsRecords'>): (alert: Pick<SpendAlert, 'budgetId' | 'subject'>) => readonly BudgetAlertRecipient[] {
  const byBudget = new Map(model.limitsRecords.budgets.map((budget) => [budget.budgetId as string, budget.alertRecipients]));
  return (alert) => byBudget.get(alert.budgetId) ?? defaultAlertRecipients(alert.subject.target as unknown as BudgetTarget);
}

/** Undefined: no restriction. Null: an intersection that admits nothing. */
type Dimension = readonly string[] | undefined;

function intersect(left: Dimension, right: Dimension): Dimension | null {
  if (left === undefined) return right;
  if (right === undefined) return left;
  const common = left.filter((id) => right.includes(id));
  return common.length === 0 ? null : common;
}

function union(dimensions: readonly Dimension[]): Dimension {
  if (dimensions.some((dimension) => dimension === undefined)) return undefined;
  return [...new Set(dimensions.flatMap((dimension) => dimension ?? []))];
}

/** Most clauses a prefilter hands the store; past it the clauses are merged into a coarser superset. */
const MAX_CLAUSES = 64;

/**
 * A superset of the alerts `reader` may see, as the store can filter it;
 * undefined when every alert's budget is one they may read. A workspace's own
 * budget, and a model's within it, is admitted by `budgets.read` over the
 * workspace, where the reader sees its money; a per-key default confined to one by `budgets.read` over the
 * workspace and `spend.read` over its member, and only for a reader who sees
 * the org's money, which a default's limit is shown as; a key's own budget by
 * `budgets.read` and `spend.read` together over the key. Org-wide budgets are
 * read as the install, which no scoped grant reaches. Rows a reader could
 * never see for their money are left to the store, so they never crowd the
 * ones they can out of a bounded scan.
 */
export function alertPrefilter(reader: AlertReader, vs: WorkspacesState, now: number): SpendAlertPrefilter | undefined {
  if (reader.kind === 'master') return undefined;
  const grants = withBaseline(reader.grants);
  const budgets = scopeFilterFor(grants, 'budgets.read', reader.userId);
  if (budgets.kind === 'all') return undefined;
  if (budgets.kind === 'none') return [];
  const spend = scopeFilterFor(grants, 'spend.read', reader.userId);
  const spendFilters: readonly ScopeFilter[] = spend.kind === 'all' ? [{}] : spend.kind === 'none' ? [] : spend.filters;
  const rawMoney = (scope: SpendScope): boolean => redactMoney(reader, scope, vs, now).mode === 'raw';
  const defaults = rawMoney(ORG_SCOPE);
  const byWorkspace: Dimension[] = [];
  const byDefault: { readonly budgetWorkspaceIds: Dimension; readonly workspaceIds: Dimension; readonly userIds: Dimension }[] = [];
  const byKey: { readonly workspaceIds: Dimension; readonly userIds: Dimension }[] = [];
  for (const filter of budgets.filters) {
    for (const reach of spendFilters) {
      const workspaceIds = intersect(filter.workspaceIds, reach.workspaceIds);
      const userIds = intersect(filter.userIds, reach.userIds);
      if (workspaceIds !== null && userIds !== null) byKey.push({ workspaceIds, userIds });
    }
    // A resource with no user covers no filter that names users.
    if (filter.userIds !== undefined || filter.workspaceIds === undefined) continue;
    const seen = filter.workspaceIds.filter((id) => rawMoney({ kind: 'workspace', id }));
    if (seen.length > 0) byWorkspace.push(seen);
    if (!defaults) continue;
    for (const reach of spendFilters) byDefault.push({ budgetWorkspaceIds: filter.workspaceIds, workspaceIds: reach.workspaceIds, userIds: reach.userIds });
  }
  // A model's budget within a workspace is read as that workspace, its money seen exactly where the workspace's is.
  const workspaceClause = (budgetWorkspaceIds: Dimension): SpendAlertPrefilterClause => ({ targetKinds: ['workspace', 'model'], budgetWorkspaceIds: budgetWorkspaceIds ?? [] });
  // A person's budget is read as its person exactly as a key's is read as its key and holder.
  const memberClause = (kind: 'each' | 'key', workspaceIds: Dimension, userIds: Dimension, budgetWorkspaceIds?: Dimension): SpendAlertPrefilterClause => ({
    targetKinds: kind === 'key' ? ['key', 'user'] : [kind],
    ...(budgetWorkspaceIds === undefined ? {} : { budgetWorkspaceIds }),
    ...(workspaceIds === undefined ? {} : { workspaceIds }),
    ...(userIds === undefined ? {} : { keyOwnerUserIds: userIds }),
  });
  const clauses: SpendAlertPrefilterClause[] = [
    ...byWorkspace.map(workspaceClause),
    ...byDefault.map((entry) => memberClause('each', entry.workspaceIds, entry.userIds, entry.budgetWorkspaceIds)),
    ...byKey.map((entry) => memberClause('key', entry.workspaceIds, entry.userIds)),
  ];
  const distinct = [...new Map(clauses.map((clause) => [JSON.stringify(clause), clause])).values()];
  if (distinct.length <= MAX_CLAUSES) return distinct;
  // Many workspaces, many statements: one clause per kind, each the union of its parts.
  return [
    ...(byWorkspace.length === 0 ? [] : [workspaceClause(union(byWorkspace))]),
    ...(byDefault.length === 0
      ? []
      : [memberClause('each', union(byDefault.map((entry) => entry.workspaceIds)), union(byDefault.map((entry) => entry.userIds)), union(byDefault.map((entry) => entry.budgetWorkspaceIds)))]),
    ...(byKey.length === 0 ? [] : [memberClause('key', union(byKey.map((entry) => entry.workspaceIds)), union(byKey.map((entry) => entry.userIds)))]),
  ];
}
