// The SCIM half of an access transaction: reads and writes of `scim_user`
// records, staged beside the identity writes they go with, so a provider's
// push and the change it makes to a person commit together or not at all.

import type { StoredEntity } from '@tokedex/ports';
import { AccessApiError, iso } from '../contract/index.js';
import {
  SCIM_KINDS,
  SCIM_NAMESPACE,
  scimGroupBody,
  scimGroupFromEntity,
  scimGroupUniqueKey,
  scimUserBody,
  scimUserFromEntity,
  scimUserUniqueKey,
  type ScimGroupRecord,
  type ScimUserRecord,
} from './records.js';

export interface ScimTx {
  /** A record by its SCIM id, tombstoned ones included. */
  user(id: string): ScimUserRecord | undefined;
  /** How many live records the provider has. */
  liveCount(providerId: string): number;
  /** Whether a live record of the provider other than `exceptId` has this userName, compared case-insensitively. */
  userNameTaken(providerId: string, userName: string, exceptId: string | null): boolean;
  /** The record a provider's `externalId` names, tombstoned or not. */
  byExternalId(providerId: string, externalId: string): ScimUserRecord | undefined;
  /** The live record bound to a person, at any provider. */
  boundTo(userId: string): ScimUserRecord | undefined;
  /** Whether any record, live or removed, was bound to a person. */
  everBound(userId: string): boolean;
  put(record: ScimUserRecord): void;
  /** Purge a record, tombstone or not: its `externalId` may be provisioned again. */
  remove(id: string): void;
  /** The provider's live records, as this transaction has them. */
  usersOf(providerId: string): readonly ScimUserRecord[];
  /** A group by its SCIM id. */
  group(id: string): ScimGroupRecord | undefined;
  /** The provider's groups, as this transaction has them. */
  groupsOf(providerId: string, issuer: string): readonly ScimGroupRecord[];
  /** Whether a group of the provider other than `exceptId` has this name, compared case-insensitively. */
  groupNameTaken(providerId: string, issuer: string, displayName: string, exceptId: string | null): boolean;
  /** The live records that are members of a group. */
  membersOf(groupId: string): readonly ScimUserRecord[];
  putGroup(record: ScimGroupRecord): void;
  removeGroup(id: string): void;
}

export interface ScimStaging {
  readonly base: ReadonlyMap<string, StoredEntity>;
  readonly staged: Map<string, StoredEntity | null>;
  readonly now: number;
}

const PREFIX = `${SCIM_NAMESPACE}/${SCIM_KINDS.user}/`;
const GROUP_PREFIX = `${SCIM_NAMESPACE}/${SCIM_KINDS.group}/`;

interface ScimIndex {
  readonly byUser: ReadonlyMap<string, readonly StoredEntity[]>;
  readonly byKey: ReadonlyMap<string, StoredEntity>;
  readonly byProvider: ReadonlyMap<string, readonly StoredEntity[]>;
  /** Live user records by each group they are a member of. */
  readonly byGroup: ReadonlyMap<string, readonly StoredEntity[]>;
  readonly groupsByProvider: ReadonlyMap<string, readonly StoredEntity[]>;
  readonly groupsByKey: ReadonlyMap<string, StoredEntity>;
  /** Each provider's records parsed, filled the first time they are asked for. */
  readonly parsed: Map<string, readonly ScimUserRecord[]>;
}

// A model's entities never change once built (each revision is a new map), so
// one index per map serves every read of that revision: a transaction, a list
// of people, a SCIM page. Nothing is parsed until it is read.
const indexes = new WeakMap<ReadonlyMap<string, StoredEntity>, ScimIndex>();

function indexOf(entities: ReadonlyMap<string, StoredEntity>): ScimIndex {
  const cached = indexes.get(entities);
  if (cached !== undefined) return cached;
  const byUser = new Map<string, StoredEntity[]>();
  const byKey = new Map<string, StoredEntity>();
  const byProvider = new Map<string, StoredEntity[]>();
  const byGroup = new Map<string, StoredEntity[]>();
  const groupsByProvider = new Map<string, StoredEntity[]>();
  const groupsByKey = new Map<string, StoredEntity>();
  const add = (map: Map<string, StoredEntity[]>, key: string, entity: StoredEntity) => {
    const list = map.get(key);
    if (list === undefined) map.set(key, [entity]);
    else list.push(entity);
  };
  for (const [key, entity] of entities) {
    if (key.startsWith(GROUP_PREFIX)) {
      if (entity.uniqueKey !== null) groupsByKey.set(entity.uniqueKey, entity);
      if (typeof entity.body['providerId'] === 'string') add(groupsByProvider, entity.body['providerId'], entity);
      continue;
    }
    if (!key.startsWith(PREFIX)) continue;
    if (entity.status === 'live' && Array.isArray(entity.body['groupIds'])) for (const groupId of entity.body['groupIds']) if (typeof groupId === 'string') add(byGroup, groupId, entity);
    if (entity.uniqueKey !== null) byKey.set(entity.uniqueKey, entity);
    if (entity.parentId !== null) add(byUser, entity.parentId, entity);
    if (typeof entity.body['providerId'] === 'string') add(byProvider, entity.body['providerId'], entity);
  }
  const index = { byUser, byKey, byProvider, byGroup, groupsByProvider, groupsByKey, parsed: new Map() };
  indexes.set(entities, index);
  return index;
}

export function createScimTx({ base, staged, now }: ScimStaging): ScimTx {
  const index = () => indexOf(base);

  function current(id: string): StoredEntity | undefined {
    const key = `${PREFIX}${id}`;
    if (staged.has(key)) return staged.get(key) ?? undefined;
    return base.get(key);
  }

  function currentGroup(id: string): StoredEntity | undefined {
    const key = `${GROUP_PREFIX}${id}`;
    return staged.has(key) ? staged.get(key) ?? undefined : base.get(key);
  }

  /** The transaction's own writes, and whether one replaces a base record. */
  function stagedRecords(): StoredEntity[] {
    const out: StoredEntity[] = [];
    for (const [key, entity] of staged) if (key.startsWith(PREFIX) && entity !== null) out.push(entity);
    return out;
  }
  const unstaged = (entity: StoredEntity): boolean => !staged.has(`${PREFIX}${entity.id}`);

  /** A provider's records as this transaction has them. */
  function ofProvider(providerId: string): StoredEntity[] {
    return [
      ...(index().byProvider.get(providerId) ?? []).filter(unstaged),
      ...stagedRecords().filter((entity) => entity.body['providerId'] === providerId),
    ];
  }

  return {
    user(id) {
      const entity = current(id);
      return entity === undefined ? undefined : scimUserFromEntity(entity);
    },
    liveCount: (providerId) => ofProvider(providerId).filter((entity) => entity.status === 'live').length,
    userNameTaken(providerId, userName, exceptId) {
      const wanted = userName.toLowerCase();
      // Read from the stored body, so a check over every record parses none of them.
      return ofProvider(providerId).some((entity) => entity.status === 'live' && entity.id !== exceptId
        && typeof entity.body['userName'] === 'string' && entity.body['userName'].toLowerCase() === wanted);
    },
    byExternalId(providerId, externalId) {
      const key = scimUserUniqueKey(providerId, externalId);
      const found = stagedRecords().find((entity) => entity.uniqueKey === key) ?? [index().byKey.get(key)].find((entity) => entity !== undefined && unstaged(entity));
      return found === undefined ? undefined : scimUserFromEntity(found);
    },
    boundTo(userId) {
      const found = stagedRecords().find((entity) => entity.status === 'live' && entity.parentId === userId)
        ?? (index().byUser.get(userId) ?? []).find((entity) => entity.status === 'live' && unstaged(entity));
      return found === undefined ? undefined : scimUserFromEntity(found);
    },
    everBound(userId) {
      return stagedRecords().some((entity) => entity.parentId === userId)
        || (index().byUser.get(userId) ?? []).some((entity) => unstaged(entity));
    },
    put(record) {
      const ref = { namespace: SCIM_NAMESPACE, kind: SCIM_KINDS.user, id: record.id };
      const before = current(record.id);
      const body = scimUserBody(record);
      // A push that changes nothing stages nothing, so a provider's retry writes no revision and no event.
      // Compared through the parser, so a store that reorders a body's keys (Postgres JSONB) reads as unchanged too.
      if (before !== undefined && before.status === record.state && before.parentId === record.userId && JSON.stringify(scimUserBody(scimUserFromEntity(before))) === JSON.stringify(body)) return;
      staged.set(`${PREFIX}${record.id}`, {
        ...ref,
        uniqueKey: scimUserUniqueKey(record.providerId, record.externalId),
        parentId: record.userId,
        status: record.state,
        body,
        createdAt: before?.createdAt ?? iso(now),
        updatedAt: iso(now),
        deletedAt: null,
        recordRevision: before?.recordRevision ?? 0,
      });
    },
    remove(id) {
      if (current(id) === undefined) throw new AccessApiError('not_found', `no provisioned user ${id}`);
      staged.set(`${PREFIX}${id}`, null);
    },
    usersOf: (providerId) => ofProvider(providerId).filter((entity) => entity.status === 'live').map(scimUserFromEntity),
    group(id) {
      const entity = currentGroup(id);
      return entity === undefined ? undefined : scimGroupFromEntity(entity);
    },
    groupsOf(providerId, issuer) {
      const stagedGroups: StoredEntity[] = [];
      for (const [key, entity] of staged) if (key.startsWith(GROUP_PREFIX) && entity !== null && entity.body['providerId'] === providerId) stagedGroups.push(entity);
      return [...(index().groupsByProvider.get(providerId) ?? []).filter((entity) => !staged.has(`${GROUP_PREFIX}${entity.id}`)), ...stagedGroups].map(scimGroupFromEntity).filter((group) => group.issuer === issuer);
    },
    groupNameTaken(providerId, issuer, displayName, exceptId) {
      const wanted = scimGroupUniqueKey(providerId, issuer, displayName);
      for (const [key, entity] of staged) if (key.startsWith(GROUP_PREFIX) && entity !== null && entity.uniqueKey === wanted && entity.id !== exceptId) return true;
      const held = index().groupsByKey.get(wanted);
      return held !== undefined && held.id !== exceptId && !staged.has(`${GROUP_PREFIX}${held.id}`);
    },
    membersOf(groupId) {
      const members = (index().byGroup.get(groupId) ?? []).filter(unstaged);
      for (const entity of stagedRecords()) if (entity.status === 'live' && Array.isArray(entity.body['groupIds']) && entity.body['groupIds'].includes(groupId)) members.push(entity);
      return members.map(scimUserFromEntity);
    },
    putGroup(record) {
      const key = `${GROUP_PREFIX}${record.id}`;
      const before = currentGroup(record.id);
      const body = scimGroupBody(record);
      if (before !== undefined && JSON.stringify(scimGroupBody(scimGroupFromEntity(before))) === JSON.stringify(body)) return;
      staged.set(key, {
        namespace: SCIM_NAMESPACE,
        kind: SCIM_KINDS.group,
        id: record.id,
        uniqueKey: scimGroupUniqueKey(record.providerId, record.issuer, record.displayName),
        parentId: null,
        status: null,
        body,
        createdAt: before?.createdAt ?? iso(now),
        updatedAt: iso(now),
        deletedAt: null,
        recordRevision: before?.recordRevision ?? 0,
      });
    },
    removeGroup(id) {
      if (currentGroup(id) === undefined) throw new AccessApiError('not_found', `no provisioned group ${id}`);
      staged.set(`${GROUP_PREFIX}${id}`, null);
    },
  };
}

/**
 * What a provider provisions over SCIM is changed there: refused here
 * (`managed_by_scim`) for a person a live record binds. `what` names it.
 */
export function assertNotScimManaged(tx: { readonly scim: ScimTx }, userId: string, what: string): void {
  const record = tx.scim.boundTo(userId);
  if (record !== undefined) throw new AccessApiError('managed_by_scim', `${record.providerId} provisions this person over SCIM, so ${what} is changed there`);
}

/**
 * Who provisions a person over SCIM, for their view: the live record bound to
 * them, else the latest tombstoned one, so a person a provider deleted still
 * says who removed them.
 */
export function scimManagement(entities: ReadonlyMap<string, StoredEntity>, userId: string): ScimUserRecord | undefined {
  let latest: StoredEntity | undefined;
  for (const entity of indexOf(entities).byUser.get(userId) ?? []) {
    if (entity.status === 'live') return scimUserFromEntity(entity);
    if (latest === undefined || entity.updatedAt > latest.updatedAt) latest = entity;
  }
  return latest === undefined ? undefined : scimUserFromEntity(latest);
}

/** A record by its id in the model, tombstoned or not. */
export function scimRecordById(entities: ReadonlyMap<string, StoredEntity>, id: string): ScimUserRecord | undefined {
  const entity = entities.get(`${SCIM_NAMESPACE}/${SCIM_KINDS.user}/${id}`);
  return entity === undefined ? undefined : scimUserFromEntity(entity);
}

/** The record a provider's `externalId` names in the model, tombstoned or not. */
export function scimRecordByExternalId(entities: ReadonlyMap<string, StoredEntity>, providerId: string, externalId: string): ScimUserRecord | undefined {
  const entity = indexOf(entities).byKey.get(scimUserUniqueKey(providerId, externalId));
  return entity === undefined ? undefined : scimUserFromEntity(entity);
}

/** Every record of a provider in the model, tombstoned ones included, in id order. */
export function scimRecordsIn(entities: ReadonlyMap<string, StoredEntity>, providerId: string): readonly ScimUserRecord[] {
  const index = indexOf(entities);
  const cached = index.parsed.get(providerId);
  if (cached !== undefined) return cached;
  const records = (index.byProvider.get(providerId) ?? []).map(scimUserFromEntity).sort((left, right) => (left.id < right.id ? -1 : 1));
  index.parsed.set(providerId, records);
  return records;
}

/** Every group of a provider in the model, in id order. */
export function scimGroupsIn(entities: ReadonlyMap<string, StoredEntity>, providerId: string, issuer: string): readonly ScimGroupRecord[] {
  return (indexOf(entities).groupsByProvider.get(providerId) ?? []).map(scimGroupFromEntity).filter((group) => group.issuer === issuer).sort((left, right) => (left.id < right.id ? -1 : 1));
}

/** A group's live members in the model, in id order. */
export function scimGroupMembers(entities: ReadonlyMap<string, StoredEntity>, groupId: string): readonly ScimUserRecord[] {
  return (indexOf(entities).byGroup.get(groupId) ?? []).map(scimUserFromEntity).sort((left, right) => (left.id < right.id ? -1 : 1));
}
