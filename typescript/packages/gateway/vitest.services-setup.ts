// Runs before each test file of a project that uses vitest.services.ts: a
// fresh Postgres database and Redis logical database for this file alone,
// named by TOKEDEX_TEST_DATABASE_URL and TOKEDEX_TEST_REDIS_URL as the suites
// read them.
import { randomBytes } from 'node:crypto';

import { Redis } from 'ioredis';
import pg from 'pg';
import { inject } from 'vitest';

const postgres = new URL(inject('tokedexTestPostgresUrl'));
const database = `test_${randomBytes(6).toString('hex')}`;
const admin = new pg.Client({ connectionString: postgres.href });
await admin.connect();
try {
  await admin.query(`CREATE DATABASE ${database}`);
} finally {
  await admin.end();
}
postgres.pathname = `/${database}`;
process.env.TOKEDEX_TEST_DATABASE_URL = postgres.href;

const redisUrl = inject('tokedexTestRedisUrl');
const redis = new Redis(redisUrl, { lazyConnect: true });
await redis.connect();
let index: number;
try {
  // Database 0 holds the counter; files take 1 upward, up to the container's 1,024.
  index = await redis.incr('tokedex-test:next-database');
} finally {
  await redis.quit();
}
if (index > 1023) throw new Error('more test files than the test Redis has logical databases');
process.env.TOKEDEX_TEST_REDIS_URL = `${redisUrl}/${index}`;
