import assert from "node:assert/strict";
import { test } from "vitest";
import { toolResultUuids } from "../run/agent-tool-result.ts";

const uuid = "7827ae9b-964d-4ac6-a80b-fb7d75b3a011";
const stdout = "Wall time: 0.014 seconds\n" + uuid + "\n";
const text = { type: "text", text: stdout };

test("Kimi Code returns its UUID on a new line in a Messages tool result text block", () => {
  const result = { type: "tool_result", tool_use_id: "shell", content: [text] };
  const messages = [
    {
      role: "assistant",
      content: [{ type: "tool_use", name: "Bash", id: "shell" }],
    },
    { role: "user", content: [result] },
  ];
  assert.deepEqual(toolResultUuids("messages", { messages }), [uuid]);
  assert.deepEqual(
    toolResultUuids("messages", {
      messages: [
        { role: "user", content: [text, { ...result, is_error: true }] },
        { role: "assistant", content: [result] },
        {
          role: "user",
          content: [
            {
              ...result,
              tool_use_id: uuid,
              content: [{ type: "image", data: uuid }],
            },
          ],
        },
      ],
    }),
    [],
  );
});

test("Chat and Responses read multiline tool output without scanning a prompt or tool arguments", () => {
  const messages = [
    { role: "user", content: stdout },
    { role: "assistant", content: [text] },
    { role: "tool", content: stdout },
    { role: "tool", content: "prefix" + uuid },
  ];
  assert.deepEqual(toolResultUuids("chat", { messages }), [uuid]);
  for (const type of ["function_call_output", "custom_tool_call_output"]) {
    const input = [
      { type: "function_call", arguments: stdout },
      { type, status: "incomplete", output: stdout },
      { type, call_id: uuid, output: "" },
      { type, output: [{ type: "input_text", text: stdout }] },
    ];
    assert.deepEqual(toolResultUuids("responses", { input }), [uuid]);
  }
});

test("Grok Build wraps its successful Shell output in one JSON string on Chat only", () => {
  const output = `exit: 0\n${uuid}\n`;
  const content = JSON.stringify(output);
  const result = { role: "tool", tool_call_id: "shell", content };
  assert.deepEqual(toolResultUuids("chat", { messages: [result] }), [uuid]);
  assert.deepEqual(
    toolResultUuids("responses", {
      input: [{ type: "function_call_output", call_id: "shell", output }],
    }),
    [uuid],
  );
  assert.deepEqual(
    toolResultUuids("chat", {
      messages: [
        { role: "user", content },
        { role: "assistant", content },
        { ...result, content: JSON.stringify(`exit: 1\n${uuid}\n`) },
        { ...result, content: JSON.stringify(`exit: 0\nprefix${uuid}\n`) },
        { ...result, content: content.slice(0, -1) },
        { ...result, content: JSON.stringify(content) },
      ],
    }),
    [],
  );
});
