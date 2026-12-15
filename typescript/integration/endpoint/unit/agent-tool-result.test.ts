import assert from "node:assert/strict";
import { test } from "vitest";
import { searchEvidence } from "../run/agent-search.ts";
import { toolResults, toolCalls } from "../run/agent-tool-result.ts";

function toolResultUuids(...args: Parameters<typeof toolResults>) {
  return toolResults(...args).flatMap((r) => r.uuids);
}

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

test("Cline's command results count only decoded successful output on Chat and Responses", () => {
  const run = { query: "python3 proof.py", result: stdout, success: true };
  for (const api of ["chat", "responses"]) {
    const extract = (output: string) =>
      toolResultUuids(
        api,
        api === "chat"
          ? { messages: [{ role: "tool", content: output }] }
          : { input: [{ type: "function_call_output", output }] },
        "cline",
      );
    assert.deepEqual(extract(JSON.stringify([run])), [uuid]);
    assert.deepEqual(extract(JSON.stringify([{ ...run, result: uuid }])), [
      uuid,
    ]);
    for (const output of [
      JSON.stringify([{ ...run, query: uuid, result: "done" }]),
      JSON.stringify([{ ...run, result: uuid, success: false }]),
      JSON.stringify([{ result: uuid }]),
      JSON.stringify([{ ...run, result: { path: uuid } }]),
      JSON.stringify([run, { ...run, success: false }]),
      JSON.stringify({ query: uuid }),
      uuid,
      "[malformed " + uuid,
    ])
      assert.deepEqual(extract(output), []);
  }
});

test("Chat custom calls match tool results for buffered and streamed free-form input", () => {
  const custom = {
    id: "edit",
    type: "custom",
    custom: { name: "patch", input: "plain text" },
  };
  const [edit, run] = toolResults("chat", {
    messages: ["edit", "run"].map((tool_call_id) => ({
      role: "tool",
      tool_call_id,
      content: uuid,
    })),
  });
  const message = { tool_calls: [custom] };
  const buffered = JSON.stringify({
    choices: [{ message, finish_reason: "tool_calls" }],
  });
  assert.deepEqual(searchEvidence(buffered, {}).calls, {
    keys: [edit.key],
    malformed: 0,
  });
  const streamed = [
    [
      { index: 0, ...custom, custom: { name: "patch" } },
      {
        index: 1,
        id: "run",
        type: "function",
        function: { name: "shell", arguments: "{" },
      },
    ],
    [{ index: 0, custom: { input: "plain " } }],
    [{ index: 1, function: { arguments: "}" } }],
    [{ index: 0, custom: { input: "text" } }],
  ].map((tool_calls) => ({ choices: [{ index: 0, delta: { tool_calls } }] }));
  const frames = [
    ...streamed,
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ]
    .map((frame) => "data: " + JSON.stringify(frame) + "\n\n")
    .join("");
  assert.equal(searchEvidence(frames, {}).calls, undefined);
  assert.deepEqual(searchEvidence(frames + "data: [DONE]\n\n", {}), {
    calls: { keys: [edit.key, run.key], malformed: 0 },
    searchSources: [],
  });
});

test("Chat custom calls require an explicit string input and a consistent call type", () => {
  const first = {
    index: 0,
    id: "edit",
    type: "custom",
    custom: { name: "patch" },
  };
  const calls = (...deltas: unknown[]) =>
    toolCalls(
      "chat",
      [first, ...deltas].map((call) => ({ tool_calls: [call] })),
    );
  const empty = { index: 0, custom: { input: "" } };
  assert.equal(calls(empty).keys.length, 1);
  const invalid = { keys: [], malformed: 1 };
  assert.deepEqual(calls(), invalid);
  assert.deepEqual(calls({ index: 0, custom: { input: {} } }), invalid);
  assert.deepEqual(
    calls(empty, {
      index: 0,
      type: "function",
      function: { name: "shell", arguments: "{}" },
    }),
    invalid,
  );
});

test("streamed client calls match only the corresponding output kind and complete arguments", () => {
  const first = {
    tool_calls: [
      {
        index: 0,
        id: "call",
        type: "function",
        function: { name: "shell", arguments: '{"cmd":' },
      },
    ],
  };
  const last = {
    tool_calls: [{ index: 0, function: { arguments: '"run"}' } }],
  };
  const chat = toolCalls("chat", [first, last]);
  assert.equal(chat.malformed, 0);
  const result = toolResults("chat", {
    messages: [{ role: "tool", tool_call_id: "call", content: uuid }],
  });
  assert.deepEqual(chat.keys, [result[0]?.key]);
  assert.deepEqual(toolCalls("chat", [first]), { keys: [], malformed: 1 });
  const custom = toolCalls("responses", [
    { type: "custom_tool_call", name: "exec", call_id: "call", input: "code" },
  ]);
  const output = toolResults("responses", {
    input: [{ type: "custom_tool_call_output", call_id: "call", output: uuid }],
  });
  assert.deepEqual(custom.keys, [output[0]?.key]);
  assert.notDeepEqual(chat.keys, custom.keys);
  assert.deepEqual(
    toolCalls("messages", [{ type: "server_tool_use", id: "call" }]).keys,
    [],
  );
  assert.deepEqual(
    toolCalls("responses", [
      {
        type: "function_call",
        call_id: "call",
        name: "fn",
        arguments: "{}",
        status: "incomplete",
      },
    ]),
    { keys: [], malformed: 1 },
  );
});
