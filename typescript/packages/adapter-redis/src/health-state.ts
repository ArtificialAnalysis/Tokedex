// The fleet health state on Redis. Each replica publishes the provider key
// cooldowns it holds as one hash with a TTL a little over the stale window,
// and registers itself in a sorted set by publish time; a fetch reads every
// other live replica's hash and merges per key scope.

import type { Redis } from 'ioredis';
import { mergeReplicaViews, type HealthStateStore, type RemoteKeyCooldown, type ReplicaKeyCooldown } from '@tokedex/engine';
import type { RedisClient } from './client.js';

export interface RedisHealthStateOptions {
  /** Views older than this are dropped; default 2.5 s. */
  readonly staleAfterMs?: number;
}

export function createRedisHealthStateStore(client: RedisClient, options: RedisHealthStateOptions = {}): HealthStateStore {
  const staleAfterMs = options.staleAfterMs ?? 2_500;
  const prefix = `${client.keyPrefix}health:`;
  const redis: Redis = client.redis;
  const replicasKey = `${prefix}replicas`;
  const viewKey = (replicaId: string): string => `${prefix}replica:${replicaId}`;

  return {
    async publish(replicaId, view, at) {
      const key = viewKey(replicaId);
      const pipeline = redis.multi();
      pipeline.del(key);
      const entries = Object.entries(view);
      if (entries.length > 0) pipeline.hset(key, Object.fromEntries(entries.map(([id, cooldown]) => [id, JSON.stringify(cooldown)])));
      pipeline.pexpire(key, staleAfterMs * 2);
      pipeline.zadd(replicasKey, at, replicaId);
      pipeline.zremrangebyscore(replicasKey, '-inf', at - staleAfterMs * 4);
      await pipeline.exec();
    },
    async fetch(excludeReplicaId, at) {
      const live = await redis.zrangebyscore(replicasKey, at - staleAfterMs, '+inf');
      const perScope = new Map<string, ReplicaKeyCooldown[]>();
      // One round trip for every other replica's view, not one per replica:
      // this runs on every sync tick on every replica.
      const others = live.filter((replicaId) => replicaId !== excludeReplicaId);
      if (others.length === 0) return new Map();
      const pipeline = redis.pipeline();
      for (const replicaId of others) pipeline.hgetall(viewKey(replicaId));
      const results = (await pipeline.exec()) ?? [];
      for (const [error, hash] of results) {
        if (error !== null || hash === null || typeof hash !== 'object') continue;
        for (const [id, raw] of Object.entries(hash as Record<string, string>)) {
          try {
            const parsed = JSON.parse(raw) as Partial<ReplicaKeyCooldown> | null;
            // A malformed entry, or one from another version, is ignored, not fatal.
            if (typeof parsed?.cooledDownUntil !== 'number' || !Number.isFinite(parsed.cooledDownUntil)) continue;
            const list = perScope.get(id) ?? [];
            list.push({ cooledDownUntil: parsed.cooledDownUntil });
            perScope.set(id, list);
          } catch {
            // A malformed entry is ignored, not fatal.
          }
        }
      }
      const merged = new Map<string, RemoteKeyCooldown>();
      for (const [id, list] of perScope) {
        const cooldown = mergeReplicaViews(list);
        if (cooldown !== undefined) merged.set(id, cooldown);
      }
      return merged;
    },
    async close() {
      // The client belongs to the caller.
    },
  };
}
