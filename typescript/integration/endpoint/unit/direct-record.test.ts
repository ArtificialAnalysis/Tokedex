import assert from "node:assert/strict";
import { test } from "vitest";

import { readCatalogue } from "../config/catalogue.ts";
import {
  buildDirectRecordCells,
  DIRECT_RECORD_ENV,
  DIRECT_RECORD_MODELS,
} from "../matrix/direct-record-cells.ts";
import { harnessEnvironment } from "../mock/run-shared.ts";
import { assertReplayableScope } from "../replay/session.ts";
import {
  recordOutputs,
  requiredRecordCredentials,
  resolveScope,
  routeServesOnly,
} from "../mock/scope.ts";
import type { CompiledProviderConfiguration } from "@tokedex/provider-configuration";

const compiled: CompiledProviderConfiguration = readCatalogue()
  .compiled as never;

test("each refreshed direct model gets a one-shot per dialect and a native tool turn, at both fidelities", () => {
  const cells = buildDirectRecordCells();
  assert.equal(cells.length, 40);
  for (const slug of DIRECT_RECORD_MODELS) {
    const own = cells.filter((cell) => cell.slug === slug);
    const native = slug.startsWith("anthropic/")
      ? "agent-tool-turn::claude-cli::messages"
      : "agent-tool-turn::codex-cli::responses";
    assert.deepEqual(
      own.map((cell) => cell.id).sort(),
      ["best_effort", "strict"]
        .flatMap((fidelity) => [
          ...["chat-completions", "messages", "responses"].map(
            (protocol) =>
              `non-agent-one-shot::curl::${protocol}::${slug}::${fidelity}`,
          ),
          `${native}::${slug}::${fidelity}`,
        ])
        .sort(),
      slug,
    );
  }
});

test("every refreshed direct model has its own Group on each dialect, and Opus 5.5 is reachable only that way", () => {
  for (const slug of DIRECT_RECORD_MODELS) {
    assert.deepEqual(
      compiled.deploymentGroups
        .filter((group) => group.publicModelId === slug && group.enabled)
        .map((group) => group.clientDialectId)
        .sort(),
      ["anthropic.messages", "openai.chat-completions", "openai.responses"],
      slug,
    );
  }
  const aliasModels = new Set([
    ...compiled.deploymentGroups
      .filter((group) => group.publicModelId.startsWith("aa/"))
      .map((group) => group.canonicalModelId),
    ...(compiled.modelGroups ?? []).flatMap((group) =>
      group.clientDialects.flatMap((dialect) =>
        dialect.candidates.map((candidate) => candidate.modelId),
      ),
    ),
  ]);
  assert.equal(aliasModels.has("claude-opus-5-5"), false);
});

test("the direct-record scope records on the compiled gateway alone, on tight budgets, and writes no fixtures", async () => {
  const scope = await resolveScope("direct-record", {
    environment: {},
    targetKind: "gateway",
    record: true,
  });
  assert.equal(scope.cells.length, 40);
  assert.deepEqual(scope.requestBudgets, {
    "non-agent-one-shot": 2,
    "agent-tool-turn": 6,
  });
  assert.equal(scope.clientRequestCeiling, 120);
  assert.equal(recordOutputs(scope).writesFixtures, false);
  assert.deepEqual(await requiredRecordCredentials(scope), [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
  ]);
  for (const targetKind of ["worker", "worker-compiled"]) {
    await assert.rejects(
      resolveScope("direct-record", { environment: {}, targetKind }),
      /compiled gateway/u,
    );
  }
  await assert.rejects(
    resolveScope("direct-record", {
      environment: {},
      targetKind: "gateway",
      gate: true,
    }),
    /compiled gateway/u,
  );
  await assert.rejects(
    resolveScope("direct-record", {
      environment: { AA_ROUTER_INTEGRATION_LIVE_EXCLUDED_SLUGS: "aa/glm" },
      targetKind: "gateway",
      record: true,
    }),
    /historical live exclusions cannot apply to the current catalogue: aa\/glm/u,
  );
});

test("the replay entry point refuses direct-record before it starts anything", () => {
  // A replay refuses a recording-only scope by name, before it resolves the
  // scope, loads a target driver or writes a run directory.
  assert.throws(
    () => assertReplayableScope("direct-record"),
    /direct-record is recording-only/u,
  );
});

test("a direct-record cell binds only routes whose every deployment serves its own model", () => {
  const route = (...deploymentIds: string[]) => ({
    deployments: deploymentIds.map((deploymentId) => ({ deploymentId })),
  });
  // Two hosts' deployments of one model are both its own.
  const own = new Set([
    "fixture-host-a--fixture-model",
    "fixture-host-b--fixture-model",
  ]);
  assert.equal(
    routeServesOnly(route("fixture-host-a--fixture-model"), own),
    true,
  );
  assert.equal(routeServesOnly(route(...own), own), true);
  assert.equal(routeServesOnly(undefined, own), false);
  assert.equal(routeServesOnly(route(), own), false);
  assert.equal(
    routeServesOnly(route("fixture-host-a--fixture-older-model"), own),
    false,
  );
  assert.equal(
    routeServesOnly(
      route(
        "fixture-host-a--fixture-model",
        "fixture-host-a--fixture-other-model",
      ),
      own,
    ),
    false,
  );
});

test("the direct-record flag reaches the suite, and only for that scope", () => {
  const target = {
    kind: "gateway",
    baseUrl: "http://127.0.0.1:8787",
    bearer: "test-key",
  };
  assert.equal(
    harnessEnvironment(target, "direct-record-run", { directRecord: true })[
      DIRECT_RECORD_ENV
    ],
    "1",
  );
  assert.equal(
    harnessEnvironment(target, "ordinary-record-run")[DIRECT_RECORD_ENV],
    undefined,
  );
});
