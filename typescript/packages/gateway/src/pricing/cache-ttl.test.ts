import { strict as assert } from 'node:assert';
import { it } from 'vitest';
import { withCacheTtl } from './cache-ttl.js';

it('prices an unattributed cache write at the requested TTL, and never overrides a split the provider reported', () => {
  const written = { inputTokens: 10, outputTokens: 1, cacheCreationInputTokens: 4 };
  assert.deepEqual(withCacheTtl(written, 3600), { ...written, cacheCreationByTtl: [{ ttlSeconds: 3600, tokens: 4 }] });
  assert.equal(withCacheTtl(written, undefined), written);
  const none = { inputTokens: 10, outputTokens: 1 };
  assert.equal(withCacheTtl(none, 3600), none);
  const reported = { ...written, cacheCreationByTtl: [{ ttlSeconds: 300, tokens: 3 }, { ttlSeconds: 3600, tokens: 1 }] };
  assert.equal(withCacheTtl(reported, 3600), reported);
});
