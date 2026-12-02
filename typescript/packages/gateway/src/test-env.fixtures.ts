// THE ONE VERIFIER ROOT THIS SUITE RUNS UNDER.
//
// The MASTER key is stored as a verifier too, so nearly every
// test in this package resolves the verifier root twice per request: once when
// the fixture computes `masterKeyVerifier`, once when the gateway checks the
// presented token. Those two resolutions must reach the SAME root or the request
// 401s — and the failure names nothing about roots, so it reads as a broken
// route, a broken codec, anything but what it is.
//
// `test-setup.fixtures.ts` pins this value into `process.env` for the whole
// suite, which was sufficient while `authenticate()` read the ambient
// environment. IT IS NOT SUFFICIENT NOW. The env is INJECTED: a
// suite that hands the gateway `env: { OPENAI_API_KEY: 'sk-test' }` has handed
// it a map with no root in it, and the root now resolves from THAT map rather
// than from the process — which is the entire point of the seam. So an injected
// env map has to carry the root itself, and this is where it comes from: one
// helper, one root, spelled the same way in every suite.
//
// THE RULE FOR A SUITE THAT INJECTS AN ENV: build it with `testEnv({ … })`, and
// compute every credential under that same map —
// `computeMasterKeyVerifier('master', ENV)`, `mintVirtualKey(undefined, ENV)`.
// Mint-under-one-root/verify-under-another is not a thing a fixture should be
// able to do by omission.
//
// Suites that deliberately exercise DISAGREEING roots (`authenticate.test.ts`,
// `app.test.ts`, the sentinel canary's V2 root) pin their own local roots
// instead. That is a property under test, not a fixture to share.

import { VERIFIER_ROOT_ENV, VERIFIER_ROOT_DIR_ENV } from './auth/verifier-root-env.js';

/** The suite's pinned root. Hex, because a root is validated as 256-bit hex. */
export const TEST_VERIFIER_ROOT = 'a'.repeat(64);

/**
 * The minimum an injected env map must contain to authenticate anything: the
 * pinned root, and the password pepper, so no boot reads or creates the pepper
 * file in the real home's state directory.
 */
export const ROOT_ENV = { [VERIFIER_ROOT_ENV]: TEST_VERIFIER_ROOT, TOKEDEX_PASSWORD_PEPPER: 'c'.repeat(64) } as const;

/**
 * An injected env map that can authenticate: the pinned root plus whatever the
 * suite actually cares about (provider keys, feature switches).
 */
export function testEnv(overrides: Readonly<Record<string, string>> = {}): Record<string, string> {
  return { ...ROOT_ENV, ...overrides };
}

/**
 * The value `test-setup.fixtures.ts` pins `TOKEDEX_VERIFIER_ROOT_DIR` to, so
 * the process-env fallback cannot reach a real state directory. Lives here
 * rather than in the preload so the canary that asserts the pin does not have to
 * import the preload (re-importing it would re-run its side effects).
 *
 * UNCREATABLE BY CONSTRUCTION: `/dev/null` is a character device, not a
 * directory, so `mkdirSync` under it fails ENOTDIR on every POSIX platform and
 * the load-or-create path raises `VerifierRootUnavailableError` naming this
 * path. A relative or temp-dir sentinel would be creatable, which is how a
 * "poison" value quietly becomes a working one.
 */
export const POISON_VERIFIER_ROOT_DIR = '/dev/null/tokedex-tests-must-inject-a-verifier-root';

/** Re-exported so the preload names the variables through one import. */
export { VERIFIER_ROOT_ENV, VERIFIER_ROOT_DIR_ENV };
