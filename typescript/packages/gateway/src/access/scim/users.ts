// What a provider's push does to its records and to the people they bind,
// planned inside one access transaction per request.
//
// A record binds a person only on proof that they are the same identity: the
// provider already links them under the record's `externalId` (its `sub`, or
// for Entra the `oid` recorded on the link). An address never binds anyone, so
// a recycled address cannot attach a new employee's record to a former
// employee's grants. A record whose address someone already holds, or whose
// proven person cannot be managed (break-glass, or managed by another
// provider), is kept unbound: it waits, the provider sees a success, and the
// person's next sign-in through the provider may bind it (`provision.ts`).
//
// A bound person's name, address and status follow the record. Their status
// is active only while the provider says so and no administrator holds them
// (`effectiveActive`). Removing the last active holder of the super role is
// refused by the transaction's last-admin rule, so nothing lands.

import type { StoredEntity } from '@tokedex/ports';
import { AccessApiError, newEntityId, type EntityId, type UserRecord } from '../contract/index.js';
import type { FoundationAccessTx } from '../service.js';
import { normalizeDisplayName } from '../identity/records.js';
import type { OidcProvider, ScimProviderConfig } from '../identity/oidc/config.js';
import { applyUserPatch, badRequest, personDisplayName, personEmail, ScimError, SCHEMA_USER, type ScimPatchOperation, type ScimUserInput, type ScimUserAttributes } from './protocol.js';
import { effectiveActive, type ScimUserRecord } from './records.js';

export type ScimProvider = OidcProvider & { readonly scim: ScimProviderConfig };

/** The most people one provider provisions: beyond it, a push is refused before anything is staged. */
export const SCIM_MAX_USERS = 10_000;

function emailDomainOf(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1);
}

function assertDomainAllowed(provider: ScimProvider, email: string): void {
  if (provider.allowedEmailDomains.length > 0 && !provider.allowedEmailDomains.includes(emailDomainOf(email))) {
    throw badRequest('invalidValue', `the user's email domain is not one ${provider.id} admits (allowedEmailDomains)`);
  }
}

function displayNameFor(input: Pick<ScimUserInput, 'userName' | 'profile'>): string {
  try {
    return normalizeDisplayName(personDisplayName(input));
  } catch {
    return normalizeDisplayName('Provisioned user');
  }
}

function assertUserNameFree(tx: FoundationAccessTx, provider: ScimProvider, userName: string, except: string | null): void {
  if (tx.scim.userNameTaken(provider.id, userName, except)) {
    throw new ScimError(409, 'uniqueness', 'another user of this provider has that userName');
  }
}

/** The person the provider already links under this `externalId`, by the provider's link claim. */
function provenPerson(tx: FoundationAccessTx, provider: ScimProvider, externalId: string): UserRecord | undefined {
  const link = provider.scim.linkClaim === 'sub'
    ? tx.users.linkBySubject(provider.issuer, externalId)
    : tx.users.links().find((candidate) => candidate.providerId === provider.id && candidate.issuer === provider.issuer && candidate.directoryId === externalId);
  if (link === undefined || link.status !== 'linked' || link.providerId !== provider.id) return undefined;
  return tx.users.user(link.userId);
}

/**
 * Whether a record may bind this person now: someone not yet managed over
 * SCIM, not break-glass and not gone, whose record gives an address the
 * provider's domain rules admit and nobody else holds. Otherwise the record
 * waits rather than failing the push or the sign-in that found it.
 */
export function bindable(tx: FoundationAccessTx, provider: ScimProvider, record: ScimUserRecord, person: UserRecord): boolean {
  if (person.status === 'deprovisioned' || person.breakGlass || tx.scim.boundTo(person.id) !== undefined) return false;
  let email: string;
  try {
    email = personEmail(record);
    assertDomainAllowed(provider, email);
  } catch {
    return false;
  }
  return !tx.users.users().some((user) => user.id !== person.id && user.status !== 'deprovisioned' && user.email === email);
}

/**
 * Bind a record to a person. One an administrator already disabled stays
 * disabled: their Disable becomes the hold a provider's "active" does not undo.
 * A disable the gateway made itself, as a provider's earlier DELETE did, is no hold.
 */
export function bindRecord(record: ScimUserRecord, person: UserRecord): ScimUserRecord {
  const heldByAdministrator = person.status === 'disabled' && person.statusChangedBy?.kind !== 'system';
  return { ...record, userId: person.id, localHold: record.localHold || heldByAdministrator };
}

/** The person's name, address and status, as a bound record says. */
export function followRecord(tx: FoundationAccessTx, provider: ScimProvider, record: ScimUserRecord): void {
  if (record.userId === null) return;
  const person = tx.users.user(record.userId);
  if (person === undefined || person.status === 'deprovisioned') return;
  const email = personEmail(record);
  assertDomainAllowed(provider, email);
  const displayName = displayNameFor(record);
  if (person.displayName !== displayName || person.email !== email) {
    tx.users.updateUser(person.id, (current) => ({
      ...current,
      displayName,
      // A provider's record never proves an address; an ID token does, at sign-in.
      ...(current.email === email ? {} : { email, emailVerified: false }),
    }));
  }
  const status = effectiveActive(record) ? 'active' : 'disabled';
  if (person.status !== status) tx.users.setStatus(person.id, status);
}

function stateOf(record: ScimUserRecord): ScimUserAttributes {
  return {
    userName: record.userName,
    externalId: record.externalId,
    givenName: record.profile.givenName,
    familyName: record.profile.familyName,
    displayName: record.profile.displayName,
    emails: [...record.profile.emails],
    active: record.idpActive,
    activeSent: false,
  };
}

function withState(record: ScimUserRecord, state: ScimUserAttributes): ScimUserRecord {
  return {
    ...record,
    userName: state.userName,
    profile: { givenName: state.givenName, familyName: state.familyName, displayName: state.displayName, emails: state.emails },
    idpActive: state.active,
  };
}

/** A live record of this provider, or 404 for anything else: another provider's, a tombstone, or nothing. */
export function liveRecord(tx: FoundationAccessTx, provider: ScimProvider, id: string): ScimUserRecord {
  const record = tx.scim.user(id);
  if (record === undefined || record.providerId !== provider.id || record.state !== 'live') throw new ScimError(404, null, 'no such user');
  if (record.issuer !== provider.issuer) throw new ScimError(409, null, `this user was provisioned under ${record.issuer}, not this provider's issuer; clear the old records before reusing the provider id`);
  return record;
}

export function newScimUserId(now: number): EntityId<'scu'> {
  return newEntityId('scu', now);
}

/** `POST /Users`: a new record, bound by proof, else to a new person, else waiting. */
export function planCreate(tx: FoundationAccessTx, provider: ScimProvider, input: ScimUserInput, id: EntityId<'scu'>): ScimUserRecord {
  const externalId = input.externalId;
  if (externalId === null) throw badRequest('invalidValue', `externalId is required: map it to the attribute the provider's ID tokens carry as ${provider.scim.linkClaim}`);
  const existing = tx.scim.byExternalId(provider.id, externalId);
  if (existing?.state === 'tombstoned') throw new ScimError(409, 'uniqueness', 'a user with this externalId was deleted or offboarded; an administrator must clear it before it is provisioned again');
  if (existing !== undefined && existing.issuer !== provider.issuer) throw new ScimError(409, 'uniqueness', `a user with this externalId was provisioned under ${existing.issuer}, not this provider's issuer`);
  if (existing !== undefined) throw new ScimError(409, 'uniqueness', 'a user with this externalId exists');
  if (tx.scim.liveCount(provider.id) >= SCIM_MAX_USERS) throw badRequest('invalidValue', `${provider.id} already provisions ${SCIM_MAX_USERS} users, the most one provider may`);
  assertUserNameFree(tx, provider, input.userName, null);
  const email = personEmail(input);
  assertDomainAllowed(provider, email);
  let record: ScimUserRecord = {
    id,
    providerId: provider.id,
    issuer: provider.issuer,
    externalId,
    userName: input.userName,
    profile: input.profile,
    idpActive: input.active ?? true,
    localHold: false,
    userId: null,
    state: 'live',
    conflictUserId: null,
    groupIds: [],
    groupBudgets: [],
  };
  const proven = provenPerson(tx, provider, externalId);
  if (proven !== undefined) {
    if (bindable(tx, provider, record, proven)) {
      record = bindRecord(record, proven);
      tx.scim.put(record);
      followRecord(tx, provider, record);
    } else {
      tx.scim.put(record);
    }
    return record;
  }
  let person: UserRecord;
  try {
    person = tx.users.createUser({ email, emailVerified: false, displayName: displayNameFor(input), via: 'scim' });
  } catch (error) {
    // Someone holds the address: the record waits, never joined by address.
    if (!(error instanceof AccessApiError && error.code === 'email_taken')) throw error;
    tx.scim.put(record);
    return record;
  }
  record = { ...record, userId: person.id };
  if (!effectiveActive(record)) tx.users.setStatus(person.id, 'disabled');
  tx.scim.put(record);
  return record;
}

/** `PUT /Users/{id}`: every attribute replaced; `externalId` may be left out, never changed. */
export function planReplace(tx: FoundationAccessTx, provider: ScimProvider, id: string, input: ScimUserInput): ScimUserRecord {
  const before = liveRecord(tx, provider, id);
  if (input.externalId !== null && input.externalId !== before.externalId) throw badRequest('mutability', 'externalId cannot change once it is set');
  return commitState(tx, provider, before, {
    ...stateOf(before),
    userName: input.userName,
    givenName: input.profile.givenName,
    familyName: input.profile.familyName,
    displayName: input.profile.displayName,
    emails: [...input.profile.emails],
    active: input.active ?? before.idpActive,
    activeSent: input.active !== undefined,
  });
}

/** `PATCH /Users/{id}`: every operation applies, or none does. */
export function planPatch(tx: FoundationAccessTx, provider: ScimProvider, id: string, operations: readonly ScimPatchOperation[]): ScimUserRecord {
  const before = liveRecord(tx, provider, id);
  return commitState(tx, provider, before, applyUserPatch(stateOf(before), operations));
}

/**
 * A lifecycle write (any request that says `active`, even repeating it, or a
 * delete) on a record whose identity another person proved they hold:
 * refused, so the provider shows it failed rather than acting on the wrong account.
 */
export function assertNoConflict(record: ScimUserRecord, what = 'its status'): void {
  if (record.conflictUserId !== null) throw new ScimError(409, null, `this identity signs in to another account than the one this user is joined to; an administrator must reconcile them before ${what} can change`);
}

function commitState(tx: FoundationAccessTx, provider: ScimProvider, before: ScimUserRecord, state: ScimUserAttributes): ScimUserRecord {
  if (state.activeSent || state.active !== before.idpActive) assertNoConflict(before);
  if (state.userName !== before.userName) assertUserNameFree(tx, provider, state.userName, before.id);
  const after = withState(before, state);
  assertDomainAllowed(provider, personEmail(after));
  tx.scim.put(after);
  followRecord(tx, provider, after);
  return after;
}

/**
 * `DELETE /Users/{id}`: the person is disabled, never offboarded, and the
 * record becomes a tombstone that answers 404 and keeps its `externalId`
 * from being provisioned again, or signing in, until an administrator clears
 * it. A record still waiting for its person is kept the same way.
 */
export function planDelete(tx: FoundationAccessTx, provider: ScimProvider, id: string): void {
  const before = liveRecord(tx, provider, id);
  assertNoConflict(before);
  tx.scim.put({ ...before, idpActive: false, state: 'tombstoned' });
  if (before.userId === null) return;
  const person = tx.users.user(before.userId);
  if (person !== undefined && person.status === 'active') tx.users.setStatus(person.id, 'disabled');
}

/** A User resource as the provider reads it back. */
export function userResource(record: ScimUserRecord, entity: StoredEntity | undefined, location: string): Record<string, unknown> {
  const { givenName, familyName, displayName, emails } = record.profile;
  const name = givenName === null && familyName === null ? undefined : { ...(givenName === null ? {} : { givenName }), ...(familyName === null ? {} : { familyName }) };
  return {
    schemas: [SCHEMA_USER],
    id: record.id,
    externalId: record.externalId,
    userName: record.userName,
    ...(name === undefined ? {} : { name }),
    ...(displayName === null ? {} : { displayName }),
    ...(emails.length === 0 ? {} : { emails: emails.map((email) => ({ value: email.value, ...(email.type === null ? {} : { type: email.type }), primary: email.primary })) }),
    active: record.idpActive,
    meta: {
      resourceType: 'User',
      ...(entity === undefined ? {} : { created: entity.createdAt, lastModified: entity.updatedAt }),
      location,
    },
  };
}

/** An access refusal in SCIM's shape; anything unrecognised is the caller's to log and answer 500. */
export function scimErrorFrom(error: AccessApiError): ScimError {
  switch (error.code) {
    case 'email_taken':
    case 'unique_conflict':
      return new ScimError(409, 'uniqueness', error.code === 'email_taken' ? 'another account holds this email address' : 'another record holds that value');
    case 'last_admin':
      return new ScimError(409, null, 'last_admin: this would leave nobody active holding the super role; change it in the gateway first');
    case 'validation_failed':
      return badRequest('invalidValue', error.message);
    case 'write_conflict':
    case 'access_store_unavailable':
    case 'audit_disabled':
      return new ScimError(503, null, 'the gateway cannot take this change now; retry');
    case 'not_found':
      return new ScimError(404, null, 'no such user');
    default:
      return new ScimError(409, null, error.code);
  }
}
