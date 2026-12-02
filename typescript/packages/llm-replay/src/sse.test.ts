import assert from "node:assert/strict";
import { test } from "vitest";

import { reassembleStream } from "./reassemble.js";
import { synthesizeStream } from "./sse.js";

/**
 * Synthesis and reassembly are inverse folds over the same grammars the
 * consuming gateway's provider parsers accept, so synth -> reassemble must
 * be the identity on every fixture body shape replay serves. The consumer's
 * replay runs prove the streams against the real parsers end to end.
 */

test("responses synthesis round-trips tool-call and message bodies", () => {
  const toolBody = {
    id: "resp_mock_a",
    model: "gpt-5-mini-2025-08-07",
    object: "response",
    output: [
      { content: [], id: "rs_mock_a_0", summary: [], type: "reasoning" },
      {
        arguments: '{"cmd":"printf AA_MATRIX_TOOL_731"}',
        call_id: "call_mock_a",
        id: "fc_mock_a",
        name: "exec_command",
        status: "completed",
        type: "function_call",
      },
    ],
    status: "completed",
    usage: { input_tokens: 5, output_tokens: 9, total_tokens: 14 },
  };
  const stream = synthesizeStream("responses", toolBody);
  assert.ok(stream.endsWith("data: [DONE]\n\n"));
  assert.ok(
    stream.indexOf('"response.completed"') < stream.indexOf("[DONE]"),
    "the terminal event must precede [DONE]",
  );
  assert.deepEqual(reassembleStream("responses", stream), toolBody);

  const textBody = {
    id: "resp_mock_b",
    model: "gpt-4o-mini",
    output: [
      {
        content: [
          {
            annotations: [],
            text: "AA_MATRIX_TOOL_731 and 97 is prime.",
            type: "output_text",
          },
        ],
        id: "msg_mock_b",
        role: "assistant",
        status: "completed",
        type: "message",
      },
    ],
    status: "completed",
    usage: { input_tokens: 3, output_tokens: 8, total_tokens: 11 },
  };
  assert.deepEqual(
    reassembleStream("responses", synthesizeStream("responses", textBody)),
    textBody,
  );
});

test("responses synthesis streams a custom tool call's input", () => {
  const call = {
    call_id: "call_mock_c",
    id: "ctc_mock_c",
    input:
      'text(await tools.exec_command({cmd:"cat AA_MATRIX_PADDING_731.txt"}));',
    name: "exec",
    namespace: "functions",
    status: "completed",
    type: "custom_tool_call",
  };
  const body = {
    id: "resp_mock_c",
    model: "gpt-5.6-luna",
    output: [call],
    status: "completed",
    usage: { input_tokens: 2, output_tokens: 4, total_tokens: 6 },
  };
  const stream = synthesizeStream("responses", body);
  const events = stream
    .split("\n\n")
    .filter((frame) => frame.startsWith("data: {"))
    .map((frame) => JSON.parse(frame.slice(6)) as Record<string, unknown>);
  assert.deepEqual(
    events.map((event) => event.type),
    [
      "response.created",
      "response.output_item.added",
      "response.custom_tool_call_input.delta",
      "response.custom_tool_call_input.done",
      "response.output_item.done",
      "response.completed",
    ],
  );
  assert.equal(events[2]?.delta, call.input);
  assert.equal(events[3]?.input, call.input);
  assert.deepEqual(events[4]?.item, call);
  assert.deepEqual(reassembleStream("responses", stream), body);
});

test("anthropic synthesis round-trips thinking, text, and tool blocks", () => {
  const body = {
    content: [
      { signature: "MOCKENC:abc0", thinking: "quietly", type: "thinking" },
      { text: "running the tool", type: "text" },
      {
        id: "toolu_mock",
        input: { command: "printf AA_MATRIX_TOOL_731" },
        name: "Bash",
        type: "tool_use",
      },
    ],
    id: "msg_mock_c",
    model: "claude-haiku-4-5-20251001",
    role: "assistant",
    stop_reason: "tool_use",
    stop_sequence: null,
    type: "message",
    usage: { input_tokens: 6, output_tokens: 12 },
  };
  const stream = synthesizeStream("messages", body);
  assert.ok(stream.startsWith("event: message_start\n"));
  assert.ok(stream.trimEnd().includes("event: message_stop"));
  assert.deepEqual(reassembleStream("messages", stream), body);
});

test("google synthesis round-trips candidates with function calls", () => {
  const body = {
    candidates: [
      {
        content: {
          parts: [
            {
              functionCall: {
                args: { cmd: "printf AA_MATRIX_TOOL_731" },
                name: "exec_command",
              },
            },
          ],
          role: "model",
        },
        finishReason: "STOP",
      },
    ],
    modelVersion: "gemini-2.5-flash",
    usageMetadata: {
      candidatesTokenCount: 7,
      promptTokenCount: 4,
      totalTokenCount: 11,
    },
  };
  assert.deepEqual(
    reassembleStream(
      "generate-content",
      synthesizeStream("generate-content", body),
    ),
    body,
  );
  assert.throws(
    () => synthesizeStream("unknown-wire", {}),
    /no stream synthesizer/u,
  );
});
