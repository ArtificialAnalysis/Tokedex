import assert from "node:assert/strict";
import { test } from "vitest";

import { TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID as TOOLS_PIN } from "@tokedex/engine";

import type {
  CompiledRoute,
  CompiledRouteDeployment,
} from "../targets/compiled-route.ts";
import {
  copilotEffortUnadmitted,
  customToolUnadmitted,
} from "../mock/copilot-admission.ts";
import { admissionRefusals } from "../mock/scope.ts";
import { integrationDisposition } from "../report/classify.ts";
import type { DispositionRow } from "../report/types.ts";

type DeploymentFacts = Partial<
  Pick<
    CompiledRouteDeployment,
    | "capabilities"
    | "degradationIds"
    | "approximatedPaths"
    | "reasoningEffortValues"
    | "providerId"
    | "providerDialectId"
  >
>;

// Synthetic route facts: one deployment per entry, with the rest of its
// fields fixed. Nothing here names a provider or a shipped model.
function routeOf(...deployments: DeploymentFacts[]): CompiledRoute {
  return {
    groupId: "synthetic-group",
    strategy: "single",
    attemptCeiling: undefined,
    contextWindowTokens: undefined,
    // Only the fields admission reads are set; the rest is the Group's identity.
    deployments: deployments.map(
      (facts) =>
        ({
          providerDialectId: "openai.chat-completions",
          fidelityRequestModes: ["strict", "best_effort"],
          capabilities: [],
          degradationIds: [],
          approximatedPaths: [],
          ...facts,
        }) as unknown as CompiledRouteDeployment,
    ),
  };
}

const FUNCTION = "tools.function-roundtrip";
const CUSTOM = "tools.custom-roundtrip";
const STRING_APPROXIMATION = "custom-tool-as-string-function";
const EFFORT_PATH = "$.reasoning.effort";

const copilotToolTurn = {
  client: "copilot-cli",
  protocol: "chat-completions",
  scenario: "agent-tool-turn",
  slug: "synthetic/model",
  fidelity: "strict",
} as const;

test("Copilot's custom tool is refused only where the route serves function tools and neither round-trips nor approximates it", () => {
  const refused = (route: CompiledRoute | undefined) =>
    customToolUnadmitted(copilotToolTurn, route);

  assert.equal(refused(routeOf({ capabilities: [FUNCTION] })), true);
  // Each guard, removed alone, admits a route it would otherwise refuse.
  assert.equal(refused(routeOf({ capabilities: [] })), false);
  assert.equal(refused(routeOf({ capabilities: [FUNCTION, CUSTOM] })), false);
  assert.equal(
    refused(
      routeOf({
        capabilities: [FUNCTION],
        degradationIds: [STRING_APPROXIMATION],
      }),
    ),
    false,
  );
  assert.equal(
    customToolUnadmitted(
      { ...copilotToolTurn, client: "stirrup-agent" },
      routeOf({ capabilities: [FUNCTION] }),
    ),
    false,
  );
  assert.equal(
    customToolUnadmitted(
      { ...copilotToolTurn, scenario: "one-shot" },
      routeOf({ capabilities: [FUNCTION] }),
    ),
    false,
  );
  // A member narrowed out of tool round trips is skipped for every tool, so
  // the rest decide: no member takes the custom tool, and the engine refuses it.
  assert.equal(
    refused(routeOf({ capabilities: [FUNCTION] }, { capabilities: [] })),
    true,
  );
  // Every deployment must be refused, not any one of them.
  assert.equal(refused(undefined), false);
  assert.equal(refused(routeOf()), false);
  assert.equal(
    refused(
      routeOf(
        { capabilities: [FUNCTION] },
        { capabilities: [FUNCTION, CUSTOM] },
      ),
    ),
    false,
  );
});

test("Copilot's effort is refused where its Group's domain excludes medium, save a Group that pins effort none for tools", () => {
  const refused = (route: CompiledRoute | undefined) =>
    copilotEffortUnadmitted(copilotToolTurn, route);

  assert.equal(refused(routeOf({ reasoningEffortValues: ["high"] })), true);
  assert.equal(
    refused(
      routeOf({
        reasoningEffortValues: ["high"],
        approximatedPaths: [EFFORT_PATH],
      }),
    ),
    true,
  );
  assert.equal(
    refused(
      routeOf({
        reasoningEffortValues: ["none", "max"],
        approximatedPaths: [EFFORT_PATH],
      }),
    ),
    true,
  );
  assert.equal(refused(routeOf({ reasoningEffortValues: ["none"] })), true);
  // An approximation at the effort path is not the pin, whatever the domain.
  assert.equal(
    refused(
      routeOf({
        reasoningEffortValues: ["none"],
        approximatedPaths: [EFFORT_PATH],
      }),
    ),
    true,
  );
  // The pin needs its approximation at the effort path too.
  assert.equal(
    refused(
      routeOf({
        reasoningEffortValues: ["none", "high"],
        degradationIds: [TOOLS_PIN],
      }),
    ),
    true,
  );
  // With both, the engine pins effort none for Copilot's tools before it reads
  // the domain, so a domain without medium refuses nothing.
  for (const reasoningEffortValues of [["none"], ["none", "low", "high"]]) {
    assert.equal(
      refused(
        routeOf({
          reasoningEffortValues,
          degradationIds: [TOOLS_PIN],
          approximatedPaths: [EFFORT_PATH],
        }),
      ),
      false,
      reasoningEffortValues.join(),
    );
  }
  assert.equal(refused(routeOf({ reasoningEffortValues: ["medium"] })), false);
  // A route that binds no effort at all has nothing to refuse.
  assert.equal(refused(routeOf({})), false);
  assert.equal(
    copilotEffortUnadmitted(
      { ...copilotToolTurn, client: "stirrup-agent" },
      routeOf({ reasoningEffortValues: ["high"] }),
    ),
    false,
  );
});

test("strict Copilot reports the custom tool when another member in the same Group admits its effort", () => {
  const unbound = {
    capabilities: [FUNCTION, CUSTOM],
    degradationIds: [STRING_APPROXIMATION, "drop-unbound-reasoning-effort"],
  };
  const bound = { ...unbound, reasoningEffortValues: ["medium"] };
  for (const target of ["gateway", "worker"] as const) {
    const reasons = (route: CompiledRoute) =>
      admissionRefusals(copilotToolTurn, route, target).map(
        (rule) => rule.publicReason,
      );
    assert.deepEqual(reasons(routeOf(unbound)), [
      "reasoning-effort-unadmitted",
    ]);
    assert.deepEqual(reasons(routeOf(unbound, bound)), [
      "tool-requires-best-effort",
    ]);
    assert.deepEqual(reasons(routeOf(bound, unbound)), [
      "tool-requires-best-effort",
    ]);
  }
});

test("Copilot's Responses grammar tool requires the exact predispatch refusal on the reviewed string-function bridge", () => {
  const cell = {
    ...copilotToolTurn,
    protocol: "responses",
    fidelity: "best_effort",
  };
  const route = routeOf({
    capabilities: [FUNCTION],
    degradationIds: [STRING_APPROXIMATION],
    providerId: "xai",
    providerDialectId: "openai.responses",
  });
  for (const target of ["gateway", "worker"] as const) {
    const rules = admissionRefusals(cell, route, target);
    assert.equal(rules.length, 1);
    const row: DispositionRow = {
      ...cell,
      classification: "sdk_ir_fidelity_failure",
      target_kind: `${target}-compiled`,
      target_runtime: "compiled",
      fidelity_header: "honoured",
      http_status: 422,
      provider_dispatched: false,
      reason:
        "422 request cannot be represented by this deployment without losing required state: $.tools[4].format",
    };
    assert.deepEqual(integrationDisposition(row, rules), {
      green: true,
      outcome: "expected_fidelity_rejection",
    });
    for (const change of [
      { http_status: 400 },
      { provider_dispatched: true },
      { provider_dispatched: "unknown" },
      {
        reason:
          "422 request cannot be represented by this deployment without losing required state: $.tools[4]",
      },
      {
        reason:
          "422 request cannot be represented by this deployment without losing required state: $.tools[0].format",
      },
      { client: "stirrup-agent" },
    ] as const)
      assert.equal(
        integrationDisposition({ ...row, ...change }, rules).green,
        false,
      );
  }
  const noFunctions = routeOf({
    degradationIds: [STRING_APPROXIMATION],
    providerId: "xai",
    providerDialectId: "openai.responses",
  });
  assert.deepEqual(
    admissionRefusals(cell, noFunctions, "gateway").map(
      (rule) => rule.publicReason,
    ),
    ["unsupported"],
  );
  for (const changed of [
    routeOf({
      // An effort domain with medium, so only the grammar tool is at stake.
      reasoningEffortValues: ["medium"],
      capabilities: [FUNCTION],
      degradationIds: [STRING_APPROXIMATION],
      providerId: "fixture-provider",
      providerDialectId: "openai.responses",
    }),
    routeOf({
      reasoningEffortValues: ["medium"],
      capabilities: [FUNCTION],
      degradationIds: [STRING_APPROXIMATION],
      providerId: "xai",
      providerDialectId: "openai.chat-completions",
    }),
    routeOf({
      reasoningEffortValues: ["medium"],
      capabilities: [FUNCTION],
      providerId: "xai",
      providerDialectId: "openai.responses",
    }),
  ])
    assert.deepEqual(admissionRefusals(cell, changed, "gateway"), []);
});
