import type { CanonicalNode, ReasoningEffort, JsonObject, JsonValue, SensitiveReference } from './values.js';
import type { InputItem } from './items.js';
import type { ToolDefinition, ToolChoice } from './tools.js';
import type { FidelityPolicy } from './fidelity-types.js';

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
