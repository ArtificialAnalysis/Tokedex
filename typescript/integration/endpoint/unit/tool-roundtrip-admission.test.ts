import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, test } from "vitest";

import { requiresToolRoundtrip } from "../mock/classify.ts";
import {
  cellFixtureKeys,
  cellRoute,
  resolveScope,
  admissionRules,
  toolRoundtripUnadmitted,
} from "../mock/scope.ts";
import { integrationDisposition } from "../report/classify.ts";
import { EndpointIntegrationRun } from "../run/run.ts";
import { TARGET_CAPABILITIES } from "../targets/capabilities.ts";

const TOOLS = "tools.function-roundtrip";

/** The derived refusals for a missing tool roundtrip, not other admission rules. */
const roundtripRules = (
  cells: Parameters<typeof admissionRules>[0],
  scope: Parameters<typeof admissionRules>[1],
) =>
  admissionRules(cells, scope, "gateway").filter(
    (rule) => rule.publicReason === "unsupported",
  );
const REFUSAL = new Set(["expected_public_contract_rejection"]);

type AgentToolScope = Awaited<ReturnType<typeof agentToolScope>>;

async function agentToolScope() {
  const scope = await resolveScope("agent-tool", {
    environment: {},
    targetKind: "gateway",
  });
  const cells = scope.cells.flatMap((cell) => {
    const route = cellRoute(scope, cell);
    if (
      !cellFixtureKeys(cell).some(requiresToolRoundtrip) ||
      route === undefined ||
      route.deployments.length === 0
    )
      return [];
    const tools = route.deployments.some((deployment) =>
      deployment.capabilities.includes(TOOLS),
    );
    return [{ cell, route, tools }];
  });
  const served = cells.find(
    ({ cell, tools }) =>
      tools &&
      scope.families.get(cell.id)?.has("semantic_pass_reduced_evidence"),
  );
  assert.ok(served);
  return { scope, cells, served };
}

/** The same authority with the tool roundtrip removed from every Group. */
function withoutTools(scope: AgentToolScope["scope"]) {
  const authority = structuredClone(scope.authority!);
  for (const group of authority.deploymentGroups) {
    group.capabilities = (group.capabilities ?? []).filter(
      (capability) => capability !== TOOLS,
    );
  }
  return { authority, bindings: scope.bindings };
}

function refusalRow(
  cell: AgentToolScope["served"]["cell"],
  reason = `copilot failed (exit 1): {"code":"unsupported","message":"function tools and tool calls are not supported by this model","type":"invalid_request_error"}`,
) {
  return {
    cell_id: cell.id,
    client: cell.client,
    protocol: cell.protocol,
    scenario: cell.scenario,
    slug: cell.slug,
    fidelity: cell.fidelity,
    fidelity_header: "honoured",
    classification: "gateway_admission_failure",
    provider_dispatched: "unknown",
    http_status: 422,
    reason,
  };
}

test("an agent tool cell expects the first member's missing function tool refusal when no member can serve its tools", async () => {
  const { scope, cells, served } = await agentToolScope();
  for (const { cell, route, tools } of cells) {
    const copilotToolsRefused =
      cell.client === "copilot-cli" &&
      cell.protocol === "chat-completions" &&
      cell.scenario === "agent-tool-turn" &&
      !route.deployments[0]!.capabilities.includes(TOOLS) &&
      route.deployments.every(
        (member) =>
          !member.capabilities.includes("tools.custom-roundtrip") &&
          !member.degradationIds.includes("custom-tool-as-string-function"),
      );
    const refused = !tools || copilotToolsRefused;
    assert.equal(
      roundtripRules([cell], scope).length,
      refused ? 1 : 0,
      cell.id,
    );
    if (refused)
      assert.deepEqual(scope.families.get(cell.id), REFUSAL, cell.id);
  }
  const rules = roundtripRules([served.cell], withoutTools(scope));
  assert.equal(rules.length, 1);
  const judged = (row: ReturnType<typeof refusalRow>, extra = rules) =>
    integrationDisposition(
      { ...row, target_kind: "gateway", target_runtime: "compiled" } as never,
      [...scope.fidelityRules, ...extra],
    );
  assert.deepEqual(judged(refusalRow(served.cell)), {
    green: true,
    outcome: "expected_public_contract_rejection",
  });
  assert.equal(judged(refusalRow(served.cell), []).green, false);
  assert.equal(
    judged(refusalRow(served.cell, "HTTP 422: something else")).green,
    false,
  );
});

test("adding the tool roundtrip to the route's Groups flips the expectation back to a pass", async () => {
  const { served } = await agentToolScope();
  const { cell, route } = served;
  const stripped = {
    ...route,
    deployments: route.deployments.map((deployment) => ({
      ...deployment,
      capabilities: deployment.capabilities.filter(
        (capability) => capability !== TOOLS,
      ),
    })),
  };
  assert.equal(toolRoundtripUnadmitted(cell, stripped), true);
  assert.equal(toolRoundtripUnadmitted(cell, route), false);
});

test("the run judges a registered tool-less cell's admission refusal as its expected outcome", async () => {
  const { scope, served } = await agentToolScope();
  const { cell } = served;
  const root = await mkdtemp(join(tmpdir(), "aa-tool-roundtrip-run-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const run = new EndpointIntegrationRun({
    continuationCustody: "embedded",
    continuationHttpBoundary: "authenticated-entrypoint",
    apiKey: "synthetic-placeholder",
    ...withoutTools(scope),
    context: {
      apiKey: "synthetic-placeholder",
      baseUrl: "https://example.invalid",
      contextWindow: 4096,
      requestHeaders: {},
      codexBin: "codex",
      claudeBin: "claude",
      copilotBin: "copilot",
      stirrupPython: "python",
      temporaryRoot: root,
    },
    environment: {},
    harnessCommit: "a".repeat(40),
    preflight: {
      checks: [],
      errors: [],
      availableSlugs: new Set(),
      contextWindows: new Map(),
      providerScopes: new Map(),
      raw: { models: { responseText: "{}", headers: {}, status: 200 } },
      release: { commit_sha: "b".repeat(40) },
    },
    runDirectory: root,
    runId: "tool-roundtrip-refusal",
    target: {
      baseUrl: "https://example.invalid",
      kind: "router",
      label: "synthetic",
      loopback: false,
      protocol: "router",
      source: "configured",
      gatewayVariant: "gateway",
      capabilities: TARGET_CAPABILITIES.gateway,
    },
    temporaryRoot: join(root, "temporary"),
  });
  const row = refusalRow(
    cell,
    `{"code":"unsupported","message":"function tools and tool calls are not supported by this model"}`,
  );
  assert.equal(run.acceptedDisposition(cell, { ...row }), false);
  run.register(cell);
  assert.equal(run.acceptedDisposition(cell, { ...row }), true);
});
