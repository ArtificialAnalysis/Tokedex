/**
 * Responses-inspired canonical model used by the TypeScript SDK execution
 * path. Wire codecs own spelling and transport concerns; these values remain
 * provider-neutral and immutable.
 */

import type { ReasoningEffort as NamedReasoningEffort } from '../types.js';

/** A JSON scalar: null, a boolean, a number or a string. */
export type JsonPrimitive = null | boolean | number | string;
/** Any JSON value: a primitive, an array of values, or an object of values. */
export type JsonValue =
  | JsonPrimitive
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };
/** A JSON object with string keys and read-only JSON values. */
export type JsonObject = Readonly<Record<string, JsonValue>>;

declare const sensitiveReferenceBrand: unique symbol;

/** A transient handle whose cleartext is held by an invocation secret registry. */
export interface SensitiveReference {
  /** Marks this value as a reference to a secret rather than the secret itself. */
  readonly type: 'sensitive_reference';
  /** Opaque key that the invocation secret registry resolves to the cleartext. */
  readonly handle: string;
  /** Always `transient`: the reference resolves only through the invocation registry that issued it, and not after that registry is disposed. */
  readonly persistence: 'transient';
  /** Type-level brand that stops a plain object from being passed as a reference. */
  readonly [sensitiveReferenceBrand]: true;
}

/** Names a wire dialect. The listed values are the built-in dialects; any other string is accepted. */
export type Dialect =
  | 'openai.responses'
  | 'openai.chat_completions'
  | 'openai.completions'
  | 'anthropic.messages'
  | 'google.gemini'
  | (string & {});

/** Provider-specific wire fields kept beside the canonical ones, keyed by dialect name. */
export interface WireExtensions {
  /** The extension fields for one dialect. */
  readonly [dialect: string]: JsonObject;
}

/** Replay state for an OpenAI reasoning item. */
export interface OpenAIReasoningReplayState {
  /** Marks this state as OpenAI reasoning replay state. */
  readonly type: 'openai.reasoning';
  /** Id of the OpenAI reasoning item this state belongs to. */
  readonly itemId: string;
  /** Encrypted reasoning content to send back to OpenAI, when it was returned. */
  readonly encryptedContent?: string;
}

/** xAI's encrypted reasoning, readable only by xAI under the key that produced it. */
export interface XaiReasoningReplayState {
  /** Marks this state as xAI reasoning replay state. */
  readonly type: 'xai.reasoning';
  /** Encrypted reasoning content to send back to xAI. */
  readonly encryptedContent: string;
}

/** Replay state for audio that OpenAI generated in an earlier turn. */
export interface OpenAIAudioReplayState {
  /** Marks this state as OpenAI audio replay state. */
  readonly type: 'openai.audio';
  /** Id of the audio OpenAI generated, used to refer to it in later turns. */
  readonly audioId: string;
}

/** Replay state for an Anthropic thinking block. */
export interface AnthropicThinkingReplayState {
  /** Marks this state as Anthropic thinking replay state. */
  readonly type: 'anthropic.thinking';
  /** Signature Anthropic issued for the thinking block. */
  readonly signature: string;
}

/** Replay state for a MiniMax thinking block. */
export interface MiniMaxThinkingReplayState {
  /** Marks this state as MiniMax thinking replay state. */
  readonly type: 'minimax.thinking';
  /** Signature MiniMax issued for the thinking block. */
  readonly signature: string;
}

/** Replay state for an Anthropic redacted thinking block. */
export interface AnthropicRedactedThinkingReplayState {
  /** Marks this state as Anthropic redacted thinking replay state. */
  readonly type: 'anthropic.redacted_thinking';
  /** Opaque encrypted payload of the redacted thinking block. */
  readonly data: string;
}

/** Replay state for a signed Bedrock Converse reasoning block. */
export interface BedrockReasoningReplayState {
  /** Marks this state as Bedrock Converse reasoning replay state. */
  readonly type: 'bedrock.reasoning';
  /** Signature Bedrock issued for the reasoning text, bound to the history before it. */
  readonly signature: string;
}

/** Replay state for a Bedrock Converse redacted reasoning block. */
export interface BedrockRedactedReasoningReplayState {
  /** Marks this state as Bedrock Converse redacted reasoning replay state. */
  readonly type: 'bedrock.redacted_reasoning';
  /** The redacted reasoning bytes, base64-encoded exactly as Bedrock sent them. */
  readonly data: string;
}

/** Replay state for a Google thought signature. */
export interface GoogleThoughtSignatureReplayState {
  /** Marks this state as a Google thought signature. */
  readonly type: 'google.thought_signature';
  /** The thought signature, encoded as given by `encoding`. */
  readonly signature: string;
  /** Encoding of `signature`; always `base64`. */
  readonly encoding: 'base64';
}

/** Opaque provider state that must be returned unchanged when an item is sent back to its provider. */
export type ProviderReplayState =
  | OpenAIReasoningReplayState
  | XaiReasoningReplayState
  | OpenAIAudioReplayState
  | AnthropicThinkingReplayState
  | MiniMaxThinkingReplayState
  | AnthropicRedactedThinkingReplayState
  | BedrockReasoningReplayState
  | BedrockRedactedReasoningReplayState
  | GoogleThoughtSignatureReplayState;

/** Base for canonical values that can carry wire extensions. */
export interface CanonicalNode {
  /** Provider-specific wire fields that have no canonical field, keyed by dialect. */
  readonly extensions?: WireExtensions;
}

/** Adds an optional single-entry provider replay state to a canonical item. */
export interface ProviderStateCarrier<State extends ProviderReplayState> {
  /** Replay state for this item, as a one-element tuple. */
  readonly providerState?: readonly [State];
}

/**
 * Replay state is deliberately attached only to the canonical carriers that
 * name it below.  Keeping forbidden locations as `never` means a structural
 * value cannot silently grow a new carrier (including `undefined` with
 * `exactOptionalPropertyTypes`) while still making direct reads on a canonical
 * union safe.
 */
interface ProviderStateForbidden {
  readonly providerState?: never;
}

/** How faithfully a canonical request maps to a provider: natively, losslessly, lossily, or not at all. */
export type Fidelity = 'native' | 'lossless_transform' | 'lossy_transform' | 'unsupported';

/** Caller-selected provider mapping policy. Omission is strict. */
export type FidelityPolicy = 'strict' | 'best_effort';

/** What the mapping did in place of the requested behavior. */
export type FidelityDegradationAction =
  | 'omit'
  | 'approximate'
  | 'provider_default'
  | 'forward_unhonoured'
  | 'serialize';

/** Validated controls only. An absent field leaves that control to the provider. */
export interface FidelityReasoningSettings {
  /** Thinking mode selected by the caller or the route. */
  readonly mode?: 'standard' | 'pro' | 'manual' | 'adaptive' | 'disabled';
  /** Named or numeric reasoning effort, including a translated thinking level. */
  readonly effort?: ReasoningEffort;
  /** Explicit reasoning token budget, after any cap for the effective settings. */
  readonly budgetTokens?: number;
  /** Requested or effective level of detail for reasoning summaries. */
  readonly summary?: 'auto' | 'concise' | 'detailed';
  /** How the route shows thinking in the reply. */
  readonly display?: 'summarized' | 'omitted';
}

/** A visible, profile-approved semantic compromise. */
export interface FidelityDegradation {
  /** Machine-readable code for the degradation; always starts with `provider.degradation.`. */
  readonly code: `provider.degradation.${string}`;
  /** Path of the request field that was degraded. */
  readonly path: string;
  /** Paths of other request fields involved in the same degradation. */
  readonly relatedPaths?: readonly string[];
  /** Name of the feature that was degraded. */
  readonly feature: string;
  /** What the mapping did instead of honouring the request. */
  readonly action: FidelityDegradationAction;
  /** What the request asked for. */
  readonly source: string;
  /** What was sent to the provider instead, when something was. */
  readonly target?: string;
  /** Caller and serving route settings for a reasoning change. */
  readonly reasoning?: {
    readonly requested: FidelityReasoningSettings;
    readonly effective: FidelityReasoningSettings;
  };
  /** Why the degradation was admitted. */
  readonly reason: string;
  /** Id of the provider profile that approved the degradation. */
  readonly providerProfileId?: string;
}

/** Immutable pre-dispatch mapping decision. */
export interface FidelityDecision {
  /** Policy the request was mapped under. */
  readonly policy: FidelityPolicy;
  /** Id of the provider profile the request was mapped for. */
  readonly providerProfileId: string;
  /** Overall fidelity of the mapping. Unsupported mappings never reach a decision. */
  readonly fidelity: Exclude<Fidelity, 'unsupported'>;
  /** Degradations applied by the mapping; empty when there are none. */
  readonly degradations: readonly FidelityDegradation[];
  /**
   * The admitted issues behind this decision. Present only when non-empty.
   * A native-fidelity issue records something the encoder had to supply or
   * reshape without losing requested semantics, which no other field carries.
   */
  readonly issues?: readonly FidelityIssue[];
}

/** A mapping finding that affects fidelity. */
export interface FidelityIssue {
  /** Stable machine-readable code. Required for provider-constraint issues. */
  readonly code?: string;
  /** Path of the request field the issue concerns. */
  readonly path: string;
  /** Paths of other request fields involved in the same issue. */
  readonly relatedPaths?: readonly string[];
  /** Name of the feature the issue concerns. */
  readonly feature: string;
  /** Fidelity level this issue reduces the mapping to. */
  readonly fidelity: Fidelity;
  /** Why the issue arose. */
  readonly reason?: string;
  /** Id of the provider profile the issue was found under. */
  readonly providerProfileId?: string;
}

/** Fidelity summary of a mapping: the policy, the overall level, and what was found or degraded. */
export interface FidelityReport {
  /** Policy the request was mapped under. */
  readonly policy: FidelityPolicy;
  /** Overall fidelity of the mapping. */
  readonly fidelity: Fidelity;
  /** Issues found while mapping. */
  readonly issues: readonly FidelityIssue[];
  /** Degradations applied by the mapping. */
  readonly degradations: readonly FidelityDegradation[];
}

/** Lifecycle state of a response. */
export type ResponseStatus =
  | 'queued'
  | 'in_progress'
  | 'completed'
  | 'incomplete'
  | 'failed'
  | 'cancelled';

/** Lifecycle state of an output item, including hosted tool phases such as `searching`. */
export type ItemStatus =
  | 'in_progress'
  | 'searching'
  | 'interpreting'
  | 'generating'
  | 'completed'
  | 'incomplete'
  | 'failed';

/** Lifecycle state of an item the model itself produces. */
export type ModelItemStatus =
  | 'in_progress'
  | 'completed'
  | 'incomplete'
  | 'failed';

/** Lifecycle state of a hosted tool item. */
export type HostedItemStatus = ItemStatus;

/** Reasoning effort as a named level or a number. */
export type ReasoningEffort = NamedReasoningEffort | number;

/** Request settings for model reasoning. */
export interface ReasoningConfig extends CanonicalNode {
  /** Reasoning mode. Any string is accepted; the listed values are the known ones. */
  readonly mode?: 'standard' | 'pro' | 'manual' | 'adaptive' | (string & {}) | null;
  /** How much effort the model should spend reasoning, as a level or number. */
  readonly effort?: ReasoningEffort | null;
  /** How much of the reasoning to summarize in the output. */
  readonly summary?: 'auto' | 'concise' | 'detailed' | null;
  /** Reasoning context policy. The Responses encoder sends it as `context`; the Anthropic encoder reports it unsupported. */
  readonly context?: 'auto' | 'current_turn' | 'all_turns' | null;
  /** Token budget for manual thinking. Anthropic and Gemini encoders map it to their thinking budget; the Responses encoder reports it unsupported. */
  readonly budgetTokens?: number | null;
  /** Display policy for reasoning content, `summarized` or `omitted`. Decoded from Anthropic `thinking.display`; the Responses and Gemini encoders report it unsupported. */
  readonly display?: 'summarized' | 'omitted' | null;
  /** Preserve native thought-summary request presence and value. */
  readonly includeThoughts?: boolean;
}

/** Output text format: plain text, JSON, a JSON schema, a grammar, or Python. */
export type TextFormat =
  | { readonly type: 'text' }
  | { readonly type: 'json_object' }
  | {
      readonly type: 'json_schema';
      readonly name: string;
      readonly description?: string;
      readonly schema: JsonObject;
      readonly strict?: boolean | null;
    }
  | {
      readonly type: 'grammar';
      readonly name?: string;
      readonly syntax: 'lark' | 'regex';
      readonly definition: string;
    }
  | { readonly type: 'python' };

/** Request settings for text output. */
export interface TextConfig extends CanonicalNode {
  /** Format the output text must follow. */
  readonly format?: TextFormat | null;
  /** How long the text output should be. */
  readonly verbosity?: 'low' | 'medium' | 'high' | null;
}

/** Settings for generated audio output. */
export interface AudioOutputConfig extends CanonicalNode {
  /** Audio format to produce, as a provider format name. */
  readonly format: string;
  /** Voice to speak with, as a provider voice name. */
  readonly voice: string;
}

/** Reference to a stored prompt template. */
export interface PromptReference extends CanonicalNode {
  /** Id of the stored prompt. */
  readonly id: string;
  /** Version of the stored prompt to use. */
  readonly version?: string | null;
  /** Values to substitute into the prompt template. */
  readonly variables?: Readonly<Record<string, JsonValue>> | null;
}

/** Conversation to run the request in: an id, an object holding an id, or a request for a new one. */
export type ConversationReference =
  | string
  | { readonly id: string }
  | { readonly type: 'new' };

/** Extra data to include in the response. Any string is accepted; the listed values are the known ones. */
export type IncludeValue =
  | 'file_search_call.results'
  | 'web_search_call.results'
  | 'web_search_call.action.sources'
  | 'message.input_image.image_url'
  | 'computer_call_output.output.image_url'
  | 'code_interpreter_call.outputs'
  | 'reasoning.encrypted_content'
  | 'message.output_text.logprobs'
  | (string & {});

/** Prompt caching settings. */
export interface PromptCacheOptions extends CanonicalNode {
  /** Key that groups requests that share a cached prefix. */
  readonly key?: string | null;
  /** How long cached prompt content is retained. */
  readonly retention?: 'in_memory' | '24h' | (string & {}) | null;
  /** Caching mode, as a provider-defined string. */
  readonly mode?: string | null;
  /** Cache time to live, as a provider-defined string. */
  readonly ttl?: string | null;
}

/** Request settings for token log probabilities. */
export interface LogprobConfig extends CanonicalNode {
  /** Whether to return log probabilities for generated tokens. */
  readonly enabled: boolean;
  /** Number of most likely alternative tokens to return per position. Requires `enabled`. */
  readonly topLogprobs?: number | null;
}

/** A prompt given as token ids instead of text. */
export interface TokenIdInput extends CanonicalNode {
  /** Marks this input as token ids. */
  readonly type: 'token_ids';
  /** The token ids that make up the prompt. */
  readonly tokenIds: readonly number[];
}

/** Several prompts submitted together. */
export interface PromptBatchInput extends CanonicalNode {
  /** Marks this input as a batch of prompts. */
  readonly type: 'prompt_batch';
  /** The prompts, each either text or token ids. */
  readonly prompts: readonly (string | TokenIdInput)[];
}

/** Request input: text, a list of input items, token ids, or a batch of prompts. */
export type CanonicalInput =
  | string
  | readonly InputItem[]
  | TokenIdInput
  | PromptBatchInput;

/** Request options specific to OpenAI. */
export interface OpenAIProviderOptions extends CanonicalNode {
  /** Predicted output, passed through as a JSON object. */
  readonly prediction?: JsonObject | null;
  /** Moderation settings, passed through as a JSON object. */
  readonly moderation?: JsonObject | null;
  /** Identifier for the end user, used by OpenAI for abuse monitoring. */
  readonly safetyIdentifier?: string | null;
}

/** A remote MCP server that Anthropic connects to on the request's behalf. */
export interface AnthropicMcpServer extends CanonicalNode {
  /** Marks this server as reached by URL. */
  readonly type: 'url';
  /** Name of the MCP server. */
  readonly name: string;
  /** URL of the MCP server. */
  readonly url: string;
  /** Reference to the token used to authorize with the MCP server. */
  readonly authorizationToken?: SensitiveReference;
  /** Tool configuration for this server, passed through as a JSON object. */
  readonly toolConfiguration?: JsonObject | null;
}

/** Request options specific to Anthropic. */
export interface AnthropicProviderOptions extends CanonicalNode {
  /** Beta feature names to enable for the request. */
  readonly betas?: readonly string[];
  /** Container to run in, as an id or a JSON object. */
  readonly container?: string | JsonObject | null;
  /** Remote MCP servers available to the request. */
  readonly mcpServers?: readonly AnthropicMcpServer[] | null;
  /** Output configuration, passed through as a JSON object. */
  readonly outputConfig?: JsonObject | null;
}

/** Request options specific to Google. */
export interface GoogleProviderOptions extends CanonicalNode {
  /** Safety settings, each passed through as a JSON object. */
  readonly safetySettings?: readonly JsonObject[] | null;
  /** Name of previously cached content to use as context. */
  readonly cachedContent?: string | null;
}

/** Provider-specific request options, grouped by provider. */
export interface ProviderOptions extends CanonicalNode {
  /** Options specific to OpenAI. */
  readonly openai?: OpenAIProviderOptions;
  /** Options specific to Anthropic. */
  readonly anthropic?: AnthropicProviderOptions;
  /** Options specific to Google. */
  readonly google?: GoogleProviderOptions;
  /** Options for other providers, keyed by provider name. */
  readonly other?: Readonly<Record<string, JsonObject>>;
}

/** Request controls for tool use. */
export interface ToolControls {
  /** Tools the model may call. */
  readonly tools?: readonly ToolDefinition[] | null;
  /** Whether and how the model must use tools. */
  readonly toolChoice?: ToolChoice | null;
  /** Whether the model may call several tools in one turn. */
  readonly parallelToolCalls?: boolean | null;
  /** Maximum number of tool calls the model may make. */
  readonly maxToolCalls?: number | null;
}
/** Request controls for sampling and token generation. */
export interface SamplingControls {
  /** Sampling temperature. */
  readonly temperature?: number | null;
  /** Nucleus sampling probability mass. */
  readonly topP?: number | null;
  /** Maximum number of tokens to generate. */
  readonly maxOutputTokens?: number | null;
  /** Sequence or sequences that end generation. */
  readonly stop?: string | readonly string[] | null;
  /** Number of highest-probability tokens to sample from. */
  readonly topK?: number | null;
  /** Penalty applied to tokens in proportion to how often they have appeared. */
  readonly frequencyPenalty?: number | null;
  /** Penalty applied to tokens that have appeared at all. */
  readonly presencePenalty?: number | null;
  /** Bias added to the likelihood of tokens, keyed by token id as a string. */
  readonly logitBias?: Readonly<Record<string, number>> | null;
  /** Seed for repeatable sampling. */
  readonly seed?: number | null;
  /** Settings for returning token log probabilities. */
  readonly logprobs?: LogprobConfig | null;
}
/** Request controls for the shape of the output. */
export interface OutputControls {
  /** Settings for text output. */
  readonly text?: TextConfig | null;
  /** Settings for reasoning. */
  readonly reasoning?: ReasoningConfig | null;
  /** Output modalities to produce. */
  readonly modalities?: readonly ('text' | 'audio')[] | null;
  /** Settings for audio output. Requires `audio` in `modalities`. */
  readonly audio?: AudioOutputConfig | null;
}
/** Request controls for what the response includes, tagging, caching and candidates. */
export interface RequestPolicyControls {
  /** Extra data to include in the response. */
  readonly include?: readonly IncludeValue[] | null;
  /** Key-value tags to attach to the request. */
  readonly metadata?: Readonly<Record<string, string>> | null;
  /** Provider service tier to request, as a provider-defined string. */
  readonly serviceTier?: string | null;
  /** Prompt caching settings. */
  readonly promptCache?: PromptCacheOptions | null;
  /** Number of candidate responses to generate. Must be a positive integer. */
  readonly candidateCount?: number | null;
}
/** Request controls that come from the legacy Completions API. */
export interface LegacyCompletionControls {
  /** Legacy Completions `best_of` control; valid only with `openai.completions` ingress. */
  readonly bestOf?: number | null;
  /** Legacy Completions `echo` control; valid only with `openai.completions` ingress. */
  readonly echo?: boolean | null;
  /** Legacy Completions `suffix` control; valid only with `openai.completions` ingress. */
  readonly suffix?: string | null;
}
/** All optional request controls, grouped by area. */
export interface ResponseControls extends CanonicalNode, ToolControls, SamplingControls,
  OutputControls, RequestPolicyControls, LegacyCompletionControls {}

/** Request control for the fidelity policy. */
export interface FidelityPolicyControls {
  /** Fidelity policy for mapping to the provider. Omission means `strict`. */
  readonly fidelity?: FidelityPolicy;
}

/** Canonical request to generate a model response. */
export interface CanonicalResponseRequest extends ResponseControls, FidelityPolicyControls {
  /** Model to run the request on. */
  readonly model: string;
  /** Input for the model. */
  readonly input: CanonicalInput;
  /** System-level instructions, as text or input items. */
  readonly instructions?: string | readonly InputItem[] | null;
  /** Whether to stream the response. */
  readonly stream?: boolean | null;
  /** Options for a streamed response. */
  readonly streamOptions?: {
    readonly includeObfuscation?: boolean;
    readonly includeUsage?: boolean;
  } | null;
  /** Whether to run the request in the background. */
  readonly background?: boolean | null;
  /** Whether the provider should store the response. */
  readonly store?: boolean | null;
  /** Id of an earlier response to continue from. Cannot be combined with `conversation`. */
  readonly previousResponseId?: string | null;
  /** Conversation to run in. Cannot be combined with `previousResponseId`. */
  readonly conversation?: ConversationReference | null;
  /** Stored prompt template to use. */
  readonly prompt?: PromptReference | null;
  /** Truncation mode, sent as `truncation` on the Responses wire. The Chat, Messages and Gemini encoders accept only `disabled`. */
  readonly truncation?: 'auto' | 'disabled' | null;
  /** Context management settings, each passed through as a JSON object. */
  readonly contextManagement?: readonly JsonObject[] | null;
  /** Identifier for the end user. */
  readonly user?: string | null;
  /** Provider-specific options. */
  readonly providerOptions?: ProviderOptions;
}

/** Where binary content comes from: a URL, inline base64 data, or a provider file id. */
export type BinarySource =
  | { readonly type: 'url'; readonly url: string; readonly mediaType?: string | null }
  | { readonly type: 'base64'; readonly mediaType: string; readonly data: string }
  | {
      readonly type: 'file_id';
      readonly fileId: string;
      readonly mediaType?: string | null;
      /**
       * The provider whose file store issued the ID, in the catalogue's
       * provider vocabulary (`openai`, `anthropic`, ...), when the wire it
       * arrived on fixes it. Admission binds every reference to that
       * provider's account before dispatch; an unset owner is bound there too.
       */
      readonly provider?: string;
    };

/** Marks a point in the prompt up to which the provider may cache. */
export interface PromptCacheBreakpoint extends CanonicalNode {
  /** Marks this node as a prompt cache breakpoint. */
  readonly type: 'prompt_cache_breakpoint';
  /** Cache time to live, as a provider-defined string. */
  readonly ttl?: string;
}

/** A text part of the input. */
export interface InputTextPart extends CanonicalNode, ProviderStateForbidden {
  /** Marks this part as input text. */
  readonly type: 'input_text';
  /** The text. */
  readonly text: string;
  /** Cache breakpoint placed after this part. */
  readonly promptCacheBreakpoint?: PromptCacheBreakpoint;
}

/** An image part of the input. */
export interface InputImagePart extends CanonicalNode, ProviderStateForbidden {
  /** Marks this part as an input image. */
  readonly type: 'input_image';
  /** Where the image comes from. */
  readonly source: BinarySource;
  /** Level of detail to process the image at. */
  readonly detail?: 'auto' | 'low' | 'high' | 'original' | null;
  /** Cache breakpoint placed after this part. */
  readonly promptCacheBreakpoint?: PromptCacheBreakpoint;
}

/** A file part of the input. */
export interface InputFilePart extends CanonicalNode, ProviderStateForbidden {
  /** Marks this part as an input file. */
  readonly type: 'input_file';
  /** Where the file comes from. */
  readonly source: BinarySource;
  /** Name of the file. */
  readonly filename?: string | null;
  /** Level of detail to process the file at. */
  readonly detail?: 'auto' | 'low' | 'high' | null;
  /** Cache breakpoint placed after this part. */
  readonly promptCacheBreakpoint?: PromptCacheBreakpoint;
}

/** An audio part of the input. */
export interface InputAudioPart extends CanonicalNode, ProviderStateForbidden {
  /** Marks this part as input audio. */
  readonly type: 'input_audio';
  /** Where the audio comes from. */
  readonly source: BinarySource;
  /** Audio format name. */
  readonly format?: string;
}

/** A video part of the input. */
export interface InputVideoPart extends CanonicalNode, ProviderStateForbidden {
  /** Marks this part as input video. */
  readonly type: 'input_video';
  /** Where the video comes from. */
  readonly source: BinarySource;
}

/** Any content part that can appear in an input message. */
export type InputContentPart =
  | InputTextPart
  | InputImagePart
  | InputFilePart
  | InputAudioPart
  | InputVideoPart;

/** A reference attached to output text: a file, URL, container file, file path or provider citation. */
export type Annotation =
  | { readonly type: 'file_citation'; readonly fileId: string; readonly filename: string; readonly index: number }
  | {
      readonly type: 'url_citation';
      readonly url: string;
      readonly title: string;
      readonly startIndex: number;
      readonly endIndex: number;
    }
  | {
      readonly type: 'container_file_citation';
      readonly containerId: string;
      readonly fileId: string;
      readonly filename: string;
      readonly startIndex: number;
      readonly endIndex: number;
    }
  | { readonly type: 'file_path'; readonly fileId: string; readonly index: number }
  | { readonly type: 'provider_citation'; readonly dialect: Dialect; readonly citation: JsonObject };

/** One generated token with its log probability. */
export interface TokenLogprob extends CanonicalNode {
  /** The token text. */
  readonly token: string;
  /** Log probability of this token. */
  readonly logprob: number;
  /** Byte values of the token, or null when the provider gives none. */
  readonly bytes?: readonly number[] | null;
  /** Most likely alternatives at this position. */
  readonly topLogprobs?: readonly TokenLogprob[];
  /** Offset of the token within the output text, as the Responses wire `text_offset`, which may be null. */
  readonly textOffset?: number | null;
}

/** A span of model-generated text in an assistant message. */
export interface OutputTextPart
  extends CanonicalNode,
    ProviderStateCarrier<GoogleThoughtSignatureReplayState> {
  /** Marks this part as generated text. */
  readonly type: 'output_text';
  /** The generated text. */
  readonly text: string;
  /** Citations and other annotations attached to the text. */
  readonly annotations: readonly Annotation[];
  /** Per-token log probabilities for the text, when returned. */
  readonly logprobs?: readonly TokenLogprob[];
}

/** A model refusal in place of an answer. */
export interface RefusalPart extends CanonicalNode, ProviderStateForbidden {
  /** Marks this part as a refusal. */
  readonly type: 'refusal';
  /** The refusal message. */
  readonly refusal: string;
}

/** Raw reasoning text produced by the model. */
export interface ReasoningTextPart
  extends CanonicalNode,
    ProviderStateCarrier<GoogleThoughtSignatureReplayState> {
  /** Marks this part as reasoning text. */
  readonly type: 'reasoning_text';
  /** The reasoning text. */
  readonly text: string;
}

/** A summary of the model's reasoning. */
export interface SummaryTextPart extends CanonicalNode, ProviderStateForbidden {
  /** Marks this part as a reasoning summary. */
  readonly type: 'summary_text';
  /** The summary text. */
  readonly text: string;
}

/** Audio generated by the model. */
export interface OutputAudioPart
  extends CanonicalNode,
    ProviderStateCarrier<OpenAIAudioReplayState> {
  /** Marks this part as generated audio. */
  readonly type: 'output_audio';
  /** Provider id of the audio, or null when absent. */
  readonly id?: string | null;
  /** Encoded audio data, or null when the provider returned none. */
  readonly data?: string | null;
  /** Text transcript of the audio, or null when absent. */
  readonly transcript?: string | null;
  /** Expiry of the audio as the wire's `expires_at` number, passed through without conversion; null when the wire gave null. */
  readonly expiresAt?: number | null;
  /** Audio format name, or null when not reported. */
  readonly format?: string | null;
}

/** Image, audio, video or file content generated by the model. */
export interface OutputMediaPart extends CanonicalNode, ProviderStateForbidden {
  /** Marks this part as generated media. */
  readonly type: 'output_media';
  /** Kind of media the source holds. */
  readonly modality: 'image' | 'audio' | 'video' | 'file';
  /** Where the media bytes come from. */
  readonly source: BinarySource;
}

/** Any content part a model can emit in an assistant message. */
export type OutputContentPart =
  | OutputTextPart
  | RefusalPart
  | ReasoningTextPart
  | OutputAudioPart
  | OutputMediaPart;

/** Fields shared by every item in a conversation. */
export interface ItemBase extends CanonicalNode {
  /** Discriminator naming the item kind. */
  readonly type: string;
  /** Item id, when one exists. */
  readonly id?: string;
  /**
   * `router` marks an id this router minted while decoding another dialect. The
   * Responses encoder omits such an id from the wire. An absent source is a
   * caller- or provider-supplied id and is sent as given.
   */
  readonly idSource?: 'provider' | 'router';
}

/** Lifecycle status carried by items the model or a hosted tool produces. */
export interface ItemLifecycle<Status extends ItemStatus> {
  /** Progress of the item, when the source reports it. */
  readonly status?: Status;
}

/** Grouping field for items that belong to an assistant message. */
export interface AssistantMessageMember {
  /** Groups this item with the other items of one assistant message. */
  readonly assistantMessageId: string;
}

/** A user, system or developer message sent to the model. */
export interface InputMessageItem extends ItemBase, ProviderStateForbidden {
  /** Marks this item as a message. */
  readonly type: 'message';
  /** Who authored the message. */
  readonly role: 'user' | 'system' | 'developer';
  /** Message text or an ordered list of content parts. */
  readonly content: string | readonly InputContentPart[];
  /** Optional participant name for the author. */
  readonly name?: string;
}

/** A message authored by the model. */
export interface AssistantMessageItem
  extends ItemBase,
    ItemLifecycle<ModelItemStatus>,
    AssistantMessageMember,
    ProviderStateForbidden {
  /** Marks this item as a message. */
  readonly type: 'message';
  /** Marks the author as the model. */
  readonly role: 'assistant';
  /** Message text or an ordered list of output parts. */
  readonly content: string | readonly OutputContentPart[];
  /** Whether the text is commentary or the final answer, or null when not set. */
  readonly phase?: 'commentary' | 'final_answer' | null;
  /** Optional participant name for the assistant. */
  readonly name?: string;
}

/** Any message item, input or assistant. */
export type MessageItem = InputMessageItem | AssistantMessageItem;

/** The model's reasoning, as raw text, a summary, or encrypted content. */
export interface ReasoningItem
  extends ItemBase,
    ItemLifecycle<ModelItemStatus>,
    AssistantMessageMember,
    ProviderStateCarrier<
      | OpenAIReasoningReplayState
      | XaiReasoningReplayState
      | AnthropicThinkingReplayState
      | MiniMaxThinkingReplayState
      | AnthropicRedactedThinkingReplayState
      | BedrockReasoningReplayState
      | BedrockRedactedReasoningReplayState
    > {
  /** Marks this item as reasoning. */
  readonly type: 'reasoning';
  /** Raw reasoning text parts. */
  readonly content: readonly ReasoningTextPart[];
  /** Summary parts of the reasoning. */
  readonly summary: readonly SummaryTextPart[];
  /** Provider-encrypted reasoning for replay, or null when absent. */
  readonly encryptedContent?: string | null;
}

/** A reference to an earlier item by id instead of repeating it. */
export interface ItemReference extends CanonicalNode, ProviderStateForbidden {
  /** Marks this item as a reference. */
  readonly type: 'item_reference';
  /** Id of the referenced item. */
  readonly id: string;
}

/** A function call requested by the model. */
export interface FunctionCallItem
  extends ItemBase,
    ItemLifecycle<ModelItemStatus>,
    AssistantMessageMember,
    ProviderStateCarrier<GoogleThoughtSignatureReplayState> {
  /** Marks this item as a function call. */
  readonly type: 'function_call';
  /** Id that links this call to its output. */
  readonly callId: string;
  /** Who minted the call id: the provider, or this router when the source gave none. */
  readonly callIdSource: 'provider' | 'router';
  /** Name of the function to call. */
  readonly name: string;
  /** Call arguments as a JSON string. */
  readonly arguments: string;
  /** True when a decoder found that `arguments` does not parse as JSON; omitted otherwise. */
  readonly argumentsMalformed?: boolean;
  /** Namespace the function belongs to, when it has one. */
  readonly namespace?: string;
  /** Opaque description of what invoked this call, as the provider sent it. */
  readonly caller?: JsonObject;
}

/** The result of a function call, sent back to the model. */
export interface FunctionCallOutputItem
  extends ItemBase,
    ItemLifecycle<ModelItemStatus>,
    ProviderStateForbidden {
  /** Marks this item as a function call result. */
  readonly type: 'function_call_output';
  /** Id of the function call this output answers. */
  readonly callId: string;
  /** Result text or an ordered list of content parts. */
  readonly output: string | readonly InputContentPart[];
  /** True when the result reports a failure. Null is carried from a null `is_error` on the Responses wire; encoders treat it like absent. */
  readonly isError?: boolean | null;
  /** Name of the function that was called, when given. */
  readonly name?: string;
  /** Namespace of the function that was called, when given. */
  readonly namespace?: string;
  /** Opaque description of what invoked this call, as the provider sent it. */
  readonly caller?: JsonObject;
  /** A breakpoint on the whole tool result, after its last content part. */
  readonly promptCacheBreakpoint?: PromptCacheBreakpoint;
}

/** A call to a custom tool, which takes free-form text input. */
export interface CustomToolCallItem
  extends ItemBase,
    ItemLifecycle<ModelItemStatus>,
    AssistantMessageMember,
    ProviderStateForbidden {
  /** Marks this item as a custom tool call. */
  readonly type: 'custom_tool_call';
  /** Id that links this call to its output. */
  readonly callId: string;
  /** Who minted the call id: the provider, or this router when the source gave none. */
  readonly callIdSource: 'provider' | 'router';
  /** Name of the custom tool. */
  readonly name: string;
  /** Free-form text input for the tool. */
  readonly input: string;
  /** Namespace the tool belongs to, when it has one. */
  readonly namespace?: string;
  /** Opaque description of what invoked this call, as the provider sent it. */
  readonly caller?: JsonObject;
}

/** The result of a custom tool call, sent back to the model. */
export interface CustomToolCallOutputItem
  extends ItemBase,
    ItemLifecycle<ModelItemStatus>,
    ProviderStateForbidden {
  /** Marks this item as a custom tool call result. */
  readonly type: 'custom_tool_call_output';
  /** Id of the custom tool call this output answers. */
  readonly callId: string;
  /** Result text or an ordered list of content parts. */
  readonly output: string | readonly InputContentPart[];
  /** Opaque description of what invoked this call, as the provider sent it. */
  readonly caller?: JsonObject;
}

/** The item type names used for hosted tool calls and their results. */
export type HostedCallType =
  | 'file_search_call'
  | 'web_search_call'
  | 'computer_call'
  | 'computer_call_output'
  | 'code_interpreter_call'
  | 'image_generation_call'
  | 'mcp_call'
  | 'mcp_list_tools'
  | 'mcp_approval_request'
  | 'mcp_approval_response'
  | 'local_shell_call'
  | 'local_shell_call_output'
  | 'shell_call'
  | 'shell_call_output'
  | 'apply_patch_call'
  | 'apply_patch_call_output'
  | 'tool_search_call'
  | 'tool_search_output'
  | 'program'
  | 'program_output';

/** Base for hosted tool items that sit within an assistant message. */
export interface AssistantHostedItemBase
  extends ItemBase,
    ItemLifecycle<HostedItemStatus>,
    AssistantMessageMember,
    ProviderStateForbidden {}

/** Base for hosted tool items that carry results back, outside an assistant message. */
export interface HostedResultItemBase
  extends ItemBase,
    ItemLifecycle<HostedItemStatus>,
    ProviderStateForbidden {}

/** A file search run by the provider. */
export interface FileSearchCallItem extends AssistantHostedItemBase {
  /** Marks this item as a file search call. */
  readonly type: 'file_search_call';
  /** Search queries issued. */
  readonly queries: readonly string[];
  /** Search results, or null when not returned. */
  readonly results?: readonly JsonObject[] | null;
}
/** A web search run by the provider. */
export interface WebSearchCallItem extends AssistantHostedItemBase {
  /** Marks this item as a web search call. */
  readonly type: 'web_search_call';
  /** The search action, in the provider's shape. */
  readonly action: JsonObject;
}
/** A computer-use action requested by the model. */
export interface ComputerCallItem extends AssistantHostedItemBase {
  /** Marks this item as a computer call. */
  readonly type: 'computer_call';
  /** Id that links this call to its output. */
  readonly callId: string;
  /** The single action requested, in the provider's shape. */
  readonly action?: JsonObject;
  /** A batch of actions requested, in the provider's shape. */
  readonly actions?: readonly JsonObject[];
  /** Safety checks raised for the action, which the output can acknowledge. */
  readonly pendingSafetyChecks: readonly JsonObject[];
}
/** The result of a computer call, a screenshot. */
export interface ComputerCallOutputItem extends HostedResultItemBase {
  /** Marks this item as a computer call result. */
  readonly type: 'computer_call_output';
  /** Id of the computer call this output answers. */
  readonly callId: string;
  /** The screenshot image. */
  readonly output: { readonly source: BinarySource };
  /** Safety checks the caller acknowledged. */
  readonly acknowledgedSafetyChecks?: readonly JsonObject[];
}
/** A code interpreter run by the provider. */
export interface CodeInterpreterCallItem extends AssistantHostedItemBase {
  /** Marks this item as a code interpreter call. */
  readonly type: 'code_interpreter_call';
  /** Id of the container the code ran in. */
  readonly containerId: string;
  /** The code that ran, or null when not returned. */
  readonly code?: string | null;
  /** Run outputs in the provider's shape, or null when not returned. */
  readonly outputs?: readonly JsonObject[] | null;
}
/** An image generation run by the provider. */
export interface ImageGenerationCallItem extends AssistantHostedItemBase {
  /** Marks this item as an image generation call. */
  readonly type: 'image_generation_call';
  /** Generated image data, or null when not returned. */
  readonly result?: string | null;
}
/** A tool call made through a remote MCP server. */
export interface McpCallItem extends AssistantHostedItemBase {
  /** Marks this item as an MCP call. */
  readonly type: 'mcp_call';
  /** Label of the MCP server. */
  readonly serverLabel: string;
  /** Name of the MCP tool. */
  readonly name: string;
  /** Call arguments as a JSON string. */
  readonly arguments: string;
  /** Tool output, or null when there is none. */
  readonly output?: string | null;
  /** Error message, or null when the call did not fail. */
  readonly error?: string | null;
  /** Id of the approval request that gated this call, or null when none did. */
  readonly approvalRequestId?: string | null;
}
/** The tool list fetched from a remote MCP server. */
export interface McpListToolsItem extends AssistantHostedItemBase {
  /** Marks this item as an MCP tool listing. */
  readonly type: 'mcp_list_tools';
  /** Label of the MCP server. */
  readonly serverLabel: string;
  /** Tool definitions the server reported, in the provider's shape. */
  readonly tools: readonly JsonObject[];
  /** Error message, or null when listing did not fail. */
  readonly error?: string | null;
}
/** A request for approval to run an MCP tool. */
export interface McpApprovalRequestItem extends AssistantHostedItemBase {
  /** Marks this item as an MCP approval request. */
  readonly type: 'mcp_approval_request';
  /** Label of the MCP server. */
  readonly serverLabel: string;
  /** Name of the MCP tool awaiting approval. */
  readonly name: string;
  /** Arguments the tool would receive, as a JSON string. */
  readonly arguments: string;
}
/** The caller's answer to an MCP approval request. */
export interface McpApprovalResponseItem extends HostedResultItemBase {
  /** Marks this item as an MCP approval response. */
  readonly type: 'mcp_approval_response';
  /** Id of the approval request this answers. */
  readonly approvalRequestId: string;
  /** True to approve the call, false to deny it. */
  readonly approve: boolean;
  /** Optional reason for the decision, or null when none is given. */
  readonly reason?: string | null;
}
/** A shell command requested through the local shell tool. */
export interface LocalShellCallItem extends AssistantHostedItemBase {
  /** Marks this item as a local shell call. */
  readonly type: 'local_shell_call';
  /** Id that links this call to its output. */
  readonly callId: string;
  /** The command to run, in the provider's shape. */
  readonly action: JsonObject;
}
/** The result of a local shell call. */
export interface LocalShellCallOutputItem extends HostedResultItemBase {
  /** Marks this item as a local shell call result. */
  readonly type: 'local_shell_call_output';
  /** Id of the local shell call this output answers. */
  readonly callId: string;
  /** The command output. */
  readonly output: string;
}
/** A shell command requested through the shell tool. */
export interface ShellCallItem extends AssistantHostedItemBase {
  /** Marks this item as a shell call. */
  readonly type: 'shell_call';
  /** Id that links this call to its output. */
  readonly callId: string;
  /** The commands to run, in the provider's shape. */
  readonly action: JsonObject;
  /** Environment the commands run in, in the provider's shape. */
  readonly environment: JsonValue;
  /** Opaque description of what invoked this call, as the provider sent it. */
  readonly caller?: JsonObject;
  /** The provider's created_by value, when it sent one. */
  readonly createdBy?: string;
}
/** The result of a shell call. */
export interface ShellCallOutputItem extends HostedResultItemBase {
  /** Marks this item as a shell call result. */
  readonly type: 'shell_call_output';
  /** Id of the shell call this output answers. */
  readonly callId: string;
  /** Per-command results, in the provider's shape. */
  readonly output: readonly JsonObject[];
  /** Maximum output length for the call, as the wire's `max_output_length`; the Responses decoder uses 0 when the wire gives none. */
  readonly maxOutputLength: number;
  /** Opaque description of what invoked this call, as the provider sent it. */
  readonly caller?: JsonObject;
  /** The provider's created_by value, when it sent one. */
  readonly createdBy?: string;
}
/** A file patch requested through the apply patch tool. */
export interface ApplyPatchCallItem extends AssistantHostedItemBase {
  /** Marks this item as an apply patch call. */
  readonly type: 'apply_patch_call';
  /** Id that links this call to its output. */
  readonly callId: string;
  /** The patch operation, in the provider's shape. */
  readonly operation: JsonObject;
  /** Opaque description of what invoked this call, as the provider sent it. */
  readonly caller?: JsonObject;
  /** The provider's created_by value, when it sent one. */
  readonly createdBy?: string;
}
/** The result of an apply patch call. */
export interface ApplyPatchCallOutputItem extends HostedResultItemBase {
  /** Marks this item as an apply patch call result. */
  readonly type: 'apply_patch_call_output';
  /** Id of the apply patch call this output answers. */
  readonly callId: string;
  /** Result message, or null when there is none. */
  readonly output?: string | null;
  /** Opaque description of what invoked this call, as the provider sent it. */
  readonly caller?: JsonObject;
  /** The provider's created_by value, when it sent one. */
  readonly createdBy?: string;
}
/** A tool search requested by the model or run by the provider. */
export interface ToolSearchCallItem extends AssistantHostedItemBase {
  /** Marks this item as a tool search call. */
  readonly type: 'tool_search_call';
  /** Null when the provider executes the search itself. */
  readonly callId: string | null;
  /** Where the search runs. `server` marks a provider-executed search; any other string is passed through. */
  readonly execution: string;
  /** Search arguments, in the provider's shape. */
  readonly arguments: JsonValue;
  /** The provider's created_by value, when it sent one. */
  readonly createdBy?: string;
}
/** The tools a tool search returned. */
export interface ToolSearchOutputItem extends HostedResultItemBase {
  /** Marks this item as a tool search result. */
  readonly type: 'tool_search_output';
  /** Id of the tool search call this answers, or null when the wire `call_id` is null. */
  readonly callId: string | null;
  /** Where the search ran. `server` marks a provider-executed search; any other string is passed through. */
  readonly execution: string;
  /** Tool definitions the search found. */
  readonly tools: readonly ToolDefinition[];
  /** The provider's created_by value, when it sent one. */
  readonly createdBy?: string;
  /** Set only when the provider executes the search, which returns this output inside the assistant message. */
  readonly assistantMessageId?: string;
}
/** A program the model wrote to run its tool calls. */
export interface ProgramCallItem extends AssistantHostedItemBase {
  /** Marks this item as a program call. */
  readonly type: 'program';
  /** Id that links this call to its output. */
  readonly callId: string;
  /** The program source. */
  readonly code: string;
  /** Provider fingerprint of the program, as received. */
  readonly fingerprint: string;
}
/** The result of a program call. */
export interface ProgramOutputItem extends HostedResultItemBase {
  /** Marks this item as a program result. */
  readonly type: 'program_output';
  /** Id of the program call this output answers. */
  readonly callId: string;
  /** The program's result text. */
  readonly result: string;
}

/** Any hosted tool call or result item. */
export type HostedCallItem =
  | FileSearchCallItem
  | WebSearchCallItem
  | ComputerCallItem
  | ComputerCallOutputItem
  | CodeInterpreterCallItem
  | ImageGenerationCallItem
  | McpCallItem
  | McpListToolsItem
  | McpApprovalRequestItem
  | McpApprovalResponseItem
  | LocalShellCallItem
  | LocalShellCallOutputItem
  | ShellCallItem
  | ShellCallOutputItem
  | ApplyPatchCallItem
  | ApplyPatchCallOutputItem
  | ToolSearchCallItem
  | ToolSearchOutputItem
  | ProgramCallItem
  | ProgramOutputItem;

/** Tools made available part-way through a conversation by a non-assistant role. */
export interface NonAssistantAdditionalToolsItem extends ItemBase, ProviderStateForbidden {
  /** Marks this item as an additional tools declaration. */
  readonly type: 'additional_tools';
  /** Who declared the tools. */
  readonly role: 'user' | 'system' | 'developer';
  /** The tool definitions added. */
  readonly tools: readonly ToolDefinition[];
}

/** Tools made available part-way through a conversation by the assistant. */
export interface AssistantAdditionalToolsItem
  extends ItemBase,
    ItemLifecycle<ModelItemStatus>,
    AssistantMessageMember,
    ProviderStateForbidden {
  /** Marks this item as an additional tools declaration. */
  readonly type: 'additional_tools';
  /** Marks the declarer as the assistant. */
  readonly role: 'assistant';
  /** The tool definitions added. */
  readonly tools: readonly ToolDefinition[];
}

/** Any additional tools item, from any role. */
export type AdditionalToolsItem =
  | NonAssistantAdditionalToolsItem
  | AssistantAdditionalToolsItem;

/** An OpenAI compaction item standing in for earlier history. */
export interface CompactionItem
  extends ItemBase,
    ItemLifecycle<ModelItemStatus>,
    AssistantMessageMember,
    ProviderStateForbidden {
  /** Marks this item as a compaction. */
  readonly type: 'compaction';
  /** Encrypted compaction payload from the provider. */
  readonly encryptedContent: string;
}
/**
 * Codex durable compaction-history marker. Newer Codex clients can persist
 * this marker without provider-encrypted state; that absence is distinct from
 * an OpenAI `compaction` item, whose encrypted payload is mandatory.
 */
export interface ContextCompactionItem
  extends ItemBase,
    ItemLifecycle<ModelItemStatus>,
    AssistantMessageMember,
    ProviderStateForbidden {
  /** Marks this item as a context compaction marker. */
  readonly type: 'context_compaction';
  /** Encrypted compaction payload, when the client persisted one. */
  readonly encryptedContent?: string;
}
/** A request to compact the conversation so far, carrying the native trigger payload. */
export interface CompactionTriggerItem extends ItemBase, ProviderStateForbidden {
  /** Marks this item as a compaction trigger. */
  readonly type: 'compaction_trigger';
  /** Native trigger fields, emitted onto the wire alongside the item type. */
  readonly payload: JsonObject;
}
/** A native provider block with no structured canonical form, kept for same-dialect replay. */
export interface OpaqueItem extends ItemBase, ProviderStateForbidden {
  /** Marks this item as an opaque native block. */
  readonly type: 'opaque';
  /** Dialect the native block came from. */
  readonly dialect: Dialect;
  /** Native type name of the block in that dialect. */
  readonly nativeType: string;
  /** The complete native block as JSON. */
  readonly data: JsonObject;
  /** Id of the assistant message this block came from, when it came from an assistant envelope. */
  readonly assistantMessageId?: string;
}

/** Items with a structured canonical form. */
export type StructuredItem =
  | MessageItem
  | ReasoningItem
  | FunctionCallItem
  | FunctionCallOutputItem
  | CustomToolCallItem
  | CustomToolCallOutputItem
  | HostedCallItem
  | AdditionalToolsItem
  | CompactionItem
  | ContextCompactionItem;
/** Any item accepted in request input. */
export type InputItem =
  | StructuredItem
  | ItemReference
  | CompactionTriggerItem
  | OpaqueItem;
/** Any item that can appear in a response's output, before an id is required. */
export type OutputCapableItem =
  | AssistantMessageItem
  | ReasoningItem
  | FunctionCallItem
  | FunctionCallOutputItem
  | CustomToolCallItem
  | CustomToolCallOutputItem
  | HostedCallItem
  | AdditionalToolsItem
  | CompactionItem
  | ContextCompactionItem
  | OpaqueItem;
/** An output item with its id assigned. */
export type OutputItem = OutputCapableItem & { readonly id: string };

/** A function the model can call with JSON arguments. */
export interface FunctionTool extends CanonicalNode {
  /** Marks this tool as a function tool. */
  readonly type: 'function';
  /** Name the model uses to call the function. */
  readonly name: string;
  /** What the function does, shown to the model. */
  readonly description?: string | null;
  /** General object-form JSON Schema. Omission, null, and every object shape are distinct. */
  readonly parameters?: JsonObject | null;
  /** Whether arguments must match `parameters` exactly. Omitted or null leaves it to the provider. */
  readonly strict?: boolean | null;
  /** JSON Schema for the function's result, separate from the argument schema in `parameters`. Only the OpenAI Responses codecs carry it; the Anthropic, Google and Chat Completions encoders reject a non-null value as unsupported. */
  readonly outputSchema?: JsonObject | null;
  /** Callers allowed to invoke the function, each `direct` or `programmatic`. Written to the Responses wire as `allowed_callers`; the Anthropic, Google and Chat Completions encoders reject a non-null value as unsupported. */
  readonly allowedCallers?: readonly ('direct' | 'programmatic')[] | null;
  /** Written to the Responses wire as `defer_loading`; the Anthropic, Google and Chat Completions encoders reject a non-null value as unsupported. */
  readonly deferLoading?: boolean | null;
  /** A breakpoint after this definition, caching the tool list up to it. */
  readonly promptCacheBreakpoint?: PromptCacheBreakpoint;
}
/** A tool the model calls with free-form input rather than JSON arguments. */
export interface CustomTool extends CanonicalNode {
  /** Marks this tool as a custom tool. */
  readonly type: 'custom';
  /** Name the model uses to call the tool. */
  readonly name: string;
  /** What the tool does, shown to the model. */
  readonly description?: string | null;
  /** Native description of the input format the tool accepts. */
  readonly format?: JsonObject | null;
}
/** A provider-run web search tool. */
export interface WebSearchTool extends CanonicalNode {
  /** Marks this tool as a web search tool, in its current or preview spelling. */
  readonly type: 'web_search' | 'web_search_preview';
  /** How much search context the provider gathers. */
  readonly searchContextSize?: 'low' | 'medium' | 'high';
  /** Approximate user location used to localize results, as native JSON. */
  readonly userLocation?: JsonObject | null;
  /** Native search filters, such as allowed domains. */
  readonly filters?: JsonObject | null;
}
/** A provider-run search over uploaded files in vector stores. */
export interface FileSearchTool extends CanonicalNode {
  /** Marks this tool as a file search tool. */
  readonly type: 'file_search';
  /** Ids of the vector stores to search. */
  readonly vectorStoreIds: readonly string[];
  /** Maximum number of results the search returns. */
  readonly maxNumResults?: number;
  /** Native options controlling how results are ranked. */
  readonly rankingOptions?: JsonObject;
  /** Native filters restricting which files are searched. */
  readonly filters?: JsonObject | null;
}
/** A tool that lets the model drive a computer through screenshots and actions. */
export interface ComputerTool extends CanonicalNode {
  /** Marks this tool as a computer tool, in its current or preview spelling. */
  readonly type: 'computer' | 'computer_use_preview';
  /** Width of the display in pixels. */
  readonly displayWidth: number;
  /** Height of the display in pixels. */
  readonly displayHeight: number;
  /** Kind of environment being controlled, as the provider names it. */
  readonly environment: string;
}
/** A provider-run sandbox where the model can write and run code. */
export interface CodeInterpreterTool extends CanonicalNode {
  /** Marks this tool as a code interpreter tool. */
  readonly type: 'code_interpreter';
  /** Id of an existing container, or an automatic container optionally seeded with file ids. */
  readonly container: string | { readonly type: 'auto'; readonly fileIds?: readonly string[] };
}
/** A provider-run image generation tool. */
export interface ImageGenerationTool extends CanonicalNode {
  /** Marks this tool as an image generation tool. */
  readonly type: 'image_generation';
  /** Image model to use, as the provider names it. */
  readonly model?: string;
  /** Requested image quality, as the provider spells it. */
  readonly quality?: string;
  /** Requested image size, as the provider spells it. */
  readonly size?: string;
  /** Requested image file format. */
  readonly outputFormat?: string;
  /** Compression level for formats that support it. */
  readonly outputCompression?: number;
  /** Requested background treatment, such as transparent or opaque. */
  readonly background?: string;
  /** How closely the output should follow the input image's details. */
  readonly inputFidelity?: string;
  /** Moderation level to apply to generated images. */
  readonly moderation?: string;
}
/** A remote MCP server whose tools the model can call. */
export interface McpTool extends CanonicalNode {
  /** Marks this tool as an MCP server tool. */
  readonly type: 'mcp';
  /** Label identifying the server in requests and in calls the model makes. */
  readonly serverLabel: string;
  /** URL of the MCP server. Absent when a connector id is used instead. */
  readonly serverUrl?: string;
  /** Id of a provider-hosted connector, used in place of a server URL. */
  readonly connectorId?: string;
  /** Credential for the server, held as a transient sensitive reference rather than cleartext. */
  readonly authorization?: SensitiveReference;
  /** Extra headers sent to the server; each value is a sensitive reference. */
  readonly headers?: Readonly<Record<string, SensitiveReference>>;
  /** Tool names the model may use, or a native filter object. Absent means all of the server's tools. */
  readonly allowedTools?: readonly string[] | JsonObject;
  /** Approval policy for the server's tool calls, as a mode string or a native per-tool object. */
  readonly requireApproval?: string | JsonObject;
}
/** A tool that lets the model run shell commands on the caller's machine. */
export interface LocalShellTool extends CanonicalNode {
  /** Marks this tool as a local shell tool. */
  readonly type: 'local_shell';
}
/** Tool types carried as a type plus a native config object. */
export type ConfiguredHostedToolType =
  | 'local_shell'
  | 'function_shell'
  | 'apply_patch'
  | 'programmatic'
  | 'namespace'
  | 'tool_search'
  | 'deferred';
/** A tool known only by its type and a native config object. */
export interface ConfiguredHostedTool<T extends Exclude<ConfiguredHostedToolType, 'local_shell'>>
  extends CanonicalNode {
  /** The tool type. */
  readonly type: T;
  /** Native configuration for this tool, as JSON. */
  readonly config: JsonObject;
}
/** A tool run or configured by the provider rather than called as a function. */
export type HostedTool =
  | WebSearchTool
  | FileSearchTool
  | ComputerTool
  | CodeInterpreterTool
  | ImageGenerationTool
  | McpTool
  | LocalShellTool
  | ConfiguredHostedTool<'function_shell'>
  | ConfiguredHostedTool<'apply_patch'>
  | ConfiguredHostedTool<'programmatic'>
  | ConfiguredHostedTool<'namespace'>
  | ConfiguredHostedTool<'tool_search'>
  | ConfiguredHostedTool<'deferred'>;
/** Any tool that can appear in a request. */
export type ToolDefinition = FunctionTool | CustomTool | HostedTool;
/** The tool, or the MCP server, that a tool choice points at. */
export type ToolChoiceTarget =
  | { readonly type: 'function' | 'custom'; readonly name: string }
  | { readonly type: 'mcp'; readonly serverLabel: string; readonly name?: string }
  | { readonly type: 'file_search' | 'web_search' | 'web_search_preview' | 'computer' |
      'computer_use_preview' | 'code_interpreter' | 'image_generation' | 'local_shell' |
      'function_shell' | 'apply_patch' | 'programmatic' | 'namespace' | 'tool_search' | 'deferred' };
/** Tool selection: a mode string, an allowed-tools restriction, or one specific target. */
export type ToolChoice =
  | 'none'
  | 'auto'
  | 'required'
  | { readonly type: 'allowed_tools'; readonly mode: 'auto' | 'required'; readonly tools: readonly ToolChoiceTarget[] }
  | ToolChoiceTarget;

/** Breakdown of input tokens counted in `Usage.inputTokens`. */
export interface InputUsageDetails extends CanonicalNode {
  /** Input tokens served from the prompt cache. */
  readonly cachedTokens?: number;
  /** Input tokens written to the prompt cache. */
  readonly cacheWriteTokens?: number;
  /** Input tokens counted for tool-use prompts, a subset of `Usage.inputTokens`. The Google decoder fills it from the tool-use prompt count. */
  readonly toolUseTokens?: number;
}
/** Breakdown of output tokens counted in `Usage.outputTokens`. */
export interface OutputUsageDetails extends CanonicalNode {
  /** Output tokens spent on reasoning. */
  readonly reasoningTokens?: number;
  /** Predicted output tokens that appeared in the final output. */
  readonly acceptedPredictionTokens?: number;
  /** Predicted output tokens that did not appear in the final output. */
  readonly rejectedPredictionTokens?: number;
  /** Output tokens for the visible answer, excluding reasoning. */
  readonly answerTokens?: number;
}
/** Token counts for one response or invocation. */
export interface Usage extends CanonicalNode {
  /** Tokens in the input, including cached and cache-write tokens. */
  readonly inputTokens: number;
  /** Tokens generated, including reasoning tokens. */
  readonly outputTokens: number;
  /** Input plus output tokens. Validation rejects any other value. */
  readonly totalTokens: number;
  /** Breakdown of the input tokens. Each count is a subset of `inputTokens`. */
  readonly inputTokensDetails?: InputUsageDetails;
  /** Breakdown of the output tokens. Each count is a subset of `outputTokens`. */
  readonly outputTokensDetails?: OutputUsageDetails;
}
/** Provider-neutral reason a generation ended. */
export type PortableTerminationReason =
  | 'stop'
  | 'length'
  | 'tool_calls'
  | 'content_filter'
  | 'error'
  | 'cancelled'
  | 'pause'
  | 'unknown';
/** Why generation ended, as a portable reason plus the provider's own detail. */
export interface Termination extends CanonicalNode {
  /** Portable reason generation ended. */
  readonly reason: PortableTerminationReason;
  /** The provider's own stop reason, as it spelled it. */
  readonly nativeReason?: string | null;
  /** The stop sequence that ended generation, when one did. */
  readonly stopSequence?: string | null;
  /** Additional native termination details as JSON. */
  readonly details?: JsonObject;
}
/** An error reported on a response. */
export interface ResponseError extends CanonicalNode {
  /** Machine-readable error code. */
  readonly code: string;
  /** Human-readable error message. */
  readonly message: string;
  /** Name of the request parameter that caused the error, when there is one. */
  readonly param?: string | null;
}
/** One complete model response in canonical form. */
export interface CanonicalResponse extends ResponseControls {
  /** Router-assigned response id, used for public responses and chaining. */
  readonly id: string;
  /** The provider's own response id, when it supplied one. */
  readonly providerResponseId?: string | null;
  /** Marks this object as a response. */
  readonly object: 'response';
  /** Provider that produced the response. */
  readonly provider: string;
  /** Model that produced the response. */
  readonly model: string;
  /** Creation time in seconds since the Unix epoch. */
  readonly createdAt: number;
  /** Completion time in seconds since the Unix epoch. Absent or null when the provider reported none. */
  readonly completedAt?: number | null;
  /** Lifecycle status of the response. */
  readonly status: ResponseStatus;
  /** Output items in order. */
  readonly output: readonly OutputItem[];
  /** Token usage for this response. Absent or null when not reported. */
  readonly usage?: Usage | null;
  /** Error details when the response failed. */
  readonly error?: ResponseError | null;
  /** Native details about why the response is incomplete. */
  readonly incompleteDetails?: JsonObject | null;
  /** Why generation ended. */
  readonly termination?: Termination | null;
  /** Instructions reported on the response, as text or items. The OpenAI Responses decoder does not fill it; the public Responses encoder writes it out when present. */
  readonly instructions?: string | readonly InputItem[] | null;
  /** Id of the earlier response this one continues. */
  readonly previousResponseId?: string | null;
  /** The conversation this response belongs to. */
  readonly conversation?: ConversationReference | null;
  /** The `store` setting reported on the response. The OpenAI Responses decoder does not fill it. */
  readonly store?: boolean | null;
  /** The `background` setting reported on the response. The OpenAI Responses decoder does not fill it. */
  readonly background?: boolean | null;
  /** The `truncation` setting reported on the response. The OpenAI Responses decoder does not fill it. */
  readonly truncation?: 'auto' | 'disabled' | null;
  /** Reference to the stored prompt template used. */
  readonly prompt?: PromptReference | null;
  /** End-user identifier attached to the request. */
  readonly user?: string | null;
  /** Provider-specific options attached to the response. */
  readonly providerOptions?: ProviderOptions;
}
/** Metadata that belongs to a whole wire invocation rather than to one candidate response. */
export interface InvocationMetadata extends CanonicalNode {
  /** Id of the invocation. A stream's invocation metadata must carry it before any other field. */
  readonly id: string;
  /** The provider's own top-level id, when it supplied one. */
  readonly providerInvocationId?: string | null;
  /** Model reported for the invocation. */
  readonly model?: string | null;
  /** Creation time in seconds since the Unix epoch. */
  readonly createdAt?: number | null;
  /** Aggregate usage for the whole invocation. When a result has more than one response, validation rejects usage on the responses themselves. */
  readonly usage?: Usage | null;
  /** Fidelity decision for the invocation. */
  readonly fidelity?: FidelityDecision;
}
/** Invocation metadata observed so far while decoding a stream; every field is optional. */
export interface InvocationMetadataDelta extends CanonicalNode {
  /** Invocation id, once known. */
  readonly id?: string;
  /** The provider's own top-level id, once known. */
  readonly providerInvocationId?: string | null;
  /** Model reported for the invocation. */
  readonly model?: string | null;
  /** Creation time in seconds since the Unix epoch. */
  readonly createdAt?: number | null;
  /** Aggregate usage for the whole invocation. */
  readonly usage?: Usage | null;
  /** Fidelity decision for the invocation. */
  readonly fidelity?: FidelityDecision;
}
/** Where one response sits among the candidates of a multi-response invocation. */
export interface ResponseCoordinate {
  /** Index of the response in `ModelInvocationResult.responses`. */
  readonly responseIndex: number;
  /** Index of the logical input. The codecs in this repository set it to zero. */
  readonly inputIndex: number;
  /** Index of the candidate within that input, such as a Gemini candidate's index. */
  readonly candidateIndex: number;
}
/** The result of one model call: one or more responses, each with a coordinate. */
export interface ModelInvocationResult extends CanonicalNode {
  /** Invocation-level metadata. Required when there is more than one response. */
  readonly invocation?: InvocationMetadata;
  /** Fidelity decision made before dispatch. */
  readonly fidelity?: FidelityDecision;
  /** The candidate responses. */
  readonly responses: readonly CanonicalResponse[];
  /** One coordinate per response, in the same order as `responses`. */
  readonly coordinates: readonly ResponseCoordinate[];
}

/** Fields shared by every streaming event. */
export interface EventBase extends CanonicalNode {
  /** Event type name. */
  readonly type: string;
  /** Sequence number of the event. The stream accumulator rejects an event whose number does not exceed the previous one. */
  readonly sequenceNumber: number;
  /** Id of the response the event belongs to. */
  readonly responseId: string;
  /** Obfuscation string carried by the event. The public Responses encoder rejects an event that has one. */
  readonly obfuscation?: string;
}
/** An event reporting a change in a response's lifecycle status. */
export interface ResponseLifecycleEvent extends EventBase {
  /** Lifecycle transition the event reports. */
  readonly type:
    | 'response.created'
    | 'response.queued'
    | 'response.in_progress'
    | 'response.completed'
    | 'response.incomplete'
    | 'response.failed';
  /** The response as of this event. */
  readonly response: CanonicalResponse;
}
/** An event reporting that an output item was added or finished. */
export interface OutputItemEvent extends EventBase {
  /** Whether the item was added or is done. */
  readonly type: 'response.output_item.added' | 'response.output_item.done';
  /** Position of the item in the response output. */
  readonly outputIndex: number;
  /** The item as of this event. */
  readonly item: OutputItem;
}
/** An event reporting that a content part was added or finished. */
export interface ContentPartEvent extends EventBase {
  /** Whether the part was added or is done. */
  readonly type: 'response.content_part.added' | 'response.content_part.done';
  /** Id of the item holding the part. */
  readonly itemId: string;
  /** Position of the item in the response output. */
  readonly outputIndex: number;
  /** Position of the part within the item's content. */
  readonly contentIndex: number;
  /** The content part as of this event. */
  readonly part: OutputContentPart;
}
/** An event carrying output text, as an increment or as the finished text. */
export interface TextDeltaEvent extends EventBase {
  /** Whether this is a text increment or the finished text. */
  readonly type: 'response.output_text.delta' | 'response.output_text.done';
  /** Id of the item holding the text. */
  readonly itemId: string;
  /** Position of the item in the response output. */
  readonly outputIndex: number;
  /** Position of the text part within the item's content. */
  readonly contentIndex: number;
  /** The new text, on a delta event. */
  readonly delta?: string;
  /** The complete text, on a done event. */
  readonly text?: string;
  /** Token log probabilities for the text. */
  readonly logprobs?: readonly TokenLogprob[];
}
/** An event carrying refusal text, as an increment or as the finished text. */
export interface RefusalDeltaEvent extends EventBase {
  /** Whether this is a refusal increment or the finished refusal. */
  readonly type: 'response.refusal.delta' | 'response.refusal.done';
  /** Id of the item holding the refusal. */
  readonly itemId: string;
  /** Position of the item in the response output. */
  readonly outputIndex: number;
  /** Position of the refusal part within the item's content. */
  readonly contentIndex: number;
  /** The new refusal text, on a delta event. */
  readonly delta?: string;
  /** The complete refusal text, on a done event. */
  readonly refusal?: string;
}
/** An event carrying reasoning or reasoning summary text, as an increment or finished text. */
export interface ReasoningDeltaEvent extends EventBase {
  /** Whether this carries reasoning text or summary text, and whether it is an increment or finished. */
  readonly type:
    | 'response.reasoning_text.delta'
    | 'response.reasoning_text.done'
    | 'response.reasoning_summary_text.delta'
    | 'response.reasoning_summary_text.done';
  /** Id of the reasoning item. */
  readonly itemId: string;
  /** Position of the item in the response output. */
  readonly outputIndex: number;
  /** Position of the part within the item's content. */
  readonly contentIndex: number;
  /** Position of the summary part. The accumulator uses it on summary text events and falls back to `contentIndex` when it is absent. */
  readonly summaryIndex?: number;
  /** The new text, on a delta event. */
  readonly delta?: string;
  /** The complete text, on a done event. */
  readonly text?: string;
}
/** An event reporting that a reasoning summary part was added or finished. */
export interface ReasoningSummaryPartEvent extends EventBase {
  /** Whether the summary part was added or is done. */
  readonly type: 'response.reasoning_summary_part.added' | 'response.reasoning_summary_part.done';
  /** Id of the reasoning item. */
  readonly itemId: string;
  /** Position of the item in the response output. */
  readonly outputIndex: number;
  /** Position of the summary part within the item. */
  readonly summaryIndex: number;
  /** The summary part as of this event. */
  readonly part: SummaryTextPart;
}
/** An event carrying audio data, as an increment or as the finished audio. */
export interface AudioDeltaEvent extends EventBase {
  /** Whether this is an audio increment or the finished audio. */
  readonly type: 'response.audio.delta' | 'response.audio.done';
  /** Id of the item holding the audio. */
  readonly itemId: string;
  /** Position of the item in the response output. */
  readonly outputIndex: number;
  /** Position of the audio part within the item's content. */
  readonly contentIndex: number;
  /** The new audio data, on a delta event. */
  readonly delta?: string;
  /** The complete audio data, on a done event. */
  readonly audio?: string;
}
/** An event carrying an audio transcript, as an increment or as the finished transcript. */
export interface AudioTranscriptDeltaEvent extends EventBase {
  /** Whether this is a transcript increment or the finished transcript. */
  readonly type: 'response.audio.transcript.delta' | 'response.audio.transcript.done';
  /** Id of the item holding the audio. */
  readonly itemId: string;
  /** Position of the item in the response output. */
  readonly outputIndex: number;
  /** Position of the audio part within the item's content. */
  readonly contentIndex: number;
  /** The new transcript text, on a delta event. */
  readonly delta?: string;
  /** The complete transcript, on a done event. */
  readonly transcript?: string;
}
/** Streams or finishes the payload of a function, custom tool, MCP or code interpreter call. */
export interface ToolPayloadDeltaEvent extends EventBase {
  /** Selects which tool payload this event carries and whether it is a delta or the final value. */
  readonly type:
    | 'response.function_call_arguments.delta'
    | 'response.function_call_arguments.done'
    | 'response.custom_tool_call_input.delta'
    | 'response.custom_tool_call_input.done'
    | 'response.mcp_call_arguments.delta'
    | 'response.mcp_call_arguments.done'
    | 'response.code_interpreter_call_code.delta'
    | 'response.code_interpreter_call_code.done';
  /** Id of the output item whose payload this event updates. */
  readonly itemId: string;
  /** Position of the item in the response's output list. */
  readonly outputIndex: number;
  /** Function name. Required on response.function_call_arguments.done, where the accumulator requires it to match the call, and rejected on every other type. */
  readonly name?: string;
  /** Fragment appended to the payload; required on delta events. */
  readonly delta?: string;
  /** Complete payload that replaces the accumulated one; required on done events. */
  readonly value?: string;
}
/** Adds an annotation, such as a citation, to an output text part. */
export interface AnnotationAddedEvent extends EventBase {
  /** Marks this event as an annotation added to an output text part. */
  readonly type: 'response.output_text.annotation.added';
  /** Id of the output item that holds the annotated part. */
  readonly itemId: string;
  /** Position of the item in the response's output list. */
  readonly outputIndex: number;
  /** Position of the annotated part within the item's content. */
  readonly contentIndex: number;
  /** Position of the annotation in the part's annotation list; it may not leave a gap. */
  readonly annotationIndex: number;
  /** The annotation to store at annotationIndex. */
  readonly annotation: Annotation;
}
/** Reports progress of a hosted tool call without changing the accumulated response. */
export interface HostedToolProgressEvent extends EventBase {
  /** Marks this event as a progress report from a hosted tool call. */
  readonly type: 'response.hosted_tool.progress';
  /** Id of the output item for the hosted tool call. */
  readonly itemId: string;
  /** Position of the item in the response's output list. */
  readonly outputIndex: number;
  /** Type of hosted call this progress belongs to. */
  readonly family: HostedCallType;
  /** Event type the provider sent for this progress report. */
  readonly nativeEventType: string;
  /** Provider's progress status. The OpenAI Responses decoder sets it to the part of the event type after the call family. */
  readonly status?: string;
  /** The provider's event body as JSON; the OpenAI Responses decoder keeps the whole event here. */
  readonly payload?: JsonObject;
}
/** Attaches provider replay state, such as a signature, to an item or content part already in the stream. */
export interface ProviderReplayStateEvent extends EventBase {
  /** Marks this event as provider replay state added to an item or content part. */
  readonly type: 'response.provider_replay_state.added';
  /** Id of the output item that receives the state. */
  readonly itemId: string;
  /** Position of the item in the response's output list. */
  readonly outputIndex: number;
  /** Position of the content part that receives the state; absent when the item itself does. */
  readonly contentIndex?: number;
  /** The replay state to attach. A target that already holds state rejects a second one. */
  readonly state: ProviderReplayState;
}
/** Reports an error that ends the stream. */
export interface ResponseErrorEvent extends EventBase {
  /** Marks this event as a stream error. */
  readonly type: 'error';
  /** The error that ended the stream. The accumulator treats it as terminal and refuses to produce a response. */
  readonly error: ResponseError;
}
/** Carries a provider event that has no canonical form; the accumulator ignores it. */
export interface OpaqueStreamEvent extends EventBase {
  /** Marks this event as a provider event carried unchanged. */
  readonly type: 'opaque';
  /** Dialect the event was received in. */
  readonly dialect: Dialect;
  /** The provider's own event type. */
  readonly nativeType: string;
  /** The provider's event body as JSON. */
  readonly data: JsonObject;
}
/** Every event a single response stream can carry, discriminated by `type`. */
export type CanonicalStreamEvent =
  | ResponseLifecycleEvent
  | OutputItemEvent
  | ContentPartEvent
  | TextDeltaEvent
  | RefusalDeltaEvent
  | ReasoningDeltaEvent
  | ReasoningSummaryPartEvent
  | AudioDeltaEvent
  | AudioTranscriptDeltaEvent
  | ToolPayloadDeltaEvent
  | AnnotationAddedEvent
  | HostedToolProgressEvent
  | ProviderReplayStateEvent
  | ResponseErrorEvent
  | OpaqueStreamEvent;
/** Existing per-candidate event envelope. Its field shape remains unchanged. */
export interface CandidateModelStreamEvent extends CanonicalNode {
  /** Position of this event's response in the invocation result's responses list. */
  readonly responseIndex: number;
  /** Index of the input this response answers. */
  readonly inputIndex: number;
  /** Index of the candidate among those generated for that input. */
  readonly candidateIndex: number;
  /** Invocation metadata observed with this event. Deltas merge, and an id must be seen before any other field. */
  readonly invocation?: InvocationMetadataDelta;
  /** Fidelity decision for the request. The core run loop sets it on the first event it passes on and replaces it on later events that already carry one. */
  readonly fidelity?: FidelityDecision;
  /** The response stream event for this candidate. */
  readonly event: CanonicalStreamEvent;
}
/** Provider-neutral terminal for an invocation with no candidate coordinate. */
export interface InvocationCompletedModelStreamEvent extends CanonicalNode {
  /** Terminal event; its sequence number is 0 and its result holds no responses or coordinates. */
  readonly event: {
    readonly type: 'invocation.completed';
    readonly sequenceNumber: number;
    readonly result: ModelInvocationResult;
  };
  /** Fidelity decision for the invocation, when present. */
  readonly fidelity?: FidelityDecision;
}
/** One event of a model invocation stream: a candidate event or the invocation terminal. */
export type ModelStreamEvent = CandidateModelStreamEvent | InvocationCompletedModelStreamEvent;
/** True for a per-candidate event and false for the invocation terminal. */
export function isCandidateModelStreamEvent(value: ModelStreamEvent): value is CandidateModelStreamEvent {
  return value.event.type !== 'invocation.completed';
}

/** A decoded canonical value together with the fidelity issues recorded while decoding. */
export interface DecodeResult<T> {
  /** Canonical value decoded from the wire body. */
  readonly value: T;
  /** Fidelity issues recorded while decoding; they did not stop the decode. */
  readonly warnings: readonly FidelityIssue[];
}

/** Name of a request semantic that constraint and degradation predicates test; profiles may define their own. */
export type ProviderRequestFeature =
  | 'reasoning.manual'
  | 'reasoning.adaptive'
  | 'reasoning.manual_budget'
  | 'reasoning.display'
  | 'reasoning.display_omitted'
  | 'reasoning.encrypted_replay'
  | 'tool_choice.auto'
  | 'tool_choice.none'
  | 'tool_choice.required'
  | 'tool_choice.named'
  | 'tool_calls.parallel'
  | 'prompt_cache.transport_hint'
  | 'text.verbosity'
  | 'structured_output.grammar'
  | 'structured_output.native'
  | 'structured_output.synthetic_forced_tool'
  | (string & {});

/** A condition over the feature set of a planned request. Every clause that is present must hold. */
export interface ProviderConstraintPredicate {
  /** Every listed feature must be present. */
  readonly all?: readonly ProviderRequestFeature[];
  /** At least one listed feature must be present. */
  readonly any?: readonly ProviderRequestFeature[];
  /** No listed feature may be present. */
  readonly none?: readonly ProviderRequestFeature[];
}

/** A profile rule that makes a request unsupported when its predicate matches. */
export interface ProviderConstraint {
  /** Stable public diagnostic code; never include a model ID or request value. */
  readonly code: `provider.constraint.${string}`;
  /** Condition under which the constraint applies. */
  readonly when: ProviderConstraintPredicate;
  /** Always unsupported; a profile with any other value fails validation. */
  readonly fidelity: 'unsupported';
  /** What the resulting fidelity issue reports. */
  readonly diagnostic: {
    readonly path: string;
    readonly relatedPaths?: readonly string[];
    readonly feature: string;
    readonly reason: string;
  };
}

/** Fidelity report for a planned provider request, plus the semantics that request uses. */
export interface ProviderRequestAnalysis extends FidelityReport {
  /** Semantics of the exact wire request the provider mapping plans to emit. */
  readonly features: ReadonlySet<ProviderRequestFeature>;
}

/** How a provider reports token usage, so it can be normalized to canonical totals. */
export interface ProviderUsageSemantics {
  /** Whether reported input tokens already include cached tokens (cache_inclusive) or exclude them (cache_exclusive). */
  readonly inputTokens: 'cache_inclusive' | 'cache_exclusive';
  /** Whether reported output tokens include reasoning tokens, exclude them, or must be inferred from the reported total. */
  readonly outputTokens: 'reasoning_inclusive' | 'reasoning_exclusive' | 'infer_from_total';
  /** Whether streamed usage snapshots are running totals that replace earlier values, or increments that are added. */
  readonly streaming: 'cumulative' | 'delta';
}

/** The reasoning efforts a provider accepts. An effort not declared here is unsupported. */
export interface ProviderReasoningEffortSemantics {
  /** Named efforts accepted as written. */
  readonly named?: readonly Exclude<ReasoningEffort, number>[];
  /** Range of numeric efforts accepted, inclusive at both ends. */
  readonly numeric?: {
    readonly minimum: number;
    readonly maximum: number;
    readonly integer?: boolean;
  };
}

/** What a provider requires of a function tool's input schema. */
export interface ProviderFunctionInputSchemaSemantics {
  /** With required, a function tool that has no parameters schema is unsupported. */
  readonly presence: 'optional' | 'required';
  /** With non_null, a function tool whose parameters schema is null is unsupported. */
  readonly nullability: 'nullable' | 'non_null';
  /** With object, a parameters schema whose top-level type is not the literal object is unsupported. */
  readonly topLevel: 'general_json_schema' | 'object';
}

/** What the router knows about one provider wire format: its capabilities, limits and usage semantics. */
export interface ProviderProfile {
  /** Unique id of the profile; fidelity decisions and egress targets refer to it. */
  readonly id: string;
  /** Name of the provider this profile describes. */
  readonly provider: string;
  /** Wire dialect the provider speaks. */
  readonly dialect: Dialect;
  /** Provider-scoped domain whose deployments may resume the same open continuation. */
  readonly continuationDomain?: string;
  /** Fidelity the provider offers for each named capability, such as function_tools. */
  readonly capabilities: Readonly<Record<string, Fidelity>>;
  /** Rules that make matching requests unsupported, evaluated in declaration order. */
  readonly constraints?: readonly ProviderConstraint[];
  /** Compromises the profile allows under a best-effort policy; strict policy never applies them. */
  readonly degradations?: readonly ProviderDegradationRule[];
  /** How the provider counts input, output and streamed usage. */
  readonly usage: ProviderUsageSemantics;
  /** Reasoning efforts the provider accepts. When absent, any explicit effort is unsupported. */
  readonly reasoningEffort?: ProviderReasoningEffortSemantics;
  /** Requirements on function tool input schemas. Required when function_tools is not unsupported. */
  readonly functionInputSchema?: ProviderFunctionInputSchemaSemantics;
}

/** A profile rule that turns a matching unsupported issue into a visible, approved compromise. */
export interface ProviderDegradationRule {
  /** Stable diagnostic code; must be unique within the profile. */
  readonly code: `provider.degradation.${string}`;
  /** Condition under which the rule applies. */
  readonly when: ProviderConstraintPredicate;
  /** Canonical request path the compromise affects, starting with `$`. Profile validation rejects a path with a segment naming mandatory semantics such as tools or ids, except the advisory reasoning summary, mode and display leaves. A forward_unhonoured rule must use the fixed path of one of a closed list of codes. */
  readonly path: string;
  /** Further paths that the same compromise covers. */
  readonly relatedPaths?: readonly string[];
  /** Name of the feature that is compromised. */
  readonly feature: string;
  /** How the request is changed: the value is omitted, approximated, replaced by the provider default, forwarded unhonoured, or serialized. */
  readonly action: FidelityDegradationAction;
  /** Only advisory rules may target the reasoning summary, mode and display paths; forward_unhonoured rules must be operational. Validation rejects any other value. */
  readonly semantic: 'advisory' | 'operational';
  /** Identifier of the canonical semantic that is given up. */
  readonly source: string;
  /** Identifier of what the provider does instead, when there is one. */
  readonly target?: string;
  /** Why the compromise is acceptable, shown in the degradation report. */
  readonly reason: string;
}

/** The deployment and model a continuation is pinned to. */
export interface ProviderContinuationTarget {
  /** Id of the deployment that produced the continuation. */
  readonly originDeploymentId: string;
  /** Id of the provider profile, or the provider name when the route has no profile. */
  readonly providerProfileId: string;
  /** Name of the provider. */
  readonly provider: string;
  /** Domain whose deployments may resume the continuation; a route matches a lease on this, the provider and the model. */
  readonly continuationDomain: string;
  /** Model the provider ran. */
  readonly model: string;
}

/** Why a response can be continued: client tool calls, a provider pause, or a provider handle. */
export type ContinuationReason =
  | 'client_tool_calls'
  | 'provider_pause'
  | 'provider_continuation_handle';

/** Key a follow-up request presents to find its lease: a tool call id or a provider handle. */
export type ContinuationLookupKey =
  | { readonly type: 'tool_call'; readonly callId: string }
  | { readonly type: 'provider_handle'; readonly provider: string; readonly handle: string };

/** A function call kept with its provider state so a later request can replay it. */
export interface ContinuationToolCallReplay {
  /** Marks this record as a function call. */
  readonly type: 'function_call';
  /** Id of the function call; matches a tool_call lookup key on the same lease. */
  readonly callId: string;
  /** Name of the function that was called. */
  readonly name: string;
  /** The call's arguments as a JSON string. */
  readonly arguments: string;
  /** Google thought signature to replay with the call; exactly one entry. */
  readonly providerState: readonly [GoogleThoughtSignatureReplayState];
}

/** Owned native replay evidence. Digests carry no prompt or provider replay payload. */
export interface ContinuationNativeWitnessBlock {
  /** Handle of the provider_handle lookup key this block proves; has the form native-witness:sha256:<hex>. */
  readonly lookupHandle: string;
  /** Target that served this block, recorded as observed when the block was produced. */
  readonly segmentTarget: ProviderContinuationTarget;
  /** Sha256 digest of the block, as sha256:<hex>. */
  readonly blockDigest: string;
  /** Sha256 digest of the request prefix and the conversation up to this block, leaving out fallback boundary blocks, as sha256:<hex>. */
  readonly echoPrefixDigest: string;
}

/** Digest evidence that native provider history was produced by this router, kept in place of the history itself. */
export interface ContinuationNativeWitness {
  /** Witness format version; always 1. */
  readonly version: 1;
  /** Target of the primary the turn was dispatched to; a later request is accepted only when it resolves to a member whose primary has this target. */
  readonly dispatchTarget: ProviderContinuationTarget;
  /** Content digest of the router configuration the turn ran under, as sha256:<hex>; a later request must present the same one. */
  readonly authorityDigest: string;
  /** Sha256 digest of the dispatch primary's provider account identity (API id, origin, tenant, credential resolver reference and slots), as sha256:<hex>; a later request must match it. */
  readonly accountDigest: string;
  /** Evidence blocks, at most 64. Each must match a provider_handle key on the lease. */
  readonly blocks: readonly ContinuationNativeWitnessBlock[];
}

/** A stored record that lets a later request resume an open turn on the same deployment. */
export interface ProviderContinuationLease {
  /** Lease format version; always 1. */
  readonly schemaVersion: 1;
  /** Id of the lease; the in-memory store replaces an existing lease that has the same id. */
  readonly leaseId: string;
  /** Key of the caller that owns the lease; lookups only see leases with the same owner. */
  readonly ownerKey: string;
  /** Public model group the request used; lookups only see leases for the same group. */
  readonly publicModelGroup: string;
  /** Effective authority that issued a detached router lease. */
  readonly routerAuthority?: string;
  /** Where the turn must be resumed. */
  readonly target: ProviderContinuationTarget;
  /** An opaque credential pin for the exact deployment when its host requires one. */
  readonly credentialAffinity?: string;
  /** Why the turn is open. */
  readonly reason: ContinuationReason;
  /** Lookup keys that find this lease. The in-memory store requires at least one. */
  readonly keys: readonly ContinuationLookupKey[];
  /** Function calls to replay with their provider state. Each must match a tool_call key. */
  readonly replayItems?: readonly ContinuationToolCallReplay[];
  /** Digest evidence for native provider history, when the turn has any. */
  readonly nativeWitness?: ContinuationNativeWitness;
  /** Time the lease was created, in milliseconds since the Unix epoch. */
  readonly createdAt: number;
  /** Time the lease expires, in milliseconds since the Unix epoch. Must be later than createdAt. */
  readonly expiresAt: number;
}

/** Identifies the leases a request may continue. */
export interface ContinuationLeaseLookup {
  /** Key of the caller that owns the leases. */
  readonly ownerKey: string;
  /** Public model group the leases belong to. */
  readonly publicModelGroup: string;
  /** Keys to look up or consume. */
  readonly keys: readonly ContinuationLookupKey[];
}

/** Storage for continuation leases. */
export interface ContinuationLeaseStore {
  /** Stores a lease. The in-memory store replaces any lease with the same id and removes any other lease that held one of its keys. */
  put(lease: ProviderContinuationLease): Promise<void>;
  /** Returns the leases that hold any of the lookup keys. The in-memory store omits expired leases. */
  resolve(lookup: ContinuationLeaseLookup): Promise<readonly ProviderContinuationLease[]>;
  /** Removes the lookup keys from their leases. The in-memory store also drops a lease left with no keys. */
  consume(lookup: ContinuationLeaseLookup): Promise<void>;
}
/** What a provider decoder needs to turn a provider response into canonical form. */
export interface ProviderIngressContext {
  /** Profile of the provider that produced the response. */
  readonly profile: ProviderProfile;
  /** The model the request named. The Google and Chat Completions decoders use it when the wire response names none; the Responses and Anthropic decoders do not read it. */
  readonly requestModel?: string;
  /**
   * The custom tools the request declared. A provider with no custom tool
   * sends each as a function tool, and its decoders turn that tool's calls
   * back into custom tool calls by name.
   */
  readonly customToolNames?: ReadonlySet<string>;
  /** Returns the public response id for the candidate at a coordinate. Decoders pass the provider's own response id when they have one, but the provider clients' implementations ignore it and mint a router id, once per context for the Anthropic, OpenAI and xAI Responses clients and once per coordinate for the Google and OpenAI-compatible chat clients. */
  readonly publicResponseIdFor: (
    coordinate: { readonly inputIndex: number; readonly candidateIndex: number },
    providerResponseId?: string | null,
  ) => string;
}
/** A provider endpoint that has passed target validation. */
export interface ValidatedProviderTarget {
  /** Id of the provider profile the target was validated for. */
  readonly profileId: string;
  /** Scheme, host and port of the provider, without a path. */
  readonly origin: string;
  /** Request path and query string on that origin. */
  readonly endpoint: string;
}
/** Turns sensitive references back into the secret strings they stand for. */
export interface SensitiveValueResolver {
  /** Returns the secret a reference points to; throws for a reference it did not issue. */
  resolve(reference: SensitiveReference): string;
}
/** What a provider encoder needs to build a provider request. */
export interface ProviderEgressContext {
  /** Profile of the provider the request is built for. */
  readonly profile: ProviderProfile;
  /** Validated endpoint the request will be sent to. */
  readonly target: ValidatedProviderTarget;
  /** Resolves sensitive references while the request is encoded. */
  readonly sensitiveValues: SensitiveValueResolver;
  /** Fidelity decision made for this request before dispatch. Its profile id must match the profile. */
  readonly fidelity: FidelityDecision;
  /** Reviewed output-token ceiling of the model THIS attempt selected, not the Group's first. The Anthropic encoder reads it when sizing `max_tokens`. */
  readonly maxOutputTokens?: number;
}
/** Encodes canonical requests into a provider's wire format. */
export interface ProviderEgressCodec<WireRequest> {
  /** Wire dialect this codec writes. */
  readonly dialect: Dialect;
  /** Builds the wire request for the profile and target in the context. */
  encodeRequest(value: CanonicalResponseRequest, context: ProviderEgressContext): WireRequest;
  /** Reports how faithfully the request maps to the profile, and which features the wire request would use. */
  analyzeRequest(value: CanonicalResponseRequest, profile: ProviderProfile): ProviderRequestAnalysis;
}
/** Decodes one provider stream into canonical events, holding state between calls. */
export interface ProviderStreamDecoder<WireEvent> {
  /** Decodes one wire event into zero or more canonical stream events. */
  decode(value: WireEvent): readonly ModelStreamEvent[];
  /** Marks the end of the provider stream and returns any events still pending. A decoder may throw if the stream ended before a terminal event. */
  finish(): readonly ModelStreamEvent[];
}
/** Decodes a provider's wire responses and streams into canonical form. */
export interface ProviderIngressCodec<WireResponse, WireEvent> {
  /** Wire dialect this codec reads. */
  readonly dialect: Dialect;
  /** Decodes a complete wire response into a model invocation result. */
  decodeResponse(value: WireResponse, context: ProviderIngressContext): DecodeResult<ModelInvocationResult>;
  /** Creates a decoder for one provider stream. */
  createStreamDecoder(context: ProviderIngressContext): ProviderStreamDecoder<WireEvent>;
}

/** Name of a known kind of calling client; other strings are allowed for clients not listed. */
export type ClientProfileId =
  | 'generic'
  | 'openai-sdk'
  | 'anthropic-sdk'
  | 'codex-cli'
  | 'claude-code'
  | 'github-copilot-cli'
  | 'github-copilot-vscode-agent'
  | (string & {});
/** Facts about an incoming client request that decoding and encoding depend on. */
export interface IngressRequestContext extends CanonicalNode {
  /** Wire dialect the client request arrived in. */
  readonly dialect:
    | 'openai.responses'
    | 'openai.chat_completions'
    | 'openai.completions'
    | 'anthropic.messages';
  /** Kind of client that sent the request. */
  readonly clientProfile: ClientProfileId;
  /** Endpoint the client called, such as a request path. */
  readonly endpoint: string;
  /** How the request and response travel: a single JSON body, server-sent events, or a WebSocket. */
  readonly transport: 'json' | 'sse' | 'websocket';
  /** How strictly the request must map onto the provider. */
  readonly fidelityPolicy: FidelityPolicy;
  /** Where `fidelityPolicy` came from: a canonical request field, an endpoint header or an SDK option. */
  readonly fidelityPolicySource?: 'canonical_field' | 'endpoint_header' | 'sdk_option';
  /** API version of the client request. */
  readonly apiVersion?: string;
  /** Beta feature names of the client request. */
  readonly betaFeatures?: readonly string[];
  /** Id of the request. */
  readonly requestId?: string;
}
/** A decoded client request together with the ingress facts it arrived with. */
export interface CanonicalInvocationRequest extends CanonicalNode {
  /** The request in canonical form. */
  readonly request: CanonicalResponseRequest;
  /** How the request arrived. */
  readonly ingress: IngressRequestContext;
}
/** Holds secret strings for one invocation and hands back references to them. */
export interface SensitiveValueRegistry extends SensitiveValueResolver {
  /** Stores a secret and returns a transient reference to it. */
  store(value: string): SensitiveReference;
  /** Discards every stored secret; the registry refuses further use. */
  dispose(): void;
}
/** What a public ingress codec needs to decode a client request. */
export interface PublicIngressContext {
  /** Facts about the incoming request. */
  readonly request: IngressRequestContext;
  /** Registry that receives the secrets found in the request. */
  readonly sensitiveValues: SensitiveValueRegistry;
}
/** Decodes the requests clients send to the router in one dialect. */
export interface PublicIngressCodec<WireRequest> {
  /** Client dialect this codec reads. */
  readonly dialect: IngressRequestContext['dialect'];
  /** Request paths this codec serves. */
  readonly endpoints: readonly string[];
  /** Decodes a client request body into a canonical request. */
  decode(body: WireRequest, context: PublicIngressContext): DecodeResult<CanonicalInvocationRequest>;
  /** Reports the fidelity issues found in the client request. The OpenAI Responses codec does this by attempting the decode and reporting what it rejects. */
  analyze(body: WireRequest, context: IngressRequestContext): FidelityReport;
}
/** Encodes canonical results into the responses and streams a client expects in one dialect. */
export interface PublicEgressCodec<WireResponse, WireEvent> {
  /** Client dialect this codec writes. */
  readonly dialect: IngressRequestContext['dialect'];
  /** Encodes a complete invocation result as a client response body. */
  encodeResponse(value: ModelInvocationResult, context: IngressRequestContext): WireResponse;
  /** Encodes one stream event as zero or more client stream events. */
  encodeEvent(value: ModelStreamEvent, context: IngressRequestContext): readonly WireEvent[];
  /** Reports the fidelity issues found in the result, plus the degradations of its fidelity decision. The OpenAI Responses codec does this by attempting the encode and reporting what it rejects. */
  analyzeResponse(value: ModelInvocationResult, context: IngressRequestContext): FidelityReport;
}

/** Where a later request finds its earlier state: an upstream response, a stored router response, or replayed items. */
export type StateHandle =
  | {
      readonly type: 'upstream_response';
      readonly dialect: 'openai.responses';
      readonly provider: string;
      readonly providerResponseId: string;
      readonly ownerKey: string;
    }
  | { readonly type: 'router_response'; readonly responseId: string; readonly ownerKey: string }
  | { readonly type: 'stateless'; readonly replayItems: readonly InputItem[] };
/** Every response field except the output items, which are stored as separate blocks. */
export type StoredResponseSnapshot = Omit<CanonicalResponse, 'output'>;
/** Header record of a stored response. Its output items, request and events are stored as separate blocks. */
export interface StoredResponseHeader extends CanonicalNode {
  /** Storage format version; always 1. */
  readonly schemaVersion: 1;
  /** Public response id, repeated on each block of the response. */
  readonly responseId: string;
  /** Key of the caller that owns the response. */
  readonly ownerKey: string;
  /** The response without its output items. */
  readonly snapshot: StoredResponseSnapshot;
  /** Fidelity decision made for the request before dispatch, when one was recorded. */
  readonly fidelity?: FidelityDecision;
  /** Number of output item blocks stored for the response. */
  readonly outputItemCount: number;
  /** Handle to the state a later request continues from, when one is recorded. */
  readonly stateHandle?: StateHandle;
}
/** The request input of a stored response. */
export interface StoredRequestBlock extends CanonicalNode {
  /** Storage format version; always 1. */
  readonly schemaVersion: 1;
  /** Id of the response this block belongs to. */
  readonly responseId: string;
  /** Input the caller sent for this turn. */
  readonly input: CanonicalInput;
}
/** One output item of a stored response. */
export interface StoredItemBlock extends CanonicalNode {
  /** Storage format version; always 1. */
  readonly schemaVersion: 1;
  /** Id of the response this block belongs to. */
  readonly responseId: string;
  /** Position of the item in the response's output order. */
  readonly ordinal: number;
  /** The stored output item. */
  readonly item: OutputItem;
}
/** One stream event retained for a stored response. */
export interface StoredEventBlock extends CanonicalNode {
  /** Storage format version; always 1. */
  readonly schemaVersion: 1;
  /** Id of the response this block belongs to. */
  readonly responseId: string;
  /** Sequence number of the event within the response stream. */
  readonly sequenceNumber: number;
  /** The retained event. */
  readonly event: CanonicalStreamEvent;
}
