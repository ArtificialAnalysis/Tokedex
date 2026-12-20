import { fixtureValue } from "./fixture-values.ts";
import { reasoningInventory } from "./reasoning-inventory.fixtures.ts";
import { credentialsFor, ids, routedFixtures } from "./routed-fixtures.ts";
import {
  NARROW_HOST,
  WIDE_HOST,
  sharedCell,
  sharedHostCatalogue,
  sharedHostScope,
} from "./shared-host-catalogue.fixtures.ts";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "vitest";

import { readCatalogue } from "../config/catalogue.ts";
import {
  clientDialectIdForProtocol,
  replayUnready,
} from "../targets/compiled-route.ts";
import { CATALOGUE_PATH, MOCKGEN_ROOT } from "../config/paths.ts";
import {
  buildMatrix,
  hostDirectMatrixSlugs,
  isCompactionScenario,
  type MatrixCell,
  ASTRA_SLUG,
  GEMINI_WITNESS_SLUGS,
} from "../matrix/cells.ts";
import { buildFaultCells } from "../matrix/fault-cells.ts";
import { buildContinuationLossCells } from "../matrix/continuation-loss-cells.ts";
import { buildDirectGroupCells } from "../matrix/direct-group-cells.ts";
import { buildDirectRecordCells } from "../matrix/direct-record-cells.ts";
import { buildFableRecordCells } from "../matrix/fable-record-cells.ts";
import {
  buildProviderPinCells,
  PROVIDER_PIN_SCOPE,
} from "../matrix/provider-pin-cells.ts";
import { INDEX_GROUPS_RECORD_SCOPE } from "../matrix/index-groups-record-cells.ts";
import { FIXTURE_SCHEMA, fixtureId, fixturePath } from "../mock/fixtures.ts";
import {
  admissionKey,
  cachedMemberAdmission,
} from "../mock/member-admission.ts";
import { PROVIDER_WIRES, compiledWire } from "../mock/providers.ts";
import { dispositionAccepted } from "../report/classify.ts";
import {
  assertEightKeyRecordingCoverage,
  DEEPINFRA_NEW_MODEL_SLUGS,
  FAST_MEMBER_RECORD_CELLS,
  LIVE_FOLLOWUP_CELLS,
  LIVE_MEMBER_CELLS,
  LIVE_MEMBER_RESPONSES_CELLS,
  LIVE_RECORD_CELLS,
  LIVE_RECORD_FOLLOWUP_CELLS,
  SCOPE_NAMES,
  XAI_RECORD_SCOPES,
  cellFixtureKeys,
  cellRoute,
  compiledCellFixtures,
  parseMockArguments,
  pinnedCell,
  recordOutputs,
  requiredFixtureKeys,
  requiredFixtures,
  assertNamedHostsAdmitEveryKey,
  committedRecordings,
  hostKeyExemptions,
  hostRecordMember,
  hostRecordView,
  requiredRecordCredentials,
  resolveScope,
  unauditedPins,
} from "../mock/scope.ts";
import {
  REQUEST_BUDGETS_ENV,
  cellRequestBudget,
  requestBudgetsFrom,
} from "../config/request-budgets.ts";
import {
  reasoningToolReplayDebt,
  replayDebt,
  withoutReplayDebt,
} from "../mock/recording-known-gaps.ts";
import {
  checkRequalification,
  notReQualified,
} from "../mock/not-re-qualified.ts";
import knownGaps from "../mock/recording-known-gaps.json" with { type: "json" };
import { integrationDisposition } from "../report/classify.ts";

const HISTORICAL_PLANS: Readonly<Record<string, readonly string[]>> = {
  "fast-members": FAST_MEMBER_RECORD_CELLS,
  "live-members": LIVE_MEMBER_CELLS,
  "live-member-responses": LIVE_MEMBER_RESPONSES_CELLS,
  "live-record": LIVE_RECORD_CELLS,
  "live-record-followup": LIVE_RECORD_FOLLOWUP_CELLS,
  "live-followup": LIVE_FOLLOWUP_CELLS,
};

async function assertHistoricalScope(name: string) {
  const cellIds = HISTORICAL_PLANS[name]!;
  assert.ok(cellIds.length > 0);
  assert.ok(SCOPE_NAMES.includes(name));
  for (const record of [false, true]) {
    await assert.rejects(
      resolveScope(name, {
        environment: {},
        targetKind: "gateway-compiled",
        record,
        cataloguePath: "fixture-catalogue-must-not-be-read.json",
        slugs: ["openai/gpt-6-luna"],
        cellIds: cellIds.slice(0, 1),
      }),
      {
        message: `${name} is a historical recording scope and is not executable on the current catalogue`,
      },
    );
  }
}

test("all replay lanes derive the same exact required recording debt without shrinking recording scope", async () => {
  const { cells: required, debtIds: expected } = reasoningInventory();
  assert.ok(expected.length > 0, "reviewed recording debt must remain visible");
  for (const targetKind of ["gateway", "gateway-compiled", "worker"] as const) {
    for (const name of [
      "reasoning-tool",
      "all",
      "direct-groups",
      "deepinfra-reasoning-tool",
      "cells",
    ]) {
      const scope = await resolveScope(name, {
        targetKind,
        environment: {},
        ...(name === "cells" ? { cellIds: expected } : {}),
      });
      const debts = scope.cells.filter(
        (cell) =>
          reasoningToolReplayDebt(cell, cellRoute(scope, cell)).length > 0,
      );
      const intended = expected.filter((id) => scope.cellIds.includes(id));
      assert.deepEqual(
        debts.map((cell) => cell.id).sort(),
        intended,
        `${targetKind}/${name}`,
      );
      if (name === "reasoning-tool")
        assert.deepEqual(
          [...scope.cellIds].sort(),
          required.map((cell) => cell.id).sort(),
        );
      if (name === "cells")
        assert.equal(
          debts.length,
          expected.length,
          "an all-debt run retains every required cell to report",
        );
      for (const cell of debts) assertDebtIsolation(scope, cell);
    }
  }
  assert.deepEqual(
    integrationDisposition({
      classification: "coverage_debt",
      provider_dispatched: false,
    }),
    { green: false, outcome: "coverage_debt" },
  );
});

test("replay skips a cell that needs a known-gap recording, and only that cell", async () => {
  const scope = await resolveScope("all", {
    targetKind: "gateway-compiled",
    environment: {},
  });
  const routed = (scenario: string, client: string) =>
    scope.cells.find(
      (cell) =>
        cell.scenario === scenario &&
        cell.client === client &&
        (cellRoute(scope, cell)?.deployments.length ?? 0) > 0,
    )!;
  const oneShot = routed("non-agent-one-shot", "curl");
  const route = cellRoute(scope, oneShot)!;
  const member = route.deployments[0]!;
  const { provider, wire } = compiledWire(member);
  const gap = (key: string, model = member.upstreamModelId) => ({
    provider,
    wire,
    key,
    model,
    reason: "synthetic missing recording",
  });
  const missing = gap("one-shot");
  assert.deepEqual(replayDebt(oneShot, route, [missing]), [missing]);
  assert.deepEqual(
    replayDebt(oneShot, route, [gap("one-shot", "synthetic-other-upstream")]),
    [],
    "a gap applies to its own model only",
  );
  assert.deepEqual(
    replayDebt(oneShot, route, [gap("agent-summarize")]),
    [],
    "a gap applies only to cells that send its key",
  );
  assert.deepEqual(
    replayDebt(oneShot, route, [gap("agent-tool")]),
    [],
    "an agent-tool gap is missing reasoning, not a missing recording",
  );
  // Only Stirrup sends the finish turn, so only its tool cell needs that recording.
  for (const [client, debt] of [
    ["stirrup-agent", 1],
    ["copilot-cli", 0],
  ] as const) {
    const cell = routed("agent-tool-turn", client);
    const toolRoute = cellRoute(scope, cell)!;
    const toolMember = toolRoute.deployments[0]!;
    const finish = {
      ...compiledWire(toolMember),
      key: "agent-finish",
      model: toolMember.upstreamModelId,
    };
    assert.equal(replayDebt(cell, toolRoute, [finish]).length, debt, client);
  }
});

function assertDebtIsolation(
  scope: Awaited<ReturnType<typeof resolveScope>>,
  cell: Parameters<typeof reasoningToolReplayDebt>[0],
) {
  const route = cellRoute(scope, cell)!;
  const relevant = reasoningToolReplayDebt(cell, route);
  assert.deepEqual(
    reasoningToolReplayDebt(
      cell,
      route,
      knownGaps.filter((gap) => !relevant.includes(gap)),
    ),
    [],
    "row removal immediately re-enters replay",
  );
  const different = structuredClone(route);
  for (const member of different.deployments)
    member.upstreamModelId = "synthetic-other-upstream";
  assert.deepEqual(
    reasoningToolReplayDebt(cell, different),
    [],
    "debt never applies provider-wide",
  );
  assert.deepEqual(
    reasoningToolReplayDebt({ ...cell, scenario: "non-agent-one-shot" }, route),
    [],
  );
}

// The host zai-record records, and the one its expectation is derived for.
const zaiHost = "zai";

/**
 * Whether a member of the cell's Group on the host admits the known controls
 * of every key of the cell, by the engine's own admission.
 */
/** The enabled deployments on a host, by id, memoized per host. */
const enabledOnHost = new Map<string, ReadonlySet<string>>();

function enabledDeploymentIdsOn(host: string): ReadonlySet<string> {
  let ids = enabledOnHost.get(host);
  if (ids === undefined) {
    ids = new Set(
      readCatalogue()
        .compiled.deployments.filter(
          (deployment) => deployment.enabled && deployment.providerId === host,
        )
        .map((deployment) => deployment.deploymentId),
    );
    enabledOnHost.set(host, ids);
  }
  return ids;
}

/** Whether the cell's public Group, on its own dialect, has a member on the host. */
function hostServes(host: string, cell: MatrixCell) {
  const onHost = enabledDeploymentIdsOn(host);
  return readCatalogue().compiled.deploymentGroups.some(
    (group) =>
      group.publicModelId === cell.slug &&
      group.clientDialectId === clientDialectIdForProtocol(cell.protocol) &&
      group.deploymentIds.some((id) => onHost.has(id)),
  );
}

function hostAdmits(host: string, cell: MatrixCell) {
  const admission = cachedMemberAdmission(CATALOGUE_PATH, undefined);
  return [...enabledDeploymentIdsOn(host)].some((deploymentId) =>
    cellFixtureKeys(cell).every(
      (key) => admission(cell, cell.slug, key)?.has(deploymentId) ?? true,
    ),
  );
}

// The record scopes bind compiled members only.
const COMPILED_MEMBER_SCOPES: ReadonlySet<string> = new Set([
  INDEX_GROUPS_RECORD_SCOPE,
  PROVIDER_PIN_SCOPE,
  "fable-record",
  "fable-agent-record",
  "deepinfra-record",
  "deepinfra-new-models-record",
  "fireworks-record",
  "zai-record",
  "xai-responses-record",
  "xai-responses-finish-record",
  "xai-responses-include-record",
  "xai-responses-messages-record",
  "direct-record",
  "fast-members",
  "live-record",
  "live-record-followup",
  "live-followup",
  "live-members",
  "live-member-responses",
]);

// This builds the whole replay matrix and resolves every record scope, so its time grows
// with the number of Groups. Read the catalogue and each host's deployments once, not once
// per matrix cell (see compiledCatalogue above), or it outgrows the default limit.
test("scopes cover exactly the runnable matrix, never static cells", async () => {
  const parsed = parseMockArguments(
    ["--scope", "deepinfra-new-models-record", "--target", "gateway"],
    { usage: "offline scope check" },
  );
  const scope = await resolveScope(parsed.scopeName, {
    targetKind: parsed.targetKind,
    environment: {},
    record: true,
  });
  const p2 = await resolveScope("deepinfra-reasoning-tool", {
    targetKind: "gateway",
    environment: {},
    record: true,
  });
  // The reasoning-tool scope records only its own member of a shared route.
  assert.deepEqual(p2.recordHosts, ["deepinfra"]);
  const slugs = new Set(DEEPINFRA_NEW_MODEL_SLUGS);
  assert.deepEqual(new Set(scope.cells.map((cell) => cell.slug)), slugs);
  const reasoning = reasoningInventory();
  // Each new model keeps derived reasoning cells. The DeepInfra scope holds
  // only those whose reasoning route is DeepInfra alone (checked below); a
  // Group that gains another reasoning host leaves it.
  assert.ok(
    [...slugs].every((slug) =>
      reasoning.cells.some((cell) => cell.slug === slug),
    ),
  );
  const broad = await resolveScope("deepinfra-record", {
    targetKind: "gateway",
    environment: {},
    record: true,
  });
  const excluded = broad.cells.filter((cell) => !slugs.has(cell.slug));
  assert.deepEqual(
    new Set(excluded.map((cell) => cell.slug)),
    new Set(
      hostDirectMatrixSlugs().deepinfra!.filter((slug) => !slugs.has(slug)),
    ),
  );
  assert.ok(excluded.every((cell) => !scope.cellIds.includes(cell.id)));
  const ordinary = (await buildMatrix()).filter(
    (cell) => cell.static_limitation === undefined,
  );
  assert.deepEqual(
    scope.cellIds,
    ordinary.filter((cell) => slugs.has(cell.slug)).map((cell) => cell.id),
  );
  assert.equal(
    scope.clientRequestCeiling,
    scope.cells.reduce(
      (total, cell) =>
        total + cellRequestBudget(cell.scenario, scope.requestBudgets),
      0,
    ),
  );
  assert.ok(p2.cells.length > 0);
  assert.deepEqual(
    [...p2.cellIds].sort(),
    reasoning
      .forProvider("deepinfra")
      .map((cell) => cell.id)
      .sort(),
  );
  assert.equal(
    p2.clientRequestCeiling,
    p2.cells.reduce(
      (total, cell) =>
        total + cellRequestBudget(cell.scenario, p2.requestBudgets),
      0,
    ),
  );
  assert.deepEqual(p2.exchangeRange, {
    plannedMin: p2.cells.reduce((total) => total + 2, 0),
    max: Infinity,
  });
  const undispatched = scope.cells.filter(
    (cell) =>
      cell.client === "copilot-cli" &&
      cell.scenario === "agent-tool-turn" &&
      cell.fidelity === "strict",
  );
  assert.deepEqual(scope.exchangeRange, {
    plannedMin:
      scope.cells.reduce(
        (total, cell) =>
          total + (cell.scenario === "non-agent-one-shot" ? 1 : 2),
        0,
      ) -
      undispatched.length * 2,
    max: Infinity,
  });
  assert.equal(recordOutputs(scope).writesFixtures, false);
  assert.deepEqual(await requiredRecordCredentials(scope), [
    "DEEPINFRA_API_KEY",
  ]);
  const expectedKeys = [
    "agent-finish",
    "agent-post-tool",
    "agent-seed",
    "agent-summarize",
    "agent-tool",
    "one-shot",
    "transcript-replay-turn1",
    "transcript-replay-turn2",
  ];
  const upstream = new Set<string>();
  for (const slug of slugs) {
    const cells = scope.cells.filter((cell) => cell.slug === slug);
    assert.deepEqual(
      cells.map((cell) => cell.id),
      ordinary.filter((cell) => cell.slug === slug).map((cell) => cell.id),
    );
    assert.deepEqual(
      new Set(cells.map((cell) => cell.fidelity)),
      new Set(["strict", "best_effort"]),
    );
    assert.ok(cells.every((cell) => cell.protocol === "chat-completions"));
    assert.deepEqual(
      [...new Set(cells.flatMap(cellFixtureKeys))].sort(),
      expectedKeys,
    );
    for (const cell of cells) {
      assert.ok(
        !scope.families.get(cell.id)?.has("expected_target_limitation"),
      );
      const route = cellRoute(scope, cell);
      // Admission narrows the serving cohort, not the Group's advertised window.
      const group = scope.authority!.deploymentGroups.find(
        (entry) => entry.groupId === route!.groupId,
      )!;
      const windows = scope
        .authority!.deployments.filter(
          (entry) =>
            entry.enabled && group.deploymentIds.includes(entry.deploymentId),
        )
        .map((deployment) => deployment.limits?.contextWindowTokens);
      assert.ok(windows.every((window) => typeof window === "number"));
      assert.equal(
        route!.contextWindowTokens,
        Math.max(...(windows as number[])),
      );
      // The scope records only the route's DeepInfra member.
      upstream.add(
        hostRecordMember(scope.name, "deepinfra", cell.id, route!)
          .upstreamModelId,
      );
    }
  }
  assert.deepEqual(
    [...upstream].sort(),
    [
      ...new Set(
        reasoning.cells
          .filter((cell) => slugs.has(cell.slug))
          .map(
            (cell) =>
              cellRoute(scope, cell)!.deployments.find(
                (member) => member.providerId === "deepinfra",
              )!.upstreamModelId,
          ),
      ),
    ].sort(),
  );
  for (const targetKind of ["worker", "engine"]) {
    await assert.rejects(
      resolveScope(parsed.scopeName, { targetKind, environment: {} }),
    );
  }
  // One table for every predicate below; each ran it per matrix cell before.
  const directSlugs = hostDirectMatrixSlugs();
  const matrix = (await buildMatrix({ contract: "mocked-phased" })).filter(
    (cell) => cell.static_limitation === undefined,
  );
  const ids = (cells: readonly MatrixCell[]) =>
    cells
      .filter((cell) => cell.static_limitation === undefined)
      .map((cell) => cell.id)
      .sort();
  const expected: Record<string, readonly string[]> = {
    agent: ids(matrix.filter((cell) => cell.scenario.startsWith("agent-"))),
    "agent-tool": ids(
      matrix.filter((cell) => cell.scenario === "agent-tool-turn"),
    ),
    all: ids(matrix),
    compaction: ids(
      matrix.filter((cell) => isCompactionScenario(cell.scenario)),
    ),
    "codex-seed": [
      "agent-native-compaction::codex-cli::responses::anthropic/claude-haiku-5.5::strict",
    ],
    fault: ids(buildFaultCells()),
    "continuation-loss": ids(buildContinuationLossCells()),
    "direct-groups": ids(buildDirectGroupCells()),
    // A cell stays only where a DeepInfra member admits the known controls
    // of each of its keys.
    "deepinfra-record": ids(
      matrix.filter(
        (cell) =>
          directSlugs.deepinfra!.includes(cell.slug) &&
          hostServes("deepinfra", cell) &&
          hostAdmits("deepinfra", cell),
      ),
    ),
    "deepinfra-new-models-record": ids(
      matrix.filter((cell) => slugs.has(cell.slug)),
    ),
    "deepinfra-reasoning-tool": ids(reasoning.forProvider("deepinfra")),
    "reasoning-tool": ids(reasoning.cells),
    "stepfun-reasoning-tool": ids(reasoning.forProvider("stepfun")),
    "coreweave-reasoning-tool": ids(reasoning.forProvider("coreweave")),
    // A dialect another host serves natively, or controls only another
    // member admits, leave the Fireworks recording scope.
    "fireworks-record": ids(
      matrix.filter(
        (cell) =>
          directSlugs.fireworks!.includes(cell.slug) &&
          hostServes("fireworks", cell) &&
          hostAdmits("fireworks", cell),
      ),
    ),
    // A Chat cell stays only where a member on the host admits the known
    // controls of each of its keys.
    "zai-record": ids(
      matrix.filter(
        (cell) =>
          cell.protocol === "chat-completions" &&
          directSlugs[zaiHost]!.includes(cell.slug) &&
          hostAdmits(zaiHost, cell),
      ),
    ),
    "fable-record": ids(buildFableRecordCells()),
    "fable-agent-record": ids(
      buildFableRecordCells().filter(
        (cell) => cell.scenario === "agent-tool-turn",
      ),
    ),
    [INDEX_GROUPS_RECORD_SCOPE]: (
      readCatalogue(undefined, "routes").modelGroups ?? []
    )
      .filter(
        (group) =>
          group.enabled &&
          group.discovery?.listed &&
          group.modelGroupStrategy.modelGroupStrategyId ===
            "model-group.time-per-task.v1",
      )
      .flatMap((group) => [
        `agent-tool-turn::codex-cli::responses::${group.publicModelId}::strict`,
        `agent-tool-turn::stirrup-agent::responses::${group.publicModelId}::strict`,
      ]),
    ...Object.fromEntries(
      Object.entries(XAI_RECORD_SCOPES).map(([name, spec]) => [
        name,
        spec.cells,
      ]),
    ),
    "direct-record": ids(buildDirectRecordCells()),
    [PROVIDER_PIN_SCOPE]: ids(buildProviderPinCells()),
    "non-agent": ids(
      matrix.filter((cell) => cell.scenario.startsWith("non-agent-")),
    ),
    pilot: [
      "non-agent-one-shot::curl::responses::openai/gpt-6-luna::strict",
      "non-agent-transcript-replay::curl::responses::openai/gpt-6-luna::strict",
    ],
    "pinned-live": [...new Set(unauditedPins().map((pin) => pin.cell_id))],
  };
  const currentPins = (await buildMatrix({ contract: "mocked-phased" }))
    .filter((cell) => cell.static_limitation === undefined)
    .slice(0, 2)
    .map((cell) => fixturePin(cell.id));
  expected["pinned-live"] = currentPins.map((pin) => pin.cellId);
  for (const name of SCOPE_NAMES) {
    if (Object.hasOwn(HISTORICAL_PLANS, name)) {
      await assertHistoricalScope(name);
      continue;
    }
    const scope =
      name === "pinned-live"
        ? await resolveScope(name, { pinnedCells: currentPins })
        : COMPILED_MEMBER_SCOPES.has(name)
          ? await resolveScope(name, {
              environment: {},
              targetKind: "gateway-compiled",
            })
          : await resolveScope(name);
    assert.deepEqual(
      [...scope.cellIds].sort(),
      [...expected[name]!].sort(),
      name,
    );
    if (name === "zai-record") {
      // The scope's Groups hold other hosts too; it records only its own.
      assert.deepEqual(scope.recordHosts, [zaiHost]);
      assert.ok(
        scope.cells.some(
          (cell) => (cellRoute(scope, cell)?.deployments.length ?? 0) > 1,
        ),
      );
      assert.deepEqual(
        await requiredRecordCredentials(scope),
        credentialsFor(
          routedFixtures(scope)
            .filter(({ provider }) => provider === zaiHost)
            .map(({ id }) => id),
        ),
      );
    }
    if (name === "fireworks-record") {
      assert.equal(recordOutputs(scope).writesFixtures, false);
      assert.deepEqual(await requiredRecordCredentials(scope), [
        "FIREWORKS_API_KEY",
      ]);
      assert.deepEqual(
        new Set(scope.cells.map((cell) => cell.slug)),
        new Set(hostDirectMatrixSlugs()["fireworks"]),
      );
      assert.ok(
        scope.cells.every((cell) => cell.protocol === "chat-completions"),
      );
      assert.ok(requiredFixtureKeys(scope).includes("agent-post-tool"));
      assert.ok(requiredFixtureKeys(scope).includes("transcript-replay-turn2"));
    }
    assert.ok(
      scope.cells.every((cell) => cell.static_limitation === undefined),
      `${name} scope contains a static-limitation cell`,
    );
  }
  await assert.rejects(() => resolveScope("nope"), /unknown mock scope/u);
});

test("a record scope's request budgets reach the suite and may only lower a budget", () => {
  assert.equal(cellRequestBudget("agent-native-compaction", {}), 40);
  assert.equal(
    cellRequestBudget("agent-native-compaction", {
      "agent-native-compaction": 10,
    }),
    10,
  );
  assert.deepEqual(
    requestBudgetsFrom({
      [REQUEST_BUDGETS_ENV]: JSON.stringify({ "agent-tool-turn": 6 }),
    }),
    { "agent-tool-turn": 6 },
  );
  for (const raw of [
    { "agent-tool-turn": 21 },
    { "agent-tool-turn": 0 },
    { "no-such-scenario": 1 },
  ]) {
    assert.throws(
      () => requestBudgetsFrom({ [REQUEST_BUDGETS_ENV]: JSON.stringify(raw) }),
      /may only lower/u,
    );
  }
});

function fixturePin(
  cellId: string,
  targets = ["gateway-compiled", "worker-compiled"] as const,
) {
  return {
    cellId,
    targets,
    reason: "Fixture exclusion",
    evidence: "Synthetic control",
    since: "2000-01-01",
  };
}

test("the client-request ceiling counts every cell that may run, whatever its family", async () => {
  // What the target lists decides at run time whether a bound cell runs, so
  // a cell whose family expects a target limitation still counts.
  const scope = await resolveScope("all", { targetKind: "gateway" });
  const mayRun = scope.cells.filter(
    (cell) => scope.reportOnly.has(cell.id) || !pinnedCell(cell.id, "gateway"),
  );
  assert.ok(
    mayRun.some((cell) =>
      scope.families.get(cell.id)?.has("expected_public_contract_rejection"),
    ),
  );
  assert.equal(
    scope.clientRequestCeiling,
    mayRun.reduce((total, cell) => total + cellRequestBudget(cell.scenario), 0),
  );
  // Every slug is sealed on compiled, so every unpinned cell counts.
  const compiled = await resolveScope("all", {
    environment: { AA_ROUTER_INTEGRATION_SLUG_SOURCE: "compiled-authority" },
    targetKind: "gateway-compiled",
  });
  const sealed = compiled.cells.filter(
    (cell) => compiled.bindings.get(cell.slug)?.kind === "sealed",
  );
  const sealedRunnable = sealed.filter(
    (cell) => !pinnedCell(cell.id, "gateway-compiled"),
  );
  assert.equal(sealed.length, compiled.cells.length);
  const authority = readCatalogue(undefined, "routes");
  const publicAliases = [
    ...authority.deploymentGroups,
    ...(authority.modelGroups ?? []),
  ]
    .filter(
      (group) =>
        group.enabled &&
        group.discovery?.listed &&
        group.publicModelId.startsWith("aa/"),
    )
    .map((group) => group.publicModelId);
  assert.deepEqual(
    [...new Set(sealed.map((cell) => cell.slug))].sort(),
    [
      ...new Set([
        ...publicAliases,
        "anthropic/claude-haiku-5.5",
        "google/gemini-3.8-flash",
        ...GEMINI_WITNESS_SLUGS,
        ASTRA_SLUG,
        "openai/gpt-6-luna",
        ...Object.values(hostDirectMatrixSlugs()).flat(),
      ]),
    ].sort(),
  );
  assert.equal(
    compiled.clientRequestCeiling,
    sealedRunnable.reduce(
      (total, cell) => total + cellRequestBudget(cell.scenario),
      0,
    ),
  );
});

test("a cells scope runs exactly the listed cells of the full matrix, judged as the full scope judges them", async () => {
  const targetKind = "gateway-compiled";
  const all = await resolveScope("all", { targetKind });
  const runnable = all.cellIds.filter(
    (cellId) => !pinnedCell(cellId, targetKind),
  );
  const chosen = [runnable.at(-1)!, runnable[0]!];
  const scope = await resolveScope("cells", { targetKind, cellIds: chosen });
  assert.equal(scope.name, "cells");
  assert.deepEqual(scope.cellIds, [runnable[0], runnable.at(-1)]);
  for (const cellId of scope.cellIds) {
    assert.deepEqual(scope.families.get(cellId), all.families.get(cellId));
  }
  assert.equal(scope.reportOnly.size, 0);
  // Vitest matches the filter against each test's full name; only the
  // listed cells may match, whatever else the suite declares.
  const filter = new RegExp(scope.nameFilter, "u");
  const matched = [...(await buildMatrix()).map((cell) => cell.id)].filter(
    (cellId) => filter.test(`representative endpoint matrix ${cellId}`),
  );
  assert.deepEqual(matched.sort(), [...chosen].sort());
  assert.equal(filter.test("endpoint preflight models"), false);
  const pinned = fixtureValue(runnable.find((id) => !chosen.includes(id)));
  const pinnedCells = [fixturePin(pinned)];
  for (const [cellIds, message] of [
    [["no::such::cell::aa/x::strict"], /not in the full matrix/u],
    [[chosen[0], chosen[0]], /listed twice/u],
    [[], /names no cells/u],
    [[pinned], /pinned/u],
  ] as const) {
    await assert.rejects(
      resolveScope("cells", { targetKind, cellIds: [...cellIds], pinnedCells }),
      message,
    );
  }
  await assert.rejects(resolveScope("cells", { targetKind }), /cell list/u);
  await assert.rejects(
    resolveScope("all", { targetKind, cellIds: chosen }),
    /cell list/u,
  );
});

test("the pinned cells' record runs keep their recordings apart and never write fixtures", () => {
  assert.deepEqual(recordOutputs({ name: "pinned-live" }), {
    recordingRoot: join(MOCKGEN_ROOT, "information"),
    writesFixtures: false,
  });
  for (const name of ["all", "cells", "live-record"]) {
    assert.deepEqual(recordOutputs({ name }), {
      recordingRoot: MOCKGEN_ROOT,
      writesFixtures: true,
    });
  }
});

test("compiled lanes keep Codex compaction evidence tied to its address and have every required fixture", async () => {
  const migrated = [
    "anthropic/claude-haiku-5.5",
    "google/gemini-3.8-flash",
    "openai/gpt-6-luna",
  ];
  const historicalPins = [
    "agent-native-compaction::codex-cli::responses::aa/anthropic::best_effort",
    "agent-native-compaction::codex-cli::responses::aa/google::best_effort",
    "agent-native-compaction::codex-cli::responses::aa/openai::best_effort",
    "agent-native-compaction::codex-cli::responses::aa/openai::strict",
  ];
  for (const targetKind of ["gateway-compiled", "worker-compiled"]) {
    const scope = await resolveScope("all", { targetKind, gate: true });
    const codex = scope.cells.filter(
      (cell) =>
        cell.client === "codex-cli" &&
        cell.scenario === "agent-native-compaction" &&
        ![
          "x-ai/grok-4.7",
          ...Object.values(hostDirectMatrixSlugs()).flat(),
        ].includes(cell.slug),
    );
    assert.deepEqual(
      codex.map((cell) => cell.id).sort(),
      migrated
        .flatMap((slug) =>
          ["strict", "best_effort"].map(
            (fidelity) =>
              `agent-native-compaction::codex-cli::responses::${slug}::${fidelity}`,
          ),
        )
        .sort(),
      targetKind,
    );
    for (const cell of codex) {
      assert.ok(!pinnedCell(cell.id, targetKind), `${targetKind}: ${cell.id}`);
    }
    for (const old of historicalPins) {
      assert.ok(pinnedCell(old, targetKind), `${targetKind}: ${old}`);
      assert.ok(!scope.cellIds.includes(old), old);
      for (const ordinary of ["worker", "gateway"]) {
        assert.ok(pinnedCell(old, ordinary), `${ordinary}: ${old}`);
      }
    }
    const missing: string[] = [];
    for (const tuple of await requiredFixtures(scope)) {
      if (!existsSync(fixturePath(tuple))) missing.push(fixtureId(tuple));
    }
    const unrecorded = new Set<string>(
      codex.flatMap(({ id }) => notReQualified(id)?.fixtures ?? []),
    );
    assert.deepEqual(
      missing.sort(),
      [...unrecorded].sort(),
      `${targetKind}: every other fixture it needs is committed`,
    );
    const replayScope = withoutReplayDebt(scope);
    const checked = await checkRequalification(replayScope);
    assert.equal(checked.exposure.size, 0, targetKind);
    const firstGap = compiledCellFixtures(replayScope).find(
      ({ cellId, tuple }) =>
        unrecorded.has(fixtureId(tuple)) &&
        notReQualified(cellId)?.fixtures.some(
          (key) => key === fixtureId(tuple),
        ),
    );
    if (firstGap !== undefined) {
      const { model, tuple } = firstGap;
      await assert.rejects(
        checkRequalification(replayScope, {
          ...checked.fixtures,
          [fixtureId(tuple)]: {
            ...tuple,
            schema: FIXTURE_SCHEMA,
            responses: {
              [model]: { status: 200, body: { model } },
            },
          },
        }),
        /shrink the NOT QUALIFIED list/u,
      );
    }
  }
  // The old strict refusal wasn't a historical pin either.
  assert.equal(
    pinnedCell(
      "agent-native-compaction::codex-cli::responses::aa/anthropic::strict",
      "worker",
    ),
    false,
  );
});

test("a refusal-only rule holds its cell to the refusal on its target alone, and the cell needs no fixture there", async () => {
  const google =
    "agent-native-compaction::codex-cli::responses::google/gemini-3.8-flash::strict";
  const anthropic =
    "agent-native-compaction::codex-cli::responses::anthropic/claude-haiku-5.5::strict";
  const cellIds = [google, anthropic];
  const worker = await resolveScope("cells", { targetKind: "worker", cellIds });
  const gateway = await resolveScope("cells", {
    targetKind: "gateway",
    cellIds,
  });
  assert.deepEqual(
    [...worker.families.get(google)!],
    ["expected_public_contract_rejection"],
  );
  // Served there is out of family, so a refusal-only claim fails closed.
  const refused = {
    green: true,
    outcome: "expected_public_contract_rejection",
  };
  const served = { green: true, outcome: "semantic_pass_reduced_evidence" };
  assert.equal(
    dispositionAccepted(refused, worker.families.get(google)!),
    true,
  );
  assert.equal(
    dispositionAccepted(served, worker.families.get(google)!),
    false,
  );
  assert.deepEqual(
    [...gateway.families.get(google)!],
    ["expected_public_contract_rejection"],
  );
  // Only the cell a replay can serve needs Codex's seed recordings.
  const keys = (await requiredFixtures(worker)).map(fixtureId);
  const codexSeeds = (provider: string) =>
    keys.filter((key) =>
      new RegExp(
        `^${provider}/[^/]+/agent-seed-(?:tool|post-tool|summarize)$`,
        "u",
      ).test(key),
    );
  assert.deepEqual(
    [...worker.families.get(anthropic)!],
    ["expected_public_contract_rejection"],
  );
  assert.deepEqual(codexSeeds("anthropic"), []);
  assert.deepEqual(codexSeeds("google"), []);
});

test("recording coverage rejects zero work and incomplete per-model keys rather than pooling models", () => {
  const keys = [
    "agent-finish",
    "agent-post-tool",
    "agent-seed",
    "agent-summarize",
    "agent-tool",
    "one-shot",
    "transcript-replay-turn1",
    "transcript-replay-turn2",
  ];
  const needs = keys.map((key) => ({
    model: "fixture-model-a",
    tuple: { key },
  }));
  const expectedA = new Set(["fixture-model-a"]);
  const expectedBoth = new Set(["fixture-model-a", "fixture-model-b"]);
  assert.doesNotThrow(() =>
    assertEightKeyRecordingCoverage("fixture-record", expectedA, needs),
  );
  assert.throws(
    () => assertEightKeyRecordingCoverage("fixture-record", expectedA, []),
    /eight-key/,
  );
  assert.throws(
    () => assertEightKeyRecordingCoverage("fixture-record", new Set(), []),
    /eight-key/,
  );
  for (const key of keys) {
    assert.throws(
      () =>
        assertEightKeyRecordingCoverage(
          "fixture-record",
          expectedA,
          needs.filter((need) => need.tuple.key !== key),
        ),
      /eight-key/,
    );
  }
  assert.throws(
    () =>
      assertEightKeyRecordingCoverage("fixture-record", expectedBoth, needs),
    /every exposed model/,
  );
  assert.throws(
    () =>
      assertEightKeyRecordingCoverage("fixture-record", expectedBoth, [
        ...needs,
        { model: "fixture-model-b", tuple: { key: "one-shot" } },
      ]),
    /every exposed model/,
  );
});

test("a host key exemption is proved at the run's effort by the host member's own admission", async () => {
  const exemption = async (effort: string) => {
    const scope = await resolveScope("cells", {
      ...sharedHostScope({ AA_ROUTER_INTEGRATION_REASONING_EFFORT: effort }),
      cellIds: [sharedCell("agent-tool-turn", "stirrup-agent")],
    });
    const host = hostRecordView(
      NARROW_HOST,
      sharedHostCatalogue(),
      scope.reasoningEffort,
    );
    return [
      ...hostKeyExemptions(
        "acme-record",
        new Set(["agent-tool"]),
        scope.cells,
        host.members,
        host.admission,
        () => false,
        (id) =>
          host.authority.deployments.find(
            (deployment) => deployment.deploymentId === id,
          )!.upstreamModelId,
      ),
    ].map((pair) => pair.split("\u0000")[1]);
  };
  // At none the narrow host's member admits no request the cell sends.
  assert.deepEqual(await exemption("none"), ["agent-tool"]);
  // At medium it does, so the exemption is stale.
  await assert.rejects(
    exemption("medium"),
    /^Error: acme-record exempts agent-tool, but agent-tool-turn::stirrup-agent::chat-completions::fixture\/shared::best_effort can send it to fireworks-chat-completions--\S+; record it$/u,
  );
});

test("a committed recording counts only from a successful fixture with its member's own provider, wire and key", async () => {
  const shared = await resolveScope("cells", {
    ...sharedHostScope(),
    cellIds: [sharedCell("agent-tool-turn", "stirrup-agent")],
  });
  const [member] = (
    cellRoute(shared, shared.cells[0]!)?.deployments ?? []
  ).filter((deployment) => deployment.providerId === NARROW_HOST);
  assert.ok(member);
  const { provider, wire } = compiledWire(member);
  const key = "agent-tool";
  type Recording = {
    provider: string;
    wire: string;
    key: string;
    responses: Record<string, { status: number }>;
  };
  const root = await mkdtemp(join(tmpdir(), "aa-host-recorded-"));
  const recordedWith = async (edit: (fixture: Recording) => void) => {
    const fixture = {
      schema: FIXTURE_SCHEMA,
      provider,
      wire,
      key,
      responses: { [member.upstreamModelId]: { status: 200 } },
    };
    edit(fixture);
    const path = fixturePath({ provider, wire, key }, root);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(fixture));
    return [...(await committedRecordings([member], new Set([key]), root))];
  };
  const refusedEdits: ((fixture: Recording) => void)[] = [
    (fixture) => {
      fixture.provider = "other-provider";
    },
    (fixture) => {
      fixture.wire = "responses";
    },
    (fixture) => {
      fixture.key = "agent-finish";
    },
    (fixture) => {
      for (const response of Object.values(fixture.responses))
        response.status = 503;
    },
    (fixture) => {
      fixture.responses = {};
    },
  ];
  try {
    assert.deepEqual(await recordedWith(() => {}), [
      admissionKey(member.deploymentId, key),
    ]);
    for (const edit of refusedEdits)
      assert.deepEqual(await recordedWith(edit), [], String(edit));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a host key exemption needs every sending cell refused there or a committed recording of the member", () => {
  const cell = (client: string, slug = "m") =>
    ({
      id: `agent-tool-turn::${client}::chat-completions::${slug}::best_effort`,
      client,
      scenario: "agent-tool-turn",
      protocol: "chat-completions",
      slug,
      fidelity: "best_effort",
    }) as MatrixCell;
  const copilot = cell("copilot-cli");
  const curl = cell("curl");
  const members = () => ["host-m"];
  const model = (id: string) => id.replace("host-", "");
  const refused = () => new Set(["other-m"]);
  const admitted = () => new Set(["host-m", "other-m"]);
  const exempt = (
    cells: readonly MatrixCell[],
    admission: () => ReadonlySet<string> | undefined,
    recorded: Parameters<typeof hostKeyExemptions>[5] = () => false,
  ) =>
    [
      ...hostKeyExemptions(
        "s",
        new Set(["agent-post-tool"]),
        cells,
        members,
        admission,
        recorded,
        model,
      ),
    ].map((pair) => pair.replace("\u0000", " "));
  assert.deepEqual(exempt([copilot], refused), ["m agent-post-tool"]);
  assert.throws(
    () => exempt([copilot], admitted),
    /^Error: s exempts agent-post-tool, but agent-tool-turn::copilot-cli::chat-completions::m::best_effort can send it to host-m; record it$/u,
  );
  // A key with no known controls reaches every member.
  assert.throws(() => exempt([curl], () => undefined), /curl.*record it$/u);
  // A committed recording of that member's model for the key covers it.
  assert.deepEqual(
    exempt(
      [curl],
      () => undefined,
      (member, key) => member === "host-m" && key === "agent-post-tool",
    ),
    ["m agent-post-tool"],
  );
  // A recording of another member or key does not.
  assert.throws(
    () =>
      exempt(
        [curl],
        () => undefined,
        (member, key) => member === "other-m" || key === "agent-seed",
      ),
    /record it$/u,
  );
  assert.throws(
    () => exempt([], refused),
    /^Error: s exempts agent-post-tool, which no cell sends$/u,
  );
});

test("a cell needs every member that admits its known controls on a key, and only those", async () => {
  const hosts = async (environment: NodeJS.ProcessEnv) => {
    const scope = await resolveScope("cells", {
      ...sharedHostScope(environment),
      cellIds: [sharedCell("agent-tool-turn", "stirrup-agent")],
    });
    const byKey = new Map<string, Set<string>>();
    for (const { tuple } of compiledCellFixtures(scope, { recording: true }))
      byKey.set(
        tuple.key,
        (byKey.get(tuple.key) ?? new Set()).add(tuple.provider),
      );
    return Object.fromEntries(
      [...byKey].map(([key, providers]) => [key, [...providers].sort()]),
    );
  };
  const at = (effort: string) =>
    hosts({ AA_ROUTER_INTEGRATION_REASONING_EFFORT: effort });
  const both = [WIDE_HOST, NARROW_HOST].sort();
  // Without an effort Stirrup states no control, so either host may serve.
  assert.deepEqual(await hosts({}), {
    "agent-tool": both,
    "agent-finish": both,
  });
  // An effort both hosts admit keeps both.
  assert.deepEqual(await at("medium"), {
    "agent-tool": both,
    "agent-finish": both,
  });
  // An effort only the wide host admits reaches only it.
  for (const effort of ["none", "max"])
    assert.deepEqual(
      await at(effort),
      { "agent-tool": [WIDE_HOST], "agent-finish": [WIDE_HOST] },
      effort,
    );
  // An effort no member admits needs no fixture.
  assert.deepEqual(await at("xhigh"), {});
});

test("an explicit host selection refuses a cell whose earlier key no named host admits", () => {
  const need = (key: string, provider: string) => ({
    cellId: "acme-cell",
    model: `${provider}-m`,
    tuple: { key, provider, wire: "chat-completions" },
  });
  // Only the post-tool request can reach the narrow host; its first call
  // cannot, so a run with only that host's key never sends the second.
  const needs = [
    need("agent-tool", WIDE_HOST),
    need("agent-post-tool", WIDE_HOST),
    need("agent-post-tool", NARROW_HOST),
  ];
  assert.throws(
    () => assertNamedHostsAdmitEveryKey(needs, [NARROW_HOST]),
    /^Error: named record hosts admit no member for: acme-cell agent-tool$/u,
  );
  assertNamedHostsAdmitEveryKey(needs, [WIDE_HOST]);
  assertNamedHostsAdmitEveryKey(needs, [NARROW_HOST, WIDE_HOST]);
});

test("a record run's named hosts must admit each key of a cell, not only a later one", async () => {
  const cellId = sharedCell("agent-tool-turn", "stirrup-agent");
  const scope = await resolveScope("cells", {
    ...sharedHostScope(),
    record: true,
    cellIds: [cellId],
  });
  const wide = cellRoute(scope, scope.cells[0]!)!.deployments.find(
    (deployment) => deployment.providerId === WIDE_HOST,
  )!.deploymentId;
  // Only the wide host admits the first call; either host takes the rest.
  const asymmetric = {
    ...scope,
    memberAdmissions: new Map([
      [admissionKey(cellId, "agent-tool"), new Set([wide])],
    ]),
  };
  await assert.rejects(
    requiredRecordCredentials(asymmetric, [NARROW_HOST]),
    /^Error: named record hosts admit no member for: agent-tool-turn::stirrup-agent::chat-completions::fixture\/shared::best_effort agent-tool$/u,
  );
  assert.deepEqual(await requiredRecordCredentials(asymmetric, [WIDE_HOST]), [
    "DEEPINFRA_API_KEY",
  ]);
  assert.deepEqual(await requiredRecordCredentials(scope, [NARROW_HOST]), [
    "FIREWORKS_API_KEY",
  ]);
});

test("a host-record scope records its host's one member on a route and refuses zero, two or a non-Chat member", () => {
  const member = (
    providerId: string,
    providerDialectId = "openai.chat-completions",
  ) => ({
    providerId,
    providerDialectId,
    upstreamModelId: `${providerId}-model`,
  });
  const own = member("zai");
  assert.equal(
    hostRecordMember("zai-record", "zai", "cell", {
      deployments: [member("deepinfra"), own, member("coreweave")],
    }),
    own,
  );
  assert.throws(
    () =>
      hostRecordMember("zai-record", "zai", "cell", {
        deployments: [member("deepinfra")],
      }),
    /^Error: zai-record must bind each cell to one zai member; cell has none$/u,
  );
  assert.throws(
    () =>
      hostRecordMember("zai-record", "zai", "cell", {
        deployments: [own, member("zai")],
      }),
    /^Error: zai-record must bind each cell to one zai member; cell has 2$/u,
  );
  const messages = member("zai", "anthropic.messages");
  assert.equal(
    hostRecordMember("zai-record", "zai", "cell", { deployments: [messages] }),
    messages,
  );
  assert.throws(
    () =>
      hostRecordMember("openai-record", "openai", "cell", {
        deployments: [member("openai", "openai.responses")],
      }),
    /^Error: openai-record must bind cell to an openai Chat or Messages deployment$/u,
  );
});

test("a provider-pin scope reaches only each cell's pinned members, readies exactly those and records only the pinned hosts", async () => {
  const scope = await resolveScope(PROVIDER_PIN_SCOPE, {
    environment: {},
    targetKind: "gateway-compiled",
  });
  assert.ok(scope.cells.length > 0);
  const reached = new Set<string>();
  for (const cell of scope.cells) {
    assert.ok(cell.providers !== undefined && cell.providers.length > 0);
    assert.ok(cell.id.endsWith(`::provider=${cell.providers.join(",")}`));
    const route = cellRoute(scope, cell);
    assert.ok(route !== undefined && route.deployments.length > 0, cell.id);
    for (const deployment of route.deployments) {
      assert.ok(cell.providers.includes(deployment.providerId), cell.id);
      reached.add(deployment.deploymentId);
    }
  }
  assert.deepEqual([...(scope.replayReady ?? [])].sort(), [...reached].sort());
  assert.deepEqual(
    [...(scope.recordHosts ?? [])].sort(),
    [...new Set(scope.cells.flatMap((cell) => cell.providers ?? []))].sort(),
  );
  // An unsupported cached search proves the refusal only. The same pinned
  // deployment still needs both recorded turns for an ordinary tool client.
  const needs = compiledCellFixtures(scope, { recording: true });
  for (const provider of ["azure", "amazon-bedrock"]) {
    const codex = scope.cells.find(
      (cell) =>
        cell.client === "codex-cli" && cell.providers?.includes(provider),
    );
    assert.ok(codex);
    assert.deepEqual(
      [...fixtureValue(scope.families.get(codex.id))],
      ["expected_public_contract_rejection"],
    );
    assert.ok(!needs.some((need) => need.cellId === codex.id));
    const pi = scope.cells.find(
      (cell) =>
        cell.client === "pi" &&
        cell.slug === codex.slug &&
        cell.fidelity === codex.fidelity &&
        cell.providers?.includes(provider),
    );
    assert.ok(pi);
    assert.deepEqual(
      needs
        .filter(
          ({ cellId, tuple }) =>
            cellId === pi.id && tuple.provider === provider,
        )
        .map(({ tuple }) => tuple.key)
        .sort(),
      ["agent-post-tool", "agent-tool"],
    );
  }
  // An unpinned scope readies no replay-unready member.
  const unpinned = await resolveScope("agent-tool", {
    environment: {},
    targetKind: "gateway-compiled",
  });
  assert.equal(unpinned.replayReady?.size ?? 0, 0);
});

test("a record run that names its hosts loads only their keys, and refuses a host or a cell the other side does not reach", async () => {
  // A pinned cell never runs on the compiled gateway, so a record run cannot list it.
  const oneShot = (await buildMatrix()).filter(
    (cell) =>
      cell.client === "curl" &&
      cell.scenario === "non-agent-one-shot" &&
      !pinnedCell(cell.id, "gateway-compiled"),
  );
  const options = {
    environment: {},
    targetKind: "gateway-compiled",
    record: true,
  } as const;
  const all = await resolveScope("cells", {
    ...options,
    cellIds: oneShot.map((cell) => cell.id),
  });
  // A member replay leaves unready records nothing, so it names no record host.
  const hostsOf = (cell: (typeof oneShot)[number]) => [
    ...new Set(
      (cellRoute(all, cell)?.deployments ?? [])
        .filter((deployment) => !replayUnready(deployment))
        .map((deployment) => compiledWire(deployment).provider),
    ),
  ];
  // A Group whose members sit on two hosts, and a cell its second host does not serve.
  const shared = all.cells.find((cell) => hostsOf(cell).length === 2);
  assert.ok(shared, "no one-shot cell reaches a Group on two hosts");
  const [firstHost, secondHost] = hostsOf(shared);
  const elsewhere = all.cells.find(
    (cell) =>
      hostsOf(cell).length === 1 && !hostsOf(cell).includes(secondHost!),
  );
  assert.ok(elsewhere);
  const keyOf = (host: string) =>
    PROVIDER_WIRES.find((entry) => entry.provider === host)!.credential;
  const cells = await resolveScope("cells", {
    ...options,
    cellIds: [shared.id],
  });
  assert.deepEqual(
    await requiredRecordCredentials(cells),
    [keyOf(firstHost!), keyOf(secondHost!)].sort(),
  );
  assert.deepEqual(await requiredRecordCredentials(cells, [secondHost!]), [
    keyOf(secondHost!),
  ]);
  await assert.rejects(
    requiredRecordCredentials(cells, ["no-such-host"]),
    /record host no-such-host serves no Group in this scope/u,
  );
  await assert.rejects(
    requiredRecordCredentials(cells, [secondHost!, secondHost!]),
    /record hosts must name each host once/u,
  );
  const mixed = await resolveScope("cells", {
    ...options,
    cellIds: [shared.id, elsewhere.id],
  });
  await assert.rejects(
    requiredRecordCredentials(mixed, [secondHost!]),
    new RegExp(`cells reach no named record host: ${elsewhere.id}$`, "u"),
  );
});

test("a client that streams every request needs no recording from a member that does not bind streaming", async () => {
  const shared = await resolveScope("cells", {
    ...sharedHostScope(),
    cellIds: [sharedCell("agent-tool-turn", "stirrup-agent")],
  });
  // The narrow host's member serves the shared Group buffered only.
  const authority = structuredClone(shared.authority!);
  const narrow = authority.deployments.find(
    (deployment) =>
      deployment.providerId === NARROW_HOST &&
      shared.authority!.deploymentGroups.some(
        (group) =>
          group.publicModelId === shared.cells[0]!.slug &&
          group.deploymentIds.includes(deployment.deploymentId),
      ),
  )!;
  for (const operation of narrow.operations ?? [])
    operation.effectiveBehaviorBindings =
      operation.effectiveBehaviorBindings.filter(
        (binding) =>
          !(authority.behaviorContractDefinitions ?? []).some(
            (definition) =>
              definition.behaviorContractId === binding.behaviorContractId &&
              definition.capabilityId === "streaming.lifecycle",
          ),
      );
  const scope = { ...shared, authority };
  const providers = (client: string) =>
    (cellRoute(scope, { ...shared.cells[0]!, client })?.deployments ?? []).map(
      (deployment) => deployment.providerId,
    );
  assert.deepEqual(
    providers("stirrup-agent").sort(),
    [NARROW_HOST, WIDE_HOST].sort(),
  );
  assert.deepEqual(providers("copilot-cli"), [WIDE_HOST]);
});
