import { expect, test } from "vitest";

import { normalizeFixtureBody } from "./normalize.js";
import { reassembleStream } from "./reassemble.js";
import { synthesizeStream } from "./sse.js";

function normalize(wire: string, body: unknown) {
  return normalizeFixtureBody({
    wire,
    body,
    key: "turn",
    provider: "host",
    model: "model",
  });
}

const masked = expect.stringMatching(/^MOCKENC:[0-9a-f]{17}$/u);

for (const mode of ["buffered", "streamed"]) {
  test(`${mode} reasoning keeps absent and empty fields distinct from opaque state`, () => {
    function record(wire: string, body: Record<string, unknown>) {
      return normalize(
        wire,
        mode === "buffered"
          ? body
          : reassembleStream(wire, synthesizeStream(wire, body)),
      );
    }

    const thinking = { type: "thinking", thinking: "visible" };
    const redacted = { type: "redacted_thinking" };
    const content = [
      thinking,
      { ...thinking, signature: "" },
      { ...thinking, signature: "opaque" },
      redacted,
      { ...redacted, data: "" },
      { ...redacted, data: "opaque" },
    ];
    expect(record("messages", { content }).content).toStrictEqual([
      thinking,
      { ...thinking, signature: "" },
      { ...thinking, signature: masked },
      redacted,
      { ...redacted, data: "" },
      { ...redacted, data: masked },
    ]);

    const reasoning = { type: "reasoning" };
    const output = [
      reasoning,
      { ...reasoning, encrypted_content: "" },
      { ...reasoning, encrypted_content: "opaque" },
    ];
    expect(
      record("responses", { output, status: "completed" }).output,
    ).toStrictEqual([
      reasoning,
      { ...reasoning, encrypted_content: "" },
      { ...reasoning, encrypted_content: masked },
    ]);

    const parts = [
      { text: "visible" },
      { thoughtSignature: "" },
      { thoughtSignature: "opaque" },
    ];
    expect(
      record("generate-content", {
        candidates: [{ content: { parts, role: "model" } }],
      }).candidates,
    ).toStrictEqual([
      {
        content: {
          parts: [
            { text: "visible" },
            { thoughtSignature: "" },
            { thoughtSignature: masked },
          ],
          role: "model",
        },
      },
    ]);
  });
}

test("signature deltas preserve an empty string and never stringify a missing field", () => {
  for (const signature of [undefined, "", "opaque"]) {
    const stream = [
      { type: "message_start", message: {} },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "signature_delta", signature },
      },
    ]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join("");
    const expected =
      signature === undefined ? {} : { signature: signature ? masked : "" };
    expect(
      normalize("messages", reassembleStream("messages", stream)).content,
    ).toStrictEqual([{ type: "thinking", ...expected }]);
  }
});

test("Chat masks only opaque reasoning details, even without a tool call", () => {
  const text = { type: "reasoning.text", text: "visible" };
  const encrypted = { type: "reasoning.encrypted" };
  const reasoning_details = [
    text,
    { ...text, signature: "" },
    { ...text, signature: "opaque" },
    encrypted,
    { ...encrypted, data: "" },
    { ...encrypted, data: "opaque" },
  ];
  const body = { choices: [{ message: { reasoning_details } }] };
  expect(normalize("chat-completions", body)).toStrictEqual({
    choices: [
      {
        message: {
          reasoning_details: [
            text,
            { ...text, signature: "" },
            { ...text, signature: masked },
            encrypted,
            { ...encrypted, data: "" },
            { ...encrypted, data: masked },
          ],
        },
      },
    ],
  });
});
