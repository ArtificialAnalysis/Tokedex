import assert from "node:assert/strict";
import { test } from "vitest";
import { loadFixture } from "../mock/fixtures.ts";
import {
  NOT_RE_QUALIFIED,
  NOT_REPRESENTABLE,
  notReQualified,
} from "../mock/not-re-qualified.ts";
import { allowed, cellParityClass } from "../mock/parity-classes.ts";

test("the NOT QUALIFIED inventory may only shrink from the exact authorized coordinates", () => {
  const allowedCoordinates = new Set<string>();
  for (const [slug, model, fidelity, prefix] of [
    [
      "anthropic/claude-haiku-5.5",
      "claude-haiku-5-5",
      "best_effort",
      "anthropic/messages",
    ],
    [
      "google/gemini-3.8-flash",
      "gemini-3.8-flash",
      "best_effort",
      "google/generate-content",
    ],
    ["openai/gpt-6-luna", "gpt-6-luna", "strict", "openai/responses"],
    ["openai/gpt-6-luna", "gpt-6-luna", "best_effort", "openai/responses"],
  ]) {
    for (const key of [
      "agent-seed-tool",
      "agent-seed-post-tool",
      "agent-seed-summarize",
    ])
      allowedCoordinates.add(
        `agent-native-compaction::codex-cli::responses::${slug}::${fidelity} ${model} ${prefix}/${key}`,
      );
  }
  const check = (
    rows: readonly {
      cell: string;
      model: string;
      fixtures: readonly string[];
      reason: string;
    }[],
  ) => {
    const remaining = new Set(allowedCoordinates);
    const cells = new Set<string>();
    for (const { cell, model, fixtures, reason } of rows) {
      assert.ok(!cells.has(cell), `duplicate ${cell}`);
      cells.add(cell);
      assert.ok(fixtures.length && reason.trim(), cell);
      for (const key of fixtures) {
        const coordinate = `${cell} ${model} ${key}`;
        assert.ok(
          remaining.delete(coordinate),
          `unauthorized or duplicate: ${coordinate}`,
        );
      }
    }
  };
  check(NOT_RE_QUALIFIED);
  check(NOT_RE_QUALIFIED.slice(1));
  const row = {
    cell: "agent-native-compaction::codex-cli::responses::openai/gpt-6-luna::strict",
    model: "gpt-6-luna",
    fixtures: ["openai/responses/agent-seed-tool"],
    reason: "Exact test coordinate.",
  };
  check([row]);
  for (const added of [
    { ...row, cell: row.cell.replace("responses", "chat-completions") },
    { ...row, model: "fixture-other-model" },
    { ...row, fixtures: [...row.fixtures, "openai/responses/agent-tool"] },
  ])
    assert.throws(() => check([added]), /unauthorized or duplicate/u);
});

test("the requalified Fireworks finish turn answers from the requested model", async () => {
  const model = "accounts/fireworks/models/glm-5p3-flash";
  const fixture = await loadFixture({
    provider: "fireworks",
    wire: "chat-completions",
    key: "agent-finish",
  });
  const response = fixture?.responses[model];
  assert.equal(response?.status, 200);
  assert.ok(response?.body && typeof response.body === "object");
  assert.ok("model" in response.body);
  assert.equal(response.body.model, model);
});

test("the NOT REPRESENTABLE inventory is pinned apart and may only shrink", () => {
  // Separately pinned: its cells keep every fixture they need, so it can't
  // borrow the NOT QUALIFIED inventory's missing coordinates.
  const allowedCells = new Set(
    [["sarvamai/sarvam-105b", "sarvam-105b"]].flatMap(([slug, model]) =>
      ["strict", "best_effort"].map(
        (fidelity) =>
          `agent-native-compaction::stirrup-agent::chat-completions::${slug}::${fidelity} ${model}`,
      ),
    ),
  );
  const check = (
    rows: readonly { cell: string; model: string; reason: string }[],
  ) => {
    const remaining = new Set(allowedCells);
    for (const { cell, model, reason } of rows) {
      assert.ok(reason.trim(), cell);
      assert.ok(
        remaining.delete(`${cell} ${model}`),
        `unauthorized or duplicate: ${cell} ${model}`,
      );
      assert.ok(
        !NOT_RE_QUALIFIED.some((row) => row.cell === cell),
        `${cell} is in both lists`,
      );
    }
  };
  check(NOT_REPRESENTABLE);
  check(NOT_REPRESENTABLE.slice(1));
  const row = NOT_REPRESENTABLE[0];
  for (const added of [
    { ...row, cell: row.cell.replace("::strict", "::fixture-other") },
    { ...row, model: "fixture-other-model" },
  ])
    assert.throws(() => check([added]), /unauthorized or duplicate/u);
  assert.throws(() => check([row, row]), /unauthorized or duplicate/u);
  // An unrepresentable cell leaves replay as debt, naming no missing coordinate.
  for (const { cell, model, reason } of NOT_REPRESENTABLE)
    assert.deepEqual(notReQualified(cell), {
      cell,
      model,
      reason,
      fixtures: [],
    });
});

test("comparator cannot qualify disclosed cells through a green, one-sided debt, or fallback row", () => {
  const pass = {
    classification: "pass" as const,
    green: true,
    outcome: "semantic_pass" as const,
  };
  const debt = {
    classification: "coverage_debt" as const,
    green: false,
    outcome: "coverage_debt" as const,
  };
  const fallback = { ...pass, replay_fallback: ["fixture: expected -> other"] };
  for (const { cell } of [...NOT_RE_QUALIFIED, ...NOT_REPRESENTABLE]) {
    const base = {
      cellId: cell,
      targets: { left: "gateway-compiled", right: "worker-compiled" },
      bindings: { left: undefined, right: undefined },
      families: { left: undefined, right: undefined },
      tolerateRecordFlake: true,
    };
    for (const row of [pass, fallback])
      assert.equal(
        allowed(cellParityClass({ ...base, left: row, right: row })),
        false,
      );
    assert.equal(
      allowed(
        cellParityClass({
          ...base,
          left: debt,
          right: pass,
          coverageDebt: { left: true, right: false },
        }),
      ),
      false,
    );
    assert.equal(
      cellParityClass({
        ...base,
        left: debt,
        right: debt,
        coverageDebt: { left: true, right: true },
      }),
      "MATCH_COVERAGE_DEBT",
    );
  }
});
