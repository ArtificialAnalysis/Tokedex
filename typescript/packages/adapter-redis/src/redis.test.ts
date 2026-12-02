import { randomBytes } from 'node:crypto';
import { afterAll as after, beforeAll as before, describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { createHealthTracker, KEY_COOLDOWN_POLICY } from '@tokedex/engine';
import type { RouterErrorData } from '@tokedex/core';
import { continuationKeyId } from '@tokedex/core/ir';
import { describeLeaseStoreConformance, describeResponseContinuationConformance } from '@tokedex/ports/conformance';
import { createRedisClient, type RedisClient } from './client.js';
import { createRedisHealthStateStore } from './health-state.js';
import { createRedisContinuationLeaseStore } from './continuation.js';
import { createRedisResponseContinuationStore } from './response-continuation.js';

const SHARED_KEY_REJECTED: RouterErrorData = { kind: 'Provider', subkind: 'Authentication', provider: 'fake', model: 'm', statusCode: 401, message: 'invalid API key' };

// Runs against the real Redis its Vitest project starts and names in
// TOKEDEX_TEST_REDIS_URL (../../gateway/vitest.services.ts), under a random key
// prefix that is deleted afterwards.
const URL = process.env.TOKEDEX_TEST_REDIS_URL;

const wait = (ms: number): Promise<void> => new Promise((resolveWait) => setTimeout(resolveWait, ms));

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = performance.now() + 3_000;
  while (!predicate() && performance.now() < deadline) await wait(10);
}

if (URL === undefined || URL === '') {
  throw new Error('TOKEDEX_TEST_REDIS_URL is unset: run this file through its Vitest project (@tokedex/adapter-redis), which starts a Redis for it');
} else {
  const url = URL;
  const keyPrefix = `aa-test:${randomBytes(4).toString('hex')}:`;
  let client: RedisClient;
  before(async () => {
    client = createRedisClient({ url, keyPrefix });
    await client.redis.ping();
  });
  after(async () => {
    const keys = await client.redis.keys(`${keyPrefix}*`);
    if (keys.length > 0) await client.redis.del(...keys);
    await client.close();
  });

  // One Redis serves every case, so each store gets its own key prefix: the
  // ledger is shared state and a leftover record would answer the next test.
  describeResponseContinuationConformance('redis', async (now, limits) => {
    const scoped: RedisClient = { ...client, keyPrefix: `${keyPrefix}rc${randomBytes(4).toString('hex')}:` };
    return { store: createRedisResponseContinuationStore(scoped, { now, ...limits }), close: async () => undefined };
  });

  describeLeaseStoreConformance('redis', async (now) => ({
    store: createRedisContinuationLeaseStore(client, { now }),
    close: async () => undefined,
  }));

  it('refuses malformed persisted native witness data at the Redis read boundary', async () => {
    const key = { type: 'tool_call' as const, callId: 'corrupt-call' };
    const corrupted = { schemaVersion: 1, leaseId: 'corrupt-native', ownerKey: 'corrupt-owner', publicModelGroup: 'native', target: { originDeploymentId: 'target', providerProfileId: 'native:test', provider: 'native', continuationDomain: 'account', model: 'target' }, reason: 'client_tool_calls', keys: [key], createdAt: 1_000, expiresAt: 2_000, nativeWitness: { version: 2, prompt: 'opaque-token' } };
    await client.redis.set(`${keyPrefix}lease:${corrupted.leaseId}`, JSON.stringify(corrupted));
    await client.redis.set(`${keyPrefix}leasekey:${corrupted.ownerKey}\u0000${corrupted.publicModelGroup}\u0000${continuationKeyId(key)}`, corrupted.leaseId);
    const store = createRedisContinuationLeaseStore(client, { now: () => 1_500 });
    await assert.rejects(store.resolve({ ownerKey: corrupted.ownerKey, publicModelGroup: corrupted.publicModelGroup, keys: [key] }), (error: unknown) => error instanceof TypeError && !error.message.includes('opaque-token'));
  });

  describe('redis health state', () => {
    it('shares a provider key cooldown\'s expiry between replicas and ignores an entry that holds none', async () => {
      const store = createRedisHealthStateStore(client, { staleAfterMs: 5_000 });
      const clock = 1_000;
      const now = () => clock;
      const a = createHealthTracker({ now, replication: { store, replicaId: `${keyPrefix}a`, intervalMs: 20 } });
      const b = createHealthTracker({ now, replication: { store, replicaId: `${keyPrefix}b`, intervalMs: 20 } });
      try {
        const pick = { slot: 'key-slot', route: 'key-route', claims: true };
        a.attemptKey(pick)!({ error: SHARED_KEY_REJECTED });
        const until = clock + KEY_COOLDOWN_POLICY.refusalStepMs;
        await waitFor(() => b.snapshot().get(pick.slot)?.cooledDownUntil === until);
        assert.deepEqual(b.snapshot().get(pick.slot), { cooledDown: true, cooledDownUntil: until }, 'the other replica learned the key cooldown');
        assert.equal(b.snapshot().get(pick.route), undefined, 'an authentication failure cools the key across its slot only');
        assert.deepEqual(await client.redis.hgetall(`${keyPrefix}health:replica:${keyPrefix}a`), { [pick.slot]: JSON.stringify({ cooledDownUntil: until }) }, 'only the expiry is published');
        // An entry from another version, or one that is malformed, is skipped and the rest are read.
        await store.publish(`${keyPrefix}other`, { 'old-shape': { inFlight: 1, recentFailures: 0 } as never, 'later': { cooledDownUntil: until + 1 } }, clock);
        await client.redis.hset(`${keyPrefix}health:replica:${keyPrefix}other`, 'malformed', '{');
        const fetched = await store.fetch(`${keyPrefix}b`, clock);
        assert.deepEqual([...fetched].sort(([left], [right]) => left.localeCompare(right)), [['key-slot', { cooledDownUntil: until }], ['later', { cooledDownUntil: until + 1 }]]);
      } finally {
        a.close();
        b.close();
      }
    });
  });
}
