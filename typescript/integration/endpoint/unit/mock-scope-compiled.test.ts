import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, onTestFinished, test } from "vitest";

import { CATALOGUE_PATH } from "../config/paths.ts";
import {
  buildMatrix,
  hostDirectMatrixSlugs,
  isCompactionScenario,
} from "../matrix/cells.ts";
import {
  FIXTURES_ROOT,
  fixtureId,
  fixturePath,
  loadFixtureStore,
} from "../mock/fixtures.ts";
import { compiledWire } from "../mock/providers.ts";
import { requiresToolRoundtrip } from "../mock/classify.ts";
import { cachedMemberAdmission } from "../mock/member-admission.ts";
import { withoutReplayDebt } from "../mock/recording-known-gaps.ts";
import { checkRequalification } from "../mock/not-re-qualified.ts";
import {
  COMPILED_PINNED_CELLS,
  cellFixtureKeys,
  cellRoute,
  compiledCellFixtures,
  pinnedCell,
  replayExposure,
  recordingIsStrict,
  requiredFixtures,
  resolveScope,
  scopeStamp,
  unattributedFallbacks,
} from "../mock/scope.ts";
import { fixtureValue } from "./fixture-values.ts";
import { ids, routedFixtures } from "./routed-fixtures.ts";
import type { TargetKind } from "../targets/types.ts";

test("unadvertised compaction retains every cell but requires only executable recordings", async () => {
  const scope = await resolveScope("fireworks-record", {
    environment: {},
    targetKind: "gateway",
  });
  // Only Fireworks' own admitted keys can be recorded through a shared Group.
  const admission = cachedMemberAdmission(CATALOGUE_PATH, undefined);
  const expectedCells = (await buildMatrix()).filter(
    (cell) =>
      (hostDirectMatrixSlugs().fireworks ?? []).includes(cell.slug) &&
      cellRoute(scope, cell)?.deployments.some(
        (deployment) =>
          deployment.providerId === "fireworks" &&
          cellFixtureKeys(cell).every(
            (key) =>
              admission(cell, cell.slug, key)?.has(deployment.deploymentId) ??
              true,
          ),
      ) === true,
  );
  assert.ok(expectedCells.length > 0);
  assert.deepEqual(
    [...scope.cellIds].sort(),
    expectedCells.map((cell) => cell.id).sort(),
  );
  const expectedLimited = expectedCells.filter((cell) => {
    const route = cellRoute(scope, cell);
    assert.ok(route && route.deployments.length > 0, cell.id);
    return (
      isCompactionScenario(cell.scenario) &&
      route.contextWindowTokens === undefined
    );
  });
  assert.ok(expectedLimited.length > 0);
  const limited = scope.cells.filter((cell) =>
    scope.families.get(cell.id)?.has("expected_target_limitation"),
  );
  assert.deepEqual(
    limited.map((cell) => cell.id).sort(),
    expectedLimited.map((cell) => cell.id).sort(),
  );
  const tuples = await requiredFixtures(scope);
  const executableCells = expectedCells.filter(
    (cell) => !expectedLimited.includes(cell),
  );
  assert.ok(
    executableCells.some((cell) =>
      cellRoute(scope, cell)!.deployments.some(
        (deployment) => deployment.providerId === "fireworks",
      ),
    ),
  );
  // Each executable cell contributes only the keys its client sends, on
  // each admitted member's native wire, not every key used by its provider.
  const expectedTuples = [
    ...new Set(
      executableCells.flatMap((cell) =>
        cellRoute(scope, cell)!.deployments.flatMap((deployment) => {
          const { provider, wire } = compiledWire(deployment);
          return cellFixtureKeys(cell)
            .filter(
              (key) =>
                (admission(cell, cell.slug, key)?.has(
                  deployment.deploymentId,
                ) ??
                  true) &&
                (!requiresToolRoundtrip(key) ||
                  deployment.capabilities.includes(
                    "tools.function-roundtrip",
                  )) &&
                (recordingIsStrict(provider) ||
                  existsSync(fixturePath({ provider, wire, key }))),
            )
            .map((key) => fixtureId({ provider, wire, key }));
        }),
      ),
    ),
  ].sort();
  assert.deepEqual(tuples.map(fixtureId).sort(), expectedTuples);
  const fixtures = await loadFixtureStore(tuples);
  // Reviewed reasoning-tool debt cells stay out of replay, as in run-mocked.
  assert.equal(
    (await checkRequalification(withoutReplayDebt(scope), fixtures)).exposure
      .size,
    0,
  );
  // Losing a supported model's recording must still fail the replay gate,
  // rather than reclassifying its cell as an expected limitation.
  const tool = fixtures["fireworks/chat-completions/agent-tool"]!;
  const executableToolCell = expectedCells.find(
    (cell) =>
      scope.families.get(cell.id)?.has("semantic_pass_reduced_evidence") &&
      cellFixtureKeys(cell).includes("agent-tool"),
  );
  assert.ok(executableToolCell);
  assert.deepEqual(
    [...fixtureValue(scope.families.get(executableToolCell.id))],
    ["semantic_pass_reduced_evidence"],
  );
  const model = cellRoute(scope, executableToolCell)?.deployments.find(
    (deployment) => deployment.providerId === "fireworks",
  )?.upstreamModelId;
  assert.ok(model);
  assert.ok(Object.hasOwn(tool.responses, model));
  delete tool.responses[model];
  assert.ok((await replayExposure(scope, fixtures)).has(executableToolCell.id));
  const root = await mkdtemp(join(tmpdir(), "aa-fixture-completeness-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await cp(FIXTURES_ROOT, root, { recursive: true });
  await rm(fixturePath(tuples[0]!, root));
  await assert.rejects(
    replayExposure(scope, await loadFixtureStore(tuples, root)),
    /no loaded fixture/u,
  );
});

describe("compiled targets resolve every scope; the coding-review target is refused", () => {
  let base: Awaited<ReturnType<typeof resolveScope>>;
  beforeAll(async () => {
    base = await resolveScope("all");
    for (const targetKind of ["gateway-compiled", "worker-compiled"]) {
      const scope = await resolveScope("all", { environment: {}, targetKind });
      assert.equal(scope.targetKind, targetKind);
      assert.equal(scope.slugSource, "compiled-authority");
      // The same cells exist on every target, so cell ids pair across them.
      assert.deepEqual(scope.cellIds, base.cellIds);
      assert.equal(scope.matrixHash, base.matrixHash);
    }
    await assert.rejects(
      () => resolveScope("pilot", { targetKind: "compiled-client" }),
      /coding-review path, not the endpoint matrix/u,
    );
  });
  test("replay exposure gates tool keys by each exact mixed-route candidate capability", async () => {
    const source = base.authority!.deploymentGroups.find(
      (group) =>
        group.clientDialectId === "openai.chat-completions" &&
        group.operation.providerDialectId === "openai.chat-completions" &&
        group.deploymentIds.some((id) =>
          base.authority!.deployments.some(
            (deployment) =>
              deployment.deploymentId === id &&
              deployment.providerId === "openai",
          ),
        ),
    )!;
    const deployment = base.authority!.deployments.find((entry) =>
      source.deploymentIds.includes(entry.deploymentId),
    )!;
    const groups = ["text", "tools"].map((kind) => ({
      ...structuredClone(source),
      groupId: `fixture-${kind}`,
      publicModelId: `fixture/${kind}`,
      enabled: true,
      discovery: { listed: true },
      capabilities: kind === "tools" ? ["tools.function-roundtrip"] : [],
      deploymentIds: [`fixture-${kind}-deployment`],
      operation: {
        ...source.operation,
        providerDialectId:
          kind === "tools" ? "openai.responses" : "openai.chat-completions",
      },
    }));
    const authority = {
      ...structuredClone(base.authority!),
      deploymentGroups: groups,
      deployments: groups.map((group) => ({
        ...deployment,
        deploymentId: group.deploymentIds[0]!,
        enabled: true,
        // Same upstream, different exact candidates/native wires: route-wide
        // capability aggregation would wrongly predict Chat tool recordings.
        upstreamModelId: "fixture-shared-upstream",
      })),
      modelGroups: [
        {
          modelGroupId: "fixture-mixed",
          publicModelId: "fixture/mixed",
          enabled: true,
          discovery: { listed: true },
          modelGroupStrategy: { modelGroupStrategyId: "fixture-strategy" },
          maxRequestNativeAttempts: 1,
          clientDialects: [
            {
              clientDialectId: source.clientDialectId,
              candidates: groups.map((group) => ({
                modelId: group.publicModelId,
                groupId: group.groupId,
              })),
            },
          ],
        },
      ],
    };
    const cells = [
      ["agent-native-compaction", "claude-cli"],
      ["agent-native-compaction", "stirrup-agent"],
      ["agent-native-compaction", "codex-cli"],
      ["non-agent-one-shot", "curl"],
    ].map(([scenario, client]) => ({
      ...base.cells.find(
        (cell) => cell.scenario === scenario && cell.client === client,
      )!,
      id: `fixture-${scenario}-${client}`,
      slug: "fixture/mixed",
      protocol: "chat-completions",
    }));
    const scope = {
      ...base,
      authority,
      cells,
      cellIds: cells.map((cell) => cell.id),
      bindings: new Map([
        [
          "fixture/mixed",
          {
            slug: "fixture/mixed",
            kind: "sealed" as const,
            requestModel: "fixture/mixed",
          },
        ],
      ]),
      families: new Map(
        cells.map((cell) => [
          cell.id,
          new Set(["semantic_pass_reduced_evidence"]),
        ]),
      ),
      pinnedCells: [],
      reportOnly: new Set<string>(),
    };
    const keys = [...new Set(cells.flatMap(cellFixtureKeys))];
    assert.deepEqual(keys.sort(), [
      "agent-finish",
      "agent-post-tool",
      "agent-seed",
      "agent-seed-post-tool",
      "agent-seed-summarize",
      "agent-seed-tool",
      "agent-summarize",
      "agent-tool",
      "one-shot",
    ]);
    const fixtures = Object.fromEntries(
      keys.flatMap((key) =>
        ["chat-completions", "responses"].map((wire) => [
          fixtureId({ provider: "openai", wire, key }),
          {
            schema: "aa-router.endpoint-mock/v2",
            provider: "openai",
            wire,
            key,
            responses: {},
          },
        ]),
      ),
    );
    const exposure = await replayExposure(scope, fixtures);
    const predicted = new Set(
      [...exposure.values()].flat().map((entry) => entry.fixture),
    );
    for (const key of keys) {
      assert.equal(
        predicted.has(`openai/chat-completions/${key}`),
        ![
          "agent-tool",
          "agent-post-tool",
          "agent-finish",
          "agent-seed-tool",
          "agent-seed-post-tool",
        ].includes(key),
        key,
      );
      assert.ok(predicted.has(`openai/responses/${key}`), key);
    }
    const unsupported = [
      "agent-tool",
      "agent-seed-tool",
      "agent-seed-post-tool",
    ].map((key) => ({
      fixture: `openai/chat-completions/${key}`,
      requestedModel: "fixture-shared-upstream",
      servedModel: "fixture-fallback",
    }));
    const supported = unsupported.map((entry) => ({
      ...entry,
      fixture: entry.fixture.replace("chat-completions", "responses"),
    }));
    assert.deepEqual(
      unattributedFallbacks(exposure, [...unsupported, ...supported]),
      unsupported,
    );
    // A single shared Group must not lend the tool member's fixture needs
    // to its text-only sibling, even on the same native wire.
    const shared = authority.deploymentGroups[0]!;
    shared.publicModelId = "fixture/mixed";
    shared.capabilities = ["tools.function-roundtrip"];
    shared.deploymentIds = authority.deployments.map(
      (member) => member.deploymentId,
    );
    authority.deploymentGroups = [shared];
    authority.modelGroups = [];
    for (const [index, member] of authority.deployments.entries()) {
      member.upstreamModelId = `fixture-member-${index}`;
      member.operations = structuredClone(deployment.operations);
      if (index === 0)
        for (const operation of member.operations ?? []) {
          operation.effectiveBehaviorBindings =
            operation.effectiveBehaviorBindings.filter(
              (binding) =>
                !authority.behaviorContractDefinitions?.some(
                  (definition) =>
                    definition.behaviorContractId ===
                      binding.behaviorContractId &&
                    definition.capabilityId === "tools.function-roundtrip",
                ),
            );
        }
    }
    const needs = compiledCellFixtures(scope, { recording: true });
    assert.ok(
      needs.some(
        (need) =>
          need.model === "fixture-member-0" && need.tuple.key === "one-shot",
      ),
    );
    assert.ok(
      needs.some(
        (need) =>
          need.model === "fixture-member-1" && need.tuple.key === "agent-tool",
      ),
    );
    assert.ok(
      !needs.some(
        (need) =>
          need.model === "fixture-member-0" && need.tuple.key === "agent-tool",
      ),
    );
  });
});

test("compiled targets use only their own pins and exact refusal rules", async () => {
  const runnable =
    "agent-native-compaction::claude-cli::messages::anthropic/claude-haiku-5.5::best_effort";
  for (const targetKind of ["gateway-compiled", "worker-compiled"]) {
    // A compiled pin stands on its own compiled evidence, never a legacy one.
    const ownPin = (cellId: string) =>
      COMPILED_PINNED_CELLS.some(
        (record) =>
          record.cellId === cellId &&
          record.targets.includes(targetKind as TargetKind),
      );
    const scope = await resolveScope("all", { environment: {}, targetKind });
    for (const cellId of scope.cellIds) {
      assert.equal(pinnedCell(cellId, targetKind), ownPin(cellId), cellId);
    }
    assert.ok(new RegExp(scope.nameFilter, "u").test(runnable), targetKind);
    // Only a rule drawn from compiled evidence expects a compiled refusal.
    assert.deepEqual(
      scope.cells
        .filter((cell) =>
          fixtureValue(scope.families.get(cell.id)).has(
            "expected_fidelity_rejection",
          ),
        )
        .map((cell) => cell.id)
        .sort(),
      [
        "agent-native-compaction::stirrup-agent::chat-completions::openai/gpt-6-luna::strict",
        "agent-tool-turn::stirrup-agent::chat-completions::openai/gpt-6-luna::strict",
        // Copilot's strict Chat turns on gpt-6-luna, refused at $.reasoning.effort as main's own Group refuses them.
        "agent-native-compaction::copilot-cli::chat-completions::openai/gpt-6-luna::strict",
        "agent-tool-turn::copilot-cli::chat-completions::openai/gpt-6-luna::strict",
        "agent-native-compaction::copilot-cli::responses::google/gemini-3.8-flash::strict",
        "agent-native-compaction::codex-cli::responses::x-ai/grok-4.7::strict",
        "agent-tool-turn::codex-cli::responses::x-ai/grok-4.7::strict",
        // The string-function bridge cannot enforce Copilot's custom grammar.
        // Batch 4's grok-4.5 Responses Group is the same bridge: its member
        // binds tools.function-roundtrip and takes a custom tool only through
        // the custom-tool-as-string-function degradation, so admissionRefusals
        // draws the same refusal from the compiled evidence. grok-4.20 and
        // grok-4.3 bind no function roundtrip at all and so are refused a rung
        // earlier, with the tool-roundtrip reason, which this cell list has
        // never carried.
        "agent-tool-turn::copilot-cli::responses::x-ai/grok-4.5::best_effort",
        "agent-tool-turn::copilot-cli::responses::x-ai/grok-4.7::best_effort",
        // Claude Code's mid-conversation system turn on MiniMax native
        // Messages, at $.input.
        "agent-native-compaction::claude-cli::messages::minimax/minimax-m3::strict",
        "agent-tool-turn::claude-cli::messages::minimax/minimax-m3::strict",
        "agent-native-compaction::claude-cli::messages::minimax/minimax-m4::strict",
        "agent-tool-turn::claude-cli::messages::minimax/minimax-m4::strict",
      ].sort(),
      targetKind,
    );
    // Only these served compaction cells expect their client to report no
    // native compaction, each as main's own Group of the model does (gemini-3.8-flash, with
    // none on main, as gpt-6-luna does), and
    // nothing else may pass in their place.
    const limited = scope.cells.filter((cell) =>
      fixtureValue(scope.families.get(cell.id)).has(
        "expected_client_limitation",
      ),
    );
    assert.deepEqual(
      limited.map((cell) => cell.id).sort(),
      [
        "agent-native-compaction::copilot-cli::messages::google/gemini-3.8-flash::best_effort",
        "agent-native-compaction::copilot-cli::messages::openai/gpt-6-luna::best_effort",
        "agent-native-compaction::copilot-cli::messages::x-ai/grok-4.5::best_effort",
      ],
      targetKind,
    );
    for (const fidelity of ["strict", "best_effort"]) {
      for (const scenario of ["agent-native-compaction", "agent-tool-turn"]) {
        const cellId = `${scenario}::copilot-cli::messages::minimax/minimax-m4::${fidelity}`;
        assert.deepEqual(
          [...fixtureValue(scope.families.get(cellId))],
          ["expected_public_contract_rejection"],
          `${cellId} ${targetKind}`,
        );
      }
      assert.deepEqual(
        [
          ...fixtureValue(
            scope.families.get(
              `agent-native-compaction::claude-cli::messages::anthropic/claude-haiku-5.5::${fidelity}`,
            ),
          ),
        ],
        ["semantic_pass_reduced_evidence"],
        targetKind,
      );
    }
    for (const cell of limited) {
      assert.deepEqual(
        [...fixtureValue(scope.families.get(cell.id))],
        ["expected_client_limitation"],
        cell.id,
      );
    }
    // The Grok Group carries the prompt-cache key in a request header, but
    // must still refuse the strict custom tool turn.
    for (const slug of ["x-ai/grok-4.7"]) {
      assert.deepEqual(
        [
          ...fixtureValue(
            scope.families.get(
              `agent-native-compaction::copilot-cli::responses::${slug}::strict`,
            ),
          ),
        ],
        ["semantic_pass_reduced_evidence"],
        `${slug} ${targetKind}`,
      );
      assert.deepEqual(
        [
          ...fixtureValue(
            scope.families.get(
              `agent-tool-turn::copilot-cli::responses::${slug}::strict`,
            ),
          ),
        ],
        ["expected_public_contract_rejection"],
        `${slug} ${targetKind}`,
      );
    }
  }
});

test("a gate scope binds through compiled authority alone and fails unbound cells", async () => {
  const scope = await resolveScope("non-agent", {
    environment: {},
    gate: true,
    targetKind: "gateway-compiled",
  });
  assert.equal(scope.slugSource, "compiled-authority");
  assert.equal(scope.gate, true);
  assert.equal(scopeStamp(scope).gate, true);
  // Every attempted cell must pass, so a cell with no recording fails.
  for (const cell of scope.cells) {
    assert.ok(
      !fixtureValue(scope.families.get(cell.id)).has(
        "expected_target_limitation",
      ),
      cell.id,
    );
  }
  // A gate binds through compiled authority alone, so it needs exactly the
  // fixtures the same scope needs without the gate: every member, on its own wire.
  const needed = (await requiredFixtures(scope)).map(fixtureId).sort();
  assert.deepEqual(
    needed,
    (
      await requiredFixtures(
        await resolveScope("non-agent", {
          environment: {},
          targetKind: "gateway-compiled",
        }),
      )
    )
      .map(fixtureId)
      .sort(),
  );
  assert.deepEqual(needed, ids(routedFixtures(scope)));
  assert.equal(
    (await resolveScope("pilot", { gate: true, targetKind: "gateway" }))
      .slugSource,
    "compiled-authority",
  );
  await assert.rejects(
    () =>
      resolveScope("pilot", {
        environment: { AA_ROUTER_INTEGRATION_SLUG_SOURCE: "stand-in" },
        gate: true,
        targetKind: "worker-compiled",
      }),
    /compiled authority alone/u,
  );
});

test("replay exposure names every cell served from another model's recording", async () => {
  // Exposure is computed over the cells replay dispatches, as the session does.
  const scope = withoutReplayDebt(
    await resolveScope("non-agent", {
      environment: {},
      targetKind: "gateway-compiled",
    }),
  );
  const fixtures = await loadFixtureStore(await requiredFixtures(scope));
  const exposure = await replayExposure(scope, fixtures);
  const exposed = (slug: string) =>
    scope.cells.filter(
      (cell) =>
        cell.slug === slug &&
        !fixtureValue(scope.families.get(cell.id)).has(
          "expected_target_limitation",
        ),
    );
  // Every member's non-agent recordings are committed, so no cell is
  // predicted to replay another model's.
  for (const cell of [
    ...exposed("aa/anthropic"),
    ...exposed("aa/openai"),
    ...exposed("aa/google"),
    ...exposed("aa/fast"),
    ...exposed("aa/xai"),
    ...exposed("aa/glm"),
  ]) {
    assert.equal(exposure.has(cell.id), false, cell.id);
  }
  assert.equal(exposure.size, 0);
});

test("both compiled targets hold the strict Haiku Copilot and Codex tool turns to their refusals", async () => {
  const cells = [
    "agent-tool-turn::copilot-cli::responses::anthropic/claude-haiku-5.5::strict",
    "agent-tool-turn::codex-cli::responses::anthropic/claude-haiku-5.5::strict",
  ];
  for (const targetKind of ["gateway-compiled", "worker-compiled"]) {
    const scope = await resolveScope("agent-tool", {
      environment: {},
      targetKind,
    });
    for (const cell of cells) {
      const family = fixtureValue(scope.families.get(cell));
      assert.ok(
        family.has("expected_public_contract_rejection"),
        `${targetKind} ${cell}`,
      );
      assert.ok(
        !family.has("expected_fidelity_rejection"),
        `${targetKind} ${cell}`,
      );
    }
  }
});
