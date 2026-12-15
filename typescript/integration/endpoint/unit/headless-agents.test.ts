import assert from "node:assert/strict";
import { test } from "vitest";

import {
  clineSteps,
  deepseekSteps,
  grokSteps,
  headlessAgentEvidence,
  kimiSteps,
  mirrorSteps,
  opencodeSteps,
  piSteps,
  vibeSteps,
  type AgentStep,
} from "../clients/headless-agent-evidence.ts";
import { TOOL_MARKER } from "../config/markers.ts";
import { buildMatrix, CODING_AGENT_FIX_CELLS } from "../matrix/cells.ts";
import { HEADLESS_AGENT_CLIENTS } from "../matrix/dimensions.ts";

const ANSWER = `${TOOL_MARKER}: 97 is prime.`;
const lines = (...events: unknown[]) =>
  events.map((event) => JSON.stringify(event)).join("\n");

// Each client's own output for one tool turn, trimmed to the events the
// evidence reads, in the shapes the pinned clients print (clients/pins.json).
const OUTPUTS: Record<string, [(output: string) => AgentStep[], string]> = {
  opencode: [
    opencodeSteps,
    lines(
      { type: "step_start", part: { type: "step-start" } },
      {
        type: "tool_use",
        part: {
          type: "tool",
          tool: "shell",
          state: { status: "completed", output: TOOL_MARKER },
        },
      },
      { type: "text", part: { type: "text", text: ANSWER } },
    ),
  ],
  pi: [
    piSteps,
    lines(
      {
        type: "message_end",
        message: { role: "user", content: [{ type: "text", text: "prompt" }] },
      },
      {
        type: "tool_execution_end",
        toolName: "bash",
        result: { content: [{ type: "text", text: TOOL_MARKER }] },
        isError: false,
      },
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: ANSWER }],
        },
      },
    ),
  ],
  "grok-build": [
    grokSteps,
    lines(
      {
        type: "tool_call",
        subtype: "started",
        tool_call: { shellToolCall: { args: { command: "printf" } } },
      },
      {
        type: "tool_call",
        subtype: "completed",
        tool_call: {
          shellToolCall: { result: { success: { stdout: TOOL_MARKER } } },
        },
      },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: ANSWER }] },
      },
      { type: "result", subtype: "success", result: ANSWER },
    ),
  ],
  "kimi-code": [
    kimiSteps,
    lines(
      { role: "meta", type: "system.version", version: "2.9.1" },
      { role: "assistant", tool_calls: [{ id: "call" }] },
      { role: "tool", tool_call_id: "call", content: TOOL_MARKER },
      { role: "assistant", content: ANSWER },
    ),
  ],
  "mistral-vibe": [
    vibeSteps,
    JSON.stringify(
      [
        { type: "message", role: "user", content: [{ text: "prompt" }] },
        {
          type: "effect",
          state: {
            status: "completed",
            output: { stdout: TOOL_MARKER },
            outputText: TOOL_MARKER,
          },
        },
        { type: "message", role: "assistant", content: [{ text: ANSWER }] },
      ],
      null,
      2,
    ),
  ],
  "deepseek-harness": [
    deepseekSteps,
    lines(
      { type: "tool_call", tool: "bash" },
      { type: "tool_result", status: "completed", result: TOOL_MARKER },
      { type: "text", text: ANSWER },
      { type: "final", text: ANSWER },
    ),
  ],
  mirror: [
    mirrorSteps,
    lines(
      { jsonrpc: "2.0", id: 2, result: { sessionId: "session" } },
      ...[
        {
          sessionUpdate: "tool_call",
          toolCallId: "call",
          rawInput: { command: `printf ${TOOL_MARKER}` },
        },
        // Mirror's own task entry carries no input and is no tool run.
        { sessionUpdate: "tool_call", toolCallId: "task:1000" },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "call",
          status: "completed",
          content: [
            {
              type: "content",
              content: { type: "text", text: `${TOOL_MARKER}\n[Completed]` },
            },
          ],
        },
        {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `${TOOL_MARKER}: 97 ` },
        },
        {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "is prime." },
        },
      ].map((update) => ({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "session", update },
      })),
      { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } },
    ),
  ],
  cline: [
    clineSteps,
    lines(
      {
        type: "agent_event",
        event: {
          type: "content_end",
          contentType: "tool",
          toolName: "run_commands",
          output: [{ query: "printf", result: TOOL_MARKER, success: true }],
        },
      },
      {
        type: "agent_event",
        event: {
          type: "content_end",
          contentType: "tool",
          toolName: "submit_and_exit",
          output: `Submission recorded (verified): ${TOOL_MARKER}`,
        },
      },
      {
        type: "run_result",
        finishReason: "completed",
        text: `Submission recorded (verified): ${TOOL_MARKER}`,
      },
    ),
  ],
};

test("each headless agent's output shows its tool run and the answer after it", () => {
  assert.deepEqual(
    Object.keys(OUTPUTS).sort(),
    [...HEADLESS_AGENT_CLIENTS].sort(),
  );
  for (const [client, [steps, output]] of Object.entries(OUTPUTS)) {
    const evidence = headlessAgentEvidence(
      steps(output),
      client === "cline" ? (answer) => answer.includes(TOOL_MARKER) : undefined,
    );
    assert.deepEqual(
      evidence,
      { toolObserved: true, finalAnswerObserved: true },
      client,
    );
  }
});

test("Grok Build can read the live receipt directly and answer with it", () => {
  const receipt = "784562319";
  const check = (result: object) =>
    headlessAgentEvidence(
      grokSteps(
        lines(
          {
            type: "tool_call",
            subtype: "completed",
            tool_call: { readToolCall: { result } },
          },
          { type: "result", result: `${receipt}. 97 is prime.` },
        ),
      ),
      undefined,
      "live",
      receipt,
    );
  assert.deepEqual(
    check({
      success: { content: `${receipt}\n`, totalLines: 1, path: "result.txt" },
    }),
    { toolObserved: true, finalAnswerObserved: true },
  );
  const missed = { toolObserved: false, finalAnswerObserved: false };
  assert.deepEqual(
    check({ success: { path: `file ${receipt} copy` } }),
    missed,
  );
  assert.deepEqual(check({ failure: { content: receipt } }), missed);
});

test("Cline's answer may be a text turn before its finish tool", () => {
  const ended = (event: object) => ({
    type: "agent_event",
    event: { type: "content_end", ...event },
  });
  assert.deepEqual(
    headlessAgentEvidence(
      clineSteps(
        lines(
          ended({
            contentType: "tool",
            toolName: "run_commands",
            output: [{ query: "printf", result: TOOL_MARKER, success: true }],
          }),
          ended({ contentType: "text", text: ANSWER }),
          ended({
            contentType: "tool",
            toolName: "submit_and_exit",
            output: "Submission recorded: the task is complete.",
          }),
        ),
      ),
    ),
    { toolObserved: true, finalAnswerObserved: true },
  );
});

test("a second tool run, a failed one or an answer before the tool is not a tool turn", () => {
  const ran: AgentStep = { kind: "tool", ok: true, output: TOOL_MARKER };
  const answered: AgentStep = { kind: "answer", text: ANSWER };
  assert.deepEqual(headlessAgentEvidence([ran, ran, answered]), {
    toolObserved: false,
    finalAnswerObserved: true,
  });
  assert.equal(
    headlessAgentEvidence([
      { kind: "tool", ok: false, output: "" },
      ran,
      answered,
    ]).toolObserved,
    false,
  );
  assert.deepEqual(headlessAgentEvidence([answered, ran]), {
    toolObserved: true,
    finalAnswerObserved: false,
  });
  // A plain agent's answer must also state that 97 is prime.
  assert.equal(
    headlessAgentEvidence([ran, { kind: "answer", text: TOOL_MARKER }])
      .finalAnswerObserved,
    false,
  );
});

test("a real model's run may repeat its tool call or recover from a failed one", () => {
  const ran: AgentStep = { kind: "tool", ok: true, output: TOOL_MARKER };
  const failed: AgentStep = { kind: "tool", ok: false, output: "" };
  const answered: AgentStep = { kind: "answer", text: ANSWER };
  const live = (steps: readonly AgentStep[]) =>
    headlessAgentEvidence(steps, undefined, "live");
  const complete = { toolObserved: true, finalAnswerObserved: true };
  assert.deepEqual(live([ran, ran, answered]), complete);
  assert.deepEqual(live([failed, ran, answered]), complete);
  assert.equal(live([failed, answered]).toolObserved, false);
  assert.equal(live([ran]).finalAnswerObserved, false);
});

test("each headless agent runs one tool turn per API its setup speaks", async () => {
  // A coding-agent fix cell is an extra turn on the route its fix serves.
  const cells = (await buildMatrix()).filter(
    (cell) =>
      (HEADLESS_AGENT_CLIENTS as readonly string[]).includes(cell.client) &&
      cell.static_limitation === undefined &&
      !CODING_AGENT_FIX_CELLS.includes(cell.id),
  );
  assert.deepEqual(cells.map((cell) => cell.id).sort(), [
    "agent-tool-turn::cline::chat-completions::deepseek/deepseek-v4-flash::strict",
    "agent-tool-turn::deepseek-harness::chat-completions::deepseek/deepseek-v4-flash::strict",
    "agent-tool-turn::deepseek-harness::responses::openai/gpt-6-luna::strict",
    "agent-tool-turn::grok-build::chat-completions::deepseek/deepseek-v4-flash::strict",
    "agent-tool-turn::grok-build::responses::openai/gpt-6-luna::strict",
    "agent-tool-turn::kimi-code::messages::anthropic/claude-haiku-5.5::strict",
    "agent-tool-turn::kimi-code::responses::openai/gpt-6-luna::strict",
    "agent-tool-turn::mirror::chat-completions::deepseek/deepseek-v4-flash::strict",
    "agent-tool-turn::mirror::responses::openai/gpt-6-luna::strict",
    "agent-tool-turn::mistral-vibe::responses::openai/gpt-6-luna::strict",
    "agent-tool-turn::opencode::chat-completions::deepseek/deepseek-v4-flash::strict",
    "agent-tool-turn::opencode::responses::openai/gpt-6-luna::strict",
    "agent-tool-turn::pi::chat-completions::deepseek/deepseek-v4-flash::strict",
    "agent-tool-turn::pi::responses::openai/gpt-6-luna::strict",
  ]);
});

test("only the answer after inline reasoning can prove a live tool result", () => {
  const receipt = "782691305";
  const inspect = (text: string, cline = false) =>
    headlessAgentEvidence(
      [
        { kind: "tool", ok: true, output: receipt },
        { kind: "answer", text },
      ],
      cline ? (value) => value.includes(receipt) : undefined,
      "live",
      receipt,
    ).finalAnswerObserved;
  for (const cline of [false, true]) {
    const correct = `${receipt}. 97 is prime.`;
    assert.equal(
      inspect(`<reasoning>${correct}</reasoning>Wrong.`, cline),
      false,
    );
    assert.equal(inspect(`<reasoning>${correct}`, cline), false);
    assert.equal(
      inspect(
        `<reasoning>Checking</reasoning>${receipt}. 97 is not prime.`,
        cline,
      ),
      false,
    );
    assert.equal(
      inspect(`<reasoning>97 is prime.</reasoning>${receipt}`, cline),
      false,
    );
    assert.equal(inspect(`0${correct}`, cline), false);
    assert.equal(
      inspect(`<reasoning>Checking</reasoning>\n${correct}`, cline),
      true,
    );
  }
});

test("a live shell readback proves the same fresh number in its output and answer", () => {
  const receipt = "1469852703";
  const check = (output: string, text: string) =>
    headlessAgentEvidence(
      [
        { kind: "tool", ok: true, output },
        { kind: "answer", text },
      ],
      undefined,
      "live",
      receipt,
    );
  assert.equal(
    check(receipt, receipt + ". 97 is prime.").finalAnswerObserved,
    true,
  );
  assert.equal(
    check("a different result", receipt + ". 97 is prime.").toolObserved,
    false,
  );
  assert.equal(
    check(receipt, "0" + receipt + ". 97 is prime.").finalAnswerObserved,
    false,
  );
  assert.equal(
    check(receipt, receipt + ". 97 is not prime.").finalAnswerObserved,
    false,
  );
});
