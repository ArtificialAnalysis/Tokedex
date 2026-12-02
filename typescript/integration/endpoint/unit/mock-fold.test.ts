import assert from "node:assert/strict";
import { test } from "vitest";

import {
  foldOptions,
  keptRecordings,
  manifestGatewayVariant,
} from "../mock/fold-red-run.ts";

const row = (
  scenario: string,
  client: string,
  green: boolean,
  end: string,
  extra: Record<string, unknown> = {},
) => ({
  client,
  elapsed_ms: 10_000,
  green,
  protocol: "chat-completions",
  scenario,
  slug: "aa/glm",
  timestamp: end,
  ...extra,
});

const recording = (
  scenario: string,
  at: string,
  model = "glm",
  wire = "responses",
) => ({
  provider: "fireworks",
  request_body: { input: "prompt" },
  request_model: model,
  scenario,
  timestamp: at,
  wire,
});

const glm = () => new Set(["fireworks/responses/glm"]);

test("a red cell drops only the recordings its own scenario could have made", () => {
  const rows = [
    row(
      "agent-native-compaction",
      "stirrup-agent",
      true,
      "2026-09-29T00:00:20Z",
    ),
    row("non-agent-one-shot", "stirrup", false, "2026-09-29T00:00:20Z", {
      provider_dispatched: "unknown",
    }),
  ];
  const kept = keptRecordings(
    rows,
    [
      recording("agent-summarize", "2026-09-29T00:00:15Z"),
      recording("one-shot", "2026-09-29T00:00:15Z"),
    ],
    glm,
  );
  assert.deepEqual(
    kept.map(({ scenario }) => scenario),
    ["agent-summarize"],
  );
});

test("a red cell that served a turn counts as dispatched", () => {
  const rows = [
    row("non-agent-transcript-replay", "curl", true, "2026-09-29T00:00:20Z"),
    row("non-agent-transcript-replay", "curl", false, "2026-09-29T00:00:20Z", {
      provider_dispatched: false,
      serving_deployment_answered: true,
    }),
  ];
  const kept = keptRecordings(
    rows,
    [recording("transcript-replay-turn2", "2026-09-29T00:00:15Z")],
    glm,
  );
  assert.deepEqual(kept, []);
});

test("a recording needs a green cell's window for its own model", () => {
  const rows = [
    row("non-agent-one-shot", "curl", true, "2026-09-29T00:00:20Z"),
    row("non-agent-one-shot", "curl", false, "2026-09-29T00:00:20Z", {
      provider_dispatched: false,
    }),
  ];
  const kept = keptRecordings(
    rows,
    [
      recording("one-shot", "2026-09-29T00:00:15Z"),
      recording("one-shot", "2026-09-29T00:00:15Z", "grok"),
      recording("one-shot", "2026-09-29T00:00:30Z"),
    ],
    glm,
  );
  assert.deepEqual(
    kept.map(({ request_model, timestamp }) => [request_model, timestamp]),
    [["glm", "2026-09-29T00:00:15Z"]],
  );
});

test("a red cell that may have dispatched but resolves to no model refuses the fold", () => {
  const rows = [
    row("non-agent-one-shot", "curl", true, "2026-09-29T00:00:20Z"),
    {
      ...row("non-agent-one-shot", "curl", false, "2026-09-29T00:00:20Z", {
        provider_dispatched: true,
      }),
      cell_id: "non-agent-one-shot::curl::chat-completions::aa/new::strict",
      slug: "aa/new",
    },
  ];
  const known = (candidate: { slug: string }) =>
    candidate.slug === "aa/glm"
      ? new Set(["fireworks/responses/glm"])
      : new Set<string>();
  assert.throws(
    () =>
      keptRecordings(
        rows,
        [recording("one-shot", "2026-09-29T00:00:15Z")],
        known,
      ),
    /red cell non-agent-one-shot::curl::chat-completions::aa\/new::strict .* resolves to no upstream model/u,
  );
});

test("a red cell protects only the provider wire its route reaches", () => {
  const rows = [
    row("non-agent-one-shot", "curl", true, "2026-09-29T00:00:20Z", {
      protocol: "chat-completions",
      slug: "aa/chat",
    }),
    row("non-agent-one-shot", "curl", false, "2026-09-29T00:00:20Z", {
      provider_dispatched: true,
      slug: "aa/responses",
    }),
  ];
  const targets = (candidate: { slug: string }) =>
    new Set([
      candidate.slug === "aa/chat"
        ? "fireworks/chat-completions/glm"
        : "fireworks/responses/glm",
    ]);
  const kept = keptRecordings(
    rows,
    [
      recording("one-shot", "2026-09-29T00:00:15Z", "glm", "chat-completions"),
      recording("one-shot", "2026-09-29T00:00:15Z", "glm", "responses"),
    ],
    targets,
  );
  // The red cell reaches glm only on Responses, so it cannot have made the
  // Chat recording; the Responses one could be its, and is not kept.
  assert.deepEqual(
    kept.map(({ wire }) => wire),
    ["chat-completions"],
  );
});

test("a run manifest without gateway_variant is refused rather than folded as the default target", () => {
  assert.equal(
    manifestGatewayVariant({ gateway_variant: "gateway" }),
    "gateway",
  );
  assert.throws(
    () => manifestGatewayVariant({ target_surface: "gateway" }),
    /run manifest has no gateway_variant/u,
  );
  assert.throws(
    () => manifestGatewayVariant({ gateway_variant: null }),
    /run manifest has no gateway_variant/u,
  );
  assert.throws(() => manifestGatewayVariant({ gateway_variant: "surface" }));
});

test("a fold names exactly one of a scope or a cell list, as the record run did", () => {
  const base = ["--run", "r", "--recordings", "x.jsonl"];
  assert.equal(
    foldOptions([...base, "--cells", "cells.txt"])?.get("--cells"),
    "cells.txt",
  );
  assert.equal(
    foldOptions([...base, "--scope", "agent-tool"])?.get("--scope"),
    "agent-tool",
  );
  assert.equal(foldOptions(base), undefined);
  assert.equal(
    foldOptions([...base, "--scope", "agent-tool", "--cells", "cells.txt"]),
    undefined,
  );
  assert.equal(
    foldOptions([...base, "--cells", "a", "--cells", "b"]),
    undefined,
  );
  assert.equal(foldOptions([...base, "--cells"]), undefined);
});
