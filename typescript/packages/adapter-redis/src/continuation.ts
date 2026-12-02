// The provider continuation lease store on Redis: leases as TTL'd strings
// with one index key per lookup key, so a lookup is a handful of GETs.
// Semantics mirror core's in-memory lease store: a put steals lookup keys
// from the lease that held them and drops that lease, consume removes keys
// and drops a lease left with none. The response continuation store, which
// carries its own capacity ledger, lives in `response-continuation.ts`.

import { assertContinuationNativeWitnessLease, cloneProviderContinuationLease, continuationKeyId, type ContinuationLeaseLookup, type ContinuationLeaseStore, type ContinuationLookupKey, type ProviderContinuationLease } from '@tokedex/core/ir';
import {
  assertLeaseBounds,
  encodedLeaseKeys,
  parseContinuationLease,
  pruneReplayItems,
} from '@tokedex/engine';
import type { RedisClient } from './client.js';

export interface RedisContinuationOptions {
  readonly now?: () => number;
}

// Lookup keys are encoded by core's `continuationKeyId`, so a key resolves
// identically on every backend, and bounded by the engine's shared limits.
// Composite keys join their parts with NUL, as core's in-memory store does:
// a separator no owner, group or handle can contain.
const SEP = '\u0000';
// Compare-and-delete: remove KEYS[1] only when its value is ARGV[1].
const DELETE_IF_EQUAL = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";

export function createRedisContinuationLeaseStore(client: RedisClient, options: RedisContinuationOptions = {}): ContinuationLeaseStore {
  const now = options.now ?? Date.now;
  const redis = client.redis;
  const leaseKey = (leaseId: string): string => `${client.keyPrefix}lease:${leaseId}`;
  const indexKey = (ownerKey: string, group: string, key: ContinuationLookupKey): string => `${client.keyPrefix}leasekey:${ownerKey}${SEP}${group}${SEP}${continuationKeyId(key)}`;

  async function readLease(leaseId: string): Promise<ProviderContinuationLease | undefined> {
    const raw = await redis.get(leaseKey(leaseId));
    if (raw === null) return undefined;
    const lease = parseContinuationLease(raw);
    assertContinuationNativeWitnessLease(lease);
    if (lease.expiresAt <= now()) {
      await removeLease(lease);
      return undefined;
    }
    return lease;
  }

  async function removeLease(lease: ProviderContinuationLease): Promise<void> {
    const pipeline = redis.multi();
    pipeline.del(leaseKey(lease.leaseId));
    for (const key of lease.keys) pipeline.del(indexKey(lease.ownerKey, lease.publicModelGroup, key));
    await pipeline.exec();
  }

  async function writeLease(lease: ProviderContinuationLease): Promise<void> {
    const ttl = Math.max(1, lease.expiresAt - now());
    const pipeline = redis.multi();
    pipeline.set(leaseKey(lease.leaseId), JSON.stringify(lease), 'PX', ttl);
    for (const key of lease.keys) pipeline.set(indexKey(lease.ownerKey, lease.publicModelGroup, key), lease.leaseId, 'PX', ttl);
    await pipeline.exec();
  }

  return {
    async put(lease) {
      lease = cloneProviderContinuationLease(lease);
      assertLeaseBounds(lease, encodedLeaseKeys(lease.keys));
      const existing = await readLease(lease.leaseId);
      if (existing !== undefined) await removeLease(existing);
      for (const key of lease.keys) {
        const holder = await redis.get(indexKey(lease.ownerKey, lease.publicModelGroup, key));
        if (holder !== null && holder !== lease.leaseId) {
          const stolen = await readLease(holder);
          if (stolen !== undefined) await removeLease(stolen);
        }
      }
      await writeLease(lease);
    },
    async resolve(lookup: ContinuationLeaseLookup) {
      const found = new Map<string, ProviderContinuationLease>();
      for (const key of lookup.keys) {
        const leaseId = await redis.get(indexKey(lookup.ownerKey, lookup.publicModelGroup, key));
        if (leaseId === null || found.has(leaseId)) continue;
        const lease = await readLease(leaseId);
        if (lease !== undefined) found.set(leaseId, lease);
      }
      return [...found.values()];
    },
    async consume(lookup: ContinuationLeaseLookup) {
      const touched = new Map<string, Set<string>>();
      for (const key of lookup.keys) {
        const index = indexKey(lookup.ownerKey, lookup.publicModelGroup, key);
        const leaseId = await redis.get(index);
        if (leaseId === null) continue;
        // Delete the index entry only while it still names the lease read
        // above: a concurrent put that repointed it keeps its new lease
        // reachable instead of losing it to this consume.
        const deleted = await redis.eval(DELETE_IF_EQUAL, 1, index, leaseId);
        if (deleted !== 1) continue;
        const removed = touched.get(leaseId) ?? new Set<string>();
        removed.add(continuationKeyId(key));
        touched.set(leaseId, removed);
      }
      for (const [leaseId, removed] of touched) {
        const lease = await readLease(leaseId);
        if (lease === undefined) continue;
        const keys = lease.keys.filter((key) => !removed.has(continuationKeyId(key)));
        if (keys.length === 0) {
          await removeLease(lease);
          continue;
        }
        await writeLease(pruneReplayItems({ ...lease, keys }));
      }
    },
  };
}
