// The reference access store: everything in memory, every method's critical
// section its synchronous body. It carries the semantics the conformance
// suite holds the embedded SQLite store and the Postgres adapter to, and it
// is what gateway tests compose when they need a store without a file.
//
// Values are copied through JSON on the way in and out, as a database would,
// so a caller mutating what it passed or got back never changes stored state.

import {
  AccessRecordConflictError,
  AccessStoreUnavailableError,
  AccessUniqueConflictError,
  type AccessChanges,
  type AccessCommitResult,
  type AccessStore,
  type EphemeralDraft,
  type EphemeralRecord,
  type EphemeralStore,
  type KeyUsageStore,
  type StoredAccessKey,
  type StoredEntity,
} from './access-store.js';
import {
  ACCESS_KEY_NAMESPACE,
  DEFAULT_ACCESS_CHANGE_LOG_RETENTION,
  accessChangeRefs,
  assertAccessEntityQuery,
  assertAccessKeyIds,
  assertAccessNonce,
  assertAccessTarget,
  assertAccessTimestamp,
  assertAccessWriteBatch,
  assertChangeLogRetention,
  assertCommitPlannedOn,
  assertEphemeralDraftShape,
  assertEphemeralDraftTarget,
  assertKeyUsageEntries,
  assertLimit,
  assertNamespaces,
  changeLogCovers,
  entityRecordId,
  foldAccessChanges,
  type AccessChangeLogRetention,
  type AccessChangeRef,
} from './access-store-support.js';

export interface InMemoryAccessStoreOptions {
  /** The store clock: change-log age and ephemeral liveness for the calls that take no `now`. */
  readonly now?: () => number;
  readonly changeLogRetention?: AccessChangeLogRetention;
  readonly location?: string;
}

interface ChangeEntry {
  readonly revision: number;
  readonly nonce: string;
  readonly committedAt: number;
  readonly refs: readonly AccessChangeRef[];
}

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function ephemeralId(namespace: string, kind: string, id: string): string {
  return `${namespace}\u0000${kind}\u0000${id}`;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareEntities(left: StoredEntity, right: StoredEntity): number {
  return compareText(left.namespace, right.namespace) || compareText(left.kind, right.kind) || compareText(left.id, right.id);
}

export function createInMemoryAccessStore(options: InMemoryAccessStoreOptions = {}): AccessStore {
  const now = options.now ?? Date.now;
  const retention = options.changeLogRetention ?? DEFAULT_ACCESS_CHANGE_LOG_RETENTION;
  assertChangeLogRetention(retention);
  const location = options.location ?? 'memory://access';
  const storeId = globalThis.crypto.randomUUID();

  let revision = 0;
  let closed = false;
  const keys = new Map<string, StoredAccessKey>();
  const entities = new Map<string, StoredEntity>();
  const changes: ChangeEntry[] = [];
  const usageRows = new Map<string, Map<number, string>>();
  const ephemeralRows = new Map<string, EphemeralRecord>();

  function open(): void {
    if (closed) throw new AccessStoreUnavailableError('access store is closed');
  }

  function pruneChangeLog(): void {
    const newestPrunable = revision - retention.minEntries;
    const cutoff = now() - retention.maxAgeMs;
    // Drop a prefix only, so the retained log stays contiguous even if the
    // clock stepped backwards between commits.
    let through = -1;
    for (const entry of changes) if (entry.revision <= newestPrunable && entry.committedAt < cutoff) through = entry.revision;
    while (changes.length > 0 && changes[0]!.revision <= through) changes.shift();
  }

  function liveEphemeral(key: string, at: string): EphemeralRecord | undefined {
    const record = ephemeralRows.get(key);
    return record !== undefined && record.expiresAt > at ? record : undefined;
  }

  function storeClock(): string {
    return new Date(now()).toISOString();
  }

  function writeEphemeral(draft: EphemeralDraft, version: number): EphemeralRecord {
    const record: EphemeralRecord = { ...copy(draft), version };
    ephemeralRows.set(ephemeralId(draft.namespace, draft.kind, draft.id), record);
    return copy(record);
  }

  const usage: KeyUsageStore = {
    async touch(entries) {
      open();
      assertKeyUsageEntries(entries);
      for (const entry of entries) {
        // A late touch for a purged or unknown key is dropped rather than
        // leaving a usage row no key owns.
        if (!keys.has(entry.keyId)) continue;
        const generations = usageRows.get(entry.keyId) ?? new Map<number, string>();
        const previous = generations.get(entry.generation);
        if (previous === undefined || entry.lastUsedAt > previous) generations.set(entry.generation, entry.lastUsedAt);
        usageRows.set(entry.keyId, generations);
      }
    },
    async read(keyIds) {
      open();
      assertAccessKeyIds(keyIds);
      const result = new Map<string, readonly { generation: number; lastUsedAt: string }[]>();
      for (const keyId of keyIds) {
        const generations = usageRows.get(keyId);
        if (generations === undefined || generations.size === 0) continue;
        result.set(keyId, [...generations].sort(([left], [right]) => left - right).map(([generation, lastUsedAt]) => ({ generation, lastUsedAt })));
      }
      return result;
    },
  };

  const ephemeral: EphemeralStore = {
    async get(namespace, kind, id, at) {
      open();
      assertAccessTarget(namespace, kind, id);
      assertAccessTimestamp(at, 'now');
      const record = liveEphemeral(ephemeralId(namespace, kind, id), at);
      return record === undefined ? undefined : copy(record);
    },
    async put(draft) {
      open();
      assertEphemeralDraftShape(draft);
      const previous = ephemeralRows.get(ephemeralId(draft.namespace, draft.kind, draft.id));
      return writeEphemeral(draft, (previous?.version ?? 0) + 1);
    },
    async putIfAbsent(draft) {
      open();
      assertEphemeralDraftShape(draft);
      const key = ephemeralId(draft.namespace, draft.kind, draft.id);
      if (liveEphemeral(key, storeClock()) !== undefined) return undefined;
      return writeEphemeral(draft, (ephemeralRows.get(key)?.version ?? 0) + 1);
    },
    async compareAndSet(namespace, kind, id, expectedVersion, next, expectedExpiresAt) {
      open();
      assertAccessTarget(namespace, kind, id);
      if (next !== null) assertEphemeralDraftTarget(next, namespace, kind, id);
      if (expectedExpiresAt !== undefined) assertAccessTimestamp(expectedExpiresAt, 'expectedExpiresAt');
      const key = ephemeralId(namespace, kind, id);
      const current = liveEphemeral(key, storeClock());
      if (current === undefined || current.version !== expectedVersion || (expectedExpiresAt !== undefined && current.expiresAt !== expectedExpiresAt)) return false;
      if (next === null) ephemeralRows.delete(key);
      else writeEphemeral(next, current.version + 1);
      return true;
    },
    async replace(namespace, kind, oldId, expectedVersion, next) {
      open();
      assertAccessTarget(namespace, kind, oldId);
      assertEphemeralDraftTarget(next, namespace, kind);
      const at = storeClock();
      const oldKey = ephemeralId(namespace, kind, oldId);
      const current = liveEphemeral(oldKey, at);
      if (current === undefined || current.version !== expectedVersion) return false;
      if (next.id === oldId) {
        writeEphemeral(next, current.version + 1);
        return true;
      }
      const newKey = ephemeralId(namespace, kind, next.id);
      if (liveEphemeral(newKey, at) !== undefined) return false;
      ephemeralRows.delete(oldKey);
      writeEphemeral(next, (ephemeralRows.get(newKey)?.version ?? 0) + 1);
      return true;
    },
    async listByParent(namespace, kind, parentId, at, limit) {
      open();
      assertAccessTarget(namespace, kind, parentId, 'parentId');
      assertAccessTimestamp(at, 'now');
      assertLimit(limit);
      return [...ephemeralRows.values()]
        .filter((record) => record.namespace === namespace && record.kind === kind && record.parentId === parentId && record.expiresAt > at)
        .sort((left, right) => compareText(left.id, right.id))
        .slice(0, limit)
        .map(copy);
    },
    async deleteByParent(namespace, kind, parentId) {
      open();
      assertAccessTarget(namespace, kind, parentId, 'parentId');
      let deleted = 0;
      for (const [key, record] of ephemeralRows) {
        if (record.namespace === namespace && record.kind === kind && record.parentId === parentId) {
          ephemeralRows.delete(key);
          deleted += 1;
        }
      }
      return deleted;
    },
    async pruneExpired(at, limit) {
      open();
      assertAccessTimestamp(at, 'now');
      assertLimit(limit);
      const expired = [...ephemeralRows]
        .filter(([, record]) => record.expiresAt <= at)
        .sort(([, left], [, right]) => compareText(left.expiresAt, right.expiresAt))
        .slice(0, limit);
      for (const [key] of expired) ephemeralRows.delete(key);
      return expired.length;
    },
  };

  return {
    location,
    async revision() {
      open();
      return { storeId, revision };
    },
    async load({ namespaces }) {
      open();
      assertNamespaces(namespaces);
      const wanted = new Set(namespaces);
      return {
        storeId,
        revision,
        keys: wanted.has(ACCESS_KEY_NAMESPACE) ? [...keys.values()].sort((left, right) => compareText(left.keyId, right.keyId)).map(copy) : [],
        entities: [...entities.values()].filter((entity) => wanted.has(entity.namespace)).sort(compareEntities).map(copy),
      };
    },
    async entityNamespaces() {
      open();
      return [...new Set([...entities.values()].map((entity) => entity.namespace))].sort(compareText);
    },
    async changesSince(since, { namespaces }): Promise<AccessChanges | { readonly reset: true }> {
      open();
      assertNamespaces(namespaces);
      if (!changeLogCovers(since, revision, changes[0]?.revision)) return { reset: true };
      const folded = foldAccessChanges(changes.filter((entry) => entry.revision > since).map((entry) => entry.refs), namespaces);
      return {
        revision,
        keys: folded.keys.map((keyId) => copy(keys.get(keyId)!)),
        entities: folded.entities.map((ref) => copy(entities.get(entityRecordId(ref))!)),
        purgedKeys: folded.purgedKeys,
        purgedEntities: folded.purgedEntities,
      };
    },
    async committed(nonce) {
      open();
      assertAccessNonce(nonce);
      return changes.some((entry) => entry.nonce === nonce);
    },
    async commit(nonce, ops, commitOptions): Promise<AccessCommitResult> {
      open();
      assertAccessWriteBatch(nonce, ops, commitOptions);
      assertCommitPlannedOn(commitOptions, { storeId, revision });
      if (changes.some((entry) => entry.nonce === nonce)) throw new AccessRecordConflictError(`nonce:${nonce}`, 'a commit with this nonce already landed');
      // Stage against an overlay so a refusal part-way leaves nothing behind.
      const stagedKeys = new Map<string, StoredAccessKey | null>();
      // A purge drops the key's last-use rows even when a later op in the
      // batch re-creates the id: the new key has never been used.
      const purgedKeyIds = new Set<string>();
      const stagedEntities = new Map<string, StoredEntity | null>();
      const recordRevisions = new Map<string, number>();
      const keyNow = (keyId: string) => (stagedKeys.has(keyId) ? stagedKeys.get(keyId) ?? undefined : keys.get(keyId));
      const entityNow = (id: string) => (stagedEntities.has(id) ? stagedEntities.get(id) ?? undefined : entities.get(id));
      // The ids holding each unique key, built on the first check and moved
      // with each staged write, so a commit of many writes is not a scan of
      // every entity per write.
      const slotOf = (entity: StoredEntity) => `${entity.namespace}\u0000${entity.kind}\u0000${entity.uniqueKey}`;
      let holders: Map<string, Set<string>> | undefined;
      const hold = (id: string, entity: StoredEntity | undefined) => {
        if (holders === undefined || entity === undefined || entity.uniqueKey === null || entity.deletedAt !== null) return;
        const slot = slotOf(entity);
        const ids = holders.get(slot);
        if (ids === undefined) holders.set(slot, new Set([id]));
        else ids.add(id);
      };
      const stageEntity = (id: string, next: StoredEntity | null) => {
        const before = entityNow(id);
        if (holders !== undefined && before !== undefined && before.uniqueKey !== null) holders.get(slotOf(before))?.delete(id);
        stagedEntities.set(id, next);
        hold(id, next ?? undefined);
      };
      const liveHolder = (candidate: StoredEntity): StoredEntity | undefined => {
        if (holders === undefined) {
          holders = new Map();
          for (const id of new Set([...entities.keys(), ...stagedEntities.keys()])) hold(id, entityNow(id));
        }
        for (const id of holders.get(slotOf(candidate)) ?? []) {
          const entity = entityNow(id);
          if (entity !== undefined && entity.deletedAt === null && entity.uniqueKey === candidate.uniqueKey && entity.id !== candidate.id) return entity;
        }
        return undefined;
      };
      for (const op of ops) {
        if (op.op === 'put_key' || op.op === 'purge_key') {
          const keyId = op.op === 'put_key' ? op.key.keyId : op.keyId;
          const before = keyNow(keyId);
          const matches = op.expectedRevision === null ? before === undefined : before?.recordRevision === op.expectedRevision;
          if (!matches) throw new AccessRecordConflictError(keyId);
          if (op.op === 'purge_key') {
            stagedKeys.set(keyId, null);
            purgedKeyIds.add(keyId);
            recordRevisions.delete(keyId);
            continue;
          }
          const next: StoredAccessKey = { ...copy(op.key), recordRevision: (before?.recordRevision ?? 0) + 1 };
          stagedKeys.set(keyId, next);
          recordRevisions.set(keyId, next.recordRevision);
          continue;
        }
        const ref = op.op === 'put_entity' ? op.entity : op;
        const id = entityRecordId(ref);
        const before = entityNow(id);
        const matches = op.expectedRevision === null ? before === undefined : before?.recordRevision === op.expectedRevision;
        if (!matches) throw new AccessRecordConflictError(id);
        if (op.op === 'purge_entity') {
          stageEntity(id, null);
          recordRevisions.delete(id);
          continue;
        }
        const next: StoredEntity = { ...copy(op.entity), recordRevision: (before?.recordRevision ?? 0) + 1 };
        if (next.uniqueKey !== null && next.deletedAt === null && liveHolder(next) !== undefined) {
          throw new AccessUniqueConflictError(next.namespace, next.kind, next.uniqueKey);
        }
        stageEntity(id, next);
        recordRevisions.set(id, next.recordRevision);
      }
      for (const [keyId, key] of stagedKeys) {
        if (key === null) keys.delete(keyId);
        else keys.set(keyId, key);
      }
      for (const keyId of purgedKeyIds) usageRows.delete(keyId);
      for (const [id, entity] of stagedEntities) {
        if (entity === null) entities.delete(id);
        else entities.set(id, entity);
      }
      revision += 1;
      changes.push({ revision, nonce, committedAt: now(), refs: accessChangeRefs(ops) });
      pruneChangeLog();
      return { storeId, revision, recordRevisions };
    },
    async getKey(keyId) {
      open();
      assertAccessKeyIds([keyId]);
      const key = keys.get(keyId);
      return key === undefined ? undefined : copy(key);
    },
    async getEntity(namespace, kind, id) {
      open();
      assertAccessTarget(namespace, kind, id);
      const entity = entities.get(entityRecordId({ namespace, kind, id }));
      return entity === undefined ? undefined : copy(entity);
    },
    async listEntities(namespace, kind, query) {
      open();
      assertAccessEntityQuery(namespace, kind, query);
      return [...entities.values()]
        .filter((entity) => entity.namespace === namespace && entity.kind === kind && entity.deletedAt === null
          && (query.parentId === undefined || entity.parentId === query.parentId)
          && (query.status === undefined || entity.status === query.status)
          && (query.afterId === undefined || entity.id > query.afterId))
        .sort((left, right) => compareText(left.id, right.id))
        .slice(0, query.limit)
        .map(copy);
    },
    usage,
    ephemeral,
    async close() {
      closed = true;
    },
  };
}
