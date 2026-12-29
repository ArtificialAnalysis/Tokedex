//! Provider-neutral, ordered Responses items and their validation boundary.
//!
//! Optional nullable controls use [`Presence`]: omitting a control and explicitly
//! clearing it are distinct operations. Provider wire spelling belongs to codecs.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value};

use crate::errors::{ConfigurationErrorSubkind, RouterError};

pub type JsonValue = Value;
pub type JsonObject = Map<String, Value>;
pub type WireExtensions = BTreeMap<String, JsonObject>;
#[path = "ir_util.rs"]
mod utilities;
pub use crate::continuation::*;
pub use utilities::*;
#[path = "ir_fidelity.rs"]
mod fidelity_utilities;
pub use fidelity_utilities::*;
#[path = "ir_usage.rs"]
mod usage_utilities;
pub use usage_utilities::*;
#[path = "ir_state.rs"]
mod state_utilities;
pub use state_utilities::*;
#[path = "ir_preservation.rs"]
mod preservation_utilities;
pub use preservation_utilities::*;

/// Presence is retained when canonical values are serialized for replay.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum Presence<T> {
    #[default]
    Absent,
    Null,
    Value(T),
}

impl<T> Presence<T> {
    pub fn is_absent(&self) -> bool {
        matches!(self, Self::Absent)
    }
    pub fn as_ref(&self) -> Option<&T> {
        match self {
            Self::Value(value) => Some(value),
            _ => None,
        }
    }
}

impl<T: Serialize> Serialize for Presence<T> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Value(value) => value.serialize(serializer),
            _ => serializer.serialize_none(),
        }
    }
}

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Presence<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(match Option::<T>::deserialize(deserializer)? {
            Some(value) => Self::Value(value),
            None => Self::Null,
        })
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FidelityPolicy {
    Strict,
    #[default]
    BestEffort,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Fidelity {
    #[default]
    Native,
    LosslessTransform,
    LossyTransform,
    Unsupported,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FidelityIssue {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub related_paths: Option<Vec<String>>,
    pub feature: String,
    pub fidelity: Fidelity,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_profile_id: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FidelityDegradationAction {
    Omit,
    Approximate,
    ProviderDefault,
    ForwardUnhonoured,
    Serialize,
}

/// Closed modes safe to disclose in a report. Request extensions stay private.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FidelityReasoningMode {
    Standard,
    Pro,
    Manual,
    Adaptive,
    Disabled,
}

/// The known reasoning settings. An omitted control has no reported value.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FidelityReasoningSettings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<FidelityReasoningMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<ReasoningEffort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget_tokens: Option<serde_json::Number>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<ReasoningSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display: Option<ReasoningDisplay>,
}

/// Reasoning requested by the caller and admitted on the selected route.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FidelityReasoningChange {
    pub requested: FidelityReasoningSettings,
    pub effective: FidelityReasoningSettings,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FidelityDegradation {
    /// Validated controls on each side of a reasoning change.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<Box<FidelityReasoningChange>>,
    pub code: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub related_paths: Option<Vec<String>>,
    pub feature: String,
    pub action: FidelityDegradationAction,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_profile_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FidelityDecision {
    pub policy: FidelityPolicy,
    pub provider_profile_id: String,
    pub fidelity: Fidelity,
    pub degradations: Vec<FidelityDegradation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issues: Option<Vec<FidelityIssue>>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FidelityReport {
    pub policy: FidelityPolicy,
    pub fidelity: Fidelity,
    pub issues: Vec<FidelityIssue>,
    pub degradations: Vec<FidelityDegradation>,
}

pub fn fidelity_report(
    issues: Vec<FidelityIssue>,
    policy: FidelityPolicy,
    degradations: Vec<FidelityDegradation>,
) -> FidelityReport {
    let mut fidelity = issues
        .iter()
        .map(|issue| issue.fidelity)
        .max()
        .unwrap_or_default();
    if !degradations.is_empty() && fidelity != Fidelity::Unsupported {
        fidelity = Fidelity::LossyTransform;
    }
    FidelityReport {
        policy,
        fidelity,
        issues,
        degradations,
    }
}

pub fn merge_fidelity_reports(reports: &[FidelityReport]) -> FidelityReport {
    fidelity_report(
        reports
            .iter()
            .flat_map(|report| report.issues.clone())
            .collect(),
        if reports
            .iter()
            .any(|report| report.policy == FidelityPolicy::BestEffort)
        {
            FidelityPolicy::BestEffort
        } else {
            FidelityPolicy::Strict
        },
        reports
            .iter()
            .flat_map(|report| report.degradations.clone())
            .collect(),
    )
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
pub enum ProviderReplayState {
    #[serde(rename = "openai.reasoning")]
    OpenAiReasoning {
        #[serde(rename = "itemId")]
        item_id: String,
        #[serde(
            default,
            rename = "encryptedContent",
            skip_serializing_if = "Option::is_none"
        )]
        encrypted_content: Option<String>,
    },
    #[serde(rename = "xai.reasoning")]
    XaiReasoning {
        #[serde(rename = "encryptedContent")]
        encrypted_content: String,
    },
    #[serde(rename = "openai.audio")]
    OpenAiAudio {
        #[serde(rename = "audioId")]
        audio_id: String,
    },
    #[serde(rename = "anthropic.thinking")]
    AnthropicThinking { signature: String },
    #[serde(rename = "minimax.thinking")]
    MiniMaxThinking { signature: String },
    #[serde(rename = "anthropic.redacted_thinking")]
    AnthropicRedactedThinking { data: String },
    /// A signed Bedrock Converse reasoning block's signature.
    #[serde(rename = "bedrock.reasoning")]
    BedrockReasoning { signature: String },
    /// A Bedrock Converse redacted reasoning block's base64 bytes.
    #[serde(rename = "bedrock.redacted_reasoning")]
    BedrockRedactedReasoning { data: String },
    #[serde(rename = "google.thought_signature")]
    GoogleThoughtSignature {
        signature: String,
        encoding: Base64Encoding,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Base64Encoding {
    #[serde(rename = "base64")]
    Base64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum BinarySource {
    Url {
        url: String,
        #[serde(
            default,
            rename = "mediaType",
            skip_serializing_if = "Presence::is_absent"
        )]
        media_type: Presence<String>,
    },
    Base64 {
        #[serde(rename = "mediaType")]
        media_type: String,
        data: String,
    },
    FileId {
        #[serde(rename = "fileId")]
        file_id: String,
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        provider: Presence<String>,
        #[serde(
            default,
            rename = "mediaType",
            skip_serializing_if = "Presence::is_absent"
        )]
        media_type: Presence<String>,
    },
}

/// Typed content retains a dialect's replay state only at its legal carriers.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum ContentPart {
    InputText {
        text: String,
        #[serde(
            default,
            rename = "promptCacheBreakpoint",
            skip_serializing_if = "Option::is_none"
        )]
        prompt_cache_breakpoint: Option<PromptCacheBreakpoint>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        extensions: Option<WireExtensions>,
    },
    InputImage {
        source: BinarySource,
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        detail: Presence<String>,
        #[serde(
            default,
            rename = "promptCacheBreakpoint",
            skip_serializing_if = "Option::is_none"
        )]
        prompt_cache_breakpoint: Option<PromptCacheBreakpoint>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        extensions: Option<WireExtensions>,
    },
    InputFile {
        source: BinarySource,
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        filename: Presence<String>,
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        detail: Presence<String>,
        #[serde(
            default,
            rename = "promptCacheBreakpoint",
            skip_serializing_if = "Option::is_none"
        )]
        prompt_cache_breakpoint: Option<PromptCacheBreakpoint>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        extensions: Option<WireExtensions>,
    },
    InputAudio {
        source: BinarySource,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        format: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        extensions: Option<WireExtensions>,
    },
    InputVideo {
        source: BinarySource,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        extensions: Option<WireExtensions>,
    },
    OutputText {
        text: String,
        annotations: Vec<Annotation>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        logprobs: Option<Vec<TokenLogprob>>,
        #[serde(
            default,
            rename = "providerState",
            skip_serializing_if = "Option::is_none"
        )]
        provider_state: Option<[ProviderReplayState; 1]>,
        #[serde(
            default,
            rename = "promptCacheBreakpoint",
            skip_serializing_if = "Option::is_none"
        )]
        prompt_cache_breakpoint: Option<Box<PromptCacheBreakpoint>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        extensions: Option<WireExtensions>,
    },
    Refusal {
        refusal: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        extensions: Option<WireExtensions>,
    },
    ReasoningText {
        text: String,
        #[serde(
            default,
            rename = "providerState",
            skip_serializing_if = "Option::is_none"
        )]
        provider_state: Option<[ProviderReplayState; 1]>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        extensions: Option<WireExtensions>,
    },
    SummaryText {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        extensions: Option<WireExtensions>,
    },
    OutputAudio {
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        id: Presence<String>,
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        data: Presence<String>,
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        transcript: Presence<String>,
        #[serde(
            default,
            rename = "expiresAt",
            skip_serializing_if = "Presence::is_absent"
        )]
        expires_at: Presence<f64>,
        #[serde(default, skip_serializing_if = "Presence::is_absent")]
        format: Presence<String>,
        #[serde(
            default,
            rename = "providerState",
            skip_serializing_if = "Option::is_none"
        )]
        provider_state: Option<[ProviderReplayState; 1]>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        extensions: Option<WireExtensions>,
    },
    OutputMedia {
        modality: String,
        source: BinarySource,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        extensions: Option<WireExtensions>,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(
    rename_all = "camelCase",
    tag = "type",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Annotation {
    #[serde(rename = "file_citation")]
    FileCitation {
        file_id: String,
        filename: String,
        index: u64,
    },
    #[serde(rename = "url_citation")]
    UrlCitation {
        url: String,
        title: String,
        start_index: u64,
        end_index: u64,
    },
    #[serde(rename = "container_file_citation")]
    ContainerFileCitation {
        container_id: String,
        file_id: String,
        filename: String,
        start_index: u64,
        end_index: u64,
    },
    #[serde(rename = "file_path")]
    FilePath { file_id: String, index: u64 },
    #[serde(rename = "provider_citation")]
    ProviderCitation {
        dialect: String,
        citation: JsonObject,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TokenLogprob {
    pub token: String,
    pub logprob: f64,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub bytes: Presence<Vec<u8>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top_logprobs: Option<Vec<TokenLogprob>>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub text_offset: Presence<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<WireExtensions>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PromptCacheBreakpoint {
    #[serde(rename = "type")]
    pub kind: PromptCacheBreakpointType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<WireExtensions>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum PromptCacheBreakpointType {
    #[serde(rename = "prompt_cache_breakpoint")]
    PromptCacheBreakpoint,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum MessageContent {
    Text(String),
    Parts(Vec<ContentPart>),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageRole {
    User,
    System,
    Developer,
    Assistant,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ItemStatus {
    InProgress,
    Searching,
    Interpreting,
    Generating,
    Completed,
    Incomplete,
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IdSource {
    Provider,
    Router,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MessageItem {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id_source: Option<IdSource>,
    pub role: MessageRole,
    pub content: MessageContent,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assistant_message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<ItemStatus>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub phase: Presence<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<WireExtensions>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReasoningItem {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id_source: Option<IdSource>,
    pub assistant_message_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<ItemStatus>,
    pub content: Vec<ContentPart>,
    pub summary: Vec<ContentPart>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub encrypted_content: Presence<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_state: Option<[ProviderReplayState; 1]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<WireExtensions>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FunctionCallItem {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id_source: Option<IdSource>,
    pub assistant_message_id: String,
    pub call_id: String,
    pub call_id_source: IdSource,
    pub name: String,
    pub arguments: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<ItemStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arguments_malformed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caller: Option<JsonObject>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_state: Option<[ProviderReplayState; 1]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_cache_breakpoint: Option<Box<PromptCacheBreakpoint>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<WireExtensions>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FunctionCallOutputItem {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id_source: Option<IdSource>,
    pub call_id: String,
    pub output: MessageContent,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<ItemStatus>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub is_error: Presence<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caller: Option<JsonObject>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_cache_breakpoint: Option<PromptCacheBreakpoint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<WireExtensions>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CustomToolCallItem {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id_source: Option<IdSource>,
    pub assistant_message_id: String,
    pub call_id: String,
    pub call_id_source: IdSource,
    pub name: String,
    pub input: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<ItemStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caller: Option<JsonObject>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_cache_breakpoint: Option<Box<PromptCacheBreakpoint>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<WireExtensions>,
}

/// Native hosted payloads are typed by their discriminator and validated against
/// the canonical field contract before they enter execution or stored history.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct NativeItem {
    #[serde(flatten)]
    pub fields: JsonObject,
}

/// A request item. Input history may omit an item identifier.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct InputItem {
    /// Caller/provider identifier when available.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// Typed item payload, serialized beside the identifier.
    #[serde(flatten)]
    pub item: InputItemKind,
}

/// The payloads accepted in request history.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum InputItemKind {
    Message(MessageItem),
    Reasoning(ReasoningItem),
    FunctionCall(FunctionCallItem),
    FunctionCallOutput(FunctionCallOutputItem),
    CustomToolCall(CustomToolCallItem),
    CustomToolCallOutput(NativeItem),
    FileSearchCall(NativeItem),
    WebSearchCall(NativeItem),
    ComputerCall(NativeItem),
    ComputerCallOutput(NativeItem),
    CodeInterpreterCall(NativeItem),
    ImageGenerationCall(NativeItem),
    McpCall(NativeItem),
    McpListTools(NativeItem),
    McpApprovalRequest(NativeItem),
    McpApprovalResponse(NativeItem),
    LocalShellCall(NativeItem),
    LocalShellCallOutput(NativeItem),
    ShellCall(NativeItem),
    ShellCallOutput(NativeItem),
    ApplyPatchCall(NativeItem),
    ApplyPatchCallOutput(NativeItem),
    ToolSearchCall(NativeItem),
    ToolSearchOutput(NativeItem),
    Program(NativeItem),
    ProgramOutput(NativeItem),
    AdditionalTools(NativeItem),
    Compaction(NativeItem),
    ContextCompaction(NativeItem),
    ItemReference(NativeItem),
    CompactionTrigger(NativeItem),
    Opaque(NativeItem),
}

/// A response item always carries its identifier and cannot be an input-only item.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct OutputItem {
    /// Identifier used by stream coordinates and continuation history.
    pub id: String,
    /// Typed output payload, serialized beside the identifier.
    #[serde(flatten)]
    pub item: OutputItemKind,
}

/// The payloads a model can emit.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum OutputItemKind {
    Message(AssistantMessageItem),
    Reasoning(ReasoningItem),
    FunctionCall(FunctionCallItem),
    FunctionCallOutput(FunctionCallOutputItem),
    CustomToolCall(CustomToolCallItem),
    CustomToolCallOutput(NativeItem),
    FileSearchCall(NativeItem),
    WebSearchCall(NativeItem),
    ComputerCall(NativeItem),
    ComputerCallOutput(NativeItem),
    CodeInterpreterCall(NativeItem),
    ImageGenerationCall(NativeItem),
    McpCall(NativeItem),
    McpListTools(NativeItem),
    McpApprovalRequest(NativeItem),
    McpApprovalResponse(NativeItem),
    LocalShellCall(NativeItem),
    LocalShellCallOutput(NativeItem),
    ShellCall(NativeItem),
    ShellCallOutput(NativeItem),
    ApplyPatchCall(NativeItem),
    ApplyPatchCallOutput(NativeItem),
    ToolSearchCall(NativeItem),
    ToolSearchOutput(NativeItem),
    Program(NativeItem),
    ProgramOutput(NativeItem),
    AdditionalTools(NativeItem),
    Compaction(NativeItem),
    ContextCompaction(NativeItem),
    Opaque(NativeItem),
}

/// The fixed role of an assistant-authored message.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AssistantRole {
    /// The model authored this message.
    #[default]
    Assistant,
}

/// An assistant-authored canonical message, including its required turn identity.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AssistantMessageItem {
    /// Origin of the containing item's identifier.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id_source: Option<IdSource>,
    /// Fixed assistant role.
    pub role: AssistantRole,
    /// Message text or output content parts.
    pub content: MessageContent,
    /// Identity shared by the items in this assistant turn.
    pub assistant_message_id: String,
    /// Provider-reported progress.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<ItemStatus>,
    /// Commentary/final-answer marker, preserving explicit null.
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub phase: Presence<String>,
    /// Optional participant name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Namespaced wire extensions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<WireExtensions>,
}

impl From<AssistantMessageItem> for MessageItem {
    fn from(message: AssistantMessageItem) -> Self {
        Self {
            id_source: message.id_source,
            role: MessageRole::Assistant,
            content: message.content,
            assistant_message_id: Some(message.assistant_message_id),
            status: message.status,
            phase: message.phase,
            name: message.name,
            extensions: message.extensions,
        }
    }
}

impl From<OutputItem> for InputItem {
    fn from(output: OutputItem) -> Self {
        let item = match output.item {
            OutputItemKind::Message(item) => InputItemKind::Message(item.into()),
            OutputItemKind::Reasoning(item) => InputItemKind::Reasoning(item),
            OutputItemKind::FunctionCall(item) => InputItemKind::FunctionCall(item),
            OutputItemKind::FunctionCallOutput(item) => InputItemKind::FunctionCallOutput(item),
            OutputItemKind::CustomToolCall(item) => InputItemKind::CustomToolCall(item),
            OutputItemKind::CustomToolCallOutput(item) => InputItemKind::CustomToolCallOutput(item),
            OutputItemKind::FileSearchCall(item) => InputItemKind::FileSearchCall(item),
            OutputItemKind::WebSearchCall(item) => InputItemKind::WebSearchCall(item),
            OutputItemKind::ComputerCall(item) => InputItemKind::ComputerCall(item),
            OutputItemKind::ComputerCallOutput(item) => InputItemKind::ComputerCallOutput(item),
            OutputItemKind::CodeInterpreterCall(item) => InputItemKind::CodeInterpreterCall(item),
            OutputItemKind::ImageGenerationCall(item) => InputItemKind::ImageGenerationCall(item),
            OutputItemKind::McpCall(item) => InputItemKind::McpCall(item),
            OutputItemKind::McpListTools(item) => InputItemKind::McpListTools(item),
            OutputItemKind::McpApprovalRequest(item) => InputItemKind::McpApprovalRequest(item),
            OutputItemKind::McpApprovalResponse(item) => InputItemKind::McpApprovalResponse(item),
            OutputItemKind::LocalShellCall(item) => InputItemKind::LocalShellCall(item),
            OutputItemKind::LocalShellCallOutput(item) => InputItemKind::LocalShellCallOutput(item),
            OutputItemKind::ShellCall(item) => InputItemKind::ShellCall(item),
            OutputItemKind::ShellCallOutput(item) => InputItemKind::ShellCallOutput(item),
            OutputItemKind::ApplyPatchCall(item) => InputItemKind::ApplyPatchCall(item),
            OutputItemKind::ApplyPatchCallOutput(item) => InputItemKind::ApplyPatchCallOutput(item),
            OutputItemKind::ToolSearchCall(item) => InputItemKind::ToolSearchCall(item),
            OutputItemKind::ToolSearchOutput(item) => InputItemKind::ToolSearchOutput(item),
            OutputItemKind::Program(item) => InputItemKind::Program(item),
            OutputItemKind::ProgramOutput(item) => InputItemKind::ProgramOutput(item),
            OutputItemKind::AdditionalTools(item) => InputItemKind::AdditionalTools(item),
            OutputItemKind::Compaction(item) => InputItemKind::Compaction(item),
            OutputItemKind::ContextCompaction(item) => InputItemKind::ContextCompaction(item),
            OutputItemKind::Opaque(item) => InputItemKind::Opaque(item),
        };
        Self {
            id: Some(output.id),
            item,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CanonicalInput {
    Text(String),
    Items(Vec<InputItem>),
    Tokens(TokenIdInput),
    Batch(PromptBatchInput),
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TokenIdInput {
    #[serde(rename = "type")]
    pub kind: TokenIdInputType,
    pub token_ids: Vec<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<WireExtensions>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum TokenIdInputType {
    #[serde(rename = "token_ids")]
    TokenIds,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PromptBatchInput {
    #[serde(rename = "type")]
    pub kind: PromptBatchInputType,
    pub prompts: Vec<PromptInput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<WireExtensions>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum PromptBatchInputType {
    #[serde(rename = "prompt_batch")]
    PromptBatch,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PromptInput {
    Text(String),
    Tokens(TokenIdInput),
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FunctionTool {
    pub name: String,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub description: Presence<String>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub parameters: Presence<JsonObject>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub strict: Presence<bool>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub output_schema: Presence<JsonObject>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub allowed_callers: Presence<Vec<String>>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub defer_loading: Presence<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_cache_breakpoint: Option<PromptCacheBreakpoint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<WireExtensions>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CustomTool {
    pub name: String,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub description: Presence<String>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub format: Presence<JsonObject>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_cache_breakpoint: Option<PromptCacheBreakpoint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<WireExtensions>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ToolDefinition {
    Function(FunctionTool),
    Custom(CustomTool),
    WebSearch(NativeItem),
    WebSearchPreview(NativeItem),
    FileSearch(NativeItem),
    Computer(NativeItem),
    ComputerUsePreview(NativeItem),
    CodeInterpreter(NativeItem),
    ImageGeneration(NativeItem),
    Mcp(NativeItem),
    LocalShell(NativeItem),
    FunctionShell(NativeItem),
    ApplyPatch(NativeItem),
    Programmatic(NativeItem),
    Namespace(NativeItem),
    ToolSearch(NativeItem),
    Deferred(NativeItem),
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ToolChoice {
    Mode(ToolChoiceMode),
    Target(JsonObject),
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolChoiceMode {
    None,
    Auto,
    Required,
}

#[path = "ir_controls.rs"]
mod controls;
pub use controls::*;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReasoningConfig {
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub mode: Presence<String>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub effort: Presence<ReasoningEffort>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub summary: Presence<ReasoningSummary>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub context: Presence<ReasoningContext>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub budget_tokens: Presence<u64>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub display: Presence<ReasoningDisplay>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_thoughts: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<WireExtensions>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TextConfig {
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub format: Presence<TextFormat>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub verbosity: Presence<TextVerbosity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<WireExtensions>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CanonicalResponseRequest {
    #[serde(skip)]
    pub(crate) native_preservation: Option<Arc<NativeRequestPreservationMarker>>,
    pub model: String,
    pub input: CanonicalInput,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub instructions: Presence<Value>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub stream: Presence<bool>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub stream_options: Presence<JsonObject>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub background: Presence<bool>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub store: Presence<bool>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub previous_response_id: Presence<String>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub conversation: Presence<Value>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub prompt: Presence<JsonObject>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub truncation: Presence<String>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub context_management: Presence<Vec<JsonObject>>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub user: Presence<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_options: Option<JsonObject>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fidelity: Option<FidelityPolicy>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub tools: Presence<Vec<ToolDefinition>>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub tool_choice: Presence<ToolChoice>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub parallel_tool_calls: Presence<bool>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub max_tool_calls: Presence<serde_json::Number>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub temperature: Presence<f64>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub top_p: Presence<f64>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub max_output_tokens: Presence<serde_json::Number>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub stop: Presence<Value>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub top_k: Presence<u64>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub frequency_penalty: Presence<f64>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub presence_penalty: Presence<f64>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub logit_bias: Presence<BTreeMap<String, f64>>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub seed: Presence<serde_json::Number>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub logprobs: Presence<JsonObject>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub text: Presence<TextConfig>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub reasoning: Presence<ReasoningConfig>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub modalities: Presence<Vec<String>>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub audio: Presence<JsonObject>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub include: Presence<Vec<String>>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub metadata: Presence<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub service_tier: Presence<String>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub prompt_cache: Presence<JsonObject>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub candidate_count: Presence<u64>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub best_of: Presence<u64>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub echo: Presence<bool>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub suffix: Presence<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<WireExtensions>,
}

impl CanonicalResponseRequest {
    pub fn new(model: impl Into<String>, input: impl Into<String>) -> Self {
        serde_json::from_value(serde_json::json!({ "model": model.into(), "input": input.into() }))
            .expect("typed request constructor")
    }
    pub fn from_value(value: Value) -> Result<Self, RouterError> {
        assert_canonical_request_bounds(&value)?;
        let request: Self =
            serde_json::from_value(value).map_err(|error| invalid("$", &error.to_string()))?;
        validate_request(&request)?;
        Ok(request)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Usage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens_details: Option<InputUsageDetails>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens_details: Option<OutputUsageDetails>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<WireExtensions>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InputUsageDetails {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_use_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<WireExtensions>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OutputUsageDetails {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accepted_prediction_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rejected_prediction_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<WireExtensions>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResponseStatus {
    Queued,
    InProgress,
    Completed,
    Incomplete,
    Failed,
    Cancelled,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResponseError {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub param: Presence<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<WireExtensions>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalResponse {
    pub id: String,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub provider_response_id: Presence<String>,
    pub object: ResponseObject,
    pub provider: String,
    pub model: String,
    pub created_at: f64,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub completed_at: Presence<f64>,
    pub status: ResponseStatus,
    pub output: Vec<OutputItem>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub usage: Presence<Usage>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub error: Presence<ResponseError>,
    #[serde(default, skip_serializing_if = "Presence::is_absent")]
    pub incomplete_details: Presence<JsonObject>,
    #[serde(flatten)]
    pub controls: JsonObject,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResponseObject {
    #[serde(rename = "response")]
    Response,
}

impl CanonicalResponse {
    pub fn from_value(value: Value) -> Result<Self, RouterError> {
        let response =
            serde_json::from_value(value).map_err(|error| invalid("$", &error.to_string()))?;
        validate_response(&response)?;
        Ok(response)
    }
}

#[path = "ir_events.rs"]
mod events;
pub use events::*;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResponseCoordinate {
    pub response_index: u64,
    pub input_index: u64,
    pub candidate_index: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInvocationResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invocation: Option<JsonObject>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fidelity: Option<FidelityDecision>,
    pub responses: Vec<CanonicalResponse>,
    pub coordinates: Vec<ResponseCoordinate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<WireExtensions>,
}

pub const REQUEST_MAX_DEPTH: usize = 256;
pub const REQUEST_OBJECT_MAX_KEYS: usize = 100_000;
pub const REQUEST_LIST_TOTAL_MAX_ITEMS: usize = 100_000;
pub const REQUEST_CONTROL_MAX_ITEMS: usize = 4_096;
pub const REQUEST_TOKEN_IDS_MAX_LENGTH: usize = 1_048_576;

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(untagged)]
pub enum ModelStreamEvent {
    Response(ModelResponseEvent),
    Completed(ModelInvocationCompleted),
}
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelResponseEvent {
    pub response_index: u64,
    pub input_index: u64,
    pub candidate_index: u64,
    pub event: CanonicalStreamEvent,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invocation: Option<crate::ir::JsonObject>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fidelity: Option<crate::ir::FidelityDecision>,
}
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct ModelInvocationCompleted {
    pub event: InvocationCompletedEvent,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fidelity: Option<crate::ir::FidelityDecision>,
}
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InvocationCompletedEvent {
    #[serde(rename = "type")]
    pub kind: InvocationCompletedType,
    pub sequence_number: u64,
    pub result: ModelInvocationResult,
}
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub enum InvocationCompletedType {
    #[serde(rename = "invocation.completed")]
    Completed,
}

/// The fixed part of a canonical response that failed validation: `usage`, `termination`,
/// `output`, `identity` or `shape`. A provider controls the deeper path, its keys and the
/// message, so only the first two path segments are read, and only to choose one of these.
pub fn canonical_response_fault(error: &RouterError) -> &'static str {
    let RouterError::Configuration { message, .. } = error else {
        return "shape";
    };
    let Some(path) = message
        .strip_prefix("canonical ")
        .and_then(|rest| rest.split_once(": "))
        .map(|(path, _)| path)
    else {
        return "shape";
    };
    path.split(['.', '[', ']'])
        .filter(|segment| !segment.is_empty() && *segment != "$")
        .take(2)
        .find_map(|segment| match segment {
            "usage"
            | "inputTokens"
            | "outputTokens"
            | "totalTokens"
            | "inputTokensDetails"
            | "outputTokensDetails" => Some("usage"),
            "termination" => Some("termination"),
            "output" | "content" | "choices" | "message" => Some("output"),
            "id" | "model" | "created" | "createdAt" | "object" => Some("identity"),
            _ => None,
        })
        .unwrap_or("shape")
}

fn invalid(path: &str, message: &str) -> RouterError {
    RouterError::Configuration {
        subkind: ConfigurationErrorSubkind::InvalidConfig,
        message: format!("canonical {path}: {message}"),
        source: None,
    }
}

pub fn assert_json_structure_bounds(value: &Value) -> Result<(), RouterError> {
    let mut frames = vec![(value, 0usize)];
    while let Some((current, depth)) = frames.pop() {
        if depth > REQUEST_MAX_DEPTH {
            return Err(invalid("$", "maximum JSON depth exceeded"));
        }
        match current {
            Value::Object(object) => {
                if object.len() > REQUEST_OBJECT_MAX_KEYS {
                    return Err(invalid("$", "maximum object keys exceeded"));
                }
                frames.extend(object.values().map(|value| (value, depth + 1)));
            }
            Value::Array(items) => frames.extend(items.iter().map(|value| (value, depth + 1))),
            _ => {}
        }
    }
    Ok(())
}

pub fn assert_canonical_request_bounds(value: &Value) -> Result<(), RouterError> {
    assert_json_structure_bounds(value)?;
    let mut frames = vec![(value, false, false, String::from("$"))];
    let mut total = 0usize;
    while let Some((current, opaque, token_ids, path)) = frames.pop() {
        match current {
            Value::Array(items) => {
                if token_ids {
                    if items.len() > REQUEST_TOKEN_IDS_MAX_LENGTH
                        || items
                            .iter()
                            .any(|id| id.as_u64().is_none_or(|id| id > 9_007_199_254_740_991))
                    {
                        return Err(invalid(&path, "invalid or oversized token ids"));
                    }
                } else if !opaque {
                    total = total.saturating_add(items.len());
                    if total > REQUEST_LIST_TOTAL_MAX_ITEMS {
                        return Err(invalid(&path, "maximum total list items exceeded"));
                    }
                }
                frames.extend(
                    items
                        .iter()
                        .enumerate()
                        .map(|(i, item)| (item, opaque, false, format!("{path}[{i}]"))),
                );
            }
            Value::Object(object) => {
                for (key, child) in object {
                    let child_path = format!("{path}.{key}");
                    let control = matches!(
                        child_path.as_str(),
                        "$.include"
                            | "$.stop"
                            | "$.modalities"
                            | "$.contextManagement"
                            | "$.providerOptions.anthropic.betas"
                            | "$.providerOptions.anthropic.mcpServers"
                            | "$.providerOptions.google.safetySettings"
                    );
                    if control
                        && child
                            .as_array()
                            .is_some_and(|items| items.len() > REQUEST_CONTROL_MAX_ITEMS)
                    {
                        return Err(invalid(&child_path, "maximum control list items exceeded"));
                    }
                    let opaque_child = opaque
                        || key == "extensions"
                        || (path.contains(".tools[")
                            && matches!(key.as_str(), "parameters" | "outputSchema" | "format"))
                        || child_path == "$.text.format.schema"
                        || (control
                            && matches!(key.as_str(), "contextManagement" | "safetySettings"));
                    frames.push((
                        child,
                        opaque_child,
                        key == "tokenIds" && !opaque,
                        child_path,
                    ));
                }
            }
            _ => {}
        }
    }
    Ok(())
}

fn validate_item(value: &Value, output: bool) -> Result<(), RouterError> {
    let object = value
        .as_object()
        .ok_or_else(|| invalid("$.input", "item must be an object"))?;
    let kind = object
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("$.input.type", "item requires a discriminator"))?;
    if output
        && object
            .get("id")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty)
    {
        return Err(invalid("$.output.id", "output item requires a nonempty id"));
    }
    if let Some(state) = object.get("providerState") {
        let legal = match kind {
            "function_call" => state.as_array().is_some_and(|states| {
                states.len() == 1 && states[0]["type"] == "google.thought_signature"
            }),
            "reasoning" => state.as_array().is_some_and(|states| {
                states.len() == 1
                    && matches!(
                        states[0]["type"].as_str(),
                        Some(
                            "openai.reasoning"
                                | "xai.reasoning"
                                | "anthropic.thinking"
                                | "minimax.thinking"
                                | "anthropic.redacted_thinking"
                                | "bedrock.reasoning"
                                | "bedrock.redacted_reasoning"
                        )
                    )
            }),
            _ => false,
        };
        if !legal {
            return Err(invalid(
                "$.input.providerState",
                "replay state is not legal at this carrier",
            ));
        }
    }
    let assistant = object.get("role") == Some(&Value::String("assistant".into()));
    let assistant_member = assistant
        || matches!(
            kind,
            "reasoning"
                | "function_call"
                | "custom_tool_call"
                | "file_search_call"
                | "web_search_call"
                | "computer_call"
                | "code_interpreter_call"
                | "image_generation_call"
                | "mcp_call"
                | "mcp_list_tools"
                | "mcp_approval_request"
                | "local_shell_call"
                | "shell_call"
                | "apply_patch_call"
                | "tool_search_call"
                | "program"
                | "compaction"
                | "context_compaction"
        );
    if assistant_member
        && object
            .get("assistantMessageId")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty)
    {
        return Err(invalid(
            "$.input.assistantMessageId",
            "assistant items require message identity",
        ));
    }
    if kind == "message" {
        if output && !assistant {
            return Err(invalid(
                "$.output.role",
                "output messages must be assistant messages",
            ));
        }
        if !assistant
            && (object.contains_key("assistantMessageId")
                || object.contains_key("phase")
                || object.contains_key("status"))
        {
            return Err(invalid(
                "$.input",
                "input message has assistant-only controls",
            ));
        }
        if let Some(parts) = object.get("content").and_then(Value::as_array) {
            for part in parts {
                let part_kind = part["type"].as_str().unwrap_or_default();
                let legal = if assistant {
                    matches!(
                        part_kind,
                        "output_text"
                            | "refusal"
                            | "reasoning_text"
                            | "output_audio"
                            | "output_media"
                    )
                } else {
                    matches!(
                        part_kind,
                        "input_text" | "input_image" | "input_file" | "input_audio" | "input_video"
                    )
                };
                if !legal {
                    return Err(invalid(
                        "$.input.content",
                        "content part is invalid for message role",
                    ));
                }
                if let Some(states) = part.get("providerState") {
                    let state = states
                        .as_array()
                        .filter(|states| states.len() == 1)
                        .and_then(|states| states.first());
                    let legal = match part_kind {
                        "output_text" | "reasoning_text" => {
                            state.is_some_and(|s| s["type"] == "google.thought_signature")
                        }
                        "output_audio" => state.is_some_and(|s| s["type"] == "openai.audio"),
                        _ => false,
                    };
                    if !legal {
                        return Err(invalid(
                            "$.input.content.providerState",
                            "replay state is not legal at this carrier",
                        ));
                    }
                }
            }
        }
    }
    if matches!(
        kind,
        "function_call" | "custom_tool_call" | "function_call_output" | "custom_tool_call_output"
    ) && object
        .get("callId")
        .and_then(Value::as_str)
        .is_none_or(str::is_empty)
    {
        return Err(invalid(
            "$.input.callId",
            "tool items require nonempty call identity",
        ));
    }
    if kind == "reasoning" {
        for (field, expected) in [("content", "reasoning_text"), ("summary", "summary_text")] {
            if object[field]
                .as_array()
                .is_none_or(|parts| parts.iter().any(|part| part["type"] != expected))
            {
                return Err(invalid("$.input.reasoning", "invalid reasoning parts"));
            }
        }
    }
    Ok(())
}

pub fn validate_request(request: &CanonicalResponseRequest) -> Result<(), RouterError> {
    if request.model.is_empty() {
        return Err(invalid("$.model", "must be nonempty"));
    }
    let value = serde_json::to_value(request).map_err(|error| invalid("$", &error.to_string()))?;
    assert_canonical_request_bounds(&value)?;
    validate_canonical_value("CanonicalResponseRequestSchema", &value)?;
    if let CanonicalInput::Items(items) = &request.input {
        for item in items {
            validate_item(
                &serde_json::to_value(item).map_err(|e| invalid("$.input", &e.to_string()))?,
                false,
            )?;
        }
    }
    for (name, number) in [
        ("temperature", &request.temperature),
        ("topP", &request.top_p),
        ("frequencyPenalty", &request.frequency_penalty),
        ("presencePenalty", &request.presence_penalty),
    ] {
        if number.as_ref().is_some_and(|n| !n.is_finite()) {
            return Err(invalid(&format!("$.{name}"), "must be finite"));
        }
    }
    Ok(())
}

pub fn validate_usage(usage: &Usage) -> Result<(), RouterError> {
    validate_canonical_value(
        "CanonicalUsageSchema",
        &serde_json::to_value(usage).map_err(|error| invalid("$.usage", &error.to_string()))?,
    )?;
    if usage.input_tokens.checked_add(usage.output_tokens) != Some(usage.total_tokens) {
        return Err(invalid(
            "$.usage.totalTokens",
            "usage totals are inconsistent",
        ));
    }
    if let Some(details) = &usage.input_tokens_details
        && (details
            .cached_tokens
            .unwrap_or(0)
            .saturating_add(details.cache_write_tokens.unwrap_or(0))
            > usage.input_tokens
            || details.tool_use_tokens.unwrap_or(0) > usage.input_tokens)
    {
        return Err(invalid(
            "$.usage.inputTokensDetails",
            "details exceed input total",
        ));
    }
    if let Some(details) = &usage.output_tokens_details
        && (details
            .reasoning_tokens
            .unwrap_or(0)
            .saturating_add(details.answer_tokens.unwrap_or(0))
            > usage.output_tokens
            || details
                .accepted_prediction_tokens
                .unwrap_or(0)
                .saturating_add(details.rejected_prediction_tokens.unwrap_or(0))
                > usage.output_tokens)
    {
        return Err(invalid(
            "$.usage.outputTokensDetails",
            "details exceed output total",
        ));
    }
    Ok(())
}

pub fn validate_response(response: &CanonicalResponse) -> Result<(), RouterError> {
    validate_canonical_value(
        "CanonicalResponseSchema",
        &serde_json::to_value(response).map_err(|error| invalid("$", &error.to_string()))?,
    )?;
    if response.id.is_empty()
        || response.provider.is_empty()
        || response.model.is_empty()
        || !response.created_at.is_finite()
        || response
            .completed_at
            .as_ref()
            .is_some_and(|time| !time.is_finite())
    {
        return Err(invalid(
            "$",
            "response requires identity and finite timestamps",
        ));
    }
    let mut ids = std::collections::HashSet::new();
    for item in &response.output {
        let value =
            serde_json::to_value(item).map_err(|error| invalid("$.output", &error.to_string()))?;
        validate_item(&value, true)?;
        if !ids.insert(value["id"].as_str().unwrap_or_default().to_owned()) {
            return Err(invalid("$.output.id", "duplicate output item id"));
        }
    }
    if let Some(usage) = response.usage.as_ref() {
        validate_usage(usage)?;
    }
    Ok(())
}

pub fn validate_event(event: &CanonicalStreamEvent) -> Result<(), RouterError> {
    validate_canonical_value(
        "CanonicalStreamEventSchema",
        &serde_json::to_value(event).map_err(|error| invalid("$", &error.to_string()))?,
    )?;
    validate_event_payload(event)
}

fn validate_event_payload(event: &CanonicalStreamEvent) -> Result<(), RouterError> {
    if let Some(response) = event.response() {
        validate_response(response)?;
    }
    if let StreamEvent::OutputItemAdded(payload) | StreamEvent::OutputItemDone(payload) =
        &event.event
    {
        validate_item(
            &serde_json::to_value(&payload.item)
                .map_err(|error| invalid("$.item", &error.to_string()))?,
            true,
        )?;
    }
    Ok(())
}

/// The portable schema is generated from the unchanged reference's public
/// contract. Compilation cannot retrieve remote schemas or filesystem refs.
pub fn validate_canonical_value(name: &str, value: &Value) -> Result<(), RouterError> {
    type Validators = HashMap<String, Arc<jsonschema::Validator>>;
    static VALIDATORS: std::sync::OnceLock<Mutex<Validators>> = std::sync::OnceLock::new();
    let validators = VALIDATORS.get_or_init(|| Mutex::new(HashMap::new()));
    let validator = {
        let mut validators = validators
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(validator) = validators.get(name) {
            validator.clone()
        } else {
            let artifact = tokedex_catalogue::Catalogue::canonical_ir()
                .map_err(|error| invalid("$.schema", &error.to_string()))?;
            let schema = &artifact["jsonSchema"];
            if schema["$defs"].get(name).is_none() {
                return Err(invalid("$.schema", "unknown canonical schema"));
            }
            let document = serde_json::json!({"$schema": schema["$schema"], "$ref": format!("#/$defs/{name}"), "$defs": schema["$defs"]});
            let validator = Arc::new(
                jsonschema::validator_for(&document)
                    .map_err(|error| invalid("$.schema", &error.to_string()))?,
            );
            validators.insert(name.to_owned(), validator.clone());
            validator
        }
    };
    validator.validate(value).map_err(|error| {
        invalid(
            &error.instance_path.to_string(),
            "does not satisfy canonical schema",
        )
    })?;
    utilities::validate_semantic_schema(name, value)
}

#[derive(Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SensitiveReference {
    #[serde(rename = "type")]
    kind: SensitiveReferenceType,
    handle: String,
    persistence: SensitivePersistence,
    #[serde(skip)]
    owner: uuid::Uuid,
}
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
enum SensitiveReferenceType {
    #[serde(rename = "sensitive_reference")]
    SensitiveReference,
}
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
enum SensitivePersistence {
    #[serde(rename = "transient")]
    Transient,
}
impl std::fmt::Debug for SensitiveReference {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SensitiveReference(<transient>)")
    }
}

pub trait SensitiveValueResolver: Send + Sync {
    fn resolve(&self, reference: &SensitiveReference) -> Result<String, RouterError>;
}

#[derive(Clone)]
pub struct InvocationSecretRegistry {
    owner: uuid::Uuid,
    values: Arc<Mutex<Option<HashMap<String, String>>>>,
}
impl Default for InvocationSecretRegistry {
    fn default() -> Self {
        Self {
            owner: uuid::Uuid::new_v4(),
            values: Arc::new(Mutex::new(Some(HashMap::new()))),
        }
    }
}
impl InvocationSecretRegistry {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn store(&self, cleartext: impl Into<String>) -> SensitiveReference {
        let handle = uuid::Uuid::new_v4().simple().to_string();
        self.values
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_mut()
            .expect("invocation secret registry is disposed")
            .insert(handle.clone(), cleartext.into());
        SensitiveReference {
            kind: SensitiveReferenceType::SensitiveReference,
            handle,
            persistence: SensitivePersistence::Transient,
            owner: self.owner,
        }
    }
    pub fn dispose(&self) {
        self.values
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
    }
}
impl SensitiveValueResolver for InvocationSecretRegistry {
    fn resolve(&self, reference: &SensitiveReference) -> Result<String, RouterError> {
        if reference.owner != self.owner {
            return Err(invalid(
                "$.secrets",
                "sensitive reference belongs to another invocation or was deserialized",
            ));
        }
        self.values
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_ref()
            .and_then(|values| values.get(&reference.handle))
            .cloned()
            .ok_or_else(|| {
                invalid(
                    "$.secrets",
                    "sensitive reference is not active in this invocation",
                )
            })
    }
}

pub fn create_invocation_secret_registry() -> InvocationSecretRegistry {
    InvocationSecretRegistry::new()
}
const REASONING_ID_PREFIX: &str = "rs_tokedex";

fn canonical_id_prefix(kind: &str) -> &'static str {
    match kind {
        "response" => "resp",
        "message" => "msg",
        "reasoning" => REASONING_ID_PREFIX,
        "call" => "call",
        _ => "item",
    }
}

/// Recognize router-generated Responses reasoning IDs, which carry no provider replay state.
pub fn is_router_reasoning_id(id: &str) -> bool {
    id.strip_prefix(REASONING_ID_PREFIX)
        .and_then(|rest| rest.strip_prefix('_'))
        .is_some_and(|suffix| {
            suffix.len() == 32
                && suffix
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
}

/// Recognize a message, call or item id the router generated for a provider that
/// issued none of its own. A provider that checks the ids it is sent (OpenAI
/// Responses requires its own prefixes) must never receive one.
pub fn is_router_item_id(id: &str) -> bool {
    ["msg_", "call_", "item_"].iter().any(|prefix| {
        id.strip_prefix(prefix).is_some_and(|suffix| {
            suffix.len() == 32
                && suffix
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
    })
}

pub fn create_canonical_id(kind: &str) -> String {
    format!(
        "{}_{}",
        canonical_id_prefix(kind),
        uuid::Uuid::new_v4().simple()
    )
}
pub fn canonical_item_id_kind(kind: &str) -> &'static str {
    match kind {
        "message" => "message",
        "reasoning" => "reasoning",
        kind if kind.ends_with("_call") => "call",
        _ => "item",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn canonical_replay_preserves_items_state_and_null_presence() {
        let value = json!({"model":"fixture-model","input":[
            {"type":"reasoning","id":"r","assistantMessageId":"a","content":[],"summary":[],"providerState":[{"type":"anthropic.thinking","signature":"signed"}]},
            {"type":"function_call","id":"f","assistantMessageId":"a","callId":"call","callIdSource":"provider","name":"lookup","arguments":"{\"key\":1}"},
            {"type":"function_call_output","callId":"call","output":"answer"}
        ],"store":null,"temperature":0.5});
        let parsed = CanonicalResponseRequest::from_value(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap(), value);
    }

    #[test]
    fn bedrock_replay_states_round_trip_as_the_canonical_ir_spells_them() {
        let value = json!({"model":"fixture-model","input":[
            {"type":"reasoning","id":"r1","assistantMessageId":"a","content":[{"type":"reasoning_text","text":"t"}],"summary":[],"providerState":[{"type":"bedrock.reasoning","signature":"fixture-signature"}]},
            {"type":"reasoning","id":"r2","assistantMessageId":"a","content":[],"summary":[],"providerState":[{"type":"bedrock.redacted_reasoning","data":"cmVkYWN0ZWQ="}]}
        ]});
        let parsed = CanonicalResponseRequest::from_value(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(&parsed).unwrap(), value);
        let states: Vec<ProviderReplayState> = serde_json::from_value(json!([
            {"type":"bedrock.reasoning","signature":"s"},
            {"type":"bedrock.redacted_reasoning","data":"AAAA"}
        ]))
        .unwrap();
        assert_eq!(
            states,
            vec![
                ProviderReplayState::BedrockReasoning {
                    signature: "s".into()
                },
                ProviderReplayState::BedrockRedactedReasoning {
                    data: "AAAA".into()
                },
            ]
        );
    }

    #[test]
    fn bedrock_replay_states_refuse_what_the_canonical_ir_refuses() {
        let reasoning = |state: Value| {
            CanonicalResponseRequest::from_value(json!({"model":"fixture","input":[
                {"type":"reasoning","id":"r","assistantMessageId":"a","content":[],"summary":[],"providerState":[state]}
            ]}))
        };
        for state in [
            json!({"type":"bedrock.reasoning","signature":""}),
            json!({"type":"bedrock.reasoning","signature":"s","extra":1}),
            json!({"type":"bedrock.redacted_reasoning","data":""}),
            json!({"type":"bedrock.redacted_reasoning","data":"not base64!"}),
        ] {
            assert!(reasoning(state.clone()).is_err(), "{state}");
        }
        // Reasoning state only: a function call never carries it.
        assert!(CanonicalResponseRequest::from_value(json!({"model":"fixture","input":[
            {"type":"function_call","id":"f","assistantMessageId":"a","callId":"c","callIdSource":"provider","name":"n","arguments":"{}","providerState":[{"type":"bedrock.reasoning","signature":"s"}]}
        ]})).is_err());
    }

    #[test]
    fn replay_state_cannot_move_to_a_user_message() {
        assert!(CanonicalResponseRequest::from_value(json!({"model":"fixture","input":[{"type":"message","role":"user","content":"hi","providerState":[{"type":"anthropic.thinking","signature":"signed"}]}]})).is_err());
        assert!(CanonicalResponseRequest::from_value(json!({"model":"fixture","input":[{"type":"message","role":"assistant","content":[{"type":"input_text","text":"wrong role"}],"assistantMessageId":"a"}]})).is_err());
    }

    #[test]
    fn usage_rejects_double_counted_details() {
        let usage: Usage = serde_json::from_value(json!({"inputTokens":3,"outputTokens":2,"totalTokens":5,"outputTokensDetails":{"reasoningTokens":2,"answerTokens":2}})).unwrap();
        assert!(validate_usage(&usage).is_err());
    }

    #[test]
    fn sensitive_references_are_scoped_and_expire() {
        let first = InvocationSecretRegistry::new();
        let other = InvocationSecretRegistry::new();
        let reference = first.store("fixture-secret");
        assert_eq!(first.resolve(&reference).unwrap(), "fixture-secret");
        assert!(other.resolve(&reference).is_err());
        let forged: SensitiveReference =
            serde_json::from_value(serde_json::to_value(&reference).unwrap()).unwrap();
        assert!(first.resolve(&forged).is_err());
        assert!(!format!("{reference:?}").contains("fixture-secret"));
        first.dispose();
        assert!(first.resolve(&reference).is_err());
    }
}
