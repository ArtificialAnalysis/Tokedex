// The publication checks run before the site is built.
import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

import { manualVitestOptions } from '../typescript/vitest.manual.mjs';

export default defineConfig({
  // The site's tsconfig maps @/ to src/.
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  test: {
    ...manualVitestOptions,
    testTimeout: 0,
    hookTimeout: 0,
    projects: [
      {
        extends: true,
        test: { name: 'publication', include: ['src/**/*.test.{mts,tsx}', 'scripts/*.test.mjs'] },
      },
    ],
  },
});
