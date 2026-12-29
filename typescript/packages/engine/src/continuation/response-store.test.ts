import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { InputItem } from '@tokedex/core/ir';
import {
  createInMemoryResponseContinuationStore,
  encodeResponseContinuationRecord,
  parseResponseContinuationRecord,
  responseContinuationInputExceedsRecord,
  type StoredResponseContinuation,
} from './response-store.js';
import { MAX_RESPONSE_CONTINUATION_RECORD_BYTES, ResponseContinuationCapacityError } from './response-store-limits.js';

test('a turn whose input alone exceeds the record bound is known before dispatch, in UTF-8 bytes', () => {
  const input = (text: string): InputItem[] => [{ type: 'message', role: 'user', content: text }];
  const room = MAX_RESPONSE_CONTINUATION_RECORD_BYTES - JSON.stringify(input('')).length;
  assert.equal(responseContinuationInputExceedsRecord(input('x'.repeat(room))), false);
  assert.equal(responseContinuationInputExceedsRecord(input('x'.repeat(room + 1))), true);
  // Two bytes each: half as many characters fill the record.
  assert.equal(responseContinuationInputExceedsRecord(input('é'.repeat(Math.floor(room / 2) + 1))), true);
});

test('compiled native continuation records bind both sealed revision and content digest', () => {
  const record: StoredResponseContinuation = {
    schemaVersion: 1,
    responseId: 'response_public',
    ownerKey: 'owner',
    publicModelGroup: 'group',
    originDeploymentId: 'deployment',
    history: [],
    createdAt: 1,
    expiresAt: 2,
    compiledNativeHandle: {
      tenantId: 'tenant',
      configurationRevision: 'sha256:revision',
      configurationContentDigest: 'sha256:content',
      groupId: 'group',
      servingGroupId: 'group',
      deploymentId: 'deployment',
      nativeResponseId: 'response_native',
    },
  };
  const encoded = encodeResponseContinuationRecord(record);
  assert.deepEqual(parseResponseContinuationRecord(encoded), record);

  const legacy = JSON.parse(encoded) as { compiledNativeHandle: Record<string, unknown> };
  delete legacy.compiledNativeHandle.configurationContentDigest;
  assert.throws(() => parseResponseContinuationRecord(JSON.stringify(legacy)), /compiled response continuation is malformed/);
});

test('compiled canonical continuation authority round-trips and rejects ambiguous or tampered records', () => {
  const record: StoredResponseContinuation = {
    schemaVersion: 1, responseId: 'response_public', ownerKey: 'owner', publicModelGroup: 'group', originDeploymentId: 'deployment', history: [], createdAt: 1, expiresAt: 2,
    compiledCanonicalHistory: {
      tenantId: 'tenant', configurationRevision: 'sha256:revision', configurationContentDigest: 'sha256:content', groupId: 'group', servingGroupId: 'served-group', deploymentId: 'deployment', continuationDomainId: 'anthropic.messages.conversation', continuationPolicyId: 'canonical-history',
    },
  };
  const encoded = encodeResponseContinuationRecord(record);
  assert.deepEqual(parseResponseContinuationRecord(encoded), record);
  const missing = JSON.parse(encoded) as { compiledCanonicalHistory: Record<string, unknown> };
  delete missing.compiledCanonicalHistory.deploymentId;
  assert.throws(() => parseResponseContinuationRecord(JSON.stringify(missing)), /canonical continuation is malformed/);
  const unknown = JSON.parse(encoded) as { compiledCanonicalHistory: Record<string, unknown> };
  unknown.compiledCanonicalHistory.unsealed = 'state';
  assert.throws(() => parseResponseContinuationRecord(JSON.stringify(unknown)), /canonical continuation is malformed/);
  const ambiguous = { ...record, compiledNativeHandle: {
    tenantId: 'tenant', configurationRevision: 'sha256:revision', configurationContentDigest: 'sha256:content', groupId: 'group', servingGroupId: 'served-group', deploymentId: 'deployment', nativeResponseId: 'native',
  } } satisfies StoredResponseContinuation;
  assert.throws(() => encodeResponseContinuationRecord(ambiguous), /ambiguous compiled authority/);
});

test('compiled continuation records carry the ModelGroup they were addressed through', () => {
  const base = { schemaVersion: 1, responseId: 'response_public', ownerKey: 'owner', publicModelGroup: 'test-fast', originDeploymentId: 'deployment', history: [], createdAt: 1, expiresAt: 2 } as const;
  const authority = { tenantId: 'tenant', configurationRevision: 'sha256:revision', configurationContentDigest: 'sha256:content', groupId: 'group', servingGroupId: 'group', deploymentId: 'deployment' } as const;
  const records: readonly StoredResponseContinuation[] = [
    { ...base, compiledNativeHandle: { ...authority, nativeResponseId: 'response_native', modelGroupId: 'test-fast' } },
    { ...base, compiledCanonicalHistory: { ...authority, continuationDomainId: 'anthropic.messages.conversation', continuationPolicyId: 'canonical-history', modelGroupId: 'test-fast' } },
  ];
  for (const record of records) {
    const encoded = encodeResponseContinuationRecord(record);
    assert.deepEqual(parseResponseContinuationRecord(encoded), record);
    const empty = JSON.parse(encoded) as Record<string, Record<string, unknown>>;
    const key = record.compiledNativeHandle === undefined ? 'compiledCanonicalHistory' : 'compiledNativeHandle';
    empty[key]!.modelGroupId = '';
    assert.throws(() => parseResponseContinuationRecord(JSON.stringify(empty)), /malformed/);
  }
});

test('in-memory response continuation retention prunes unread expiry and releases bounded reservations deterministically', async () => {
  let now = 100;
  const store = createInMemoryResponseContinuationStore({ now: () => now, maxRecords: 1, maxRecordsPerOwner: 1, maxBytes: 1_000, maxBytesPerOwner: 1_000 });
  const first = await store.reserveWrite({ ownerKey: 'owner-a', maximumBytes: 500, expiresAt: 200 });
  await assert.rejects(
    store.reserveWrite({ ownerKey: 'owner-b', maximumBytes: 500, expiresAt: 200 }),
    ResponseContinuationCapacityError,
  );
  await first.release();
  const second = await store.reserveWrite({ ownerKey: 'owner-a', maximumBytes: 500, expiresAt: 200 });
  await second.commit({
    schemaVersion: 1, responseId: 'response-1', ownerKey: 'owner-a', publicModelGroup: 'group', originDeploymentId: 'deployment', history: [], createdAt: now, expiresAt: 150,
  });
  now = 151;
  // The unread record is swept by the next reservation, not only by its key's read.
  const afterExpiry = await store.reserveWrite({ ownerKey: 'owner-b', maximumBytes: 500, expiresAt: 250 });
  await afterExpiry.release();
});

test('in-memory response continuation storage returns a fresh decoded record', async () => {
  const store = createInMemoryResponseContinuationStore({ now: () => 1 });
  const record: StoredResponseContinuation = {
    schemaVersion: 1, responseId: 'response', ownerKey: 'owner', publicModelGroup: 'group', originDeploymentId: 'deployment', history: [], createdAt: 1, expiresAt: 2,
  };
  await store.put(record);
  const first = await store.get('response', 'owner');
  assert.ok(first);
  ((first as unknown) as { history: unknown[] }).history.push({ type: 'message', id: 'changed', role: 'user', content: [{ type: 'input_text', text: 'changed' }] });
  assert.deepEqual((await store.get('response', 'owner'))?.history, []);
});

function retentionRecord(responseId: string, ownerKey: string, group: string, expiresAt: number): StoredResponseContinuation {
  return {
    schemaVersion: 1,
    responseId,
    ownerKey,
    publicModelGroup: group,
    originDeploymentId: 'deployment',
    history: [],
    createdAt: 1,
    expiresAt,
  };
}

test('in-memory response continuation storage does not subtract a pruned replacement twice from global byte capacity', async () => {
  let now = 1;
  const expired = retentionRecord('a', 'owner-a', 'g'.repeat(100), 2);
  const retained = retentionRecord('b', 'owner-b', 'g', 9);
  const maxBytes = new TextEncoder().encode(encodeResponseContinuationRecord(expired)).byteLength
    + new TextEncoder().encode(encodeResponseContinuationRecord(retained)).byteLength;
  const store = createInMemoryResponseContinuationStore({
    now: () => now,
    maxRecords: 10,
    maxRecordsPerOwner: 10,
    maxBytes,
    maxBytesPerOwner: maxBytes,
  });
  await store.put(expired);
  await store.put(retained);
  now = 3;

  await assert.rejects(
    store.put(retentionRecord('a', 'owner-a', 'g'.repeat(200), 9)),
    ResponseContinuationCapacityError,
  );
  assert.equal(await store.get('a', 'owner-a'), undefined);
  assert.deepEqual(await store.get('b', 'owner-b'), retained);
});

test('in-memory response continuation storage does not subtract a pruned replacement twice from owner byte capacity', async () => {
  let now = 1;
  const expired = retentionRecord('a', 'owner', 'g'.repeat(100), 2);
  const retained = retentionRecord('b', 'owner', 'g', 9);
  const maxBytesPerOwner = new TextEncoder().encode(encodeResponseContinuationRecord(expired)).byteLength
    + new TextEncoder().encode(encodeResponseContinuationRecord(retained)).byteLength;
  const store = createInMemoryResponseContinuationStore({
    now: () => now,
    maxRecords: 10,
    maxRecordsPerOwner: 10,
    maxBytes: maxBytesPerOwner * 2,
    maxBytesPerOwner,
  });
  await store.put(expired);
  await store.put(retained);
  now = 3;

  // The pruned record cannot be credited against the owner's aggregate a
  // second time, so the incoming record only fits once the owner's oldest
  // retained record is evicted for it.
  const replacement = retentionRecord('a', 'owner', 'g'.repeat(200), 9);
  await store.put(replacement);
  assert.deepEqual(await store.get('a', 'owner'), replacement);
  assert.equal(await store.get('b', 'owner'), undefined);
});

test('in-memory response continuation storage evicts an owner\'s soonest-expiring record rather than refusing a write', async () => {
  const store = createInMemoryResponseContinuationStore({ now: () => 1, maxRecords: 8, maxRecordsPerOwner: 2, maxBytes: 100_000, maxBytesPerOwner: 100_000 });
  const neighbour = retentionRecord('kept', 'owner-b', 'group', 9);
  await store.put(neighbour);
  // A chained custody turn inherits its earliest ancestor lease, so the record
  // written first is not always the one that expires first.
  const latest = retentionRecord('latest', 'owner-a', 'group', 30);
  await store.put(latest);
  await store.put(retentionRecord('soonest', 'owner-a', 'group', 10));
  const arriving = retentionRecord('arriving', 'owner-a', 'group', 20);
  await store.put(arriving);

  assert.equal(await store.get('soonest', 'owner-a'), undefined);
  assert.deepEqual(await store.get('latest', 'owner-a'), latest);
  assert.deepEqual(await store.get('arriving', 'owner-a'), arriving);
  assert.deepEqual(await store.get('kept', 'owner-b'), neighbour);

  // Records sharing an expiry fall back to the order they were written in.
  const tied = createInMemoryResponseContinuationStore({ now: () => 1, maxRecords: 8, maxRecordsPerOwner: 2, maxBytes: 100_000, maxBytesPerOwner: 100_000 });
  await tied.put(retentionRecord('first', 'owner', 'group', 9));
  await tied.put(retentionRecord('second', 'owner', 'group', 9));
  await tied.put(retentionRecord('third', 'owner', 'group', 9));
  assert.equal(await tied.get('first', 'owner'), undefined);
  assert.ok(await tied.get('second', 'owner'));
  assert.ok(await tied.get('third', 'owner'));
});

test('in-memory response continuation storage keeps an owner\'s records when reserved bytes make a write unfittable', async () => {
  const bytesOf = (record: StoredResponseContinuation): number => new TextEncoder().encode(encodeResponseContinuationRecord(record)).byteLength;
  const first = retentionRecord('first', 'owner', 'group', 9);
  const second = retentionRecord('second', 'owner', 'group', 9);
  const evictable = bytesOf(first) + bytesOf(second);
  const reserved = 2 * evictable;
  const store = createInMemoryResponseContinuationStore({ now: () => 1, maxRecords: 100, maxRecordsPerOwner: 100, maxBytes: 1_000_000, maxBytesPerOwner: evictable + reserved });
  await store.put(first);
  await store.put(second);
  // Reservation bytes are not the owner's to give, so a write larger than
  // everything it could hand back cannot be fitted by evicting any of it.
  const held = await store.reserveWrite({ ownerKey: 'owner', maximumBytes: reserved, expiresAt: 9 });
  await assert.rejects(
    store.put(retentionRecord('third', 'owner', 'g'.repeat(evictable), 9)),
    (error: unknown) => error instanceof ResponseContinuationCapacityError && error.scope === 'owner',
  );
  assert.deepEqual(await store.get('first', 'owner'), first);
  assert.deepEqual(await store.get('second', 'owner'), second);
  await held.release();
});

test('in-memory response continuation storage evicts committed records but never a live reservation', async () => {
  const store = createInMemoryResponseContinuationStore({ now: () => 1, maxRecords: 8, maxRecordsPerOwner: 2, maxBytes: 100_000, maxBytesPerOwner: 100_000 });
  const reservation = await store.reserveWrite({ ownerKey: 'owner', maximumBytes: 500, expiresAt: 9 });
  await store.put(retentionRecord('first', 'owner', 'group', 9));
  const second = retentionRecord('second', 'owner', 'group', 9);
  await store.put(second);

  assert.equal(await store.get('first', 'owner'), undefined);
  const reserved = retentionRecord('reserved', 'owner', 'group', 9);
  await reservation.commit(reserved);
  assert.deepEqual(await store.get('reserved', 'owner'), reserved);
  assert.deepEqual(await store.get('second', 'owner'), second);
});

test('in-memory response continuation storage refuses a global ceiling only when the owner has nothing to give', async () => {
  const store = createInMemoryResponseContinuationStore({ now: () => 1, maxRecords: 2, maxRecordsPerOwner: 2, maxBytes: 100_000, maxBytesPerOwner: 100_000 });
  const untouched = retentionRecord('a', 'owner-a', 'group', 9);
  await store.put(untouched);
  await store.put(retentionRecord('b', 'owner-b', 'group', 9));
  const replacing = retentionRecord('c', 'owner-b', 'group', 9);
  await store.put(replacing);

  assert.deepEqual(await store.get('a', 'owner-a'), untouched);
  assert.equal(await store.get('b', 'owner-b'), undefined);
  assert.deepEqual(await store.get('c', 'owner-b'), replacing);
  await assert.rejects(
    store.put(retentionRecord('d', 'owner-c', 'group', 9)),
    (error: unknown) => error instanceof ResponseContinuationCapacityError && error.scope === 'store',
  );
  assert.deepEqual(await store.get('a', 'owner-a'), untouched);
});

test('in-memory response continuation storage accounts for a live replacement once', async () => {
  const original = retentionRecord('response', 'owner', 'group', 9);
  const replacement = retentionRecord('response', 'owner', 'other', 9);
  const maxBytes = Math.max(
    new TextEncoder().encode(encodeResponseContinuationRecord(original)).byteLength,
    new TextEncoder().encode(encodeResponseContinuationRecord(replacement)).byteLength,
  );
  const store = createInMemoryResponseContinuationStore({
    now: () => 1,
    maxRecords: 1,
    maxRecordsPerOwner: 1,
    maxBytes,
    maxBytesPerOwner: maxBytes,
  });
  await store.put(original);
  await store.put(replacement);
  assert.deepEqual(await store.get('response', 'owner'), replacement);
});
