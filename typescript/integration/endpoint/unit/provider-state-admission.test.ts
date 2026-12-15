import assert from "node:assert/strict";
import { test } from "vitest";

import { admissionRefusals } from "../mock/scope.ts";
import type {
  CompiledRoute,
  CompiledRouteDeployment,
} from "../targets/compiled-route.ts";

type DeploymentFacts = Partial<
  Pick<
    CompiledRouteDeployment,
    "capabilities" | "providerId" | "providerDialectId" | "degradationIds"
  >
>;

// Synthetic route facts: one deployment per entry, on the Responses dialect.
function routeOf(...deployments: DeploymentFacts[]): CompiledRoute {
  return {
    groupId: "synthetic-group",
    strategy: "ordered",
    attemptCeiling: undefined,
    contextWindowTokens: undefined,
    deployments: deployments.map(
      (facts) =>
        ({
          providerDialectId: "openai.responses",
          fidelityRequestModes: ["strict", "best_effort"],
          capabilities: [],
          degradationIds: [],
          approximatedPaths: [],
          ...facts,
        }) as unknown as CompiledRouteDeployment,
    ),
  };
}

test("Codex requires cached search on at least one eligible Responses member", () => {
  const native = { capabilities: ["tools.web-search"] };
  const cached = { capabilities: ["tools.cached-web-search"] };
  const translated = {
    providerDialectId: "anthropic.messages",
    degradationIds: ["translate-cached-web-search"],
  };
  for (const scenario of ["agent-tool-turn", "agent-native-compaction"]) {
    for (const fidelity of ["strict", "best_effort"]) {
      const cell = {
        client: "codex-cli",
        protocol: "responses",
        slug: "synthetic/model",
        fidelity,
        scenario,
      };
      const rejected = (...members: DeploymentFacts[]) =>
        admissionRefusals(cell, routeOf(...members), "gateway").some(
          (rule) => rule.publicReason === "web-search-unsupported",
        );
      assert.equal(rejected(), false);
      assert.equal(rejected({}), true);
      assert.equal(rejected({}, native), false);
      assert.equal(rejected({}, cached), false);
      assert.equal(
        rejected({
          ...native,
          providerDialectId: translated.providerDialectId,
        }),
        true,
      );
      assert.equal(rejected({}, translated), fidelity === "strict");
      assert.equal(
        rejected({ degradationIds: ["translate-hosted-web-search"] }),
        true,
      );
    }
  }
});

const CONTINUATION = "continuation.provider-state";
const stirrupReplay = {
  client: "stirrup",
  protocol: "responses",
  scenario: "non-agent-transcript-replay",
  slug: "synthetic/model",
  fidelity: "strict",
} as const;

test("Stirrup's Responses transcript replay expects the provider-state refusal when xAI answers first and no member binds the continuation", () => {
  const refused = (route: CompiledRoute | undefined, cell = stirrupReplay) =>
    admissionRefusals(cell, route, "gateway").length > 0;

  assert.equal(refused(routeOf({ providerId: "xai" })), true);
  // A second member that binds no continuation changes nothing: the refusal
  // comes before any member is picked.
  assert.equal(
    refused(routeOf({ providerId: "xai" }, { providerId: "azure" })),
    true,
  );
  // Each guard, removed alone, admits a route it would otherwise refuse.
  assert.equal(
    refused(routeOf({ providerId: "azure" }, { providerId: "xai" })),
    false,
  );
  assert.equal(
    refused(
      routeOf(
        { providerId: "xai" },
        { providerId: "azure", capabilities: [CONTINUATION] },
      ),
    ),
    false,
  );
  assert.equal(
    refused(
      routeOf({
        providerId: "xai",
        providerDialectId: "openai.chat-completions",
      }),
    ),
    false,
  );
  assert.equal(
    refused(routeOf({ providerId: "xai" }), {
      ...stirrupReplay,
      client: "curl",
    } as never),
    false,
  );
  assert.equal(refused(undefined), false);
  assert.equal(refused(routeOf()), false);
});
