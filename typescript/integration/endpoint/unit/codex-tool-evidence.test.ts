import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import { executeCodex } from "../clients/codex.ts";
import { MatrixError } from "../errors.ts";
import { buildMatrix } from "../matrix/cells.ts";
import { codexAgentEvidence } from "../scenarios/agent-events.ts";

const answer = {
  type: "item.completed",
  item: { type: "agent_message", text: "AA_MATRIX_TOOL_731; 97 is prime" },
};
const command = (exit: number) => ({
  type: "item.completed",
  item: {
    type: "command_execution",
    exit_code: exit,
    aggregated_output: "AA_MATRIX_TOOL_731",
  },
});

const markerCommand = "/bin/bash -lc 'printf AA_MATRIX_TOOL_731'";
const emptyCommand = (exit: number, command = markerCommand, output = "") => ({
  type: "item.completed",
  item: {
    type: "command_execution",
    command,
    exit_code: exit,
    aggregated_output: output,
    status: "completed",
  },
});
const observedEvents = (slug: string, text: string, introduction?: string) => [
  { type: "thread.started", thread_id: "fixture-thread" },
  {
    type: "item.completed",
    item: {
      type: "error",
      message: `Model metadata for \`${slug}\` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.`,
    },
  },
  { type: "turn.started" },
  ...(introduction === undefined
    ? []
    : [
        {
          type: "item.completed",
          item: { type: "agent_message", text: introduction },
        },
      ]),
  {
    type: "item.started",
    item: {
      type: "command_execution",
      command: markerCommand,
      aggregated_output: "",
      exit_code: null,
      status: "in_progress",
    },
  },
  emptyCommand(0),
  { type: "item.completed", item: { type: "agent_message", text } },
  { type: "turn.completed", usage: { input_tokens: 17486, output_tokens: 12 } },
];

for (const [name, events, accepted] of [
  ["successful native tool", [command(0), answer], true],
  [
    "observed Anthropic empty stdout event",
    observedEvents(
      "aa/anthropic",
      "AA_MATRIX_TOOL_731\n\n97 is prime.",
      "I'll run that command for you.",
    ),
    true,
  ],
  [
    "failed exact marker command with empty stdout",
    [emptyCommand(1), answer],
    false,
  ],
  [
    "unrelated successful command with empty stdout",
    [emptyCommand(0, "/bin/bash -lc 'true'"), answer],
    false,
  ],
  [
    "marker mentioned without being printed",
    [
      emptyCommand(0, "/bin/bash -lc 'true # printf AA_MATRIX_TOOL_731'"),
      answer,
    ],
    false,
  ],
  [
    "exact marker command with contradictory stdout",
    [emptyCommand(0, markerCommand, "wrong output"), answer],
    false,
  ],
  [
    "exact marker command without an output field",
    [
      {
        type: "item.completed",
        item: {
          type: "command_execution",
          command: markerCommand,
          exit_code: 0,
          status: "completed",
        },
      },
      answer,
    ],
    false,
  ],
  [
    "empty stdout without a command",
    [
      {
        type: "item.completed",
        item: {
          type: "command_execution",
          exit_code: 0,
          aggregated_output: "",
        },
      },
      answer,
    ],
    false,
  ],
  [
    "marker command without a completed exit status",
    [
      {
        type: "item.completed",
        item: {
          type: "command_execution",
          command: markerCommand,
          aggregated_output: "",
        },
      },
      answer,
    ],
    false,
  ],
  [
    "started marker command without completion",
    [
      {
        type: "item.started",
        item: {
          type: "command_execution",
          command: markerCommand,
          exit_code: 0,
          aggregated_output: "",
        },
      },
      answer,
    ],
    false,
  ],
  [
    "answer before the successful marker command",
    [answer, emptyCommand(0)],
    false,
  ],
  [
    "two completed marker commands",
    [emptyCommand(0), emptyCommand(0), answer],
    false,
  ],
  [
    "failed native tool despite a matching final answer",
    [command(1), answer],
    false,
  ],
  ["final answer without a native tool", [answer], false],
  [
    "failed command after successful tool",
    [command(0), command(1), answer],
    false,
  ],
] as const) {
  test(`Codex cell ${accepted ? "accepts" : "refuses"} ${name}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-tool-evidence-"));
    const cli = join(root, "codex");
    try {
      await writeFile(
        cli,
        `#!${process.execPath}\nconsole.log(${JSON.stringify(events.map((event) => JSON.stringify(event)).join("\n"))});\n`,
        { mode: 0o700 },
      );
      const cell = (await buildMatrix()).find(
        (cell) =>
          cell.client === "codex-cli" &&
          cell.scenario === "agent-tool-turn" &&
          cell.static_limitation === undefined,
      );
      assert.ok(cell, "matrix has a runnable Codex tool-turn cell");
      const run = () =>
        executeCodex(
          cell,
          {
            apiKey: "placeholder",
            baseUrl: "http://127.0.0.1",
            contextWindow: 4096,
            requestHeaders: {},
            temporaryRoot: root,
            codexBin: cli,
            claudeBin: "unused",
            copilotBin: "unused",
            stirrupPython: "unused",
          },
          root,
          root,
        );
      if (accepted) {
        assert.equal((await run()).assertions.tool_evidence, "native_item");
      } else {
        const evidence = codexAgentEvidence([...events]);
        assert.ok(!evidence.toolObserved || !evidence.finalAnswerObserved);
        await assert.rejects(run, (error: unknown) => {
          assert.ok(error instanceof MatrixError);
          assert.match(
            error.message,
            /Codex did not complete the required tool turn/u,
          );
          assert.ok(error.details.clientOutput);
          const report = JSON.parse(error.details.clientOutput);
          assert.deepEqual(report.completed, {
            tool_turn: evidence.toolObserved,
            final_answer: evidence.finalAnswerObserved,
          });
          return true;
        });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
