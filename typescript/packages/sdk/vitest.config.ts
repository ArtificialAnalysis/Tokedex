// The SDK's tests, except the parity driver (vitest.parity.config.ts), which
// runs as a project of its own.
import { configDefaults } from 'vitest/config';

import { definePackageConfig } from '../../vitest.shared.ts';
import { PARITY_DRIVER_TESTS } from './vitest.parity.config.ts';

export default definePackageConfig(import.meta.url, {
  test: { exclude: [...configDefaults.exclude, PARITY_DRIVER_TESTS] },
});
