// The parity reference driver: curl against the compiled gateway for every
// case of conformance/parity, writing the goldens the SDK drivers check.
// parity.yml runs it; the `@tokedex/gateway` project leaves it out.
import { definePackageConfig } from '../../vitest.shared.ts';

export const PARITY_REFERENCE_TEST = 'src/compiled/parity.reference.test.ts';

const config = definePackageConfig(import.meta.url, {
  test: { name: 'parity:gateway', maxConcurrency: 8 },
});
config.test!.include = [PARITY_REFERENCE_TEST];
export default config;
