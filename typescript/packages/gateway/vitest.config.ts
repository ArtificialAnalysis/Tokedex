// The gateway's unit and integration tests: everything under src/ except the
// database suites (vitest.database.config.ts), the secret-leak canary
// (vitest.canary.config.ts) and the parity reference (vitest.parity.config.ts),
// which run as projects of their own.
import { configDefaults } from 'vitest/config';

import { definePackageConfig } from '../../vitest.shared.ts';
import { CANARY_TEST, databaseTests } from './vitest.database-tests.ts';
import { PARITY_REFERENCE_TESTS } from './vitest.parity.config.ts';

export default definePackageConfig(import.meta.url, {
  test: {
    exclude: [...configDefaults.exclude, ...databaseTests(), CANARY_TEST, PARITY_REFERENCE_TESTS],
    // node:test ran after hooks in the order they were registered.
    sequence: { hooks: 'list' },
    globalSetup: ['./vitest.seeded-stores.ts'],
  },
});
