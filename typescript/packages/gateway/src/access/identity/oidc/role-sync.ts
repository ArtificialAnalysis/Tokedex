// How a provider's groups become the roles it gives someone: the mapping's
// intents, held to what the provider may assign, staged as that provider's
// assignments. A sign-in and a SCIM push both sync through here, so they
// cannot disagree about what a provider grants.

import type { RoleAssignmentIntent, UserId } from '../../contract/index.js';
import type { FoundationAccessTx } from '../../service.js';
import { SUPER_ROLE } from '../../workspaces/index.js';
import { isLastingSuperAssignment } from '../identity-tx.js';
import { sameScope } from '../records.js';
import type { OidcProvider } from './config.js';

/** What a sign-in's mapping may assign: never the super role unless the provider allows it. */
export function allowedIntents(provider: OidcProvider, intents: readonly RoleAssignmentIntent[]): readonly RoleAssignmentIntent[] {
  return provider.roleMapping.allowSuperRole ? intents : intents.filter((intent) => intent.role !== SUPER_ROLE);
}

/**
 * Stage this provider's assignments to match `intents`: add what is new,
 * update what changed, remove what the provider no longer grants, and leave
 * every other source alone. A removal that would leave nobody holding the
 * super role is skipped. Returns whether one was skipped.
 */
export function syncAssignments(tx: FoundationAccessTx, provider: OidcProvider, userId: UserId, intents: readonly RoleAssignmentIntent[]): boolean {
  grantAssignments(tx, provider, userId, intents);
  return withdrawAssignments(tx, provider, userId, intents);
}

function providerAssignments(tx: FoundationAccessTx, provider: OidcProvider, userId: UserId) {
  return tx.users.assignments(userId).filter((assignment) => assignment.source === 'idp' && assignment.providerId === provider.id);
}

/**
 * The first half of a sync: add and update what `intents` give. A change to
 * several people grants for all of them before any withdrawal, so an Owner
 * handed from one to another in one change is counted with the new holder.
 */
export function grantAssignments(tx: FoundationAccessTx, provider: OidcProvider, userId: UserId, intents: readonly RoleAssignmentIntent[]): void {
  const current = providerAssignments(tx, provider, userId);
  for (const intent of intents) {
    const same = current.find((assignment) => assignment.role === intent.role && sameScope(assignment.scope, intent.scope));
    if (same !== undefined && (same.expiresAt ?? null) === (intent.expiresAt ?? null)) continue;
    tx.users.putAssignment(userId, intent, { source: 'idp', providerId: provider.id });
  }
}

/** The second half: remove what `intents` no longer give, keeping the last lasting super role. Returns whether it kept one. */
export function withdrawAssignments(tx: FoundationAccessTx, provider: OidcProvider, userId: UserId, intents: readonly RoleAssignmentIntent[]): boolean {
  const current = providerAssignments(tx, provider, userId);
  const superRole = SUPER_ROLE;
  let kept = false;
  for (const assignment of current) {
    if (intents.some((intent) => intent.role === assignment.role && sameScope(intent.scope, assignment.scope))) continue;
    // Counted as the last-admin rule counts, so a removal is never staged
    // that the rule would then refuse, failing the whole sign-in.
    if (isLastingSuperAssignment(assignment, superRole)) {
      const others = tx.users.users().some((user) => user.status === 'active' && tx.users.assignments(user.id).some((held) => held.id !== assignment.id && isLastingSuperAssignment(held, superRole)));
      if (!others) {
        kept = true;
        continue;
      }
    }
    tx.users.removeAssignment(assignment.id);
  }
  // Break-glass is only for holders of the super role: when the provider
  // takes that away, break-glass goes with it rather than blocking the
  // withdrawal the provider made.
  const user = tx.users.user(userId);
  if (user?.breakGlass === true && !tx.users.assignments(userId).some((held) => isLastingSuperAssignment(held, superRole))) {
    tx.users.updateUser(userId, (record) => ({ ...record, breakGlass: false }));
  }
  return kept;
}
