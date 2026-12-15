import assert from "node:assert/strict";
import { test } from "vitest";

import {
  ordinaryToolEvidence,
  ordinaryToolResult,
  terminalAnswer,
} from "../clients/headless-agent-evidence.ts";
import { CODING_AGENTS } from "../matrix/coding-agent-pairs.ts";

const number = "167203491";
const uuid = "754dcbe9-607c-4db1-9ec3-5fcfbfc11a68";
const correct = number + ". 97 is prime.";
const wrong = "479231865. 97 is prime.";
const lines = (...events: unknown[]) =>
  events.map((event) => JSON.stringify(event)).join("\n");

// The same successful tool output followed by the supplied assistant turns,
// using each pinned client's own event format. Mirror streams one answer.
const clients: Record<
  string,
  (output: string, ...answers: string[]) => string
> = {
  "claude-code": (content, ...answers) =>
    lines(
      {
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              name: "Bash",
              id: "shell",
              input: { command: "cat result.txt" },
            },
          ],
        },
      },
      {
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "shell", content }],
        },
      },
      ...answers.map((text) => ({
        type: "assistant",
        message: { content: [{ type: "text", text }] },
      })),
    ),
  codex: (aggregated_output, ...answers) =>
    lines(
      {
        type: "item.completed",
        item: { type: "command_execution", exit_code: 0, aggregated_output },
      },
      ...answers.map((text) => ({
        type: "item.completed",
        item: { type: "agent_message", text },
      })),
      { type: "turn.completed" },
    ),
  copilot: (content, ...answers) =>
    lines(
      {
        type: "tool.execution_complete",
        data: { success: true, result: { content } },
      },
      ...answers.map((content) => ({
        type: "assistant.message",
        data: { content },
      })),
      { type: "session.idle" },
    ),
  cline: (result, ...answers) =>
    lines(
      {
        type: "agent_event",
        event: {
          type: "content_end",
          contentType: "tool",
          toolName: "run_commands",
          output: [{ success: true, result }],
        },
      },
      ...answers.map((text, i) =>
        i === answers.length - 1
          ? {
              type: "run_result",
              finishReason: "completed",
              text: "Submission recorded (verified): " + text,
            }
          : {
              type: "agent_event",
              event: { type: "content_end", contentType: "text", text },
            },
      ),
    ),
  "deepseek-harness": (result, ...answers) =>
    lines(
      { type: "tool_result", status: "completed", result },
      ...answers.map((text, i) => ({
        type: i === answers.length - 1 ? "final" : "text",
        text,
      })),
    ),
  "grok-build": (stdout, ...answers) =>
    lines(
      {
        type: "tool_call",
        subtype: "completed",
        tool_call: { shellToolCall: { result: { success: { stdout } } } },
      },
      ...answers.map((content, i) =>
        i === answers.length - 1
          ? { type: "result", result: content }
          : { type: "assistant", message: { content } },
      ),
    ),
  "kimi-code": (content, ...answers) =>
    lines(
      { role: "tool", content },
      ...answers.map((content) => ({ role: "assistant", content })),
    ),
  mirror: (text, ...answers) =>
    lines(
      ...[
        {
          sessionUpdate: "tool_call",
          toolCallId: "shell",
          rawInput: { command: "cat result.txt" },
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "shell",
          status: "completed",
          content: [{ content: { type: "text", text } }],
        },
        ...answers.map((value, i) => ({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: (i ? "\n" : "") + value },
        })),
      ].map((update) => ({ params: { update } })),
    ),
  "mistral-vibe": (outputText, ...answers) =>
    JSON.stringify([
      { type: "effect", state: { status: "completed", outputText } },
      ...answers.map((content) => ({
        type: "message",
        role: "assistant",
        content,
      })),
    ]),
  opencode: (output, ...answers) =>
    lines(
      { type: "tool_use", part: { state: { status: "completed", output } } },
      ...answers.map((text) => ({ type: "text", part: { text } })),
    ),
  pi: (text, ...answers) =>
    lines(
      {
        type: "tool_execution_end",
        result: { content: [{ type: "text", text }] },
      },
      ...answers.map((text) => ({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text }] },
      })),
    ),
};

test("all coding agents have terminal answer fixtures", () => {
  assert.deepEqual(
    Object.keys(clients).sort(),
    Object.keys(CODING_AGENTS).sort(),
  );
});

for (const [agent, transcript] of Object.entries(clients)) {
  test(
    agent +
      " verifies the last visible answer and rejects conflicting smoke receipts",
    () => {
      const accepts = (...answers: string[]) =>
        ordinaryToolEvidence(agent, transcript(number, ...answers), number)
          .finalAnswerObserved;
      assert.equal(accepts(correct), true);
      assert.equal(accepts("167,203,491. 97 is prime."), true);
      assert.equal(accepts(wrong), false);
      assert.equal(accepts(correct, wrong), false);
      assert.equal(accepts(correct + " Correction: " + wrong), false);
      assert.equal(accepts(correct + " Correction: 97 is not prime."), false);
      assert.equal(accepts("<think>" + correct + "</think>Wrong."), false);
      assert.equal(
        ordinaryToolEvidence(agent, transcript("0" + number, correct), number)
          .toolObserved,
        false,
      );
    },
  );

  test(
    agent +
      " needs the execution UUID in both a real tool result and the final answer",
    () => {
      const proof = "Proof complete: " + uuid;
      const output = transcript(uuid, proof);
      assert.equal(terminalAnswer(agent, output), proof);
      assert.equal(ordinaryToolResult(agent, output, uuid), true);
      const another = uuid.replace("754", "123");
      assert.equal(
        ordinaryToolResult(agent, transcript(another, proof), uuid),
        false,
      );
      assert.equal(
        ordinaryToolResult(agent, transcript(uuid, proof, another), uuid),
        false,
      );
      assert.equal(
        ordinaryToolResult(
          agent,
          transcript(uuid, "<reasoning>" + proof + "</reasoning>"),
          uuid,
        ),
        false,
      );
      assert.equal(ordinaryToolResult(agent, transcript(uuid), uuid), false);
    },
  );
}

test("Cline cannot promote a progress message or a submission attempt to a completed answer", () => {
  const progress = clients.cline(uuid, uuid, "final").split("\n").slice(0, -1);
  const attempt = {
    type: "agent_event",
    event: {
      type: "content_end",
      contentType: "tool",
      toolName: "submit_and_exit",
      output: "Submission recorded: " + uuid,
    },
  };
  const result = { type: "run_result", finishReason: "completed", text: uuid };
  for (const ending of [
    [],
    [{ ...result, text: "" }],
    [{ ...result, text: { text: uuid } }],
    [{ ...result, finishReason: "aborted" }],
    [{ ...result, error: "failed" }],
    [result, result],
    [result, attempt],
  ]) {
    const output = [...progress, lines(attempt, ...ending)].join("\n");
    assert.equal(terminalAnswer("cline", output), undefined);
    assert.equal(ordinaryToolResult("cline", output, uuid), false);
  }
  const valid = clients.cline(uuid, uuid);
  for (const batch of [
    [null],
    [{ success: true }],
    [{ success: true, result: [uuid] }],
    [{ success: false, result: uuid }],
    [{ success: "false", result: uuid }],
  ]) {
    const tool = JSON.parse(valid.split("\n")[0]!);
    tool.event.output.push(...batch);
    assert.equal(ordinaryToolResult("cline", lines(tool, result), uuid), false);
  }
});

test("Claude Code ignores reasoning blocks, unrelated results and nested assistant messages", () => {
  const events = clients["claude-code"](number);
  const inspect = (...extra: unknown[]) =>
    ordinaryToolEvidence(
      "claude-code",
      events + "\n" + lines(...extra),
      number,
    );
  assert.equal(
    inspect({
      type: "assistant",
      message: {
        content: [
          { type: "thinking", text: correct },
          { type: "text", text: wrong },
        ],
      },
    }).finalAnswerObserved,
    false,
  );
  assert.equal(
    inspect({
      type: "assistant",
      parent_tool_use_id: "nested",
      message: { content: correct },
    }).finalAnswerObserved,
    false,
  );
  assert.equal(
    inspect(
      { type: "assistant", message: { content: correct } },
      { type: "result", result: wrong },
    ).finalAnswerObserved,
    false,
  );
  assert.equal(
    ordinaryToolEvidence(
      "claude-code",
      events.replace('"tool_use_id":"shell"', '"tool_use_id":"other"'),
      number,
    ).toolObserved,
    false,
  );
});

test("plain Mirror output is only an answer, never proof of execution", () => {
  assert.equal(terminalAnswer("mirror", uuid + "\n"), uuid);
  assert.equal(ordinaryToolResult("mirror", uuid + "\n", uuid), false);
});

test("only a status-only Claude success can leave the preceding answer in effect", () => {
  const footer = { type: "result", is_error: false };
  const output = (...answers: string[]) =>
    clients["claude-code"](uuid, ...answers) + "\n";
  const passes = (event: unknown, ...answers: string[]) =>
    ordinaryToolResult("claude-code", output(...answers) + lines(event), uuid);
  assert.equal(passes(footer, uuid), true);
  assert.equal(passes(footer, uuid, "wrong"), false);
  assert.equal(passes(footer), false);
  for (const event of [
    { ...footer, result: "wrong" },
    { ...footer, result: "" },
    { ...footer, result: null },
    { ...footer, result: "<thinking>" + uuid + "</thinking>" },
    { ...footer, is_error: true },
    { ...footer, subtype: "error_during_execution" },
  ])
    assert.equal(passes(event, uuid), false);
});

test("failed terminal events invalidate otherwise matching client answers", () => {
  for (const [agent, failure] of Object.entries({
    "claude-code": {
      type: "result",
      subtype: "error_during_execution",
      result: uuid,
    },
    copilot: { type: "result", exitCode: 1 },
    codex: { type: "turn.failed" },
  })) {
    const stdout = clients[agent](uuid, uuid) + "\n" + lines(failure);
    assert.equal(terminalAnswer(agent, stdout), undefined);
    assert.equal(ordinaryToolResult(agent, stdout, uuid), false);
  }
});

test("Copilot metadata, nested assistant turns and reasoning never prove a UUID", () => {
  const tool = clients.copilot(uuid);
  for (const data of [
    { content: "Cannot answer.", reasoningText: uuid },
    {
      content: [
        { type: "reasoning", text: uuid },
        { type: "text", text: "No." },
      ],
    },
    { content: uuid, parentToolCallId: "child" },
    { content: "<thinking>" + uuid + "</thinking>" },
  ]) {
    const output = tool + "\n" + lines({ type: "assistant.message", data });
    assert.equal(ordinaryToolResult("copilot", output, uuid), false);
    assert.ok(!terminalAnswer("copilot", output)?.includes(uuid));
  }
});

test("Codex commentary or missing command output cannot verify a live receipt", () => {
  const onlyComment = lines({
    type: "item.completed",
    item: { type: "agent_message", phase: "commentary", text: correct },
  });
  assert.equal(terminalAnswer("codex", onlyComment), undefined);
  const empty = lines(
    {
      type: "item.completed",
      item: {
        type: "command_execution",
        command: "/bin/bash -lc 'cat result.txt'",
        exit_code: 0,
        aggregated_output: "",
      },
    },
    { type: "item.completed", item: { type: "agent_message", text: correct } },
  );
  assert.equal(
    ordinaryToolEvidence("codex", empty, number).toolObserved,
    false,
  );
});
