import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import assert from "node:assert/strict";
import { test } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { thinkingVariantKey } from "@tokedex/llm-replay";
import {
  buildDirectGroupCells,
  DIRECT_GROUP_DELAY_SCENARIO,
  DIRECT_GROUP_DELAY_MODELS,
  DIRECT_GROUP_MODELS,
  DIRECT_GROUP_RETENTION_MS,
} from "../matrix/direct-group-cells.ts";
import { buildMatrix } from "../matrix/cells.ts";
import { FABLE_RECORD_MODEL } from "../matrix/fable-record-cells.ts";
import {
  cellFixtureKeys,
  replayExposure,
  resolveScope,
  requiredFixtures,
} from "../mock/scope.ts";
import { loadFixtureStore } from "../mock/fixtures.ts";
import {
  directGroupFollowupBody,
  directGroupSeedBody,
} from "../clients/direct-group-delay.ts";
import {
  startDirectGroupControl,
  DIRECT_GROUP_PHASES,
} from "../targets/direct-group-control.ts";
import { newestRunsByKind, stampRunKind } from "../report/run-kind.ts";
import { scopeStamp } from "../mock/scope.ts";
import {
  ENCRYPTED_REASONING_INCLUDE_MODEL,
  ENCRYPTED_REASONING_INCLUDE_SCENARIO,
} from "../scenarios/encrypted-reasoning-include.ts";

test("direct Groups expose an explicit synthetic include contract for both fidelity policies", () => {
  const scripted = buildDirectGroupCells().filter(
    (cell) => cell.scenario === ENCRYPTED_REASONING_INCLUDE_SCENARIO,
  );
  assert.deepEqual(
    scripted.map(({ slug, protocol, fidelity, client }) => [
      slug,
      protocol,
      fidelity,
      client,
    ]),
    [
      [ENCRYPTED_REASONING_INCLUDE_MODEL, "responses", "strict", "curl"],
      [ENCRYPTED_REASONING_INCLUDE_MODEL, "responses", "best_effort", "curl"],
    ],
  );
  assert.ok(scripted.every((cell) => cellFixtureKeys(cell).length === 0));
});

test("direct Groups cover only recorded native clients, models, policies and delayed turns", async () => {
  const cells = buildDirectGroupCells().filter(
    (cell) => cell.scenario !== ENCRYPTED_REASONING_INCLUDE_SCENARIO,
  );
  assert.equal(cells.length, 26);
  assert.equal(new Set(cells.map((cell) => cell.id)).size, cells.length);
  const ordinary = new Set((await buildMatrix()).map((cell) => cell.id));
  assert.ok(
    cells.every(
      (cell) => !ordinary.has(cell.id) && cell.static_limitation === undefined,
    ),
  );
  assert.deepEqual(
    [...new Set(cells.map((cell) => cell.slug))],
    DIRECT_GROUP_MODELS.filter(
      (slug) => slug !== ENCRYPTED_REASONING_INCLUDE_MODEL,
    ),
  );
  for (const slug of DIRECT_GROUP_DELAY_MODELS) {
    const model = cells.filter((cell) => cell.slug === slug);
    const protocol = slug === "openai/gpt-5.6-sol" ? "responses" : "messages";
    assert.ok(model.every((cell) => cell.protocol === protocol));
    for (const fidelity of ["strict", "best_effort"]) {
      const selected = model.filter((cell) => cell.fidelity === fidelity);
      assert.deepEqual(
        selected.map((cell) => `${cell.client}:${cell.scenario}`).sort(),
        [
          ...(slug === "openai/gpt-5.6-sol"
            ? ["codex-cli", "copilot-cli"]
            : ["claude-cli"]
          ).map((client) => `${client}:agent-tool-turn`),
          "curl:non-agent-one-shot",
          `http:${DIRECT_GROUP_DELAY_SCENARIO}`,
        ].sort(),
      );
    }
  }
  const fable = cells.filter((cell) => cell.slug === FABLE_RECORD_MODEL);
  assert.equal(fable.length, 6);
  assert.ok(fable.every((cell) => cell.protocol === "messages"));
  for (const fidelity of ["strict", "best_effort"]) {
    assert.deepEqual(
      fable
        .filter((cell) => cell.fidelity === fidelity)
        .map((cell) => `${cell.client}:${cell.scenario}`)
        .sort(),
      [
        "claude-cli:agent-tool-turn",
        "curl:non-agent-one-shot",
        "curl:non-agent-transcript-replay",
      ],
    );
  }
});

test("direct scope binds exact existing recordings without replay fallback", async () => {
  for (const targetKind of ["gateway", "worker"]) {
    const scope = await resolveScope("direct-groups", { targetKind });
    assert.equal(scope.cells.length, buildDirectGroupCells().length);
    const fixtures = await loadFixtureStore(await requiredFixtures(scope));
    assert.equal((await replayExposure(scope, fixtures)).size, 0);
    for (const cell of scope.cells) {
      if (cell.scenario === ENCRYPTED_REASONING_INCLUDE_SCENARIO) {
        assert.deepEqual(cellFixtureKeys(cell), []);
        const route = scope.authority!.deploymentGroups.find(
          (group) =>
            group.publicModelId === cell.slug &&
            group.clientDialectId === "openai.responses",
        );
        assert.ok(route);
        assert.equal(
          singleWireOperation(route).providerDialectId,
          "openai.chat-completions",
        );
        const deployments = scope.authority!.deployments.filter((deployment) =>
          route.deploymentIds.includes(deployment.deploymentId),
        );
        assert.ok(deployments.length > 0);
        assert.ok(
          deployments.every(
            (deployment) => deployment.providerId === "mistral",
          ),
        );
      } else {
        assert.ok(cellFixtureKeys(cell)?.length);
      }
      assert.deepEqual(
        [...scope.families.get(cell.id)!],
        [
          cell.client === "curl" || cell.client === "http"
            ? "semantic_pass"
            : "semantic_pass_reduced_evidence",
        ],
        cell.id,
      );
    }
    const withoutThinking = structuredClone(fixtures);
    for (const key of ["agent-tool", "agent-post-tool"]) {
      delete withoutThinking[`anthropic/messages/${key}`]!.responses[
        thinkingVariantKey("claude-fable-5-1")
      ];
    }
    const exposed = await replayExposure(scope, withoutThinking);
    assert.deepEqual(
      [...exposed.keys()].sort(),
      scope.cells
        .filter(
          (cell) =>
            cell.slug === FABLE_RECORD_MODEL && cell.client === "claude-cli",
        )
        .map((cell) => cell.id)
        .sort(),
    );
    for (const entries of exposed.values()) {
      assert.equal(entries.length, 2);
      assert.ok(
        entries.every((entry) => entry.requested_model === "claude-fable-5-1"),
      );
    }
  }
  await assert.rejects(
    resolveScope("direct-groups", { record: true, targetKind: "gateway" }),
    /mocked HTTP gateway/u,
  );
});

test("delayed requests echo recorded native calls and provider state unchanged", async () => {
  for (const slug of DIRECT_GROUP_DELAY_MODELS) {
    const cell = buildDirectGroupCells().find(
      (candidate) =>
        candidate.slug === slug &&
        candidate.scenario === DIRECT_GROUP_DELAY_SCENARIO,
    )!;
    const wire =
      cell.protocol === "responses" ? "openai/responses" : "anthropic/messages";
    const fixture = JSON.parse(
      await readFile(
        new URL(`../mock/fixtures/${wire}/agent-tool.json`, import.meta.url),
        "utf8",
      ),
    );
    const nativeModel = slug.slice(slug.indexOf("/") + 1);
    const payload = fixture.responses[nativeModel].body;
    const seed = directGroupSeedBody(cell);
    const call = (
      cell.protocol === "responses" ? payload.output : payload.content
    ).find(
      (item: { type: string }) =>
        item.type ===
        (cell.protocol === "responses" ? "function_call" : "tool_use"),
    );
    const tools = seed.tools as {
      name: string;
      parameters?: unknown;
      input_schema?: unknown;
    }[];
    assert.equal(tools[0]!.name, call.name);
    const schema = (tools[0]!.parameters ?? tools[0]!.input_schema) as {
      required: string[];
    };
    const arguments_ =
      cell.protocol === "responses" ? JSON.parse(call.arguments) : call.input;
    for (const required of schema.required) assert.ok(required in arguments_);
    const body = directGroupFollowupBody(cell, seed, payload);
    if (cell.protocol === "responses") {
      const input = body.input as unknown[];
      assert.deepEqual(input.slice(1, -1), payload.output);
      assert.equal(
        (input.at(-1) as { call_id: string }).call_id,
        payload.output.find(
          (item: { type: string }) => item.type === "function_call",
        ).call_id,
      );
    } else {
      const messages = body.messages as { content: unknown }[];
      assert.deepEqual(messages[1]?.content, payload.content);
    }
  }
});

test("clock control restricts phase order and derives both bounded delays", async () => {
  const delays: number[] = [];
  let resets = 0;
  const control = await startDirectGroupControl({
    reset: async () => {
      resets += 1;
    },
    advance: async (milliseconds) => {
      delays.push(milliseconds);
    },
    inspect: async () => ({
      ownerKey: "fixture-owner",
      publicModelGroup: "fixture-namespace",
      hits: 1,
    }),
  });
  const cell = buildDirectGroupCells().find(
    (candidate) => candidate.scenario === DIRECT_GROUP_DELAY_SCENARIO,
  )!;
  const post = (phase: string, cellId = cell.id) =>
    fetch(control.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ phase, cellId }),
    });
  try {
    assert.equal((await post("advance-expiry")).status, 500);
    assert.equal((await post("prepare", "unknown-cell")).status, 500);
    for (const phase of DIRECT_GROUP_PHASES)
      assert.equal((await post(phase)).status, 200);
    assert.equal(resets, 2);
    assert.deepEqual(delays, [360_000, DIRECT_GROUP_RETENTION_MS + 1]);
  } finally {
    await control.stop();
  }
});

test("cross-target selection preserves each scope when newer lifecycle runs exist", async () => {
  const root = await mkdtemp(join(tmpdir(), "endpoint-direct-scopes-"));
  try {
    const all = await resolveScope("all", { targetKind: "gateway" });
    const direct = await resolveScope("direct-groups", {
      targetKind: "gateway",
    });
    await stampRunKind(
      join(root, "endpoint-1"),
      "mocked",
      scopeStamp(all),
      "gateway",
    );
    await stampRunKind(
      join(root, "endpoint-2"),
      "mocked",
      scopeStamp(direct),
      "gateway",
    );
    const lifecycle = await resolveScope("continuation-loss", {
      targetKind: "gateway",
    });
    await stampRunKind(
      join(root, "endpoint-3"),
      "mocked",
      scopeStamp(lifecycle),
      "gateway",
    );
    assert.deepEqual(
      await newestRunsByKind(["endpoint-1", "endpoint-2", "endpoint-3"], root, {
        target: "gateway",
        scope: "all",
      }),
      { mocked: "endpoint-1" },
    );
    assert.deepEqual(
      await newestRunsByKind(["endpoint-1", "endpoint-2", "endpoint-3"], root, {
        target: "gateway",
        scope: "direct-groups",
      }),
      { mocked: "endpoint-2" },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
