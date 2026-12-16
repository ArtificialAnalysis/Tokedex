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
import { expectedPublicReason } from "../matrix/expected-errors.ts";
import { admissionRefusals } from "../mock/scope.ts";

type DeploymentFacts = Partial<
  Pick<
    CompiledRouteDeployment,
    | "capabilities"
    | "degradationIds"
    | "approximatedPaths"
    | "reasoningEffortValues"
    | "requiresExplicitToolChoice"
    | "groupId"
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

test("Copilot's Responses grammar tool is served at best effort on the reviewed string-function bridge", () => {
  const cell = {
    ...copilotToolTurn,
    protocol: "responses",
    fidelity: "best_effort",
  };
  // The bridge carries the grammar in the one-string parameter's description.
  // An effort domain with medium, so only the grammar tool is at stake.
  const route = routeOf({
    reasoningEffortValues: ["medium"],
    capabilities: [FUNCTION],
    degradationIds: [STRING_APPROXIMATION],
    providerId: "xai",
    providerDialectId: "openai.responses",
  });
  for (const target of ["gateway", "worker"] as const)
    assert.deepEqual(admissionRefusals(cell, route, target), []);
  // Without a function roundtrip there is no bridge, so the tool is unadmitted.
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
});

test("implicit tool choice is refused before dispatch only when every candidate requires an explicit choice", () => {
  const mandatory = {
    requiresExplicitToolChoice: true as const,
    capabilities: [FUNCTION],
  };
  for (const client of ["copilot-cli", "stirrup-agent"]) {
    for (const scenario of ["agent-tool-turn", "agent-native-compaction"]) {
      const cell = { ...copilotToolTurn, client, scenario };
      const rules = admissionRefusals(cell, routeOf(mandatory), "gateway");
      assert.deepEqual(
        rules.map((rule) => [rule.status, rule.paths, rule.unservedOnly]),
        [[422, ["$.toolChoice"], true]],
      );
      assert.ok(
        !admissionRefusals(
          cell,
          routeOf(mandatory, { capabilities: [FUNCTION] }),
          "gateway",
        ).some((rule) => rule.unservedOnly),
      );
    }
  }
});

test("an exact custom tool candidate on another Group serves a strict router request", () => {
  const approximate = {
    groupId: "approximate",
    capabilities: [FUNCTION, CUSTOM],
    reasoningEffortValues: ["medium"],
    degradationIds: [STRING_APPROXIMATION],
  };
  const exact = {
    groupId: "exact",
    capabilities: [FUNCTION, CUSTOM],
    reasoningEffortValues: ["medium"],
  };
  assert.deepEqual(
    admissionRefusals(copilotToolTurn, routeOf(approximate, exact), "gateway"),
    [],
  );
  const refuses = admissionRefusals(
    copilotToolTurn,
    routeOf(approximate, { ...exact, reasoningEffortValues: ["low"] }),
    "gateway",
  );
  assert.deepEqual(
    refuses.map((rule) => rule.publicReason),
    ["tool-requires-best-effort"],
  );
});

test("Kimi Code's disabled thinking requires a pre-dispatch refusal when no Chat member admits off", () => {
  const cell = {
    ...copilotToolTurn,
    client: "kimi-code",
    protocol: "messages",
    fidelity: "best_effort",
  };
  const positive = {
    capabilities: [FUNCTION],
    reasoningEffortValues: ["low", "high"],
  };
  const route = routeOf(positive);
  const rules = admissionRefusals(cell, route, "gateway");
  assert.deepEqual(
    rules.map((rule) => [rule.status, rule.publicReason, rule.unservedOnly]),
    [[422, "reasoning-effort-value-unadmitted", true]],
  );
  const row = {
    ...cell,
    target_kind: "gateway-compiled",
    target_runtime: "compiled",
    classification: "gateway_admission_failure",
    fidelity_header: "honoured" as const,
    provider_dispatched: false,
    serving_deployment_answered: false,
    proxy_model_requests: 1,
    proxy_error_status: 422,
    proxy_error_code: "unsupported",
    proxy_answers: [
      {
        path: "/v1/messages",
        completed: true,
        status: 422,
        route: {},
        error_body:
          "reasoning effort ($.reasoning.effort) on this model accepts only low or high",
      },
    ],
  };
  assert.equal(
    expectedPublicReason(row, rules),
    "reasoning-effort-value-unadmitted",
  );
  for (const patch of [
    { provider_dispatched: true },
    { provider_dispatched: "unknown" as const },
    { proxy_answers: [] },
    { proxy_model_requests: 2 },
    { proxy_error_code: "other" },
  ]) {
    assert.equal(expectedPublicReason({ ...row, ...patch }, rules), undefined);
  }
  assert.deepEqual(admissionRefusals(cell, route, "gateway", "high"), []);
  const unbound = { capabilities: [FUNCTION] };
  const unboundRow = {
    ...row,
    proxy_answers: [
      {
        ...row.proxy_answers[0]!,
        error_body:
          "reasoning effort ($.reasoning.effort) is not supported by this model; omit it",
      },
    ],
  };
  for (const fidelity of ["strict", "best_effort"]) {
    const turn = { ...cell, fidelity };
    for (const unsupported of [routeOf(unbound), routeOf(unbound, positive)]) {
      const refusals = admissionRefusals(turn, unsupported, "gateway");
      const answer = { ...unboundRow, fidelity };
      assert.equal(
        expectedPublicReason(answer, refusals),
        "reasoning-effort-unadmitted",
      );
      assert.equal(
        expectedPublicReason(
          { ...answer, provider_dispatched: true },
          refusals,
        ),
        undefined,
      );
      assert.equal(
        expectedPublicReason({ ...row, fidelity }, refusals),
        undefined,
      );
    }
    assert.deepEqual(
      admissionRefusals(
        turn,
        routeOf(unbound, { ...positive, reasoningEffortValues: ["none"] }),
        "gateway",
      ),
      [],
    );
  }
  assert.deepEqual(
    admissionRefusals(
      cell,
      routeOf(positive, { ...positive, reasoningEffortValues: ["none"] }),
      "gateway",
    ),
    [],
  );
  assert.deepEqual(
    admissionRefusals(
      cell,
      routeOf({ ...positive, providerDialectId: "anthropic.messages" }),
      "gateway",
    ),
    [],
  );
});
