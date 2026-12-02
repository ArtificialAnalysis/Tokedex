//! Generated from the shared native wire schema. Regenerate in the upstream aa-router repository.
/// Known `ResponseStreamEvent` discriminants from the shared native wire contract.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ResponseEventKind {
    /// `response.created`.
    ResponseCreated,
    /// `response.queued`.
    ResponseQueued,
    /// `response.in_progress`.
    ResponseInProgress,
    /// `response.completed`.
    ResponseCompleted,
    /// `response.incomplete`.
    ResponseIncomplete,
    /// `response.failed`.
    ResponseFailed,
    /// `response.output_text.delta`.
    ResponseOutputTextDelta,
    /// `response.refusal.delta`.
    ResponseRefusalDelta,
    /// `response.function_call_arguments.delta`.
    ResponseFunctionCallArgumentsDelta,
    /// `response.custom_tool_call_input.delta`.
    ResponseCustomToolCallInputDelta,
    /// `response.reasoning_summary_text.delta`.
    ResponseReasoningSummaryTextDelta,
    /// `response.reasoning_text.delta`.
    ResponseReasoningTextDelta,
    /// `response.mcp_call_arguments.delta`.
    ResponseMcpCallArgumentsDelta,
    /// `response.code_interpreter_call_code.delta`.
    ResponseCodeInterpreterCallCodeDelta,
    /// `response.output_text.done`.
    ResponseOutputTextDone,
    /// `response.reasoning_text.done`.
    ResponseReasoningTextDone,
    /// `response.reasoning_summary_text.done`.
    ResponseReasoningSummaryTextDone,
    /// `response.refusal.done`.
    ResponseRefusalDone,
    /// `response.function_call_arguments.done`.
    ResponseFunctionCallArgumentsDone,
    /// `response.mcp_call_arguments.done`.
    ResponseMcpCallArgumentsDone,
    /// `response.custom_tool_call_input.done`.
    ResponseCustomToolCallInputDone,
    /// `response.code_interpreter_call_code.done`.
    ResponseCodeInterpreterCallCodeDone,
    /// `response.audio.delta`.
    ResponseAudioDelta,
    /// `response.audio.transcript.delta`.
    ResponseAudioTranscriptDelta,
    /// `response.audio.done`.
    ResponseAudioDone,
    /// `response.audio.transcript.done`.
    ResponseAudioTranscriptDone,
    /// `response.output_item.added`.
    ResponseOutputItemAdded,
    /// `response.output_item.done`.
    ResponseOutputItemDone,
    /// `response.content_part.added`.
    ResponseContentPartAdded,
    /// `response.content_part.done`.
    ResponseContentPartDone,
    /// `response.reasoning_summary_part.added`.
    ResponseReasoningSummaryPartAdded,
    /// `response.reasoning_summary_part.done`.
    ResponseReasoningSummaryPartDone,
    /// `response.output_text.annotation.added`.
    ResponseOutputTextAnnotationAdded,
    /// `response.file_search_call.in_progress`.
    ResponseFileSearchCallInProgress,
    /// `response.file_search_call.completed`.
    ResponseFileSearchCallCompleted,
    /// `response.file_search_call.failed`.
    ResponseFileSearchCallFailed,
    /// `response.file_search_call.searching`.
    ResponseFileSearchCallSearching,
    /// `response.file_search_call.interpreting`.
    ResponseFileSearchCallInterpreting,
    /// `response.file_search_call.generating`.
    ResponseFileSearchCallGenerating,
    /// `response.web_search_call.in_progress`.
    ResponseWebSearchCallInProgress,
    /// `response.web_search_call.completed`.
    ResponseWebSearchCallCompleted,
    /// `response.web_search_call.failed`.
    ResponseWebSearchCallFailed,
    /// `response.web_search_call.searching`.
    ResponseWebSearchCallSearching,
    /// `response.web_search_call.interpreting`.
    ResponseWebSearchCallInterpreting,
    /// `response.web_search_call.generating`.
    ResponseWebSearchCallGenerating,
    /// `response.computer_call.in_progress`.
    ResponseComputerCallInProgress,
    /// `response.computer_call.completed`.
    ResponseComputerCallCompleted,
    /// `response.computer_call.failed`.
    ResponseComputerCallFailed,
    /// `response.computer_call.searching`.
    ResponseComputerCallSearching,
    /// `response.computer_call.interpreting`.
    ResponseComputerCallInterpreting,
    /// `response.computer_call.generating`.
    ResponseComputerCallGenerating,
    /// `response.code_interpreter_call.in_progress`.
    ResponseCodeInterpreterCallInProgress,
    /// `response.code_interpreter_call.completed`.
    ResponseCodeInterpreterCallCompleted,
    /// `response.code_interpreter_call.failed`.
    ResponseCodeInterpreterCallFailed,
    /// `response.code_interpreter_call.searching`.
    ResponseCodeInterpreterCallSearching,
    /// `response.code_interpreter_call.interpreting`.
    ResponseCodeInterpreterCallInterpreting,
    /// `response.code_interpreter_call.generating`.
    ResponseCodeInterpreterCallGenerating,
    /// `response.image_generation_call.in_progress`.
    ResponseImageGenerationCallInProgress,
    /// `response.image_generation_call.completed`.
    ResponseImageGenerationCallCompleted,
    /// `response.image_generation_call.failed`.
    ResponseImageGenerationCallFailed,
    /// `response.image_generation_call.searching`.
    ResponseImageGenerationCallSearching,
    /// `response.image_generation_call.interpreting`.
    ResponseImageGenerationCallInterpreting,
    /// `response.image_generation_call.generating`.
    ResponseImageGenerationCallGenerating,
    /// `response.mcp_call.in_progress`.
    ResponseMcpCallInProgress,
    /// `response.mcp_call.completed`.
    ResponseMcpCallCompleted,
    /// `response.mcp_call.failed`.
    ResponseMcpCallFailed,
    /// `response.mcp_call.searching`.
    ResponseMcpCallSearching,
    /// `response.mcp_call.interpreting`.
    ResponseMcpCallInterpreting,
    /// `response.mcp_call.generating`.
    ResponseMcpCallGenerating,
    /// `response.mcp_list_tools.in_progress`.
    ResponseMcpListToolsInProgress,
    /// `response.mcp_list_tools.completed`.
    ResponseMcpListToolsCompleted,
    /// `response.mcp_list_tools.failed`.
    ResponseMcpListToolsFailed,
    /// `response.mcp_list_tools.searching`.
    ResponseMcpListToolsSearching,
    /// `response.mcp_list_tools.interpreting`.
    ResponseMcpListToolsInterpreting,
    /// `response.mcp_list_tools.generating`.
    ResponseMcpListToolsGenerating,
    /// `response.local_shell_call.in_progress`.
    ResponseLocalShellCallInProgress,
    /// `response.local_shell_call.completed`.
    ResponseLocalShellCallCompleted,
    /// `response.local_shell_call.failed`.
    ResponseLocalShellCallFailed,
    /// `response.local_shell_call.searching`.
    ResponseLocalShellCallSearching,
    /// `response.local_shell_call.interpreting`.
    ResponseLocalShellCallInterpreting,
    /// `response.local_shell_call.generating`.
    ResponseLocalShellCallGenerating,
    /// `response.shell_call.in_progress`.
    ResponseShellCallInProgress,
    /// `response.shell_call.completed`.
    ResponseShellCallCompleted,
    /// `response.shell_call.failed`.
    ResponseShellCallFailed,
    /// `response.shell_call.searching`.
    ResponseShellCallSearching,
    /// `response.shell_call.interpreting`.
    ResponseShellCallInterpreting,
    /// `response.shell_call.generating`.
    ResponseShellCallGenerating,
    /// `response.apply_patch_call.in_progress`.
    ResponseApplyPatchCallInProgress,
    /// `response.apply_patch_call.completed`.
    ResponseApplyPatchCallCompleted,
    /// `response.apply_patch_call.failed`.
    ResponseApplyPatchCallFailed,
    /// `response.apply_patch_call.searching`.
    ResponseApplyPatchCallSearching,
    /// `response.apply_patch_call.interpreting`.
    ResponseApplyPatchCallInterpreting,
    /// `response.apply_patch_call.generating`.
    ResponseApplyPatchCallGenerating,
    /// `response.tool_search_call.in_progress`.
    ResponseToolSearchCallInProgress,
    /// `response.tool_search_call.completed`.
    ResponseToolSearchCallCompleted,
    /// `response.tool_search_call.failed`.
    ResponseToolSearchCallFailed,
    /// `response.tool_search_call.searching`.
    ResponseToolSearchCallSearching,
    /// `response.tool_search_call.interpreting`.
    ResponseToolSearchCallInterpreting,
    /// `response.tool_search_call.generating`.
    ResponseToolSearchCallGenerating,
    /// `error`.
    Error,
}
impl ResponseEventKind {
    /// Recognize a known discriminator; future extension events return `None`.
    pub fn from_wire(kind: &str) -> Option<Self> {
        Some(match kind {
            "response.created" => Self::ResponseCreated,
            "response.queued" => Self::ResponseQueued,
            "response.in_progress" => Self::ResponseInProgress,
            "response.completed" => Self::ResponseCompleted,
            "response.incomplete" => Self::ResponseIncomplete,
            "response.failed" => Self::ResponseFailed,
            "response.output_text.delta" => Self::ResponseOutputTextDelta,
            "response.refusal.delta" => Self::ResponseRefusalDelta,
            "response.function_call_arguments.delta" => Self::ResponseFunctionCallArgumentsDelta,
            "response.custom_tool_call_input.delta" => Self::ResponseCustomToolCallInputDelta,
            "response.reasoning_summary_text.delta" => Self::ResponseReasoningSummaryTextDelta,
            "response.reasoning_text.delta" => Self::ResponseReasoningTextDelta,
            "response.mcp_call_arguments.delta" => Self::ResponseMcpCallArgumentsDelta,
            "response.code_interpreter_call_code.delta" => {
                Self::ResponseCodeInterpreterCallCodeDelta
            }
            "response.output_text.done" => Self::ResponseOutputTextDone,
            "response.reasoning_text.done" => Self::ResponseReasoningTextDone,
            "response.reasoning_summary_text.done" => Self::ResponseReasoningSummaryTextDone,
            "response.refusal.done" => Self::ResponseRefusalDone,
            "response.function_call_arguments.done" => Self::ResponseFunctionCallArgumentsDone,
            "response.mcp_call_arguments.done" => Self::ResponseMcpCallArgumentsDone,
            "response.custom_tool_call_input.done" => Self::ResponseCustomToolCallInputDone,
            "response.code_interpreter_call_code.done" => Self::ResponseCodeInterpreterCallCodeDone,
            "response.audio.delta" => Self::ResponseAudioDelta,
            "response.audio.transcript.delta" => Self::ResponseAudioTranscriptDelta,
            "response.audio.done" => Self::ResponseAudioDone,
            "response.audio.transcript.done" => Self::ResponseAudioTranscriptDone,
            "response.output_item.added" => Self::ResponseOutputItemAdded,
            "response.output_item.done" => Self::ResponseOutputItemDone,
            "response.content_part.added" => Self::ResponseContentPartAdded,
            "response.content_part.done" => Self::ResponseContentPartDone,
            "response.reasoning_summary_part.added" => Self::ResponseReasoningSummaryPartAdded,
            "response.reasoning_summary_part.done" => Self::ResponseReasoningSummaryPartDone,
            "response.output_text.annotation.added" => Self::ResponseOutputTextAnnotationAdded,
            "response.file_search_call.in_progress" => Self::ResponseFileSearchCallInProgress,
            "response.file_search_call.completed" => Self::ResponseFileSearchCallCompleted,
            "response.file_search_call.failed" => Self::ResponseFileSearchCallFailed,
            "response.file_search_call.searching" => Self::ResponseFileSearchCallSearching,
            "response.file_search_call.interpreting" => Self::ResponseFileSearchCallInterpreting,
            "response.file_search_call.generating" => Self::ResponseFileSearchCallGenerating,
            "response.web_search_call.in_progress" => Self::ResponseWebSearchCallInProgress,
            "response.web_search_call.completed" => Self::ResponseWebSearchCallCompleted,
            "response.web_search_call.failed" => Self::ResponseWebSearchCallFailed,
            "response.web_search_call.searching" => Self::ResponseWebSearchCallSearching,
            "response.web_search_call.interpreting" => Self::ResponseWebSearchCallInterpreting,
            "response.web_search_call.generating" => Self::ResponseWebSearchCallGenerating,
            "response.computer_call.in_progress" => Self::ResponseComputerCallInProgress,
            "response.computer_call.completed" => Self::ResponseComputerCallCompleted,
            "response.computer_call.failed" => Self::ResponseComputerCallFailed,
            "response.computer_call.searching" => Self::ResponseComputerCallSearching,
            "response.computer_call.interpreting" => Self::ResponseComputerCallInterpreting,
            "response.computer_call.generating" => Self::ResponseComputerCallGenerating,
            "response.code_interpreter_call.in_progress" => {
                Self::ResponseCodeInterpreterCallInProgress
            }
            "response.code_interpreter_call.completed" => {
                Self::ResponseCodeInterpreterCallCompleted
            }
            "response.code_interpreter_call.failed" => Self::ResponseCodeInterpreterCallFailed,
            "response.code_interpreter_call.searching" => {
                Self::ResponseCodeInterpreterCallSearching
            }
            "response.code_interpreter_call.interpreting" => {
                Self::ResponseCodeInterpreterCallInterpreting
            }
            "response.code_interpreter_call.generating" => {
                Self::ResponseCodeInterpreterCallGenerating
            }
            "response.image_generation_call.in_progress" => {
                Self::ResponseImageGenerationCallInProgress
            }
            "response.image_generation_call.completed" => {
                Self::ResponseImageGenerationCallCompleted
            }
            "response.image_generation_call.failed" => Self::ResponseImageGenerationCallFailed,
            "response.image_generation_call.searching" => {
                Self::ResponseImageGenerationCallSearching
            }
            "response.image_generation_call.interpreting" => {
                Self::ResponseImageGenerationCallInterpreting
            }
            "response.image_generation_call.generating" => {
                Self::ResponseImageGenerationCallGenerating
            }
            "response.mcp_call.in_progress" => Self::ResponseMcpCallInProgress,
            "response.mcp_call.completed" => Self::ResponseMcpCallCompleted,
            "response.mcp_call.failed" => Self::ResponseMcpCallFailed,
            "response.mcp_call.searching" => Self::ResponseMcpCallSearching,
            "response.mcp_call.interpreting" => Self::ResponseMcpCallInterpreting,
            "response.mcp_call.generating" => Self::ResponseMcpCallGenerating,
            "response.mcp_list_tools.in_progress" => Self::ResponseMcpListToolsInProgress,
            "response.mcp_list_tools.completed" => Self::ResponseMcpListToolsCompleted,
            "response.mcp_list_tools.failed" => Self::ResponseMcpListToolsFailed,
            "response.mcp_list_tools.searching" => Self::ResponseMcpListToolsSearching,
            "response.mcp_list_tools.interpreting" => Self::ResponseMcpListToolsInterpreting,
            "response.mcp_list_tools.generating" => Self::ResponseMcpListToolsGenerating,
            "response.local_shell_call.in_progress" => Self::ResponseLocalShellCallInProgress,
            "response.local_shell_call.completed" => Self::ResponseLocalShellCallCompleted,
            "response.local_shell_call.failed" => Self::ResponseLocalShellCallFailed,
            "response.local_shell_call.searching" => Self::ResponseLocalShellCallSearching,
            "response.local_shell_call.interpreting" => Self::ResponseLocalShellCallInterpreting,
            "response.local_shell_call.generating" => Self::ResponseLocalShellCallGenerating,
            "response.shell_call.in_progress" => Self::ResponseShellCallInProgress,
            "response.shell_call.completed" => Self::ResponseShellCallCompleted,
            "response.shell_call.failed" => Self::ResponseShellCallFailed,
            "response.shell_call.searching" => Self::ResponseShellCallSearching,
            "response.shell_call.interpreting" => Self::ResponseShellCallInterpreting,
            "response.shell_call.generating" => Self::ResponseShellCallGenerating,
            "response.apply_patch_call.in_progress" => Self::ResponseApplyPatchCallInProgress,
            "response.apply_patch_call.completed" => Self::ResponseApplyPatchCallCompleted,
            "response.apply_patch_call.failed" => Self::ResponseApplyPatchCallFailed,
            "response.apply_patch_call.searching" => Self::ResponseApplyPatchCallSearching,
            "response.apply_patch_call.interpreting" => Self::ResponseApplyPatchCallInterpreting,
            "response.apply_patch_call.generating" => Self::ResponseApplyPatchCallGenerating,
            "response.tool_search_call.in_progress" => Self::ResponseToolSearchCallInProgress,
            "response.tool_search_call.completed" => Self::ResponseToolSearchCallCompleted,
            "response.tool_search_call.failed" => Self::ResponseToolSearchCallFailed,
            "response.tool_search_call.searching" => Self::ResponseToolSearchCallSearching,
            "response.tool_search_call.interpreting" => Self::ResponseToolSearchCallInterpreting,
            "response.tool_search_call.generating" => Self::ResponseToolSearchCallGenerating,
            "error" => Self::Error,
            _ => return None,
        })
    }
    /// Exact native wire discriminator.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ResponseCreated => "response.created",
            Self::ResponseQueued => "response.queued",
            Self::ResponseInProgress => "response.in_progress",
            Self::ResponseCompleted => "response.completed",
            Self::ResponseIncomplete => "response.incomplete",
            Self::ResponseFailed => "response.failed",
            Self::ResponseOutputTextDelta => "response.output_text.delta",
            Self::ResponseRefusalDelta => "response.refusal.delta",
            Self::ResponseFunctionCallArgumentsDelta => "response.function_call_arguments.delta",
            Self::ResponseCustomToolCallInputDelta => "response.custom_tool_call_input.delta",
            Self::ResponseReasoningSummaryTextDelta => "response.reasoning_summary_text.delta",
            Self::ResponseReasoningTextDelta => "response.reasoning_text.delta",
            Self::ResponseMcpCallArgumentsDelta => "response.mcp_call_arguments.delta",
            Self::ResponseCodeInterpreterCallCodeDelta => {
                "response.code_interpreter_call_code.delta"
            }
            Self::ResponseOutputTextDone => "response.output_text.done",
            Self::ResponseReasoningTextDone => "response.reasoning_text.done",
            Self::ResponseReasoningSummaryTextDone => "response.reasoning_summary_text.done",
            Self::ResponseRefusalDone => "response.refusal.done",
            Self::ResponseFunctionCallArgumentsDone => "response.function_call_arguments.done",
            Self::ResponseMcpCallArgumentsDone => "response.mcp_call_arguments.done",
            Self::ResponseCustomToolCallInputDone => "response.custom_tool_call_input.done",
            Self::ResponseCodeInterpreterCallCodeDone => "response.code_interpreter_call_code.done",
            Self::ResponseAudioDelta => "response.audio.delta",
            Self::ResponseAudioTranscriptDelta => "response.audio.transcript.delta",
            Self::ResponseAudioDone => "response.audio.done",
            Self::ResponseAudioTranscriptDone => "response.audio.transcript.done",
            Self::ResponseOutputItemAdded => "response.output_item.added",
            Self::ResponseOutputItemDone => "response.output_item.done",
            Self::ResponseContentPartAdded => "response.content_part.added",
            Self::ResponseContentPartDone => "response.content_part.done",
            Self::ResponseReasoningSummaryPartAdded => "response.reasoning_summary_part.added",
            Self::ResponseReasoningSummaryPartDone => "response.reasoning_summary_part.done",
            Self::ResponseOutputTextAnnotationAdded => "response.output_text.annotation.added",
            Self::ResponseFileSearchCallInProgress => "response.file_search_call.in_progress",
            Self::ResponseFileSearchCallCompleted => "response.file_search_call.completed",
            Self::ResponseFileSearchCallFailed => "response.file_search_call.failed",
            Self::ResponseFileSearchCallSearching => "response.file_search_call.searching",
            Self::ResponseFileSearchCallInterpreting => "response.file_search_call.interpreting",
            Self::ResponseFileSearchCallGenerating => "response.file_search_call.generating",
            Self::ResponseWebSearchCallInProgress => "response.web_search_call.in_progress",
            Self::ResponseWebSearchCallCompleted => "response.web_search_call.completed",
            Self::ResponseWebSearchCallFailed => "response.web_search_call.failed",
            Self::ResponseWebSearchCallSearching => "response.web_search_call.searching",
            Self::ResponseWebSearchCallInterpreting => "response.web_search_call.interpreting",
            Self::ResponseWebSearchCallGenerating => "response.web_search_call.generating",
            Self::ResponseComputerCallInProgress => "response.computer_call.in_progress",
            Self::ResponseComputerCallCompleted => "response.computer_call.completed",
            Self::ResponseComputerCallFailed => "response.computer_call.failed",
            Self::ResponseComputerCallSearching => "response.computer_call.searching",
            Self::ResponseComputerCallInterpreting => "response.computer_call.interpreting",
            Self::ResponseComputerCallGenerating => "response.computer_call.generating",
            Self::ResponseCodeInterpreterCallInProgress => {
                "response.code_interpreter_call.in_progress"
            }
            Self::ResponseCodeInterpreterCallCompleted => {
                "response.code_interpreter_call.completed"
            }
            Self::ResponseCodeInterpreterCallFailed => "response.code_interpreter_call.failed",
            Self::ResponseCodeInterpreterCallSearching => {
                "response.code_interpreter_call.searching"
            }
            Self::ResponseCodeInterpreterCallInterpreting => {
                "response.code_interpreter_call.interpreting"
            }
            Self::ResponseCodeInterpreterCallGenerating => {
                "response.code_interpreter_call.generating"
            }
            Self::ResponseImageGenerationCallInProgress => {
                "response.image_generation_call.in_progress"
            }
            Self::ResponseImageGenerationCallCompleted => {
                "response.image_generation_call.completed"
            }
            Self::ResponseImageGenerationCallFailed => "response.image_generation_call.failed",
            Self::ResponseImageGenerationCallSearching => {
                "response.image_generation_call.searching"
            }
            Self::ResponseImageGenerationCallInterpreting => {
                "response.image_generation_call.interpreting"
            }
            Self::ResponseImageGenerationCallGenerating => {
                "response.image_generation_call.generating"
            }
            Self::ResponseMcpCallInProgress => "response.mcp_call.in_progress",
            Self::ResponseMcpCallCompleted => "response.mcp_call.completed",
            Self::ResponseMcpCallFailed => "response.mcp_call.failed",
            Self::ResponseMcpCallSearching => "response.mcp_call.searching",
            Self::ResponseMcpCallInterpreting => "response.mcp_call.interpreting",
            Self::ResponseMcpCallGenerating => "response.mcp_call.generating",
            Self::ResponseMcpListToolsInProgress => "response.mcp_list_tools.in_progress",
            Self::ResponseMcpListToolsCompleted => "response.mcp_list_tools.completed",
            Self::ResponseMcpListToolsFailed => "response.mcp_list_tools.failed",
            Self::ResponseMcpListToolsSearching => "response.mcp_list_tools.searching",
            Self::ResponseMcpListToolsInterpreting => "response.mcp_list_tools.interpreting",
            Self::ResponseMcpListToolsGenerating => "response.mcp_list_tools.generating",
            Self::ResponseLocalShellCallInProgress => "response.local_shell_call.in_progress",
            Self::ResponseLocalShellCallCompleted => "response.local_shell_call.completed",
            Self::ResponseLocalShellCallFailed => "response.local_shell_call.failed",
            Self::ResponseLocalShellCallSearching => "response.local_shell_call.searching",
            Self::ResponseLocalShellCallInterpreting => "response.local_shell_call.interpreting",
            Self::ResponseLocalShellCallGenerating => "response.local_shell_call.generating",
            Self::ResponseShellCallInProgress => "response.shell_call.in_progress",
            Self::ResponseShellCallCompleted => "response.shell_call.completed",
            Self::ResponseShellCallFailed => "response.shell_call.failed",
            Self::ResponseShellCallSearching => "response.shell_call.searching",
            Self::ResponseShellCallInterpreting => "response.shell_call.interpreting",
            Self::ResponseShellCallGenerating => "response.shell_call.generating",
            Self::ResponseApplyPatchCallInProgress => "response.apply_patch_call.in_progress",
            Self::ResponseApplyPatchCallCompleted => "response.apply_patch_call.completed",
            Self::ResponseApplyPatchCallFailed => "response.apply_patch_call.failed",
            Self::ResponseApplyPatchCallSearching => "response.apply_patch_call.searching",
            Self::ResponseApplyPatchCallInterpreting => "response.apply_patch_call.interpreting",
            Self::ResponseApplyPatchCallGenerating => "response.apply_patch_call.generating",
            Self::ResponseToolSearchCallInProgress => "response.tool_search_call.in_progress",
            Self::ResponseToolSearchCallCompleted => "response.tool_search_call.completed",
            Self::ResponseToolSearchCallFailed => "response.tool_search_call.failed",
            Self::ResponseToolSearchCallSearching => "response.tool_search_call.searching",
            Self::ResponseToolSearchCallInterpreting => "response.tool_search_call.interpreting",
            Self::ResponseToolSearchCallGenerating => "response.tool_search_call.generating",
            Self::Error => "error",
        }
    }
    pub(super) const fn required_fields(self) -> &'static [&'static str] {
        match self {
            Self::ResponseCreated
            | Self::ResponseQueued
            | Self::ResponseInProgress
            | Self::ResponseCompleted
            | Self::ResponseIncomplete
            | Self::ResponseFailed => &["type", "sequence_number", "response"],
            Self::ResponseOutputTextDelta
            | Self::ResponseRefusalDelta
            | Self::ResponseFunctionCallArgumentsDelta
            | Self::ResponseCustomToolCallInputDelta
            | Self::ResponseReasoningSummaryTextDelta
            | Self::ResponseReasoningTextDelta
            | Self::ResponseMcpCallArgumentsDelta
            | Self::ResponseCodeInterpreterCallCodeDelta => &[
                "type",
                "sequence_number",
                "item_id",
                "output_index",
                "delta",
            ],
            Self::ResponseOutputTextDone
            | Self::ResponseReasoningTextDone
            | Self::ResponseReasoningSummaryTextDone => {
                &["type", "sequence_number", "item_id", "output_index", "text"]
            }
            Self::ResponseRefusalDone => &[
                "type",
                "sequence_number",
                "item_id",
                "output_index",
                "content_index",
                "refusal",
            ],
            Self::ResponseFunctionCallArgumentsDone | Self::ResponseMcpCallArgumentsDone => &[
                "type",
                "sequence_number",
                "item_id",
                "output_index",
                "arguments",
            ],
            Self::ResponseCustomToolCallInputDone => &[
                "type",
                "sequence_number",
                "item_id",
                "output_index",
                "input",
            ],
            Self::ResponseCodeInterpreterCallCodeDone => {
                &["type", "sequence_number", "item_id", "output_index", "code"]
            }
            Self::ResponseAudioDelta | Self::ResponseAudioTranscriptDelta => {
                &["type", "sequence_number", "response_id", "delta"]
            }
            Self::ResponseAudioDone | Self::ResponseAudioTranscriptDone => {
                &["type", "sequence_number", "response_id"]
            }
            Self::ResponseOutputItemAdded | Self::ResponseOutputItemDone => {
                &["type", "sequence_number", "output_index", "item"]
            }
            Self::ResponseContentPartAdded | Self::ResponseContentPartDone => &[
                "type",
                "sequence_number",
                "item_id",
                "output_index",
                "content_index",
                "part",
            ],
            Self::ResponseReasoningSummaryPartAdded | Self::ResponseReasoningSummaryPartDone => &[
                "type",
                "sequence_number",
                "item_id",
                "output_index",
                "summary_index",
                "part",
            ],
            Self::ResponseOutputTextAnnotationAdded => &[
                "type",
                "sequence_number",
                "item_id",
                "output_index",
                "content_index",
                "annotation_index",
                "annotation",
            ],
            Self::ResponseFileSearchCallInProgress
            | Self::ResponseFileSearchCallCompleted
            | Self::ResponseFileSearchCallFailed
            | Self::ResponseFileSearchCallSearching
            | Self::ResponseFileSearchCallInterpreting
            | Self::ResponseFileSearchCallGenerating
            | Self::ResponseWebSearchCallInProgress
            | Self::ResponseWebSearchCallCompleted
            | Self::ResponseWebSearchCallFailed
            | Self::ResponseWebSearchCallSearching
            | Self::ResponseWebSearchCallInterpreting
            | Self::ResponseWebSearchCallGenerating
            | Self::ResponseComputerCallInProgress
            | Self::ResponseComputerCallCompleted
            | Self::ResponseComputerCallFailed
            | Self::ResponseComputerCallSearching
            | Self::ResponseComputerCallInterpreting
            | Self::ResponseComputerCallGenerating
            | Self::ResponseCodeInterpreterCallInProgress
            | Self::ResponseCodeInterpreterCallCompleted
            | Self::ResponseCodeInterpreterCallFailed
            | Self::ResponseCodeInterpreterCallSearching
            | Self::ResponseCodeInterpreterCallInterpreting
            | Self::ResponseCodeInterpreterCallGenerating
            | Self::ResponseImageGenerationCallInProgress
            | Self::ResponseImageGenerationCallCompleted
            | Self::ResponseImageGenerationCallFailed
            | Self::ResponseImageGenerationCallSearching
            | Self::ResponseImageGenerationCallInterpreting
            | Self::ResponseImageGenerationCallGenerating
            | Self::ResponseMcpCallInProgress
            | Self::ResponseMcpCallCompleted
            | Self::ResponseMcpCallFailed
            | Self::ResponseMcpCallSearching
            | Self::ResponseMcpCallInterpreting
            | Self::ResponseMcpCallGenerating
            | Self::ResponseMcpListToolsInProgress
            | Self::ResponseMcpListToolsCompleted
            | Self::ResponseMcpListToolsFailed
            | Self::ResponseMcpListToolsSearching
            | Self::ResponseMcpListToolsInterpreting
            | Self::ResponseMcpListToolsGenerating
            | Self::ResponseLocalShellCallInProgress
            | Self::ResponseLocalShellCallCompleted
            | Self::ResponseLocalShellCallFailed
            | Self::ResponseLocalShellCallSearching
            | Self::ResponseLocalShellCallInterpreting
            | Self::ResponseLocalShellCallGenerating
            | Self::ResponseShellCallInProgress
            | Self::ResponseShellCallCompleted
            | Self::ResponseShellCallFailed
            | Self::ResponseShellCallSearching
            | Self::ResponseShellCallInterpreting
            | Self::ResponseShellCallGenerating
            | Self::ResponseApplyPatchCallInProgress
            | Self::ResponseApplyPatchCallCompleted
            | Self::ResponseApplyPatchCallFailed
            | Self::ResponseApplyPatchCallSearching
            | Self::ResponseApplyPatchCallInterpreting
            | Self::ResponseApplyPatchCallGenerating
            | Self::ResponseToolSearchCallInProgress
            | Self::ResponseToolSearchCallCompleted
            | Self::ResponseToolSearchCallFailed
            | Self::ResponseToolSearchCallSearching
            | Self::ResponseToolSearchCallInterpreting
            | Self::ResponseToolSearchCallGenerating => {
                &["type", "sequence_number", "item_id", "output_index"]
            }
            Self::Error => &["type", "sequence_number", "code", "message", "param"],
        }
    }
}
/// Known `MessageStreamEvent` discriminants from the shared native wire contract.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum MessagesEventKind {
    /// `message_start`.
    MessageStart,
    /// `content_block_start`.
    ContentBlockStart,
    /// `content_block_delta`.
    ContentBlockDelta,
    /// `content_block_stop`.
    ContentBlockStop,
    /// `message_delta`.
    MessageDelta,
    /// `message_stop`.
    MessageStop,
    /// `ping`.
    Ping,
    /// `error`.
    Error,
}
impl MessagesEventKind {
    /// Recognize a known discriminator; future extension events return `None`.
    pub fn from_wire(kind: &str) -> Option<Self> {
        Some(match kind {
            "message_start" => Self::MessageStart,
            "content_block_start" => Self::ContentBlockStart,
            "content_block_delta" => Self::ContentBlockDelta,
            "content_block_stop" => Self::ContentBlockStop,
            "message_delta" => Self::MessageDelta,
            "message_stop" => Self::MessageStop,
            "ping" => Self::Ping,
            "error" => Self::Error,
            _ => return None,
        })
    }
    /// Exact native wire discriminator.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::MessageStart => "message_start",
            Self::ContentBlockStart => "content_block_start",
            Self::ContentBlockDelta => "content_block_delta",
            Self::ContentBlockStop => "content_block_stop",
            Self::MessageDelta => "message_delta",
            Self::MessageStop => "message_stop",
            Self::Ping => "ping",
            Self::Error => "error",
        }
    }
    pub(super) const fn required_fields(self) -> &'static [&'static str] {
        match self {
            Self::MessageStart => &["type", "message"],
            Self::ContentBlockStart => &["type", "index", "content_block"],
            Self::ContentBlockDelta => &["type", "index", "delta"],
            Self::ContentBlockStop => &["type", "index"],
            Self::MessageDelta => &["type", "delta", "usage"],
            Self::MessageStop | Self::Ping => &["type"],
            Self::Error => &["type", "error"],
        }
    }
}
