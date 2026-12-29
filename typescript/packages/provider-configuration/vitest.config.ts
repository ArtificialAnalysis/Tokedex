import { definePackageConfig } from '../../vitest.shared.ts';
import { sourceAliases } from '../../vitest.source.ts';

// The package's own `#` import names its build, so without these the tests would run a built validator.
export default definePackageConfig(import.meta.url, { resolve: { alias: sourceAliases() } });
