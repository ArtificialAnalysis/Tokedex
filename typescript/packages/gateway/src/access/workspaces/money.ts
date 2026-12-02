// Money: who sees which amounts, and who may set which budget.
//
// Everyone who holds a role in a workspace sees its cost, a viewer included;
// a member sees no amount for a scope outside their reach. Budgets stack
// org → workspace → person → key, and a model's budget binds every request
// naming that model beside them: the org and workspace budgets and the
// per-key defaults are policy, written only by the reviewed policy routes, so
// the generic budgets route refuses them; a single key's budget, and a
// person's or a model's across the organisation, are an org administrator's
// to set there, and a person's or a model's within one workspace also that
// workspace's admin's. A stored key's budget is read by whoever may read that
// key's spend and holds `budgets.read` over it, a config virtual key's only
// install-wide, a person's by whoever may read that person's spend where it
// binds (`budgetReadResource`), and a model's as the workspace it binds, or
// the install.

import {
  AccessApiError,
  MAX_BUDGET_LIMIT_NANO_USD,
  RAW_MONEY,
  liveAssignmentsOf,
  memberOfScopeId,
  modelOfScopeId,
  principalAllows,
  type AuthzResource,
  type BudgetTarget,
  type ControlPrincipal,
  type MoneyReader,
  type MoneyView,
  type SpendScope,
} from '../contract/index.js';
import { orgRoleOf, workspaceRolesOf, type WorkspacesState } from './state.js';

/** How a usage report names a workspace: `disabled` for a paused or archived one. */
export interface AttributionName {
  readonly name: string;
  readonly state: 'active' | 'disabled';
}

const HIDDEN: MoneyView = { mode: 'hidden' };

/**
 * How a person sees money for one scope. Anyone with an org role other than
 * member sees cost everywhere; a member sees a workspace's cost, and a
 * model's in it, when they hold any role in it, and a key's or a person's
 * when they hold a role in any workspace (the spend reader has already
 * dropped the keys outside their reach). The organisation's total, and a
 * model's across it, are not a member's to read.
 */
export function redactMoney(reader: MoneyReader, scope: SpendScope, vs: WorkspacesState, now: number): MoneyView {
  if (reader.kind !== 'user') return RAW_MONEY;
  const live = liveAssignmentsOf(vs, reader.userId, now);
  const orgRole = orgRoleOf(live);
  if (orgRole !== null && orgRole !== 'member') return RAW_MONEY;
  const roles = workspaceRolesOf(live);
  switch (scope.kind) {
    case 'workspace':
      return roles.has(scope.id) ? RAW_MONEY : HIDDEN;
    case 'member': {
      const workspaceId = memberOfScopeId(scope.id)?.workspaceId;
      return workspaceId !== undefined && roles.has(workspaceId) ? RAW_MONEY : HIDDEN;
    }
    case 'model': {
      const workspaceId = modelOfScopeId(scope.id)?.workspaceId;
      return workspaceId !== undefined && workspaceId !== null && roles.has(workspaceId) ? RAW_MONEY : HIDDEN;
    }
    case 'org':
      return HIDDEN;
    case 'key':
    case 'user':
      return roles.size > 0 ? RAW_MONEY : HIDDEN;
  }
}

/**
 * The name usage reports show for a workspace id, read when the report is
 * read so a rename shows at once. Undefined for an id with no workspace,
 * which reports show as deleted. Users and keys are the foundation's to name.
 */
export function describeAttributionId(id: string, vs: WorkspacesState): AttributionName | undefined {
  const workspace = vs.workspaces.get(id);
  return workspace === undefined ? undefined : { name: workspace.name, state: workspace.status === 'active' ? 'active' : 'disabled' };
}

/**
 * What a budget is written as (and read as, unless `budgetReadResource` says
 * otherwise): the workspace it binds; an org-wide one, a single key's, or a
 * person's or a model's across the organisation, the install.
 */
export function budgetResource(target: BudgetTarget): AuthzResource {
  const workspaceId = target.kind === 'workspace' ? target.id : target.kind === 'each' || target.kind === 'user' || target.kind === 'model' ? target.within?.id : undefined;
  return workspaceId === undefined ? {} : { workspaceId };
}

/** The person a person's budget binds, where it binds them: in its workspace, or across the organisation. */
export function personResource(target: Extract<BudgetTarget, { readonly kind: 'user' }>): AuthzResource {
  return { workspaceId: target.within?.id ?? null, userId: target.id };
}

/**
 * What a budget is read as. A key's own budget is read as the key (`key`, its
 * record's `keyResource`) by a reader who may read that key's spend, since
 * its progress is the key's own counter: a developer's workspace-wide
 * `budgets.read`, held for the workspace's own budgets, never reaches a
 * colleague's key or a workspace's. Every other budget is read as it is
 * written, and so is a key's with no access record (a config virtual key's,
 * which only install-wide readers see, or a purged key's): `key` undefined.
 */
export function budgetReadResource(target: BudgetTarget, key: AuthzResource | undefined, reader: ControlPrincipal): AuthzResource {
  // A person's, like a key's, is read as its subject by a reader of that
  // person's spend there, so a developer sees their own and no colleague's;
  // anyone else reads it as the install.
  if (target.kind === 'user') return principalAllows(reader, 'spend.read', personResource(target)) ? personResource(target) : {};
  return target.kind === 'key' && key !== undefined && principalAllows(reader, 'spend.read', key) ? key : budgetResource(target);
}

/**
 * A budget write, after the gate's `budgets.manage` check: answers the most
 * the actor may set on this target (null = no ceiling), and the foundation
 * refuses a limit above it and a delete (∞) whenever a ceiling applies.
 *
 * Policy budgets (the org's, a workspace's and the per-key defaults) are
 * written only by the policy routes, which stage them with `policy` authority
 * (`tx.budgets.put(draft, { policy: true })`); any other write to one is
 * refused. A single key's budget is written as the install
 * (`budgetResource`, though read as the key: `budgetReadResource`), so only
 * an install-wide `budgets.manage` (an org owner or admin, or an org admin
 * key) reaches here for one: the organisation that writes the policy, held
 * to no ceiling but its own. A workspace admin holds `budgets.manage` over
 * their workspace alone, which reaches no key's budget and, past the gate,
 * only a person's or a model's budget within that workspace.
 */
export function authorizeBudgetWrite(actor: ControlPrincipal, target: BudgetTarget, authority: 'actor' | 'policy'): number | null {
  // A person's or a model's budget, like a key's, is not policy: whoever the
  // gate let write it (the install for one across the organisation, the
  // workspace for one within it) sets it with no ceiling. It binds only that
  // person or model, and the defaults it could replace bind keys, never
  // people or models.
  if (target.kind === 'key' || target.kind === 'user' || target.kind === 'model') return null;
  if (authority === 'policy') {
    // A workspace's admin writes its per-key default through its rules, which
    // may only lower it. Held to a ceiling, their default binds beside the
    // org's instead of replacing it, so a workspace can tighten what its keys
    // get and never loosen it; only the org's authority replaces the org's
    // default for a workspace. The route bounds the amount; the ceiling marks
    // the write as a delegate's (and a delete of it as a lift).
    const org = principalAllows(actor, 'workspaces.manage', {});
    return org ? null : MAX_BUDGET_LIMIT_NANO_USD;
  }
  throw new AccessApiError('managed_by_workspace_policy', 'org and workspace budgets and per-key defaults are policy: set them with PUT /control/v1/policy, a workspace guardrail or its rules, where every reduction is reviewed');
}
