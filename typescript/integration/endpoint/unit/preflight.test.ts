import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "vitest";

import {
  compiledDiscoveryRows,
  PREFLIGHT_CHECK_NAMES,
  PUBLIC_PROTOCOLS,
} from "../run/preflight.ts";
import { reviewedCompiledAuthority } from "./preflight-fixtures.ts";

test("preflight names are derived from the check table, never hand-written", async () => {
  const source = await readFile(
    new URL("../run/preflight-checks.ts", import.meta.url),
    "utf8",
  );
  assert.match(
    source,
    /const PREFLIGHT_CHECK_NAMES = Object\.freeze\(\s*PREFLIGHT_CHECKS\.map\(/u,
    "PREFLIGHT_CHECK_NAMES must be derived from the PREFLIGHT_CHECKS table",
  );
  assert.doesNotMatch(
    source,
    /const PREFLIGHT_CHECK_NAMES = Object\.freeze\(\[/u,
    "PREFLIGHT_CHECK_NAMES must not be a literal array",
  );
});

test("one admission check exists for every public protocol", () => {
  for (const { id } of PUBLIC_PROTOCOLS) {
    assert.ok(
      PREFLIGHT_CHECK_NAMES.includes(`${id} edge-to-Worker admission`),
      `no admission check derived for ${id}`,
    );
  }
  const admission = PREFLIGHT_CHECK_NAMES.filter((name) =>
    name.endsWith("edge-to-Worker admission"),
  );
  assert.equal(admission.length, PUBLIC_PROTOCOLS.length);
});

test("the router check set is the one the Vitest suite enumerates", () => {
  assert.deepEqual(
    [...PREFLIGHT_CHECK_NAMES],
    [
      "target configuration",
      "health",
      "readiness and release identity",
      "compiled model discovery",
      "compiled compaction discovery",
      "missing authentication envelope",
      "malformed authentication envelope",
      "responses edge-to-Worker admission",
      "chat-completions edge-to-Worker admission",
      "messages edge-to-Worker admission",
    ],
  );
});

test("compiled Worker discovery authority fails closed before the preflight", async () => {
  const authority = await reviewedCompiledAuthority();
  assert.throws(() => compiledDiscoveryRows({}), /no deploymentGroups array/u);
  assert.throws(
    () => compiledDiscoveryRows({ deploymentGroups: [] }),
    /no enabled-and-listed public discovery rows/u,
  );
  assert.throws(
    () =>
      compiledDiscoveryRows({
        deploymentGroups: authority.deploymentGroups.map((group) => ({
          ...group,
          enabled: false,
        })),
      }),
    /no enabled-and-listed public discovery rows/u,
  );
  const first = authority.deploymentGroups.find(
    (group) => group.enabled && group.discovery?.listed,
  );
  assert.ok(first !== undefined);
  assert.throws(
    () =>
      compiledDiscoveryRows({
        deploymentGroups: [{ ...first, clientDialectId: 1 }],
      }),
    /no dialect/u,
  );
  assert.throws(
    () =>
      compiledDiscoveryRows({
        deploymentGroups: [...authority.deploymentGroups, first],
      }),
    /duplicate/u,
  );
  const rows = compiledDiscoveryRows(authority);
  const listedDialects = new Map<string, string[]>();
  for (const group of authority.deploymentGroups) {
    if (!group.enabled || !group.discovery?.listed) continue;
    listedDialects.set(group.publicModelId, [
      ...(listedDialects.get(group.publicModelId) ?? []),
      group.clientDialectId,
    ]);
  }
  const grouped = new Set(
    (authority.modelGroups ?? []).map((group) => group.publicModelId),
  );
  const multi = [...listedDialects].find(
    ([model, dialects]) => !grouped.has(model) && new Set(dialects).size >= 3,
  );
  assert.ok(multi, "no model is listed on three dialects");
  assert.deepEqual(
    rows
      .filter((row) => row.model === multi[0])
      .map((row) => row.clientDialectId)
      .sort(),
    [...multi[1]].sort(),
    "same model remains discoverable on every dialect it is listed on",
  );
});
