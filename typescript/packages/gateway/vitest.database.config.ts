// The gateway tests that need Postgres or Redis (vitest.database-tests.ts),
// against disposable containers (vitest.services.ts): one database and one
// Redis database per file, so files run in parallel. Needs Docker.
import { definePackageConfig } from '../../vitest.shared.ts';
import { databaseTests } from './vitest.database-tests.ts';

const config = definePackageConfig(import.meta.url, {
  test: {
    name: '@tokedex/gateway:database',
    globalSetup: ['./vitest.services.ts'],
    setupFiles: ['./vitest.services-setup.ts'],
    sequence: { hooks: 'list' },
  },
});
// Merging would add these to the preset's `src/**/*.test.ts`, not replace it.
config.test!.include = databaseTests();
export default config;
