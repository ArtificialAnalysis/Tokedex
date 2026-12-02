// Shared semantics every access store backend applies identically: the shape
// checks run before anything is written, the change-log entry format and how
// a run of entries folds into one `changesSince` answer, and the retention
// rule. The in-memory reference, the embedded SQLite store and the Postgres
// adapter all call these, so an ordering or a refusal cannot drift between
// them; the database CHECK constraints are the backstop, not the contract.
//
// Validation messages name fields, never values: a verifier, an email-shaped
// unique key or a body must not reach a log through an error.

import {
  AccessRecordConflictError,
  type AccessCommitOptions,
  type AccessEntityQuery,
  type AccessJson,
  type AccessStoreRevision,
  type AccessWriteOp,
  type EntityRef,
  type EphemeralDraft,
  type KeyUsageEntry,
  type StoredAccessKey,
  type StoredEntity,
} from './access-store.js';

/** Keys are rows of their own, but belong to the `access` namespace for `load` and `changesSince`. */
export const ACCESS_KEY_NAMESPACE = 'access';

export interface AccessChangeLogRetention {
  /** The newest entries always kept, however old. */
  readonly minEntries: number;
  /** Beyond `minEntries`, entries younger than this are kept too. */
  readonly maxAgeMs: number;
}

/** Reconcile needs nonces only from the last crash window; a replica further behind reloads. */
export const DEFAULT_ACCESS_CHANGE_LOG_RETENTION: AccessChangeLogRetention = { minEntries: 10_000, maxAgeMs: 30 * 86_400_000 };

export function assertChangeLogRetention(retention: AccessChangeLogRetention): void {
  if (!Number.isSafeInteger(retention.minEntries) || retention.minEntries < 1) fail('changeLogRetention.minEntries must be a positive integer');
  if (!Number.isSafeInteger(retention.maxAgeMs) || retention.maxAgeMs < 0) fail('changeLogRetention.maxAgeMs must be a non-negative integer');
}

// ── Scalars ──────────────────────────────────────────────────────────────────

// Year 0000 parses in JS but not as a Postgres timestamptz.
const TIMESTAMP = /^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// Namespaces and kinds are identifiers the store groups by: `access`,
// `identity`, `workspaces`, `role_assignment`.
const NAME = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_ID_LENGTH = 256;
// Generations are an `integer` column in Postgres.
const MAX_GENERATION = 2_147_483_647;

function fail(message: string): never {
  throw new TypeError(message);
}

// A NUL or an unpaired surrogate does not survive every backend: node:sqlite
// reads text back cut at the first NUL and turns a lone surrogate into U+FFFD,
// the pg driver does the same to a surrogate, and Postgres refuses a NUL in
// text or jsonb outright. A unique key read back shortened could alias another
// record, so such text is refused before anything is written.
const UNSTORABLE_TEXT = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Text every backend stores and returns unchanged: well-formed UTF-16 without U+0000. */
export function isStorableText(value: string): boolean {
  return !UNSTORABLE_TEXT.test(value);
}

/** ISO-8601 UTC with milliseconds that names a real instant, so string order is time order. */
export function isAccessTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !TIMESTAMP.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

function checkTimestamp(value: unknown, field: string): void {
  if (!isAccessTimestamp(value)) fail(`${field} must be an ISO-8601 UTC timestamp with milliseconds`);
}

function checkNullableTimestamp(value: unknown, field: string): void {
  if (value !== null) checkTimestamp(value, field);
}

function checkId(value: unknown, field: string): void {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ID_LENGTH || !isStorableText(value)) {
    fail(`${field} must be a non-empty string of at most ${MAX_ID_LENGTH} well-formed characters without NUL`);
  }
}

// A key id never contains '/': `recordRevisions` and the change log key an
// entity as `namespace/kind/id`, so a key named like one would collide with it.
function checkKeyId(value: unknown, field = 'keyId'): void {
  checkId(value, field);
  if ((value as string).includes('/')) fail(`${field} must not contain '/'`);
}

function checkNullableId(value: unknown, field: string): void {
  if (value !== null) checkId(value, field);
}

function checkName(value: unknown, field: string): void {
  if (typeof value !== 'string' || !NAME.test(value)) fail(`${field} must match ${NAME.source}`);
}

function checkString(value: unknown, field: string): void {
  if (typeof value !== 'string' || !isStorableText(value)) fail(`${field} must be a well-formed string without NUL`);
}

function checkNullableString(value: unknown, field: string): void {
  if (value !== null) checkString(value, field);
}

function checkOneOf(value: unknown, allowed: readonly string[], field: string): void {
  if (typeof value !== 'string' || !allowed.includes(value)) fail(`${field} must be one of ${allowed.join(', ')}`);
}

function checkRevision(value: unknown, field: string): void {
  if (!Number.isSafeInteger(value) || (value as number) < 1) fail(`${field} must be a positive integer`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

/** JSON a database stores and returns unchanged: no `undefined`, no non-finite number, plain objects only, storable text in keys and strings. */
export function isAccessJson(value: unknown, depth = 0): value is AccessJson {
  if (depth > 64) return false;
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'string') return isStorableText(value);
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((entry) => isAccessJson(entry, depth + 1));
  return isPlainObject(value) && Object.entries(value).every(([key, entry]) => isStorableText(key) && isAccessJson(entry, depth + 1));
}

function checkJsonObject(value: unknown, field: string): void {
  if (!isPlainObject(value) || !isAccessJson(value)) fail(`${field} must be a JSON object`);
}

function checkStringArray(value: unknown, field: string): void {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string' && isStorableText(entry))) fail(`${field} must be an array of well-formed strings without NUL`);
}

export function entityRecordId(ref: EntityRef): string {
  return `${ref.namespace}/${ref.kind}/${ref.id}`;
}

// ── Records ──────────────────────────────────────────────────────────────────

const KEY_TYPES = ['inference', 'management'];
const KEY_STATUSES = ['active', 'disabled', 'revoked'];
const OWNER_KINDS = ['personal', 'service', 'none'];
const SECRET_FORMATS = ['v2', 'v1'];

/**
 * The structural invariants the key table's CHECK constraints also hold. The
 * lifecycle rules (expiry only moves earlier, revoked is terminal) are the
 * service's `assertKeyWrite`; a store never interprets a verifier beyond its
 * `hmac1:` prefix.
 */
export function assertStoredAccessKeyShape(key: Omit<StoredAccessKey, 'recordRevision'>): void {
  if (!isPlainObject(key)) fail('key must be an object');
  checkKeyId(key.keyId);
  checkOneOf(key.type, KEY_TYPES, 'type');
  checkString(key.name, 'name');
  checkNullableString(key.description, 'description');
  checkOneOf(key.status, KEY_STATUSES, 'status');
  if (!isPlainObject(key.owner)) fail('owner must be an object');
  checkOneOf(key.owner.kind, OWNER_KINDS, 'owner.kind');
  checkNullableId(key.owner.userId, 'owner.userId');
  checkNullableId(key.owner.workspaceId, 'owner.workspaceId');
  checkTimestamp(key.createdAt, 'createdAt');
  if (!isPlainObject(key.createdBy)) fail('createdBy must be an object');
  checkId(key.createdBy.kind, 'createdBy.kind');
  checkNullableId(key.createdBy.id, 'createdBy.id');
  checkTimestamp(key.updatedAt, 'updatedAt');
  checkNullableTimestamp(key.expiresAt, 'expiresAt');
  checkNullableTimestamp(key.disabledAt, 'disabledAt');
  checkNullableTimestamp(key.revokedAt, 'revokedAt');
  checkNullableString(key.revokedReason, 'revokedReason');
  if (key.allowedModels !== null) checkStringArray(key.allowedModels, 'allowedModels');
  if (key.allowedProviders !== null) {
    checkStringArray(key.allowedProviders, 'allowedProviders');
    if (key.allowedProviders.length === 0 || new Set(key.allowedProviders).size !== key.allowedProviders.length) fail('allowedProviders must be nonempty and distinct');
  }
  if (key.grants !== null && !isAccessJson(key.grants)) fail('grants must be JSON');
  checkNullableString(key.preset, 'preset');
  checkJsonObject(key.limits, 'limits');
  checkStringArray(key.tags, 'tags');
  checkJsonObject(key.extensions, 'extensions');
  if ((key.type === 'management') !== (key.grants !== null)) fail('a management key, and only a management key, has grants');
  if (key.type !== 'inference' && key.allowedModels !== null) fail('only an inference key has allowedModels');
  if (key.type !== 'inference' && key.allowedProviders !== null) fail('only an inference key has allowedProviders');
  if (key.status === 'revoked' && key.revokedAt === null) fail('a revoked key has revokedAt');
  if (!Array.isArray(key.secrets)) fail('secrets must be an array');
  let previous = -1;
  for (const secret of key.secrets as readonly unknown[]) {
    if (!isPlainObject(secret)) fail('each secret must be an object');
    const generation = secret['generation'];
    if (!Number.isSafeInteger(generation) || (generation as number) < 0 || (generation as number) > MAX_GENERATION) fail('secret generation must be a non-negative integer');
    if ((generation as number) <= previous) fail('secrets must be in strictly increasing generation order');
    previous = generation as number;
    checkOneOf(secret['format'], SECRET_FORMATS, 'secret format');
    const verifier = secret['verifier'];
    if (verifier !== null && (typeof verifier !== 'string' || !verifier.startsWith('hmac1:'))) fail('a secret verifier is null or an hmac1 verifier');
    checkTimestamp(secret['createdAt'], 'secret createdAt');
    checkNullableTimestamp(secret['notAfter'], 'secret notAfter');
    checkNullableTimestamp(secret['retiredAt'], 'secret retiredAt');
  }
  if (key.heldBy !== null) {
    if (!isPlainObject(key.heldBy)) fail('heldBy must be an object or null');
    checkNullableId(key.heldBy.userId, 'heldBy.userId');
    if (key.heldBy.viaKeyId !== null) checkKeyId(key.heldBy.viaKeyId, 'heldBy.viaKeyId');
    checkNullableString(key.heldBy.label, 'heldBy.label');
  }
}

export function assertStoredEntityShape(entity: Omit<StoredEntity, 'recordRevision'>): void {
  if (!isPlainObject(entity)) fail('entity must be an object');
  checkName(entity.namespace, 'namespace');
  checkName(entity.kind, 'kind');
  checkId(entity.id, 'id');
  checkNullableId(entity.uniqueKey, 'uniqueKey');
  checkNullableId(entity.parentId, 'parentId');
  checkNullableString(entity.status, 'status');
  checkJsonObject(entity.body, 'body');
  checkTimestamp(entity.createdAt, 'createdAt');
  checkTimestamp(entity.updatedAt, 'updatedAt');
  checkNullableTimestamp(entity.deletedAt, 'deletedAt');
}

export function assertEphemeralDraftShape(record: EphemeralDraft): void {
  if (!isPlainObject(record)) fail('ephemeral record must be an object');
  checkName(record.namespace, 'namespace');
  checkName(record.kind, 'kind');
  checkId(record.id, 'id');
  checkNullableId(record.parentId, 'parentId');
  checkJsonObject(record.body, 'body');
  checkTimestamp(record.expiresAt, 'expiresAt');
}

/** An entity or ephemeral record named by namespace, kind and id (or unique key, or parent id). */
export function assertAccessTarget(namespace: string, kind: string, id: string, field = 'id'): void {
  checkName(namespace, 'namespace');
  checkName(kind, 'kind');
  checkId(id, field);
}

export function assertAccessKeyIds(keyIds: readonly string[]): void {
  if (!Array.isArray(keyIds)) fail('keyIds must be an array');
  for (const keyId of keyIds) checkKeyId(keyId);
}

export function assertAccessNonce(nonce: string): void {
  checkId(nonce, 'nonce');
}

export function assertKeyUsageEntries(entries: readonly KeyUsageEntry[]): void {
  if (!Array.isArray(entries)) fail('usage entries must be an array');
  for (const entry of entries) {
    checkKeyId(entry.keyId);
    if (!Number.isSafeInteger(entry.generation) || entry.generation < 0 || entry.generation > MAX_GENERATION) fail('generation must be a non-negative integer');
    checkTimestamp(entry.lastUsedAt, 'lastUsedAt');
  }
}

/** A draft that must land on the named record: `compareAndSet`'s `next`, or `replace`'s namespace and kind. */
export function assertEphemeralDraftTarget(record: EphemeralDraft, namespace: string, kind: string, id?: string): void {
  assertEphemeralDraftShape(record);
  if (record.namespace !== namespace || record.kind !== kind || (id !== undefined && record.id !== id)) fail('the next record must keep the namespace, kind and id it replaces');
}

export function assertAccessTimestamp(value: string, field: string): void {
  checkTimestamp(value, field);
}

export function assertLimit(value: number, field = 'limit'): void {
  if (!Number.isSafeInteger(value) || value < 1) fail(`${field} must be a positive integer`);
}

export function assertNamespaces(namespaces: readonly string[]): void {
  if (!Array.isArray(namespaces)) fail('namespaces must be an array');
  for (const namespace of namespaces) checkName(namespace, 'namespace');
}

export function assertAccessWriteBatch(nonce: string, ops: readonly AccessWriteOp[], options: AccessCommitOptions = {}): void {
  assertAccessNonce(nonce);
  if (!isPlainObject(options)) fail('commit options must be an object');
  const planned: unknown = options.plannedOn;
  if (planned !== undefined) {
    if (!isPlainObject(planned)) fail('plannedOn must be an object');
    checkId(planned['storeId'], 'plannedOn.storeId');
    if (!Number.isSafeInteger(planned['revision']) || (planned['revision'] as number) < 0) fail('plannedOn.revision must be a non-negative integer');
  }
  if (!Array.isArray(ops) || ops.length === 0) fail('a commit has at least one op');
  for (const op of ops as readonly AccessWriteOp[]) {
    if (typeof op !== 'object' || op === null) fail('each op must be an object');
    switch (op.op) {
      case 'put_key':
        assertStoredAccessKeyShape(op.key);
        if (op.expectedRevision !== null) checkRevision(op.expectedRevision, 'expectedRevision');
        break;
      case 'purge_key':
        checkKeyId(op.keyId);
        checkRevision(op.expectedRevision, 'expectedRevision');
        break;
      case 'put_entity':
        assertStoredEntityShape(op.entity);
        if (op.expectedRevision !== null) checkRevision(op.expectedRevision, 'expectedRevision');
        break;
      case 'purge_entity':
        checkName(op.namespace, 'namespace');
        checkName(op.kind, 'kind');
        checkId(op.id, 'id');
        checkRevision(op.expectedRevision, 'expectedRevision');
        break;
      default:
        fail('unknown op');
    }
  }
}

/**
 * A commit's store precondition (`AccessCommitOptions.plannedOn`), checked
 * under the commit's own lock and before any op: the store is still the one
 * the batch was planned on, at the revision it was planned on.
 */
export function assertCommitPlannedOn(options: AccessCommitOptions | undefined, current: AccessStoreRevision): void {
  const planned = options?.plannedOn;
  if (planned === undefined) return;
  if (planned.storeId !== current.storeId) throw new AccessRecordConflictError(`store:${planned.storeId}`, 'this commit was planned on another store');
  if (planned.revision !== current.revision) {
    throw new AccessRecordConflictError(`revision:${planned.revision}`, `the store is no longer at revision ${planned.revision}, which this commit was planned on`);
  }
}

export function assertAccessEntityQuery(namespace: string, kind: string, query: AccessEntityQuery): void {
  checkName(namespace, 'namespace');
  checkName(kind, 'kind');
  if (query.parentId !== undefined) checkId(query.parentId, 'parentId');
  if (query.status !== undefined) checkString(query.status, 'status');
  if (query.afterId !== undefined) checkId(query.afterId, 'afterId');
  assertLimit(query.limit);
}

// ── Change log ───────────────────────────────────────────────────────────────

/** One record a commit touched, as its change-log entry stores it: the record's state after the commit's last op on it. */
export type AccessChangeRef =
  | { readonly type: 'key'; readonly keyId: string; readonly purged: boolean }
  | { readonly type: 'entity'; readonly namespace: string; readonly kind: string; readonly id: string; readonly purged: boolean };

function refId(ref: AccessChangeRef): string {
  return ref.type === 'key' ? ref.keyId : entityRecordId(ref);
}

/** The refs a batch leaves in the log: one per record, in the order of each record's last op. */
export function accessChangeRefs(ops: readonly AccessWriteOp[]): readonly AccessChangeRef[] {
  const refs = new Map<string, AccessChangeRef>();
  for (const op of ops) {
    const ref: AccessChangeRef =
      op.op === 'put_key' ? { type: 'key', keyId: op.key.keyId, purged: false }
      : op.op === 'purge_key' ? { type: 'key', keyId: op.keyId, purged: true }
      : op.op === 'put_entity' ? { type: 'entity', namespace: op.entity.namespace, kind: op.entity.kind, id: op.entity.id, purged: false }
      : { type: 'entity', namespace: op.namespace, kind: op.kind, id: op.id, purged: true };
    const id = refId(ref);
    refs.delete(id);
    refs.set(id, ref);
  }
  return [...refs.values()];
}

/** Reads a stored entry back; a malformed one means the log was written by something else. */
export function parseAccessChangeRefs(value: unknown): readonly AccessChangeRef[] {
  const entries = typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
  if (!Array.isArray(entries)) throw new Error('access change-log entry is not an array');
  return entries.map((entry: unknown): AccessChangeRef => {
    if (isPlainObject(entry) && typeof entry['purged'] === 'boolean') {
      if (entry['type'] === 'key' && typeof entry['keyId'] === 'string') return { type: 'key', keyId: entry['keyId'], purged: entry['purged'] };
      if (entry['type'] === 'entity' && typeof entry['namespace'] === 'string' && typeof entry['kind'] === 'string' && typeof entry['id'] === 'string') {
        return { type: 'entity', namespace: entry['namespace'], kind: entry['kind'], id: entry['id'], purged: entry['purged'] };
      }
    }
    throw new Error('access change-log entry has an unknown ref');
  });
}

export interface FoldedAccessChanges {
  readonly keys: readonly string[];
  readonly entities: readonly EntityRef[];
  readonly purgedKeys: readonly string[];
  readonly purgedEntities: readonly EntityRef[];
}

/**
 * Collapse consecutive entries (oldest first) into what a follower must do:
 * each record appears once, as changed (fetch its current state) or purged,
 * according to its last ref, in the order of that last ref. A record purged
 * and re-created in the window is changed; one created and purged is purged.
 * Keys are included only when `access` is among the namespaces.
 */
export function foldAccessChanges(entries: readonly (readonly AccessChangeRef[])[], namespaces: readonly string[]): FoldedAccessChanges {
  const wanted = new Set(namespaces);
  const last = new Map<string, AccessChangeRef>();
  for (const refs of entries) {
    for (const ref of refs) {
      const id = refId(ref);
      last.delete(id);
      last.set(id, ref);
    }
  }
  const keys: string[] = [];
  const entities: EntityRef[] = [];
  const purgedKeys: string[] = [];
  const purgedEntities: EntityRef[] = [];
  for (const ref of last.values()) {
    if (ref.type === 'key') {
      if (!wanted.has(ACCESS_KEY_NAMESPACE)) continue;
      (ref.purged ? purgedKeys : keys).push(ref.keyId);
    } else {
      if (!wanted.has(ref.namespace)) continue;
      (ref.purged ? purgedEntities : entities).push({ namespace: ref.namespace, kind: ref.kind, id: ref.id });
    }
  }
  return { keys, entities, purgedKeys, purgedEntities };
}

/**
 * Whether a follower at `since` can be answered from a log whose oldest
 * retained entry is `oldestRetained` (undefined when empty): it needs every
 * entry after `since`. A follower ahead of the store belongs to another one.
 */
export function changeLogCovers(since: number, current: number, oldestRetained: number | undefined): boolean {
  if (!Number.isSafeInteger(since) || since < 0) fail('revision must be a non-negative integer');
  if (since > current) return false;
  if (since === current) return true;
  return oldestRetained !== undefined && oldestRetained <= since + 1;
}
