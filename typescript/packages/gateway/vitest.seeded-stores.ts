// Vitest global setup for the gateway project: one directory for the whole run
// where src/config/seeded-store.fixtures.ts keeps each store template that takes
// seconds to seed, so a template is seeded once in a run rather than once in
// every test file that uses it. The first test process that asks for a
// template seeds it there: seeding here would load the shipped authority in the
// main process of every run, most of which use no seeded store.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const directory = await mkdtemp(join(tmpdir(), 'gateway-seeded-stores-'));
  project.provide('gatewaySeededStores', directory);
  return () => rm(directory, { recursive: true, force: true });
}
