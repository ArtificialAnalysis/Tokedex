import assert from "node:assert/strict";
import { test } from "vitest";
import {
  cellRoute,
  requiredFixtures,
  requiredFixtureKeys,
  requiredRecordCredentials,
  recordOutputs,
  resolveScope,
  XAI_RECORD_SCOPES,
  XAI_RESPONSES_FINISH_RECORD_SCOPE,
  XAI_RESPONSES_INCLUDE_RECORD_SCOPE,
  XAI_RESPONSES_MESSAGES_RECORD_SCOPE,
  XAI_RESPONSES_RECORD_SCOPE,
  xaiRecordScope,
} from "../mock/scope.ts";
import { MOCKGEN_ROOT } from "../config/paths.ts";
import { assertReplayableScope } from "../replay/session.ts";

const EXPECTED_KEYS = [
  "agent-post-tool",
  "agent-seed",
  "agent-summarize",
  "agent-tool",
  "one-shot",
  "transcript-replay-turn1",
  "transcript-replay-turn2",
];

test("the xAI Responses recording binds three x-ai/grok-4.7 cells, seven keys and thirteen requests, with only the xAI key", async () => {
  for (const record of [false, true]) {
    const scope = await resolveScope(XAI_RESPONSES_RECORD_SCOPE, {
      targetKind: "gateway",
      record,
      environment: {},
    });
    assert.deepEqual(
      [...scope.cellIds].sort(),
      [...XAI_RECORD_SCOPES[XAI_RESPONSES_RECORD_SCOPE]!.cells].sort(),
    );
    assert.equal(scope.clientRequestCeiling, 13);
    assert.deepEqual(scope.requestBudgets, {
      "non-agent-one-shot": 1,
      "non-agent-transcript-replay": 2,
      "agent-native-compaction": 10,
    });
    assert.deepEqual(await requiredRecordCredentials(scope), ["XAI_API_KEY"]);
    assert.deepEqual(requiredFixtureKeys(scope).sort(), EXPECTED_KEYS);
    for (const tuple of await requiredFixtures(scope)) {
      assert.equal(`${tuple.provider}/${tuple.wire}`, "xai/responses");
    }
    for (const cell of scope.cells) {
      const route = cellRoute(scope, cell);
      assert.ok((route?.deployments.length ?? 0) > 0, cell.id);
      for (const deployment of route?.deployments ?? []) {
        assert.equal(deployment.providerId, "xai");
        assert.equal(deployment.providerDialectId, "openai.responses");
        assert.equal(deployment.upstreamModelId, "grok-4.7");
      }
    }
    assert.deepEqual(recordOutputs(scope), {
      recordingRoot: MOCKGEN_ROOT,
      writesFixtures: false,
    });
  }
});

test("the agent-finish recording binds Stirrup's one x-ai/grok-4.7 tool turn, two keys and three requests", async () => {
  for (const record of [false, true]) {
    const scope = await resolveScope(XAI_RESPONSES_FINISH_RECORD_SCOPE, {
      targetKind: "gateway",
      record,
      environment: {},
    });
    assert.deepEqual(scope.cellIds, [
      "agent-tool-turn::stirrup-agent::responses::x-ai/grok-4.7::best_effort",
    ]);
    assert.equal(scope.clientRequestCeiling, 3);
    assert.deepEqual(scope.requestBudgets, { "agent-tool-turn": 3 });
    assert.deepEqual(await requiredRecordCredentials(scope), ["XAI_API_KEY"]);
    assert.deepEqual(requiredFixtureKeys(scope).sort(), [
      "agent-finish",
      "agent-tool",
    ]);
    assert.equal(recordOutputs(scope).writesFixtures, false);
  }
  await assert.rejects(
    resolveScope(XAI_RESPONSES_FINISH_RECORD_SCOPE, {
      targetKind: "worker",
      record: true,
      environment: {},
    }),
    /compiled gateway/u,
  );
});

test("the include recording binds Stirrup's two non-agent x-ai/grok-4.7 cells, three keys and three requests", async () => {
  for (const record of [false, true]) {
    const scope = await resolveScope(XAI_RESPONSES_INCLUDE_RECORD_SCOPE, {
      targetKind: "gateway",
      record,
      environment: {},
    });
    assert.deepEqual([...scope.cellIds].sort(), [
      "non-agent-one-shot::stirrup::responses::x-ai/grok-4.7::best_effort",
      "non-agent-transcript-replay::stirrup::responses::x-ai/grok-4.7::best_effort",
    ]);
    assert.equal(scope.clientRequestCeiling, 3);
    assert.deepEqual(await requiredRecordCredentials(scope), ["XAI_API_KEY"]);
    assert.deepEqual(requiredFixtureKeys(scope).sort(), [
      "one-shot",
      "transcript-replay-turn1",
      "transcript-replay-turn2",
    ]);
    for (const tuple of await requiredFixtures(scope)) {
      assert.equal(`${tuple.provider}/${tuple.wire}`, "xai/responses");
    }
    assert.equal(recordOutputs(scope).writesFixtures, false);
  }
  await assert.rejects(
    resolveScope(XAI_RESPONSES_INCLUDE_RECORD_SCOPE, {
      targetKind: "worker",
      record: true,
      environment: {},
    }),
    /compiled gateway/u,
  );
});

test("the Messages recording binds Claude Code's one x-ai/grok-4.7 tool turn on xAI Responses grok-4.7, two keys, three requests and the xAI key", async () => {
  for (const record of [false, true]) {
    const scope = await resolveScope(XAI_RESPONSES_MESSAGES_RECORD_SCOPE, {
      targetKind: "gateway",
      record,
      environment: {},
    });
    assert.deepEqual(scope.cellIds, [
      "agent-tool-turn::claude-cli::messages::x-ai/grok-4.7::best_effort",
    ]);
    assert.equal(scope.clientRequestCeiling, 3);
    assert.deepEqual(scope.requestBudgets, { "agent-tool-turn": 3 });
    assert.deepEqual(await requiredRecordCredentials(scope), ["XAI_API_KEY"]);
    assert.deepEqual(requiredFixtureKeys(scope).sort(), [
      "agent-post-tool",
      "agent-tool",
    ]);
    for (const tuple of await requiredFixtures(scope)) {
      assert.equal(`${tuple.provider}/${tuple.wire}`, "xai/responses");
    }
    for (const deployment of cellRoute(scope, scope.cells[0]!)?.deployments ??
      []) {
      assert.equal(deployment.providerDialectId, "openai.responses");
      assert.equal(deployment.upstreamModelId, "grok-4.7");
    }
    assert.equal(recordOutputs(scope).writesFixtures, false);
  }
  await assert.rejects(
    resolveScope(XAI_RESPONSES_MESSAGES_RECORD_SCOPE, {
      targetKind: "worker",
      record: true,
      environment: {},
    }),
    /compiled gateway/u,
  );
});

test("the xAI Responses recording refuses other gateway variants, a gate and the replay entry point", async () => {
  for (const targetKind of ["worker", "worker-compiled"]) {
    await assert.rejects(
      resolveScope(XAI_RESPONSES_RECORD_SCOPE, {
        targetKind,
        record: true,
        environment: {},
      }),
      /compiled gateway/u,
    );
  }
  await assert.rejects(
    resolveScope(XAI_RESPONSES_RECORD_SCOPE, {
      targetKind: "gateway",
      gate: true,
      environment: {},
    }),
    /compiled gateway/u,
  );
  // A replay refuses a recording-only scope by name, before it resolves
  // the scope or starts anything.
  assert.throws(
    () => assertReplayableScope(XAI_RESPONSES_RECORD_SCOPE),
    /recording-only; replay its cells with the all scope/u,
  );
});

test("a scope name inherited from Object.prototype is an unknown scope, not a recording", async () => {
  for (const name of ["constructor", "toString", "__proto__"]) {
    assert.equal(xaiRecordScope(name), undefined, name);
    for (const targetKind of ["gateway", "worker"]) {
      await assert.rejects(
        resolveScope(name, { targetKind, environment: {} }),
        /^Error: unknown mock scope/u,
        `${name} on ${targetKind}`,
      );
    }
  }
  assert.equal(
    xaiRecordScope(XAI_RESPONSES_RECORD_SCOPE),
    XAI_RECORD_SCOPES[XAI_RESPONSES_RECORD_SCOPE],
  );
});
