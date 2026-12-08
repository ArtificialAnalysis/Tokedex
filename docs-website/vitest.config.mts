// The publication checks run before the site is built.
import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

import { manualVitestOptions } from '../typescript/vitest.manual.mjs';

export default defineConfig({
  // The site's tsconfig maps @/ to src/.
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  test: {
    ...manualVitestOptions,
    // A hang ceiling, not a speed watchdog: one generous limit for every test and hook (AGENTS.md).
    testTimeout: 300_000,
    hookTimeout: 300_000,
    projects: [
      {
        extends: true,
        test: { name: 'publication', include: ['src/**/*.test.{mts,tsx}', 'scripts/*.test.mjs'] },
      },
    ],
  },
});
