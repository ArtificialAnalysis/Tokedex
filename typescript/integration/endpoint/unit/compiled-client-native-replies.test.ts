import assert from "node:assert/strict";
import { test } from "vitest";
import { createProjectedNativeReply } from "../targets/compiled-client-native-replies.ts";

test("projected OpenAI reply preserves terminal usage ordering", async () => {
  const reply = createProjectedNativeReply({
    providerDialectId: "openai.chat-completions",
    model: "gpt",
    stream: true,
    text: "ok",
  });
  const frames = (await reply.text())
    .split("\n\n")
    .filter(Boolean)
    .map((line) => line.slice(6));
  assert.equal(JSON.parse(frames[2]).choices.length, 0);
  assert.deepEqual(JSON.parse(frames[2]).usage, {
    prompt_tokens: 1,
    completion_tokens: 1,
    total_tokens: 2,
  });
  assert.equal(frames.at(-1), "[DONE]");
});
test("Google streaming text and tool fixtures contain only JSON response frames through EOF", async () => {
  for (const tool of [
    undefined,
    { id: "call-1", name: "weather", arguments: { city: "Paris" } },
  ]) {
    const reply = createProjectedNativeReply({
      providerDialectId: "google.generate-content",
      model: "gemini",
      stream: true,
      text: "ok",
      tool,
    });
    const frames = (await reply.text()).split("\n\n").filter(Boolean);
    assert.equal(frames.length, 1);
    for (const frame of frames) {
      assert.ok(frame.startsWith("data: "));
      const body = JSON.parse(frame.slice(6));
      assert.equal(body.modelVersion, "gemini");
      assert.equal(body.candidates[0].finishReason, "STOP");
      assert.deepEqual(body.usageMetadata, {
        promptTokenCount: 1,
        candidatesTokenCount: 1,
        totalTokenCount: 2,
      });
      const expectedPart =
        tool === undefined
          ? { text: "ok" }
          : {
              functionCall: {
                id: tool.id,
                name: tool.name,
                args: tool.arguments,
              },
              thoughtSignature: "opaque-google-signature",
            };
      assert.deepEqual(body.candidates[0].content.parts, [expectedPart]);
    }
  }
});
test("projected Google tool reply preserves id and thought signature", async () => {
  const reply = createProjectedNativeReply({
    providerDialectId: "google.generate-content",
    model: "gemini",
    stream: false,
    text: "unused",
    tool: { id: "call-1", name: "weather", arguments: { city: "Paris" } },
  });
  const body = await reply.json();
  const part = body.candidates[0].content.parts[0];
  assert.equal(part.functionCall.id, "call-1");
  assert.equal(part.thoughtSignature, "opaque-google-signature");
});
