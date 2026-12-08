// The workspaces roles and what each confers.
//
// Org roles are install-scoped role assignments; workspace roles are the same
// assignments scoped to one workspace. `grantsFor` is the only producer of a
// person's grants: it reads which roles they hold from their assignments
// alone, and reads the workspaces state only for what a role reaches (whether
// the organisation lets workspace admins bind identity-provider groups, and
// whether a workspace lets developers mint their own keys).

import {
  PENDING_PRINCIPAL_ID,
  PERMISSION_REGISTRY,
  PRINCIPAL_CAPS,
  canonicalGrants,
  isAdminGrade,
  liveAssignments,
  liveAssignmentsOf,
  type AuthzResource,
  type EntityId,
  type GrantScope,
  type GrantStatement,
  type RoleAssignment,
  type RoleAssignmentIntent,
  type RoleScope,
  type RoleSpec,
  type SelfServeDecision,
  type UserId,
  type UserRecord,
} from '../contract/index.js';
import { workspaceRoleName, type WorkspaceRoleName } from './model.js';
import { isOrgAdministrator, keyAccessFrom, openWorkspace, orgRoleOf, type WorkspacesState } from './state.js';

export const WORKSPACE_ROLES: readonly RoleSpec[] = [
  { id: 'owner', label: 'Owner', description: 'Everything, including sign-in settings and ownership.', scopeKinds: ['install'], rank: 100 },
  { id: 'admin', label: 'Admin', description: 'Everything except sign-in settings; admin of every workspace.', scopeKinds: ['install'], rank: 90 },
  { id: 'viewer', label: 'Viewer', description: 'Reads every workspace, key, budget and report, and the audit log; spends nothing without a workspace role.', scopeKinds: ['install'], rank: 30 },
  { id: 'member', label: 'Member', description: 'Signs in; everything else, the playground included, comes from workspace roles.', scopeKinds: ['install'], rank: 10 },
  { id: 'workspace_admin', label: 'Workspace admin', description: 'People, budgets on people and models, keys, automation and local rules of one workspace.', scopeKinds: ['workspace'], rank: 60 },
  { id: 'workspace_developer', label: 'Developer', description: 'Their own keys in one workspace, within its policy.', scopeKinds: ['workspace'], rank: 20 },
  { id: 'workspace_viewer', label: 'Workspace viewer', description: 'Read-only: keys, usage, spend and policy.', scopeKinds: ['workspace'], rank: 15 },
];

/** Bootstrap, break-glass eligibility and the last-admin rule turn on this role. Install-scoped. */
export const SUPER_ROLE = 'owner';

/** Every role id: what the grant-shaped check reads a role reference by. */
export const ROLE_IDS: readonly string[] = WORKSPACE_ROLES.map((role) => role.id);

const EVERY_PERMISSION: readonly string[] = [...PERMISSION_REGISTRY.permissions.keys()];

/** Sign-in settings and signing everyone out are the owner's alone. */
const OWNER_ONLY: readonly string[] = ['identity.manage'];

const ORG_VIEWER_PERMISSIONS: readonly string[] = [
  'status.read', 'catalogue.read', 'workspaces.read', 'inference_keys.read', 'management_keys.read', 'usage.read', 'spend.read', 'budgets.read', 'audit.read', 'users.read', 'pricing.read',
];

const WORKSPACE_ADMIN_PERMISSIONS: readonly string[] = [
  'workspaces.read', 'workspace_rules.manage', 'users.read', 'users.manage', 'invites.create', 'inference_keys.read', 'inference_keys.manage',
  // `budgets.manage` here reaches only a person's or a model's budget within the
  // workspace (`authorizeBudgetWrite`): its own budgets and per-key defaults are its rules'.
  'management_keys.read', 'management_keys.manage', 'usage.read', 'spend.read', 'budgets.read', 'budgets.manage', 'audit.read',
];

const WORKSPACE_VIEWER_PERMISSIONS: readonly string[] = ['workspaces.read', 'inference_keys.read', 'usage.read', 'spend.read', 'budgets.read', 'audit.read'];

/**
 * A person's own access tokens: never admin-grade, since they are confined to
 * `self`. An org role confers them, not a workspace role, so a workspace admin
 * (who holds no one else's `self`) can still hand out every workspace role.
 */
const OWN_TOKENS: GrantStatement = { permissions: ['management_keys.read', 'management_keys.manage'], scope: { self: true } };

/**
 * Short-lived keys of one's own, made in a workspace and held to its policy
 * and the daily playground allowance. Every org role confers the permission,
 * and so do the workspace roles that use keys; a workspace viewer's does not.
 * The key itself also needs a role that may hold keys in that workspace
 * (`keyAccess`), so an org Viewer or Member with no workspace role there is
 * refused one.
 */
const PLAYGROUND: GrantStatement = { permissions: ['playground.use'], scope: {} };

function inWorkspace(workspaceId: string, extra: Omit<GrantScope, 'workspaceIds'> = {}): GrantScope {
  return { workspaceIds: [workspaceId], ...extra };
}

/** What one workspace role confers in one open workspace. */
function workspaceGrants(role: WorkspaceRoleName, workspaceId: string, vs: WorkspacesState): readonly GrantStatement[] {
  switch (role) {
    case 'admin': {
      const grants: GrantStatement[] = [{ permissions: WORKSPACE_ADMIN_PERMISSIONS, scope: inWorkspace(workspaceId) }, PLAYGROUND];
      // The organisation may keep identity-provider bindings to itself.
      if (!vs.org.lockIdpBindings) grants.push({ permissions: ['idp_bindings.manage', 'idp_bindings.stage'], scope: inWorkspace(workspaceId) });
      return grants;
    }
    case 'developer': {
      return [
        { permissions: ['workspaces.read', 'budgets.read'], scope: inWorkspace(workspaceId) },
        // A developer reads and mints keys of their own; the workspace's policy holds what each key may be.
        { permissions: ['inference_keys.read', 'inference_keys.manage', 'usage.read', 'spend.read'], scope: inWorkspace(workspaceId, { self: true }) },
        PLAYGROUND,
      ];
    }
    case 'viewer':
      return [{ permissions: WORKSPACE_VIEWER_PERMISSIONS, scope: inWorkspace(workspaceId) }];
  }
}

function orgGrants(assignment: RoleAssignment): readonly GrantStatement[] {
  switch (assignment.role) {
    case 'owner':
      return [{ permissions: EVERY_PERMISSION, scope: {} }];
    case 'admin':
      return [{ permissions: EVERY_PERMISSION.filter((name) => !OWNER_ONLY.includes(name)), scope: {} }];
    case 'viewer':
      return [{ permissions: ORG_VIEWER_PERMISSIONS, scope: {} }, PLAYGROUND, OWN_TOKENS];
    case 'member':
      return [PLAYGROUND, OWN_TOKENS];
    default:
      return [];
  }
}

/**
 * The ONLY producer of a user's grants. `[]` unless the user is active;
 * expired assignments grant nothing. Which role a user holds comes from
 * `assignments` alone: `vs` is read only for where a role reaches, never to
 * decide that a user holds a role. The act-on-user subset check calls it
 * with the user as if active, so enabling a disabled admin needs admin
 * authority.
 */
export function grantsFor(user: UserRecord, assignments: readonly RoleAssignment[], vs: WorkspacesState, now: number): readonly GrantStatement[] {
  if (user.status !== 'active') return [];
  const grants: GrantStatement[] = [];
  for (const assignment of liveAssignments(assignments.filter((candidate) => candidate.userId === user.id), now)) {
    if (Object.keys(assignment.scope).length === 0) {
      grants.push(...orgGrants(assignment));
      continue;
    }
    const role = workspaceRoleName(assignment.role);
    const workspaceId = assignment.scope.workspaceId;
    // A role in an archived or unknown workspace reaches nothing.
    if (role === undefined || workspaceId === undefined || openWorkspace(vs, workspaceId) === undefined) continue;
    grants.push(...workspaceGrants(role, workspaceId, vs));
  }
  return canonicalGrants(grants);
}

/**
 * Who a scoped `users.*` grant reaches: the people holding a role in one of
 * its workspaces that is live at `now`. An org role is nobody's workspace, so
 * a workspace admin never reads the org's administrators unless they also
 * hold a role there.
 */
export function userInScope(user: UserRecord, scope: GrantScope, vs: WorkspacesState, now: number): boolean {
  // An unbound `self` names no principal, so it reaches nobody.
  if (scope.self === true) return false;
  if (scope.userIds !== undefined && !scope.userIds.includes(user.id)) return false;
  if (scope.workspaceIds === undefined) return true;
  const workspaces = scope.workspaceIds;
  return liveAssignmentsOf(vs, user.id, now).some((assignment) => assignment.scope.workspaceId !== undefined && workspaces.includes(assignment.scope.workspaceId));
}

/**
 * Whether someone works in a workspace now: a live role there, or an org
 * Owner or Admin role, which reaches every workspace. The directory's
 * workspace filter lists these people.
 */
export function worksInWorkspace(user: UserRecord, workspaceId: string, vs: WorkspacesState, now: number): boolean {
  const live = liveAssignmentsOf(vs, user.id, now);
  return isOrgAdministrator(orgRoleOf(live)) || live.some((assignment) => assignment.scope.workspaceId === workspaceId);
}

export function roleScopeResource(scope: RoleScope): AuthzResource {
  return scope.workspaceId === undefined ? {} : { workspaceId: scope.workspaceId };
}

/** A developer holds at most this many keys of their own; org administrators the foundation's cap. */
export const DEVELOPER_MAX_KEYS = 25;

/**
 * Whether a person mints their own keys at all: anyone whose role in an open
 * workspace lets them hold keys there does. What a key may be is the
 * workspace's policy, which `validateKeyWrite` applies to each key.
 * A workspace admin anywhere is held to the foundation's cap, whatever they
 * also develop in; only someone whose sole way to hold keys is a developer
 * role is held to `DEVELOPER_MAX_KEYS`.
 */
export function canSelfServeKey(user: UserRecord, assignments: readonly RoleAssignment[], now: number): SelfServeDecision {
  if (user.status !== 'active') return { mode: 'none', reason: 'the account is not active' };
  const live = liveAssignments(assignments.filter((assignment) => assignment.userId === user.id), now);
  if (isOrgAdministrator(orgRoleOf(live))) return { mode: 'direct', policy: { maxKeys: PRINCIPAL_CAPS.inferenceKeysPerUser } };
  const workspaces = [...new Set(live.map((assignment) => assignment.scope.workspaceId).filter((id): id is string => id !== undefined))];
  const access = workspaces.map((workspaceId) => ({ workspaceId, access: keyAccessFrom(live, workspaceId, now) }));
  if (access.some((entry) => entry.access.allowed && entry.access.via === 'workspace_admin')) return { mode: 'direct', policy: { maxKeys: PRINCIPAL_CAPS.inferenceKeysPerUser } };
  if (access.some((entry) => entry.access.allowed)) return { mode: 'direct', policy: { maxKeys: DEVELOPER_MAX_KEYS } };
  return { mode: 'none', reason: 'nothing here lets this account hold keys of its own; ask an admin' };
}

// ── Derived facts ────────────────────────────────────────────────────────────

const PENDING_ASSIGNMENT_ID: EntityId<'rol'> = 'rol_pending';

/**
 * An active stand-in for a user who does not exist yet (an invitee) or is
 * evaluated as if active (enable). Its id is `PENDING_PRINCIPAL_ID` unless a
 * real one is given.
 */
export function syntheticActiveUser(now: number, overrides: { readonly id?: UserId } = {}): UserRecord {
  return {
    id: overrides.id ?? PENDING_PRINCIPAL_ID,
    email: '',
    emailVerified: false,
    displayName: '',
    status: 'active',
    statusChangedAt: null,
    statusChangedBy: null,
    breakGlass: false,
    authEpoch: 0,
    via: 'invite',
    createdAt: now,
    createdBy: { kind: 'system', id: null },
  };
}

/**
 * What a set of role intents confers on a user (an invitee, a proposed
 * assignment set). Invite create, regenerate and accept all judge the subset
 * rule over this, so they cannot disagree.
 */
export function grantsForIntents(user: UserRecord, intents: readonly RoleAssignmentIntent[], vs: WorkspacesState, now: number): readonly GrantStatement[] {
  const assignments: RoleAssignment[] = intents.map((intent) => ({
    id: PENDING_ASSIGNMENT_ID,
    userId: user.id,
    role: intent.role,
    scope: intent.scope,
    source: 'manual',
    providerId: null,
    expiresAt: intent.expiresAt ?? null,
    createdAt: now,
    createdBy: { kind: 'system', id: null },
  }));
  return grantsFor({ ...user, status: 'active' }, assignments, vs, now);
}

/**
 * Admin-grade is derived, never declared: role intents are admin-grade when
 * what they confer holds an admin-grade permission. This drives step-up,
 * email-bound invites and their 24 h bound.
 */
export function assignmentsAreAdminGrade(intents: readonly RoleAssignmentIntent[], vs: WorkspacesState, now: number): boolean {
  return isAdminGrade(grantsForIntents(syntheticActiveUser(now), intents, vs, now));
}
