//! Typed, item-addressed canonical stream events.
use super::*;

/// One event in a response stream, with typed payload and shared coordinates.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalStreamEvent {
    /// Strictly increasing sequence number within the response stream.
    pub sequence_number: u64,
    /// Identity of the response this event belongs to.
    pub response_id: String,
    /// Provider obfuscation data, if present.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub obfuscation: Option<String>,
    /// Namespaced wire extensions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<WireExtensions>,
    /// Discriminated payload, serialized beside the shared coordinates.
    #[serde(flatten)]
    pub event: StreamEvent,
}

impl CanonicalStreamEvent {
    /// Construct an event without optional wire extensions.
    pub fn new(sequence_number: u64, response_id: impl Into<String>, event: StreamEvent) -> Self {
        Self {
            sequence_number,
            response_id: response_id.into(),
            obfuscation: None,
            extensions: None,
            event,
        }
    }

    /// Deserialize and validate an event against the shared wire contract.
    pub fn from_value(value: Value) -> Result<Self, RouterError> {
        // Validate the input itself before typed deserialization can omit unknown fields.
        validate_canonical_value("CanonicalStreamEventSchema", &value)?;
        let event =
            serde_json::from_value(value).map_err(|error| invalid("$", &error.to_string()))?;
        validate_event_payload(&event)?;
        Ok(event)
    }

    /// Canonical wire discriminator for this event.
    pub fn kind(&self) -> &'static str {
        self.event.kind()
    }

    /// Response snapshot carried by a lifecycle event.
    pub fn response(&self) -> Option<&CanonicalResponse> {
        match &self.event {
            StreamEvent::ResponseCreated(event)
            | StreamEvent::ResponseQueued(event)
            | StreamEvent::ResponseInProgress(event)
            | StreamEvent::ResponseCompleted(event)
            | StreamEvent::ResponseIncomplete(event)
            | StreamEvent::ResponseFailed(event) => Some(&event.response),
            _ => None,
        }
    }

    /// Error details carried by a terminal error event.
    pub fn error(&self) -> Option<&ResponseError> {
        match &self.event {
            StreamEvent::Error(event) => Some(&event.error),
            _ => None,
        }
    }
}

/// Exhaustive canonical payloads. Provider-specific extensions use `Opaque`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum StreamEvent {
    /// `response.created` event.
    #[serde(rename = "response.created")]
    ResponseCreated(ResponseLifecycleEvent),
    /// `response.queued` event.
    #[serde(rename = "response.queued")]
    ResponseQueued(ResponseLifecycleEvent),
    /// `response.in_progress` event.
    #[serde(rename = "response.in_progress")]
    ResponseInProgress(ResponseLifecycleEvent),
    /// `response.completed` event.
    #[serde(rename = "response.completed")]
    ResponseCompleted(ResponseLifecycleEvent),
    /// `response.incomplete` event.
    #[serde(rename = "response.incomplete")]
    ResponseIncomplete(ResponseLifecycleEvent),
    /// `response.failed` event.
    #[serde(rename = "response.failed")]
    ResponseFailed(ResponseLifecycleEvent),
    /// `response.output_item.added` event.
    #[serde(rename = "response.output_item.added")]
    OutputItemAdded(OutputItemEvent),
    /// `response.output_item.done` event.
    #[serde(rename = "response.output_item.done")]
    OutputItemDone(OutputItemEvent),
    /// `response.content_part.added` event.
    #[serde(rename = "response.content_part.added")]
    ContentPartAdded(ContentPartEvent),
    /// `response.content_part.done` event.
    #[serde(rename = "response.content_part.done")]
    ContentPartDone(ContentPartEvent),
    /// `response.output_text.delta` event.
    #[serde(rename = "response.output_text.delta")]
    TextDelta(TextEvent),
    /// `response.output_text.done` event.
    #[serde(rename = "response.output_text.done")]
    TextDone(TextEvent),
    /// `response.refusal.delta` event.
    #[serde(rename = "response.refusal.delta")]
    RefusalDelta(RefusalEvent),
    /// `response.refusal.done` event.
    #[serde(rename = "response.refusal.done")]
    RefusalDone(RefusalEvent),
    /// `response.reasoning_text.delta` event.
    #[serde(rename = "response.reasoning_text.delta")]
    ReasoningTextDelta(ReasoningTextEvent),
    /// `response.reasoning_text.done` event.
    #[serde(rename = "response.reasoning_text.done")]
    ReasoningTextDone(ReasoningTextEvent),
    /// `response.reasoning_summary_text.delta` event.
    #[serde(rename = "response.reasoning_summary_text.delta")]
    ReasoningSummaryTextDelta(ReasoningTextEvent),
    /// `response.reasoning_summary_text.done` event.
    #[serde(rename = "response.reasoning_summary_text.done")]
    ReasoningSummaryTextDone(ReasoningTextEvent),
    /// `response.reasoning_summary_part.added` event.
    #[serde(rename = "response.reasoning_summary_part.added")]
    ReasoningSummaryPartAdded(ReasoningSummaryPartEvent),
    /// `response.reasoning_summary_part.done` event.
    #[serde(rename = "response.reasoning_summary_part.done")]
    ReasoningSummaryPartDone(ReasoningSummaryPartEvent),
    /// `response.audio.delta` event.
    #[serde(rename = "response.audio.delta")]
    AudioDelta(AudioEvent),
    /// `response.audio.done` event.
    #[serde(rename = "response.audio.done")]
    AudioDone(AudioEvent),
    /// `response.audio.transcript.delta` event.
    #[serde(rename = "response.audio.transcript.delta")]
    AudioTranscriptDelta(AudioTranscriptEvent),
    /// `response.audio.transcript.done` event.
    #[serde(rename = "response.audio.transcript.done")]
    AudioTranscriptDone(AudioTranscriptEvent),
    /// `response.function_call_arguments.delta` event.
    #[serde(rename = "response.function_call_arguments.delta")]
    FunctionCallArgumentsDelta(ToolPayloadEvent),
    /// `response.function_call_arguments.done` event.
    #[serde(rename = "response.function_call_arguments.done")]
    FunctionCallArgumentsDone(ToolPayloadEvent),
    /// `response.custom_tool_call_input.delta` event.
    #[serde(rename = "response.custom_tool_call_input.delta")]
    CustomToolCallInputDelta(ToolPayloadEvent),
    /// `response.custom_tool_call_input.done` event.
    #[serde(rename = "response.custom_tool_call_input.done")]
    CustomToolCallInputDone(ToolPayloadEvent),
    /// `response.mcp_call_arguments.delta` event.
    #[serde(rename = "response.mcp_call_arguments.delta")]
    McpCallArgumentsDelta(ToolPayloadEvent),
    /// `response.mcp_call_arguments.done` event.
    #[serde(rename = "response.mcp_call_arguments.done")]
    McpCallArgumentsDone(ToolPayloadEvent),
    /// `response.code_interpreter_call_code.delta` event.
    #[serde(rename = "response.code_interpreter_call_code.delta")]
    CodeInterpreterCallCodeDelta(ToolPayloadEvent),
    /// `response.code_interpreter_call_code.done` event.
    #[serde(rename = "response.code_interpreter_call_code.done")]
    CodeInterpreterCallCodeDone(ToolPayloadEvent),
    /// `response.output_text.annotation.added` event.
    #[serde(rename = "response.output_text.annotation.added")]
    AnnotationAdded(AnnotationAddedEvent),
    /// `response.hosted_tool.progress` event.
    #[serde(rename = "response.hosted_tool.progress")]
    HostedToolProgress(HostedToolProgressEvent),
    /// `response.provider_replay_state.added` event.
    #[serde(rename = "response.provider_replay_state.added")]
    ProviderReplayStateAdded(ProviderReplayStateEvent),
    /// `error` event.
    #[serde(rename = "error")]
    Error(ResponseErrorEvent),
    /// `opaque` event.
    #[serde(rename = "opaque")]
    Opaque(OpaqueStreamEvent),
}

impl StreamEvent {
    /// Canonical wire discriminator for this payload.
    pub fn kind(&self) -> &'static str {
        match self {
            Self::ResponseCreated(..) => "response.created",
            Self::ResponseQueued(..) => "response.queued",
            Self::ResponseInProgress(..) => "response.in_progress",
            Self::ResponseCompleted(..) => "response.completed",
            Self::ResponseIncomplete(..) => "response.incomplete",
            Self::ResponseFailed(..) => "response.failed",
            Self::OutputItemAdded(..) => "response.output_item.added",
            Self::OutputItemDone(..) => "response.output_item.done",
            Self::ContentPartAdded(..) => "response.content_part.added",
            Self::ContentPartDone(..) => "response.content_part.done",
            Self::TextDelta(..) => "response.output_text.delta",
            Self::TextDone(..) => "response.output_text.done",
            Self::RefusalDelta(..) => "response.refusal.delta",
            Self::RefusalDone(..) => "response.refusal.done",
            Self::ReasoningTextDelta(..) => "response.reasoning_text.delta",
            Self::ReasoningTextDone(..) => "response.reasoning_text.done",
            Self::ReasoningSummaryTextDelta(..) => "response.reasoning_summary_text.delta",
            Self::ReasoningSummaryTextDone(..) => "response.reasoning_summary_text.done",
            Self::ReasoningSummaryPartAdded(..) => "response.reasoning_summary_part.added",
            Self::ReasoningSummaryPartDone(..) => "response.reasoning_summary_part.done",
            Self::AudioDelta(..) => "response.audio.delta",
            Self::AudioDone(..) => "response.audio.done",
            Self::AudioTranscriptDelta(..) => "response.audio.transcript.delta",
            Self::AudioTranscriptDone(..) => "response.audio.transcript.done",
            Self::FunctionCallArgumentsDelta(..) => "response.function_call_arguments.delta",
            Self::FunctionCallArgumentsDone(..) => "response.function_call_arguments.done",
            Self::CustomToolCallInputDelta(..) => "response.custom_tool_call_input.delta",
            Self::CustomToolCallInputDone(..) => "response.custom_tool_call_input.done",
            Self::McpCallArgumentsDelta(..) => "response.mcp_call_arguments.delta",
            Self::McpCallArgumentsDone(..) => "response.mcp_call_arguments.done",
            Self::CodeInterpreterCallCodeDelta(..) => "response.code_interpreter_call_code.delta",
            Self::CodeInterpreterCallCodeDone(..) => "response.code_interpreter_call_code.done",
            Self::AnnotationAdded(..) => "response.output_text.annotation.added",
            Self::HostedToolProgress(..) => "response.hosted_tool.progress",
            Self::ProviderReplayStateAdded(..) => "response.provider_replay_state.added",
            Self::Error(..) => "error",
            Self::Opaque(..) => "opaque",
        }
    }
}

/// Typed payload of a `ResponseLifecycleEvent` stream event.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponseLifecycleEvent {
    /// Response snapshot at this lifecycle transition.
    pub response: Box<CanonicalResponse>,
}

/// Typed payload of a `OutputItemEvent` stream event.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputItemEvent {
    /// Position in the response output.
    pub output_index: u64,
    /// Output item at this transition.
    pub item: Box<OutputItem>,
}

/// Typed payload of a `ContentPartEvent` stream event.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentPartEvent {
    /// Identity of the output item.
    pub item_id: String,
    /// Position in the response output.
    pub output_index: u64,
    /// Position within the item content.
    pub content_index: u64,
    /// Output content part at this transition.
    pub part: ContentPart,
}

/// Typed payload of a `TextEvent` stream event.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextEvent {
    /// Identity of the output item.
    pub item_id: String,
    /// Position in the response output.
    pub output_index: u64,
    /// Position within the item content.
    pub content_index: u64,
    /// Incremental text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delta: Option<String>,
    /// Completed text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// Token log probabilities.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logprobs: Option<Vec<TokenLogprob>>,
}

/// Typed payload of a `RefusalEvent` stream event.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefusalEvent {
    /// Identity of the output item.
    pub item_id: String,
    /// Position in the response output.
    pub output_index: u64,
    /// Position within the item content.
    pub content_index: u64,
    /// Incremental refusal text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delta: Option<String>,
    /// Completed refusal text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refusal: Option<String>,
}

/// Typed payload of a `ReasoningTextEvent` stream event.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReasoningTextEvent {
    /// Identity of the output item.
    pub item_id: String,
    /// Position in the response output.
    pub output_index: u64,
    /// Position within the item content.
    pub content_index: u64,
    /// Summary coordinate; content_index is the fallback.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary_index: Option<u64>,
    /// Incremental reasoning text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delta: Option<String>,
    /// Completed reasoning text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

/// Typed payload of a `ReasoningSummaryPartEvent` stream event.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReasoningSummaryPartEvent {
    /// Identity of the output item.
    pub item_id: String,
    /// Position in the response output.
    pub output_index: u64,
    /// Position in the reasoning summary.
    pub summary_index: u64,
    /// Summary text part.
    pub part: ContentPart,
}

/// Typed payload of a `AudioEvent` stream event.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioEvent {
    /// Identity of the output item.
    pub item_id: String,
    /// Position in the response output.
    pub output_index: u64,
    /// Position within the item content.
    pub content_index: u64,
    /// Incremental audio data.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delta: Option<String>,
    /// Completed audio data.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio: Option<String>,
}

/// Typed payload of a `AudioTranscriptEvent` stream event.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioTranscriptEvent {
    /// Identity of the output item.
    pub item_id: String,
    /// Position in the response output.
    pub output_index: u64,
    /// Position within the item content.
    pub content_index: u64,
    /// Incremental transcript.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delta: Option<String>,
    /// Completed transcript.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcript: Option<String>,
}

/// Typed payload of a `ToolPayloadEvent` stream event.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolPayloadEvent {
    /// Identity of the output item.
    pub item_id: String,
    /// Position in the response output.
    pub output_index: u64,
    /// Function name on completed function arguments.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Incremental tool payload.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delta: Option<String>,
    /// Completed tool payload.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
}

/// Typed payload of a `AnnotationAddedEvent` stream event.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationAddedEvent {
    /// Identity of the output item.
    pub item_id: String,
    /// Position in the response output.
    pub output_index: u64,
    /// Position within the item content.
    pub content_index: u64,
    /// Position in the content annotation list.
    pub annotation_index: u64,
    /// Annotation added at this coordinate.
    pub annotation: Annotation,
}

/// Typed payload of a `HostedToolProgressEvent` stream event.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostedToolProgressEvent {
    /// Identity of the output item.
    pub item_id: String,
    /// Position in the response output.
    pub output_index: u64,
    /// Hosted tool family.
    pub family: HostedCallType,
    /// Provider event discriminator.
    pub native_event_type: String,
    /// Provider progress status.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    /// Provider progress details.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<JsonObject>,
}

/// Typed payload of a `ProviderReplayStateEvent` stream event.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderReplayStateEvent {
    /// Identity of the output item.
    pub item_id: String,
    /// Position in the response output.
    pub output_index: u64,
    /// Content coordinate, or absent for item-level state.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_index: Option<u64>,
    /// Authoritative provider replay state.
    pub state: ProviderReplayState,
}

/// Typed payload of a `ResponseErrorEvent` stream event.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponseErrorEvent {
    /// Error that ended the stream.
    pub error: ResponseError,
}

/// Typed payload of a `OpaqueStreamEvent` stream event.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpaqueStreamEvent {
    /// Provider wire dialect.
    pub dialect: String,
    /// Provider event discriminator.
    pub native_type: String,
    /// Unmodified provider event payload.
    pub data: JsonObject,
}

/// Canonical hosted-tool families that can publish progress events.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HostedCallType {
    /// FileSearchCall family.
    FileSearchCall,
    /// WebSearchCall family.
    WebSearchCall,
    /// ComputerCall family.
    ComputerCall,
    /// ComputerCallOutput family.
    ComputerCallOutput,
    /// CodeInterpreterCall family.
    CodeInterpreterCall,
    /// ImageGenerationCall family.
    ImageGenerationCall,
    /// McpCall family.
    McpCall,
    /// McpListTools family.
    McpListTools,
    /// McpApprovalRequest family.
    McpApprovalRequest,
    /// McpApprovalResponse family.
    McpApprovalResponse,
    /// LocalShellCall family.
    LocalShellCall,
    /// LocalShellCallOutput family.
    LocalShellCallOutput,
    /// ShellCall family.
    ShellCall,
    /// ShellCallOutput family.
    ShellCallOutput,
    /// ApplyPatchCall family.
    ApplyPatchCall,
    /// ApplyPatchCallOutput family.
    ApplyPatchCallOutput,
    /// ToolSearchCall family.
    ToolSearchCall,
    /// ToolSearchOutput family.
    ToolSearchOutput,
    /// Program family.
    Program,
    /// ProgramOutput family.
    ProgramOutput,
}
