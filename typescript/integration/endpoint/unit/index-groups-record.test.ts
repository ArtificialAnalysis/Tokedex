import assert from "node:assert/strict";
import { test } from "vitest";
import {
  indexGroupsRecordPlan,
  INDEX_GROUPS_RECORD_REQUEST_BUDGETS,
} from "../matrix/index-groups-record-cells.ts";
import { cellRequestBudget } from "../config/request-budgets.ts";
import type { CompiledAuthorityModelGroup } from "../targets/slug-bindings.ts";

const strategies = ["model-group.time-per-task.v1"];
const modelGroups: CompiledAuthorityModelGroup[] = strategies.map(
  (strategy, index) => ({
    modelGroupId: `fixture-group-${index}`,
    publicModelId: `fixture/public-${index}`,
    enabled: true,
    discovery: { listed: true },
    modelGroupStrategy: { modelGroupStrategyId: strategy },
    maxRequestNativeAttempts: 3,
    clientDialects: [],
  }),
);

test("index recording subjects come from the installed strategy witnesses, not public spelling", () => {
  const plan = indexGroupsRecordPlan({ modelGroups });
  assert.deepEqual(
    new Set(plan.cells.map((cell) => cell.slug)),
    new Set(modelGroups.map((group) => group.publicModelId)),
  );
  assert.deepEqual(
    new Set(Object.keys(plan.memberBindings)),
    new Set(modelGroups.map((group) => group.publicModelId)),
  );
  const scenarios = new Set(["agent-tool-turn"]);
  assert.deepEqual(
    plan.cells.map(({ client, protocol, scenario }) => ({
      client,
      protocol,
      scenario,
    })),
    [
      {
        client: "codex-cli",
        protocol: "responses",
        scenario: "agent-tool-turn",
      },
      {
        client: "stirrup-agent",
        protocol: "responses",
        scenario: "agent-tool-turn",
      },
    ],
  );
  for (const cell of plan.cells) {
    assert.ok(scenarios.has(cell.scenario));
    assert.equal(cell.fidelity, "strict");
    const budgets: Readonly<Record<string, number>> = {
      "agent-tool-turn": 3,
    };
    assert.equal(
      cellRequestBudget(cell.scenario, INDEX_GROUPS_RECORD_REQUEST_BUDGETS),
      budgets[cell.scenario],
    );
  }
  assert.equal(
    new Set(plan.cells.map((cell) => cell.id)).size,
    plan.cells.length,
  );
});

test("index recording refuses absent, disabled, hidden or ambiguous strategy witnesses", () => {
  for (const rows of [
    modelGroups.slice(1),
    modelGroups.map((group, index) =>
      index === 0 ? { ...group, enabled: false } : group,
    ),
    modelGroups.map((group, index) =>
      index === 0 ? { ...group, discovery: { listed: false } } : group,
    ),
    [
      ...modelGroups,
      {
        ...modelGroups[0]!,
        modelGroupId: "fixture-duplicate",
        publicModelId: "fixture/duplicate",
      },
    ],
  ]) {
    assert.throws(
      () => indexGroupsRecordPlan({ modelGroups: rows }),
      /requires one installed Group/,
    );
  }
});
