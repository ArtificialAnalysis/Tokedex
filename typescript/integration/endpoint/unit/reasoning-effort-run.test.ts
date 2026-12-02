import assert from "node:assert/strict";
import { test } from "vitest";

import { copilotArguments } from "../clients/copilot.ts";
import { harnessEnvironment } from "../mock/run-shared.ts";
import { requiredRecordCredentials, resolveScope } from "../mock/scope.ts";
import { targetFromEnvironment } from "../run/target.ts";
import {
  WIDE_HOST,
  sharedCell,
  sharedHostScope,
} from "./shared-host-catalogue.fixtures.ts";

const CELL = sharedCell("agent-tool-turn", "stirrup-agent");
const target = {
  kind: "gateway",
  baseUrl: "http://127.0.0.1:8787",
  bearer: "test-key",
};

test("a cells run at effort high launches Copilot with high", async () => {
  const scope = await resolveScope("cells", {
    ...sharedHostScope({ AA_ROUTER_INTEGRATION_REASONING_EFFORT: "high" }),
    record: true,
    cellIds: [CELL],
  });
  assert.equal(scope.reasoningEffort, "high");
  assert.deepEqual(await requiredRecordCredentials(scope, [WIDE_HOST]), [
    "DEEPINFRA_API_KEY",
  ]);
  // The child environment is rebuilt without the parent's integration
  // settings; the scope's effort is set again explicitly.
  const child = harnessEnvironment(target, "effort-run", {
    reasoningEffort: scope.reasoningEffort,
  });
  assert.equal(child.AA_ROUTER_INTEGRATION_REASONING_EFFORT, "high");
  const effort = targetFromEnvironment(child)?.reasoningEffort;
  assert.equal(effort, "high");
  assert.ok(
    copilotArguments({
      workspace: "/workspace",
      reasoningEffort: effort,
      compaction: false,
    }).includes("--effort=high"),
  );
});

test("a run whose scope states no effort gives its child none, whatever the parent set", async () => {
  const scope = await resolveScope("cells", {
    ...sharedHostScope(),
    record: true,
    cellIds: [CELL],
  });
  assert.equal(scope.reasoningEffort, undefined);
  const parent = process.env.AA_ROUTER_INTEGRATION_REASONING_EFFORT;
  process.env.AA_ROUTER_INTEGRATION_REASONING_EFFORT = "low";
  try {
    const child = harnessEnvironment(target, "no-effort-run", {
      reasoningEffort: scope.reasoningEffort,
    });
    assert.equal(child.AA_ROUTER_INTEGRATION_REASONING_EFFORT, undefined);
  } finally {
    if (parent === undefined)
      delete process.env.AA_ROUTER_INTEGRATION_REASONING_EFFORT;
    else process.env.AA_ROUTER_INTEGRATION_REASONING_EFFORT = parent;
  }
});
