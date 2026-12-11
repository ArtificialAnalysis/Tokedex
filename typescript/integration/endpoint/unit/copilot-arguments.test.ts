import assert from "node:assert/strict";
import { test } from "vitest";

import { copilotArguments } from "../clients/copilot.ts";
import { clientEnvironment } from "../clients/environment.ts";
import { buildMatrix, PHASED_COMPACTION_SCENARIO } from "../matrix/cells.ts";
import { COPILOT_SHELL_TOOL } from "../config/client-tools.ts";

test("a Copilot compaction cell keeps Copilot's shell tool, by its tool name", () => {
  // The pinned Copilot advertises its shell tool as bash; `shell` is only
  // its permission kind, and naming it here hides every tool.
  assert.equal(COPILOT_SHELL_TOOL, "bash");
  const compaction = copilotArguments({
    workspace: "/workspace",
    reasoningEffort: undefined,
    compaction: true,
  });
  assert.deepEqual(
    compaction.filter((argument) => argument.startsWith("--available-tools")),
    [`--available-tools=${COPILOT_SHELL_TOOL}`],
  );
  const toolTurn = copilotArguments({
    workspace: "/workspace",
    reasoningEffort: undefined,
    compaction: false,
  });
  assert.equal(
    toolTurn.some((argument) => argument.startsWith("--available-tools")),
    false,
  );
});

test("ordinary and phased Copilot compaction retain the same output-token budget", async () => {
  const context = {
    apiKey: "synthetic-unused-key",
    baseUrl: "http://127.0.0.1:1",
    contextWindow: 16_000,
    requestHeaders: {},
    codexBin: "unused",
    claudeBin: "unused",
    copilotBin: "unused",
    stirrupPython: "unused",
    temporaryRoot: "/unused",
  };
  for (const contract of ["ordinary", "mocked-phased"] as const) {
    const cells = await buildMatrix({ contract });
    const compaction = cells.find(
      (cell) =>
        cell.client === "copilot-cli" &&
        cell.protocol === "chat-completions" &&
        cell.slug === "google/gemini-3.8-flash" &&
        cell.fidelity === "strict" &&
        cell.scenario ===
          (contract === "ordinary"
            ? "agent-native-compaction"
            : PHASED_COMPACTION_SCENARIO),
    )!;
    assert.equal(
      clientEnvironment(context, compaction, "/unused")
        .COPILOT_PROVIDER_MAX_OUTPUT_TOKENS,
      "512",
      contract,
    );
    const replay = { ...context, mockReplayDiagnostics: true };
    const responses = { ...compaction, protocol: "responses" as const };
    const replayEnvironment = clientEnvironment(replay, responses, "/unused");
    assert.equal(
      replayEnvironment.COPILOT_BACKGROUND_COMPACTION_THRESHOLD,
      "0.8",
    );
    assert.equal(
      replayEnvironment.COPILOT_BUFFER_EXHAUSTION_THRESHOLD,
      replayEnvironment.COPILOT_BACKGROUND_COMPACTION_THRESHOLD,
    );
    assert.equal(
      clientEnvironment(context, responses, "/unused")
        .COPILOT_BUFFER_EXHAUSTION_THRESHOLD,
      undefined,
    );
    assert.equal(
      clientEnvironment(replay, compaction, "/unused")
        .COPILOT_BUFFER_EXHAUSTION_THRESHOLD,
      undefined,
    );
    const tool = cells.find(
      (cell) =>
        cell.client === "copilot-cli" && cell.scenario === "agent-tool-turn",
    )!;
    const live = clientEnvironment(
      {
        ...context,
        modelSettings: {
          efforts: [],
          adaptiveThinking: false,
          reasoningSummary: "none",
          subAgents: false,
        },
      },
      tool,
      "/unused",
    );
    assert.equal(live.CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined);
    assert.equal(live.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, undefined);
    assert.equal(
      clientEnvironment(context, compaction, "/unused")
        .CLAUDE_AUTOCOMPACT_PCT_OVERRIDE,
      "1",
    );
    assert.equal(
      clientEnvironment(context, compaction, "/unused")
        .CLAUDE_CODE_MAX_CONTEXT_TOKENS,
      "16000",
    );
    assert.equal(
      clientEnvironment(context, tool, "/unused")
        .COPILOT_PROVIDER_MAX_OUTPUT_TOKENS,
      "4096",
      contract,
    );
  }
});
