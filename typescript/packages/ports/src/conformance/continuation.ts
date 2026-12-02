import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ContinuationLeaseLookup, ContinuationLeaseStore, ProviderContinuationLease } from '@tokedex/core/ir';
import {
  MAX_RESPONSE_CONTINUATION_RECORD_BYTES,
  ResponseContinuationBoundsError,
  ResponseContinuationCapacityError,
  ResponseContinuationKeyError,
  type ReservableResponseContinuationStore,
  type StoredResponseContinuation,
} from '@tokedex/engine';

// Every response continuation backend implements the reservable port: the
// compiled runtime promises `store: true` before it opens an upstream stream,
// so it must be able to hold the capacity for that write in advance. The
// suite therefore exercises the reservation lifecycle alongside get/put.
export interface ResponseContinuationConformanceLimits {
  readonly maxRecords?: number;
  readonly maxRecordsPerOwner?: number;
  readonly maxBytes?: number;
  readonly maxBytesPerOwner?: number;
}

export interface ResponseContinuationConformanceFactory {
  (now: () => number, limits?: ResponseContinuationConformanceLimits): Promise<{
    readonly store: ReservableResponseContinuationStore;
    close(): Promise<void>;
  }>;
}

function record(overrides: Partial<StoredResponseContinuation> = {}): StoredResponseContinuation {
  return {
    schemaVersion: 1,
    responseId: 'resp_1',
    ownerKey: 'owner-a',
    publicModelGroup: 'aa/fast',
    originDeploymentId: 'openai-gpt-4o-mini',
    history: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
    createdAt: 1_000,
    expiresAt: 2_000,
    ...overrides,
  };
}

const RESERVATION = { ownerKey: 'owner-a', maximumBytes: 64 * 1024, expiresAt: 2_000 } as const;

export function describeResponseContinuationConformance(label: string, factory: ResponseContinuationConformanceFactory): void {
  describe(`response continuation conformance: ${label}`, () => {
    it('stores and resolves by response id and owner, and never across owners', async () => {
      let clock = 1_500;
      const backend = await factory(() => clock);
      try {
        await backend.store.put(record());
        assert.deepEqual(await backend.store.get('resp_1', 'owner-a'), record());
        assert.equal(await backend.store.get('resp_1', 'owner-b'), undefined);
        assert.equal(await backend.store.get('resp_2', 'owner-a'), undefined);
        clock = 2_500;
        assert.equal(await backend.store.get('resp_1', 'owner-a'), undefined, 'expired records do not resolve');
      } finally {
        await backend.close();
      }
    });

    it('replaces a record on put', async () => {
      const backend = await factory(() => 1_500);
      try {
        await backend.store.put(record());
        await backend.store.put(record({ originDeploymentId: 'openai-gpt-4o' }));
        assert.equal((await backend.store.get('resp_1', 'owner-a'))?.originDeploymentId, 'openai-gpt-4o');
      } finally {
        await backend.close();
      }
    });

    it('commits a reserved write', async () => {
      const backend = await factory(() => 1_500);
      try {
        const reservation = await backend.store.reserveWrite(RESERVATION);
        assert.equal(await backend.store.get('resp_1', 'owner-a'), undefined, 'a reservation is not yet a record');
        await reservation.commit(record());
        assert.deepEqual(await backend.store.get('resp_1', 'owner-a'), record());
      } finally {
        await backend.close();
      }
    });

    it('commits over an existing record', async () => {
      const backend = await factory(() => 1_500);
      try {
        await backend.store.put(record());
        const reservation = await backend.store.reserveWrite(RESERVATION);
        await reservation.commit(record({ originDeploymentId: 'openai-gpt-4o' }));
        assert.equal((await backend.store.get('resp_1', 'owner-a'))?.originDeploymentId, 'openai-gpt-4o');
      } finally {
        await backend.close();
      }
    });

    it('releases a reservation without writing, and refuses to commit afterwards', async () => {
      const backend = await factory(() => 1_500);
      try {
        const reservation = await backend.store.reserveWrite(RESERVATION);
        await reservation.release();
        await reservation.release();
        assert.equal(await backend.store.get('resp_1', 'owner-a'), undefined);
        await assert.rejects(() => reservation.commit(record()), ResponseContinuationCapacityError);
      } finally {
        await backend.close();
      }
    });

    it('keeps a committed record when the reservation is released afterwards', async () => {
      const backend = await factory(() => 1_500);
      try {
        const reservation = await backend.store.reserveWrite(RESERVATION);
        await reservation.commit(record());
        await reservation.release();
        assert.deepEqual(await backend.store.get('resp_1', 'owner-a'), record());
      } finally {
        await backend.close();
      }
    });

    it('refuses a second commit on one reservation', async () => {
      const backend = await factory(() => 1_500);
      try {
        const reservation = await backend.store.reserveWrite(RESERVATION);
        await reservation.commit(record());
        await assert.rejects(() => reservation.commit(record()), ResponseContinuationCapacityError);
      } finally {
        await backend.close();
      }
    });

    it('refuses a commit larger than the reservation', async () => {
      const backend = await factory(() => 1_500);
      try {
        const reservation = await backend.store.reserveWrite({ ...RESERVATION, maximumBytes: 1 });
        await assert.rejects(() => reservation.commit(record()), ResponseContinuationBoundsError);
      } finally {
        await backend.close();
      }
    });

    it('refuses a commit that changes owner', async () => {
      const backend = await factory(() => 1_500);
      try {
        const reservation = await backend.store.reserveWrite(RESERVATION);
        await assert.rejects(() => reservation.commit(record({ ownerKey: 'owner-b' })), ResponseContinuationCapacityError);
        assert.equal(await backend.store.get('resp_1', 'owner-b'), undefined);
      } finally {
        await backend.close();
      }
    });

    it('refuses a commit once the reservation has expired', async () => {
      let clock = 1_500;
      const backend = await factory(() => clock);
      try {
        const reservation = await backend.store.reserveWrite(RESERVATION);
        clock = 2_500;
        await assert.rejects(() => reservation.commit(record({ expiresAt: 3_000 })), ResponseContinuationCapacityError);
        assert.equal(await backend.store.get('resp_1', 'owner-a'), undefined);
      } finally {
        await backend.close();
      }
    });

    it('rejects a malformed reservation request', async () => {
      const backend = await factory(() => 1_500);
      try {
        await assert.rejects(() => backend.store.reserveWrite({ ...RESERVATION, maximumBytes: 0 }), ResponseContinuationBoundsError);
        await assert.rejects(() => backend.store.reserveWrite({ ...RESERVATION, maximumBytes: 1.5 }), ResponseContinuationBoundsError);
        await assert.rejects(
          () => backend.store.reserveWrite({ ...RESERVATION, maximumBytes: MAX_RESPONSE_CONTINUATION_RECORD_BYTES + 1 }),
          ResponseContinuationBoundsError,
        );
        // An already-elapsed reservation could never be committed against.
        await assert.rejects(() => backend.store.reserveWrite({ ...RESERVATION, expiresAt: 1_500 }), ResponseContinuationCapacityError);
        await assert.rejects(() => backend.store.reserveWrite({ ...RESERVATION, ownerKey: '' }), ResponseContinuationKeyError);
      } finally {
        await backend.close();
      }
    });

    it('refuses a reservation beyond the owner byte ceiling', async () => {
      const backend = await factory(() => 1_500, { maxBytesPerOwner: 2_048 });
      try {
        await assert.rejects(
          () => backend.store.reserveWrite({ ...RESERVATION, maximumBytes: 4_096 }),
          ResponseContinuationCapacityError,
        );
      } finally {
        await backend.close();
      }
    });

    it('does not consume store capacity when a record is replaced', async () => {
      // Replacing a record leaves the store holding exactly one. A ledger that
      // counts the replacement as a new entry instead poisons the store-wide
      // ceiling for as long as that record lives, because nothing ever gives
      // the phantom capacity back.
      const backend = await factory(() => 1_500, { maxRecords: 3 });
      try {
        for (let index = 0; index < 6; index += 1) {
          await backend.store.put(record({ originDeploymentId: `openai-gpt-${index}` }));
        }
        assert.equal(
          (await backend.store.get('resp_1', 'owner-a'))?.originDeploymentId,
          'openai-gpt-5',
          'the last write is the one that survives',
        );
      } finally {
        await backend.close();
      }
    });

    it('evicts a record that sits behind a long run of live reservations', async () => {
      // Reservations and records share one expiry ordering, so a backend that
      // scans only the head of its ledger can be blinded: 68 reservations
      // expiring sooner than the single evictable record hide it completely.
      const backend = await factory(() => 1_500, { maxRecordsPerOwner: 70 });
      try {
        await backend.store.put(record({ responseId: 'resp_evictable', expiresAt: 9_000 }));
        for (let index = 0; index < 68; index += 1) {
          await backend.store.reserveWrite({ ownerKey: 'owner-a', maximumBytes: 512, expiresAt: 2_000 + index });
        }
        // 69 entries held. The 70th still fits; the 71st has to evict, and the
        // only thing evictable is the record right at the back of the ledger.
        await backend.store.reserveWrite({ ownerKey: 'owner-a', maximumBytes: 512, expiresAt: 2_500 });
        await backend.store.reserveWrite({ ownerKey: 'owner-a', maximumBytes: 512, expiresAt: 2_600 });
        assert.equal(
          await backend.store.get('resp_evictable', 'owner-a'),
          undefined,
          'the evictable record gave way rather than the write being refused',
        );
      } finally {
        await backend.close();
      }
    });

    it('counts the store ceiling correctly when one owner expires while another writes', async () => {
      // A backend holding running totals must credit a released reservation
      // once, even when a prune driven by a different owner already removed it.
      // Crediting twice silently hands out capacity the store does not have.
      let clock = 1_000;
      const backend = await factory(() => clock, { maxRecords: 3 });
      try {
        const expiring = await backend.store.reserveWrite({ ownerKey: 'owner-b', maximumBytes: 512, expiresAt: 2_000 });
        clock = 2_500;
        // owner-a's claim prunes the store-wide ledger, taking owner-b's
        // expired entry with it; owner-b then settles its own reservation.
        await backend.store.reserveWrite({ ownerKey: 'owner-a', maximumBytes: 512, expiresAt: 3_000 });
        await expiring.release();
        await backend.store.reserveWrite({ ownerKey: 'owner-c', maximumBytes: 512, expiresAt: 3_000 });
        await backend.store.reserveWrite({ ownerKey: 'owner-d', maximumBytes: 512, expiresAt: 3_000 });
        await assert.rejects(
          () => backend.store.reserveWrite({ ownerKey: 'owner-e', maximumBytes: 512, expiresAt: 3_000 }),
          ResponseContinuationCapacityError,
          'the store ceiling still counts every live reservation',
        );
      } finally {
        await backend.close();
      }
    });

    it('holds reserved capacity against the owner ceiling until the reservation settles', async () => {
      // One outstanding entry per owner, so the live reservation itself is
      // what refuses the second claim. A reservation that held no capacity
      // would let both through.
      const backend = await factory(() => 1_500, { maxRecordsPerOwner: 1 });
      try {
        const held = await backend.store.reserveWrite({ ...RESERVATION, maximumBytes: 4_096 });
        await assert.rejects(
          () => backend.store.reserveWrite({ ...RESERVATION, maximumBytes: 4_096 }),
          ResponseContinuationCapacityError,
          'a live reservation holds its capacity',
        );
        await held.release();
        const reclaimed = await backend.store.reserveWrite({ ...RESERVATION, maximumBytes: 4_096 });
        await reclaimed.commit(record());
        assert.deepEqual(await backend.store.get('resp_1', 'owner-a'), record(), 'released capacity is reusable');
      } finally {
        await backend.close();
      }
    });
  });
}

export interface LeaseConformanceFactory {
  (now: () => number): Promise<{ readonly store: ContinuationLeaseStore; close(): Promise<void> }>;
}

function lease(overrides: Partial<ProviderContinuationLease> = {}): ProviderContinuationLease {
  return {
    schemaVersion: 1,
    leaseId: 'lease-1',
    ownerKey: 'owner-a',
    publicModelGroup: 'aa/fast',
    target: {
      originDeploymentId: 'openai-gpt-4o-mini',
      providerProfileId: 'openai.responses',
      provider: 'openai',
      continuationDomain: 'responses',
      model: 'gpt-4o-mini',
    },
    reason: 'client_tool_calls',
    keys: [{ type: 'tool_call', callId: 'call_1' }],
    createdAt: 1_000,
    expiresAt: 2_000,
    ...overrides,
  };
}

const LOOKUP: ContinuationLeaseLookup = {
  ownerKey: 'owner-a',
  publicModelGroup: 'aa/fast',
  keys: [{ type: 'tool_call', callId: 'call_1' }],
};

function witnessLease(): ProviderContinuationLease {
  const target = { originDeploymentId: 'serving', providerProfileId: 'native:test', provider: 'native', continuationDomain: 'account', model: 'target' };
  const digest = (value: string) => `sha256:${value.repeat(64)}`;
  const blocks = ['4', '5'].map((value) => ({ lookupHandle: `native-witness:${digest(value)}`, segmentTarget: { ...target }, blockDigest: digest(value), echoPrefixDigest: digest('6') }));
  return lease({ target, nativeWitness: { version: 1, dispatchTarget: { ...target, originDeploymentId: 'primary', model: 'primary' }, authorityDigest: digest('1'), accountDigest: digest('2'), blocks }, keys: [...blocks.map((block) => ({ type: 'provider_handle' as const, provider: target.provider, handle: block.lookupHandle })), ...LOOKUP.keys] });
}

function sortedKeys(value: ProviderContinuationLease): ProviderContinuationLease {
  return { ...value, keys: [...value.keys].sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))) };
}

export function describeLeaseStoreConformance(label: string, factory: LeaseConformanceFactory): void {
  describe(`continuation lease conformance: ${label}`, () => {
    it('resolves leases by owner, group and lookup key, and consumes them', async () => {
      let clock = 1_500;
      const backend = await factory(() => clock);
      try {
        await backend.store.put(lease());
        assert.equal((await backend.store.resolve(LOOKUP)).length, 1);
        assert.equal((await backend.store.resolve({ ...LOOKUP, ownerKey: 'owner-b' })).length, 0);
        assert.equal((await backend.store.resolve({ ...LOOKUP, publicModelGroup: 'aa/other' })).length, 0);
        assert.equal((await backend.store.resolve({ ...LOOKUP, keys: [{ type: 'tool_call', callId: 'call_2' }] })).length, 0);
        clock = 2_500;
        assert.equal((await backend.store.resolve(LOOKUP)).length, 0, 'expired leases do not resolve');
        clock = 1_500;
        await backend.store.consume(LOOKUP);
        assert.equal((await backend.store.resolve(LOOKUP)).length, 0, 'a consumed lease is gone');
      } finally {
        await backend.close();
      }
    });
    it('resolves and consumes a lookup longer than one lease may hold', async () => {
      // A long agent history carries more retained tool calls than one
      // lease's 64 keys; each turn wrote its own lease within that bound.
      // The middle lease straddles the 64th key, where a store that splits
      // the lookup must not return it twice or with its keys repeated.
      const turns = [40, 40, 6].map((count, turn) =>
        lease({ leaseId: `turn-${turn}`, keys: Array.from({ length: count }, (_, index) => ({ type: 'tool_call' as const, callId: `toolu_${turn}_${index}` })) }));
      const lookup = { ...LOOKUP, keys: [...turns.flatMap((turn) => turn.keys), { type: 'tool_call' as const, callId: 'toolu_unknown' }] };
      assert.ok(lookup.keys.length > 64);
      const backend = await factory(() => 1_500);
      try {
        for (const turn of turns) await backend.store.put(turn);
        const found = await backend.store.resolve(lookup);
        assert.deepEqual(found.map((value) => value.leaseId).sort(), ['turn-0', 'turn-1', 'turn-2']);
        assert.deepEqual(found.map(sortedKeys).sort((left, right) => left.leaseId.localeCompare(right.leaseId)), turns.map(sortedKeys));
        await backend.store.consume(lookup);
        assert.deepEqual(await backend.store.resolve(lookup), [], 'every lease the lookup named is consumed');
      } finally {
        await backend.close();
      }
    });
    it('matches nothing for a lookup key no lease could hold, and still resolves the others', async () => {
      const oversized = { type: 'tool_call' as const, callId: `call_${'x'.repeat(9_000)}` };
      const backend = await factory(() => 1_500);
      try {
        await backend.store.put(lease());
        const lookup = { ...LOOKUP, keys: [oversized, ...LOOKUP.keys] };
        assert.deepEqual((await backend.store.resolve(lookup)).map((value) => value.leaseId), ['lease-1']);
        assert.deepEqual(await backend.store.resolve({ ...LOOKUP, keys: [oversized] }), []);
        await backend.store.consume(lookup);
        assert.deepEqual(await backend.store.resolve(LOOKUP), [], 'the lease the lookup named is consumed');
      } finally {
        await backend.close();
      }
    });
    it('stores, resolves and consumes a public namespace whose parts are joined by NUL', async () => {
      // Compiled groups join their namespace parts with NUL, which some
      // backends cannot hold verbatim in a text column.
      const namespace = ['compiled', 'sha256:0123', 'tenant-a', 'dialect-a', 'group-a', 'domain-a', 'policy-a'].join('\0');
      const sibling = ['compiled', 'sha256:0123', 'tenant-a', 'dialect-a', 'group-b', 'domain-a', 'policy-a'].join('\0');
      const backend = await factory(() => 1_500);
      try {
        const original = lease({ publicModelGroup: namespace });
        const lookup = { ...LOOKUP, publicModelGroup: namespace };
        await backend.store.put(original);
        assert.deepEqual(await backend.store.resolve(lookup), [original]);
        assert.deepEqual(await backend.store.resolve({ ...lookup, publicModelGroup: sibling }), []);
        await backend.store.put(original);
        assert.deepEqual(await backend.store.resolve(lookup), [original], 'a rewrite of the same lease replaces its keys');
        await backend.store.consume(lookup);
        assert.deepEqual(await backend.store.resolve(lookup), [], 'a consumed lease is gone');
      } finally {
        await backend.close();
      }
    });
    it('isolates identical tool ids when consuming another owner or public namespace', async () => {
      const backend = await factory(() => 1_500);
      try {
        const original = lease();
        await backend.store.put(original);
        const otherOwner = { ...LOOKUP, ownerKey: 'owner-b' };
        const otherNamespace = { ...LOOKUP, publicModelGroup: 'aa/other' };
        await backend.store.consume(otherOwner);
        await backend.store.consume(otherNamespace);
        assert.deepEqual(await backend.store.resolve(LOOKUP), [original]);
        await backend.store.put(lease({ leaseId: 'other-owner', ownerKey: otherOwner.ownerKey }));
        await backend.store.put(lease({ leaseId: 'other-namespace', publicModelGroup: otherNamespace.publicModelGroup }));
        await backend.store.consume(otherOwner);
        assert.deepEqual(await backend.store.resolve(otherOwner), []);
        assert.deepEqual(await backend.store.resolve(LOOKUP), [original]);
        assert.equal((await backend.store.resolve(otherNamespace))[0]?.leaseId, 'other-namespace');
        await backend.store.consume(otherNamespace);
        assert.deepEqual(await backend.store.resolve(otherNamespace), []);
        assert.deepEqual(await backend.store.resolve(LOOKUP), [original]);
      } finally {
        await backend.close();
      }
    });
    it('round-trips detached native witnesses under exact owner, group and expiry', async () => {
      let clock = 1_500;
      const backend = await factory(() => clock);
      try {
        const input = witnessLease();
        const expected = structuredClone(input);
        const pending = backend.store.put(input);
        (input.nativeWitness!.dispatchTarget as { model: string }).model = 'changed-input';
        (input.nativeWitness!.blocks[0]!.segmentTarget as { model: string }).model = 'changed-input';
        await pending;
        const found = (await backend.store.resolve(LOOKUP))[0]!;
        assert.deepEqual(sortedKeys(found), sortedKeys(expected));
        (found.nativeWitness!.blocks[0] as { blockDigest: string }).blockDigest = `sha256:${'9'.repeat(64)}`;
        (found.target as { model: string }).model = 'changed-output';
        assert.deepEqual((await backend.store.resolve(LOOKUP)).map(sortedKeys), [sortedKeys(expected)]);
        assert.deepEqual(await backend.store.resolve({ ...LOOKUP, ownerKey: 'other' }), []);
        assert.deepEqual(await backend.store.resolve({ ...LOOKUP, publicModelGroup: 'other' }), []);
        clock = expected.expiresAt;
        assert.deepEqual(await backend.store.resolve(LOOKUP), []);
      } finally { await backend.close(); }
    });
    it('prunes consumed native block proofs without erasing separately reachable state', async () => {
      const backend = await factory(() => 1_500);
      try {
        const input = witnessLease();
        await backend.store.put(input);
        await backend.store.consume({ ...LOOKUP, keys: input.keys.slice(0, 1) });
        assert.deepEqual((await backend.store.resolve(LOOKUP))[0]?.nativeWitness?.blocks, input.nativeWitness!.blocks.slice(1));
        await backend.store.consume(LOOKUP);
        assert.deepEqual(await backend.store.resolve(LOOKUP), []);
        const remaining = { ...LOOKUP, keys: input.keys.slice(1, 2) };
        assert.deepEqual((await backend.store.resolve(remaining))[0]?.nativeWitness?.blocks, input.nativeWitness!.blocks.slice(1));
        await backend.store.consume(remaining);
        assert.deepEqual(await backend.store.resolve(remaining), []);
      } finally { await backend.close(); }
    });
    it('refuses dangling or malformed witness puts and replaces witnesses using ordinary key custody', async () => {
      const backend = await factory(() => 1_500);
      try {
        const input = witnessLease();
        await backend.store.put(input);
        await assert.rejects(backend.store.put({ ...input, keys: LOOKUP.keys }), /matching lookup key/);
        await assert.rejects(backend.store.put({ ...input, nativeWitness: { ...input.nativeWitness!, version: 2 } as unknown as NonNullable<ProviderContinuationLease['nativeWitness']> }), TypeError);
        assert.deepEqual((await backend.store.resolve(LOOKUP)).map(sortedKeys), [sortedKeys(input)]);
        const replacement = { ...input, leaseId: 'replacement', nativeWitness: { ...input.nativeWitness!, authorityDigest: `sha256:${'8'.repeat(64)}` } };
        await backend.store.put(replacement);
        assert.deepEqual((await backend.store.resolve(LOOKUP)).map(sortedKeys), [sortedKeys(replacement)]);
        assert.deepEqual((await backend.store.resolve({ ...LOOKUP, keys: input.keys.slice(0, 1) })).map(sortedKeys), [sortedKeys(replacement)]);
      } finally { await backend.close(); }
    });
  });
}
