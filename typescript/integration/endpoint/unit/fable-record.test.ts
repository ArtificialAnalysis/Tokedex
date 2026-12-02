import assert from "node:assert/strict";
import { test } from "vitest";
import {
  buildFableRecordCells,
  FABLE_RECORD_ENV,
  FABLE_RECORD_MODEL,
  FABLE_RECORD_SCOPE,
  FABLE_AGENT_RECORD_SCOPE,
} from "../matrix/fable-record-cells.ts";
import { buildDirectGroupCells } from "../matrix/direct-group-cells.ts";
import { buildMatrix, manifestHash } from "../matrix/cells.ts";
import {
  cellFixtureKeys,
  cellRoute,
  requiredFixtures,
  requiredRecordCredentials,
  requiredFixtureKeys,
  recordOutputs,
  resolveScope,
} from "../mock/scope.ts";
import { harnessEnvironment } from "../mock/run-shared.ts";
import { assertReplayableScope } from "../replay/session.ts";
import { MOCKGEN_ROOT } from "../config/paths.ts";
import {
  ENCRYPTED_REASONING_INCLUDE_MODEL,
  ENCRYPTED_REASONING_INCLUDE_SCENARIO,
} from "../scenarios/encrypted-reasoning-include.ts";

const EXPECTED_IDS = [
  "non-agent-one-shot::curl::messages::anthropic/claude-fable-5.1::strict",
  "non-agent-transcript-replay::curl::messages::anthropic/claude-fable-5.1::strict",
  "agent-tool-turn::claude-cli::messages::anthropic/claude-fable-5.1::strict",
];
const EXPECTED_KEYS = [
  "one-shot",
  "transcript-replay-turn1",
  "transcript-replay-turn2",
  "agent-tool",
  "agent-post-tool",
];

test("Fable recording binds exactly three strict native cells and five keys with six requests", async () => {
  assert.deepEqual(
    buildFableRecordCells().map((cell) => cell.id),
    EXPECTED_IDS,
  );
  for (const record of [false, true]) {
    const scope = await resolveScope(FABLE_RECORD_SCOPE, {
      targetKind: "gateway",
      record,
      environment: {},
    });
    assert.deepEqual(scope.cellIds, EXPECTED_IDS);
    assert.equal(scope.clientRequestCeiling, 6);
    assert.deepEqual(scope.exchangeRange, { plannedMin: 5, max: 6 });
    assert.deepEqual(scope.requestBudgets, {
      "non-agent-one-shot": 1,
      "non-agent-transcript-replay": 2,
      "agent-tool-turn": 3,
    });
    assert.deepEqual(await requiredRecordCredentials(scope), [
      "ANTHROPIC_API_KEY",
    ]);
    assert.deepEqual(
      requiredFixtureKeys(scope).sort(),
      [...EXPECTED_KEYS].sort(),
    );
    assert.deepEqual(
      (await requiredFixtures(scope))
        .map((tuple) => `${tuple.provider}/${tuple.wire}/${tuple.key}`)
        .sort(),
      EXPECTED_KEYS.map((key) => `anthropic/messages/${key}`).sort(),
    );
    for (const cell of scope.cells) {
      const route = cellRoute(scope, cell);
      assert.equal(route?.deployments.length, 1);
      assert.equal(route?.deployments[0]?.upstreamModelId, "claude-fable-5-1");
      assert.equal(
        route?.deployments[0]?.providerDialectId,
        "anthropic.messages",
      );
      assert.equal(route?.deployments[0]?.providerId, "anthropic");
    }
    assert.deepEqual(recordOutputs(scope), {
      recordingRoot: MOCKGEN_ROOT,
      writesFixtures: false,
    });
  }
});

test("Fable recording leaves the ordinary manifest and expanded replay family intact", async () => {
  const ordinary = await buildMatrix();
  const hash = manifestHash(ordinary);
  await resolveScope(FABLE_RECORD_SCOPE, {
    targetKind: "gateway",
    record: true,
    environment: {},
  });
  assert.equal(manifestHash(await buildMatrix()), hash);
  const replay = buildDirectGroupCells();
  assert.equal(
    replay.filter(
      (cell) => cell.scenario !== ENCRYPTED_REASONING_INCLUDE_SCENARIO,
    ).length,
    26,
  );
  assert.deepEqual(
    replay
      .filter((cell) => cell.scenario === ENCRYPTED_REASONING_INCLUDE_SCENARIO)
      .map(({ slug, fidelity, protocol, client }) => [
        slug,
        fidelity,
        protocol,
        client,
      ]),
    [
      [ENCRYPTED_REASONING_INCLUDE_MODEL, "strict", "responses", "curl"],
      [ENCRYPTED_REASONING_INCLUDE_MODEL, "best_effort", "responses", "curl"],
    ],
  );
  assert.equal(
    replay.filter((cell) => cell.slug === FABLE_RECORD_MODEL).length,
    6,
  );
  assert.deepEqual(
    cellFixtureKeys({ client: "claude-cli", scenario: "agent-tool-turn" }),
    ["agent-tool", "agent-post-tool"],
  );
});

test("Fable record flag reaches the suite without enabling mock clock controls", () => {
  const target = {
    kind: "gateway",
    baseUrl: "http://127.0.0.1:8787",
    bearer: "test-key",
  };
  const environment = harnessEnvironment(target, "fable-record-run", {
    fableRecord: true,
  });
  assert.equal(environment[FABLE_RECORD_ENV], "1");
  assert.equal(environment.AA_ROUTER_INTEGRATION_DIRECT_GROUPS, undefined);
  assert.equal(
    environment.AA_ROUTER_INTEGRATION_CONTINUATION_CONTROL,
    undefined,
  );
  assert.equal(
    environment.AA_ROUTER_INTEGRATION_ORCHESTRATED_REPLAY,
    undefined,
  );
  assert.equal(
    harnessEnvironment(target, "ordinary-record-run")[FABLE_RECORD_ENV],
    undefined,
  );
});

test("Fable recording rejects other gateway variants, gates and the replay entry point", async () => {
  for (const targetKind of ["worker", "worker-compiled"]) {
    await assert.rejects(
      resolveScope(FABLE_RECORD_SCOPE, {
        targetKind,
        record: true,
        environment: {},
      }),
      /compiled gateway/u,
    );
  }
  await assert.rejects(
    resolveScope(FABLE_RECORD_SCOPE, {
      targetKind: "compiled-client",
      record: true,
      environment: {},
    }),
    /not the endpoint matrix/u,
  );
  await assert.rejects(
    resolveScope(FABLE_RECORD_SCOPE, {
      targetKind: "gateway",
      gate: true,
      environment: {},
    }),
    /compiled gateway/u,
  );
  // A replay refuses a recording-only scope by name, before it resolves
  // the scope or starts anything.
  assert.throws(
    () => assertReplayableScope(FABLE_RECORD_SCOPE),
    /recording-only; replay these cells with the direct-groups scope/u,
  );
});

test("agent-only Fable retry resolves one cell, two raw keys and three requests", async () => {
  for (const record of [false, true]) {
    const scope = await resolveScope(FABLE_AGENT_RECORD_SCOPE, {
      targetKind: "gateway",
      record,
      environment: {},
    });
    assert.deepEqual(scope.cellIds, [EXPECTED_IDS[2]]);
    assert.equal(scope.clientRequestCeiling, 3);
    assert.deepEqual(scope.exchangeRange, { plannedMin: 2, max: 3 });
    assert.deepEqual(requiredFixtureKeys(scope).sort(), [
      "agent-post-tool",
      "agent-tool",
    ]);
    assert.deepEqual(await requiredRecordCredentials(scope), [
      "ANTHROPIC_API_KEY",
    ]);
    assert.deepEqual(recordOutputs(scope), {
      recordingRoot: MOCKGEN_ROOT,
      writesFixtures: false,
    });
    assert.ok(
      (await requiredFixtures(scope)).every(
        (tuple) => tuple.provider === "anthropic" && tuple.wire === "messages",
      ),
    );
  }
  // A replay refuses a recording-only scope by name, before it resolves
  // the scope or starts anything.
  assert.throws(
    () => assertReplayableScope(FABLE_AGENT_RECORD_SCOPE),
    /fable-agent-record is recording-only/u,
  );
});
