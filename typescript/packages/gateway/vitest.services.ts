// Vitest global setup for the Postgres and Redis suites: the adapters'
// conformance suites and the gateway's database project. One disposable
// Postgres and one Redis container serve the whole run, through
// Testcontainers, however many of those projects it selects; Docker must be
// reachable. Each test file then gets a database and a Redis database of its
// own (vitest.services-setup.ts), so files run in parallel: Kysely's migrator
// reads every schema's catalog in a database, so a file dropping its schema
// could otherwise fail another one migrating.
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    /** The run's Postgres, as its superuser: vitest.services-setup.ts makes each file's database there. */
    tokedexTestPostgresUrl: string;
    /** The run's Redis, with enough logical databases for one per test file. */
    tokedexTestRedisUrl: string;
  }
}

interface Services {
  readonly postgres: StartedPostgreSqlContainer;
  readonly redis: StartedRedisContainer;
}

// Each project loads this module on its own, so the containers and their
// users are counted on the process that runs every project's global setup.
const shared = globalThis as typeof globalThis & { tokedexTestServices?: { started: Promise<Services>; users: number } };

async function start(): Promise<Services> {
  const [postgres, redis] = await Promise.all([
    new PostgreSqlContainer('postgres:17')
      .withUsername('aa_router')
      .withPassword('aa_router')
      .withDatabase('aa_router')
      // Durability is the container's to lose: it is discarded after the run.
      .withCommand(['postgres', '-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off', '-c', 'max_connections=1000'])
      .start(),
    new RedisContainer('redis:7').withCommand(['redis-server', '--databases', '1024']).start(),
  ]);
  return { postgres, redis };
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  shared.tokedexTestServices ??= { started: start(), users: 0 };
  const services = shared.tokedexTestServices;
  services.users += 1;
  const { postgres, redis } = await services.started;
  project.provide('tokedexTestPostgresUrl', postgres.getConnectionUri());
  project.provide('tokedexTestRedisUrl', redis.getConnectionUrl());
  return async () => {
    services.users -= 1;
    if (services.users > 0) return;
    shared.tokedexTestServices = undefined;
    await Promise.all([postgres.stop(), redis.stop()]);
  };
}
