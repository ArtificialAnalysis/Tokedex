// `node:test` for shared suites that still import it, run under Vitest.
//
// The ports conformance suites (`@tokedex/ports/conformance`) are shipped code
// that imports `describe` and `it` from `node:test`. Their node:test consumers
// still run them as they are. In a Vitest project the shared preset aliases
// `node:test` to this module, so the same suites register as Vitest suites.
// It exports only what those suites use: an unsupported import fails at load
// rather than running under the wrong runner.
import { describe, it, test } from 'vitest';

export { describe, it, test };
export default test;
