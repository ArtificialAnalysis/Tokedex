// The live-conformance framework's credential-free unit tests. `src/post-sdk/`
// is the `self-host:post-sdk` project (src/post-sdk/vitest.config.ts), which
// CI runs with the self-host distribution's tests; this one runs with the
// parity tooling's.
import { configDefaults } from 'vitest/config';

import { definePackageConfig } from '../../vitest.shared.ts';

export default definePackageConfig(import.meta.url, {
  test: {
    exclude: [
      ...configDefaults.exclude,
      'src/post-sdk/**',
      // Shared helpers for the provider-baseline tests, under a test file's name; it holds no tests.
      'src/provider-baseline/test-fixture.test.ts',
    ],
  },
});
