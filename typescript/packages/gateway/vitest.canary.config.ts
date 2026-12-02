// The sentinel canary, the compiled secret-leak gate: it boots the compiled
// gateway against a store of sentinel-valued secrets, drives every reachable
// surface, and fails on any sentinel in a response, startup output or written
// artifact. A failure here is a credential-disclosure regression, not a flake;
// a new, deliberate exposure is argued for and registered in KNOWN_EXPOSURES
// in src/sentinel-canary.fixtures.ts.
import { definePackageConfig } from '../../vitest.shared.ts';
import { CANARY_TEST } from './vitest.database-tests.ts';

const config = definePackageConfig(import.meta.url, {
  test: { name: '@tokedex/gateway:canary', sequence: { hooks: 'list' } },
});
config.test!.include = [CANARY_TEST];
export default config;
