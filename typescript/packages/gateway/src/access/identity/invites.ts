// Invites and reset links: bearer secrets for exactly one person, once.
//
// An invite link carries a `tokedex_iv_<ULID>_…` token whose ULID is the invite's
// id; a reset link a `tokedex_rs_<ULID>_…` whose ULID is the user's. Both travel
// in the URL fragment (`#invite=`, `#reset=`), which browsers never send to a
// server or put in a Referer, and both are stored only as `hmac1` verifiers.
// Every inspection verifies the secret FIRST: an unknown id and a wrong
// secret are the same 404 `invalid_link`, checked against a dummy verifier
// when there is no record, so nothing about a link's state is revealed to
// anyone who does not hold it.
//
// Whoever issued an invite must still be able to issue it when it is
// accepted: their grants are taken as they are then, and a demoted,
// disabled or revoked inviter's invites die (410). So does an invite into a
// workspace that is no longer open: archiving and restoring revoke the
// invites into it, and one that escaped them (written while an archive was
// in flight) is refused as revoked, since its role would grant nothing until
// a restore brought it to life unreviewed. Nor does a link outlive the first
// role it hands out: it expires at that role's end at the latest, so it is
// never shown live when its accept would be refused. Regenerating is a revoke
// plus a create by whoever regenerates, so the subset rule, step-up and the
// admin-grade bounds apply to them, and the old inviter's authority is never
// inherited: otherwise an admin could regenerate an owner's invite and become
// an owner.

import type { EnvSource } from '@tokedex/engine';
import type { InviteState } from '@tokedex/gateway-dashboard/user-management';
import { isGatewayCredentialToken } from '@tokedex/ports/gateway-credentials';
import { mintAccessToken, mintAccessTokenFor, parseAccessToken } from '../../auth/access-token.js';
import { keyUsable } from '../../auth/access-types.js';
import { keyIdTimePrefix } from '../../auth/key-id.js';
import { computeVerifier, constantTimeEquals } from '../../auth/credential-verifier.js';
import {
  AccessApiError,
  isGrantSubset,
  requirementAllows,
  type ControlPrincipal,
  type EntityId,
  type GrantStatement,
  type UserId,
} from '../contract/index.js';
import { managementKeyAuthority, userGrants } from '../principal-grants.js';
import type { AccessModel } from '../snapshot-builder.js';
import { grantsForIntents, openWorkspace, syntheticActiveUser, type WorkspacesState } from '../workspaces/index.js';
import type { InviterRef, StoredCredential, StoredInvite, StoredReset } from './records.js';

/** Compared against when there is no record, so a missing link costs what a wrong one does. */
const DUMMY_VERIFIER = 'hmac1:v1:0000000000000000000000000000000000000000000000000000000000000000';

/**
 * HMACed in place of a token no verifier can be computed for (empty, too
 * long, spaces, commas, non-ASCII), so a malformed link costs what a wrong
 * one does and is the same 404, never a verifier's refusal escaping as a 500.
 */
const MALFORMED_STAND_IN = 'tokedex_malformed_link';

export const INVITE_DEFAULT_TTL_HOURS = 72;
/**
 * The longest an invite lives, from the time its id names (`mintInviteToken`):
 * `liveInviteFloor` relies on it, so no invite is written to live longer.
 */
export const INVITE_MAX_TTL_HOURS = 168;
export const RESET_DEFAULT_TTL_MINUTES = 60;
export const RESET_MIN_TTL_MINUTES = 15;
export const RESET_MAX_TTL_MINUTES = 24 * 60;

/**
 * The id after which every invite still live at `now` sorts. An invite's id
 * begins with the time it was made (`mintInviteToken`), and it lives at most
 * `INVITE_MAX_TTL_HOURS` from then (regenerating one makes a new invite with
 * a new id), so one made before that cannot be live: a read of the live
 * invites starts here rather than at the first invite the install ever sent,
 * since an expired invite stays pending in the store for good.
 */
export function liveInviteFloor(now: number): string {
  return `inv_${keyIdTimePrefix(now - INVITE_MAX_TTL_HOURS * 3_600_000)}`;
}

export function mintInviteToken(now: number): { readonly inviteId: EntityId<'inv'>; readonly token: string } {
  const minted = mintAccessToken('iv', now);
  return { inviteId: `inv_${minted.keyId}`, token: minted.token };
}

export function mintResetToken(userId: UserId): string {
  return mintAccessTokenFor('rs', userId.slice('usr_'.length)).token;
}

/** The invite a token names, before its secret is checked. */
export function inviteIdOfToken(token: unknown): EntityId<'inv'> | undefined {
  if (typeof token !== 'string') return undefined;
  const parsed = parseAccessToken(token, ['iv']);
  return parsed === null ? undefined : `inv_${parsed.keyId}`;
}

/** The user a reset token names, before its secret is checked. */
export function userIdOfResetToken(token: unknown): UserId | undefined {
  if (typeof token !== 'string') return undefined;
  const parsed = parseAccessToken(token, ['rs']);
  return parsed === null ? undefined : `usr_${parsed.keyId}`;
}

export function inviteUrl(origin: string, token: string): string {
  return `${origin}/#invite=${token}`;
}

export function resetUrl(origin: string, token: string): string {
  return `${origin}/#reset=${token}`;
}

function invalidLink(): AccessApiError {
  return new AccessApiError('invalid_link', 'this link is not valid');
}

/** The secret first, whatever the record or the token's shape: one HMAC and a constant-time compare. */
export function secretMatches(token: unknown, verifier: string | undefined, env: EnvSource): boolean {
  const wellFormed = typeof token === 'string' && token.length <= 256 && isGatewayCredentialToken(token);
  const matches = constantTimeEquals(computeVerifier(wellFormed ? token : MALFORMED_STAND_IN, env), verifier ?? DUMMY_VERIFIER);
  return matches && wellFormed && verifier !== undefined;
}

export function inviterRefOf(principal: ControlPrincipal): InviterRef {
  switch (principal.kind) {
    case 'master':
      return { kind: 'master' };
    case 'management_key':
      return { kind: 'management_key', keyId: principal.keyId };
    case 'user':
      return { kind: 'user', userId: principal.userId };
  }
}

/**
 * The inviter's authority now: `unrestricted` for the master key, their
 * current grants for a user or key that can still act, undefined for one
 * that can no longer act at all.
 */
export function inviterAuthority(
  model: AccessModel,
  inviter: InviterRef,
  now: number,
): { readonly grants: readonly GrantStatement[] | 'unrestricted'; readonly userId: string | null } | undefined {
  switch (inviter.kind) {
    case 'master':
      return { grants: 'unrestricted', userId: null };
    case 'user': {
      const user = model.identity.users.get(inviter.userId);
      if (user?.status !== 'active') return undefined;
      return { grants: userGrants(user, model, now), userId: user.id };
    }
    case 'management_key': {
      const key = model.snapshot.keys.get(inviter.keyId);
      if (key === undefined || key.type !== 'management' || !keyUsable(key, now)) return undefined;
      const authority = managementKeyAuthority(key, model, now);
      if (authority === undefined) return undefined;
      return { grants: authority.grants, userId: authority.holder === null ? key.owner.userId : authority.holder.id };
    }
  }
}

/**
 * Whether the inviter may still hand out what the invite carries, to this
 * invitee: `invites.create` over the invite's resource, and every grant the
 * assignments confer (rule 3).
 */
export function inviterMayStillIssue(model: AccessModel, invite: StoredInvite, inviteeId: UserId, now: number): boolean {
  const authority = inviterAuthority(model, invite.inviter, now);
  if (authority === undefined) return false;
  if (authority.grants === 'unrestricted') return true;
  if (!requirementAllows('invites.create', { grants: authority.grants, resource: invite.resource, principalUserId: authority.userId, unrestricted: false })) return false;
  const conferred = grantsForIntents(syntheticActiveUser(now, { id: inviteeId }), invite.assignments, model.snapshot.workspaces, now);
  return isGrantSubset(conferred, authority.grants, { targetUserId: inviteeId, actorUserId: authority.userId });
}

/**
 * An invite's state as it is reported, counted and judged. One the store
 * still marks pending into a workspace that is no longer open is revoked:
 * its accept is refused (`assertInviteUsable`). Archiving revokes the
 * invites into a workspace, but one written while the archive was in flight
 * escapes that, since the archive reads them first; a restore revokes it.
 */
export function inviteState(invite: StoredInvite, vs: WorkspacesState, now: number): InviteState {
  if (invite.status === 'accepted') return 'used';
  if (invite.status === 'revoked') return 'revoked';
  if (now >= invite.expiresAt) return 'expired';
  return inviteWorkspacesOpen(invite, vs) ? 'pending' : 'revoked';
}

/** Whether every workspace the invite hands a role in is still open. */
export function inviteWorkspacesOpen(invite: StoredInvite, vs: WorkspacesState): boolean {
  return invite.assignments.every((intent) => intent.scope.workspaceId === undefined || openWorkspace(vs, intent.scope.workspaceId) !== undefined);
}

/** The refusal an invite gets once its secret has matched, for its state (`inviteState`). */
export function assertInviteUsable(invite: StoredInvite, vs: WorkspacesState, now: number): void {
  switch (inviteState(invite, vs, now)) {
    case 'pending':
      return;
    case 'expired':
      throw new AccessApiError('link_expired', 'this invite has expired; ask for a new one');
    case 'used':
      throw new AccessApiError('invite_revoked', 'this invite has already been used');
    case 'revoked':
      throw new AccessApiError('invite_revoked', invite.status === 'revoked' ? 'this invite was revoked' : 'the workspace this invite is for was archived');
  }
}

/** A verified invite, or the uniform 404. */
export function verifiedInvite(token: unknown, invite: StoredInvite | undefined, env: EnvSource): StoredInvite {
  if (!secretMatches(token, invite?.verifier, env) || invite === undefined) throw invalidLink();
  return invite;
}

/** A verified reset, or the uniform 404; its epoch and expiry are judged after. */
export function verifiedReset(token: unknown, credential: StoredCredential | undefined, env: EnvSource): StoredReset {
  const reset = credential?.reset ?? undefined;
  if (!secretMatches(token, reset?.verifier, env) || reset === undefined) throw invalidLink();
  return reset;
}
