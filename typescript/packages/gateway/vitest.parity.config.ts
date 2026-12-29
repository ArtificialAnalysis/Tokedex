// The parity reference driver: curl against the compiled gateway for every
// case of conformance/parity, writing the goldens the SDK drivers check.
// parity.yml runs it; the `@tokedex/gateway` project leaves it out.
import { definePackageConfig } from '../../vitest.shared.ts';

/** The corpus-wide checks, one file per driver file (src/compiled/parity/reference.fixtures.ts), every request field and every kind of provider answer. */
export const PARITY_REFERENCE_TESTS = 'src/compiled/parity{.reference{,.*},-*.reference}.test.ts';

const config = definePackageConfig(import.meta.url, {
  test: {
    name: 'parity:gateway',
    maxConcurrency: 8,
    // Share the run's generated catalogue inputs across processes. Each worker
    // keeps its own callbacks and may run several reference files.
    globalSetup: ['./vitest.seeded-stores.ts'],
    isolate: false,
  },
});
config.test!.include = [PARITY_REFERENCE_TESTS, 'src/compiled/parity/compatibility.controls.mjs'];
export default config;
