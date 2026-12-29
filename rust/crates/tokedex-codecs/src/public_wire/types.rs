//! Typed public client-dialect requests and results.
use super::{
    ChatCompletionsRequest, ChatFunctionTool, ContentBlock, FunctionName, McpServer, McpServerKind,
    MessagesFunctionTool, MessagesRequest, ResponsesFunctionTool, ResponsesRequest, present,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
pub use tokedex_core::ir::Presence;

/// Uninterpreted, dialect-owned JSON properties.
pub type Extra = Map<String, Value>;

/// Unrecognized content or source payload with its native discriminator and fields.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ExtensionBlock {
    /// Native discriminator.
    #[serde(rename = "type")]
    pub kind: String,
    /// Native text when present.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub text: Option<String>,
    /// All remaining native properties.
    #[serde(flatten)]
    pub fields: Extra,
}

impl ContentBlock {
    /// Construct a Messages or Chat text block.
    pub fn text(text: impl Into<String>) -> Self {
        Self::Text {
            text: text.into(),
            cache_control: None,
            citations: None,
            fields: Extra::new(),
        }
    }
    /// Construct a Responses input text block.
    pub fn input_text(text: impl Into<String>) -> Self {
        Self::InputText {
            text: text.into(),
            prompt_cache_breakpoint: None,
            fields: Extra::new(),
        }
    }
}

/// Text or an ordered collection of native content blocks.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Content {
    /// Plain text.
    Text(String),
    /// Ordered native content blocks.
    Blocks(Vec<ContentBlock>),
}
impl From<String> for Content {
    fn from(value: String) -> Self {
        Self::Text(value)
    }
}
impl From<&str> for Content {
    fn from(value: &str) -> Self {
        Self::Text(value.into())
    }
}

/// One public message, retaining dialect-owned fields such as tool calls.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Message {
    /// Message author.
    pub role: String,
    /// Message text or native blocks; nullable for Chat tool-call messages.
    pub content: Option<Content>,
    /// Other native message fields.
    #[serde(flatten)]
    pub fields: Extra,
}
impl Message {
    /// Construct a user message.
    pub fn user(content: impl Into<Content>) -> Self {
        Self {
            role: "user".into(),
            content: Some(content.into()),
            fields: Extra::new(),
        }
    }
    /// Construct an assistant message for replay.
    pub fn assistant(content: impl Into<Content>) -> Self {
        Self {
            role: "assistant".into(),
            content: Some(content.into()),
            fields: Extra::new(),
        }
    }
}

/// An ordered Responses item, including messages, reasoning, and tool calls.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ResponseItem {
    /// Native item discriminator.
    #[serde(rename = "type")]
    pub kind: String,
    /// Stable item identity, when supplied.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// Author of a message item.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    /// Message content.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<Content>,
    /// Native item fields, such as call_id, arguments, summary, and encrypted_content.
    #[serde(flatten)]
    pub fields: Extra,
}
fn message_type() -> String {
    "message".into()
}
impl<'de> Deserialize<'de> for ResponseItem {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mut fields = Extra::deserialize(deserializer)?;
        let parse = || -> serde_json::Result<Self> {
            let kind = fields
                .remove("type")
                .map(serde_json::from_value)
                .transpose()?
                .unwrap_or_else(message_type);
            let id = serde_json::from_value(fields.remove("id").unwrap_or_default())?;
            let role = serde_json::from_value(fields.remove("role").unwrap_or_default())?;
            let mut content = fields.remove("content").unwrap_or_default();
            // Native Responses normalizes non-text/non-array message content to
            // empty content; other item payloads keep their own typed grammar.
            if kind == "message" && !content.is_string() && !content.is_array() {
                content = Value::Null;
            }
            Ok(Self {
                kind,
                id,
                role,
                content: serde_json::from_value(content)?,
                fields,
            })
        };
        parse().map_err(serde::de::Error::custom)
    }
}
impl ResponseItem {
    /// Construct a user message.
    pub fn user(content: impl Into<Content>) -> Self {
        Self {
            kind: message_type(),
            id: None,
            role: Some("user".into()),
            content: Some(content.into()),
            fields: Extra::new(),
        }
    }
}
/// Responses accepts a text prompt or ordered native input items.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ResponsesInput {
    /// A user text prompt.
    Text(String),
    /// Ordered message, reasoning, and tool items.
    Items(Vec<ResponseItem>),
}
impl Default for ResponsesInput {
    fn default() -> Self {
        Self::Items(Vec::new())
    }
}
impl From<String> for ResponsesInput {
    fn from(value: String) -> Self {
        Self::Text(value)
    }
}
impl From<&str> for ResponsesInput {
    fn from(value: &str) -> Self {
        Self::Text(value.into())
    }
}
impl From<Vec<ResponseItem>> for ResponsesInput {
    fn from(value: Vec<ResponseItem>) -> Self {
        Self::Items(value)
    }
}

/// Native function definitions and opaque hosted or extended tools.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(untagged)]
pub enum Tool {
    /// OpenAI Chat function definition with a nested function.
    Chat(Box<ChatFunctionTool>),
    /// OpenAI Responses function definition.
    Responses(ResponsesFunctionTool),
    /// Anthropic Messages function definition.
    Messages(MessagesFunctionTool),
    /// A hosted tool or dialect extension.
    Other(ExtensionTool),
}

impl<'de> Deserialize<'de> for Tool {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = Value::deserialize(deserializer)?;
        if value.get("name").is_none_or(Value::is_string) {
            let known = match value.get("type") {
                Some(kind) if kind == "function" && value.get("function").is_some() => {
                    ChatFunctionTool::deserialize(&value)
                        .ok()
                        .map(|tool| Self::Chat(Box::new(tool)))
                }
                Some(kind) if kind == "function" => ResponsesFunctionTool::deserialize(&value)
                    .ok()
                    .map(Self::Responses),
                None if value.get("input_schema").is_some() => {
                    MessagesFunctionTool::deserialize(&value)
                        .ok()
                        .map(Self::Messages)
                }
                _ => None,
            };
            if let Some(tool) = known {
                return Ok(tool);
            }
        }
        serde_json::from_value(value)
            .map(Self::Other)
            .map_err(serde::de::Error::custom)
    }
}

/// Native hosted tool or extension payload, preserved until dialect admission.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ExtensionTool {
    /// Native tool kind. Messages function tools omit this field.
    #[serde(
        rename = "type",
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub kind: Option<String>,
    /// Function name for Responses and Messages tools.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub name: Option<String>,
    /// Native function schema or hosted-tool fields.
    #[serde(flatten)]
    pub fields: Extra,
}

/// Canonical spelling of a reasoning effort, shared by the native dialects.
pub use tokedex_core::ir::{ReasoningDisplay, ReasoningEffort, ReasoningSummary, ToolChoiceMode};
/// A named native tool selection.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct NamedToolChoice {
    /// Native tool kind.
    #[serde(rename = "type")]
    pub kind: String,
    /// Responses function or hosted-tool name.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub name: Option<String>,
    /// Chat function selector.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub function: Option<FunctionName>,
    /// Dialect-owned selector fields.
    #[serde(flatten)]
    pub fields: Extra,
}
/// OpenAI native automatic, required, disabled, or named tool selection.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ToolChoice {
    /// Automatic, disabled, or required selection.
    Mode(ToolChoiceMode),
    /// A named native tool.
    Named(NamedToolChoice),
}
impl ResponsesRequest {
    /// Construct a request using native Responses input.
    pub fn new(model: impl Into<String>, input: impl Into<ResponsesInput>) -> Self {
        Self {
            model: model.into(),
            input: input.into(),
            ..Self::default()
        }
    }
}

impl MessagesRequest {
    /// Set the maximum generated token count.
    #[must_use]
    pub fn max_tokens(mut self, maximum: u64) -> Self {
        self.max_tokens = Some(maximum.into());
        self
    }
    /// Construct a request using native Messages content.
    pub fn new(model: impl Into<String>, messages: Vec<Message>) -> Self {
        Self {
            model: model.into(),
            messages,
            ..Self::default()
        }
    }
}

impl McpServer {
    /// Declare a URL connector without credentials or tool overrides.
    pub fn new(name: impl Into<String>, url: impl Into<String>) -> Self {
        Self {
            kind: McpServerKind::Url,
            name: name.into(),
            url: url.into(),
            authorization_token: None,
            tool_configuration: Presence::Absent,
        }
    }
}

// Chat selects the preferred token-limit spelling before examining its type.
// Normalize the whole object so an ill-typed preferred value still shadows the alias.
impl<'de> Deserialize<'de> for ChatCompletionsRequest {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mut fields = Extra::deserialize(deserializer)?;
        if fields
            .get("max_completion_tokens")
            .is_some_and(|v| !v.is_null() && !v.is_number())
        {
            fields.remove("max_tokens");
        }
        fields.retain(|key, value| match key.as_str() {
            "temperature"
            | "top_p"
            | "seed"
            | "top_logprobs"
            | "max_completion_tokens"
            | "max_tokens" => value.is_null() || value.is_number(),
            "logprobs" => value.is_null() || value.is_boolean(),
            "parallel_tool_calls" | "stream" => value.is_boolean(),
            _ => true,
        });
        Self::deserialize(Value::Object(fields)).map_err(serde::de::Error::custom)
    }
}

impl Serialize for ChatCompletionsRequest {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        Self::serialize(self, serializer)
    }
}

impl ChatCompletionsRequest {
    /// Construct a native Chat request.
    pub fn new(model: impl Into<String>, messages: Vec<Message>) -> Self {
        Self {
            model: model.into(),
            messages,
            ..Self::default()
        }
    }
}

/// Native token usage and its dialect-owned detail fields.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Usage {
    /// Responses or Messages input tokens.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    /// Responses or Messages generated tokens.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    /// Chat input tokens.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_tokens: Option<u64>,
    /// Chat generated tokens.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completion_tokens: Option<u64>,
    /// Total input and output tokens.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
    /// Cache, reasoning, and other native accounting details.
    #[serde(flatten)]
    pub details: Extra,
}

/// Native Responses result; its output items can be replayed as request input.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Response {
    /// Router-owned response identity.
    pub id: String,
    /// Always `response`.
    pub object: String,
    /// Unix creation time in seconds.
    #[serde(serialize_with = "serialize_wire_float")]
    pub created_at: f64,
    /// Public model alias.
    pub model: String,
    /// Native lifecycle status.
    pub status: String,
    /// Ordered native output items.
    pub output: Vec<ResponseItem>,
    /// Usage when supplied upstream.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub usage: Presence<Usage>,
    /// Native echoed controls and termination metadata.
    #[serde(flatten)]
    pub fields: Extra,
}
impl Response {
    /// Concatenate visible output text, excluding reasoning and tool arguments.
    pub fn output_text(&self) -> String {
        self.output
            .iter()
            .filter_map(|item| item.content.as_ref())
            .map(|content| match content {
                Content::Text(text) => text.clone(),
                Content::Blocks(parts) => parts
                    .iter()
                    .filter_map(|part| match part {
                        ContentBlock::OutputText { text, .. } => Some(text.as_str()),
                        ContentBlock::Other(block) if block.kind == "output_text" => {
                            block.text.as_deref()
                        }
                        _ => None,
                    })
                    .collect(),
            })
            .collect()
    }
}

/// Native Anthropic Messages result.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct MessagesResponse {
    /// Message identity.
    pub id: String,
    /// Always `message`.
    #[serde(rename = "type")]
    pub kind: String,
    /// Always `assistant`.
    pub role: String,
    /// Public model alias.
    pub model: String,
    /// Ordered native content blocks.
    pub content: Vec<ContentBlock>,
    /// Native stop reason.
    pub stop_reason: Option<String>,
    /// Matching stop sequence when reported.
    pub stop_sequence: Option<String>,
    /// Native token usage.
    pub usage: Usage,
    /// Additional native response metadata.
    #[serde(flatten)]
    pub fields: Extra,
}
/// One Chat completion choice.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ChatChoice {
    /// Choice coordinate.
    pub index: u64,
    /// Assistant message with native tool and reasoning fields.
    pub message: Message,
    /// Native completion reason.
    pub finish_reason: Option<String>,
    /// Native per-token probabilities.
    pub logprobs: Option<Value>,
}
/// Native OpenAI Chat Completions result.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ChatCompletion {
    /// Completion identity.
    pub id: String,
    /// Always `chat.completion`.
    pub object: String,
    /// Unix creation time in seconds.
    pub created: u64,
    /// Public model alias.
    pub model: String,
    /// Completion choices.
    pub choices: Vec<ChatChoice>,
    /// Native token usage.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<Usage>,
    /// Additional public response fields.
    #[serde(flatten)]
    pub fields: Extra,
}
/// A typed native stream event. Event payload keys retain their native spelling.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ResponseEvent {
    /// Native Responses event discriminator.
    #[serde(rename = "type")]
    pub kind: String,
    /// Monotonic event sequence.
    pub sequence_number: u64,
    /// A response snapshot on lifecycle events.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response: Option<Response>,
    /// Text or argument delta on incremental events.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delta: Option<String>,
    /// Variant-specific coordinates and data.
    #[serde(flatten)]
    pub fields: Extra,
}
/// A native Messages lifecycle or content-block event.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct MessagesEvent {
    /// Native event discriminator.
    #[serde(rename = "type")]
    pub kind: String,
    /// Block coordinate on content events.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<u64>,
    /// Variant-specific data, including message, content_block, delta, and usage.
    #[serde(flatten)]
    pub fields: Extra,
    /// Fidelity report when projecting provider output into this dialect incurred a loss.
    #[serde(
        rename = "x-tokedex-fidelity-v1",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub fidelity: Option<tokedex_core::ir::FidelityDecision>,
}
/// A native Chat completion chunk.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ChatChunk {
    /// Completion identity.
    pub id: String,
    /// Always `chat.completion.chunk`.
    pub object: String,
    /// Unix creation time in seconds.
    pub created: u64,
    /// Public model alias.
    pub model: String,
    /// Native choice deltas.
    pub choices: Vec<ChatChunkChoice>,
    /// Usage on the optional final accounting chunk.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub usage: Presence<Usage>,
    /// Fidelity report when projecting provider output into this dialect incurred a loss.
    #[serde(
        rename = "x-tokedex-fidelity-v1",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub fidelity: Option<tokedex_core::ir::FidelityDecision>,
}
/// One native Chat choice delta.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ChatChunkChoice {
    /// Choice coordinate.
    pub index: u64,
    /// Sparse native message delta.
    pub delta: super::ChatDelta,
    /// Present on the terminal choice chunk.
    pub finish_reason: Option<String>,
    /// Token probability delta.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logprobs: Option<Value>,
}

fn serialize_wire_float<S: serde::Serializer>(
    value: &f64,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    if value.fract() == 0.0 && *value >= 0.0 && *value < u64::MAX as f64 {
        serializer.serialize_u64(*value as u64)
    } else if value.fract() == 0.0 && *value < 0.0 && *value >= i64::MIN as f64 {
        serializer.serialize_i64(*value as i64)
    } else {
        serializer.serialize_f64(*value)
    }
}

// Keep integer-valued controls acceptable to providers with strict integer parsers.
// Preserve integers already carried by Number, including those outside f64 precision.
pub(super) fn serialize_native_number<S: serde::Serializer, T: Serialize>(
    value: &T,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    match serde_json::to_value(value).map_err(serde::ser::Error::custom)? {
        Value::Number(number) if number.is_f64() => {
            serialize_wire_float(&number.as_f64().expect("floating-point number"), serializer)
        }
        other => other.serialize(serializer),
    }
}
