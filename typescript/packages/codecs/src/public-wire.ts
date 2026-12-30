/** Native public request, response and event shapes served by the gateway dialects. */
import type { FidelityDecision, JsonObject, JsonValue } from '@tokedex/core/ir';
import type { AnthropicUsageWire } from './anthropic/index.js';
import type { ChatCompletionWire, ChatReasoningDetail, encodeOpenAiChatPublicResponse } from './openai-chat/index.js';
import type { ChatUrlCitation } from './openai-chat/web-search.js';

type Schema = Readonly<Record<string, JsonValue>>;
type CacheControl = { readonly type: 'ephemeral'; readonly ttl?: string };
type ImageDetail = 'auto' | 'low' | 'high' | 'original';
type FunctionCall = { readonly id: string; readonly type: 'function'; readonly function: { readonly name: string; readonly arguments: string } };
type CustomCall = { readonly id: string; readonly type: 'custom'; readonly custom: { readonly name: string; readonly input: string } };
type ChatPart =
  | { readonly type: 'text'; readonly text: string; readonly cache_control?: CacheControl }
  | { readonly type: 'image_url'; readonly image_url: { readonly url: string; readonly detail?: ImageDetail } }
  | { readonly type: 'input_audio'; readonly input_audio: { readonly data: string; readonly format: string } }
  | { readonly type: 'file'; readonly file: { readonly file_id?: string; readonly file_data?: string; readonly filename?: string } };
type AssistantChatPart =
  | { readonly type: 'text'; readonly text: string; readonly cache_control?: CacheControl }
  | { readonly type: 'refusal'; readonly refusal: string };
type ChatMessage =
  | { readonly role: 'system' | 'developer' | 'user'; readonly content: string | readonly ChatPart[]; readonly name?: string; readonly cache_control?: CacheControl }
  | { readonly role: 'assistant'; readonly annotations?: readonly ChatUrlCitation[]; readonly content?: string | readonly AssistantChatPart[] | null; readonly name?: string; readonly tool_calls?: readonly (FunctionCall | CustomCall)[]; readonly refusal?: string | null; readonly reasoning_content?: string | null; readonly reasoning_details?: readonly ChatReasoningDetail[]; readonly cache_control?: CacheControl }
  | { readonly role: 'tool'; readonly tool_call_id: string; readonly content: string | readonly ChatPart[]; readonly name?: string; readonly cache_control?: CacheControl };
type FunctionTool = { readonly type: 'function'; readonly name: string; readonly description?: string | null; readonly parameters?: Schema | null; readonly strict?: boolean | null; readonly output_schema?: Schema | null; readonly allowed_callers?: readonly string[] | null; readonly defer_loading?: boolean | null };
type ResponseFormat =
  | { readonly type: 'text' | 'json_object' }
  | { readonly type: 'json_schema'; readonly name: string; readonly schema: Schema; readonly strict?: boolean | null; readonly description?: string };
type Reasoning = { readonly mode?: 'manual' | 'adaptive'; readonly budget_tokens?: number | null; readonly effort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null; readonly summary?: 'auto' | 'concise' | 'detailed' | null; readonly context?: 'auto' | 'all_turns' | 'current_turn' | null };

/** The native `/v1/chat/completions` request, with OpenAI wire field names. */
export interface ChatCompletionRequest {
  /** Router task metadata; `general` is consumed before provider dispatch. */
  readonly task_type?: 'general';
  /** Catalogue or custom model addressed on the Chat Completions dialect. */
  readonly model: string;
  /** Native Chat history, including tool calls and results. */
  readonly messages: readonly ChatMessage[];
  /** Return native chunk objects when true. */
  readonly stream?: boolean;
  /** Provider-supported streaming controls. */
  readonly stream_options?: { readonly include_usage?: boolean; readonly include_obfuscation?: boolean };
  /** Provider-hosted web search. An empty object requests automatic search. */
  readonly web_search_options?: {
    readonly search_context_size?: 'low' | 'medium' | 'high';
    readonly user_location?: { readonly type: 'approximate'; readonly approximate: { readonly city?: string; readonly country?: string; readonly region?: string; readonly timezone?: string } } | null;
  } | null;
  /** Function declarations using native JSON Schema. */
  readonly tools?: readonly ({ readonly type: 'function'; readonly function: Omit<FunctionTool, 'type'> & { readonly cache_control?: CacheControl }; readonly cache_control?: CacheControl } | { readonly type: 'custom'; readonly custom: { readonly name: string; readonly description?: string; readonly format?: JsonObject }; readonly cache_control?: CacheControl })[];
  /** Native function selection. */
  readonly tool_choice?: 'auto' | 'none' | 'required' | { readonly type: 'function'; readonly function: { readonly name: string } } | { readonly type: 'custom'; readonly custom: { readonly name: string } };
  /** Whether the provider may emit parallel tool calls. */
  readonly parallel_tool_calls?: boolean;
  /** Sampling temperature. */
  readonly temperature?: number | null;
  /** Nucleus sampling probability. */
  readonly top_p?: number | null;
  /** Native completion token limit. */
  readonly max_completion_tokens?: number | null;
  /** Legacy native token-limit spelling accepted by the gateway. */
  readonly max_tokens?: number | null;
  /** Named reasoning effort. */
  readonly reasoning_effort?: Reasoning['effort'];
  /** Prompt cache affinity key. */
  readonly prompt_cache_key?: string | null;
  /** Native response format. */
  readonly response_format?: { readonly type: 'text' | 'json_object' } | { readonly type: 'json_schema'; readonly json_schema: Omit<Extract<ResponseFormat, { type: 'json_schema' }>, 'type'> };
  /** Stop strings. */
  readonly stop?: string | readonly string[] | null;
  /** Sampling seed. */
  readonly seed?: number | null;
  /** Request token log probabilities. */
  readonly logprobs?: boolean | null;
  /** Number of alternate tokens. */
  readonly top_logprobs?: number | null;
  /** Token bias map. */
  readonly logit_bias?: Readonly<Record<string, number>> | null;
  /** Frequency penalty. */
  readonly frequency_penalty?: number | null;
  /** Presence penalty. */
  readonly presence_penalty?: number | null;
  /** Candidate count, subject to the addressed route's admission. */
  readonly n?: number;
  /** Native user identifier. */
  readonly user?: string;
}

/** Buffered native Chat Completions response. */
export type ChatCompletion = ReturnType<typeof encodeOpenAiChatPublicResponse>;

/** One native Chat Completions stream chunk; the SSE `[DONE]` marker is omitted. */
export interface ChatCompletionChunk {
  /** Completion identifier. */
  readonly id: string;
  /** Native object discriminator. */
  readonly object: 'chat.completion.chunk';
  /** Creation time in Unix seconds. */
  readonly created: number;
  /** Addressed public model. */
  readonly model: string;
  /** Native choice deltas. */
  readonly choices: readonly { readonly index: number; readonly delta: { readonly role?: 'assistant'; readonly content?: string | null; readonly refusal?: string; readonly reasoning_content?: string; readonly reasoning_details?: readonly ChatReasoningDetail[]; readonly annotations?: readonly ChatUrlCitation[]; readonly tool_calls?: readonly { readonly index: number; readonly id?: string; readonly type?: 'function' | 'custom'; readonly function?: { readonly name?: string; readonly arguments?: string }; readonly custom?: { readonly name?: string; readonly input?: string } }[] }; readonly finish_reason: string | null; readonly logprobs?: JsonObject | null }[];
  /** Usage, when reported by the provider. */
  readonly usage?: ChatCompletionWire['usage'] | null;
  /** Reports a public projection that omitted provider output. */
  readonly 'x-tokedex-fidelity-v1'?: FidelityDecision;
}

type ResponsePart =
  | { readonly type: 'input_text'; readonly text: string; readonly prompt_cache_breakpoint?: { readonly mode: 'explicit' } }
  | { readonly type: 'input_image'; readonly image_url?: string; readonly file_id?: string; readonly media_type?: string; readonly detail?: ImageDetail | null; readonly prompt_cache_breakpoint?: { readonly mode: 'explicit' } }
  | { readonly type: 'input_file'; readonly file_id?: string; readonly file_data?: string; readonly file_url?: string; readonly filename?: string | null; readonly media_type?: string; readonly detail?: 'auto' | 'low' | 'high' | null }
  | { readonly type: 'input_audio'; readonly input_audio: { readonly data: string; readonly format: string } }
  | { readonly type: 'output_text'; readonly text: string; readonly annotations?: readonly JsonObject[]; readonly logprobs?: readonly JsonObject[] }
  | { readonly type: 'refusal'; readonly refusal: string }
  | { readonly type: 'reasoning_text'; readonly text: string }
  | { readonly type: 'output_audio'; readonly id?: string; readonly data?: string; readonly transcript?: string; readonly expires_at?: number; readonly format?: string };
type ResponseMessage = { readonly type?: 'message'; readonly id?: string; readonly role: 'system' | 'developer' | 'user' | 'assistant'; readonly content?: string | readonly ResponsePart[] | null; readonly status?: 'in_progress' | 'completed' | 'incomplete'; readonly phase?: 'commentary' | 'final_answer' };
type HostedToolType = 'file_search' | 'web_search' | 'web_search_preview' | 'computer' | 'computer_use_preview' | 'code_interpreter' | 'image_generation' | 'mcp' | 'local_shell' | 'shell' | 'apply_patch' | 'tool_search' | 'namespace' | 'deferred' | 'function_shell' | 'programmatic' | 'custom';
type ResponseMcpTool = { readonly type: 'mcp'; readonly server_label: string; readonly server_url?: string; readonly connector_id?: string; readonly authorization?: string; readonly headers?: Readonly<Record<string, string>> } & JsonObject;
type ResponseWebSearchTool = { readonly type: 'web_search'; readonly external_web_access?: boolean | null } & JsonObject;
type ResponseToolTarget = { readonly type: 'function' | 'custom'; readonly name: string } | { readonly type: 'mcp'; readonly server_label: string; readonly name?: string } | { readonly type: Exclude<HostedToolType, 'mcp' | 'custom' | 'shell'> };
type HostedItemType = 'file_search_call' | 'web_search_call' | 'computer_call' | 'computer_call_output' | 'code_interpreter_call' | 'image_generation_call' | 'mcp_call' | 'mcp_list_tools' | 'mcp_approval_request' | 'mcp_approval_response' | 'local_shell_call' | 'local_shell_call_output' | 'shell_call' | 'shell_call_output' | 'apply_patch_call' | 'apply_patch_call_output' | 'tool_search_call' | 'tool_search_output' | 'program' | 'program_output' | 'compaction' | 'context_compaction' | 'compaction_trigger' | 'additional_tools';
type ResponseItem = ResponseMessage
  | { readonly type: 'function_call'; readonly id?: string; readonly call_id: string; readonly name: string; readonly arguments: string; readonly status?: string; readonly namespace?: string; readonly caller?: JsonObject | null; readonly extra_content?: { readonly google: { readonly thought_signature: string } } }
  | { readonly type: 'function_call_output'; readonly id?: string; readonly call_id: string; readonly output: string | readonly ResponsePart[]; readonly caller?: JsonObject | null; readonly status?: string }
  | { readonly type: 'reasoning'; readonly id?: string; readonly summary?: readonly { readonly type: 'summary_text'; readonly text: string }[]; readonly content?: readonly { readonly type: 'reasoning_text'; readonly text: string }[]; readonly encrypted_content?: string | null; readonly status?: string }
  | { readonly type: 'item_reference'; readonly id: string }
  | { readonly type: 'custom_tool_call'; readonly id?: string; readonly call_id: string; readonly name: string; readonly input: string; readonly namespace?: string; readonly caller?: JsonObject | null; readonly status?: string }
  | { readonly type: 'custom_tool_call_output'; readonly id?: string; readonly call_id: string; readonly output: string | readonly ResponsePart[]; readonly caller?: JsonObject | null; readonly status?: string }
  | ({ readonly type: HostedItemType; readonly id?: string } & JsonObject);

/** Native `/v1/responses` request. Provider support is admitted by the addressed route. */
export interface ResponseRequest {
  /** Router task metadata; `general` is consumed before provider dispatch. */
  readonly task_type?: 'general';
  /** Catalogue or custom model addressed on the Responses dialect. */
  readonly model: string;
  /** Input text or native ordered items. Omitted or null message content becomes an empty list. */
  readonly input?: string | readonly ResponseItem[];
  /** Instructions for this turn. */
  readonly instructions?: string | readonly ResponseItem[] | null;
  /** Return native Responses event objects when true. */
  readonly stream?: boolean;
  /** Native event controls. */
  readonly stream_options?: { readonly include_obfuscation?: boolean; readonly include_usage?: boolean } | null;
  /** Store the turn under this Router's continuation owner. */
  readonly store?: boolean | null;
  /** Stored public response identifier to resume. */
  readonly previous_response_id?: string | null;
  /** Provider conversation selector, when the route admits it. */
  readonly conversation?: string | { readonly id: string } | null;
  /** Background execution is rejected by this release, as on the gateway. */
  readonly background?: boolean | null;
  /** Native function or hosted-tool declarations. */
  readonly tools?: readonly (FunctionTool | ResponseMcpTool | ResponseWebSearchTool | ({ readonly type: Exclude<HostedToolType, 'mcp' | 'web_search'> } & JsonObject))[] | null;
  /** Native tool selection. */
  readonly tool_choice?: 'auto' | 'none' | 'required' | ResponseToolTarget | { readonly type: 'allowed_tools'; readonly mode: 'auto' | 'required'; readonly tools: readonly ResponseToolTarget[] } | null;
  /** Whether tools may run in parallel. */
  readonly parallel_tool_calls?: boolean | null;
  /** Limit the number of tool calls. */
  readonly max_tool_calls?: number | null;
  /** Sampling temperature. */
  readonly temperature?: number | null;
  /** Nucleus sampling probability. */
  readonly top_p?: number | null;
  /** Output token limit. */
  readonly max_output_tokens?: number | null;
  /** Reasoning controls. */
  readonly reasoning?: Reasoning | null;
  /** Text formatting controls. */
  readonly text?: { readonly format?: ResponseFormat; readonly verbosity?: 'low' | 'medium' | 'high' | null } | null;
  /** Additional native output fields to include. */
  readonly include?: readonly string[] | null;
  /** Native top-logprob count. */
  readonly top_logprobs?: number | null;
  /** Application metadata, preserved as caller JSON. */
  readonly metadata?: Readonly<Record<string, string>> | null;
  /** Native service tier. */
  readonly service_tier?: string | null;
  /** Native context edits, admitted by the route. */
  readonly context_management?: readonly JsonObject[] | null;
  /** Requested output modalities. */
  readonly modalities?: readonly ('text' | 'audio')[] | null;
  /** Native generated audio controls. */
  readonly audio?: { readonly voice?: string; readonly format?: string } | null;
  /** Sampling seed. */
  readonly seed?: number | null;
  /** Context truncation policy. */
  readonly truncation?: 'auto' | 'disabled' | null;
  /** Prompt cache affinity key. */
  readonly prompt_cache_key?: string | null;
  /** Native cache retention. */
  readonly prompt_cache_retention?: string | null;
  /** Explicit cache controls on routes that admit them. */
  readonly prompt_cache_options?: { readonly mode?: 'explicit'; readonly ttl?: string };
  /** Native user identifier. */
  readonly user?: string | null;
  /** Native safety identifier. */
  readonly safety_identifier?: string | null;
  /** A reusable provider prompt. */
  readonly prompt?: { readonly id: string; readonly version?: string; readonly variables?: Readonly<Record<string, JsonValue>> } | null;
  /** Native moderation controls. */
  readonly moderation?: JsonObject | null;
}

/** Buffered native Responses response; field names match `/v1/responses`. */
export interface ResponseObject extends Omit<ResponseRequest, 'input' | 'stream' | 'stream_options' | 'task_type'> {
  /** Public response identifier, usable for local continuation. */
  readonly id: string;
  /** Native object discriminator. */
  readonly object: 'response';
  /** Creation time in Unix seconds. */
  readonly created_at: number;
  /** Completion time, when reported. */
  readonly completed_at?: number | null;
  /** Addressed public model. */
  readonly model: string;
  /** Native lifecycle status. */
  readonly status: 'queued' | 'in_progress' | 'completed' | 'incomplete' | 'failed' | 'cancelled';
  /** Native ordered output items, including protocol-specific hosted-tool items. */
  readonly output: readonly ((Exclude<ResponseItem, ResponseMessage> & { readonly id: string }) | { readonly type: 'message'; readonly id: string; readonly role: 'assistant'; readonly content: readonly Extract<ResponsePart, { readonly type: 'output_text' | 'refusal' | 'reasoning_text' | 'output_audio' }> []; readonly status: 'in_progress' | 'completed' | 'incomplete'; readonly phase?: 'commentary' | 'final_answer' })[];
  /** Native token accounting. */
  readonly usage?: { readonly input_tokens: number; readonly output_tokens: number; readonly total_tokens: number; readonly input_tokens_details?: { readonly cached_tokens?: number; readonly cache_write_tokens?: number; readonly audio_tokens?: number; readonly image_tokens?: number; readonly cache_write_tokens_details?: Readonly<Record<string, number>> }; readonly output_tokens_details?: { readonly reasoning_tokens?: number; readonly audio_tokens?: number; readonly image_tokens?: number } } | null;
  /** Native failure details. */
  readonly error?: { readonly code: string; readonly message: string; readonly param?: string | null } | null;
  /** Why a response is incomplete. */
  readonly incomplete_details?: { readonly reason: string } | null;
  /** Stored response resumed by this turn. */
  readonly previous_response_id?: string | null;
  /** Applied mapping policy when the caller opts into best effort. */
  readonly 'x-tokedex-fidelity-v1'?: FidelityDecision;
}

/** Native Responses event discriminants and their associated typed payloads. */
export type ResponseStreamEvent = (
  | { readonly type: 'response.created' | 'response.queued' | 'response.in_progress' | 'response.completed' | 'response.incomplete' | 'response.failed'; readonly sequence_number: number; readonly response: ResponseObject }
  | { readonly type: 'response.output_text.delta' | 'response.refusal.delta' | 'response.function_call_arguments.delta' | 'response.custom_tool_call_input.delta' | 'response.reasoning_summary_text.delta' | 'response.reasoning_text.delta' | 'response.mcp_call_arguments.delta' | 'response.code_interpreter_call_code.delta'; readonly sequence_number: number; readonly item_id: string; readonly output_index: number; readonly content_index?: number; readonly summary_index?: number; readonly delta: string; readonly logprobs?: readonly JsonObject[] }
  | { readonly type: 'response.output_text.done' | 'response.reasoning_text.done' | 'response.reasoning_summary_text.done'; readonly sequence_number: number; readonly item_id: string; readonly output_index: number; readonly content_index?: number; readonly summary_index?: number; readonly text: string; readonly logprobs?: readonly JsonObject[] }
  | { readonly type: 'response.refusal.done'; readonly sequence_number: number; readonly item_id: string; readonly output_index: number; readonly content_index: number; readonly refusal: string }
  | { readonly type: 'response.function_call_arguments.done' | 'response.mcp_call_arguments.done'; readonly sequence_number: number; readonly item_id: string; readonly output_index: number; readonly arguments: string; readonly name?: string }
  | { readonly type: 'response.custom_tool_call_input.done'; readonly sequence_number: number; readonly item_id: string; readonly output_index: number; readonly input: string }
  | { readonly type: 'response.code_interpreter_call_code.done'; readonly sequence_number: number; readonly item_id: string; readonly output_index: number; readonly code: string }
  | { readonly type: 'response.audio.delta' | 'response.audio.transcript.delta'; readonly sequence_number: number; readonly response_id: string; readonly delta: string }
  | { readonly type: 'response.audio.done' | 'response.audio.transcript.done'; readonly sequence_number: number; readonly response_id: string }
  | { readonly type: 'response.output_item.added' | 'response.output_item.done'; readonly sequence_number: number; readonly output_index: number; readonly item: ResponseObject['output'][number] }
  | { readonly type: 'response.content_part.added' | 'response.content_part.done'; readonly sequence_number: number; readonly item_id: string; readonly output_index: number; readonly content_index: number; readonly part: ResponsePart }
  | { readonly type: 'response.reasoning_summary_part.added' | 'response.reasoning_summary_part.done'; readonly sequence_number: number; readonly item_id: string; readonly output_index: number; readonly summary_index: number; readonly part: { readonly type: 'summary_text'; readonly text: string } }
  | { readonly type: 'response.output_text.annotation.added'; readonly sequence_number: number; readonly item_id: string; readonly output_index: number; readonly content_index: number; readonly annotation_index: number; readonly annotation: JsonObject }
  | ({ readonly type: `response.${'web_search_call' | 'file_search_call' | 'computer_call' | 'code_interpreter_call' | 'image_generation_call' | 'mcp_call' | 'mcp_list_tools' | 'tool_search_call' | 'local_shell_call' | 'shell_call' | 'apply_patch_call'}.${'in_progress' | 'searching' | 'interpreting' | 'generating' | 'completed' | 'failed'}`; readonly sequence_number: number; readonly item_id: string; readonly output_index: number } & JsonObject)
  | { readonly type: 'error'; readonly sequence_number: number; readonly code: string; readonly message: string; readonly param: string | null }
) & { readonly 'x-tokedex-fidelity-v1'?: FidelityDecision };

type MessageTextBlock = { readonly type: 'text'; readonly text: string; readonly cache_control?: CacheControl; readonly citations?: readonly JsonObject[] };
type MessageMediaSource = { readonly type: 'base64'; readonly media_type: string; readonly data: string } | { readonly type: 'url'; readonly url: string } | { readonly type: 'file'; readonly file_id: string };
type MessageMediaBlock =
  | { readonly type: 'image'; readonly source: MessageMediaSource; readonly cache_control?: CacheControl }
  | { readonly type: 'document'; readonly source: MessageMediaSource | { readonly type: 'text'; readonly media_type: 'text/plain'; readonly data: string } | { readonly type: 'content'; readonly content: string | readonly ({ readonly type: 'text'; readonly text: string } | { readonly type: 'image'; readonly source: MessageMediaSource })[] }; readonly title?: string | null; readonly context?: string | null; readonly citations?: { readonly enabled?: boolean } | null; readonly cache_control?: CacheControl };
type MessageOutputBlock = MessageTextBlock
  | { readonly type: 'server_tool_use'; readonly id: string; readonly name: 'web_search'; readonly input: JsonObject; readonly cache_control?: CacheControl; readonly caller?: { readonly type: 'direct' } }
  | { readonly type: 'web_search_tool_result'; readonly tool_use_id: string; readonly cache_control?: CacheControl; readonly caller?: { readonly type: 'direct' }; readonly content:
      readonly { readonly type: 'web_search_result'; readonly url: string; readonly title: string; readonly encrypted_content: string; readonly page_age?: string | null }[]
      | { readonly type: 'web_search_tool_result_error'; readonly error_code: string } }
  | { readonly type: 'thinking'; readonly thinking: string; readonly signature?: string }
  | { readonly type: 'redacted_thinking'; readonly data: string }
  | { readonly type: 'tool_use'; readonly id: string; readonly name: string; readonly input: JsonObject; readonly signature?: string; readonly cache_control?: CacheControl; readonly caller?: { readonly type: 'direct' }; readonly toolset_name?: null }
  | { readonly type: 'fallback'; readonly from: { readonly model: string }; readonly to: { readonly model: string }; readonly trigger?: JsonObject | null };
type MessageInputBlock = MessageOutputBlock | MessageMediaBlock
  | { readonly type: 'tool_result'; readonly tool_use_id: string; readonly content?: string | readonly (MessageTextBlock | MessageMediaBlock)[] | null; readonly is_error?: boolean; readonly cache_control?: CacheControl };
type MessageFallbackThinking =
  | { readonly type: 'enabled'; readonly budget_tokens: number; readonly display?: 'summarized' | 'omitted' | 'updates' | null; readonly block_binding?: { readonly prefix_mismatch_behavior?: 'error' | 'drop_block' | null } | null }
  | { readonly type: 'adaptive'; readonly display?: 'summarized' | 'omitted' | 'updates' | null; readonly block_binding?: { readonly prefix_mismatch_behavior?: 'error' | 'drop_block' | null } | null }
  | { readonly type: 'disabled' | 'between_tools' };
type MessageFallbackOutputConfig = {
  readonly effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null;
  readonly format?: { readonly type: 'json_schema'; readonly schema: Schema } | null;
  readonly task_budget?: { readonly type: 'tokens'; readonly total: number; readonly remaining?: number | null } | null;
};
type MessageFallback = {
  readonly model: string;
  readonly max_tokens?: number | null;
  readonly thinking?: MessageFallbackThinking | null;
  readonly output_config?: MessageFallbackOutputConfig | null;
  readonly speed?: 'standard' | 'fast' | null;
};
type MessageCacheCreation = { readonly ephemeral_1h_input_tokens: number; readonly ephemeral_5m_input_tokens: number };
type MessageUsage = Omit<AnthropicUsageWire, 'output_tokens_details'> & {
  readonly output_tokens_details?: AnthropicUsageWire['output_tokens_details'] | null;
  readonly cache_creation?: MessageCacheCreation | null;
  readonly inference_geo?: string | null;
  readonly speed?: 'standard' | 'fast' | null;
  readonly service_tier?: 'standard' | 'priority' | 'batch' | null;
  readonly server_tool_use?: { readonly web_fetch_requests: number; readonly web_search_requests: number } | null;
  readonly iterations?: readonly ({ readonly type: 'message' | 'advisor_message' | 'fallback_message'; readonly model: string | null; readonly input_tokens: number; readonly output_tokens: number; readonly cache_creation_input_tokens: number; readonly cache_read_input_tokens: number; readonly cache_creation?: MessageCacheCreation | null }
    | { readonly type: 'compaction'; readonly input_tokens: number; readonly output_tokens: number; readonly cache_creation_input_tokens: number; readonly cache_read_input_tokens: number; readonly cache_creation?: MessageCacheCreation | null })[] | null;
  readonly fallback_credit?: { readonly status: { readonly type: 'redeemed' } | { readonly type: 'not_applied'; readonly reason: string; readonly remove_to_redeem?: readonly string[] } } | null;
};

/** Native Anthropic Messages request, including ordered signed blocks. */
export interface MessageRequest {
  /** Router task metadata; `general` is consumed before provider dispatch. */
  readonly task_type?: 'general';
  /** Catalogue or custom model addressed on the Messages dialect. */
  readonly model: string;
  /** Native user/assistant history. Tool results belong to user messages. */
  readonly messages: readonly ({ readonly role: 'user' | 'assistant'; readonly content: string | readonly MessageInputBlock[] } | { readonly role: 'system'; readonly content: string | readonly MessageTextBlock[]; readonly output_config?: { readonly effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' } })[];
  /** Maximum output tokens; omission uses the selected deployment or configured custom default. Null is invalid. */
  readonly max_tokens?: number;
  /** Top-level instructions, optionally with cache breakpoints. */
  readonly system?: string | readonly MessageTextBlock[] | null;
  /** Return native Messages events when true. */
  readonly stream?: boolean;
  /** Sampling temperature. */
  readonly temperature?: number;
  /** Nucleus sampling probability. */
  readonly top_p?: number;
  /** Native top-k sampling; admitted only by same-native Messages routes. */
  readonly top_k?: number | null;
  /** Automatic prompt caching on admitted Messages routes. */
  readonly cache_control?: CacheControl | null;
  /** Native stop sequences. */
  readonly stop_sequences?: readonly string[];
  /** Client functions and provider-hosted search. */
  readonly tools?: readonly (
    | { readonly name: string; readonly description?: string; readonly input_schema: Schema; readonly strict?: boolean; readonly cache_control?: CacheControl; readonly eager_input_streaming?: boolean; readonly defer_loading?: boolean }
    | { readonly type: 'web_search_20250305' | 'web_search_20260209' | 'web_search_20260318'; readonly name: 'web_search'; readonly max_uses?: number; readonly allowed_domains?: readonly string[]; readonly blocked_domains?: readonly string[]; readonly cache_control?: CacheControl }
  )[];
  /** Remote MCP connectors. Authorization strings remain private to one invocation. */
  readonly mcp_servers?: readonly { readonly type: 'url'; readonly name: string; readonly url: string; readonly authorization_token?: string; readonly tool_configuration?: JsonObject | null }[];
  /** Native tool-selection controls. */
  readonly tool_choice?: { readonly type: 'auto' | 'any' | 'none'; readonly disable_parallel_tool_use?: boolean } | { readonly type: 'tool'; readonly name: string; readonly disable_parallel_tool_use?: boolean };
  /** Native reasoning configuration. `updates` requires the thinking display beta header and active thinking. */
  readonly thinking?: { readonly type: 'enabled'; readonly budget_tokens: number; readonly display?: 'summarized' | 'omitted' | 'updates' | null } | { readonly type: 'adaptive' | 'disabled'; readonly display?: 'summarized' | 'omitted' | 'updates' | null };
  /** Native effort and structured-output controls, admitted by the route. */
  readonly output_config?: { readonly effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'; readonly format?: { readonly type: 'json_schema'; readonly schema: Schema } };
  /** Provider metadata. */
  readonly metadata?: Readonly<Record<string, string>> | null;
  /** Native context edits, admitted by the route. */
  readonly context_management?: { readonly edits: readonly JsonObject[] } | null;
  /** Native execution speed, admitted by the route. */
  readonly speed?: 'standard' | 'fast';
  /** Provider-managed fallbacks, validated against the route's permitted targets. */
  readonly fallbacks?: 'default' | readonly MessageFallback[] | null;
  /** Opaque provider fallback credit; never a provider authentication credential. */
  readonly fallback_credit_token?: string | { readonly token: string; readonly mode?: 'strict' | 'best_effort' } | null;
  /** Provider container selection, admitted only by same-native Messages routes. */
  readonly container?: string | JsonObject | null;
  /** Native provider service tier. */
  readonly service_tier?: 'auto' | 'standard_only' | null;
  /** Native provider execution region, admitted by the selected route. */
  readonly inference_geo?: string;
}

/** Input-only Messages controls accepted by `/v1/messages/count_tokens`. */
export type MessageCountTokensRequest = Pick<MessageRequest, 'model' | 'messages' | 'system' | 'tools' | 'tool_choice' | 'thinking' | 'context_management' | 'output_config' | 'mcp_servers' | 'task_type'>;

/** Native token count plus the gateway's explicit estimate disclosure. */
export interface MessageTokenCount {
  /** Report for the selected count route, when disclosed. */
  readonly fidelity?: FidelityDecision;
  /** Count of input tokens; never includes generated output. */
  readonly input_tokens: number;
  /** True when the gateway's provider-independent estimate was used. */
  readonly estimated: boolean;
}

/** Buffered native Anthropic Messages response. */
export interface MessageResponse {
  /** Native public message identifier. */
  readonly id: string;
  /** Native message discriminator. */
  readonly type: 'message';
  /** Native assistant role. */
  readonly role: 'assistant';
  /** Addressed public model. */
  readonly model: string;
  /** Ordered text, thinking, tool, and hosted-tool blocks. */
  readonly content: readonly MessageOutputBlock[];
  /** Native stop reason. */
  readonly stop_reason: string | null;
  /** Matched stop sequence. */
  readonly stop_sequence: string | null;
  /** Token accounting. */
  readonly usage: MessageUsage;
  /** Provider refusal details, when reported. */
  readonly stop_details?: JsonObject | null;
  /** Native container state, when reported. */
  readonly container?: JsonObject | null;
  /** Native context-edit outcome on routes that retain it. */
  readonly context_management?: { readonly applied_edits: readonly JsonObject[] } | null;
  /** Native diagnostics, admitted only by the selected projection. */
  readonly diagnostics?: JsonObject | null;
  /** Native input transformation metadata, admitted only by the selected projection. */
  readonly input_transformations?: JsonObject | null;
}

/** Native Anthropic Messages events, preserving the protocol's block ordering. */
export type MessageStreamEvent =
  | { readonly type: 'message_start'; readonly message: MessageResponse }
  | { readonly type: 'content_block_start'; readonly index: number; readonly content_block: MessageResponse['content'][number] }
  | { readonly type: 'content_block_delta'; readonly index: number; readonly delta: { readonly type: 'text_delta'; readonly text: string } | { readonly type: 'thinking_delta'; readonly thinking: string } | { readonly type: 'signature_delta'; readonly signature: string } | { readonly type: 'input_json_delta'; readonly partial_json: string } | { readonly type: 'citations_delta'; readonly citation: JsonObject } }
  | { readonly type: 'content_block_stop'; readonly index: number }
  | { readonly type: 'message_delta'; readonly delta: { readonly stop_reason: string | null; readonly stop_sequence: string | null; readonly stop_details?: JsonObject | null; readonly container?: JsonObject | null }; readonly usage: Partial<MessageResponse['usage']>; readonly 'x-tokedex-fidelity-v1'?: FidelityDecision; readonly context_management?: { readonly applied_edits: readonly JsonObject[] } | null }
  | { readonly type: 'message_stop' | 'ping' }
  | { readonly type: 'error'; readonly error: { readonly type: string; readonly message: string }; readonly 'x-tokedex-fidelity-v1'?: FidelityDecision };

/** A part of a native Gemini user, model or system turn. */
export type GeminiPart =
  | { readonly text: string; readonly thought?: boolean; readonly thoughtSignature?: string }
  | { readonly inlineData: { readonly mimeType: string; readonly data: string }; readonly videoMetadata?: GeminiVideoMetadata; readonly mediaResolution?: GeminiPartMediaResolution }
  | { readonly fileData: { readonly fileUri: string; readonly mimeType?: string }; readonly videoMetadata?: GeminiVideoMetadata; readonly mediaResolution?: GeminiPartMediaResolution }
  | { readonly functionCall: { readonly id?: string; readonly name: string; readonly args?: Schema }; readonly thoughtSignature?: string }
  | { readonly functionResponse: { readonly id?: string; readonly name: string; readonly response: Schema } }
  // What a tool that Gemini runs itself adds to an answer. The caller sends each back as it came.
  | { readonly executableCode: { readonly id?: string; readonly language: string; readonly code: string }; readonly thoughtSignature?: string }
  | { readonly codeExecutionResult: { readonly id?: string; readonly outcome: string; readonly output?: string }; readonly thoughtSignature?: string }
  | { readonly toolCall: { readonly id?: string; readonly toolType: string; readonly args?: Schema }; readonly thoughtSignature?: string }
  | { readonly toolResponse: { readonly id?: string; readonly toolType: string; readonly response?: Schema }; readonly thoughtSignature?: string };

interface GeminiVideoMetadata { readonly fps?: number; readonly startOffset?: string; readonly endOffset?: string }
type GeminiMediaResolution = 'MEDIA_RESOLUTION_UNSPECIFIED' | 'MEDIA_RESOLUTION_LOW' | 'MEDIA_RESOLUTION_MEDIUM' | 'MEDIA_RESOLUTION_HIGH' | 'MEDIA_RESOLUTION_ULTRA_HIGH';
interface GeminiPartMediaResolution { readonly level: GeminiMediaResolution }
interface GeminiContent { readonly role?: 'user' | 'model'; readonly parts: readonly GeminiPart[] }
interface GeminiGenerationConfig {
  readonly temperature?: number;
  readonly topP?: number;
  readonly topK?: number;
  readonly seed?: number;
  readonly presencePenalty?: number;
  readonly frequencyPenalty?: number;
  readonly maxOutputTokens?: number;
  readonly stopSequences?: readonly string[];
  readonly candidateCount?: number;
  readonly thinkingConfig?: { readonly thinkingBudget?: number; readonly thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH' | 'XHIGH'; readonly includeThoughts?: boolean };
  readonly responseLogprobs?: boolean;
  readonly logprobs?: number;
  readonly responseMimeType?: string;
  /** An OpenAPI-subset schema; exclusive with `responseJsonSchema`, and either needs `responseMimeType`. */
  readonly responseSchema?: Schema;
  readonly responseJsonSchema?: Schema;
  /** The router returns text only. */
  readonly responseModalities?: readonly 'TEXT'[];
  readonly mediaResolution?: GeminiMediaResolution;
  readonly enableEnhancedCivicAnswers?: boolean;
}

/** Native generateContent body. The model and delivery mode come from the resource call. */
export interface GeminiRequest {
  readonly task_type?: 'general';
  readonly contents: readonly GeminiContent[];
  readonly systemInstruction?: {
    readonly role?: string;
    readonly parts: readonly { readonly text: string }[];
  };
  readonly generationConfig?: GeminiGenerationConfig;
  readonly tools?: readonly ({ readonly functionDeclarations: readonly { readonly name: string; readonly description?: string; readonly parameters?: Schema | null; readonly parametersJsonSchema?: Schema | null }[] } | { readonly googleSearch: JsonObject })[];
  readonly toolConfig?: { readonly functionCallingConfig: { readonly mode: 'AUTO' | 'NONE' | 'ANY'; readonly allowedFunctionNames?: readonly string[] } };
  readonly safetySettings?: readonly { readonly category: string; readonly threshold: string }[];
}

/** Native generateContent result or stream frame. Terminal frames can omit candidate content. */
export interface GeminiResponse {
  readonly candidates?: readonly {
    readonly index: number;
    readonly content?: GeminiContent;
    readonly finishReason?: string;
    readonly safetyRatings?: readonly Schema[] | null;
    readonly citationMetadata?: Schema | null;
    readonly finishMessage?: string | null;
    readonly groundingMetadata?: Schema | null;
    readonly urlContextMetadata?: Schema | null;
    readonly avgLogprobs?: number | null;
    readonly logprobsResult?: Schema | null;
    readonly tokenCount?: number | null;
  }[];
  readonly responseId?: string;
  readonly modelVersion?: string;
  readonly usageMetadata?: Schema;
  readonly promptFeedback?: Schema | null;
  readonly modelStatus?: Schema;
}
