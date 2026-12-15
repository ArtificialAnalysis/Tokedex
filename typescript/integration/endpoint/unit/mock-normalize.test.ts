import assert from "node:assert/strict";
import { test } from "vitest";

import { normalizeFixtureBody as normalizeFixtureBodyCore } from "../mock/normalize.ts";

function normalizeFixtureBody<T>(
  options: Omit<Parameters<typeof normalizeFixtureBodyCore>[0], "body"> & {
    body: T;
  },
): T {
  return normalizeFixtureBodyCore(options) as T;
}

function recordedBody({
  id,
  encrypted,
  inputTokens,
  outputTokens = 68,
}: {
  id: string;
  encrypted: string;
  inputTokens: number;
  outputTokens?: number;
}) {
  return {
    completed_at: 1_788_276_622,
    created_at: 1_788_276_621,
    id,
    model: "gpt-5-mini-2025-08-07",
    object: "response",
    output: [
      {
        content: [],
        encrypted_content: encrypted,
        id: `rs_${id}`,
        summary: [],
        type: "reasoning",
      },
      {
        content: [{ text: "ACK", type: "output_text" }],
        id: `msg_${id}`,
        role: "assistant",
        status: "completed",
        type: "message",
      },
    ],
    status: "completed",
    usage: {
      input_tokens: inputTokens,
      input_tokens_details: { cache_write_tokens: 3, cached_tokens: 7 },
      output_tokens: outputTokens,
      output_tokens_details: { reasoning_tokens: Math.floor(outputTokens / 2) },
      total_tokens: inputTokens + outputTokens,
    },
  };
}

const COORDINATES = {
  key: "transcript-replay-turn1",
  model: "gpt-5-mini-2025-08-07",
  provider: "openai",
  wire: "responses",
};

test("normalization is deterministic across record runs", () => {
  // Two record runs of the same exchange differ in every volatile field;
  // after normalization the fixtures must be byte-identical, or every
  // regeneration produces a noisy diff.
  const first = normalizeFixtureBody({
    ...COORDINATES,
    body: recordedBody({
      encrypted: "gAAAA-first",
      id: "resp_aaa",
      inputTokens: 17,
      outputTokens: 141,
    }),
  });
  const second = normalizeFixtureBody({
    ...COORDINATES,
    body: recordedBody({
      encrypted: "gAAAA-second",
      id: "resp_bbb",
      inputTokens: 41,
      outputTokens: 220,
    }),
  });
  assert.deepEqual(first, second);
});

test("volatile fields normalize; semantic fields survive", () => {
  const original = {
    ...recordedBody({
      encrypted: "gAAAA-blob",
      id: "resp_aaa",
      inputTokens: 17,
    }),
    // Agent CLIs mint a cache-routing hint per session; the echoed UUID is
    // volatile across record runs and key-shaped enough to trip secret
    // scanners, so it pins to a low-entropy placeholder.
    prompt_cache_key: "00000000-0000-7000-8000-000000000000",
  };
  const normalized = normalizeFixtureBody({ ...COORDINATES, body: original });
  assert.equal(normalized.prompt_cache_key, "mock-prompt-cache-key");
  assert.match(normalized.id, /^resp_mock_[0-9a-f]{16}$/u);
  assert.equal(normalized.created_at, 1_700_000_000);
  assert.equal(normalized.completed_at, 1_700_000_001);
  // Usage is zeroed on both sides: input varies by request, and the model's
  // reasoning length makes output counts differ on every record run. The
  // replay server recomputes both, and a zero in the checked-in file makes
  // that contract self-evident.
  assert.deepEqual(normalized.usage, {
    input_tokens: 0,
    input_tokens_details: { cache_write_tokens: 0, cached_tokens: 0 },
    output_tokens: 0,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 0,
  });
  // Encrypted reasoning keeps its field (stirrup requires it) with a
  // content-independent placeholder; item ids become deterministic.
  assert.equal(typeof normalized.output[0].encrypted_content, "string");
  assert.match(
    normalized.output[0].encrypted_content as string,
    /^MOCKENC:[0-9a-f]{16}0$/u,
  );
  assert.match(normalized.output[0].id, /^rs_mock_[0-9a-f]{16}_0$/u);
  assert.match(normalized.output[1].id, /^msg_mock_[0-9a-f]{16}_1$/u);
  assert.equal(normalized.output[1].content[0].text, "ACK");
  assert.equal(normalized.status, "completed");
  // The input body is never mutated.
  assert.equal(original.id, "resp_aaa");
  assert.equal(original.output[0].encrypted_content, "gAAAA-blob");
});

test("the chat wire normalizes its own volatile fields", () => {
  const normalized = normalizeFixtureBody({
    body: {
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            content: null,
            role: "assistant",
            tool_calls: [
              {
                function: { name: "shell" },
                id: "call_live123",
                type: "function",
              },
            ],
          },
        },
      ],
      created: 1_788_000_000,
      id: "chatcmpl-live",
      model: "gpt-4o-mini",
      object: "chat.completion",
      request_id: "20261201144541live0387282c0be1",
      system_fingerprint: "fp_live",
      usage: {
        completion_tokens: 12,
        completion_tokens_details: { reasoning_tokens: 4 },
        prompt_tokens: 33,
        prompt_tokens_details: { cached_tokens: 8 },
        total_tokens: 45,
      },
    },
    key: "one-shot",
    model: "gpt-4o-mini",
    provider: "openai",
    wire: "chat-completions",
  });
  assert.match(normalized.id, /^chatcmpl_mock_[0-9a-f]{16}$/u);
  assert.equal(normalized.created, 1_700_000_000);
  assert.match(normalized.system_fingerprint, /^fp_mock_[0-9a-f]{16}$/u);
  // An echoed upstream request id is seeded like the completion id, so it is
  // stable across record runs and never carries the recorded handle.
  assert.equal(
    normalized.request_id,
    normalized.id.replace("chatcmpl_mock_", "req_mock_"),
  );
  assert.deepEqual(normalized.usage, {
    completion_tokens: 0,
    completion_tokens_details: { reasoning_tokens: 0 },
    prompt_tokens: 0,
    prompt_tokens_details: { cached_tokens: 0 },
    total_tokens: 0,
  });
  assert.match(
    normalized.choices[0].message.tool_calls[0].id,
    /^call_mock_[0-9a-f]{16}_0_0$/u,
  );
  assert.equal(normalized.choices[0].finish_reason, "tool_calls");
});

test("the anthropic and google wires normalize their volatile fields", () => {
  const messages = normalizeFixtureBody({
    body: {
      content: [
        { signature: "sig-live-blob", thinking: "...", type: "thinking" },
        { text: "ACK", type: "text" },
      ],
      id: "msg_live",
      model: "claude-haiku-4-5-20251001",
      role: "assistant",
      stop_reason: "end_turn",
      type: "message",
      usage: { input_tokens: 9, output_tokens: 4 },
    },
    key: "one-shot",
    model: "claude-haiku-4-5-20251001",
    provider: "anthropic",
    wire: "messages",
  });
  assert.match(messages.id, /^msg_mock_[0-9a-f]{16}$/u);
  assert.deepEqual(messages.usage, { input_tokens: 0, output_tokens: 0 });
  assert.match(
    messages.content[0].signature as string,
    /^MOCKENC:[0-9a-f]{16}0$/u,
  );
  assert.equal(messages.content[1].text, "ACK");

  const google = normalizeFixtureBody({
    body: {
      candidates: [
        {
          content: {
            parts: [{ text: "ACK", thoughtSignature: "goog-live-sig" }],
            role: "model",
          },
          finishReason: "STOP",
        },
      ],
      modelVersion: "gemini-2.5-flash",
      responseId: "live-response-id",
      usageMetadata: {
        candidatesTokenCount: 4,
        promptTokenCount: 9,
        promptTokensDetails: [{ modality: "TEXT", tokenCount: 9 }],
        totalTokenCount: 13,
      },
    },
    key: "one-shot",
    model: "gemini-2.5-flash",
    provider: "google",
    wire: "generate-content",
  });
  assert.match(google.responseId, /^resp_mock_[0-9a-f]{16}$/u);
  assert.equal(google.usageMetadata.promptTokenCount, 0);
  assert.equal(google.usageMetadata.candidatesTokenCount, 0);
  assert.equal(google.usageMetadata.totalTokenCount, 0);
  assert.equal(google.usageMetadata.promptTokensDetails[0].tokenCount, 0);
  assert.match(
    google.candidates[0].content.parts[0].thoughtSignature,
    /^MOCKENC:[0-9a-f]{16}0$/u,
  );
  assert.equal(google.modelVersion, "gemini-2.5-flash");
});

test("a redacted thinking block keeps its place with a placeholder for its data", () => {
  const messages = normalizeFixtureBody({
    body: {
      content: [
        { data: "recorded-provider-ciphertext", type: "redacted_thinking" },
        { text: "ACK", type: "text" },
      ],
      id: "msg_live",
      model: "fixture-model",
      role: "assistant",
      stop_reason: "end_turn",
      type: "message",
      usage: { input_tokens: 9, output_tokens: 4 },
    },
    key: "one-shot",
    model: "fixture-model",
    provider: "anthropic",
    wire: "messages",
  });
  assert.equal(messages.content[0].type, "redacted_thinking");
  assert.match(messages.content[0].data as string, /^MOCKENC:[0-9a-f]{16}0$/u);
  assert.equal(messages.content[1].text, "ACK");
});

test("an unknown wire fails closed rather than churning", () => {
  assert.throws(
    () =>
      normalizeFixtureBody({
        ...COORDINATES,
        body: {},
        wire: "embeddings",
      }),
    /no fixture normalizer for wire embeddings/u,
  );
});

test("a custom tool call's ids normalize; its input survives", () => {
  const input =
    'text(await tools.exec_command({cmd:"printf AA_MATRIX_TOOL_731"}));';
  const normalized = normalizeFixtureBody({
    ...COORDINATES,
    key: "agent-tool",
    body: {
      ...recordedBody({
        encrypted: "gAAAA-blob",
        id: "resp_ccc",
        inputTokens: 9,
      }),
      output: [
        {
          call_id: "call_live_123",
          id: "ctc_live_123",
          input,
          name: "exec",
          namespace: "functions",
          status: "completed",
          type: "custom_tool_call",
        },
      ],
    },
  });
  const [call] = normalized.output as unknown as Record<string, unknown>[];
  assert.match(String(call?.id), /^ctc_mock_[0-9a-f]{16}_0$/u);
  assert.match(String(call?.call_id), /^call_mock_[0-9a-f]{16}_0$/u);
  assert.equal(call?.input, input);
});
