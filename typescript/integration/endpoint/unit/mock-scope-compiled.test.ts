import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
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
  assert.ok(expectedCells.some((cell) => isCompactionScenario(cell.scenario)));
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

describe("compiled targets resolve the same matrix", () => {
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
  });
  test("replay exposure gates tool keys by each exact mixed-route candidate capability", async () => {
    // OpenAI serves no native Chat Group, so any host's native Chat Group is
    // the template; its fixture members are OpenAI's.
    const source = base.authority!.deploymentGroups.find(
      (group) =>
        group.clientDialectId === "openai.chat-completions" &&
        group.operations.length === 1 &&
        singleWireOperation(group).providerDialectId ===
          "openai.chat-completions" &&
        group.capabilities?.includes("tools.function-roundtrip") === true,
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
      operations: [
        {
          ...singleWireOperation(source),
          providerDialectId:
            kind === "tools" ? "openai.responses" : "openai.chat-completions",
        },
      ],
    }));
    const authority = {
      ...structuredClone(base.authority!),
      deploymentGroups: groups,
      deployments: groups.map((group) => ({
        ...deployment,
        deploymentId: group.deploymentIds[0]!,
        providerId: "openai",
        enabled: true,
        operations: deployment.operations.map((operation) => ({
          ...operation,
          providerDialectId: singleWireOperation(group).providerDialectId,
        })),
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
      ["agent-native-compaction", "stirrup-agent"],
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
        !["agent-tool", "agent-post-tool", "agent-finish"].includes(key),
        key,
      );
      assert.ok(predicted.has(`openai/responses/${key}`), key);
    }
    const unsupported = ["agent-tool"].map((key) => ({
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
    "agent-native-compaction::stirrup-agent::responses::anthropic/claude-haiku-5.5::best_effort";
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
    const implicitChoice = scope.cells.filter((cell) => {
      if (
        cell.protocol !== "chat-completions" ||
        cell.client !== "stirrup-agent" ||
        !(
          cell.scenario === "agent-tool-turn" ||
          isCompactionScenario(cell.scenario)
        )
      )
        return false;
      const members = cellRoute(scope, cell)?.deployments;
      return (
        members !== undefined &&
        members.length > 0 &&
        members.every((member) => member.requiresExplicitToolChoice)
      );
    });
    // Only the gateway replay observed Stirrup echoing Alibaba's reasoning
    // with a tool result. A successful exchange must still be admissible.
    const expected = implicitChoice.map((cell) => cell.id);
    if (targetKind === "gateway-compiled") {
      const echo =
        "agent-tool-turn::stirrup-agent::chat-completions::qwen/qwen4-35b-a3b::strict";
      expected.push(echo);
      assert.deepEqual(
        fixtureValue(scope.families.get(echo)),
        new Set([
          "semantic_pass_reduced_evidence",
          "expected_fidelity_rejection",
        ]),
      );
    }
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
      expected.sort(),
      targetKind,
    );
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
