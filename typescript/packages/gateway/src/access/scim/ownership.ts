// Who an identity belongs to when its provider provisions over SCIM. The
// provider keys each record by the claim its ID tokens carry (`sub`, or Entra's
// `oid`), so a signed token names its record, and the record names its person.
// Every path that attaches an identity to a person, or signs one in, asks the
// same question: a sign-in, a link from the account page, an invite, JIT and the
// first account. Each asks once while deciding and again inside its commit, so a
// push that lands in between is seen.

import type { NormalizedClaims, RoleAssignment, UserId, UserRecord } from '../contract/index.js';
import { AccessApiError } from '../contract/index.js';
import { isLastingSuperAssignment } from '../identity/identity-tx.js';
import { SUPER_ROLE } from '../workspaces/roles.js';
import type { OidcProvider } from '../identity/oidc/config.js';
import type { FoundationAccessTx } from '../service.js';
import type { ScimUserRecord } from './records.js';

/** A provider's record by its `externalId`, as a model or a transaction reads it. */
export type ScimRecordLookup = (providerId: string, externalId: string) => ScimUserRecord | undefined;

/** The value a SCIM provider's records are keyed by, as this token carries it. */
export function scimClaim(provider: OidcProvider, claims: NormalizedClaims): string | undefined {
  if (provider.scim === null) return undefined;
  return provider.scim.linkClaim === 'sub' ? claims.subject : claims.directoryId;
}

/**
 * The record this token's claim names at its provider, live or a tombstone. A
 * record made under another issuer names another identity, whatever its id says.
 */
export function scimRecordFor(provider: OidcProvider, claims: NormalizedClaims, lookup: ScimRecordLookup): ScimUserRecord | undefined {
  const value = scimClaim(provider, claims);
  const record = value === undefined ? undefined : lookup(provider.id, value);
  return record !== undefined && record.issuer === claims.issuer ? record : undefined;
}

/**
 * Why this identity may not be attached to `userId` (or, with null, to a
 * person not yet made): the provider binds it to someone else
 * (`sso_account_exists`), or deleted it (`user_disabled`), its own person
 * included: a deleted identity signs in nowhere until an administrator clears
 * it, even once its person is enabled here. A record still waiting for its
 * person refuses nobody: the person's proof binds it.
 */
export function scimOwnershipRefusal(provider: OidcProvider, claims: NormalizedClaims, lookup: ScimRecordLookup, userId: string | null): 'sso_account_exists' | 'user_disabled' | undefined {
  const record = scimRecordFor(provider, claims, lookup);
  if (record === undefined) return undefined;
  if (record.state === 'tombstoned') return 'user_disabled';
  if (record.userId === null || record.userId === userId) return undefined;
  return 'sso_account_exists';
}

/** `scimOwnershipRefusal` inside a commit: thrown, for the caller to answer as that refusal (`ownershipRefusalOf`). */
export function assertScimOwnership(provider: OidcProvider, claims: NormalizedClaims, lookup: ScimRecordLookup, userId: string | null): void {
  throwOwnershipRefusal(scimOwnershipRefusal(provider, claims, lookup, userId));
}

export function throwOwnershipRefusal(refusal: 'sso_account_exists' | 'user_disabled' | undefined): void {
  if (refusal === 'sso_account_exists') throw new AccessApiError('sso_identity_in_use', 'the identity provider provisions this identity for another account');
  if (refusal === 'user_disabled') throw new AccessApiError('managed_by_scim', 'the identity provider deleted this identity');
}

/** People and their roles, as a model or a transaction reads them. */
export interface OwnerLookup {
  users(): Iterable<UserRecord>;
  assignments(userId: string): readonly RoleAssignment[];
}

/** Whether this person is the only active one holding the super role without an end. */
export function soleOwner(owners: OwnerLookup, userId: string): boolean {
  const holds = (id: string) => owners.assignments(id).some((assignment) => isLastingSuperAssignment(assignment, SUPER_ROLE));
  if (!holds(userId)) return false;
  for (const user of owners.users()) if (user.id !== userId && user.status === 'active' && holds(user.id)) return false;
  return true;
}

/** A record bound to someone else that a person's proven link names: marked, so its status changes are refused. */
export interface ScimConflict {
  readonly recordId: string;
  readonly userId: UserId;
}

/**
 * What the provider's records say about an identity a person's existing link
 * at this provider proves, on every path that proves one: sign-in,
 * re-authentication and a confirmation from the account page. One check, so
 * none of them can differ:
 *   - a token carrying another directory id than the link recorded is not this
 *     identity: refused, and no record is marked, since it proves nothing;
 *   - a record bound to someone else is a conflict this proof establishes;
 *   - a refusal is `kept` (waived) for the sole active Owner when `keepOwner`:
 *     provider data alone never locks them out, as it never disables them.
 */
export interface LinkedOwnership {
  readonly refusal: 'sso_account_exists' | 'user_disabled' | undefined;
  readonly conflict: ScimConflict | undefined;
  readonly kept: boolean;
}

export function linkedOwnership(
  provider: OidcProvider,
  claims: NormalizedClaims,
  link: { readonly directoryId?: string | undefined },
  userId: UserId,
  lookup: ScimRecordLookup,
  owners: OwnerLookup,
  keepOwner: boolean,
): LinkedOwnership {
  if (link.directoryId !== undefined && claims.directoryId !== undefined && link.directoryId !== claims.directoryId) return { refusal: 'sso_account_exists', conflict: undefined, kept: false };
  const refusal = scimOwnershipRefusal(provider, claims, lookup, userId);
  if (refusal === undefined) return { refusal, conflict: undefined, kept: false };
  const conflict = refusal === 'sso_account_exists' ? { recordId: scimRecordFor(provider, claims, lookup)!.id, userId } : undefined;
  return { refusal, conflict, kept: keepOwner && soleOwner(owners, userId) };
}

/**
 * Whether this person holds their address against a new account: verified,
 * or unverified while a provider provisions them, did once (a record, live or
 * removed), or made them (cleared since). Otherwise a record whose `externalId`
 * is not the link claim, a re-creation under a new id, or a re-push after a
 * clear would leave a JIT or invited account beside the one the provider
 * deactivates.
 */
export function holdsAddress(user: UserRecord, everProvisioned: boolean): boolean {
  return user.status !== 'deprovisioned' && (user.emailVerified || user.via === 'scim' || everProvisioned);
}

/**
 * A provider's record keeps its person's address before their first sign-in
 * proves it, so an unverified address a record manages, or managed before the
 * provider deleted it, is held as a verified one is: no other identity gets a
 * new account at it. Otherwise a record whose `externalId` is not the link
 * claim, or a re-creation under a new one, would leave a JIT or invited
 * account beside the one the provider deactivates.
 */
export function assertProvisionedAddressFree(tx: FoundationAccessTx, email: string): void {
  for (const holder of tx.users.users()) {
    if (holder.email !== email || holder.emailVerified) continue;
    if (holdsAddress(holder, tx.scim.everBound(holder.id))) throw new AccessApiError('sso_identity_in_use', 'an identity provider provisions the account at this address');
  }
}

/** The sign-in refusal an `assertScimOwnership` throw stands for. */
export function ownershipRefusalOf(error: unknown): 'sso_account_exists' | 'user_disabled' | undefined {
  if (!(error instanceof AccessApiError)) return undefined;
  if (error.code === 'sso_identity_in_use') return 'sso_account_exists';
  if (error.code === 'managed_by_scim') return 'user_disabled';
  return undefined;
}
