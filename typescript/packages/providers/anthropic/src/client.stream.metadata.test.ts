import { describe, test } from "vitest";
import assert from "node:assert/strict";

import {
  ProviderError,
  type ChatDelta,
  type ChatRequest,
} from "@tokedex/core";
import { fidelityDecision } from "@tokedex/core/ir";

import { anthropic } from "./client.js";

// Tests for the STREAM-path metadata-lane RE-KEY in the anthropic
// provider client — the streaming mirror of client.metadata.test.ts:80-97
// (Mechanism A, Option B). The codec chunk-extractor emits the streamed
// lane under its FIXED provider-native 'anthropic' key (it has no namespace). The
// CLIENT owns the route→namespace mapping, exactly as the non-stream path does via
// `extractProviderMetadata(raw, opts.metadataNamespace)`:
//   • ns configured 'anthropic'  → keep 'anthropic';
//   • ns configured 'synthetic' → RE-KEY the bag to 'synthetic';
//   • ns undefined               → STRIP (the lane is opt-in).
// `anthropicStream` threads `opts.metadataNamespace` + re-keys; the undefined-ns
// case is a guard that pins the strip.

function sseResponse(records: ReadonlyArray<string>): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const r of records) controller.enqueue(encoder.encode(`${r}\n\n`));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}
function streamingFetch(records: ReadonlyArray<string>): {
  fetch: typeof fetch;
} {
  const f: typeof fetch = async () => sseResponse(records);
  return { fetch: f };
}

const REQUEST: ChatRequest = {
  model: "claude-haiku-4-5",
  messages: [{ role: "user", content: "hi" }],
};

// A stream terminating via a stop SEQUENCE: the message_delta carries the real
// `stop_sequence` ('END') + the raw `stop_reason` ('stop_sequence').
const STOP_SEQUENCE_STREAM: ReadonlyArray<string> = [
  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg","type":"message","role":"assistant","model":"claude-haiku-4-5","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":8,"output_tokens":0}}}',
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}',
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"stop_sequence","stop_sequence":"END"},"usage":{"output_tokens":2}}',
  'event: message_stop\ndata: {"type":"message_stop"}',
];

async function collect(it: AsyncIterable<ChatDelta>): Promise<ChatDelta[]> {
  const out: ChatDelta[] = [];
  for await (const d of it) out.push(d);
  return out;
}
function laneOf(
  deltas: ReadonlyArray<ChatDelta>,
): ChatDelta["providerMetadata"] {
  return deltas.find((d) => d.providerMetadata !== undefined)?.providerMetadata;
}

describe("anthropic client stream: metadata-lane re-key", () => {
  for (const metadataNamespace of [undefined, 'synthetic']) {
    test(`retains one complete terminal snapshot with metadata ${metadataNamespace === undefined ? 'disabled' : 'enabled'}`, async () => {
      const { fetch } = streamingFetch(STOP_SEQUENCE_STREAM);
      const provider = anthropic({ apiKey: 'synthetic-key', maxOutputTokens: 4096, fetch, ...(metadataNamespace === undefined ? {} : { metadataNamespace }) });
      const deltas = await collect(provider.stream(REQUEST, { signal: new AbortController().signal }));
      assert.equal(deltas[0]?.text, 'partial', 'text progress remains visible before the terminal snapshot');
      const terminals = deltas.filter((delta) => delta.finishReason !== undefined || delta.usage !== undefined || delta.assistant !== undefined);
      assert.equal(terminals.length, 1);
      assert.equal(terminals[0]?.finishReason, 'stop');
      assert.equal(terminals[0]?.assistant?.content, 'partial');
      assert.deepEqual(terminals[0]?.usage, { inputTokens: 8, outputTokens: 2, totalTokens: 10 });
      assert.equal(terminals[0]?.providerMetadata, undefined);
      assert.deepEqual(laneOf(deltas), metadataNamespace === undefined ? undefined : { synthetic: { stop_reason: 'stop_sequence', stop_sequence: 'END' } });
    });

    test(`missing stop never releases a terminal snapshot with metadata ${metadataNamespace === undefined ? 'disabled' : 'enabled'}`, async () => {
      const { fetch } = streamingFetch(STOP_SEQUENCE_STREAM.slice(0, -1));
      const provider = anthropic({ apiKey: 'synthetic-key', maxOutputTokens: 4096, fetch, ...(metadataNamespace === undefined ? {} : { metadataNamespace }) });
      const deltas: ChatDelta[] = [];
      await assert.rejects(async () => {
        for await (const delta of provider.stream(REQUEST, { signal: new AbortController().signal })) deltas.push(delta);
      }, (error: unknown) => error instanceof Error && 'data' in error && (error.data as { kind?: string }).kind === 'Network');
      assert.equal(deltas.some((delta) => delta.text === 'partial'), true);
      assert.equal(deltas.some((delta) => delta.finishReason !== undefined || delta.assistant !== undefined || delta.usage !== undefined), false);
    });
  }



  test("lifts the structured type from a provider stream error event", async () => {
    const { fetch } = streamingFetch([
      'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"untrusted provider prose"}}',
    ]);
    const provider = anthropic({ maxOutputTokens: 4096, apiKey: "sk-ant-test", fetch });
    const ctx = { signal: new AbortController().signal };

    await assert.rejects(
      () => collect(provider.stream(REQUEST, ctx)),
      (error) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.data.providerType, "overloaded_error");
        assert.ok(!error.message.includes("untrusted provider prose"));
        return true;
      },
    );
  });
});

describe("anthropic canonical client errors", () => {
  test("uses only router-authored detail for malformed provider structures", async () => {
    const provider = anthropic({
      apiKey: "sk-ant-test",
      maxOutputTokens: 64_000,
      fetch: async () =>
        Response.json({
          content: ["not-an-object"],
          id: "msg_malformed",
          model: "claude-haiku-4-5",
          role: "assistant",
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
    });
    const request = { model: "claude-haiku-4-5", input: "hi" } as const;
    const profile = provider.profile;
    const analysis = provider.analyzeRequest?.(request, "strict");
    if (profile === undefined || analysis === undefined)
      throw new Error("canonical provider contract is unavailable");
    await assert.rejects(
      () =>
        provider.invoke?.(
          request,
          {
            signal: new AbortController().signal,
            fidelity: fidelityDecision(profile, analysis, "strict"),
          },
        ) ?? Promise.reject(new Error("canonical invoke is unavailable")),
      (error) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(
          error.data.clientSafeDetail,
          "malformed canonical provider response shape",
        );
        return true;
      },
    );
  });
});
