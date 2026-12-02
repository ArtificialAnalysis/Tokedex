//! Canonical wire shapes used across the SDK.
//!
//! Port of `core/src/types.ts`. All canonical types derive
//! `Clone, Debug, Serialize, Deserialize, PartialEq` and use
//! `#[serde(rename_all = "camelCase")]` so the IR JSON matches the TypeScript
//! wire shape exactly (`maxOutputTokens`, `toolCalls`, `inputTokens`, …).
//! TS `readonly` is the Rust default (move/borrow); hooks return new values,
//! never mutate — same convention.
//!
//! Optional fields are `Option<T>` with `#[serde(skip_serializing_if = "Option::is_none")]`
//! so the TS conditional-spread (`...(x !== undefined ? {x} : {})`) becomes
//! skip-if-none and preserves wire shape. The open lanes (`provider_options`,
//! `extra`, `provider_metadata`) are [`MetadataBag`]s; `ToolCall.arguments` and
//! `ChatResponse.raw` are `serde_json::Value` (the Rust analog of TS `unknown`).

use std::collections::BTreeMap;

use bon::Builder;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub use crate::finish_reason::FinishReason;
use crate::tools::ToolDef;

/// An open, namespaced metadata lane: `namespace → { key → value }`.
///
/// The Rust analog of TS `Record<string, Record<string, unknown>>`. `BTreeMap`
/// (and the `BTreeMap`-backed `serde_json::Map`) give deterministic key order
/// for snapshot/round-trip tests.
pub type MetadataBag = BTreeMap<String, Map<String, Value>>;

/// A caller-authored cache boundary, carried with the part it ends.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PromptCacheBreakpoint {
    #[serde(rename = "type")]
    pub kind: PromptCacheBreakpointKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<MetadataBag>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum PromptCacheBreakpointKind {
    #[default]
    #[serde(rename = "prompt_cache_breakpoint")]
    PromptCacheBreakpoint,
}

// Content

/// A binary payload reference (image/audio/file), tagged by `type`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum BinarySource {
    Url {
        url: String,
        /// Optional MIME type.
        #[serde(skip_serializing_if = "Option::is_none")]
        media_type: Option<String>,
    },
    /// A file in the issuing provider's store, scoped to the routed account.
    FileId {
        file_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        provider: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        media_type: Option<String>,
    },
    /// Base64-encoded payload (string form).
    Base64 { media_type: String, data: String },
    /// Raw bytes (array of byte values on the wire; base64 only at the
    /// provider boundary — same as TS `Uint8Array`).
    Bytes { media_type: String, data: Vec<u8> },
}

/// How much detail a vision model should use for an image.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImageDetail {
    Auto,
    /// Low detail (cheaper).
    Low,
    /// High detail.
    High,
    /// Preserve the original image resolution when the native protocol admits it.
    Original,
}

/// Explicit input kinds for a standalone client serving an unreviewed model.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InputModality {
    Image,
    File,
    Audio,
    Video,
}

/// A single part of a multi-part message, tagged by `type`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ContentPart {
    Text {
        text: String,
        #[serde(
            default,
            rename = "promptCacheBreakpoint",
            skip_serializing_if = "Option::is_none"
        )]
        prompt_cache_breakpoint: Option<PromptCacheBreakpoint>,
    },
    Image {
        source: BinarySource,
        /// Optional detail hint.
        #[serde(skip_serializing_if = "Option::is_none")]
        detail: Option<ImageDetail>,
        #[serde(
            default,
            rename = "promptCacheBreakpoint",
            skip_serializing_if = "Option::is_none"
        )]
        prompt_cache_breakpoint: Option<PromptCacheBreakpoint>,
    },
    Audio {
        source: BinarySource,
    },
    File {
        source: BinarySource,
        /// Optional filename.
        #[serde(skip_serializing_if = "Option::is_none")]
        filename: Option<String>,
        #[serde(
            default,
            rename = "promptCacheBreakpoint",
            skip_serializing_if = "Option::is_none"
        )]
        prompt_cache_breakpoint: Option<PromptCacheBreakpoint>,
    },
    /// A video clip with Gemini's per-clip sampling and offsets.
    Video {
        source: BinarySource,
        #[serde(
            default,
            rename = "videoMetadata",
            skip_serializing_if = "Option::is_none"
        )]
        video_metadata: Option<VideoMetadata>,
    },
}

/// Gemini per-clip controls, in the provider's native units.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VideoMetadata {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fps: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_offset: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_offset: Option<String>,
}

/// Message content: either a bare string or an array of parts (`string | ContentPart[]`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum MessageContent {
    Text(String),
    Parts(Vec<ContentPart>),
}

impl From<String> for MessageContent {
    fn from(text: String) -> Self {
        MessageContent::Text(text)
    }
}

impl From<&str> for MessageContent {
    fn from(text: &str) -> Self {
        MessageContent::Text(text.to_owned())
    }
}

// Messages

/// A conversation message, internally tagged on `role`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "role",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Message {
    System {
        content: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt_cache_breakpoint: Option<PromptCacheBreakpoint>,
    },
    User {
        content: MessageContent,
    },
    Assistant {
        content: MessageContent,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        refusal: Option<String>,
        /// Tool calls the assistant emitted.
        #[serde(skip_serializing_if = "Option::is_none")]
        tool_calls: Option<Vec<ToolCall>>,
        /// Reasoning / thinking text.
        #[serde(skip_serializing_if = "Option::is_none")]
        reasoning: Option<String>,
        /// Opaque provider reasoning signature.
        #[serde(skip_serializing_if = "Option::is_none")]
        reasoning_signature: Option<String>,
        /// Authoritative ordered replay state when an SDK projection produced
        /// this turn; the fields above are then convenience views. Hand-authored
        /// history omits it. The flat Chat API carries this canonical replay
        /// envelope unchanged; use `ir` types to inspect canonical response items.
        #[serde(skip_serializing_if = "Option::is_none")]
        replay: Option<Value>,
    },
    Tool {
        /// Id of the tool call this responds to.
        tool_call_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt_cache_breakpoint: Option<PromptCacheBreakpoint>,
        /// Tool-result content. Widened from `String` to [`MessageContent`] so a
        /// tool can return multimodal output (text + image parts). A bare-string
        /// tool result serializes byte-identically (the untagged `Text` arm); the
        /// native-multimodal and downgrade-transform codec paths only trigger on
        /// the array form.
        content: MessageContent,
    },
}

/// A complete assistant turn that can be appended to request history.
///
/// The fixed assistant role is preserved when serialized; other conversation
/// roles cannot be deserialized into this type.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(
    try_from = "Message",
    tag = "role",
    rename = "assistant",
    rename_all = "camelCase"
)]
pub struct AssistantMessage {
    /// Assistant text or multimodal content.
    pub content: MessageContent,
    /// Refusal text when the model declined the request.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refusal: Option<String>,
    /// Tool calls emitted by the model.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCall>>,
    /// Reasoning text included by the provider.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    /// Opaque provider reasoning signature.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_signature: Option<String>,
    /// Authoritative ordered canonical replay state, when available.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replay: Option<Value>,
}

impl AssistantMessage {
    /// Construct an assistant turn with text or multimodal content.
    pub fn new(content: impl Into<MessageContent>) -> Self {
        Self {
            content: content.into(),
            refusal: None,
            tool_calls: None,
            reasoning: None,
            reasoning_signature: None,
            replay: None,
        }
    }
}

impl From<AssistantMessage> for Message {
    fn from(message: AssistantMessage) -> Self {
        Self::Assistant {
            content: message.content,
            refusal: message.refusal,
            tool_calls: message.tool_calls,
            reasoning: message.reasoning,
            reasoning_signature: message.reasoning_signature,
            replay: message.replay,
        }
    }
}

impl TryFrom<Message> for AssistantMessage {
    type Error = &'static str;

    fn try_from(message: Message) -> Result<Self, Self::Error> {
        match message {
            Message::Assistant {
                content,
                refusal,
                tool_calls,
                reasoning,
                reasoning_signature,
                replay,
            } => Ok(Self {
                content,
                refusal,
                tool_calls,
                reasoning,
                reasoning_signature,
                replay,
            }),
            _ => Err("expected an assistant message"),
        }
    }
}

// Tool calls

/// A tool call emitted by the model. `arguments` is open (`unknown` → `Value`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    /// Raw JSON arguments; validated against the tool schema later.
    pub arguments: Value,
    /// Opaque, provider-neutral signature that must ride back on this exact tool
    /// call when the assistant turn is replayed in history. Google/Gemini thinking
    /// models attach a `thoughtSignature` to each `functionCall` part and 400 if
    /// it is not returned on the next turn; core owns the opaque bytes, never their
    /// meaning (mirrors `AssistantMessage.reasoning_signature` for reasoning blocks).
    /// Absent for providers that do not sign tool calls.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
}

/// Whether/which tool the model must call (`'auto' | 'none' | 'required' | {type:'tool',name}`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ToolChoice {
    Mode(ToolChoiceMode),
    /// Force a specific named tool.
    Named(NamedToolChoice),
}

/// The simple tool-choice modes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolChoiceMode {
    /// The model decides whether to call tools.
    Auto,
    /// The model must not call tools.
    None,
    /// The model must call a tool.
    Required,
}

/// Force a specific tool by name (`{ type: 'tool', name }`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct NamedToolChoice {
    /// Discriminant; always `"tool"`.
    #[serde(rename = "type")]
    pub kind: NamedToolKind,
    pub name: String,
}

/// The discriminant tag for [`NamedToolChoice`] — always `tool`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NamedToolKind {
    Tool,
}

// Reasoning / response format

/// Reasoning effort knob (`'low' | 'medium' | 'high'`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReasoningEffort {
    None,
    Minimal,
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}

pub const REASONING_EFFORTS: &[ReasoningEffort] = &[
    ReasoningEffort::None,
    ReasoningEffort::Minimal,
    ReasoningEffort::Low,
    ReasoningEffort::Medium,
    ReasoningEffort::High,
    ReasoningEffort::Xhigh,
    ReasoningEffort::Max,
];
impl ReasoningEffort {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Minimal => "minimal",
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Xhigh => "xhigh",
            Self::Max => "max",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReasoningMode {
    Manual,
    Adaptive,
}

/// Per-request reasoning configuration.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReasoningConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<ReasoningMode>,
    #[serde(default, skip_serializing_if = "crate::ir::Presence::is_absent")]
    pub display: crate::ir::Presence<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_thoughts: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extensions: Option<MetadataBag>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<ReasoningEffort>,
    /// Explicit thinking-token budget.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub budget_tokens: Option<u32>,
}

/// How the model should format its response (`'text' | 'json' | {jsonSchema, …}`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ResponseFormat {
    Mode(ResponseFormatMode),
    /// JSON constrained by a schema.
    JsonSchema {
        /// JSON Schema to constrain output (`unknown` → `Value`).
        #[serde(rename = "jsonSchema")]
        json_schema: Value,
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        /// Whether to enforce strict mode (translator default is `true` when omitted).
        #[serde(default, skip_serializing_if = "crate::ir::Presence::is_absent")]
        strict: crate::ir::Presence<bool>,
    },
}

/// The simple response-format modes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResponseFormatMode {
    Text,
    /// Arbitrary JSON (no schema).
    Json,
}

// Request

/// Portable controls for a Chat-compatible provider's streamed usage frame.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatStreamOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_usage: Option<bool>,
}

/// A canonical chat request. Built ergonomically via the `bon` builder:
/// `ChatRequest::builder().model("…").messages(vec![…]).build()`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Builder)]
#[builder(on(String, into))]
#[serde(rename_all = "camelCase")]
pub struct ChatRequest {
    pub model: String,
    pub messages: Vec<Message>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<ToolDef>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_choice: Option<ToolChoice>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_p: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[builder(into)]
    pub max_output_tokens: Option<serde_json::Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream_options: Option<ChatStreamOptions>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_sequences: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<ReasoningConfig>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_format: Option<ResponseFormat>,
    /// Portable RNG seed (per-provider placement lives in each codec).
    #[serde(skip_serializing_if = "Option::is_none")]
    #[builder(into)]
    pub seed: Option<serde_json::Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub logprobs: Option<bool>,
    /// Number of logprob alternatives per token.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[builder(into)]
    pub top_logprobs: Option<serde_json::Number>,
    /// Allow multiple tool calls per turn.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parallel_tool_calls: Option<bool>,
    /// Inbound provider-options lane (namespaced).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_options: Option<MetadataBag>,
    /// Inbound free-form extras lane (namespaced).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extra: Option<MetadataBag>,
    /// Free-form tags propagated to hooks/observers/sinks.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
}

// Response

/// Token usage accounting.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    /// `input + output`.
    pub total_tokens: u64,
    /// Reasoning tokens counted within `output_tokens`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_output_tokens: Option<u64>,
    /// Prompt tokens served from cache.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cached_input_tokens: Option<u64>,
    /// Tokens written to the prompt cache.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_creation_input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_input_tokens: Option<u64>,
}

/// A completed chat response.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fidelity: Option<crate::ir::FidelityDecision>,
    pub id: String,
    pub provider: String,
    pub model: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refusal: Option<String>,
    /// A complete, validated appendable assistant turn ([`Message::Assistant`]),
    /// or `None` when this response or stream ended before such a turn could be
    /// assembled.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assistant: Option<AssistantMessage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    /// Opaque provider reasoning signature.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_signature: Option<String>,
    pub tool_calls: Vec<ToolCall>,
    pub finish_reason: FinishReason,
    pub usage: Usage,
    /// Verbatim provider response body (`unknown` → `Value`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw: Option<Value>,
    /// Outbound provider-metadata lane (namespaced).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_metadata: Option<MetadataBag>,
    /// OpenAI-shaped per-choice response logprobs, carried through the IR
    /// VERBATIM as an opaque PASSTHROUGH — NOT a normalized cross-provider model
    /// (mirror of the request-side `logprobs`/`top_logprobs` philosophy: core
    /// owns the value, never the shape). Only OpenAI-family Chat Completions
    /// upstreams populate it (captured only when the upstream returned a logprobs
    /// OBJECT). Anthropic/Google have no logprobs wire shape, so their decoders
    /// leave it absent — the OpenAI egress then emits the wire's `logprobs: null`
    /// default. The nested per-token detail is intentionally opaque
    /// (`serde_json::Value`) so it round-trips whatever the provider emits.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub logprobs: Option<Value>,
}

// Streaming deltas

/// A fragment of a streamed tool call.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallDelta {
    pub index: u32,
    /// Usually only on the first fragment.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// Usually only on the first fragment.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Chunk of string-encoded arguments to accumulate.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub arguments_chunk: Option<String>,
    /// Opaque tool-call signature (see [`ToolCall::signature`]). Providers that
    /// stream a complete tool call in one frame (Google) carry it on the identity
    /// delta.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
}

/// A streamed delta — any subset of fields may be present.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatDelta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fidelity: Option<crate::ir::FidelityDecision>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refusal: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_signature: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_delta: Option<ToolCallDelta>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finish_reason: Option<FinishReason>,
    /// Typically on the terminal chunk.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<Usage>,
    /// Streaming half of the outbound provider-metadata lane.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_metadata: Option<MetadataBag>,
    /// Streaming half of [`ChatResponse::logprobs`] — the per-chunk OpenAI
    /// logprobs fragment (`choices[0].logprobs`, a sibling of `delta` on the
    /// wire). Provider stream extractors emit one when an upstream chunk carries
    /// a logprobs OBJECT; the OpenAI egress re-emits it verbatim at the choice
    /// level. Passthrough only (opaque `serde_json::Value`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub logprobs: Option<Value>,
    /// Present only on a validated completed stream terminal.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assistant: Option<AssistantMessage>,
}

/// The prompt or transcript supplied to structured output and tool workflows.
/// Generation settings belong to the operation's options, separately from this input.
#[derive(Clone, Debug, PartialEq)]
pub enum ChatInput {
    /// A single user prompt.
    Prompt(String),
    /// A complete, replayable transcript.
    Messages(Vec<Message>),
}
impl ChatInput {
    /// Consume the input as a transcript, wrapping a prompt in one user message.
    pub fn into_messages(self) -> Vec<Message> {
        match self {
            Self::Prompt(prompt) => vec![Message::User {
                content: prompt.into(),
            }],
            Self::Messages(messages) => messages,
        }
    }
}
impl From<String> for ChatInput {
    fn from(value: String) -> Self {
        Self::Prompt(value)
    }
}
impl From<&str> for ChatInput {
    fn from(value: &str) -> Self {
        Self::Prompt(value.into())
    }
}
impl From<Vec<Message>> for ChatInput {
    fn from(value: Vec<Message>) -> Self {
        Self::Messages(value)
    }
}

// Call input (prompt-or-request)

/// The prompt-or-request slot accepted by low-level Chat and streaming calls.
///
/// Unifies the TS `chat(router, "hi")` vs `chat(router, request)` overloads
/// through `impl Into<ChatCallInput>`, eliminating the `normalize*Args`
/// runtime-disambiguation surface (the input slot is the prompt/messages; the
/// options bag is everything else).
#[derive(Clone, Debug, PartialEq)]
pub enum ChatCallInput {
    /// Bare prompt (becomes a single user message).
    Prompt(String),
    Request(Box<ChatRequest>),
}

impl From<&str> for ChatCallInput {
    fn from(prompt: &str) -> Self {
        ChatCallInput::Prompt(prompt.to_owned())
    }
}

impl From<String> for ChatCallInput {
    fn from(prompt: String) -> Self {
        ChatCallInput::Prompt(prompt)
    }
}

impl From<ChatRequest> for ChatCallInput {
    fn from(request: ChatRequest) -> Self {
        ChatCallInput::Request(Box::new(request))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Round-trip a value through `Value` (object-key-order-independent) and
    /// back into its type, asserting both the wire shape and structural equality.
    fn assert_round_trip<T>(value: &T, expected_wire: Value)
    where
        T: Serialize + serde::de::DeserializeOwned + PartialEq + std::fmt::Debug,
    {
        let wire = serde_json::to_value(value).unwrap();
        assert_eq!(wire, expected_wire, "serialized wire shape mismatch");
        let back: T = serde_json::from_value(expected_wire).unwrap();
        assert_eq!(&back, value, "deserialized value mismatch");
    }

    #[test]
    fn message_system_user_tool_wire_shapes() {
        assert_round_trip(
            &Message::System {
                prompt_cache_breakpoint: None,
                content: "be terse".into(),
            },
            json!({ "role": "system", "content": "be terse" }),
        );
        assert_round_trip(
            &Message::User {
                content: MessageContent::Text("Hi".into()),
            },
            json!({ "role": "user", "content": "Hi" }),
        );
        assert_round_trip(
            &Message::Tool {
                prompt_cache_breakpoint: None,
                tool_call_id: "call_1".into(),
                content: "42".into(),
            },
            json!({ "role": "tool", "toolCallId": "call_1", "content": "42" }),
        );
    }

    #[test]
    fn message_content_string_or_parts() {
        assert_round_trip(&MessageContent::Text("hello".into()), json!("hello"));
        assert_round_trip(
            &MessageContent::Parts(vec![
                ContentPart::Text {
                    prompt_cache_breakpoint: None,
                    text: "look".into(),
                },
                ContentPart::Image {
                    prompt_cache_breakpoint: None,
                    source: BinarySource::Url {
                        url: "https://x/y.png".into(),
                        media_type: None,
                    },
                    detail: Some(ImageDetail::High),
                },
            ]),
            json!([
                { "type": "text", "text": "look" },
                { "type": "image", "source": { "type": "url", "url": "https://x/y.png" }, "detail": "high" }
            ]),
        );
    }

    #[test]
    fn usage_camel_cases_and_skips_optional_lanes() {
        assert_round_trip(
            &Usage {
                input_tokens: 4,
                output_tokens: 1,
                total_tokens: 5,
                reasoning_output_tokens: None,
                cached_input_tokens: None,
                cache_creation_input_tokens: None,
                image_input_tokens: None,
                audio_input_tokens: None,
            },
            json!({ "inputTokens": 4, "outputTokens": 1, "totalTokens": 5 }),
        );
    }

    // Drives off the canonical `request` recorded in conformance/vectors/openai/base.json.
    // Drives off conformance/vectors/openai/structured.json `request`.
    #[test]
    fn structured_chat_request_matches_conformance_canonical_request() {
        let req = ChatRequest::builder()
            .model("gpt-4o-mini")
            .messages(vec![Message::User {
                content: MessageContent::Text("Give me city info for Tokyo.".into()),
            }])
            .response_format(ResponseFormat::JsonSchema {
                json_schema: json!({
                    "type": "object",
                    "properties": { "city": { "type": "string" }, "population": { "type": "number" } },
                    "required": ["city", "population"],
                    "additionalProperties": false
                }),
                name: Some("city_info".into()),
                description: None,
                strict: crate::ir::Presence::Value(true),
            })
            .build();
        assert_round_trip(
            &req,
            json!({
                "model": "gpt-4o-mini",
                "messages": [{ "role": "user", "content": "Give me city info for Tokyo." }],
                "responseFormat": {
                    "name": "city_info",
                    "jsonSchema": {
                        "type": "object",
                        "properties": { "city": { "type": "string" }, "population": { "type": "number" } },
                        "required": ["city", "population"],
                        "additionalProperties": false
                    },
                    "strict": true
                }
            }),
        );
    }

    #[test]
    fn chat_request_metadata_lanes_round_trip() {
        let mut bag = MetadataBag::new();
        let mut inner = Map::new();
        inner.insert("reasoning".into(), json!({ "effort": "high" }));
        bag.insert("openai".into(), inner);
        let req = ChatRequest::builder()
            .model("m")
            .messages(vec![Message::User {
                content: MessageContent::Text("x".into()),
            }])
            .provider_options(bag)
            .tags(vec!["a".into(), "b".into()])
            .build();
        assert_round_trip(
            &req,
            json!({
                "model": "m",
                "messages": [{ "role": "user", "content": "x" }],
                "providerOptions": { "openai": { "reasoning": { "effort": "high" } } },
                "tags": ["a", "b"]
            }),
        );
    }

    // Drives off conformance/vectors/openai/base.json `expectedResponseSubset`
    // (asserting the full canonical response is a superset of the pinned keys).
    #[test]
    fn chat_delta_skips_absent_fields() {
        assert_round_trip(
            &ChatDelta {
                refusal: None,
                fidelity: None,
                text: Some("He".into()),
                reasoning: None,
                reasoning_signature: None,
                tool_call_delta: None,
                finish_reason: None,
                usage: None,
                provider_metadata: None,
                logprobs: None,
                assistant: None,
            },
            json!({ "text": "He" }),
        );
        assert_round_trip(
            &ChatDelta {
                refusal: None,
                fidelity: None,
                text: None,
                reasoning: None,
                reasoning_signature: None,
                tool_call_delta: Some(ToolCallDelta {
                    index: 0,
                    id: Some("c1".into()),
                    name: Some("f".into()),
                    arguments_chunk: Some("{\"x\":".into()),
                    signature: None,
                }),
                finish_reason: Some(FinishReason::ToolCalls),
                usage: None,
                provider_metadata: None,
                logprobs: None,
                assistant: None,
            },
            json!({
                "toolCallDelta": { "index": 0, "id": "c1", "name": "f", "argumentsChunk": "{\"x\":" },
                "finishReason": "tool_calls"
            }),
        );
    }
}
