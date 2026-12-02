// What a principal may do now, read from the live model. A person's grants
// come from their role assignments through the workspaces `grantsFor`, and a
// personal access token is held to what its owner may do at the moment it is
// used, so a demotion, an IdP sync or an expiry narrows every session and
// token at once.

import { personalTokenGrants, type GrantStatement, type SnapshotKey, type UserRecord } from './contract/index.js';
import type { AccessModel } from './snapshot-builder.js';
import { grantsFor } from './workspaces/index.js';

/** What a user holds now through their own assignments in `model`; nothing unless active. */
export function userGrants(user: UserRecord, model: Pick<AccessModel, 'identity' | 'snapshot'>, now: number): readonly GrantStatement[] {
  return grantsFor(user, model.identity.assignments.get(user.id) ?? [], model.snapshot.workspaces, now);
}

/** What a management key may do now, and the person it acts as when it is a personal access token. */
export interface ManagementKeyAuthority {
  readonly grants: readonly GrantStatement[];
  /** The token's owner; null for a service or unowned key. */
  readonly holder: UserRecord | null;
}

/**
 * A management key's authority now. A personal access token acts as its user,
 * with what it stores AND what the user may do now: a demotion narrows every
 * token at once, and a disabled or deprovisioned owner's tokens stop
 * (undefined). The key's own state is the caller's to have judged.
 */
export function managementKeyAuthority(key: SnapshotKey, model: Pick<AccessModel, 'identity' | 'snapshot'>, nowMs: number): ManagementKeyAuthority | undefined {
  const stored = key.grants ?? [];
  if (key.owner.kind !== 'personal') return { grants: stored, holder: null };
  const user = key.owner.userId === null ? undefined : model.identity.users.get(key.owner.userId);
  if (user === undefined || user.status !== 'active') return undefined;
  return { grants: personalTokenGrants(stored, userGrants(user, model, nowMs)), holder: user };
}
