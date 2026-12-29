// The tests that count a package's own work, such as the proofs provider-configuration runs.
// They read the count from source, so the gateway must load that package from source too, not from its build.
import { definePackageConfig } from '../../vitest.shared.ts';
import { sourceAliases } from '../../vitest.source.ts';

export const SOURCE_TESTS = 'src/compiled/installed-authority.test.ts';

const config = definePackageConfig(import.meta.url, {
  resolve: { alias: sourceAliases() },
  test: { name: '@tokedex/gateway:source', sequence: { hooks: 'list' } },
});
config.test!.include = [SOURCE_TESTS];
export default config;
