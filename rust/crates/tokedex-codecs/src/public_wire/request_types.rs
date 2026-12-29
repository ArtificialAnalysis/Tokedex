//! Generated from the shared native wire schema. Regenerate in the upstream aa-router repository.
use super::types::*;
use super::{MessagesCreditToken, MessagesFallbacks, openai_stream_flag, present};
use serde::{Deserialize, Serialize};
use serde_json::Value;
/// Native `display` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum MessagesFallbackThinkingDisplay {
    /// Native `summarized`.
    #[serde(rename = "summarized")]
    #[default]
    Summarized,
    /// Native `omitted`.
    #[serde(rename = "omitted")]
    Omitted,
    /// Native `updates`.
    #[serde(rename = "updates")]
    Updates,
}
/// Native `prefix_mismatch_behavior` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum MessagesFallbackThinkingBlockBindingPrefixMismatchBehavior {
    /// Native `error`.
    #[serde(rename = "error")]
    #[default]
    Error,
    /// Native `drop_block`.
    #[serde(rename = "drop_block")]
    DropBlock,
}
/// Typed native `MessagesFallbackThinkingBlockBinding` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct MessagesFallbackThinkingBlockBinding {
    /// Native `prefix_mismatch_behavior` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub prefix_mismatch_behavior:
        Presence<MessagesFallbackThinkingBlockBindingPrefixMismatchBehavior>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Native `MessagesFallbackThinking` variants from the shared wire contract.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
pub enum MessagesFallbackThinking {
    /// Native `enabled`.
    #[serde(rename = "enabled")]
    Enabled {
        /// Native `budget_tokens` parameter.
        budget_tokens: u64,
        /// Native `display` parameter.
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        display: Presence<MessagesFallbackThinkingDisplay>,
        /// Native `block_binding` parameter.
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        block_binding: Presence<MessagesFallbackThinkingBlockBinding>,
    },
    /// Native `adaptive`.
    #[serde(rename = "adaptive")]
    Adaptive {
        /// Native `display` parameter.
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        display: Presence<MessagesFallbackThinkingDisplay>,
        /// Native `block_binding` parameter.
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        block_binding: Presence<MessagesFallbackThinkingBlockBinding>,
    },
    /// Native `disabled`.
    #[serde(rename = "disabled")]
    Disabled {},
    /// Native `between_tools`.
    #[serde(rename = "between_tools")]
    BetweenTools {},
}
/// Native `effort` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum MessagesEffort {
    /// Native `low`.
    #[serde(rename = "low")]
    #[default]
    Low,
    /// Native `medium`.
    #[serde(rename = "medium")]
    Medium,
    /// Native `high`.
    #[serde(rename = "high")]
    High,
    /// Native `xhigh`.
    #[serde(rename = "xhigh")]
    Xhigh,
    /// Native `max`.
    #[serde(rename = "max")]
    Max,
}
/// Native `type` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum JsonSchemaKind {
    /// Native `json_schema`.
    #[serde(rename = "json_schema")]
    #[default]
    JsonSchema,
}
/// Typed native `MessageFallbackOutputConfigFormat` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct MessageFallbackOutputConfigFormat {
    /// Native `type` parameter.
    #[serde(rename = "type")]
    pub kind: JsonSchemaKind,
    /// Native `schema` parameter.
    pub schema: Extra,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Native `type` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum MessageFallbackOutputConfigTaskBudgetType {
    /// Native `tokens`.
    #[serde(rename = "tokens")]
    #[default]
    Tokens,
}
/// Typed native `MessageFallbackOutputConfigTaskBudget` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct MessageFallbackOutputConfigTaskBudget {
    /// Native `type` parameter.
    #[serde(rename = "type")]
    pub kind: MessageFallbackOutputConfigTaskBudgetType,
    /// Native `total` parameter.
    pub total: f64,
    /// Native `remaining` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub remaining: Presence<f64>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `MessageFallbackOutputConfig` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct MessageFallbackOutputConfig {
    /// Native `effort` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub effort: Presence<MessagesEffort>,
    /// Native `format` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub format: Presence<MessageFallbackOutputConfigFormat>,
    /// Native `task_budget` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub task_budget: Presence<MessageFallbackOutputConfigTaskBudget>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Native `speed` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum MessagesSpeed {
    /// Native `standard`.
    #[serde(rename = "standard")]
    #[default]
    Standard,
    /// Native `fast`.
    #[serde(rename = "fast")]
    Fast,
}
/// Typed native `MessagesFallbackTarget` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct MessagesFallbackTarget {
    /// Native `model` parameter.
    pub model: String,
    /// Native `max_tokens` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    #[serde(serialize_with = "serialize_native_number")]
    pub max_tokens: Presence<serde_json::Number>,
    /// Native `thinking` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub thinking: Presence<MessagesFallbackThinking>,
    /// Native `output_config` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub output_config: Presence<MessageFallbackOutputConfig>,
    /// Native `speed` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub speed: Presence<MessagesSpeed>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Native `display` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum ThinkingDisplay {
    /// Native `summarized`.
    #[serde(rename = "summarized")]
    #[default]
    Summarized,
    /// Native `omitted`.
    #[serde(rename = "omitted")]
    Omitted,
    /// Native `updates`.
    #[serde(rename = "updates")]
    Updates,
}
/// Native `Thinking` variants from the shared wire contract.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
pub enum Thinking {
    /// Native `enabled`.
    #[serde(rename = "enabled")]
    Enabled {
        /// Native `budget_tokens` parameter.
        budget_tokens: u64,
        /// Native `display` parameter.
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        display: Presence<ThinkingDisplay>,
    },
    /// Native `disabled`.
    #[serde(rename = "disabled")]
    Disabled {
        /// Native `display` parameter.
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        display: Presence<ThinkingDisplay>,
    },
    /// Native `adaptive`.
    #[serde(rename = "adaptive")]
    Adaptive {
        /// Native `display` parameter.
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        display: Presence<ThinkingDisplay>,
    },
}
/// Native `MessagesToolChoice` variants from the shared wire contract.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
pub enum MessagesToolChoice {
    /// Native `auto`.
    #[serde(rename = "auto")]
    Auto {
        /// Native `disable_parallel_tool_use` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        disable_parallel_tool_use: Option<bool>,
    },
    /// Native `none`.
    #[serde(rename = "none")]
    None {
        /// Native `disable_parallel_tool_use` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        disable_parallel_tool_use: Option<bool>,
    },
    /// Native `any`.
    #[serde(rename = "any")]
    Any {
        /// Native `disable_parallel_tool_use` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        disable_parallel_tool_use: Option<bool>,
    },
    /// Native `tool`.
    #[serde(rename = "tool")]
    Tool {
        /// Native `name` parameter.
        name: String,
        /// Native `disable_parallel_tool_use` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        disable_parallel_tool_use: Option<bool>,
    },
}
/// Typed native `MessagesOutputConfig` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct MessagesOutputConfig {
    /// Native `effort` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub effort: Option<MessagesEffort>,
    /// Native `format` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub format: Option<JsonSchemaFormat>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `JsonSchemaFormat` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct JsonSchemaFormat {
    /// Native `type` parameter.
    #[serde(rename = "type")]
    pub kind: JsonSchemaKind,
    /// Native `schema` parameter.
    pub schema: Extra,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Native `type` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum McpServerKind {
    /// Native `url`.
    #[serde(rename = "url")]
    #[default]
    Url,
}
/// Typed native `McpServer` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct McpServer {
    /// Native `type` parameter.
    #[serde(rename = "type")]
    pub kind: McpServerKind,
    /// Native `name` parameter.
    pub name: String,
    /// Native `url` parameter.
    pub url: String,
    /// Native `authorization_token` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub authorization_token: Option<String>,
    /// Native `tool_configuration` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub tool_configuration: Presence<Extra>,
}
/// Typed native `FunctionName` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FunctionName {
    /// Native `name` parameter.
    pub name: String,
}
/// Native `task_type` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum TaskType {
    /// Native `general`.
    #[serde(rename = "general")]
    #[default]
    General,
}
/// Typed native `ResponsesRequestStreamOptions` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ResponsesRequestStreamOptions {
    /// Native `include_obfuscation` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub include_obfuscation: Option<bool>,
    /// Native `include_usage` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub include_usage: Option<bool>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Native `verbosity` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum TextVerbosity {
    /// Native `low`.
    #[serde(rename = "low")]
    #[default]
    Low,
    /// Native `medium`.
    #[serde(rename = "medium")]
    Medium,
    /// Native `high`.
    #[serde(rename = "high")]
    High,
}
/// Typed native `ResponsesRequestText` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ResponsesRequestText {
    /// Native `format` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub format: Option<Value>,
    /// Native `verbosity` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub verbosity: Presence<TextVerbosity>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Native `modalities` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponsesRequestModalitiesItem {
    /// Native `text`.
    #[serde(rename = "text")]
    #[default]
    Text,
    /// Native `audio`.
    #[serde(rename = "audio")]
    Audio,
}
/// Typed native `ResponsesRequestAudio` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ResponsesRequestAudio {
    /// Native `voice` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub voice: Option<String>,
    /// Native `format` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub format: Option<String>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Native `truncation` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponsesRequestTruncation {
    /// Native `auto`.
    #[serde(rename = "auto")]
    #[default]
    Auto,
    /// Native `disabled`.
    #[serde(rename = "disabled")]
    Disabled,
}
/// Native `mode` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponsesRequestPromptCacheOptionsMode {
    /// Native `explicit`.
    #[serde(rename = "explicit")]
    #[default]
    Explicit,
}
/// Typed native `ResponsesRequestPromptCacheOptions` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ResponsesRequestPromptCacheOptions {
    /// Native `mode` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub mode: Option<ResponsesRequestPromptCacheOptionsMode>,
    /// Native `ttl` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub ttl: Option<String>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `ResponsesRequestPrompt` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ResponsesRequestPrompt {
    /// Native `id` parameter.
    pub id: String,
    /// Native `version` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub version: Option<String>,
    /// Native `variables` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub variables: Option<Extra>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `ResponsesRequest` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ResponsesRequest {
    /// Native `task_type` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub task_type: Option<TaskType>,
    /// Native `model` parameter.
    pub model: String,
    /// Native `input` parameter.
    #[serde(default)]
    pub input: ResponsesInput,
    /// Native `instructions` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub instructions: Presence<ResponsesInput>,
    /// Native `stream` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "openai_stream_flag"
    )]
    pub stream: Option<bool>,
    /// Native `stream_options` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub stream_options: Presence<ResponsesRequestStreamOptions>,
    /// Native `store` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub store: Presence<bool>,
    /// Native `previous_response_id` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub previous_response_id: Presence<String>,
    /// Native `conversation` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub conversation: Presence<Value>,
    /// Native `background` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub background: Presence<bool>,
    /// Native `tools` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub tools: Presence<Vec<Tool>>,
    /// Native `tool_choice` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub tool_choice: Presence<ToolChoice>,
    /// Native `parallel_tool_calls` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub parallel_tool_calls: Presence<bool>,
    /// Native `max_tool_calls` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    #[serde(serialize_with = "serialize_native_number")]
    pub max_tool_calls: Presence<serde_json::Number>,
    /// Native `temperature` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub temperature: Presence<f64>,
    /// Native `top_p` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub top_p: Presence<f64>,
    /// Native `max_output_tokens` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    #[serde(serialize_with = "serialize_native_number")]
    pub max_output_tokens: Presence<serde_json::Number>,
    /// Native `reasoning` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub reasoning: Presence<Reasoning>,
    /// Native `text` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub text: Presence<ResponsesRequestText>,
    /// Native `include` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub include: Presence<Vec<String>>,
    /// Native `top_logprobs` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    #[serde(serialize_with = "serialize_native_number")]
    pub top_logprobs: Presence<serde_json::Number>,
    /// Native `metadata` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub metadata: Presence<Extra>,
    /// Native `service_tier` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub service_tier: Presence<String>,
    /// Native `context_management` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub context_management: Presence<Vec<Extra>>,
    /// Native `modalities` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub modalities: Presence<Vec<ResponsesRequestModalitiesItem>>,
    /// Native `audio` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub audio: Presence<ResponsesRequestAudio>,
    /// Native `seed` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    #[serde(serialize_with = "serialize_native_number")]
    pub seed: Presence<f64>,
    /// Native `truncation` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub truncation: Presence<ResponsesRequestTruncation>,
    /// Native `prompt_cache_key` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub prompt_cache_key: Presence<String>,
    /// Native `prompt_cache_retention` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub prompt_cache_retention: Presence<String>,
    /// Native `prompt_cache_options` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub prompt_cache_options: Option<ResponsesRequestPromptCacheOptions>,
    /// Native `user` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub user: Presence<String>,
    /// Native `safety_identifier` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub safety_identifier: Presence<String>,
    /// Native `prompt` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub prompt: Presence<ResponsesRequestPrompt>,
    /// Native `moderation` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub moderation: Presence<Extra>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Native `type` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum CacheControlType {
    /// Native `ephemeral`.
    #[serde(rename = "ephemeral")]
    #[default]
    Ephemeral,
}
/// Typed native `CacheControl` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct CacheControl {
    /// Native `type` parameter.
    #[serde(rename = "type")]
    pub kind: CacheControlType,
    /// Native `ttl` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub ttl: Option<String>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `MessagesRequestContextManagement` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct MessagesRequestContextManagement {
    /// Native `edits` parameter.
    pub edits: Vec<Extra>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Native `service_tier` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum MessagesServiceTier {
    /// Native `auto`.
    #[serde(rename = "auto")]
    #[default]
    Auto,
    /// Native `standard_only`.
    #[serde(rename = "standard_only")]
    StandardOnly,
}
/// Typed native `MessagesRequest` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct MessagesRequest {
    /// Native `task_type` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub task_type: Option<TaskType>,
    /// Native `model` parameter.
    pub model: String,
    /// Native `messages` parameter.
    pub messages: Vec<Message>,
    /// Native `max_tokens` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(serialize_with = "serialize_native_number")]
    pub max_tokens: Option<serde_json::Number>,
    /// Native `system` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub system: Presence<Content>,
    /// Native `stream` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub stream: Option<bool>,
    /// Native `temperature` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub temperature: Option<f64>,
    /// Native `top_p` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub top_p: Option<f64>,
    /// Native `top_k` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub top_k: Presence<f64>,
    /// Native `cache_control` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub cache_control: Presence<CacheControl>,
    /// Native `stop_sequences` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub stop_sequences: Option<Vec<String>>,
    /// Native `tools` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub tools: Option<Vec<Tool>>,
    /// Native `mcp_servers` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub mcp_servers: Option<Vec<McpServer>>,
    /// Native `tool_choice` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub tool_choice: Option<MessagesToolChoice>,
    /// Native `thinking` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub thinking: Option<Thinking>,
    /// Native `output_config` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub output_config: Option<MessagesOutputConfig>,
    /// Native `metadata` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub metadata: Presence<Extra>,
    /// Native `context_management` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub context_management: Presence<MessagesRequestContextManagement>,
    /// Native `speed` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub speed: Option<MessagesSpeed>,
    /// Native `fallbacks` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub fallbacks: Presence<MessagesFallbacks>,
    /// Native `fallback_credit_token` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub fallback_credit_token: Presence<MessagesCreditToken>,
    /// Native `container` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub container: Presence<Value>,
    /// Native `service_tier` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub service_tier: Presence<MessagesServiceTier>,
    /// Native `inference_geo` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub inference_geo: Option<String>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `ChatCompletionsRequestStreamOptions` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ChatCompletionsRequestStreamOptions {
    /// Native `include_usage` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub include_usage: Option<bool>,
    /// Native `include_obfuscation` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub include_obfuscation: Option<bool>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Native `type` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum ChatCompletionsRequestWebSearchOptionsUserLocationType {
    /// Native `approximate`.
    #[serde(rename = "approximate")]
    #[default]
    Approximate,
}
/// Typed native `ChatCompletionsRequestWebSearchOptionsUserLocationApproximate` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ChatCompletionsRequestWebSearchOptionsUserLocationApproximate {
    /// Native `city` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub city: Option<String>,
    /// Native `country` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub country: Option<String>,
    /// Native `region` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub region: Option<String>,
    /// Native `timezone` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub timezone: Option<String>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `ChatCompletionsRequestWebSearchOptionsUserLocation` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ChatCompletionsRequestWebSearchOptionsUserLocation {
    /// Native `type` parameter.
    #[serde(rename = "type")]
    pub kind: ChatCompletionsRequestWebSearchOptionsUserLocationType,
    /// Native `approximate` parameter.
    pub approximate: ChatCompletionsRequestWebSearchOptionsUserLocationApproximate,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `ChatCompletionsRequestWebSearchOptions` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ChatCompletionsRequestWebSearchOptions {
    /// Native `search_context_size` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub search_context_size: Option<TextVerbosity>,
    /// Native `user_location` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub user_location: Presence<ChatCompletionsRequestWebSearchOptionsUserLocation>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `ChatCompletionsRequest` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(remote = "Self")]
pub struct ChatCompletionsRequest {
    /// Native `task_type` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub task_type: Option<TaskType>,
    /// Native `model` parameter.
    pub model: String,
    /// Native `messages` parameter.
    pub messages: Vec<Message>,
    /// Native `stream` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub stream: Option<bool>,
    /// Native `stream_options` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub stream_options: Option<ChatCompletionsRequestStreamOptions>,
    /// Native `web_search_options` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub web_search_options: Presence<ChatCompletionsRequestWebSearchOptions>,
    /// Native `tools` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub tools: Option<Vec<Tool>>,
    /// Native `tool_choice` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub tool_choice: Option<ToolChoice>,
    /// Native `parallel_tool_calls` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub parallel_tool_calls: Option<bool>,
    /// Native `temperature` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub temperature: Presence<f64>,
    /// Native `top_p` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub top_p: Presence<f64>,
    /// Native `max_completion_tokens` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    #[serde(serialize_with = "serialize_native_number")]
    pub max_completion_tokens: Presence<serde_json::Number>,
    /// Native `max_tokens` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    #[serde(serialize_with = "serialize_native_number")]
    pub max_tokens: Presence<serde_json::Number>,
    /// Native `reasoning_effort` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub reasoning_effort: Presence<ReasoningEffort>,
    /// Native `prompt_cache_key` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub prompt_cache_key: Presence<String>,
    /// Native `response_format` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub response_format: Option<Value>,
    /// Native `stop` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub stop: Presence<Value>,
    /// Native `seed` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    #[serde(serialize_with = "serialize_native_number")]
    pub seed: Presence<f64>,
    /// Native `logprobs` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub logprobs: Presence<bool>,
    /// Native `top_logprobs` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    #[serde(serialize_with = "serialize_native_number")]
    pub top_logprobs: Presence<serde_json::Number>,
    /// Native `logit_bias` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub logit_bias: Presence<Extra>,
    /// Native `frequency_penalty` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub frequency_penalty: Presence<f64>,
    /// Native `presence_penalty` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub presence_penalty: Presence<f64>,
    /// Native `n` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub n: Option<u64>,
    /// Native `user` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub user: Option<String>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Native `mode` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum ReasoningMode {
    /// Native `adaptive`.
    #[serde(rename = "adaptive")]
    #[default]
    Adaptive,
    /// Native `manual`.
    #[serde(rename = "manual")]
    Manual,
}
/// Native `context` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum ReasoningContext {
    /// Native `auto`.
    #[serde(rename = "auto")]
    #[default]
    Auto,
    /// Native `all_turns`.
    #[serde(rename = "all_turns")]
    AllTurns,
    /// Native `current_turn`.
    #[serde(rename = "current_turn")]
    CurrentTurn,
}
/// Typed native `Reasoning` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Reasoning {
    /// Native `mode` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub mode: Option<ReasoningMode>,
    /// Native `budget_tokens` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub budget_tokens: Presence<u64>,
    /// Native `effort` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub effort: Presence<ReasoningEffort>,
    /// Native `summary` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub summary: Presence<ReasoningSummary>,
    /// Native `context` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub context: Presence<ReasoningContext>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Native `role` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum GeminiContentRole {
    /// Native `model`.
    #[serde(rename = "model")]
    #[default]
    Model,
    /// Native `user`.
    #[serde(rename = "user")]
    User,
}
/// Typed native `GeminiContent` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct GeminiContent {
    /// Native `role` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub role: Option<GeminiContentRole>,
    /// Native `parts` parameter.
    pub parts: Vec<Value>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `GeminiRequestSystemInstructionPartsItem` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct GeminiRequestSystemInstructionPartsItem {
    /// Native `text` parameter.
    pub text: String,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `GeminiRequestSystemInstruction` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct GeminiRequestSystemInstruction {
    /// Native `role` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub role: Option<String>,
    /// Native `parts` parameter.
    pub parts: Vec<GeminiRequestSystemInstructionPartsItem>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Native `thinkingLevel` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum GeminiGenerationConfigThinkingConfigThinkingLevel {
    /// Native `low`.
    #[serde(rename = "low")]
    Low,
    /// Native `medium`.
    #[serde(rename = "medium")]
    Medium,
    /// Native `high`.
    #[serde(rename = "high")]
    High,
    /// Native `minimal`.
    #[serde(rename = "minimal")]
    #[default]
    Minimal,
    /// Native `xhigh`.
    #[serde(rename = "xhigh")]
    Xhigh,
    /// Native `MINIMAL`.
    #[serde(rename = "MINIMAL")]
    MINIMAL,
    /// Native `LOW`.
    #[serde(rename = "LOW")]
    LOW,
    /// Native `MEDIUM`.
    #[serde(rename = "MEDIUM")]
    MEDIUM,
    /// Native `HIGH`.
    #[serde(rename = "HIGH")]
    HIGH,
    /// Native `XHIGH`.
    #[serde(rename = "XHIGH")]
    XHIGH,
}
/// Typed native `GeminiGenerationConfigThinkingConfig` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct GeminiGenerationConfigThinkingConfig {
    /// Native `thinkingBudget` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "thinkingBudget")]
    pub thinking_budget: Option<f64>,
    /// Native `thinkingLevel` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "thinkingLevel")]
    pub thinking_level: Option<GeminiGenerationConfigThinkingConfigThinkingLevel>,
    /// Native `includeThoughts` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "includeThoughts")]
    pub include_thoughts: Option<bool>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Native `responseModalities` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum GeminiGenerationConfigResponseModalitiesItem {
    /// Native `TEXT`.
    #[serde(rename = "TEXT")]
    #[default]
    TEXT,
}
/// Native `mediaResolution` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum GeminiGenerationConfigMediaResolution {
    /// Native `MEDIA_RESOLUTION_UNSPECIFIED`.
    #[serde(rename = "MEDIA_RESOLUTION_UNSPECIFIED")]
    #[default]
    MEDIARESOLUTIONUNSPECIFIED,
    /// Native `MEDIA_RESOLUTION_LOW`.
    #[serde(rename = "MEDIA_RESOLUTION_LOW")]
    MEDIARESOLUTIONLOW,
    /// Native `MEDIA_RESOLUTION_MEDIUM`.
    #[serde(rename = "MEDIA_RESOLUTION_MEDIUM")]
    MEDIARESOLUTIONMEDIUM,
    /// Native `MEDIA_RESOLUTION_HIGH`.
    #[serde(rename = "MEDIA_RESOLUTION_HIGH")]
    MEDIARESOLUTIONHIGH,
    /// Native `MEDIA_RESOLUTION_ULTRA_HIGH`.
    #[serde(rename = "MEDIA_RESOLUTION_ULTRA_HIGH")]
    MEDIARESOLUTIONULTRAHIGH,
}
/// Typed native `GeminiGenerationConfig` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct GeminiGenerationConfig {
    /// Native `temperature` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub temperature: Option<f64>,
    /// Native `topP` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "topP")]
    pub top_p: Option<f64>,
    /// Native `topK` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "topK")]
    pub top_k: Option<f64>,
    /// Native `seed` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub seed: Option<f64>,
    /// Native `presencePenalty` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "presencePenalty")]
    pub presence_penalty: Option<f64>,
    /// Native `frequencyPenalty` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "frequencyPenalty")]
    pub frequency_penalty: Option<f64>,
    /// Native `maxOutputTokens` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "maxOutputTokens")]
    pub max_output_tokens: Option<f64>,
    /// Native `stopSequences` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "stopSequences")]
    pub stop_sequences: Option<Vec<String>>,
    /// Native `candidateCount` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "candidateCount")]
    pub candidate_count: Option<f64>,
    /// Native `thinkingConfig` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "thinkingConfig")]
    pub thinking_config: Option<GeminiGenerationConfigThinkingConfig>,
    /// Native `responseLogprobs` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "responseLogprobs")]
    pub response_logprobs: Option<bool>,
    /// Native `logprobs` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub logprobs: Option<f64>,
    /// Native `responseMimeType` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "responseMimeType")]
    pub response_mime_type: Option<String>,
    /// Native `responseSchema` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "responseSchema")]
    pub response_schema: Option<Extra>,
    /// Native `responseJsonSchema` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "responseJsonSchema")]
    pub response_json_schema: Option<Extra>,
    /// Native `responseModalities` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "responseModalities")]
    pub response_modalities: Option<Vec<GeminiGenerationConfigResponseModalitiesItem>>,
    /// Native `mediaResolution` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "mediaResolution")]
    pub media_resolution: Option<GeminiGenerationConfigMediaResolution>,
    /// Native `enableEnhancedCivicAnswers` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "enableEnhancedCivicAnswers")]
    pub enable_enhanced_civic_answers: Option<bool>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Native `mode` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum GeminiRequestToolConfigFunctionCallingConfigMode {
    /// Native `AUTO`.
    #[serde(rename = "AUTO")]
    #[default]
    AUTO,
    /// Native `NONE`.
    #[serde(rename = "NONE")]
    NONE,
    /// Native `ANY`.
    #[serde(rename = "ANY")]
    ANY,
}
/// Typed native `GeminiRequestToolConfigFunctionCallingConfig` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct GeminiRequestToolConfigFunctionCallingConfig {
    /// Native `mode` parameter.
    pub mode: GeminiRequestToolConfigFunctionCallingConfigMode,
    /// Native `allowedFunctionNames` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "allowedFunctionNames")]
    pub allowed_function_names: Option<Vec<String>>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `GeminiRequestToolConfig` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct GeminiRequestToolConfig {
    /// Native `functionCallingConfig` parameter.
    #[serde(rename = "functionCallingConfig")]
    pub function_calling_config: GeminiRequestToolConfigFunctionCallingConfig,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `GeminiRequestSafetySettingsItem` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct GeminiRequestSafetySettingsItem {
    /// Native `category` parameter.
    pub category: String,
    /// Native `threshold` parameter.
    pub threshold: String,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `GeminiRequest` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct GeminiRequest {
    /// Native `task_type` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub task_type: Option<TaskType>,
    /// Native `contents` parameter.
    pub contents: Vec<GeminiContent>,
    /// Native `systemInstruction` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "systemInstruction")]
    pub system_instruction: Option<GeminiRequestSystemInstruction>,
    /// Native `generationConfig` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "generationConfig")]
    pub generation_config: Option<GeminiGenerationConfig>,
    /// Native `tools` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub tools: Option<Vec<Value>>,
    /// Native `toolConfig` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "toolConfig")]
    pub tool_config: Option<GeminiRequestToolConfig>,
    /// Native `safetySettings` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "safetySettings")]
    pub safety_settings: Option<Vec<GeminiRequestSafetySettingsItem>>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `GeminiResponseCandidatesItem` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct GeminiResponseCandidatesItem {
    /// Native `index` parameter.
    pub index: u64,
    /// Native `content` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub content: Option<GeminiContent>,
    /// Native `finishReason` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "finishReason")]
    pub finish_reason: Option<String>,
    /// Native `safetyRatings` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    #[serde(rename = "safetyRatings")]
    pub safety_ratings: Presence<Vec<Extra>>,
    /// Native `citationMetadata` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    #[serde(rename = "citationMetadata")]
    pub citation_metadata: Presence<Extra>,
    /// Native `finishMessage` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    #[serde(rename = "finishMessage")]
    pub finish_message: Presence<String>,
    /// Native `groundingMetadata` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    #[serde(rename = "groundingMetadata")]
    pub grounding_metadata: Presence<Extra>,
    /// Native `urlContextMetadata` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    #[serde(rename = "urlContextMetadata")]
    pub url_context_metadata: Presence<Extra>,
    /// Native `avgLogprobs` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    #[serde(rename = "avgLogprobs")]
    pub avg_logprobs: Presence<f64>,
    /// Native `logprobsResult` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    #[serde(rename = "logprobsResult")]
    pub logprobs_result: Presence<Extra>,
    /// Native `tokenCount` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    #[serde(rename = "tokenCount")]
    pub token_count: Presence<f64>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `GeminiResponse` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct GeminiResponse {
    /// Native `candidates` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub candidates: Option<Vec<GeminiResponseCandidatesItem>>,
    /// Native `responseId` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "responseId")]
    pub response_id: Option<String>,
    /// Native `modelVersion` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "modelVersion")]
    pub model_version: Option<String>,
    /// Native `usageMetadata` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "usageMetadata")]
    pub usage_metadata: Option<Extra>,
    /// Native `promptFeedback` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    #[serde(rename = "promptFeedback")]
    pub prompt_feedback: Presence<Extra>,
    /// Native `modelStatus` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "modelStatus")]
    pub model_status: Option<Extra>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Native `type` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum FunctionToolKind {
    /// Native `function`.
    #[serde(rename = "function")]
    #[default]
    Function,
}
/// Typed native `ResponsesFunctionTool` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ResponsesFunctionTool {
    /// Native `type` parameter.
    #[serde(rename = "type")]
    pub kind: FunctionToolKind,
    /// Native `name` parameter.
    pub name: String,
    /// Native `description` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub description: Presence<String>,
    /// Native `parameters` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub parameters: Presence<Extra>,
    /// Native `strict` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub strict: Presence<bool>,
    /// Native `output_schema` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub output_schema: Presence<Extra>,
    /// Native `allowed_callers` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub allowed_callers: Presence<Vec<String>>,
    /// Native `defer_loading` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub defer_loading: Presence<bool>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `ChatFunctionToolFunction` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ChatFunctionToolFunction {
    /// Native `name` parameter.
    pub name: String,
    /// Native `description` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub description: Presence<String>,
    /// Native `parameters` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub parameters: Presence<Extra>,
    /// Native `strict` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub strict: Presence<bool>,
    /// Native `output_schema` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub output_schema: Presence<Extra>,
    /// Native `allowed_callers` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub allowed_callers: Presence<Vec<String>>,
    /// Native `defer_loading` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub defer_loading: Presence<bool>,
    /// Native `cache_control` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub cache_control: Option<CacheControl>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `ChatFunctionTool` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ChatFunctionTool {
    /// Native `type` parameter.
    #[serde(rename = "type")]
    pub kind: FunctionToolKind,
    /// Native `function` parameter.
    pub function: ChatFunctionToolFunction,
    /// Native `cache_control` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub cache_control: Option<CacheControl>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `MessagesFunctionTool` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct MessagesFunctionTool {
    /// Native `name` parameter.
    pub name: String,
    /// Native `description` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub description: Option<String>,
    /// Native `input_schema` parameter.
    pub input_schema: Extra,
    /// Native `strict` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub strict: Option<bool>,
    /// Native `cache_control` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub cache_control: Option<CacheControl>,
    /// Native `eager_input_streaming` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub eager_input_streaming: Option<bool>,
    /// Native `defer_loading` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub defer_loading: Option<bool>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Native `role` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum AssistantRole {
    /// Native `assistant`.
    #[serde(rename = "assistant")]
    #[default]
    Assistant,
}
/// Native `type` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum ChatReasoningDetailType {
    /// Native `reasoning.summary`.
    #[serde(rename = "reasoning.summary")]
    #[default]
    ReasoningSummary,
    /// Native `reasoning.text`.
    #[serde(rename = "reasoning.text")]
    ReasoningText,
    /// Native `reasoning.encrypted`.
    #[serde(rename = "reasoning.encrypted")]
    ReasoningEncrypted,
}
/// Native `format` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum ChatReasoningDetailFormat {
    /// Native `openai-responses-v1`.
    #[serde(rename = "openai-responses-v1")]
    #[default]
    OpenaiResponsesV1,
    /// Native `anthropic-claude-v1`.
    #[serde(rename = "anthropic-claude-v1")]
    AnthropicClaudeV1,
    /// Native `bedrock-converse-v1`.
    #[serde(rename = "bedrock-converse-v1")]
    BedrockConverseV1,
}
/// Typed native `ChatReasoningDetailTokedex` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ChatReasoningDetailTokedex {
    /// Native `provider` parameter.
    pub provider: String,
    /// Native `continuation_domain` parameter.
    pub continuation_domain: String,
    /// Native `model` parameter.
    pub model: String,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `ChatReasoningDetail` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ChatReasoningDetail {
    /// Native `type` parameter.
    #[serde(rename = "type")]
    pub kind: ChatReasoningDetailType,
    /// Native `id` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub id: Option<String>,
    /// Native `format` parameter.
    pub format: ChatReasoningDetailFormat,
    /// Native `index` parameter.
    pub index: u64,
    /// Native `summary` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub summary: Option<String>,
    /// Native `text` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub text: Option<String>,
    /// Native `signature` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub signature: Option<String>,
    /// Native `data` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub data: Option<String>,
    /// Native `tokedex` parameter.
    pub tokedex: ChatReasoningDetailTokedex,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Native `type` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum ChatUrlCitationType {
    /// Native `url_citation`.
    #[serde(rename = "url_citation")]
    #[default]
    UrlCitation,
}
/// Typed native `ChatUrlCitationUrlCitation` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ChatUrlCitationUrlCitation {
    /// Native `url` parameter.
    pub url: String,
    /// Native `title` parameter.
    pub title: String,
    /// Native `start_index` parameter.
    pub start_index: u64,
    /// Native `end_index` parameter.
    pub end_index: u64,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `ChatUrlCitation` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ChatUrlCitation {
    /// Native `type` parameter.
    #[serde(rename = "type")]
    pub kind: ChatUrlCitationType,
    /// Native `url_citation` parameter.
    pub url_citation: ChatUrlCitationUrlCitation,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Native `type` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum ChatToolCallKind {
    /// Native `function`.
    #[serde(rename = "function")]
    #[default]
    Function,
    /// Native `custom`.
    #[serde(rename = "custom")]
    Custom,
}
/// Typed native `ChatDeltaToolCallsItemFunction` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ChatDeltaToolCallsItemFunction {
    /// Native `name` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub name: Option<String>,
    /// Native `arguments` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub arguments: Option<String>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `ChatDeltaToolCallsItemCustom` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ChatDeltaToolCallsItemCustom {
    /// Native `name` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub name: Option<String>,
    /// Native `input` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub input: Option<String>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `ChatDeltaToolCallsItem` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ChatDeltaToolCallsItem {
    /// Native `index` parameter.
    pub index: u64,
    /// Native `id` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub id: Option<String>,
    /// Native `type` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    #[serde(rename = "type")]
    pub kind: Option<ChatToolCallKind>,
    /// Native `function` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub function: Option<ChatDeltaToolCallsItemFunction>,
    /// Native `custom` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub custom: Option<ChatDeltaToolCallsItemCustom>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `ChatDelta` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ChatDelta {
    /// Native `role` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub role: Option<AssistantRole>,
    /// Native `content` parameter.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub content: Presence<String>,
    /// Native `refusal` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub refusal: Option<String>,
    /// Native `reasoning_content` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub reasoning_content: Option<String>,
    /// Native `reasoning_details` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub reasoning_details: Option<Vec<ChatReasoningDetail>>,
    /// Native `annotations` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub annotations: Option<Vec<ChatUrlCitation>>,
    /// Native `tool_calls` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub tool_calls: Option<Vec<ChatDeltaToolCallsItem>>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Native `media_type` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum MediaSourceTextMediaType {
    /// Native `text/plain`.
    #[serde(rename = "text/plain")]
    #[default]
    TextPlain,
}
/// Native `MediaSource` variants from the shared wire contract.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum MediaSource {
    /// Native `base64` variant.
    #[serde(rename = "base64")]
    Base64 {
        /// Native `media_type` parameter.
        media_type: String,
        /// Native `data` parameter.
        data: String,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// Native `url` variant.
    #[serde(rename = "url")]
    Url {
        /// Native `url` parameter.
        url: String,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// Native `file` variant.
    #[serde(rename = "file")]
    File {
        /// Native `file_id` parameter.
        file_id: String,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// Native `text` variant.
    #[serde(rename = "text")]
    Text {
        /// Native `media_type` parameter.
        media_type: MediaSourceTextMediaType,
        /// Native `data` parameter.
        data: String,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// Native `content` variant.
    #[serde(rename = "content")]
    Content {
        /// Native `content` parameter.
        content: Value,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// An unrecognized native payload, preserved for dialect admission.
    #[serde(untagged)]
    Other(ExtensionBlock),
}
/// Native `name` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum ContentBlockServerToolUseName {
    /// Native `web_search`.
    #[serde(rename = "web_search")]
    #[default]
    WebSearch,
}
/// Native `type` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum ContentBlockServerToolUseCallerType {
    /// Native `direct`.
    #[serde(rename = "direct")]
    #[default]
    Direct,
}
/// Typed native `ContentBlockServerToolUseCaller` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ContentBlockServerToolUseCaller {
    /// Native `type` parameter.
    #[serde(rename = "type")]
    pub kind: ContentBlockServerToolUseCallerType,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `ContentBlockWebSearchToolResultCaller` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ContentBlockWebSearchToolResultCaller {
    /// Native `type` parameter.
    #[serde(rename = "type")]
    pub kind: ContentBlockServerToolUseCallerType,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `ContentBlockToolUseCaller` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ContentBlockToolUseCaller {
    /// Native `type` parameter.
    #[serde(rename = "type")]
    pub kind: ContentBlockServerToolUseCallerType,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `ContentBlockFallbackFrom` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ContentBlockFallbackFrom {
    /// Native `model` parameter.
    pub model: String,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `ContentBlockFallbackTo` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ContentBlockFallbackTo {
    /// Native `model` parameter.
    pub model: String,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `ContentBlockDocumentCitations` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ContentBlockDocumentCitations {
    /// Native `enabled` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub enabled: Option<bool>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `ContentBlockInputTextPromptCacheBreakpoint` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ContentBlockInputTextPromptCacheBreakpoint {
    /// Native `mode` parameter.
    pub mode: ResponsesRequestPromptCacheOptionsMode,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Native `detail` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum ContentBlockInputImageDetail {
    /// Native `low`.
    #[serde(rename = "low")]
    Low,
    /// Native `high`.
    #[serde(rename = "high")]
    High,
    /// Native `auto`.
    #[serde(rename = "auto")]
    #[default]
    Auto,
    /// Native `original`.
    #[serde(rename = "original")]
    Original,
}
/// Typed native `ContentBlockInputImagePromptCacheBreakpoint` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ContentBlockInputImagePromptCacheBreakpoint {
    /// Native `mode` parameter.
    pub mode: ResponsesRequestPromptCacheOptionsMode,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Native `detail` values from the shared wire contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum ContentBlockInputFileDetail {
    /// Native `low`.
    #[serde(rename = "low")]
    Low,
    /// Native `high`.
    #[serde(rename = "high")]
    High,
    /// Native `auto`.
    #[serde(rename = "auto")]
    #[default]
    Auto,
}
/// Typed native `ContentBlockInputAudioInputAudio` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ContentBlockInputAudioInputAudio {
    /// Native `data` parameter.
    pub data: String,
    /// Native `format` parameter.
    pub format: String,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `ContentBlockImageUrlImageUrl` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ContentBlockImageUrlImageUrl {
    /// Native `url` parameter.
    pub url: String,
    /// Native `detail` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub detail: Option<ContentBlockInputImageDetail>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Typed native `ContentBlockFileFile` fields from the shared wire contract.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ContentBlockFileFile {
    /// Native `file_id` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub file_id: Option<String>,
    /// Native `file_data` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub file_data: Option<String>,
    /// Native `filename` parameter.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub filename: Option<String>,
    /// Additional native fields, validated by the selected dialect.
    #[serde(flatten)]
    pub fields: Extra,
}
/// Native `ContentBlock` variants from the shared wire contract.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum ContentBlock {
    /// Native `text` variant.
    #[serde(rename = "text")]
    Text {
        /// Native `text` parameter.
        text: String,
        /// Native `cache_control` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        cache_control: Option<CacheControl>,
        /// Native `citations` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        citations: Option<Vec<Extra>>,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// Native `server_tool_use` variant.
    #[serde(rename = "server_tool_use")]
    ServerToolUse {
        /// Native `id` parameter.
        id: String,
        /// Native `name` parameter.
        name: ContentBlockServerToolUseName,
        /// Native `input` parameter.
        input: Extra,
        /// Native `cache_control` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        cache_control: Option<CacheControl>,
        /// Native `caller` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        caller: Option<ContentBlockServerToolUseCaller>,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// Native `web_search_tool_result` variant.
    #[serde(rename = "web_search_tool_result")]
    WebSearchToolResult {
        /// Native `tool_use_id` parameter.
        tool_use_id: String,
        /// Native `cache_control` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        cache_control: Option<CacheControl>,
        /// Native `caller` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        caller: Option<ContentBlockWebSearchToolResultCaller>,
        /// Native `content` parameter.
        content: Value,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// Native `thinking` variant.
    #[serde(rename = "thinking")]
    Thinking {
        /// Native `thinking` parameter.
        thinking: String,
        /// Native `signature` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        signature: Option<String>,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// Native `redacted_thinking` variant.
    #[serde(rename = "redacted_thinking")]
    RedactedThinking {
        /// Native `data` parameter.
        data: String,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// Native `tool_use` variant.
    #[serde(rename = "tool_use")]
    ToolUse {
        /// Native `id` parameter.
        id: String,
        /// Native `name` parameter.
        name: String,
        /// Native `input` parameter.
        input: Extra,
        /// Native `signature` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        signature: Option<String>,
        /// Native `cache_control` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        cache_control: Option<CacheControl>,
        /// Native `caller` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        caller: Option<ContentBlockToolUseCaller>,
        /// Native `toolset_name` parameter.
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        toolset_name: Presence<Value>,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// Native `fallback` variant.
    #[serde(rename = "fallback")]
    Fallback {
        /// Native `from` parameter.
        from: ContentBlockFallbackFrom,
        /// Native `to` parameter.
        to: ContentBlockFallbackTo,
        /// Native `trigger` parameter.
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        trigger: Presence<Extra>,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// Native `image` variant.
    #[serde(rename = "image")]
    Image {
        /// Native `source` parameter.
        source: MediaSource,
        /// Native `cache_control` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        cache_control: Option<CacheControl>,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// Native `document` variant.
    #[serde(rename = "document")]
    Document {
        /// Native `source` parameter.
        source: MediaSource,
        /// Native `title` parameter.
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        title: Presence<String>,
        /// Native `context` parameter.
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        context: Presence<String>,
        /// Native `citations` parameter.
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        citations: Presence<ContentBlockDocumentCitations>,
        /// Native `cache_control` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        cache_control: Option<CacheControl>,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// Native `tool_result` variant.
    #[serde(rename = "tool_result")]
    ToolResult {
        /// Native `tool_use_id` parameter.
        tool_use_id: String,
        /// Native `content` parameter.
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        content: Presence<Content>,
        /// Native `is_error` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        is_error: Option<bool>,
        /// Native `cache_control` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        cache_control: Option<CacheControl>,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// Native `input_text` variant.
    #[serde(rename = "input_text")]
    InputText {
        /// Native `text` parameter.
        text: String,
        /// Native `prompt_cache_breakpoint` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        prompt_cache_breakpoint: Option<ContentBlockInputTextPromptCacheBreakpoint>,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// Native `input_image` variant.
    #[serde(rename = "input_image")]
    InputImage {
        /// Native `image_url` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        image_url: Option<String>,
        /// Native `file_id` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        file_id: Option<String>,
        /// Native `media_type` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        media_type: Option<String>,
        /// Native `detail` parameter.
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        detail: Presence<ContentBlockInputImageDetail>,
        /// Native `prompt_cache_breakpoint` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        prompt_cache_breakpoint: Option<ContentBlockInputImagePromptCacheBreakpoint>,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// Native `input_file` variant.
    #[serde(rename = "input_file")]
    InputFile {
        /// Native `file_id` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        file_id: Option<String>,
        /// Native `file_data` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        file_data: Option<String>,
        /// Native `file_url` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        file_url: Option<String>,
        /// Native `filename` parameter.
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        filename: Presence<String>,
        /// Native `media_type` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        media_type: Option<String>,
        /// Native `detail` parameter.
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        detail: Presence<ContentBlockInputFileDetail>,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// Native `input_audio` variant.
    #[serde(rename = "input_audio")]
    InputAudio {
        /// Native `input_audio` parameter.
        input_audio: ContentBlockInputAudioInputAudio,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// Native `output_text` variant.
    #[serde(rename = "output_text")]
    OutputText {
        /// Native `text` parameter.
        text: String,
        /// Native `annotations` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        annotations: Option<Vec<Extra>>,
        /// Native `logprobs` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        logprobs: Option<Vec<Extra>>,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// Native `refusal` variant.
    #[serde(rename = "refusal")]
    Refusal {
        /// Native `refusal` parameter.
        refusal: String,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// Native `reasoning_text` variant.
    #[serde(rename = "reasoning_text")]
    ReasoningText {
        /// Native `text` parameter.
        text: String,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// Native `output_audio` variant.
    #[serde(rename = "output_audio")]
    OutputAudio {
        /// Native `id` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        id: Option<String>,
        /// Native `data` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        data: Option<String>,
        /// Native `transcript` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        transcript: Option<String>,
        /// Native `expires_at` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        expires_at: Option<f64>,
        /// Native `format` parameter.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        format: Option<String>,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// Native `image_url` variant.
    #[serde(rename = "image_url")]
    ImageUrl {
        /// Native `image_url` parameter.
        image_url: ContentBlockImageUrlImageUrl,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// Native `file` variant.
    #[serde(rename = "file")]
    File {
        /// Native `file` parameter.
        file: ContentBlockFileFile,
        /// Additional native properties.
        #[serde(flatten)]
        fields: Extra,
    },
    /// An unrecognized native payload, preserved for dialect admission.
    #[serde(untagged)]
    Other(ExtensionBlock),
}
