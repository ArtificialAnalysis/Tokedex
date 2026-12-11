import { buildMatrix, PHASED_COMPACTION_SCENARIO } from "../matrix/cells.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectCopilotCheckpoint,
  executeCopilot,
} from "../clients/copilot.ts";
import assert from "node:assert/strict";
import { test } from "vitest";

import { copilotCompactionContract } from "../scenarios/copilot-compaction.ts";
import { toolPrompt } from "../scenarios/prompts.ts";
import {
  completedCopilotCompaction,
  type JsonValue,
} from "../scenarios/agent-events.ts";

const completed: JsonValue = {
  type: "session.compaction_complete",
  data: { success: true },
};
const continuation: JsonValue[] = [
  { type: "user.message", data: { content: toolPrompt() } },
  { type: "tool.execution_start" },
  {
    type: "tool.execution_complete",
    data: { success: true, result: "AA_MATRIX_TOOL_731" },
  },
  {
    type: "assistant.message",
    data: { content: "AA_MATRIX_TOOL_731; 97 is prime" },
  },
];

test("native completion requires the pinned success event", () => {
  for (const event of [
    { type: "session.compaction_start" },
    { type: "session.compacted" },
    { type: "session.compaction_complete", data: { success: false } },
    { type: "session.compaction_complete" },
  ]) {
    assert.equal(completedCopilotCompaction([event]), false);
  }
  assert.equal(completedCopilotCompaction([completed]), true);
});

test("native continuation follows successful compaction with one tool and its final answer", () => {
  assert.deepEqual(copilotCompactionContract([completed], continuation), {
    compaction_completed_successfully: true,
    post_compaction_continuation: true,
    tool_observed: true,
    post_tool_final_answer: true,
  });
});

test("a completion after the answer cannot satisfy the preceding compaction phase", () => {
  assert.throws(
    () => copilotCompactionContract([], [...continuation, completed]),
    /continuation contract failed/u,
  );
});

test("the phased contract rejects missing continuation, extra tools and renewed compaction", () => {
  const invalid: JsonValue[][] = [
    continuation.slice(1),
    continuation.slice(0, -1),
    [
      ...continuation,
      { type: "tool.execution_complete", data: { success: false } },
    ],
    [...continuation, { type: "session.compaction_start" }],
  ];
  for (const events of invalid) {
    assert.throws(
      () => copilotCompactionContract([completed], events),
      (error: unknown) => {
        assert.ok(error instanceof Error && "details" in error);
        assert.deepEqual(error.details, {
          classification: "client_execution_failure",
        });
        return true;
      },
    );
  }
  assert.throws(
    () =>
      copilotCompactionContract([completed, continuation[1]!], continuation),
    /continuation contract failed/u,
  );
});

test("the phased cell refuses ordinary execution before starting a native client", async () => {
  const cell = (await buildMatrix({ contract: "mocked-phased" })).find(
    (candidate) => candidate.scenario === PHASED_COMPACTION_SCENARIO,
  )!;
  await assert.rejects(
    executeCopilot(
      cell,
      {
        apiKey: "synthetic-unused-key",
        baseUrl: "http://127.0.0.1:1",
        contextWindow: 16_000,
        requestHeaders: {},
        codexBin: "must-not-start",
        claudeBin: "must-not-start",
        copilotBin: "must-not-start",
        stirrupPython: "must-not-start",
        temporaryRoot: "/unused",
        mockReplayDiagnostics: false,
      },
      "/unused",
      "/unused",
    ),
    /phased compaction requires verified mocked replay/u,
  );
});

test("a saved Copilot checkpoint must be applied in the session being verified", async () => {
  const directory = await mkdtemp(join(tmpdir(), "copilot-journal-"));
  const path = join(directory, "events.jsonl");
  const events: JsonValue[] = [{ type: "session.compaction_start" }];
  const applied = {
    type: "session.compaction_complete",
    data: { success: true, outcome: "applied" },
  };
  try {
    const incomplete = [
      { type: "session.compaction_summarized" },
      {
        type: "session.compaction_complete",
        data: { success: false, outcome: "cancelled" },
      },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n");
    await writeFile(path, incomplete);
    await collectCopilotCheckpoint(events, path);
    assert.equal(completedCopilotCompaction(events), false);
    await writeFile(path, incomplete + "\n" + JSON.stringify(applied));
    await collectCopilotCheckpoint(events, path);
    await collectCopilotCheckpoint(events, path);
    assert.deepEqual(events, [{ type: "session.compaction_start" }, applied]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
