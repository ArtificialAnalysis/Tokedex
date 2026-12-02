import type { PrincipalSummary, ProfileView } from '../../../src/user-management/shared-dto.js';

// The built-in roles in authority order. Workspace labels keep their scope
// visible when the account's highest assignment applies to one workspace.
const ACCOUNT_ROLES = [
  ['owner', 'Owner', false],
  ['admin', 'Admin', false],
  ['workspace_admin', 'Workspace admin', true],
  ['viewer', 'Viewer', false],
  ['workspace_developer', 'Workspace developer', true],
  ['workspace_viewer', 'Workspace viewer', true],
  ['member', 'Member', false],
] as const;

/** A short description of this account, drawn from its own active assignments. */
export function accountDetail(principal: Pick<PrincipalSummary, 'kind' | 'id'>, profile: ProfileView | null, now: number): string {
  if (principal.kind === 'master') return 'Full access';
  if (principal.kind === 'management_key') return 'Key access';
  if (profile?.kind !== 'user' || profile.user.id !== principal.id) return 'Account';

  const active = profile.user.assignments.filter((assignment) => assignment.expiresAt === null || Date.parse(assignment.expiresAt) > now);
  for (const [role, label, workspace] of ACCOUNT_ROLES) {
    if (active.some((assignment) => assignment.role === role && (
      workspace
        ? Object.keys(assignment.scope).length === 1 && Boolean(assignment.scope['workspaceId'])
        : Object.keys(assignment.scope).length === 0
    ))) return label;
  }
  return 'Account';
}
