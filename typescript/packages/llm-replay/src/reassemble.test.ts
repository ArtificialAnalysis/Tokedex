import assert from "node:assert/strict";
import { test } from "vitest";

import { asArray, isRecord } from "./json.js";
import type { JsonRecord } from "./json.js";
import { reassembleStream } from "./reassemble.js";

function sse(events: readonly unknown[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

function expectRecord(value: unknown): JsonRecord {
  if (!isRecord(value)) assert.fail("expected a JSON object");
  return value;
}

test("responses streams reassemble to the terminal response object", () => {
  const terminal = {
    id: "resp_stream",
    model: "gpt-5-mini-2025-08-07",
    output: [
      {
        content: [{ text: "AA_MATRIX_TOOL_731", type: "output_text" }],
        id: "msg_1",
        type: "message",
      },
    ],
    status: "completed",
    usage: { input_tokens: 9, output_tokens: 4, total_tokens: 13 },
  };
  const transcript = `${sse([
    {
      response: { id: "resp_stream", output: [], status: "in_progress" },
      type: "response.created",
    },
    { delta: "AA_", item_id: "msg_1", type: "response.output_text.delta" },
    { response: terminal, type: "response.completed" },
  ])}data: [DONE]\n\n`;
  assert.deepEqual(reassembleStream("responses", transcript), terminal);
  assert.throws(
    () =>
      reassembleStream(
        "responses",
        sse([{ delta: "x", type: "response.output_text.delta" }]),
      ),
    /without a response\.completed/u,
  );
});

test("anthropic streams fold blocks, signatures, and tool JSON", () => {
  const transcript = [
    `event: message_start\ndata: ${JSON.stringify({
      message: {
        content: [],
        id: "msg_stream",
        model: "claude-opus-5",
        role: "assistant",
        stop_reason: null,
        stop_sequence: null,
        type: "message",
        usage: { input_tokens: 7, output_tokens: 0 },
      },
      type: "message_start",
    })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ content_block: { signature: "", thinking: "", type: "thinking" }, index: 0, type: "content_block_start" })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ delta: { thinking: "reason", type: "thinking_delta" }, index: 0, type: "content_block_delta" })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ delta: { signature: "sig_ab", type: "signature_delta" }, index: 0, type: "content_block_delta" })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ index: 0, type: "content_block_stop" })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ content_block: { id: "toolu_1", input: {}, name: "Bash", type: "tool_use" }, index: 1, type: "content_block_start" })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ delta: { partial_json: '{"command":', type: "input_json_delta" }, index: 1, type: "content_block_delta" })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ delta: { partial_json: '"printf AA_MATRIX_TOOL_731"}', type: "input_json_delta" }, index: 1, type: "content_block_delta" })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ index: 1, type: "content_block_stop" })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ delta: { stop_reason: "tool_use", stop_sequence: null }, type: "message_delta", usage: { output_tokens: 21 } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ].join("");
  const folded = reassembleStream("messages", transcript);
  assert.equal(folded.id, "msg_stream");
  assert.equal(folded.stop_reason, "tool_use");
  assert.deepEqual(folded.usage, { input_tokens: 7, output_tokens: 21 });
  const content = asArray(folded.content);
  assert.deepEqual(content[0], {
    signature: "sig_ab",
    thinking: "reason",
    type: "thinking",
  });
  assert.deepEqual(content[1], {
    id: "toolu_1",
    input: { command: "printf AA_MATRIX_TOOL_731" },
    name: "Bash",
    type: "tool_use",
  });
});

test("google streams concatenate text parts and keep the final metadata", () => {
  const transcript = sse([
    {
      candidates: [
        { content: { parts: [{ text: "AA_MATRIX" }], role: "model" } },
      ],
      modelVersion: "gemini-2.5-flash",
    },
    {
      candidates: [
        {
          content: {
            parts: [{ text: "_TOOL_731" }, { text: "done", thought: true }],
            role: "model",
          },
          finishReason: "STOP",
        },
      ],
      usageMetadata: {
        candidatesTokenCount: 5,
        promptTokenCount: 9,
        totalTokenCount: 14,
      },
    },
  ]);
  const folded = reassembleStream("generate-content", transcript);
  const candidate = expectRecord(asArray(folded.candidates)[0]);
  const parts = asArray(expectRecord(candidate.content).parts);
  assert.equal(expectRecord(parts[0]).text, "AA_MATRIX_TOOL_731");
  assert.deepEqual(parts[1], { text: "done", thought: true });
  assert.equal(candidate.finishReason, "STOP");
  assert.equal(expectRecord(folded.usageMetadata).totalTokenCount, 14);
  assert.equal(folded.modelVersion, "gemini-2.5-flash");
  assert.throws(
    () => reassembleStream("generate-content", ""),
    /without any candidates/u,
  );
  assert.throws(
    () => reassembleStream("unknown-wire", ""),
    /no stream reassembler/u,
  );
});
