// Canonical wire shapes used across the SDK. All readonly per the
// immutability convention: hooks transform by
// returning new values, never mutating arguments.

import type {
  AssistantMessageItem,
  FidelityDecision,
  FunctionCallItem,
  JsonObject,
  PromptCacheBreakpoint,
  ReasoningItem,
} from './ir/types.js';

/** Why generation ended: a natural stop, the token limit, tool calls, a content filter, or an error. */
export type FinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'error';

/** Where binary content (image, audio, file, video) comes from: a URL, inline base64, raw bytes, or a provider file ID. */
export type BinarySource =
  | { readonly type: 'url'; readonly url: string; readonly mediaType?: string }
  | { readonly type: 'base64'; readonly mediaType: string; readonly data: string }
  | { readonly type: 'bytes'; readonly mediaType: string; readonly data: Uint8Array }
  // A file already uploaded to a provider's own file store, by the ID it
  // issued. `provider` names that store (`openai`, `anthropic`, ...); the
  // request then goes only to that provider and to the one account the route
  // reaches it through, or is refused before anything is sent.
  | { readonly type: 'file_id'; readonly fileId: string; readonly provider?: string; readonly mediaType?: string };

/**
 * One piece of message content. A caller-placed prompt-cache breakpoint rides the part, message
 * or tool it ends (Anthropic's block-level `cache_control`). Only a target with
 * breakpoints honours it. On the Chat lane any other target drops it as
 * addressed elsewhere and reports the drop on `ChatResponse.fidelity`;
 * `respond` refuses it under `strict` and drops and reports it at
 * `best_effort`.
 */
export type ContentPart =
  | { readonly type: 'text'; readonly text: string; readonly promptCacheBreakpoint?: PromptCacheBreakpoint }
  | {
      readonly type: 'image';
      readonly source: BinarySource;
      readonly detail?: 'auto' | 'low' | 'high' | 'original';
      readonly promptCacheBreakpoint?: PromptCacheBreakpoint;
    }
  | { readonly type: 'audio'; readonly source: BinarySource }
  | {
      readonly type: 'file';
      readonly source: BinarySource;
      readonly filename?: string;
      readonly promptCacheBreakpoint?: PromptCacheBreakpoint;
    }
  // Video uses Gemini's native media part or a reviewed compatible host's
  // carrier, subject to modality admission.
  //
  // `videoMetadata` is Gemini's own per-clip control, in Gemini's names and
  // wire format, sent on the part's native `Part` as given. It lives on the
  // part because Gemini defines it there: the request-root
  // `providerOptions.google` lane cannot reach a `Part`.
  | {
      readonly type: 'video';
      readonly source: BinarySource;
      readonly videoMetadata?: VideoMetadata;
    };

/**
 * Gemini's per-clip controls for a video part. Gemini sets the defaults and
 * ranges; the router checks only their shape before dispatch.
 */
export type VideoMetadata = {
  /** Frames sampled per second of video. */
  readonly fps?: number;
  /** Where Gemini starts reading the clip, as a duration such as `"12.5s"`. */
  readonly startOffset?: string;
  /** Where Gemini stops reading the clip, as a duration such as `"40s"`. */
  readonly endOffset?: string;
};

/** Message content: a plain string, or a list of typed content parts. */
export type MessageContent = string | ReadonlyArray<ContentPart>;

/**
 * The lossless, client-carried representation of one completed assistant
 * turn.  It deliberately reuses the canonical IR rather than creating a
 * second content-part language at the Chat boundary.
 */
export type AssistantReplayItem = AssistantMessageItem | ReasoningItem | FunctionCallItem;

/** Client-carried replay state for one completed assistant turn. */
export interface AssistantReplay {
  /** Version of the replay format, always 1. */
  readonly schemaVersion: 1;
  /** Id of the assistant message that the replay items belong to. */
  readonly assistantMessageId: string;
  /** The turn's output items in the order the model produced them. */
  readonly items: ReadonlyArray<AssistantReplayItem>;
}

/** Instructions that frame the conversation. */
export interface SystemMessage {
  /** Message author discriminant: a system message. */
  readonly role: 'system';
  /** System prompt text. */
  readonly content: string;
  /** Marks the end of a cacheable prompt prefix at this message. */
  readonly promptCacheBreakpoint?: PromptCacheBreakpoint;
}

/** A message from the end user. */
export interface UserMessage {
  /** Message author discriminant: a user message. */
  readonly role: 'user';
  /** What the user sent, as text or multimodal parts. */
  readonly content: MessageContent;
}

/** A message the model produced earlier in the conversation. */
export interface AssistantMessage {
  /** Message author discriminant: an assistant message. */
  readonly role: 'assistant';
  /** The assistant's reply content; empty when the turn only called tools. */
  readonly content: MessageContent;
  /**
   * Refusals are a distinct assistant semantic on OpenAI-compatible wires.
   * Providers without a refusal lane deliberately downgrade this text at their
   * translation boundary rather than losing it or treating it as ordinary IR.
   */
  readonly refusal?: string;
  /** Tool calls the assistant made in this turn. */
  readonly toolCalls?: ReadonlyArray<ToolCall>;
  /** Reasoning text the model produced for this turn. */
  readonly reasoning?: string;
  /** Opaque signature that must accompany `reasoning` when the turn is replayed. */
  readonly reasoningSignature?: string;
  /**
   * Authoritative ordered replay state when this turn was produced by an SDK
   * projection.  The legacy fields above are convenience views only in that
   * case.  Hand-authored history may omit it and uses the legacy projection.
   */
  readonly replay?: AssistantReplay;
}

/** The result of a tool call, sent back to the model. */
export interface ToolMessage {
  /** Message author discriminant: a tool result message. */
  readonly role: 'tool';
  /** Id of the tool call this output answers. */
  readonly toolCallId: string;
  /**
   * Widened from `string` to `MessageContent` so non-text tool output (a
   * screenshot, a chart PNG) survives into the IR. A bare string is the
   * common case and serializes byte-identically; the array form carries
   * `text` + `image` parts. Each codec decides native-vs-downgrade at the
   * wire boundary (see the anthropic/google/openai translators).
   */
  readonly content: MessageContent;
  /** Marks the end of a cacheable prompt prefix at this message. */
  readonly promptCacheBreakpoint?: PromptCacheBreakpoint;
}

/** Any message in a conversation, discriminated by `role`. */
export type Message = SystemMessage | UserMessage | AssistantMessage | ToolMessage;

/** A tool invocation requested by the model. */
export interface ToolCall {
  /** Identifier of this call, echoed back as `ToolMessage.toolCallId`. */
  readonly id: string;
  /** Name of the tool to run. */
  readonly name: string;
  /** Arguments the model supplied, as parsed JSON. */
  readonly arguments: unknown;
  /**
   * Opaque, provider-neutral signature that must ride back on this exact tool
   * call when the assistant turn is replayed in history. Google/Gemini thinking
   * models attach a `thoughtSignature` to each `functionCall` part and 400 if
   * it is not returned on the next turn; core owns the opaque bytes, never their
   * meaning (mirrors `AssistantMessage.reasoningSignature` for reasoning blocks).
   * Absent for providers that do not sign tool calls.
   */
  readonly signature?: string;
}

// ToolDef lives in `./tools.ts` — built via the `tool()` factory, which
// caches the strict-patched JSON schema at construction time. Imported
// here so `ChatRequest.tools: ReadonlyArray<ToolDef>` typechecks.
import type { ToolDef } from './tools.js';
export type { ToolDef };

/** Whether and how the model may call tools: automatically, never, any tool, or one named tool. */
export type ToolChoice = 'auto' | 'none' | 'required' | { readonly type: 'tool'; readonly name: string };

/** Every reasoning effort level, from `none` up to `max`. */
export const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/** One level of reasoning effort. */
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/** How much and in what form the model should reason before answering. */
export interface ReasoningConfig {
  /** Distinguishes caller-budgeted thinking from provider-managed adaptive thinking. */
  readonly mode?: 'manual' | 'adaptive';
  /** Reasoning effort level to request. */
  readonly effort?: ReasoningEffort;
  /** Maximum tokens the model may spend thinking when the caller sets the budget. */
  readonly budgetTokens?: number;
  /** Anthropic reasoning exposure policy; distinct from summary generation. */
  readonly display?: 'summarized' | 'omitted' | null;
  /** Google thought summaries. A compiled Gemini route sends it; `google()` refuses it, and every other target drops it as addressed to Gemini. */
  readonly includeThoughts?: boolean;
  /** Same-dialect reasoning fields retained across the legacy Chat bridge. */
  readonly extensions?: Readonly<Record<string, JsonObject>>;
}

/** Options for a streamed Chat request. */
export interface ChatStreamOptions {
  /** Ask a Chat-compatible stream to include its terminal usage frame. */
  readonly includeUsage?: boolean;
}

/** Output format constraint: plain text, any JSON, or JSON matching a schema. */
export type ResponseFormat =
  | 'text'
  | 'json'
  | {
      readonly jsonSchema: unknown;
      readonly name?: string;
      readonly description?: string;
      // `structured()` sets this from the strict-compatibility check on the
      // source Zod schema. Wire decoders preserve every caller state:
      // omitted, null, false, and true.
      readonly strict?: boolean | null;
    };

/** A provider-neutral chat request. */
export interface ChatRequest {
  /** Model to call; the route's model replaces it when the router runs the request. */
  readonly model: string;
  /** The conversation so far, oldest first. */
  readonly messages: ReadonlyArray<Message>;
  /** Tools the model may call. */
  readonly tools?: ReadonlyArray<ToolDef>;
  /** Constraint on which tools the model may call. */
  readonly toolChoice?: ToolChoice;
  /** Sampling temperature. */
  readonly temperature?: number;
  /** Nucleus sampling probability mass. */
  readonly topP?: number;
  /** Upper bound on tokens the model may generate. */
  readonly maxOutputTokens?: number;
  /** Whether the request asks for a streamed response. */
  readonly stream?: boolean;
  /** Options that apply when the response is streamed. */
  readonly streamOptions?: ChatStreamOptions;
  /** Strings that end generation when the model emits one. */
  readonly stopSequences?: ReadonlyArray<string>;
  /** Reasoning configuration for models that support it. */
  readonly reasoning?: ReasoningConfig;
  /** Constraint on the output format. */
  readonly responseFormat?: ResponseFormat;
  /**
   * Portable generation knob lifted out of the provider-params lane.
   * A vendor-agnostic primitive with a real per-provider home:
   * OpenAI top-level `seed`, Google `generationConfig.seed` (NESTED); Anthropic
   * has no wire home so its translator omits it. Core owns the value, never the
   * per-provider placement — that lives in each codec/translator.
   */
  readonly seed?: number;
  /**
   * Portable generation knob lifted out of the provider-params lane; enables token logprobs.
   * Vendor-agnostic primitives with a real per-provider
   * home: OpenAI top-level `logprobs`/`top_logprobs`; Google NESTED + NAME-SPLIT
   * (`generationConfig.responseLogprobs` for the enable, `generationConfig.logprobs`
   * for the count — Google's `logprobs` IS the count); Anthropic has no wire home
   * so its translator omits both. Core owns the values, never the placement.
   */
  readonly logprobs?: boolean;
  /** How many alternative tokens to return per position when `logprobs` is enabled. */
  readonly topLogprobs?: number;
  /**
   * Portable generation knob lifted out of the provider-params lane.
   * Whether the model may emit multiple tool calls in one turn.
   * Per-provider homes differ in SHAPE: OpenAI top-level `parallel_tool_calls`
   * (only with tools); Anthropic INVERTED + NESTED as
   * `tool_choice.disable_parallel_tool_use` (= `!parallelToolCalls`); Google has
   * no wire home so its translator omits it. Core owns the value, never the
   * placement — each codec/translator maps it.
   */
  readonly parallelToolCalls?: boolean;
  /** Provider-specific request fields, keyed by provider namespace. */
  readonly providerOptions?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Extra provider-specific wire fields, keyed by namespace, for dialect passthrough. */
  readonly extra?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Free-form labels carried with the request. */
  readonly tags?: ReadonlyArray<string>;
}

/**
 * OpenAI-shaped per-choice response logprobs, carried through the IR VERBATIM
 * as a PASSTHROUGH — NOT a normalized cross-provider model (mirror of the
 * request-side `logprobs`/`topLogprobs` philosophy: core owns the value, never
 * the shape). Only OpenAI-family Chat Completions upstreams populate it; the
 * object is `{ content: [...], refusal: [...] }`, each entry
 * `{ token, logprob, bytes, top_logprobs }`. Anthropic/Google have no logprobs
 * wire shape so their decoders leave it absent (→ `null` at OpenAI egress,
 * matching the pre-existing hardcoded default). The nested per-token detail is
 * intentionally opaque — core owns no schema for provider response content, and
 * a Record passthrough round-trips whatever the provider emits without loss.
 */
export type ResponseLogprobs = Readonly<Record<string, unknown>>;

/** Token counts for one call. */
export interface Usage {
  /** Tokens in the prompt. */
  readonly inputTokens: number;
  /** Tokens the model generated. */
  readonly outputTokens: number;
  /** Total tokens for the call. */
  readonly totalTokens: number;
  /** Tokens spent on reasoning, when the provider reports them. */
  readonly reasoningOutputTokens?: number;
  /** Prompt tokens served from a prompt cache, when the provider reports them. */
  readonly cachedInputTokens?: number;
  /** Prompt tokens written to a prompt cache, when the provider reports them. */
  readonly cacheCreationInputTokens?: number;
  /** Prompt tokens that came from images, when the provider reports them. */
  readonly imageInputTokens?: number;
  /** Prompt tokens that came from audio, when the provider reports them. */
  readonly audioInputTokens?: number;
}

/** A completed chat response. */
export interface ChatResponse {
  /** Response identifier. */
  readonly id: string;
  /** Name of the provider that answered. */
  readonly provider: string;
  /** Model that answered. */
  readonly model: string;
  /** The assistant's reply text. */
  readonly text: string;
  /**
   * A complete, validated appendable assistant turn, or null when this
   * response/stream ended before such a turn could be assembled.
   */
  readonly assistant: AssistantMessage | null;
  /**
   * A provider-declared safety refusal is not ordinary assistant text. The
   * Responses and OpenAI Chat dialects preserve it in their refusal lanes.
   */
  readonly refusal?: string;
  /** Reasoning text the model produced, when the provider returns it. */
  readonly reasoning?: string;
  /** Opaque signature that must accompany `reasoning` when the turn is replayed. */
  readonly reasoningSignature?: string;
  /** Tool calls the model requested; empty when it made none. */
  readonly toolCalls: ReadonlyArray<ToolCall>;
  /** Why generation ended. */
  readonly finishReason: FinishReason;
  /** Token usage for the call. */
  readonly usage: Usage;
  /** The provider's response body as received, present only when the provider was asked to keep it. */
  readonly raw?: unknown;
  /**
   * How the request was mapped onto the provider that answered: its policy,
   * what was degraded, and what was dropped as addressed to another provider.
   * Absent from a provider that does not run the canonical admission.
   */
  readonly fidelity?: FidelityDecision;
  /**
   * OpenAI-shaped response logprobs carried verbatim from an OpenAI-family
   * Chat Completions upstream (see `ResponseLogprobs`). Absent when the upstream
   * did not return a logprobs object (logprobs not requested, or a provider with
   * no logprobs wire shape) — the OpenAI egress then emits the wire's `logprobs:
   * null` default. Passthrough only: core never synthesizes or normalizes it.
   */
  readonly logprobs?: ResponseLogprobs;
  /**
   * Outbound provider-metadata lane (mirror of `providerOptions` on the
   * request side): non-canonical, provider-specific RESPONSE extras the
   * canonical format doesn't model (`cost`/`provider`/
   * `native_finish_reason`/`is_byok`, Anthropic stop-sequence, Google safety
   * ratings, …). Keyed by NAMESPACE (the route's effective provider identity —
   * `openai`/`anthropic`/`google`), each a bag of raw-fidelity
   * extras. Populated by the provider decoder (the only point that sees the
   * verbatim body pre-narrowing); surfaced per-dialect at egress. Core stays
   * opaque — it owns no union of provider keys (which would couple core
   * releases to provider-API churn).
   */
  readonly providerMetadata?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

/** An incremental piece of a streamed tool call. */
export interface ToolCallDelta {
  /** Position of the tool call in the turn that this delta belongs to. */
  readonly index: number;
  /** Tool call id, sent on the first delta of a call. */
  readonly id?: string;
  /** Tool name, sent on the first delta of a call. */
  readonly name?: string;
  /** Next fragment of the call's JSON arguments string. */
  readonly argumentsChunk?: string;
  /**
   * Opaque tool-call signature (see `ToolCall.signature`). Providers that stream
   * a complete tool call in one frame (Google) carry it on the identity delta.
   */
  readonly signature?: string;
}

/** One incremental piece of a streamed response; every field is optional and set only when it changes. */
export interface ChatDelta {
  /** Next fragment of reply text. */
  readonly text?: string;
  /** Next fragment of a refusal. */
  readonly refusal?: string;
  /** Next fragment of reasoning text. */
  readonly reasoning?: string;
  /** Opaque signature for the reasoning streamed so far. */
  readonly reasoningSignature?: string;
  /** Next piece of a tool call. */
  readonly toolCallDelta?: ToolCallDelta;
  /** Why generation ended, sent when the provider reports it. Later deltas may follow, such as one carrying only usage. */
  readonly finishReason?: FinishReason;
  /** Token usage, sent once the provider reports it. */
  readonly usage?: Usage;
  /**
   * Streaming half of `ChatResponse.logprobs` — the per-chunk OpenAI logprobs
   * fragment (`choices[0].logprobs`, a sibling of `delta` on the wire). Provider
   * stream extractors emit one when an upstream chunk carries a logprobs object;
   * the OpenAI egress re-emits it verbatim at the choice level. Passthrough only.
   */
  readonly logprobs?: ResponseLogprobs;
  /**
   * The streaming half of the outbound provider-metadata lane (see
   * `ChatResponse.providerMetadata`). Provider stream extractors emit a
   * metadata delta when an upstream chunk carries final/updated metadata
   * (typically the terminal chunk); the stream-accumulator merges these
   * shallow per-namespace, last-write-wins per key (mirroring how `usage`
   * is accumulated).
   */
  readonly providerMetadata?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Present only on a validated completed SDK stream terminal. */
  readonly assistant?: AssistantMessage;
  /** The streaming half of `ChatResponse.fidelity`, on the stream's first delta. */
  readonly fidelity?: FidelityDecision;
}
