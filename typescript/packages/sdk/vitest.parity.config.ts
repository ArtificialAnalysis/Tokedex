// The TypeScript SDK parity driver: every conformance/parity case replayed
// through the SDK must reproduce the gateway reference's golden. parity.yml
// runs it; the `@tokedex/sdk` project leaves it out.
import { definePackageConfig } from '../../vitest.shared.ts';

/** The corpus-wide checks and one file per driver file (src/parity-cases.fixtures.ts). */
export const PARITY_DRIVER_TESTS = 'src/parity{,.*}.test.ts';

const config = definePackageConfig(import.meta.url, {
  test: { name: 'parity:typescript', maxConcurrency: 8 },
});
config.test!.include = [PARITY_DRIVER_TESTS];
export default config;
