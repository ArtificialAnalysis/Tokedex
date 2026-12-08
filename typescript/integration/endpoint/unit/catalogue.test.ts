import assert from "node:assert/strict";
import { test } from "vitest";

import { readCatalogue } from "../config/catalogue.ts";
import { TEST_CATALOGUE_PATH } from "../config/paths.ts";

const deepFrozen = (value: unknown): boolean =>
  value === null ||
  typeof value !== "object" ||
  (Object.isFrozen(value) && Object.values(value).every(deepFrozen));

test("every read of a catalogue path shares one deep-frozen value", () => {
  const contents = readCatalogue(TEST_CATALOGUE_PATH);
  const routes = readCatalogue(TEST_CATALOGUE_PATH, "routes");
  assert.equal(readCatalogue(TEST_CATALOGUE_PATH), contents);
  assert.equal(readCatalogue(TEST_CATALOGUE_PATH, "routes"), routes);
  assert.ok(deepFrozen(contents));
  assert.ok(deepFrozen(routes));
});
