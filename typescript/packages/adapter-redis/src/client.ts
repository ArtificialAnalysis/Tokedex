// The ioredis client the stores share. `noeviction` is expected on the
// server: every key here is state, not cache, and an evicted lease or
// cooldown is a correctness failure rather than a slowdown.

import { Redis } from 'ioredis';

export interface RedisClientOptions {
  readonly url: string;
  /** Key prefix, default `tokedex:`. */
  readonly keyPrefix?: string;
}

export interface RedisClient {
  readonly redis: Redis;
  readonly keyPrefix: string;
  readonly location: string;
  close(): Promise<void>;
}

/** The URL without credentials, for logs and readiness reports. */
export function describeRedisUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return 'redis://<unparseable-url>';
  }
}

export function createRedisClient(options: RedisClientOptions): RedisClient {
  const keyPrefix = options.keyPrefix ?? 'tokedex:';
  const redis = new Redis(options.url, { maxRetriesPerRequest: 2, enableOfflineQueue: true, lazyConnect: false });
  return {
    redis,
    keyPrefix,
    location: `${describeRedisUrl(options.url)} (prefix ${keyPrefix})`,
    close: async () => {
      await redis.quit().catch(() => redis.disconnect());
    },
  };
}
