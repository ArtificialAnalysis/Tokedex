// The dashboard's unit tests: its shared modules (src/), its React components
// (frontend/) and its build scripts (scripts/). The browser suites under test/
// run under Playwright (playwright.config.mjs).
import { definePackageConfig } from '../../vitest.shared.ts';

const config = definePackageConfig(import.meta.url, {
  test: {
    // node:test ran after hooks in the order they were registered.
    sequence: { hooks: 'list' },
  },
});
// Merging would add these to the preset's `src/**/*.test.ts`, not replace it.
config.test!.include = ['src/**/*.test.ts', 'frontend/**/*.test.tsx', 'scripts/*.test.mjs'];
export default config;
