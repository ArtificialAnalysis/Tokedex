// Each coding agent's generated setup against its installed client and a
// loopback provider: `pnpm test:clients`. endpoint.yml runs it after
// installing the pinned clients, so it stays out of the workspace's projects
// (named `.mts`, which the root config's `vitest.*.config.ts` glob passes
// over). It never ran with the gateway's shared test setup, so it takes only
// the shared run options.
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

import { runOptions } from '../../vitest.shared.ts';

const ROOT = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: ROOT,
  test: {
    ...runOptions,
    name: '@tokedex/gateway-dashboard:clients',
    dir: ROOT,
    include: ['test/agent-clients.test.mjs', 'test/headless-agent-clients.test.mjs', 'test/strict-agent-client-replay.test.mjs'],
    pool: 'forks',
    // A hang ceiling, not a speed watchdog: one generous limit for every test and hook (AGENTS.md).
    testTimeout: 300_000,
    hookTimeout: 300_000,
  },
});
