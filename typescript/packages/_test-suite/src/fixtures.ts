import type { ChatRequest, ChatResponse, ProviderClient } from '@tokedex/core';

// Per-suite fixture groups, plus a top-level `ContractFixtures` bundle
// that drives the single `runProviderContract(fixtures)` entry point.
// Capability-keyed: declared capability ⇒ matching fixtures group MUST
// be present (enforced at test setup — see run-provider-contract.ts).

export interface RecordedHttpResponse {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  // Either pre-serialized text (e.g. recorded raw body) or a JSON value
  // we'll stringify before serving.
  readonly body: unknown;
}

// ── Base — every provider runs this ─────────────────────────────────────
export interface BaseFixtures {
  readonly basicRequest: ChatRequest;
  // The native HTTP body shape the encoder should produce. Subset
  // match — every key here must be present + equal on the wire; the
  // client may add extra keys not pinned by the fixture.
  readonly basicNativeRequest: unknown;
  // The provider's recorded successful response body. Fed to mock fetch.
  readonly basicNativeResponse: unknown;
  // Partial expected canonical response. Suite asserts subset match —
  // every present field must equal; absent fields are not asserted.
  readonly basicExpectedResponse: Partial<ChatResponse>;
  // Wire-shape knobs for providers whose native body diverges from the
  // OpenAI/Anthropic `{ model, messages }` convention. Google, for example,
  // carries the model in the URL path (`modelInWireBody: false`) and spells
  // the history `contents` (`wireMessagesKey: 'contents'`). Both default to
  // the OpenAI/Anthropic shape so existing providers are unaffected.
  readonly modelInWireBody?: boolean;
  readonly wireMessagesKey?: string;
  // Recorded provider responses for error-classification invariants.
  readonly auth401Response: RecordedHttpResponse;
  readonly rateLimit429Response: RecordedHttpResponse;
  readonly contextOverflowResponse: RecordedHttpResponse;
  // An HTTP 400 whose body has no error type the protocol defines, with
  // context-window prose. A wire that refines 400 from prose only under a
  // typed error expects BadRequest here; wires that read raw prose omit it.
  readonly untypedBadRequestResponse?: RecordedHttpResponse;
}

// ── Vision — gated on `vision` capability ───────────────────────────────
export interface VisionFixtures {
  // ChatRequest with a `{ type: "bytes", data: Uint8Array }` image part.
  // Drives the wire-boundary base64 conversion test.
  readonly imageBytesRequest: ChatRequest;
  // Recorded response body served back for the vision request. Most
  // providers reuse their `base.basicNativeResponse` here.
  readonly imageBytesNativeResponse: unknown;
  // Regex the wire body must match to prove image bytes were base64-encoded.
  // Defaults to `/base64|data:[^"]+;base64,/` (OpenAI data: URLs / Anthropic
  // `type:'base64'` envelopes). Providers like Google whose `inlineData`
  // carries a bare base64 string under `data` supply a provider-specific
  // marker.
  readonly base64WireMarker?: RegExp;
}

// ── Streaming — gated on `streaming` capability ─────────────────────────
export interface StreamingFixtures {
  // A canonical request whose response is served via the SSE bodies
  // below. Most providers reuse their `base.basicRequest`.
  readonly basicRequest: ChatRequest;
  // Pre-serialized SSE body — provider-native event/data records.
  // Replayed verbatim by the contract suite's mock fetch.
  readonly basicStreamingSseBody: string;
  // SSE body that yields one valid delta then errors mid-stream
  // (e.g. an unparseable JSON line or a server-side error event).
  // Drives the mid-stream-error invariant.
  readonly midStreamErrorSseBody: string;
  // Optional: the exact classified error the body above must surface —
  // `subkind` plus the byte-exact client-authored `message`.
  // Mid-stream sites DROP upstream prose and emit a fixed string; every
  // port must emit the SAME string, and this is the cross-language pin
  // (the drift class the gateway-status vector exists for). When present,
  // the runner asserts the caught error's data matches exactly.
  readonly midStreamErrorExpected?: {
    readonly subkind: string;
    readonly message: string;
  };
}

// ── Tool streaming — gated on `toolCalling` + `streaming` ───────────────
export interface ToolStreamingFixtures {
  readonly basicRequest: ChatRequest;
  // SSE body for the tool-calling stream scenario: model emits
  // fragmented tool_call deltas. Drives the accumulation invariant.
  readonly toolCallStreamingSseBody: string;
  // Optional: when supplied, the runner also drives the deltas through the
  // shared `newStreamAccumulator` and asserts `snapshot().toolCalls` deep-equals
  // this (id / name / arguments / optional signature). Google supplies it to
  // pin the streaming `signatureChunk → signatureBuffer → ToolCall.signature`
  // path; other providers omit it (existing raw-delta assertion still runs).
  readonly expectedToolCalls?: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly arguments: unknown;
    readonly signature?: string;
  }>;
}

// ── Structured output — gated on `structuredOutput` capability ──────────
//
// The wire mechanics differ wildly per provider — OpenAI emits a native
// `response_format: { type: "json_schema", ... }`, while Anthropic has no
// strict-JSON mode and instead synthesizes a forced tool call, unwrapping
// the tool's `input` back into `ChatResponse.text`. The contract pins the
// shared *canonical* guarantee that `structured()` relies on: a schema'd
// request surfaces as JSON-in-text on the way back, no matter the wire
// path. The provider-specific request shape is supplied per fixture and
// subset-matched (same convention as `base.basicNativeRequest`).
export interface StructuredOutputFixtures {
  // Canonical request carrying `responseFormat.jsonSchema` (object schema).
  readonly structuredRequest: ChatRequest;
  // Native wire body the encoder should produce — subset-matched per
  // top-level key. Provider-specific:
  //   • openai / local-llm → `{ response_format: { type: "json_schema", … } }`
  //   • anthropic          → `{ tools: [ … ], tool_choice: { … } }`
  readonly structuredNativeRequest: unknown;
  // Recorded provider response carrying the structured payload (a native
  // assistant message for OpenAI; a forced `tool_use` block for Anthropic).
  readonly structuredNativeResponse: unknown;
  // Expected object after `JSON.parse(response.text)`. The cross-provider
  // invariant: structured output round-trips as JSON-in-text regardless of
  // how the provider produced it on the wire.
  readonly expectedParsed: unknown;
}

// ── Multiple system messages — gated on `multipleSystemMessages` ────────
//
// Some APIs accept only one system prompt. A provider that declares this
// capability must carry 2+ canonical SystemMessages to the wire without
// dropping or lossily merging them. The wire shape differs (OpenAI keeps
// them as separate `system` messages; Anthropic collapses them into its
// top-level `system` block array), so the expected shape is supplied per
// fixture and subset-matched per top-level key.
export interface MultipleSystemMessagesFixtures {
  // Canonical request with 2+ `{ role: 'system' }` messages.
  readonly multiSystemRequest: ChatRequest;
  // Native wire body the encoder should produce — subset-matched per
  // top-level key (openai → `{ messages: [...] }`, anthropic → `{ system: [...] }`).
  readonly multiSystemNativeRequest: unknown;
  // Recorded happy-path response so `chat()` resolves.
  readonly multiSystemNativeResponse: unknown;
}

// ── Parallel tool calls — gated on `parallelToolCalls` ──────────────────
//
// The provider must surface ALL tool calls from a single assistant turn,
// not just the first. Drives the multi-call parsing invariant on the
// non-streaming path.
export interface ParallelToolCallsFixtures {
  // Canonical request (typically reuses `base.basicRequest`; tool defs
  // aren't required since the contract only inspects the parsed response).
  readonly toolCallRequest: ChatRequest;
  // Recorded response carrying 2+ tool calls in one assistant message.
  readonly parallelToolCallsNativeResponse: unknown;
  // Expected canonical tool calls, order-preserving. `arguments` is
  // compared after the provider's native argument parsing.
  readonly expectedToolCalls: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly arguments: unknown;
  }>;
}

// ── Reasoning — gated on `reasoning` capability ─────────────────────────
//
// Reasoning surfaces asymmetrically: OpenAI exposes only a token count
// (`usage.reasoningOutputTokens`); Anthropic returns the thinking text +
// signature (`reasoning`, `reasoningSignature`). Each provider supplies
// the request-side wire shape it should emit AND the canonical fields it
// should populate; the runner asserts only the fields the fixture pins.
export interface ReasoningFixtures {
  // Canonical request carrying `reasoning` config (effort or budget).
  readonly reasoningRequest: ChatRequest;
  // Native wire body the encoder should produce — subset-matched
  // (openai → `{ reasoning_effort }`, anthropic → `{ thinking }`).
  readonly reasoningNativeRequest: unknown;
  // Recorded response carrying reasoning (token details and/or a thinking block).
  readonly reasoningNativeResponse: unknown;
  // Canonical reasoning fields the response must surface. At least one
  // must be present; the runner asserts each present field.
  readonly expectedReasoning: {
    readonly reasoning?: string;
    readonly reasoningSignature?: string;
    readonly reasoningOutputTokens?: number;
    // Total visible+reasoning output tokens. OpenAI semantics: completion/
    // output tokens INCLUDE reasoning (reasoning ⊆ output), so when both are
    // pinned the runner also asserts reasoningOutputTokens ≤ outputTokens.
    readonly outputTokens?: number;
  };
}

// ── Cache-control hints — gated on `cacheControlHints` (method-bearing) ──
//
// The provider exposes `applyCacheBreakpoints(req): ChatRequest`, a pure
// transform marking where prompt-cache breakpoints belong. The contract
// proves: (1) it's pure (input unmutated, a new request returned), and
// (2) the hints reach the wire — feeding the result through `chat()`
// yields a body containing the provider's cache markers, which the
// un-hinted request does not.
export interface CacheControlFixtures {
  // Canonical request with enough structure (system + history) to trigger
  // breakpoint placement.
  readonly cacheableRequest: ChatRequest;
  // Recorded happy-path response so `chat()` resolves.
  readonly cacheableNativeResponse: unknown;
  // Substrings that MUST appear in the wire body after
  // `applyCacheBreakpoints` and MUST be absent without it
  // (e.g. `['cache_control', 'ephemeral']`).
  readonly expectedWireMarkers: ReadonlyArray<string>;
}

// ── Tool-result images — multimodal tool output ─────────────────────────
//
// Tool frameworks return non-text output (a screenshot, a chart PNG) as a
// `role:"tool"` message. After widening `ToolMessage.content` to
// `MessageContent`, each codec encodes it differently: Anthropic emits native
// `tool_result` text+image blocks, Google sends the images as parts after the
// `functionResponse`, and the OpenAI-wire family keeps the tool message's text
// with a pinned note and relocates the images into one user message after the
// tool run. Each case pins the exact native wire body (subset-matched).
export interface ToolResultImagesCase {
  // Stable case label, shared verbatim by the exported vector so every port
  // reports the same subtest name.
  readonly name: string;
  // Canonical request carrying an array-form `tool` message (text + image
  // parts), plus the preceding assistant tool_call the codecs resolve against.
  readonly request: ChatRequest;
  // Native wire body the encoder must produce — subset-matched (recurse
  // objects key-by-key, arrays element-wise, primitives by equality), same
  // convention as `base.basicNativeRequest`. Pins the tool wire message(s) and
  // any relocated user message.
  readonly nativeRequestSubset: unknown;
}

export interface ToolResultImagesFixtures {
  readonly cases: ReadonlyArray<ToolResultImagesCase>;
  // Recorded happy-path response so `chat()` resolves for each case.
  readonly nativeResponse: unknown;
  // Regex the wire body must match to prove image bytes were base64-encoded
  // (native providers). Defaults to the OpenAI/Anthropic marker; Google
  // supplies its own `inlineData`-shaped marker.
  readonly base64WireMarker?: RegExp;
}

// ── Tool-call thought signature (Gemini) ────────────────────────────────
//
// Gemini thinking models emit an opaque base64 `thoughtSignature` per
// function-call part that must round-trip on the matching call to continue a
// verified reasoning session. The Google codec reads it (response → IR) and
// writes it back (IR → request) verbatim; the fixture proves the round-trip
// fixed point.
export interface ToolCallSignatureFixtures {
  // Request whose assistant turn carries a signed tool call — drives the WRITE
  // path (IR → wire), asserting the emitted `functionCall` regains its
  // `thoughtSignature` sibling.
  readonly request: ChatRequest;
  // Native wire body the encoder must produce — subset-matched, proving the
  // sibling `thoughtSignature`.
  readonly nativeRequestSubset: unknown;
  // Recorded response carrying a `functionCall` with a sibling `thoughtSignature`
  // — drives the READ path (wire → IR).
  readonly nativeResponse: unknown;
  // Expected canonical tool calls incl. the decoded `signature`, order-preserving.
  readonly expectedToolCalls: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly arguments: unknown;
    readonly signature?: string;
  }>;
}

// ── Video — Gemini user-content video vectors ──────────────────────────
//
// A `video` ContentPart carries a recorded clip. These fixtures pin the
// Google codec (Gemini `generateContent` accepts inline video as an
// ordinary multimodal part — `inlineData { mimeType, data(base64) }` for
// bytes/base64, `fileData { mimeType, fileUri }` for a URL — the identical
// shape `image` uses). Other reviewed hosts and unsupported targets have
// separate codec/admission tests. The suite is gated on FIXTURE PRESENCE
// (Google supplies it), not the runner's legacy capability enumeration.
export interface VideoCase {
  // Stable case label, shared verbatim by the exported vector so every port
  // reports the same subtest name.
  readonly name: string;
  // Canonical request carrying a user message with a `video` content part.
  readonly request: ChatRequest;
  // Native wire body the encoder must produce — subset-matched (same
  // convention as `base.basicNativeRequest`). Pins the `inlineData` /
  // `fileData` envelope the video part encodes to.
  readonly nativeRequestSubset: unknown;
}

export interface VideoFixtures {
  readonly cases: ReadonlyArray<VideoCase>;
  // Regex the exported vector records so the ports can prove inline video
  // bytes were base64-encoded on the wire (defaults to the OpenAI/Anthropic
  // marker; Google supplies its own `inlineData`-shaped marker). The shape here
  // is the exact one mirrored by the Python/Rust ports — note it deliberately carries NO
  // `nativeResponse` of its own (unlike vision / tool-result-images);
  // `runVideoContract` borrows `base.basicNativeResponse` so the exported shape
  // stays port-identical. Unsupported-target rejection is covered by separate
  // codec/admission tests, not here.
  readonly base64WireMarker?: RegExp;
}

// ── Top-level bundle ────────────────────────────────────────────────────
//
// `name` is the suite label in the describe() block. `makeProvider` is
// called once per test with a mock fetch — the runner inspects
// capabilities by calling `makeProvider(globalThis.fetch).capabilities`
// at suite-registration time.
// ── Stream framing — for providers whose streams are not SSE ────────────
//
// The streaming bodies above stay SSE-notation text: one record per event,
// separated by a blank line. A provider whose wire frames events another way
// (Bedrock's AWS event-stream) supplies the framing, and the runners send each
// record as `encode(record)` under `contentType` instead of the text itself.
export interface StreamFraming {
  // The framing's name in the exported vectors, so every port frames alike.
  readonly name: 'aws-event-stream';
  readonly contentType: string;
  // One SSE-notation record (without its blank-line terminator) as wire bytes.
  readonly encode: (record: string) => Uint8Array;
}

export interface ContractFixtures {
  readonly name: string;
  readonly makeProvider: (fetchImpl: typeof globalThis.fetch) => ProviderClient;
  readonly base: BaseFixtures;
  readonly vision?: VisionFixtures;
  readonly streaming?: StreamingFixtures;
  // Absent: the streaming bodies are sent as server-sent events.
  readonly streamFraming?: StreamFraming;
  readonly toolStreaming?: ToolStreamingFixtures;
  readonly structuredOutput?: StructuredOutputFixtures;
  readonly multipleSystemMessages?: MultipleSystemMessagesFixtures;
  readonly parallelToolCalls?: ParallelToolCallsFixtures;
  readonly reasoning?: ReasoningFixtures;
  readonly cacheControlHints?: CacheControlFixtures;
  readonly toolResultImages?: ToolResultImagesFixtures;
  readonly toolCallSignature?: ToolCallSignatureFixtures;
  readonly video?: VideoFixtures;
}
