// The parity reference driver: curl against the compiled gateway for every
// case of conformance/parity, writing the goldens the SDK drivers check.
// parity.yml runs it; the `@tokedex/gateway` project leaves it out.
import { definePackageConfig } from '../../vitest.shared.ts';

/** The corpus-wide checks and one file per driver file (src/compiled/parity/reference.fixtures.ts). */
export const PARITY_REFERENCE_TESTS = 'src/compiled/parity.reference{,.*}.test.ts';

const config = definePackageConfig(import.meta.url, {
  test: {
    name: 'parity:gateway',
    maxConcurrency: 8,
    // The reference's files are one suite, split so that Vitest runs it on
    // every core. Each must build the whole corpus, which takes about as long
    // as the smallest file's cases, so a worker keeps its modules from one
    // file to the next and builds the corpus once.
    isolate: false,
  },
});
config.test!.include = [PARITY_REFERENCE_TESTS];
export default config;
