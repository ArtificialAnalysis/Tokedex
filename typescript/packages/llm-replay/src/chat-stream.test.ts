import assert from "node:assert/strict";
import { test } from "vitest";

import { reassembleStream } from "./reassemble.js";
import { synthesizeStream } from "./sse.js";

const COMPLETION = {
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 1_700_000_000,
  model: "gpt-5-mini",
  system_fingerprint: "fp_1",
  choices: [
    {
      index: 0,
      message: {
        role: "assistant",
        content: null,
        refusal: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "finish", arguments: '{"reason":"done"}' },
          },
        ],
      },
      finish_reason: "tool_calls",
      logprobs: null,
    },
  ],
  usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
};

test("a synthesized Chat Completions stream folds back to its completion", () => {
  const stream = synthesizeStream("chat-completions", COMPLETION);
  assert.ok(stream.endsWith("data: [DONE]\n\n"));
  assert.deepEqual(reassembleStream("chat-completions", stream), COMPLETION);
});

test("text content streams as deltas and folds with a stop finish", () => {
  const body = {
    id: "chatcmpl-2",
    object: "chat.completion",
    created: 1,
    model: "m",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: "AA_MATRIX", refusal: null },
        finish_reason: "stop",
        logprobs: null,
      },
    ],
  };
  const stream = synthesizeStream("chat-completions", body);
  assert.ok(stream.includes('"content":"AA_MATRIX"'));
  assert.deepEqual(reassembleStream("chat-completions", stream), body);
});

test("a provider stream with split content and tool arguments folds", () => {
  const chunks = [
    { id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] },
    { id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content: "AA" }, finish_reason: null }] },
    { id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content: "_731" }, finish_reason: null }] },
    { id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_9", type: "function", function: { name: "lookup", arguments: "" } }] }, finish_reason: null }] },
    { id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"a"' } }] }, finish_reason: null }] },
    { id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ":1}" } }] }, finish_reason: null }] },
    { id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    { id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
  ];
  const text = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
  assert.deepEqual(reassembleStream("chat-completions", text), {
    id: "c",
    object: "chat.completion",
    created: 1,
    model: "m",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: "AA_731",
          refusal: null,
          tool_calls: [{ id: "call_9", type: "function", function: { name: "lookup", arguments: '{"a":1}' } }],
        },
        finish_reason: "tool_calls",
        logprobs: null,
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
  assert.throws(() => reassembleStream("chat-completions", "data: [DONE]\n\n"), /without any chat completion chunk/);
});

test("a served Chat Completions tool call is retargeted to the advertised tool", async () => {
  const { rewriteToolCall } = await import("./template.js");
  const body = structuredClone(COMPLETION) as Record<string, unknown>;
  rewriteToolCall("chat-completions", body, "bash", { command: "printf hi" });
  const calls = (body.choices as Array<{ message: { tool_calls: Array<{ function: { name: string; arguments: string } }> } }>)[0]!.message.tool_calls;
  assert.deepEqual(calls[0]!.function, { name: "bash", arguments: '{"command":"printf hi"}' });
});

test("native thinking and text parts survive recording and replay in order", () => {
  const parts = [
    {
      type: "thinking",
      thinking: [{ type: "text", text: "fixture" }],
      closed: true,
    },
    { type: "text", text: "READY" },
  ];
  const chunks = ["", ...parts.map((part) => [part]), ""].map(
    (content) =>
      "data: " +
      JSON.stringify({
        id: "test",
        model: "test",
        created: 1,
        choices: [{ index: 0, delta: { content } }],
      }),
  );
  const body = reassembleStream(
    "chat-completions",
    [
      ...chunks,
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      "data: [DONE]",
      "",
    ].join("\n\n"),
  );
  assert.deepEqual(body.choices, [
    {
      index: 0,
      message: { role: "assistant", content: parts, refusal: null },
      finish_reason: "stop",
      logprobs: null,
    },
  ]);
  assert.deepEqual(
    reassembleStream(
      "chat-completions",
      synthesizeStream("chat-completions", body),
    ).choices,
    body.choices,
  );
});

test("a mixed Chat stream keeps literal custom input separate from function arguments", () => {
  const reply = structuredClone(COMPLETION);
  const custom = { id: "patch-call", type: "custom", custom: { name: "patch", input: " \n+𐐷" } };
  const choice = reply.choices[0]!;
  const mixed = { ...reply, choices: [{ ...choice, message: {
    ...choice.message, tool_calls: [...choice.message.tool_calls, custom],
  } }] };
  const stream = synthesizeStream("chat-completions", mixed);
  assert.deepEqual(reassembleStream("chat-completions", stream), mixed);
});
