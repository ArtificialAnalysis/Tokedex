// The self-host setup and native SDK release checks in the repository's
// `scripts/` directory:
// `pnpm exec vitest run --project self-host:release`. These tests never ran
// with the shared gateway setup file, so this project takes only the run
// options and per-file isolation of `vitest.shared.ts`, not its preset.
import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

import { runOptions } from '../../../vitest.shared.ts';

const SCRIPTS = fileURLToPath(new URL('../../../../scripts/', import.meta.url));

export default defineConfig({
  root: SCRIPTS,
  test: {
    ...runOptions,
    name: 'self-host:release',
    // A project found through the root config's `projects` glob is rooted at
    // this file's directory whatever `root` says, so `dir` names where to look.
    dir: SCRIPTS,
    include: ['quickstart.test.mjs', 'native-sdk-release.test.mjs'],
    pool: 'forks',
    isolate: true,
    // A hang ceiling, not a speed watchdog: one generous limit for every test and hook (AGENTS.md).
    testTimeout: 300_000,
    hookTimeout: 300_000,
    includeTaskLocation: true,
  },
});
