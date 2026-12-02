// Runs every converted package as a Vitest project, each from its own
// `vitest.config.ts` (see vitest.shared.ts). `pnpm exec vitest run --project
// <package name>` runs one; a test file path runs that file.
import { join } from 'node:path';

import { defineConfig } from 'vitest/config';

import { defineTestProject, runOptions, TYPESCRIPT_ROOT } from './vitest.shared.ts';

export default defineConfig({
  test: {
    ...runOptions,
    projects: [
      'packages/**/vitest.config.ts',
      'packages/**/vitest.*.config.ts',
      'integration/**/vitest.config.ts',
      '!**/node_modules/**',
      // The ESLint rule tests.
      'eslint/vitest.config.ts',
      // The tooling tests in scripts/.
      defineTestProject('scripts', join(TYPESCRIPT_ROOT, 'scripts'), ['*.test.{ts,mjs}']),
    ],
  },
});
