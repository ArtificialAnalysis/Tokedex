// Sign-in, invites and offboarding, as the workspaces model reads them.
//
// Group mapping has two sources, both evaluated here and both written by the
// foundation as one provider's assignments: the org roles the providers file
// maps (`roleMapping.orgRoles`), and the workspace roles each
// workspace binds to a `(providerId, group)`. So the foundation's sync, which
// replaces exactly what one provider granted, also removes a workspace role
// the moment its group no longer maps, and a same-named group from another
// provider grants nothing.

import type { WorkspaceRecord } from './model.js';
import { GatewayError } from '@tokedex/engine';
import {
  AccessApiError,
  isRecord,
  isoOrNull,
  principalAllows,
  type AccessKeyRecord,
  type ClaimMappingResult,
  type ControlPrincipal,
  type InviteTarget,
  type InviteTargetOption,
  type KeyOwner,
  type MappingTrace,
  type NormalizedClaims,
  type OffboardingPlan,
  type OffboardingRole,
  type ParsedInviteTarget,
  type RoleAssignmentIntent,
  type UserRecord,
} from '../contract/index.js';
import {
  ORG_ROLE_NAMES,
  ORG_ROLE_RANK,
  WORKSPACE_ROLE_IDS,
  WORKSPACE_ROLE_NAMES,
  WORKSPACE_ROLE_RANK,
  isOrgRole,
  parseRoleName,
  workspaceRoleName,
  type OrgRoleName,
  type WorkspaceRoleName,
} from './model.js';
import { WORKSPACE_ROLES } from './roles.js';
import { openWorkspace, type WorkspacesState } from './state.js';

/** A provider's `roleMapping.orgRoles`: the groups that map to each org role. */
export type OrgRoleMapping = Readonly<Partial<Record<OrgRoleName, readonly string[]>>>;

const MAX_GROUPS_PER_ROLE = 100;

/** `roleMapping.orgRoles` in the providers file: `{ owner?, admin?, viewer?, member? }`, each a list of groups. */
export function parseOrgRoleMapping(raw: unknown, path: string): OrgRoleMapping {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) throw new GatewayError('Configuration', `${path} is { ${ORG_ROLE_NAMES.join('?, ')}?: [group, …] }`);
  const parsed: Partial<Record<OrgRoleName, string[]>> = {};
  for (const [role, groups] of Object.entries(raw)) {
    if (!isOrgRole(role)) throw new GatewayError('Configuration', `${path}.${role} is not an org role; workspace roles are bound on each workspace`);
    if (!Array.isArray(groups) || groups.length > MAX_GROUPS_PER_ROLE || groups.some((group) => typeof group !== 'string' || group.length === 0 || group.length > 256)) {
      throw new GatewayError('Configuration', `${path}.${role} is a list of at most ${MAX_GROUPS_PER_ROLE} group names or ids`);
    }
    parsed[role] = [...new Set(groups as string[])];
  }
  return parsed;
}

/**
 * What a sign-in maps to: the highest org role a group maps to, and the
 * highest workspace role this provider's groups are bound to in each open
 * workspace. Someone who matches only workspace bindings is an org member.
 * Someone who matches nothing is refused (`sso_no_role`), and a linked person
 * who no longer matches loses what this provider gave them.
 */
/** The workspaces bindings are read from: the state's, or a document's before it is written. */
export type BindingWorkspaces = ReadonlyMap<string, Pick<WorkspaceRecord, 'name' | 'status' | 'idpBindings'>>;

export function mapIdentityClaims(claims: Pick<NormalizedClaims, 'providerId' | 'groups'>, orgRoles: OrgRoleMapping, workspaces: BindingWorkspaces): ClaimMappingResult {
  const groups = new Set(claims.groups ?? []);
  const explain: MappingTrace[] = [];
  let orgRole: OrgRoleName | null = null;
  for (const role of ORG_ROLE_NAMES) {
    for (const group of orgRoles[role] ?? []) {
      const matched = groups.has(group);
      explain.push({ rule: `${group} → org ${role}`, matched, detail: '' });
      if (matched && (orgRole === null || ORG_ROLE_RANK[role] > ORG_ROLE_RANK[orgRole])) orgRole = role;
    }
  }
  const byWorkspace = new Map<string, WorkspaceRoleName>();
  for (const [workspaceId, workspace] of workspaces) {
    if (workspace.status === 'archived') continue;
    for (const binding of workspace.idpBindings) {
      // Keyed by provider: a same-named group from another provider is someone else's group.
      if (binding.providerId !== claims.providerId) continue;
      const matched = groups.has(binding.group);
      explain.push({ rule: `${binding.group} → ${binding.role} of ${workspace.name}`, matched, detail: workspaceId });
      if (!matched) continue;
      const held = byWorkspace.get(workspaceId);
      if (held === undefined || WORKSPACE_ROLE_RANK[binding.role] > WORKSPACE_ROLE_RANK[held]) byWorkspace.set(workspaceId, binding.role);
    }
  }
  if (orgRole === null && byWorkspace.size === 0) return { outcome: 'deny', reason: 'sso_no_role', explain };
  const assignments: RoleAssignmentIntent[] = [{ role: orgRole ?? 'member', scope: {} }];
  for (const [workspaceId, role] of [...byWorkspace].sort(([left], [right]) => (left < right ? -1 : 1))) {
    assignments.push({ role: WORKSPACE_ROLE_IDS[role], scope: { workspaceId } });
  }
  return { outcome: 'assign', assignments, explain };
}

/** Whether this provider's groups decide anyone's role: an org role is mapped to them, or an open workspace binds them. */
export function providerMapsGroups(providerId: string, orgRoles: OrgRoleMapping, vs: WorkspacesState): boolean {
  if (ORG_ROLE_NAMES.some((role) => (orgRoles[role]?.length ?? 0) > 0)) return true;
  for (const workspace of vs.workspaces.values()) {
    if (workspace.status !== 'archived' && workspace.idpBindings.some((binding) => binding.providerId === providerId)) return true;
  }
  return false;
}

// ── Invites ──────────────────────────────────────────────────────────────────

function canInviteInto(actor: ControlPrincipal, workspaceId: string): boolean {
  return principalAllows(actor, 'invites.create', { workspaceId });
}

function roleLabel(roleId: string): string {
  return WORKSPACE_ROLES.find((role) => role.id === roleId)?.label ?? roleId;
}

/** "Developer of Acme": a workspace role as an invite names it. */
function workspaceRoleLabel(role: WorkspaceRoleName, workspaceName: string): string {
  return `${role[0]!.toUpperCase()}${role.slice(1)} of ${workspaceName}`;
}

const WORKSPACE_TARGET_FIELDS = ['workspaceId', 'role', 'accessEndsAt'];

/**
 * An invite target is an org role (`{ role }`) or a role in one workspace
 * (`{ workspaceId, role, accessEndsAt? }`), where `accessEndsAt` is the
 * role's end: a contractor's last day. A workspace the actor cannot invite
 * into is answered as one that does not exist.
 */
export function parseInviteTarget(raw: InviteTarget, actor: ControlPrincipal, vs: WorkspacesState, now: number): ParsedInviteTarget {
  if (isRecord(raw) && Object.keys(raw).length === 1 && typeof raw['role'] === 'string' && (ORG_ROLE_NAMES as readonly string[]).includes(raw['role'])) {
    const role = raw['role'];
    return { assignments: [{ role, scope: {} }], resource: {}, label: roleLabel(role) };
  }
  if (!isRecord(raw) || typeof raw['workspaceId'] !== 'string' || Object.keys(raw).some((key) => !WORKSPACE_TARGET_FIELDS.includes(key))) {
    throw new AccessApiError('validation_failed', `an invite target is { role: ${ORG_ROLE_NAMES.join(' | ')} } or { workspaceId, role: admin | developer | viewer, accessEndsAt? }`, { param: 'target' });
  }
  const workspaceId = raw['workspaceId'];
  const workspace = openWorkspace(vs, workspaceId);
  if (workspace === undefined || !canInviteInto(actor, workspaceId)) throw new AccessApiError('not_found', 'not found', { param: 'target.workspaceId' });
  const role = parseRoleName(raw['role'], 'target.role');
  let expiresAt: number | null = null;
  if (raw['accessEndsAt'] !== undefined && raw['accessEndsAt'] !== null) {
    const ends = typeof raw['accessEndsAt'] === 'string' ? Date.parse(raw['accessEndsAt']) : NaN;
    if (!Number.isFinite(ends) || ends <= now) throw new AccessApiError('validation_failed', 'target.accessEndsAt is a future ISO-8601 time', { param: 'target.accessEndsAt' });
    expiresAt = ends;
  }
  const roleId = WORKSPACE_ROLE_IDS[role];
  return {
    assignments: [{ role: roleId, scope: { workspaceId }, expiresAt }],
    resource: { workspaceId },
    label: workspaceRoleLabel(role, workspace.name),
  };
}

export function inviteTargets(actor: ControlPrincipal, vs: WorkspacesState): readonly InviteTargetOption[] {
  const options: InviteTargetOption[] = ORG_ROLE_NAMES.map((role) => ({ target: { role }, label: roleLabel(role), description: WORKSPACE_ROLES.find((spec) => spec.id === role)?.description ?? '' }));
  for (const [workspaceId, workspace] of vs.workspaces) {
    if (workspace.status === 'archived' || !canInviteInto(actor, workspaceId)) continue;
    for (const role of WORKSPACE_ROLE_NAMES) {
      const roleId = WORKSPACE_ROLE_IDS[role];
      options.push({ target: { workspaceId, role }, label: workspaceRoleLabel(role, workspace.name), description: WORKSPACE_ROLES.find((spec) => spec.id === roleId)?.description ?? '' });
    }
  }
  return options;
}

// ── Offboarding ──────────────────────────────────────────────────────────────

/** A workspace key in one workspace: where a leaver's personal key may go, keeping its id and usage. */
export function validateTransferTarget(raw: unknown, vs: WorkspacesState): KeyOwner {
  const workspaceId = isRecord(raw) && raw['kind'] === 'service' && Object.keys(raw).every((key) => key === 'kind' || key === 'workspaceId' || key === 'userId') ? raw['workspaceId'] : undefined;
  if (typeof workspaceId !== 'string' || openWorkspace(vs, workspaceId) === undefined || (isRecord(raw) && raw['userId'] !== undefined && raw['userId'] !== null)) {
    throw new AccessApiError('validation_failed', 'transfer a personal key to { kind: "service", workspaceId } of an open workspace: a workspace key', { param: 'to' });
  }
  return { kind: 'service', userId: null, workspaceId };
}

/**
 * The workspaces part of the review: where each personal key may go (a
 * workspace key in the workspace it is in), which roles the person holds and
 * from where, and what becomes of the admin keys a workspace owns. One whose
 * current secret they hold (`heldSecrets`) stops with them, because an admin
 * key stands on whoever holds its secret, so it is rotated (the new secret
 * shown to whoever offboards them) or revoked; the rest keep working.
 */
export function offboardingPlan(
  user: UserRecord,
  keys: readonly AccessKeyRecord[],
  vs: WorkspacesState,
  heldSecrets: ReadonlySet<string>,
): Pick<OffboardingPlan, 'transferTargets' | 'roles' | 'notes'> {
  const personal = keys.filter((key) => key.type === 'inference' && key.owner.kind === 'personal' && key.owner.userId === user.id);
  const workspaceIds = [...new Set(personal.map((key) => key.owner.workspaceId).filter((id): id is string => id !== null && openWorkspace(vs, id) !== undefined))].sort();
  const transferTargets = workspaceIds.map((workspaceId) => ({
    owner: { kind: 'service' as const, userId: null, workspaceId },
    label: `Workspace key in ${vs.workspaces.get(workspaceId)?.name ?? workspaceId}`,
  }));
  const roles = (vs.assignments.get(user.id) ?? []).map((assignment): OffboardingRole => {
    const role = workspaceRoleName(assignment.role);
    const workspaceId = assignment.scope.workspaceId ?? null;
    return {
      role: role === undefined ? assignment.role : role,
      workspaceId,
      workspaceName: workspaceId === null ? null : vs.workspaces.get(workspaceId)?.name ?? null,
      source: assignment.source,
      providerId: assignment.providerId,
      expiresAt: isoOrNull(assignment.expiresAt),
    };
  }).sort((left, right) => `${left.workspaceId ?? ''}${left.role}` < `${right.workspaceId ?? ''}${right.role}` ? -1 : 1);
  const notes: string[] = [];
  for (const workspaceId of workspaceIds) {
    const count = personal.filter((key) => key.owner.workspaceId === workspaceId).length;
    notes.push(`${count} personal key${count === 1 ? '' : 's'} in ${vs.workspaces.get(workspaceId)?.name ?? workspaceId}`);
  }
  for (const entry of roles) {
    const from = entry.source === 'idp' ? `${entry.providerId ?? 'identity provider'} group` : entry.source;
    notes.push(entry.workspaceName === null ? `Org ${entry.role} (${from})` : `${entry.role[0]!.toUpperCase()}${entry.role.slice(1)} of ${entry.workspaceName} (${from})`);
  }
  const owned = keys.filter((key) => key.type === 'management' && key.owner.kind === 'service' && key.owner.workspaceId !== null && key.status !== 'revoked');
  for (const key of owned) {
    const where = vs.workspaces.get(key.owner.workspaceId!)?.name ?? key.owner.workspaceId;
    notes.push(heldSecrets.has(key.keyId)
      ? `Automation key ${key.name}, owned by ${where}: they hold its secret, so it stops when they leave; rotate it to keep it working, or revoke it`
      : `Automation key ${key.name}, owned by ${where}: they do not hold its secret, so it keeps working after they leave unless rotated or revoked here`);
  }
  return { transferTargets, roles, notes };
}
