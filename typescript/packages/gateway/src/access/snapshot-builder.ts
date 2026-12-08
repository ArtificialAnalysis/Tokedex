// How the access store's records become the request path's `AccessSnapshot`.
//
// The model keeps what a rebuild needs beside the snapshot itself: every key
// record (revoked tombstones included, for the control side), the in-snapshot
// entities of the loaded namespaces, and the identity view the workspaces state
// and the holder facts read. Everything is built on the control side at change time, so a request pays one map lookup; expiry,
// grace and access ends stay timestamps compared per request.
//
// A change set that touches only keys re-projects only those keys (a copy of
// the map, then the changed entries): a key's projection never reads another
// key, since a management key's stamp names the person who holds its secret
// (`key-lineage.ts`), and the key is suspended while that person is not
// active or no longer holds every grant it holds (`secretHolderStanding`). A
// change to any entity (a user, a role assignment, a workspace or the org
// policy) rebuilds the workspaces state and re-projects every key, because
// which keys a paused or narrowed workspace reaches follows from that state,
// and a person's status and grants from the user records and their roles.
//
// The `limits` namespace (budgets, price overrides, the limits settings) is
// kept too, and compiled into the snapshot's limits half; a change to it
// recompiles only that half, and never re-projects a key. Which keys are
// playground keys (held to a fixed budget) follows the key deltas.
//
// The `scim` namespace (what identity providers pushed over SCIM) is kept for
// the control side alone: a change to it alone re-projects nothing, and the
// person it changes is an identity record, which does.
//
import { entityRecordId, type EntityRef, type StoredEntity } from '@tokedex/ports';
import {
  NO_HOLDER_FACTS,
  SnapshotBuildError,
  WORKSPACES_NAMESPACE,
  composeSnapshotKey,
  describeError,
  isPersonalAccessToken,
  isPlaygroundKey,
  isRecord,
  liveAssignments,
  noRoleBoundary,
  type AccessKeyRecord,
  type AnyEntityKindSpec,
  type HolderFacts,
  type IdentitySnapshotView,
  type RoleAssignment,
  type SnapshotKey,
  type UserRecord,
  type UserStatus,
} from './contract/index.js';
import { LIMITS_ENTITY_KINDS, LIMITS_NAMESPACE, compileLimits, readLimitsEntities, type LimitsEntities } from '../limits/entities.js';
import { playgroundPoolId, type LimitsSnapshot } from '../limits/snapshot.js';
import { IDENTITY_SNAPSHOT_KINDS } from './identity/records.js';
import { SCIM_ENTITY_KINDS, SCIM_NAMESPACE } from './scim/records.js';
import {
  WORKSPACE_ENTITY_KINDS,
  buildWorkspacesState,
  personalKeyHolder,
  requestPolicy,
  secretHolderStanding,
  type WorkspacesSnapshot,
  type WorkspacesState,
} from './workspaces/index.js';

export interface AccessModel {
  readonly storeId: string;
  readonly revision: number;
  /** Every stored key by id, revoked tombstones included: the control side's view. */
  readonly records: ReadonlyMap<string, AccessKeyRecord>;
  /** Live entities of in-snapshot kinds, by `namespace/kind/id`. */
  readonly entities: ReadonlyMap<string, StoredEntity>;
  readonly identity: IdentitySnapshotView;
  /** Each user's identity-link entities, by `parentId`, in `entities` order; parsed where they are read. */
  readonly identityLinks: ReadonlyMap<string, readonly StoredEntity[]>;
  /** The `limits` records the snapshot's limits half was compiled from, as parsed for it. */
  readonly limitsRecords: LimitsEntities;
  readonly snapshot: WorkspacesSnapshot;
}

/** Records and entities as they are after a batch: changed ones in full, purged ones by id. */
export interface AccessDelta {
  readonly revision: number;
  readonly keys: readonly AccessKeyRecord[];
  readonly purgedKeys: readonly string[];
  readonly entities: readonly StoredEntity[];
  readonly purgedEntities: readonly EntityRef[];
}

export interface AccessModelInput {
  readonly storeId: string;
  readonly revision: number;
  readonly keys: readonly AccessKeyRecord[];
  readonly entities: readonly StoredEntity[];
}

/** The namespaces the model is loaded from and follows: keys, identity, limits, the workspaces one and SCIM's. */
export const ACCESS_NAMESPACES: readonly string[] = ['access', 'identity', LIMITS_NAMESPACE, WORKSPACES_NAMESPACE, SCIM_NAMESPACE];

const USER_STATUSES: readonly UserStatus[] = ['active', 'disabled', 'deprovisioned'];

function isMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

// Users and role assignments are stored as their contract records without the
// id, which is the entity's. Only the fields the snapshot acts on are checked
// here; the identity service validates every field on write.
function userFrom(entity: StoredEntity): UserRecord {
  const body = entity.body;
  if (!USER_STATUSES.includes(body.status as UserStatus) || typeof body.breakGlass !== 'boolean' || !isMs(body.authEpoch)) {
    throw new SnapshotBuildError(entity.id, 'a user record needs status, breakGlass and authEpoch');
  }
  return { ...(body as unknown as Omit<UserRecord, 'id'>), id: entity.id as UserRecord['id'] };
}

function assignmentFrom(entity: StoredEntity): RoleAssignment {
  const body = entity.body;
  if (typeof body.userId !== 'string' || typeof body.role !== 'string' || !isRecord(body.scope) || !(body.expiresAt === null || isMs(body.expiresAt))) {
    throw new SnapshotBuildError(entity.id, 'a role assignment needs userId, role, scope and expiresAt');
  }
  return { ...(body as unknown as Omit<RoleAssignment, 'id'>), id: entity.id as RoleAssignment['id'] };
}

const WORKSPACE_KINDS = new Map<string, AnyEntityKindSpec>(WORKSPACE_ENTITY_KINDS.map((spec) => [spec.kind, spec]));

/** Whether an entity belongs in memory: a loaded namespace, an in-snapshot kind, and not soft-deleted. */
function kept(entity: EntityRef): boolean {
  if (entity.namespace === 'identity') return IDENTITY_SNAPSHOT_KINDS.has(entity.kind);
  if (entity.namespace === LIMITS_NAMESPACE) return LIMITS_ENTITY_KINDS.has(entity.kind);
  if (entity.namespace === SCIM_NAMESPACE) return SCIM_ENTITY_KINDS.has(entity.kind);
  return entity.namespace === WORKSPACES_NAMESPACE && WORKSPACE_KINDS.has(entity.kind);
}

function limitsOf(entities: ReadonlyMap<string, StoredEntity>, playground: ReadonlyMap<string, string>): { readonly records: LimitsEntities; readonly limits: LimitsSnapshot } {
  try {
    const records = readLimitsEntities(entities.values());
    return { records, limits: compileLimits(records, playground) };
  } catch (error) {
    throw new Error(`the limits records cannot be compiled into the access snapshot: ${describeError(error)}`);
  }
}

/** The playground keys after a delta (a revoked one leaves), each to its creator's pool, sharing the previous map when none changed. */
function playgroundAfter(previous: ReadonlyMap<string, string>, delta: AccessDelta): ReadonlyMap<string, string> {
  if (delta.keys.length === 0 && delta.purgedKeys.length === 0) return previous;
  const next = new Map(previous);
  for (const record of delta.keys) {
    if (record.status !== 'revoked' && isPlaygroundKey(record)) next.set(record.keyId, playgroundPoolId(record.createdBy));
    else next.delete(record.keyId);
  }
  for (const keyId of delta.purgedKeys) next.delete(keyId);
  return next.size === previous.size && [...next].every(([keyId, pool]) => previous.get(keyId) === pool) ? previous : next;
}

function identityView(entities: ReadonlyMap<string, StoredEntity>): Pick<AccessModel, 'identity' | 'identityLinks'> {
  const users = new Map<string, UserRecord>();
  const assignments = new Map<string, RoleAssignment[]>();
  const identityLinks = new Map<string, StoredEntity[]>();
  for (const entity of entities.values()) {
    if (entity.namespace !== 'identity') continue;
    if (entity.kind === 'user') users.set(entity.id, userFrom(entity));
    else if (entity.kind === 'role_assignment') {
      const assignment = assignmentFrom(entity);
      assignments.set(assignment.userId, [...(assignments.get(assignment.userId) ?? []), assignment]);
    } else if (entity.kind === 'oidc_identity' && entity.parentId !== null) {
      const links = identityLinks.get(entity.parentId);
      if (links === undefined) identityLinks.set(entity.parentId, [entity]);
      else links.push(entity);
    }
  }
  return { identity: { users, assignments }, identityLinks };
}

function workspacesState(entities: ReadonlyMap<string, StoredEntity>, identity: IdentitySnapshotView): WorkspacesState {
  const parsed = new Map<string, Map<string, unknown>>();
  for (const entity of entities.values()) {
    const spec = entity.namespace === WORKSPACES_NAMESPACE ? WORKSPACE_KINDS.get(entity.kind) : undefined;
    if (spec === undefined) continue;
    let value: unknown;
    try {
      value = spec.parse(entity.body);
    } catch (error) {
      throw new SnapshotBuildError(entity.id, `the ${spec.kind} record does not parse: ${describeError(error)}`);
    }
    const byId = parsed.get(spec.kind) ?? new Map<string, unknown>();
    byId.set(entity.id, value);
    parsed.set(spec.kind, byId);
  }
  return buildWorkspacesState({ entities: parsed, identity });
}

/**
 * A management key stands on the person who holds its current secret: its
 * stamp names the person it was revealed to, directly or through a key they
 * held. It stops while they are not active, or no longer hold every grant it
 * holds, and ends when a role they hold it by ends (`secretHolderStanding`).
 * A person's control-plane authority stops with their sessions, not only
 * their own tokens, and comes back with them. A key no person holds (one the
 * master key revealed, or a key nobody held) stands on nobody.
 */
function secretHolderFacts(record: AccessKeyRecord, vs: WorkspacesState, identity: IdentitySnapshotView, now: number): HolderFacts {
  const holder = record.heldBy?.userId ?? null;
  if (holder === null) return NO_HOLDER_FACTS;
  return secretHolderStanding(record, identity.users.get(holder), identity.assignments.get(holder) ?? [], vs, now);
}

function holderFacts(record: AccessKeyRecord, vs: WorkspacesState, identity: IdentitySnapshotView, now: number): HolderFacts {
  if (record.type === 'management' && !isPersonalAccessToken(record)) return secretHolderFacts(record, vs, identity, now);
  const holder = personalKeyHolder(record);
  if (holder === null) return NO_HOLDER_FACTS;
  if (identity.users.get(holder)?.status !== 'active') return { suspended: 'holder_inactive', accessEndsAtMs: null };
  const assignments = identity.assignments.get(holder) ?? [];
  if (liveAssignments(assignments, now).length === 0) return { suspended: 'no_role', accessEndsAtMs: null };
  return { suspended: null, accessEndsAtMs: noRoleBoundary(assignments, now) };
}

function projectKey(record: AccessKeyRecord, vs: WorkspacesState, identity: IdentitySnapshotView, now: number): SnapshotKey {
  return composeSnapshotKey(record, requestPolicy(record, vs, now), holderFacts(record, vs, identity, now));
}

function projectAll(
  records: ReadonlyMap<string, AccessKeyRecord>,
  vs: WorkspacesState,
  identity: IdentitySnapshotView,
  now: number,
): Map<string, SnapshotKey> {
  const keys = new Map<string, SnapshotKey>();
  for (const record of records.values()) {
    if (record.status !== 'revoked') keys.set(record.keyId, projectKey(record, vs, identity, now));
  }
  return keys;
}

function snapshotOf(model: Omit<AccessModel, 'snapshot'>, vs: WorkspacesState, keys: ReadonlyMap<string, SnapshotKey>, limits: LimitsSnapshot): AccessModel {
  return { ...model, snapshot: Object.freeze({ storeId: model.storeId, revision: model.revision, keys, workspaces: vs, limits }) };
}

export function buildAccessModel(input: AccessModelInput, now: number): AccessModel {
  const records = new Map(input.keys.map((record) => [record.keyId, record]));
  const entities = new Map(input.entities.filter((entity) => entity.deletedAt === null && kept(entity)).map((entity) => [entityRecordId(entity), entity]));
  const { identity, identityLinks } = identityView(entities);
  const vs = workspacesState(entities, identity);
  const playground = new Map([...records.values()]
    .filter((record) => record.status !== 'revoked' && isPlaygroundKey(record))
    .map((record) => [record.keyId, playgroundPoolId(record.createdBy)] as const));
  const keys = projectAll(records, vs, identity, now);
  const { records: limitsRecords, limits } = limitsOf(entities, playground);
  const base = { storeId: input.storeId, revision: input.revision, records, entities, identity, identityLinks, limitsRecords };
  return snapshotOf(base, vs, keys, limits);
}

export function applyAccessDelta(model: AccessModel, delta: AccessDelta, now: number): AccessModel {
  const records = new Map(model.records);
  for (const record of delta.keys) records.set(record.keyId, record);
  for (const keyId of delta.purgedKeys) records.delete(keyId);

  const touched = [...delta.entities, ...delta.purgedEntities].filter(kept);
  const previousLimits = model.snapshot.limits;
  const playground = playgroundAfter(previousLimits.playgroundKeys, delta);
  let entities = model.entities;
  if (touched.length > 0) {
    const next = new Map(model.entities);
    for (const entity of delta.entities) {
      if (!kept(entity)) continue;
      if (entity.deletedAt === null) next.set(entityRecordId(entity), entity);
      else next.delete(entityRecordId(entity));
    }
    for (const ref of delta.purgedEntities) next.delete(entityRecordId(ref));
    entities = next;
  }
  const recompiled = touched.some((ref) => ref.namespace === LIMITS_NAMESPACE) ? limitsOf(entities, playground) : undefined;
  const limitsRecords = recompiled?.records ?? model.limitsRecords;
  const limits = recompiled !== undefined
    ? recompiled.limits
    : playground === previousLimits.playgroundKeys ? previousLimits : Object.freeze({ ...previousLimits, playgroundKeys: playground });
  // A limits or SCIM record binds no key's projection; only identity and workspaces records do.
  if (touched.some((ref) => ref.namespace !== LIMITS_NAMESPACE && ref.namespace !== SCIM_NAMESPACE)) {
    const { identity, identityLinks } = identityView(entities);
    const vs = workspacesState(entities, identity);
    const base = { ...model, revision: delta.revision, records, entities, identity, identityLinks, limitsRecords };
    return snapshotOf(base, vs, projectAll(records, vs, identity, now), limits);
  }

  const vs = model.snapshot.workspaces;
  const keys = new Map(model.snapshot.keys);
  // A revoked or purged key leaves the snapshot.
  for (const record of delta.keys) {
    if (record.status === 'revoked') keys.delete(record.keyId);
    else keys.set(record.keyId, projectKey(record, vs, model.identity, now));
  }
  for (const keyId of delta.purgedKeys) keys.delete(keyId);
  return snapshotOf({ ...model, revision: delta.revision, records, entities, limitsRecords }, vs, keys, limits);
}

/** The same model at another store revision: a candidate built before its commit learns the revision it landed at. */
export function restampAccessModel(model: AccessModel, revision: number): AccessModel {
  return revision === model.revision ? model : snapshotOf({ ...model, revision }, model.snapshot.workspaces, model.snapshot.keys, model.snapshot.limits);
}
