// Runs against a disposable Postgres and Redis (../gateway/vitest.services.ts),
// with a database and a Redis database of its own per file. Needs Docker.
import { definePackageConfig } from '../../vitest.shared.ts';

export default definePackageConfig(import.meta.url, {
  test: {
    globalSetup: ['../gateway/vitest.services.ts'],
    setupFiles: ['../gateway/vitest.services-setup.ts'],
    // node:test ran after hooks in the order they were registered.
    sequence: { hooks: 'list' },
  },
});
