import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AccessRecordConflictError,
  AccessStoreUnavailableError,
  AccessUniqueConflictError,
  type AccessStore,
  type AccessStoreRevision,
  type AccessWriteOp,
  type EphemeralDraft,
  type StoredAccessKey,
  type StoredEntity,
} from '../access-store.js';
import { DEFAULT_ACCESS_CHANGE_LOG_RETENTION, type AccessChangeLogRetention } from '../access-store-support.js';

// The suite every access store backend runs: the in-memory reference, the
// embedded SQLite store and the Postgres adapter. It pins what the service
// and the replicas rely on — one atomic, serialised, revisioned commit with a
// nonce, which can be held to the revision it was planned on; exact
// round-trips; conflicts that leave nothing behind; a change log a follower
// can fold; filters evaluated in the store; last-use max-merge; and the
// ephemeral store's single-winner operations.

export interface AccessStoreConformanceOptions {
  /** The store clock (epoch ms): change-log age, and ephemeral liveness for the calls that take no `now`. */
  readonly now: () => number;
  readonly changeLogRetention: AccessChangeLogRetention;
}

export interface AccessStoreConformanceFactory {
  /** A fresh, empty store for each call. */
  (options: AccessStoreConformanceOptions): Promise<AccessStore>;
}

type KeyDraft = Omit<StoredAccessKey, 'recordRevision'>;
type EntityDraft = Omit<StoredEntity, 'recordRevision'>;

const T0 = '2026-03-01T00:00:00.000Z';
const T1 = '2026-03-02T00:00:00.000Z';
const T2 = '2026-03-03T00:00:00.000Z';
const T3 = '2026-03-04T00:00:00.000Z';
const VERIFIER = `hmac1:v1:${'ab'.repeat(32)}`;
const ALL = ['access', 'identity', 'limits', 'workspaces'];

/** Key ids sort like ULIDs: fixed width, so a larger n is a newer key. */
export function conformanceKeyId(n: number): string {
  return `01J${String(n).padStart(23, '0')}`;
}

export function conformanceKey(overrides: Partial<KeyDraft> = {}): KeyDraft {
  return {
    keyId: conformanceKeyId(1),
    type: 'inference',
    name: 'key',
    description: null,
    status: 'active',
    owner: { kind: 'personal', userId: 'usr_admin', workspaceId: null },
    createdAt: T0,
    createdBy: { kind: 'user', id: 'usr_admin' },
    updatedAt: T0,
    expiresAt: null,
    disabledAt: null,
    revokedAt: null,
    revokedReason: null,
    allowedModels: null,
    allowedProviders: null,
    grants: null,
    preset: null,
    limits: {},
    tags: [],
    extensions: {},
    secrets: [{ generation: 0, format: 'v2', verifier: VERIFIER, createdAt: T0, notAfter: null, retiredAt: null }],
    heldBy: { userId: 'usr_admin', viaKeyId: null, label: null },
    ...overrides,
  };
}

export function conformanceEntity(overrides: Partial<EntityDraft> = {}): EntityDraft {
  return {
    namespace: 'identity',
    kind: 'user',
    id: 'usr_1',
    uniqueKey: null,
    parentId: null,
    status: 'active',
    body: { displayName: 'Priya' },
    createdAt: T0,
    updatedAt: T0,
    deletedAt: null,
    ...overrides,
  };
}

function putKey(key: KeyDraft, expectedRevision: number | null = null): AccessWriteOp {
  return { op: 'put_key', key, expectedRevision };
}

function putEntity(entity: EntityDraft, expectedRevision: number | null = null): AccessWriteOp {
  return { op: 'put_entity', entity, expectedRevision };
}

function session(id: string, overrides: Partial<EphemeralDraft> = {}): EphemeralDraft {
  return { namespace: 'identity', kind: 'session', id, parentId: 'usr_1', body: { method: 'password' }, expiresAt: '2026-03-01T01:00:00.000Z', ...overrides };
}

const BEFORE_EXPIRY = '2026-03-01T00:30:00.000Z';
const AT_EXPIRY = '2026-03-01T01:00:00.000Z';

function recordConflict(record: string) {
  return (error: unknown) => error instanceof AccessRecordConflictError && error.record === record;
}

/** No key and no entity, soft-deleted or not, in any namespace the suite writes. */
async function assertHoldsNothing(store: AccessStore): Promise<void> {
  const { keys, entities } = await store.load({ namespaces: ALL });
  assert.deepEqual({ keys, entities }, { keys: [], entities: [] });
}

export function describeAccessStoreConformance(label: string, factory: AccessStoreConformanceFactory): void {
  async function withStore(
    run: (store: AccessStore, clock: { ms: number }) => Promise<void>,
    retention: AccessChangeLogRetention = DEFAULT_ACCESS_CHANGE_LOG_RETENTION,
  ): Promise<void> {
    const clock = { ms: Date.parse(T0) };
    const store = await factory({ now: () => clock.ms, changeLogRetention: retention });
    try {
      await run(store, clock);
    } finally {
      await store.close();
    }
  }

  describe(`access store conformance: ${label}`, () => {
    it('starts empty at revision 0 with a stable store id', () => withStore(async (store) => {
      const first = await store.revision();
      assert.equal(first.revision, 0);
      assert.ok(typeof first.storeId === 'string' && first.storeId.length > 0);
      assert.deepEqual(await store.revision(), first);
      assert.deepEqual(await store.load({ namespaces: ALL }), { storeId: first.storeId, revision: 0, keys: [], entities: [] });
      assert.deepEqual(await store.changesSince(0, { namespaces: ALL }), { revision: 0, keys: [], entities: [], purgedKeys: [], purgedEntities: [] });
      assert.equal(typeof store.location, 'string');
    }));

    it('commits a key: the revision moves by one and the nonce is recorded', () => withStore(async (store) => {
      const { storeId } = await store.revision();
      const key = conformanceKey();
      const created = await store.commit('nonce-1', [putKey(key)]);
      assert.equal(created.storeId, storeId);
      assert.equal(created.revision, 1);
      assert.deepEqual([...created.recordRevisions], [[key.keyId, 1]]);
      assert.equal(await store.committed('nonce-1'), true);
      assert.equal(await store.committed('nonce-2'), false);
      assert.deepEqual(await store.getKey(key.keyId), { ...key, recordRevision: 1 });

      const renamed = await store.commit('nonce-2', [putKey({ ...key, name: 'renamed', updatedAt: T1 }, 1)]);
      assert.equal(renamed.revision, 2);
      assert.deepEqual([...renamed.recordRevisions], [[key.keyId, 2]]);
      assert.equal((await store.getKey(key.keyId))?.name, 'renamed');
      assert.deepEqual(await store.revision(), { storeId, revision: 2 });
    }));

    it('round-trips every field exactly: null against empty, timestamps, JSON and secret order', () => withStore(async (store) => {
      const full = conformanceKey({
        keyId: conformanceKeyId(2),
        type: 'management',
        name: 'CI — ünïcode ✓ "quoted" 🔑',
        description: 'rotates weekly',
        status: 'disabled',
        owner: { kind: 'service', userId: null, workspaceId: 'ws_1' },
        createdBy: { kind: 'management_key', id: conformanceKeyId(9) },
        updatedAt: T1,
        expiresAt: T3,
        disabledAt: T1,
        grants: [{ permissions: ['inference_keys.read'], scope: { workspaceIds: ['ws_1'] } }],
        preset: 'viewer',
        limits: { rpm: 60, nested: { absent: null } },
        tags: ['ci', 'prod'],
        extensions: { workspaces: { note: null, ratio: 1.5, list: [1, 'two', false, null, { deep: {} }] } },
        secrets: [
          { generation: 0, format: 'v1', verifier: null, createdAt: T0, notAfter: T1, retiredAt: T1 },
          { generation: 1, format: 'v2', verifier: `${VERIFIER}0`, createdAt: T1, notAfter: T2, retiredAt: null },
          { generation: 3, format: 'v2', verifier: `${VERIFIER}1`, createdAt: T2, notAfter: null, retiredAt: null },
        ],
        heldBy: { userId: null, viaKeyId: conformanceKeyId(9), label: 'CI vault' },
      });
      const bare = conformanceKey({ keyId: conformanceKeyId(3), allowedModels: [], secrets: [], heldBy: null, owner: { kind: 'none', userId: null, workspaceId: null }, createdBy: { kind: 'master_key', id: null } });
      const scoped = conformanceKey({ keyId: conformanceKeyId(4), allowedModels: ['aa/fast', 'fixture-vendor/fixture-model'], allowedProviders: ['fixture-provider-a', 'fixture-provider-b'], heldBy: { userId: 'usr_1', viaKeyId: null, label: null } });
      const revoked = conformanceKey({
        keyId: conformanceKeyId(5),
        status: 'revoked',
        revokedAt: T2,
        revokedReason: 'compromised',
        secrets: [{ generation: 0, format: 'v2', verifier: null, createdAt: T0, notAfter: null, retiredAt: T2 }],
      });
      const entity = conformanceEntity({
        id: 'usr_2',
        uniqueKey: 'email:priya@example.test',
        parentId: 'usr_owner',
        status: null,
        body: { a: null, empty: {}, list: [1, 2.5, -3, 'x', true, null, { deep: [] }], text: 'ünïcode "quoted" \\ back\nline' },
        updatedAt: T1,
      });
      const tombstone = conformanceEntity({ namespace: 'workspaces', kind: 'owner', id: 'own_1', status: null, body: { '🔑': '𝄞' }, createdAt: '0001-01-01T00:00:00.000Z', deletedAt: T2 });
      await store.commit('round-trip', [putKey(full), putKey(bare), putKey(scoped), putKey(revoked), putEntity(entity), putEntity(tombstone)]);

      for (const key of [full, bare, scoped, revoked]) assert.deepEqual(await store.getKey(key.keyId), { ...key, recordRevision: 1 });
      assert.deepEqual(await store.getEntity('identity', 'user', 'usr_2'), { ...entity, recordRevision: 1 });
      assert.deepEqual(await store.getEntity('workspaces', 'owner', 'own_1'), { ...tombstone, recordRevision: 1 });
      const loaded = await store.load({ namespaces: ALL });
      assert.deepEqual(loaded.keys, [full, bare, scoped, revoked].map((key) => ({ ...key, recordRevision: 1 })));
      assert.deepEqual(loaded.entities, [{ ...entity, recordRevision: 1 }, { ...tombstone, recordRevision: 1 }]);
    }));

    it('treats verifiers as opaque: any hmac1 value comes back unchanged', () => withStore(async (store) => {
      const verifiers = ['hmac1:', 'hmac1:v9:not hex at all', `hmac1:v1:${'Z'.repeat(500)}`];
      const key = conformanceKey({
        secrets: verifiers.map((verifier, generation) => ({ generation, format: 'v2' as const, verifier, createdAt: T0, notAfter: null, retiredAt: null })),
      });
      await store.commit('opaque', [putKey(key)]);
      assert.deepEqual((await store.getKey(key.keyId))?.secrets.map((secret) => secret.verifier), verifiers);
    }));

    it('refuses a stale, missing or unexpected expected revision and changes nothing', () => withStore(async (store) => {
      const key = conformanceKey();
      const entity = conformanceEntity();
      await store.commit('setup', [putKey(key), putEntity(entity)]);
      const entityId = 'identity/user/usr_1';
      await assert.rejects(store.commit('stale-key', [putKey({ ...key, name: 'x' }, 2)]), recordConflict(key.keyId));
      await assert.rejects(store.commit('exists-key', [putKey({ ...key, name: 'x' })]), recordConflict(key.keyId));
      await assert.rejects(store.commit('absent-key', [putKey(conformanceKey({ keyId: conformanceKeyId(2) }), 1)]), recordConflict(conformanceKeyId(2)));
      await assert.rejects(store.commit('stale-purge', [{ op: 'purge_key', keyId: key.keyId, expectedRevision: 7 }]), recordConflict(key.keyId));
      await assert.rejects(store.commit('stale-entity', [putEntity({ ...entity, status: 'disabled' }, 3)]), recordConflict(entityId));
      await assert.rejects(store.commit('exists-entity', [putEntity(entity)]), recordConflict(entityId));
      await assert.rejects(store.commit('absent-purge', [{ op: 'purge_entity', namespace: 'identity', kind: 'user', id: 'usr_9', expectedRevision: 1 }]), recordConflict('identity/user/usr_9'));
      assert.equal((await store.revision()).revision, 1);
      assert.deepEqual(await store.getKey(key.keyId), { ...key, recordRevision: 1 });
      assert.deepEqual(await store.getEntity('identity', 'user', 'usr_1'), { ...entity, recordRevision: 1 });
      assert.equal(await store.getKey(conformanceKeyId(2)), undefined);
      for (const nonce of ['stale-key', 'exists-key', 'absent-key', 'stale-purge', 'stale-entity', 'exists-entity', 'absent-purge']) {
        assert.equal(await store.committed(nonce), false, nonce);
      }
    }));

    it('applies a batch atomically: a refused op leaves no op of its batch behind', () => withStore(async (store) => {
      const holder = conformanceEntity({ uniqueKey: 'email:priya@example.test' });
      await store.commit('setup', [putEntity(holder)]);
      const newKey = conformanceKey({ keyId: conformanceKeyId(2) });
      const rival = conformanceEntity({ id: 'usr_2', uniqueKey: 'email:priya@example.test' });
      await assert.rejects(store.commit('unique', [putKey(newKey), putEntity(rival)]), (error: unknown) => {
        assert.ok(error instanceof AccessUniqueConflictError);
        assert.equal(error.namespace, 'identity');
        assert.equal(error.kind, 'user');
        assert.equal(error.uniqueKey, 'email:priya@example.test');
        return true;
      });
      await assert.rejects(
        store.commit('late-conflict', [putKey(newKey), putEntity(conformanceEntity({ id: 'usr_3' })), putEntity({ ...holder, status: 'x' }, 4)]),
        recordConflict('identity/user/usr_1'),
      );
      assert.equal((await store.revision()).revision, 1);
      assert.equal(await store.getKey(newKey.keyId), undefined);
      assert.equal(await store.getEntity('identity', 'user', 'usr_2'), undefined);
      assert.equal(await store.getEntity('identity', 'user', 'usr_3'), undefined);
      assert.equal(await store.committed('unique'), false);
      assert.deepEqual(await store.changesSince(1, { namespaces: ALL }), { revision: 1, keys: [], entities: [], purgedKeys: [], purgedEntities: [] });
    }));

    it('holds a unique key among live rows of one namespace and kind; deletion frees it', () => withStore(async (store) => {
      const unique = 'email:priya@example.test';
      const first = conformanceEntity({ uniqueKey: unique });
      await store.commit('first', [
        putEntity(first),
        putEntity(conformanceEntity({ kind: 'invite', id: 'inv_1', uniqueKey: unique })),
        putEntity(conformanceEntity({ namespace: 'workspaces', id: 'usr_1', uniqueKey: unique })),
        putEntity(conformanceEntity({ id: 'usr_nulls_1' })),
        putEntity(conformanceEntity({ id: 'usr_nulls_2' })),
      ]);
      const holder = async () => (await store.load({ namespaces: ['identity'] })).entities
        .find((entity) => entity.kind === 'user' && entity.uniqueKey === unique && entity.deletedAt === null)?.id;
      assert.equal(await holder(), 'usr_1');
      // Rewriting the holder with its own key is not a conflict.
      await store.commit('keep', [putEntity({ ...first, status: 'disabled' }, 1)]);
      await assert.rejects(store.commit('taken', [putEntity(conformanceEntity({ id: 'usr_2', uniqueKey: unique }))]), AccessUniqueConflictError);

      await store.commit('soft-delete', [putEntity({ ...first, status: 'disabled', deletedAt: T1 }, 2)]);
      assert.equal(await holder(), undefined);
      assert.equal((await store.getEntity('identity', 'user', 'usr_1'))?.deletedAt, T1, 'a soft-deleted row is still readable by id');
      await store.commit('second', [putEntity(conformanceEntity({ id: 'usr_2', uniqueKey: unique }))]);
      assert.equal(await holder(), 'usr_2');

      await store.commit('purge', [{ op: 'purge_entity', namespace: 'identity', kind: 'user', id: 'usr_2', expectedRevision: 1 }]);
      await store.commit('third', [putEntity(conformanceEntity({ id: 'usr_3', uniqueKey: unique }))]);
      assert.equal(await holder(), 'usr_3');

      // Ops apply in order: releasing a key earlier in a batch frees it for a later op.
      await store.commit('move', [
        putEntity({ ...conformanceEntity({ id: 'usr_3' }), uniqueKey: null }, 1),
        putEntity(conformanceEntity({ id: 'usr_4', uniqueKey: unique })),
      ]);
      assert.equal(await holder(), 'usr_4');
    }));

    it('applies the ops of one batch in order', () => withStore(async (store) => {
      const entity = conformanceEntity();
      const key = conformanceKey();
      const result = await store.commit('ordered', [putEntity(entity), putEntity({ ...entity, status: 'disabled' }, 1), putKey(key), { op: 'purge_key', keyId: key.keyId, expectedRevision: 1 }]);
      assert.equal(result.revision, 1);
      assert.deepEqual([...result.recordRevisions], [['identity/user/usr_1', 2]]);
      assert.equal((await store.getEntity('identity', 'user', 'usr_1'))?.status, 'disabled');
      assert.equal(await store.getKey(key.keyId), undefined);
    }));

    it('refuses a reused nonce and writes nothing', () => withStore(async (store) => {
      await store.commit('once', [putKey(conformanceKey())]);
      await assert.rejects(store.commit('once', [putKey(conformanceKey({ keyId: conformanceKeyId(2) }))]), AccessRecordConflictError);
      assert.equal((await store.revision()).revision, 1);
      assert.equal(await store.getKey(conformanceKeyId(2)), undefined);
    }));

    it('refuses an empty batch and structurally invalid records before writing', () => withStore(async (store) => {
      const invalid: readonly AccessWriteOp[] = [
        putKey(conformanceKey({ grants: [] })),
        putKey(conformanceKey({ type: 'management' })),
        putKey(conformanceKey({ type: 'management', grants: [], allowedModels: ['aa/fast'] })),
        putKey(conformanceKey({ type: 'management', grants: [], allowedProviders: ['fixture-provider-a'] })),
        putKey(conformanceKey({ allowedProviders: [] })),
        putKey(conformanceKey({ allowedProviders: ['fixture-provider-a', 'fixture-provider-a'] })),
        putKey(conformanceKey({ status: 'revoked' })),
        putKey(conformanceKey({ createdAt: '2026-03-01T00:00:00Z' })),
        putKey(conformanceKey({ secrets: [{ generation: 0, format: 'v2', verifier: 'sha256:abc', createdAt: T0, notAfter: null, retiredAt: null }] })),
        putKey(conformanceKey({ secrets: [
          { generation: 1, format: 'v2', verifier: VERIFIER, createdAt: T0, notAfter: null, retiredAt: null },
          { generation: 0, format: 'v2', verifier: null, createdAt: T0, notAfter: null, retiredAt: null },
        ] })),
        putEntity(conformanceEntity({ namespace: 'Bad-Namespace' })),
        putEntity(conformanceEntity({ body: [] as unknown as StoredEntity['body'] })),
        putEntity(conformanceEntity({ updatedAt: 'yesterday' })),
      ];
      await assert.rejects(store.commit('empty', []), TypeError);
      for (const [index, op] of invalid.entries()) await assert.rejects(store.commit(`invalid-${index}`, [op]), TypeError, `op ${index}`);
      const plannedOn = [{ storeId: '', revision: 0 }, { storeId: 'store', revision: -1 }, { storeId: 'store', revision: 1.5 }, null];
      for (const [index, planned] of plannedOn.entries()) {
        await assert.rejects(store.commit(`planned-${index}`, [putKey(conformanceKey())], { plannedOn: planned as AccessStoreRevision }), TypeError, `plannedOn ${index}`);
      }
      assert.equal((await store.revision()).revision, 0);
      await assertHoldsNothing(store);
    }));

    it('refuses text a backend would not return unchanged, and key ids shaped like entity ids, before writing', () => withStore(async (store) => {
      // node:sqlite reads text back cut at a NUL and turns a lone surrogate
      // into U+FFFD; Postgres refuses a NUL, and year 0000, outright.
      const invalid: readonly AccessWriteOp[] = [
        putKey(conformanceKey({ name: 'a\u0000b' })),
        putKey(conformanceKey({ name: 'lone \ud800 high' })),
        putKey(conformanceKey({ description: 'lone \udc00 low' })),
        putKey(conformanceKey({ owner: { kind: 'personal', userId: 'usr\u0000', workspaceId: null } })),
        putKey(conformanceKey({ allowedModels: ['aa/fast\u0000'] })),
        putKey(conformanceKey({ tags: ['\ud800'] })),
        putKey(conformanceKey({ limits: { 'k\u0000': 1 } })),
        putKey(conformanceKey({ extensions: { workspaces: { note: 'x\u0000y' } } })),
        putKey(conformanceKey({ createdAt: '0000-01-01T00:00:00.000Z' })),
        putKey(conformanceKey({ keyId: 'identity/user/usr_1' })),
        { op: 'purge_key', keyId: 'identity/user/usr_1', expectedRevision: 1 },
        putEntity(conformanceEntity({ uniqueKey: 'email:priya@example.test\u0000' })),
        putEntity(conformanceEntity({ id: 'usr_\ud83d' })),
        putEntity(conformanceEntity({ body: { text: 'x\udfff' } })),
        putEntity(conformanceEntity({ body: { list: [{ ['\u0000']: true }] } })),
        putEntity(conformanceEntity({ status: 'a\u0000' })),
      ];
      for (const [index, op] of invalid.entries()) await assert.rejects(store.commit(`text-${index}`, [op]), TypeError, `op ${index}`);
      await assert.rejects(store.commit('nonce\u0000', [putKey(conformanceKey())]), TypeError);
      await assert.rejects(store.ephemeral.put(session('ses_1', { body: { method: 'pass\u0000word' } })), TypeError);
      await assert.rejects(store.ephemeral.put(session('ses_\ud800')), TypeError);
      await assert.rejects(store.usage.touch([{ keyId: 'k\u0000', generation: 0, lastUsedAt: T1 }]), TypeError);
      assert.equal((await store.revision()).revision, 0);
      await assertHoldsNothing(store);
      assert.deepEqual(await store.ephemeral.listByParent('identity', 'session', 'usr_1', BEFORE_EXPIRY, 10), []);

      await assert.rejects(store.listEntities('identity', 'user', { parentId: 'usr\u0000', limit: 10 }), TypeError);
      await assert.rejects(store.getKey('k\u0000'), TypeError);
      await assert.rejects(store.getEntity('identity', 'user', 'usr\u0000'), TypeError);
      await assert.rejects(store.usage.read(['k\u0000']), TypeError);
      await assert.rejects(store.committed('n\u0000'), TypeError);
    }));

    it('serialises concurrent commits into consecutive revisions', () => withStore(async (store) => {
      const results = await Promise.all([1, 2, 3, 4, 5].map((n) => store.commit(`c-${n}`, [putKey(conformanceKey({ keyId: conformanceKeyId(n) }))])));
      assert.deepEqual(results.map((result) => result.revision).sort((a, b) => a - b), [1, 2, 3, 4, 5]);
      assert.equal((await store.revision()).revision, 5);
    }));

    it('lets exactly one of two writers of the same record revision win', () => withStore(async (store) => {
      const key = conformanceKey();
      await store.commit('setup', [putKey(key)]);
      const outcomes = await Promise.allSettled([
        store.commit('writer-a', [putKey({ ...key, name: 'a' }, 1)]),
        store.commit('writer-b', [putKey({ ...key, name: 'b' }, 1)]),
      ]);
      assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
      const refused = outcomes.find((outcome) => outcome.status === 'rejected');
      assert.ok(refused?.status === 'rejected' && refused.reason instanceof AccessRecordConflictError);
      assert.equal((await store.revision()).revision, 2);
      assert.equal((await store.getKey(key.keyId))?.recordRevision, 2);
    }));

    it('lands a commit that names the revision it was planned on only at that revision', () => withStore(async (store) => {
      await store.commit('setup', [putKey(conformanceKey())]);
      const planned = await store.revision();
      // Another writer lands first, writing nothing the stale batch writes.
      await store.commit('elsewhere', [putEntity(conformanceEntity())]);
      const fresh = conformanceKey({ keyId: conformanceKeyId(2) });
      await assert.rejects(store.commit('stale', [putKey(fresh)], { plannedOn: planned }), recordConflict(`revision:${planned.revision}`));
      const otherStore = { storeId: `${planned.storeId}-other`, revision: planned.revision + 1 };
      await assert.rejects(store.commit('other-store', [putKey(fresh)], { plannedOn: otherStore }), AccessRecordConflictError);
      assert.deepEqual(await store.revision(), { storeId: planned.storeId, revision: 2 });
      assert.equal(await store.getKey(fresh.keyId), undefined);
      assert.equal(await store.committed('stale'), false);
      assert.deepEqual(await store.changesSince(2, { namespaces: ALL }), { revision: 2, keys: [], entities: [], purgedKeys: [], purgedEntities: [] });

      assert.equal((await store.commit('current', [putKey(fresh)], { plannedOn: await store.revision() })).revision, 3);
      // Without `plannedOn` only each op's own expectation is checked.
      assert.equal((await store.commit('unplanned', [putKey(conformanceKey({ keyId: conformanceKeyId(3) }))])).revision, 4);
    }));

    it('lets exactly one of two commits planned on the same revision land', () => withStore(async (store) => {
      const planned = await store.revision();
      const outcomes = await Promise.allSettled([1, 2].map((n) => store.commit(`planned-${n}`, [putKey(conformanceKey({ keyId: conformanceKeyId(n) }))], { plannedOn: planned })));
      assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
      const refused = outcomes.find((outcome) => outcome.status === 'rejected');
      assert.ok(refused?.status === 'rejected' && refused.reason instanceof AccessRecordConflictError);
      assert.equal((await store.revision()).revision, 1);
      assert.equal((await store.load({ namespaces: ALL })).keys.length, 1);
    }));

    it('folds the change log into the current state of what changed, and purges, in order', () => withStore(async (store) => {
      const k1 = conformanceKey({ keyId: conformanceKeyId(1) });
      const k2 = conformanceKey({ keyId: conformanceKeyId(2) });
      const e1 = conformanceEntity({ id: 'usr_1' });
      const e2 = conformanceEntity({ namespace: 'workspaces', kind: 'owner', id: 'own_1' });
      const e3 = conformanceEntity({ id: 'usr_3' });
      await store.commit('c1', [putKey(k1), putEntity(e1)]);
      await store.commit('c2', [putKey(k2), putEntity(e2)]);
      await store.commit('c3', [putKey({ ...k1, name: 'renamed' }, 1), { op: 'purge_entity', namespace: 'identity', kind: 'user', id: 'usr_1', expectedRevision: 1 }]);
      await store.commit('c4', [putEntity({ ...e1, status: 'recreated' })]);

      assert.deepEqual(await store.changesSince(0, { namespaces: ALL }), {
        revision: 4,
        keys: [{ ...k2, recordRevision: 1 }, { ...k1, name: 'renamed', recordRevision: 2 }],
        entities: [{ ...e2, recordRevision: 1 }, { ...e1, status: 'recreated', recordRevision: 1 }],
        purgedKeys: [],
        purgedEntities: [],
      });
      assert.deepEqual(await store.changesSince(1, { namespaces: ['identity'] }), {
        revision: 4, keys: [], entities: [{ ...e1, status: 'recreated', recordRevision: 1 }], purgedKeys: [], purgedEntities: [],
      });
      assert.deepEqual(await store.changesSince(2, { namespaces: ['access', 'identity'] }), {
        revision: 4, keys: [{ ...k1, name: 'renamed', recordRevision: 2 }], entities: [{ ...e1, status: 'recreated', recordRevision: 1 }], purgedKeys: [], purgedEntities: [],
      });
      assert.deepEqual(await store.changesSince(2, { namespaces: ['identity'] }), {
        revision: 4, keys: [], entities: [{ ...e1, status: 'recreated', recordRevision: 1 }], purgedKeys: [], purgedEntities: [],
      });

      await store.commit('c5', [{ op: 'purge_key', keyId: k2.keyId, expectedRevision: 1 }]);
      await store.commit('c6', [putEntity(e3)]);
      await store.commit('c7', [{ op: 'purge_entity', namespace: 'identity', kind: 'user', id: 'usr_3', expectedRevision: 1 }, { op: 'purge_entity', namespace: 'identity', kind: 'user', id: 'usr_1', expectedRevision: 1 }]);
      assert.deepEqual(await store.changesSince(4, { namespaces: ALL }), {
        revision: 7,
        keys: [],
        entities: [],
        purgedKeys: [k2.keyId],
        purgedEntities: [{ namespace: 'identity', kind: 'user', id: 'usr_3' }, { namespace: 'identity', kind: 'user', id: 'usr_1' }],
      });
      assert.deepEqual(await store.changesSince(7, { namespaces: ALL }), { revision: 7, keys: [], entities: [], purgedKeys: [], purgedEntities: [] });
      assert.deepEqual(await store.changesSince(8, { namespaces: ALL }), { reset: true }, 'a follower ahead of the store follows another one');
    }));

    it('answers a follower behind the retained change log with a reset', () => withStore(async (store, clock) => {
      for (const n of [1, 2, 3]) await store.commit(`old-${n}`, [putKey(conformanceKey({ keyId: conformanceKeyId(n) }))]);
      // Everything is young, so the log keeps more than minEntries.
      assert.equal('reset' in (await store.changesSince(0, { namespaces: ALL })), false);
      clock.ms += 10_000;
      await store.commit('new-4', [putKey(conformanceKey({ keyId: conformanceKeyId(4) }))]);
      assert.deepEqual(await store.changesSince(0, { namespaces: ALL }), { reset: true });
      assert.deepEqual(await store.changesSince(1, { namespaces: ALL }), { reset: true });
      const kept = await store.changesSince(2, { namespaces: ALL });
      assert.ok(!('reset' in kept));
      assert.deepEqual(kept.keys.map((key) => key.keyId), [conformanceKeyId(3), conformanceKeyId(4)]);
      assert.equal(await store.committed('old-1'), false, 'reconcile only needs recent nonces');
      assert.equal(await store.committed('old-3'), true);
      assert.equal(await store.committed('new-4'), true);
    }, { minEntries: 2, maxAgeMs: 1_000 }));

    it('purges a key together with its secrets and last-use rows', () => withStore(async (store) => {
      const key = conformanceKey();
      await store.commit('setup', [putKey(key)]);
      await store.usage.touch([{ keyId: key.keyId, generation: 0, lastUsedAt: T1 }]);
      await store.commit('purge', [{ op: 'purge_key', keyId: key.keyId, expectedRevision: 1 }]);
      assert.equal(await store.getKey(key.keyId), undefined);
      assert.deepEqual([...(await store.usage.read([key.keyId]))], []);
      await store.usage.touch([{ keyId: key.keyId, generation: 0, lastUsedAt: T2 }]);
      assert.deepEqual([...(await store.usage.read([key.keyId]))], [], 'a late touch for a purged key is dropped');
      await assertHoldsNothing(store);
    }));

    it('drops a purged key\'s last use even when the same batch re-creates its id', () => withStore(async (store) => {
      const key = conformanceKey();
      await store.commit('setup', [putKey(key)]);
      await store.usage.touch([{ keyId: key.keyId, generation: 0, lastUsedAt: T1 }]);
      const result = await store.commit('recreate', [{ op: 'purge_key', keyId: key.keyId, expectedRevision: 1 }, putKey({ ...key, name: 'fresh', createdAt: T2, updatedAt: T2 })]);
      assert.deepEqual([...result.recordRevisions], [[key.keyId, 1]]);
      assert.deepEqual(await store.getKey(key.keyId), { ...key, name: 'fresh', createdAt: T2, updatedAt: T2, recordRevision: 1 });
      assert.deepEqual([...(await store.usage.read([key.keyId]))], [], 'the new key has never been used');
    }));

    it('keeps last use per generation as a max-merge outside revisions', () => withStore(async (store) => {
      const key = conformanceKey({ secrets: [
        { generation: 0, format: 'v2', verifier: VERIFIER, createdAt: T0, notAfter: T3, retiredAt: null },
        { generation: 1, format: 'v2', verifier: VERIFIER, createdAt: T1, notAfter: null, retiredAt: null },
      ] });
      await store.commit('setup', [putKey(key)]);
      await store.usage.touch([{ keyId: key.keyId, generation: 1, lastUsedAt: T2 }, { keyId: key.keyId, generation: 0, lastUsedAt: T1 }]);
      await store.usage.touch([{ keyId: key.keyId, generation: 1, lastUsedAt: T1 }]);
      await store.usage.touch([{ keyId: key.keyId, generation: 0, lastUsedAt: T3 }, { keyId: key.keyId, generation: 0, lastUsedAt: T2 }]);
      await store.usage.touch([{ keyId: conformanceKeyId(99), generation: 0, lastUsedAt: T3 }]);
      assert.deepEqual([...(await store.usage.read([key.keyId, conformanceKeyId(99), conformanceKeyId(98)]))], [
        [key.keyId, [{ generation: 0, lastUsedAt: T3 }, { generation: 1, lastUsedAt: T2 }]],
      ]);
      assert.equal((await store.revision()).revision, 1);
      assert.deepEqual(await store.changesSince(1, { namespaces: ALL }), { revision: 1, keys: [], entities: [], purgedKeys: [], purgedEntities: [] });
    }));

    it('loads by namespace, keys under access, soft-deleted rows included, in id order', () => withStore(async (store) => {
      await store.commit('setup', [
        putKey(conformanceKey({ keyId: conformanceKeyId(2) })),
        putKey(conformanceKey({ keyId: conformanceKeyId(1) })),
        putEntity(conformanceEntity({ id: 'usr_b' })),
        putEntity(conformanceEntity({ kind: 'role_assignment', id: 'rol_a', parentId: 'usr_b' })),
        putEntity(conformanceEntity({ id: 'usr_a', deletedAt: T1 })),
        putEntity(conformanceEntity({ namespace: 'limits', kind: 'budget', id: 'bud_1' })),
      ]);
      const identity = await store.load({ namespaces: ['identity'] });
      assert.deepEqual(identity.keys, []);
      assert.deepEqual(identity.entities.map((entity) => `${entity.kind}/${entity.id}`), ['role_assignment/rol_a', 'user/usr_a', 'user/usr_b']);
      const access = await store.load({ namespaces: ['access', 'limits'] });
      assert.deepEqual(access.keys.map((key) => key.keyId), [conformanceKeyId(1), conformanceKeyId(2)]);
      assert.deepEqual(access.entities.map((entity) => entity.id), ['bud_1']);
      assert.equal(access.revision, 1);
    }));

    it('names every namespace an entity is stored under, soft-deleted rows included and purged ones not', () => withStore(async (store) => {
      assert.deepEqual(await store.entityNamespaces(), []);
      await store.commit('setup', [
        putKey(conformanceKey()),
        putEntity(conformanceEntity({ namespace: 'workspaces', kind: 'workspace', id: 'ws_1' })),
        putEntity(conformanceEntity({ id: 'usr_a' })),
        putEntity(conformanceEntity({ namespace: 'zz_retired', kind: 'thing', id: 'thg_1', deletedAt: T1 })),
        putEntity(conformanceEntity({ namespace: 'limits', kind: 'budget', id: 'bud_1' })),
      ]);
      assert.deepEqual(await store.entityNamespaces(), ['identity', 'limits', 'workspaces', 'zz_retired'], 'keys are no entity namespace');
      await store.commit('purge', [{ op: 'purge_entity', namespace: 'zz_retired', kind: 'thing', id: 'thg_1', expectedRevision: 1 }]);
      assert.deepEqual(await store.entityNamespaces(), ['identity', 'limits', 'workspaces']);
    }));

    it('lists live entities by parent and status, paging on id', () => withStore(async (store) => {
      const role = (id: string, overrides: Partial<EntityDraft> = {}) => conformanceEntity({ kind: 'role_assignment', id, parentId: 'usr_1', status: 'active', ...overrides });
      await store.commit('setup', [
        putEntity(role('rol_4')),
        putEntity(role('rol_1')),
        putEntity(role('rol_2', { status: 'expired' })),
        putEntity(role('rol_3', { deletedAt: T1 })),
        putEntity(role('rol_5', { parentId: 'usr_2' })),
        putEntity(conformanceEntity({ id: 'rol_6', parentId: 'usr_1' })),
      ]);
      const ids = async (query: Parameters<AccessStore['listEntities']>[2]) =>
        (await store.listEntities('identity', 'role_assignment', query)).map((entity) => entity.id);
      assert.deepEqual(await ids({ limit: 10 }), ['rol_1', 'rol_2', 'rol_4', 'rol_5']);
      assert.deepEqual(await ids({ parentId: 'usr_1', limit: 10 }), ['rol_1', 'rol_2', 'rol_4']);
      assert.deepEqual(await ids({ parentId: 'usr_1', status: 'active', limit: 10 }), ['rol_1', 'rol_4']);
      assert.deepEqual(await ids({ parentId: 'usr_1', afterId: 'rol_1', limit: 1 }), ['rol_2']);
      assert.deepEqual(await ids({ afterId: 'rol_5', limit: 10 }), []);
    }));

    it('ephemeral: reads a record while live and bumps its version on every write', () => withStore(async (store) => {
      const created = await store.ephemeral.put(session('ses_1'));
      assert.deepEqual(created, { ...session('ses_1'), version: 1 });
      assert.deepEqual(await store.ephemeral.get('identity', 'session', 'ses_1', BEFORE_EXPIRY), created);
      assert.equal(await store.ephemeral.get('identity', 'session', 'ses_1', AT_EXPIRY), undefined, 'expired at its expiry instant');
      assert.equal(await store.ephemeral.get('identity', 'throttle', 'ses_1', BEFORE_EXPIRY), undefined);
      const updated = await store.ephemeral.put(session('ses_1', { parentId: null, body: { method: 'oidc', nested: { a: [1, null] } } }));
      assert.deepEqual(updated, { ...session('ses_1', { parentId: null, body: { method: 'oidc', nested: { a: [1, null] } } }), version: 2 });
      assert.deepEqual(await store.ephemeral.get('identity', 'session', 'ses_1', BEFORE_EXPIRY), updated);
      assert.equal((await store.revision()).revision, 0, 'ephemeral writes are not commits');
    }));

    it('ephemeral: putIfAbsent has a single winner and takes over only an expired record', () => withStore(async (store, clock) => {
      const outcomes = await Promise.all([1, 2, 3, 4, 5].map((n) => store.ephemeral.putIfAbsent(session('ses_1', { body: { n } }))));
      const winners = outcomes.filter((outcome) => outcome !== undefined);
      assert.equal(winners.length, 1);
      assert.deepEqual(await store.ephemeral.get('identity', 'session', 'ses_1', BEFORE_EXPIRY), winners[0]);
      clock.ms = Date.parse(AT_EXPIRY);
      const takeover = await store.ephemeral.putIfAbsent(session('ses_1', { expiresAt: '2026-03-01T02:00:00.000Z', body: { n: 9 } }));
      assert.ok(takeover !== undefined);
      assert.ok(takeover.version > winners[0]!.version, 'a version never repeats for one id');
      assert.equal(await store.ephemeral.putIfAbsent(session('ses_1', { expiresAt: '2026-03-01T02:00:00.000Z' })), undefined);
    }));

    it('ephemeral: compareAndSet is version-guarded, live-only, and null consumes', () => withStore(async (store, clock) => {
      const created = await store.ephemeral.put(session('ses_1'));
      assert.equal(await store.ephemeral.compareAndSet('identity', 'session', 'ses_1', created.version + 1, session('ses_1', { body: { stale: true } })), false);
      assert.equal(await store.ephemeral.compareAndSet('identity', 'session', 'ses_1', created.version, session('ses_1', { body: { step: 2 } })), true);
      const next = await store.ephemeral.get('identity', 'session', 'ses_1', BEFORE_EXPIRY);
      assert.deepEqual(next, { ...session('ses_1', { body: { step: 2 } }), version: created.version + 1 });
      await assert.rejects(store.ephemeral.compareAndSet('identity', 'session', 'ses_1', next!.version, session('ses_2')), TypeError);
      assert.equal(await store.ephemeral.compareAndSet('identity', 'session', 'ses_1', next!.version, null), true);
      assert.equal(await store.ephemeral.get('identity', 'session', 'ses_1', BEFORE_EXPIRY), undefined);
      assert.equal(await store.ephemeral.compareAndSet('identity', 'session', 'ses_1', next!.version, null), false, 'single-use: the second consume fails');

      const expiring = await store.ephemeral.put(session('ses_3'));
      clock.ms = Date.parse(AT_EXPIRY);
      assert.equal(await store.ephemeral.compareAndSet('identity', 'session', 'ses_3', expiring.version, null), false, 'an expired record cannot be consumed');
      assert.equal(await store.ephemeral.pruneExpired(AT_EXPIRY, 1), 1);
      const replacement = await store.ephemeral.putIfAbsent(session('ses_3', { expiresAt: '2026-03-01T02:00:00.000Z' }));
      assert.ok(replacement !== undefined);
      assert.equal(replacement.version, expiring.version);
      assert.equal(await store.ephemeral.compareAndSet('identity', 'session', 'ses_3', expiring.version, null, expiring.expiresAt), false, 'the expired claim cannot consume its replacement');
      assert.equal(await store.ephemeral.compareAndSet('identity', 'session', 'ses_3', replacement.version, null, replacement.expiresAt), true);
    }));

    it('ephemeral: replace rotates atomically, and one of two racing rotations wins', () => withStore(async (store) => {
      const old = await store.ephemeral.put(session('ses_1'));
      assert.equal(await store.ephemeral.replace('identity', 'session', 'ses_1', old.version + 1, session('ses_2')), false);
      assert.equal(await store.ephemeral.replace('identity', 'session', 'ses_1', old.version, session('ses_2', { body: { rotated: true } })), true);
      assert.equal(await store.ephemeral.get('identity', 'session', 'ses_1', BEFORE_EXPIRY), undefined);
      const rotated = await store.ephemeral.get('identity', 'session', 'ses_2', BEFORE_EXPIRY);
      assert.deepEqual(rotated, { ...session('ses_2', { body: { rotated: true } }), version: 1 });
      assert.equal(await store.ephemeral.replace('identity', 'session', 'ses_1', old.version, session('ses_3')), false, 'the old record is gone');

      const race = await Promise.all([
        store.ephemeral.replace('identity', 'session', 'ses_2', rotated!.version, session('ses_3')),
        store.ephemeral.replace('identity', 'session', 'ses_2', rotated!.version, session('ses_4')),
      ]);
      assert.equal(race.filter(Boolean).length, 1);
      const survivors = await store.ephemeral.listByParent('identity', 'session', 'usr_1', BEFORE_EXPIRY, 10);
      assert.deepEqual(survivors.map((record) => record.id), [race[0] ? 'ses_3' : 'ses_4']);

      const holder = await store.ephemeral.put(session('ses_9'));
      const current = survivors[0]!;
      assert.equal(await store.ephemeral.replace('identity', 'session', current.id, current.version, session('ses_9')), false, 'a live record already holds the new id');
      assert.deepEqual(await store.ephemeral.get('identity', 'session', current.id, BEFORE_EXPIRY), current);
      assert.deepEqual(await store.ephemeral.get('identity', 'session', 'ses_9', BEFORE_EXPIRY), holder);
      await assert.rejects(store.ephemeral.replace('identity', 'session', current.id, current.version, session('ses_10', { kind: 'oidc_tx' })), TypeError);
    }));

    it('ephemeral: lists and deletes a parent\'s family', () => withStore(async (store) => {
      await store.ephemeral.put(session('ses_b'));
      await store.ephemeral.put(session('ses_a'));
      await store.ephemeral.put(session('ses_c', { expiresAt: '2026-03-01T00:10:00.000Z' }));
      await store.ephemeral.put(session('ses_d', { parentId: 'usr_2' }));
      await store.ephemeral.put(session('tx_1', { kind: 'oidc_tx' }));
      const ids = async (limit: number) => (await store.ephemeral.listByParent('identity', 'session', 'usr_1', BEFORE_EXPIRY, limit)).map((record) => record.id);
      assert.deepEqual(await ids(10), ['ses_a', 'ses_b'], 'live records only, in id order');
      assert.deepEqual(await ids(1), ['ses_a']);
      assert.equal(await store.ephemeral.deleteByParent('identity', 'session', 'usr_1'), 3, 'expired rows not yet pruned go too');
      assert.deepEqual(await ids(10), []);
      assert.ok(await store.ephemeral.get('identity', 'session', 'ses_d', BEFORE_EXPIRY));
      assert.ok(await store.ephemeral.get('identity', 'oidc_tx', 'tx_1', BEFORE_EXPIRY));
    }));

    it('ephemeral: prunes expired records up to a limit', () => withStore(async (store) => {
      for (const minute of [10, 20, 30]) await store.ephemeral.put(session(`ses_${minute}`, { expiresAt: `2026-03-01T00:${minute}:00.000Z` }));
      await store.ephemeral.put(session('ses_live'));
      assert.equal(await store.ephemeral.pruneExpired(BEFORE_EXPIRY, 2), 2);
      assert.equal(await store.ephemeral.pruneExpired(BEFORE_EXPIRY, 2), 1);
      assert.equal(await store.ephemeral.pruneExpired(BEFORE_EXPIRY, 2), 0);
      assert.ok(await store.ephemeral.get('identity', 'session', 'ses_live', BEFORE_EXPIRY));
    }));

    it('refuses every call once closed', async () => {
      const store = await factory({ now: Date.now, changeLogRetention: DEFAULT_ACCESS_CHANGE_LOG_RETENTION });
      await store.close();
      await assert.rejects(store.revision(), AccessStoreUnavailableError);
      await assert.rejects(store.entityNamespaces(), AccessStoreUnavailableError);
      await assert.rejects(store.commit('late', [putKey(conformanceKey())]), AccessStoreUnavailableError);
      await assert.rejects(store.usage.read([conformanceKeyId(1)]), AccessStoreUnavailableError);
      await assert.rejects(store.ephemeral.get('identity', 'session', 'ses_1', BEFORE_EXPIRY), AccessStoreUnavailableError);
    });
  });
}
