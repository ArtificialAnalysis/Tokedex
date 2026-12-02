import { join } from "node:path";

import {
  FIXTURE_SCHEMA,
  assertNoSecretPatterns,
  canonicalStringify,
  fixtureId,
  fixturePath as fixturePathCore,
  loadFixture as loadFixtureCore,
  loadFixtureStore as loadFixtureStoreCore,
} from "@tokedex/llm-replay";

import { INTEGRATION_ROOT } from "../config/paths.ts";
import { assertSanitized } from "../report/evidence-store.ts";

/**
 * The fixture store (schema, loaders, canonical serialization) lives in
 * @tokedex/llm-replay. What stays here is this suite's root directory and
 * its extra secret patterns on top of the evidence store's sanitize pass.
 *
 * Checked-in fixtures live under one directory per provider boundary:
 * fixtures/<provider>/<wire>/<key>.json. New provider wires add directories,
 * never schema changes.
 */
const FIXTURES_ROOT = join(INTEGRATION_ROOT, "mock", "fixtures");

/**
 * Checked-in fixtures refuse more than the evidence store does: the HMAC
 * variable name and any developer- or virtual-key prefix, not just full credential
 * shapes.
 */
const EXTRA_SECRET_PATTERNS = Object.freeze([
  /AA_ROUTER_AUTH_HMAC/u,
  /aar_dev_np/u,
  /tokedex_vk_/u,
]);

/** Refuse to persist anything that resembles credential material. */
function assertNoSecrets(serialized: string) {
  assertSanitized(serialized);
  assertNoSecretPatterns(serialized, EXTRA_SECRET_PATTERNS);
}

function fixturePath(
  tuple: Parameters<typeof fixturePathCore>[0],
  root = FIXTURES_ROOT,
) {
  return fixturePathCore(tuple, root);
}

function loadFixture(
  tuple: Parameters<typeof loadFixtureCore>[0],
  root = FIXTURES_ROOT,
) {
  return loadFixtureCore(tuple, root);
}

function loadFixtureStore(
  tuples: Parameters<typeof loadFixtureStoreCore>[0],
  root = FIXTURES_ROOT,
) {
  return loadFixtureStoreCore(tuples, root);
}

export {
  FIXTURES_ROOT,
  FIXTURE_SCHEMA,
  assertNoSecrets,
  canonicalStringify,
  fixtureId,
  fixturePath,
  loadFixture,
  loadFixtureStore,
};
