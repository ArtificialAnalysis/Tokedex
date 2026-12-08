// The SCIM namespace's records: what an identity provider pushed about one of
// its people (`scim_user`), kept apart from the person it may be bound to.
//
// A record is keyed by its provider and the provider's `externalId`, which is
// immutable once set and unique per provider: the unique key is a digest of
// it, so any id fits the store's bound. A tombstoned record keeps that key, so
// a provider cannot push the same id again and revive a person with their old
// grants until an administrator clears it.
//
// `idpActive` is what the provider says; `localHold` is an administrator's
// Disable, which a later "active" from the provider does not undo. The person
// is active only when both allow it (`effectiveActive`).

import { createHash } from 'node:crypto';
import type { StoredEntity } from '@tokedex/ports';
import { isBudgetWindow, isEntityId, isRecord, type BudgetWindow, type EntityId, type UserId } from '../contract/index.js';

export const SCIM_NAMESPACE = 'scim';

export const SCIM_KINDS = {
  user: 'scim_user',
  group: 'scim_group',
} as const;

export const SCIM_ENTITY_KINDS: ReadonlySet<string> = new Set(Object.values(SCIM_KINDS));

export interface ScimEmail {
  readonly value: string;
  readonly type: string | null;
  readonly primary: boolean;
}

/** The attributes a provider wrote, returned exactly by a later read. */
export interface ScimProfile {
  readonly givenName: string | null;
  readonly familyName: string | null;
  readonly displayName: string | null;
  readonly emails: readonly ScimEmail[];
}

export type ScimUserState = 'live' | 'tombstoned';

export interface ScimUserRecord {
  readonly id: EntityId<'scu'>;
  readonly providerId: string;
  /**
   * The provider's issuer when the record was made. Its `externalId` names an
   * identity of that issuer only: a provider id later pointed at another
   * issuer neither signs in nor binds through it.
   */
  readonly issuer: string;
  readonly externalId: string;
  readonly userName: string;
  readonly profile: ScimProfile;
  readonly idpActive: boolean;
  readonly localHold: boolean;
  /** The person it is bound to; null while it waits for an identity proof. */
  readonly userId: UserId | null;
  readonly state: ScimUserState;
  /**
   * Another person whose signed sign-in proved they hold this identity, while
   * the record binds someone else: an Entra link that predates object ids,
   * pushed under another address. Until an administrator reconciles the two,
   * a change of status here would act on the wrong account, so it is refused.
   */
  readonly conflictUserId: UserId | null;
  /** The provider's groups it is a member of, in id order: a group's members are kept on its users. */
  readonly groupIds: readonly EntityId<'scg'>[];
  /**
   * The budgets its groups' bindings set for its person, as last written: a
   * budget in one of these slots that still has this id and limit is the
   * group default's to change or remove; anything else there is an
   * administrator's, and wins.
   */
  readonly groupBudgets: readonly ScimGroupBudget[];
}

export interface ScimGroupBudget {
  readonly workspaceId: string;
  readonly window: BudgetWindow;
  readonly budgetId: EntityId<'bud'>;
  readonly limitNanoUsd: number;
}

/** A group an identity provider pushed. Its members are on the users (`ScimUserRecord.groupIds`). */
export interface ScimGroupRecord {
  readonly id: EntityId<'scg'>;
  readonly providerId: string;
  /** The issuer the provider had when it made the group: a provider id pointed at another issuer neither sees nor changes it. */
  readonly issuer: string;
  readonly displayName: string;
  readonly externalId: string | null;
}

/** A group's name is unique per provider, whatever its case. */
export function scimGroupUniqueKey(providerId: string, issuer: string, displayName: string): string {
  return `scimgroup:${providerId}:${createHash('sha256').update(`${issuer}\u0000${displayName.toLowerCase()}`, 'utf8').digest('base64url')}`;
}

export function scimGroupFromEntity(entity: StoredEntity): ScimGroupRecord {
  const body = entity.body;
  if (!isEntityId('scg', entity.id) || typeof body['providerId'] !== 'string' || typeof body['issuer'] !== 'string' || typeof body['displayName'] !== 'string' || !nullableString(body['externalId'])) {
    throw new Error(`the scim_group record ${entity.id} is corrupt`);
  }
  return { id: entity.id as EntityId<'scg'>, providerId: body['providerId'], issuer: body['issuer'], displayName: body['displayName'], externalId: body['externalId'] as string | null };
}

export function scimGroupBody(record: ScimGroupRecord): StoredEntity['body'] {
  return { providerId: record.providerId, issuer: record.issuer, displayName: record.displayName, externalId: record.externalId };
}

export function scimUserUniqueKey(providerId: string, externalId: string): string {
  return `scim:${providerId}:${createHash('sha256').update(externalId, 'utf8').digest('base64url')}`;
}

/** Whether the person a record binds may be active: the provider says so, and no administrator holds them. */
export function effectiveActive(record: Pick<ScimUserRecord, 'idpActive' | 'localHold'>): boolean {
  return record.idpActive && !record.localHold;
}

function corrupt(id: string, why: string): Error {
  return new Error(`the scim_user record ${id} is corrupt: ${why}`);
}

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

export function scimUserFromEntity(entity: StoredEntity): ScimUserRecord {
  const body = entity.body;
  const fail = (why: string): never => {
    throw corrupt(entity.id, why);
  };
  if (!isEntityId('scu', entity.id)) fail('its id is not a scu_ id');
  for (const field of ['providerId', 'issuer', 'externalId', 'userName'] as const) if (typeof body[field] !== 'string') fail(`${field} is a string`);
  const conflictUserId = body['conflictUserId'] ?? null;
  if (!(conflictUserId === null || (typeof conflictUserId === 'string' && isEntityId('usr', conflictUserId)))) fail('conflictUserId is a usr_ id or null');
  if (typeof body['idpActive'] !== 'boolean' || typeof body['localHold'] !== 'boolean') fail('idpActive and localHold are booleans');
  const userId = body['userId'];
  if (!(userId === null || (typeof userId === 'string' && isEntityId('usr', userId)))) fail('userId is a usr_ id or null');
  if (entity.status !== 'live' && entity.status !== 'tombstoned') fail('state');
  const profile = body['profile'];
  if (!isRecord(profile) || !nullableString(profile['givenName']) || !nullableString(profile['familyName']) || !nullableString(profile['displayName']) || !Array.isArray(profile['emails'])) fail('profile');
  const emails = (profile as Record<string, unknown>)['emails'] as unknown[];
  const parsed = emails.map((email) => {
    if (!isRecord(email) || typeof email['value'] !== 'string' || !nullableString(email['type']) || typeof email['primary'] !== 'boolean') return fail('profile.emails');
    return { value: email['value'], type: email['type'], primary: email['primary'] };
  });
  const p = profile as Record<string, unknown>;
  // Records written before groups carry neither list.
  const groupIds = body['groupIds'] ?? [];
  if (!Array.isArray(groupIds) || groupIds.some((id) => typeof id !== 'string' || !isEntityId('scg', id))) fail('groupIds are scg_ ids');
  const groupBudgets = body['groupBudgets'] ?? [];
  if (!Array.isArray(groupBudgets)) fail('groupBudgets is a list');
  const budgets = (groupBudgets as unknown[]).map((entry) => {
    if (!isRecord(entry) || typeof entry['workspaceId'] !== 'string' || !isBudgetWindow(entry['window']) || typeof entry['budgetId'] !== 'string' || !isEntityId('bud', entry['budgetId'])
      || typeof entry['limitNanoUsd'] !== 'number' || !Number.isSafeInteger(entry['limitNanoUsd'])) return fail('groupBudgets');
    return { workspaceId: entry['workspaceId'], window: entry['window'], budgetId: entry['budgetId'] as EntityId<'bud'>, limitNanoUsd: entry['limitNanoUsd'] };
  });
  return {
    id: entity.id as EntityId<'scu'>,
    providerId: body['providerId'] as string,
    issuer: body['issuer'] as string,
    externalId: body['externalId'] as string,
    userName: body['userName'] as string,
    profile: { givenName: p['givenName'] as string | null, familyName: p['familyName'] as string | null, displayName: p['displayName'] as string | null, emails: parsed },
    idpActive: body['idpActive'] as boolean,
    localHold: body['localHold'] as boolean,
    userId: userId as UserId | null,
    state: entity.status as ScimUserState,
    conflictUserId: conflictUserId as UserId | null,
    groupIds: groupIds as EntityId<'scg'>[],
    groupBudgets: budgets,
  };
}

export function scimUserBody(record: ScimUserRecord): StoredEntity['body'] {
  return {
    providerId: record.providerId,
    issuer: record.issuer,
    externalId: record.externalId,
    userName: record.userName,
    profile: {
      givenName: record.profile.givenName,
      familyName: record.profile.familyName,
      displayName: record.profile.displayName,
      emails: record.profile.emails.map((email) => ({ value: email.value, type: email.type, primary: email.primary })),
    },
    idpActive: record.idpActive,
    localHold: record.localHold,
    userId: record.userId,
    conflictUserId: record.conflictUserId,
    groupIds: [...record.groupIds],
    groupBudgets: record.groupBudgets.map((budget) => ({ workspaceId: budget.workspaceId, window: budget.window, budgetId: budget.budgetId, limitNanoUsd: budget.limitNanoUsd })),
  };
}
