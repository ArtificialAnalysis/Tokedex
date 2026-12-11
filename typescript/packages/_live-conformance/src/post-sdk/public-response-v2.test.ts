import assert from "node:assert/strict";
import { test } from "vitest";
import { POST_SDK_OFFLINE_GATEWAY_CELLS_V2 } from "./cohort-v2.js";
import { assertBuiltDockerPublicWireV2 } from "./built-docker-gateway-v2.js";
import {
  nativeResponseForGatewayCellV2,
} from "./gateway-cell-fixtures-v2.js";
import { assertPublicGatewayResponseV2 } from "./public-response-v2.js";

const mappedGatewayPredicates = [
  assertBuiltDockerPublicWireV2,
] as const;

function eachMappedGatewayPredicate(
  cell: (typeof POST_SDK_OFFLINE_GATEWAY_CELLS_V2)[number],
  wire: string,
  expectation: "accept" | "reject",
): void {
  for (const predicate of mappedGatewayPredicates) {
    if (expectation === "accept") assert.doesNotThrow(() => predicate(cell, wire));
    else assert.throws(() => predicate(cell, wire));
  }
}

type OfflineGatewayCell = (typeof POST_SDK_OFFLINE_GATEWAY_CELLS_V2)[number];
// A cell's public wire is its client dialect's, which a translated Group does not share with its provider.
const publicDialect = (cell: OfflineGatewayCell) => "clientDialectId" in cell ? cell.clientDialectId : cell.providerDialectId;
const byProtocol = (protocol: ReturnType<typeof publicDialect>, stream = false) =>
  POST_SDK_OFFLINE_GATEWAY_CELLS_V2.find((cell) => publicDialect(cell) === protocol && cell.stream === stream)!;

test("public response validator rejects nonempty buffered text that differs from the test fixture", async () => {
  for (const cell of POST_SDK_OFFLINE_GATEWAY_CELLS_V2.filter((cell) => !cell.stream && !("clientDialectId" in cell))) {
    const wire = await nativeResponseForGatewayCellV2(cell).text();
    assert.doesNotThrow(() => assertPublicGatewayResponseV2(cell, wire, "offline"));
    assert.throws(() => assertPublicGatewayResponseV2(cell, wire.replace("offline", "wrong"), "offline"));
  }
});

test("mapped Docker response predicates reject lookalikes and incomplete public wires", () => {
  const buffered = byProtocol("openai.chat-completions");
  const streamed = byProtocol("openai.chat-completions", true);
  const wrongNativeEnvelope = JSON.stringify({
    stop_reason: "end_turn",
    content: [{ type: "text", text: "offline" }],
    usage: { input_tokens: 1, output_tokens: 1 },
  });
  eachMappedGatewayPredicate(buffered, JSON.stringify({ error: "offline" }), "reject");
  eachMappedGatewayPredicate(buffered, wrongNativeEnvelope, "reject");
  eachMappedGatewayPredicate(streamed, 'data: {"error":"offline"}', "reject");
  eachMappedGatewayPredicate(streamed, 'data: {"choices":[{"delta":{"content":"offline"}}]}', "reject");
});

test("public response validator accepts cross-dialect Messages output and rejects its native Responses wire", async () => {
  const crossCells = POST_SDK_OFFLINE_GATEWAY_CELLS_V2.filter((cell) => "clientDialectId" in cell && cell.clientDialectId === "anthropic.messages");
  assert.equal(crossCells.length, 2);
  for (const cell of crossCells) {
    const publicWire = cell.stream
      ? 'event: message_start\ndata: {"message":{"usage":{"input_tokens":1,"output_tokens":0}}}\n\nevent: content_block_delta\ndata: {"delta":{"type":"text_delta","text":"offline"}}\n\nevent: message_delta\ndata: {"delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\nevent: message_stop\ndata: {}'
      : JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: "offline" }], usage: { input_tokens: 1, output_tokens: 1 } });
    const nativeWire = await nativeResponseForGatewayCellV2(cell).text();
    assert.doesNotThrow(() => assertPublicGatewayResponseV2(cell, publicWire));
    eachMappedGatewayPredicate(cell, publicWire, "accept");
    assert.throws(() => assertPublicGatewayResponseV2(cell, nativeWire));
    eachMappedGatewayPredicate(cell, nativeWire, "reject");
  }
});

test("cross-dialect public response validator rejects an explicit error event before or after valid milestones", () => {
  const streamed = POST_SDK_OFFLINE_GATEWAY_CELLS_V2.find((cell) => "clientDialectId" in cell && cell.clientDialectId === "anthropic.messages" && cell.stream);
  if (streamed === undefined) throw new Error("missing reviewed cross-dialect streaming cell");
  const successful = [
    'event: message_start\ndata: {"message":{"usage":{"input_tokens":1,"output_tokens":0}}}',
    'event: content_block_delta\ndata: {"delta":{"type":"text_delta","text":"offline"}}',
    'event: message_delta\ndata: {"delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}',
    'event: message_stop\ndata: {}',
  ].join("\n\n");
  assert.doesNotThrow(() => assertPublicGatewayResponseV2(streamed, successful));
  const error = 'event: error\ndata: {"type":"error"}';
  assert.throws(() => assertPublicGatewayResponseV2(streamed, successful.replace('event: message_stop', `${error}\n\nevent: message_stop`)));
  assert.throws(() => assertPublicGatewayResponseV2(streamed, `${successful}\n\n${error}`));
  const nativeDone = `${successful}\n\ndata: [DONE]`;
  assert.throws(() => assertPublicGatewayResponseV2(streamed, nativeDone));
  eachMappedGatewayPredicate(streamed, nativeDone, "reject");
  const literalDoneText = successful.replace('"offline"', '"[DONE]"');
  assert.doesNotThrow(() => assertPublicGatewayResponseV2(streamed, literalDoneText));
  eachMappedGatewayPredicate(streamed, literalDoneText, "accept");
});

test("public response validator rejects empty usage and incoherent terminals", () => {
  const chat = byProtocol("openai.chat-completions");
  assert.throws(() => assertPublicGatewayResponseV2(chat, JSON.stringify({ choices: [{ message: { content: "text" }, finish_reason: "stop" }], usage: {} })));
  assert.throws(() => assertPublicGatewayResponseV2(chat, JSON.stringify({ choices: [{ message: { content: "text" } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })));

  const chatStream = byProtocol("openai.chat-completions", true);
  assert.throws(() => assertPublicGatewayResponseV2(chatStream, [
    'data: {"choices":[{"delta":{"content":"text"}}]}',
    'data: {"choices":[{"delta":{},"finish_reason":null}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}',
    "data: [DONE]",
  ].join("\n\n")));

  const anthropicStream = byProtocol("anthropic.messages", true);
  assert.throws(() => assertPublicGatewayResponseV2(anthropicStream, [
    'event: message_start\ndata: {"message":{"usage":{"input_tokens":1,"output_tokens":0}}}',
    'event: content_block_delta\ndata: {"delta":{"type":"text_delta","text":"text"}}',
    'event: message_delta\ndata: {"delta":{},"usage":{"output_tokens":1}}',
    "event: message_stop\ndata: {}",
  ].join("\n\n")));
});

test("public response validator rejects malformed usage and non-success terminals for every protocol shape", () => {
  const cases: readonly Readonly<{ cell: (typeof POST_SDK_OFFLINE_GATEWAY_CELLS_V2)[number]; wire: string }>[] = [
    { cell: byProtocol("openai.chat-completions"), wire: JSON.stringify({ choices: [{ message: { content: "text" }, finish_reason: "length" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) },
    { cell: byProtocol("openai.responses"), wire: JSON.stringify({ status: "incomplete", output: [{ type: "message", content: [{ type: "output_text", text: "text" }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }) },
    { cell: byProtocol("anthropic.messages"), wire: JSON.stringify({ stop_reason: "max_tokens", content: [{ type: "text", text: "text" }], usage: { input_tokens: 1, output_tokens: 1 } }) },
    { cell: byProtocol("google.generate-content"), wire: JSON.stringify({ candidates: [{ finishReason: "SAFETY", content: { parts: [{ text: "text" }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } }) },
    { cell: byProtocol("openai.chat-completions", true), wire: 'data: {"choices":[{"delta":{"content":"text"}}]}\n\ndata: {"choices":[{"finish_reason":"length"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\ndata: [DONE]' },
    { cell: byProtocol("openai.responses", true), wire: 'event: response.output_text.delta\ndata: {"delta":"text"}\n\nevent: response.completed\ndata: {"response":{"status":"incomplete","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}' },
    { cell: byProtocol("anthropic.messages", true), wire: 'event: message_start\ndata: {"message":{"usage":{"input_tokens":1,"output_tokens":0}}}\n\nevent: content_block_delta\ndata: {"delta":{"type":"text_delta","text":"text"}}\n\nevent: message_delta\ndata: {"delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":1}}\n\nevent: message_stop\ndata: {}' },
    { cell: byProtocol("google.generate-content", true), wire: 'data: {"candidates":[{"finishReason":"SAFETY","content":{"parts":[{"text":"text"}]}}],"usageMetadata":{"promptTokenCount":1,"candidatesTokenCount":1,"totalTokenCount":2}}' },
  ];
  for (const entry of cases) assert.throws(() => assertPublicGatewayResponseV2(entry.cell, entry.wire));
});

test("public response validator accepts visible output after reasoning or thought blocks", () => {
  const responses = byProtocol("openai.responses");
  assert.doesNotThrow(() => assertPublicGatewayResponseV2(responses, JSON.stringify({
    status: "completed",
    output: [{ type: "reasoning", summary: [] }, { type: "message", content: [{ type: "output_text", text: "visible" }] }],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  })));

  const anthropic = byProtocol("anthropic.messages");
  assert.doesNotThrow(() => assertPublicGatewayResponseV2(anthropic, JSON.stringify({
    stop_reason: "end_turn",
    content: [{ type: "thinking", thinking: "private" }, { type: "text", text: "visible" }],
    usage: { input_tokens: 1, output_tokens: 1 },
  })));

  const google = byProtocol("google.generate-content");
  assert.doesNotThrow(() => assertPublicGatewayResponseV2(google, JSON.stringify({
    candidates: [{ finishReason: "STOP", content: { parts: [{ thought: true, text: "private" }, { text: "visible" }] } }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
  })));
  assert.doesNotThrow(() => assertPublicGatewayResponseV2(google, JSON.stringify({
    candidates: [{ finishReason: "STOP", content: { parts: [{ text: "visible" }] } }],
    usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, thoughtsTokenCount: 1, totalTokenCount: 4 },
  })));
  assert.throws(() => assertPublicGatewayResponseV2(google, JSON.stringify({
    candidates: [{ finishReason: "STOP", content: { parts: [{ text: "visible" }] } }],
    usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, thoughtsTokenCount: 1, totalTokenCount: 3 },
  })));

  const googleStream = byProtocol("google.generate-content", true);
  assert.doesNotThrow(() => assertPublicGatewayResponseV2(googleStream, 'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"private"},{"text":"visible"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":1,"candidatesTokenCount":1,"totalTokenCount":2}}'));
  assert.doesNotThrow(() => assertPublicGatewayResponseV2(googleStream, 'data: {"candidates":[{"content":{"parts":[{"text":"visible"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":2,"candidatesTokenCount":1,"thoughtsTokenCount":1,"totalTokenCount":4}}'));
});
