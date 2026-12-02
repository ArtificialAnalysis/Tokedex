// Whether a principal's grants reach a person, drawn the way the workspaces
// model draws scopes (`userInScope`). The people routes authorize with it,
// and every other place that names a person (the observability directory)
// asks it too, so a name is never shown to a reader the person's own page
// would answer 404.

import { bindSelfScope, principalUserId, type AuthzResource, type ControlPrincipal, type UserRecord } from './contract/index.js';
import { userInScope, type WorkspacesState } from './workspaces/index.js';

/**
 * A resource that a statement of the principal holding one of `permissions`
 * covers for this person, or undefined when none reaches them. The gate
 * re-checks the requirement against the resource returned.
 */
export function userReachWitness(principal: ControlPrincipal, user: UserRecord, permissions: readonly string[], vs: WorkspacesState, now: number): AuthzResource | undefined {
  if (principal.kind === 'master') return { userId: user.id };
  for (const statement of principal.grants) {
    if (!statement.permissions.some((name) => permissions.includes(name))) continue;
    const scope = bindSelfScope(statement.scope, principalUserId(principal));
    if (scope === undefined) continue;
    if (scope.workspaceIds === undefined && scope.userIds === undefined) return { userId: user.id };
    if (!userInScope(user, scope, vs, now)) continue;
    return { userId: user.id, ...(scope.workspaceIds === undefined ? {} : { workspaceId: scope.workspaceIds[0] }) };
  }
  return undefined;
}

/** Whether the principal may read this person: themselves, or `users.read` reaching them. */
export function readsUser(principal: ControlPrincipal, user: UserRecord, vs: WorkspacesState, now: number): boolean {
  return principalUserId(principal) === user.id || userReachWitness(principal, user, ['users.read'], vs, now) !== undefined;
}
