"""Static canonical dictionary contracts generated from the shared JSON Schema.

Regenerate using the upstream aa-router tooling.
Runtime validation and serialization remain owned by the canonical schema.
Open JSON payloads and extension dictionaries intentionally retain ``Any``.
"""

from __future__ import annotations

from typing import Any, Literal, NotRequired, TypeAlias

from typing_extensions import TypedDict

from tokedex.core.ir import SensitiveReference


class _PromptCacheBreakpoint(TypedDict):
    """Canonical PromptCacheBreakpoint fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    type: Literal["prompt_cache_breakpoint"]
    ttl: NotRequired[str]


class _InputText(TypedDict):
    """Canonical InputText fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    type: Literal["input_text"]
    text: str
    promptCacheBreakpoint: NotRequired[_PromptCacheBreakpoint]


class _Url(TypedDict):
    """Canonical Url fields; wire spellings are preserved."""

    type: Literal["url"]
    url: str
    mediaType: NotRequired[str | None]


class _Base64(TypedDict):
    """Canonical Base64 fields; wire spellings are preserved."""

    type: Literal["base64"]
    mediaType: str
    data: str


class _FileId(TypedDict):
    """Canonical FileId fields; wire spellings are preserved."""

    type: Literal["file_id"]
    fileId: str
    mediaType: NotRequired[str | None]
    provider: NotRequired[str]


class _InputImage(TypedDict):
    """Canonical InputImage fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    type: Literal["input_image"]
    source: _Url | _Base64 | _FileId
    detail: NotRequired[Literal["auto", "low", "high", "original"] | None]
    promptCacheBreakpoint: NotRequired[_PromptCacheBreakpoint]


class _InputFile(TypedDict):
    """Canonical InputFile fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    type: Literal["input_file"]
    source: _Url | _Base64 | _FileId
    filename: NotRequired[str | None]
    detail: NotRequired[Literal["auto", "low", "high"] | None]
    promptCacheBreakpoint: NotRequired[_PromptCacheBreakpoint]


class _InputAudio(TypedDict):
    """Canonical InputAudio fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    type: Literal["input_audio"]
    source: _Url | _Base64 | _FileId
    format: NotRequired[str]


class _InputVideo(TypedDict):
    """Canonical InputVideo fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    type: Literal["input_video"]
    source: _Url | _Base64 | _FileId


class _InputMessage(TypedDict):
    """Canonical InputMessage fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    type: Literal["message"]
    role: Literal["user", "system", "developer"]
    content: str | list[_InputText | _InputImage | _InputFile | _InputAudio | _InputVideo]
    name: NotRequired[str]


class _GoogleThoughtSignature(TypedDict):
    """Canonical GoogleThoughtSignature fields; wire spellings are preserved."""

    type: Literal["google.thought_signature"]
    signature: str
    encoding: Literal["base64"]


class _FileCitation(TypedDict):
    """Canonical FileCitation fields; wire spellings are preserved."""

    type: Literal["file_citation"]
    fileId: str
    filename: str
    index: int


class _UrlCitation(TypedDict):
    """Canonical UrlCitation fields; wire spellings are preserved."""

    type: Literal["url_citation"]
    url: str
    title: str
    startIndex: int
    endIndex: int


class _ContainerFileCitation(TypedDict):
    """Canonical ContainerFileCitation fields; wire spellings are preserved."""

    type: Literal["container_file_citation"]
    containerId: str
    fileId: str
    filename: str
    startIndex: int
    endIndex: int


class _FilePath(TypedDict):
    """Canonical FilePath fields; wire spellings are preserved."""

    type: Literal["file_path"]
    fileId: str
    index: int


class _ProviderCitation(TypedDict):
    """Canonical ProviderCitation fields; wire spellings are preserved."""

    type: Literal["provider_citation"]
    dialect: str
    citation: dict[str, Any]


class _TokenLogprob(TypedDict):
    """Canonical TokenLogprob fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    token: str
    logprob: float
    bytes: NotRequired[list[int] | None]
    topLogprobs: NotRequired[list[_TokenLogprob]]
    textOffset: NotRequired[int | None]


class _OutputText(TypedDict):
    """Canonical OutputText fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    providerState: NotRequired[list[_GoogleThoughtSignature]]
    type: Literal["output_text"]
    text: str
    annotations: list[
        _FileCitation | _UrlCitation | _ContainerFileCitation | _FilePath | _ProviderCitation
    ]
    logprobs: NotRequired[list[_TokenLogprob]]
    promptCacheBreakpoint: NotRequired[_PromptCacheBreakpoint]


class _Refusal(TypedDict):
    """Canonical Refusal fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    type: Literal["refusal"]
    refusal: str


class _ReasoningText(TypedDict):
    """Canonical ReasoningText fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    providerState: NotRequired[list[_GoogleThoughtSignature]]
    type: Literal["reasoning_text"]
    text: str


class _OpenaiAudio(TypedDict):
    """Canonical OpenaiAudio fields; wire spellings are preserved."""

    type: Literal["openai.audio"]
    audioId: str


class _OutputAudio(TypedDict):
    """Canonical OutputAudio fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    providerState: NotRequired[list[_OpenaiAudio]]
    type: Literal["output_audio"]
    id: NotRequired[str | None]
    data: NotRequired[str | None]
    transcript: NotRequired[str | None]
    expiresAt: NotRequired[float | None]
    format: NotRequired[str | None]


class _OutputMedia(TypedDict):
    """Canonical OutputMedia fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    type: Literal["output_media"]
    modality: Literal["image", "audio", "video", "file"]
    source: _Url | _Base64 | _FileId


class _InputMessageAssistant(TypedDict):
    """Canonical InputMessageAssistant fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[Literal["in_progress", "completed", "incomplete", "failed"]]
    assistantMessageId: str
    type: Literal["message"]
    role: Literal["assistant"]
    content: str | list[_OutputText | _Refusal | _ReasoningText | _OutputAudio | _OutputMedia]
    phase: NotRequired[Literal["commentary", "final_answer"] | None]
    name: NotRequired[str]


class _OpenaiReasoning(TypedDict):
    """Canonical OpenaiReasoning fields; wire spellings are preserved."""

    type: Literal["openai.reasoning"]
    itemId: str
    encryptedContent: NotRequired[str]


class _XaiReasoning(TypedDict):
    """Canonical XaiReasoning fields; wire spellings are preserved."""

    type: Literal["xai.reasoning"]
    encryptedContent: str


class _AnthropicThinking(TypedDict):
    """Canonical AnthropicThinking fields; wire spellings are preserved."""

    type: Literal["anthropic.thinking"]
    signature: str


class _MinimaxThinking(TypedDict):
    """Canonical MinimaxThinking fields; wire spellings are preserved."""

    type: Literal["minimax.thinking"]
    signature: str


class _AnthropicRedactedThinking(TypedDict):
    """Canonical AnthropicRedactedThinking fields; wire spellings are preserved."""

    type: Literal["anthropic.redacted_thinking"]
    data: str


class _BedrockReasoning(TypedDict):
    """Canonical BedrockReasoning fields; wire spellings are preserved."""

    type: Literal["bedrock.reasoning"]
    signature: str


class _BedrockRedactedReasoning(TypedDict):
    """Canonical BedrockRedactedReasoning fields; wire spellings are preserved."""

    type: Literal["bedrock.redacted_reasoning"]
    data: str


class _SummaryText(TypedDict):
    """Canonical SummaryText fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    type: Literal["summary_text"]
    text: str


class _InputReasoning(TypedDict):
    """Canonical InputReasoning fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[Literal["in_progress", "completed", "incomplete", "failed"]]
    assistantMessageId: str
    providerState: NotRequired[
        list[
            _OpenaiReasoning
            | _XaiReasoning
            | _AnthropicThinking
            | _MinimaxThinking
            | _AnthropicRedactedThinking
            | _BedrockReasoning
            | _BedrockRedactedReasoning
        ]
    ]
    type: Literal["reasoning"]
    content: list[_ReasoningText]
    summary: list[_SummaryText]
    encryptedContent: NotRequired[str | None]


class _InputFunctionCall(TypedDict):
    """Canonical InputFunctionCall fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[Literal["in_progress", "completed", "incomplete", "failed"]]
    assistantMessageId: str
    providerState: NotRequired[list[_GoogleThoughtSignature]]
    type: Literal["function_call"]
    callId: str
    callIdSource: Literal["provider", "router"]
    name: str
    arguments: str
    argumentsMalformed: NotRequired[bool]
    namespace: NotRequired[str]
    caller: NotRequired[dict[str, Any]]
    promptCacheBreakpoint: NotRequired[_PromptCacheBreakpoint]


class _InputFunctionCallOutput(TypedDict):
    """Canonical InputFunctionCallOutput fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[Literal["in_progress", "completed", "incomplete", "failed"]]
    type: Literal["function_call_output"]
    callId: str
    output: str | list[_InputText | _InputImage | _InputFile | _InputAudio | _InputVideo]
    isError: NotRequired[bool | None]
    name: NotRequired[str]
    namespace: NotRequired[str]
    caller: NotRequired[dict[str, Any]]
    createdBy: NotRequired[str]
    promptCacheBreakpoint: NotRequired[_PromptCacheBreakpoint]


class _InputCustomToolCall(TypedDict):
    """Canonical InputCustomToolCall fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[Literal["in_progress", "completed", "incomplete", "failed"]]
    assistantMessageId: str
    type: Literal["custom_tool_call"]
    callId: str
    callIdSource: Literal["provider", "router"]
    name: str
    input: str
    namespace: NotRequired[str]
    caller: NotRequired[dict[str, Any]]
    promptCacheBreakpoint: NotRequired[_PromptCacheBreakpoint]


class _InputCustomToolCallOutput(TypedDict):
    """Canonical InputCustomToolCallOutput fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[Literal["in_progress", "completed", "incomplete", "failed"]]
    type: Literal["custom_tool_call_output"]
    callId: str
    output: str | list[_InputText | _InputImage | _InputFile | _InputAudio | _InputVideo]
    name: NotRequired[str]
    caller: NotRequired[dict[str, Any]]
    createdBy: NotRequired[str]
    promptCacheBreakpoint: NotRequired[_PromptCacheBreakpoint]


class _InputFileSearchCall(TypedDict):
    """Canonical InputFileSearchCall fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["file_search_call"]
    queries: list[str]
    results: NotRequired[list[dict[str, Any]] | None]


class _InputWebSearchCall(TypedDict):
    """Canonical InputWebSearchCall fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["web_search_call"]
    action: dict[str, Any]


class _InputComputerCall(TypedDict):
    """Canonical InputComputerCall fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["computer_call"]
    callId: str
    action: NotRequired[dict[str, Any]]
    actions: NotRequired[list[dict[str, Any]]]
    pendingSafetyChecks: list[dict[str, Any]]


class _InputComputerCallOutputOutput(TypedDict):
    """Canonical InputComputerCallOutputOutput fields; wire spellings are preserved."""

    source: _Url | _Base64 | _FileId


class _InputComputerCallOutput(TypedDict):
    """Canonical InputComputerCallOutput fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    type: Literal["computer_call_output"]
    callId: str
    output: _InputComputerCallOutputOutput
    acknowledgedSafetyChecks: NotRequired[list[dict[str, Any]]]
    createdBy: NotRequired[str]


class _InputCodeInterpreterCall(TypedDict):
    """Canonical InputCodeInterpreterCall fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["code_interpreter_call"]
    containerId: str
    code: NotRequired[str | None]
    outputs: NotRequired[list[dict[str, Any]] | None]


class _InputImageGenerationCall(TypedDict):
    """Canonical InputImageGenerationCall fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["image_generation_call"]
    result: NotRequired[str | None]


class _InputMcpCall(TypedDict):
    """Canonical InputMcpCall fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["mcp_call"]
    serverLabel: str
    name: str
    arguments: str
    output: NotRequired[str | None]
    error: NotRequired[str | None]
    approvalRequestId: NotRequired[str | None]


class _InputMcpListTools(TypedDict):
    """Canonical InputMcpListTools fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["mcp_list_tools"]
    serverLabel: str
    tools: list[dict[str, Any]]
    error: NotRequired[str | None]


class _InputMcpApprovalRequest(TypedDict):
    """Canonical InputMcpApprovalRequest fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["mcp_approval_request"]
    serverLabel: str
    name: str
    arguments: str


class _InputMcpApprovalResponse(TypedDict):
    """Canonical InputMcpApprovalResponse fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    type: Literal["mcp_approval_response"]
    approvalRequestId: str
    approve: bool
    reason: NotRequired[str | None]


class _InputLocalShellCall(TypedDict):
    """Canonical InputLocalShellCall fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["local_shell_call"]
    callId: str
    action: dict[str, Any]


class _InputLocalShellCallOutput(TypedDict):
    """Canonical InputLocalShellCallOutput fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    type: Literal["local_shell_call_output"]
    callId: str
    output: str


class _InputShellCall(TypedDict):
    """Canonical InputShellCall fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["shell_call"]
    callId: str
    action: dict[str, Any]
    environment: Any
    caller: NotRequired[dict[str, Any]]
    createdBy: NotRequired[str]


class _InputShellCallOutput(TypedDict):
    """Canonical InputShellCallOutput fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    type: Literal["shell_call_output"]
    callId: str
    output: list[dict[str, Any]]
    maxOutputLength: float | None
    caller: NotRequired[dict[str, Any]]
    createdBy: NotRequired[str]


class _InputApplyPatchCall(TypedDict):
    """Canonical InputApplyPatchCall fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["apply_patch_call"]
    callId: str
    operation: dict[str, Any]
    caller: NotRequired[dict[str, Any]]
    createdBy: NotRequired[str]


class _InputApplyPatchCallOutput(TypedDict):
    """Canonical InputApplyPatchCallOutput fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    type: Literal["apply_patch_call_output"]
    callId: str
    output: NotRequired[str | None]
    caller: NotRequired[dict[str, Any]]
    createdBy: NotRequired[str]


class _InputToolSearchCall(TypedDict):
    """Canonical InputToolSearchCall fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["tool_search_call"]
    callId: str | None
    execution: str
    arguments: Any
    createdBy: NotRequired[str]


class _Function(TypedDict):
    """Canonical Function fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    type: Literal["function"]
    name: str
    description: NotRequired[str | None]
    parameters: NotRequired[dict[str, Any] | None]
    strict: NotRequired[bool | None]
    outputSchema: NotRequired[dict[str, Any] | None]
    allowedCallers: NotRequired[list[Literal["direct", "programmatic"]] | None]
    deferLoading: NotRequired[bool | None]
    promptCacheBreakpoint: NotRequired[_PromptCacheBreakpoint]


class _Custom(TypedDict):
    """Canonical Custom fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    type: Literal["custom"]
    name: str
    description: NotRequired[str | None]
    format: NotRequired[dict[str, Any] | None]
    promptCacheBreakpoint: NotRequired[_PromptCacheBreakpoint]


class _InputToolSearchOutputToolsItem(TypedDict):
    """Canonical InputToolSearchOutputToolsItem fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    type: Literal["web_search", "web_search_preview"]
    searchContextSize: NotRequired[Literal["low", "medium", "high"]]
    userLocation: NotRequired[dict[str, Any] | None]
    filters: NotRequired[dict[str, Any] | None]


class _FileSearch(TypedDict):
    """Canonical FileSearch fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    type: Literal["file_search"]
    vectorStoreIds: list[str]
    maxNumResults: NotRequired[float]
    rankingOptions: NotRequired[dict[str, Any]]
    filters: NotRequired[dict[str, Any] | None]


class _InputToolSearchOutputToolsItem2(TypedDict):
    """Canonical InputToolSearchOutputToolsItem fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    type: Literal["computer", "computer_use_preview"]
    displayWidth: float
    displayHeight: float
    environment: str


class _Auto(TypedDict):
    """Canonical Auto fields; wire spellings are preserved."""

    type: Literal["auto"]
    fileIds: NotRequired[list[str]]


class _CodeInterpreter(TypedDict):
    """Canonical CodeInterpreter fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    type: Literal["code_interpreter"]
    container: str | _Auto


class _ImageGeneration(TypedDict):
    """Canonical ImageGeneration fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    type: Literal["image_generation"]
    model: NotRequired[str]
    quality: NotRequired[str]
    size: NotRequired[str]
    outputFormat: NotRequired[str]
    outputCompression: NotRequired[float]
    background: NotRequired[str]
    inputFidelity: NotRequired[str]
    moderation: NotRequired[str]


class _Mcp(TypedDict):
    """Canonical Mcp fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    type: Literal["mcp"]
    serverLabel: str
    serverUrl: NotRequired[str]
    connectorId: NotRequired[str]
    authorization: NotRequired[SensitiveReference]
    headers: NotRequired[dict[str, SensitiveReference]]
    allowedTools: NotRequired[list[str] | dict[str, Any]]
    requireApproval: NotRequired[str | dict[str, Any]]


class _LocalShell(TypedDict):
    """Canonical LocalShell fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    type: Literal["local_shell"]


class _InputToolSearchOutputToolsItem3(TypedDict):
    """Canonical InputToolSearchOutputToolsItem fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    type: Literal[
        "function_shell", "apply_patch", "programmatic", "namespace", "tool_search", "deferred"
    ]
    config: dict[str, Any]


class _InputToolSearchOutput(TypedDict):
    """Canonical InputToolSearchOutput fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    type: Literal["tool_search_output"]
    callId: str | None
    execution: str
    tools: list[
        _Function
        | _Custom
        | _InputToolSearchOutputToolsItem
        | _FileSearch
        | _InputToolSearchOutputToolsItem2
        | _CodeInterpreter
        | _ImageGeneration
        | _Mcp
        | _LocalShell
        | _InputToolSearchOutputToolsItem3
    ]
    createdBy: NotRequired[str]
    assistantMessageId: NotRequired[str]


class _InputProgram(TypedDict):
    """Canonical InputProgram fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["program"]
    callId: str
    code: str
    fingerprint: str


class _InputProgramOutput(TypedDict):
    """Canonical InputProgramOutput fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    type: Literal["program_output"]
    callId: str
    result: str


class _InputAdditionalTools(TypedDict):
    """Canonical InputAdditionalTools fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    type: Literal["additional_tools"]
    role: Literal["user", "system", "developer"]
    tools: list[
        _Function
        | _Custom
        | _InputToolSearchOutputToolsItem
        | _FileSearch
        | _InputToolSearchOutputToolsItem2
        | _CodeInterpreter
        | _ImageGeneration
        | _Mcp
        | _LocalShell
        | _InputToolSearchOutputToolsItem3
    ]


class _InputAdditionalToolsAssistant(TypedDict):
    """Canonical InputAdditionalToolsAssistant fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[Literal["in_progress", "completed", "incomplete", "failed"]]
    assistantMessageId: str
    type: Literal["additional_tools"]
    role: Literal["assistant"]
    tools: list[
        _Function
        | _Custom
        | _InputToolSearchOutputToolsItem
        | _FileSearch
        | _InputToolSearchOutputToolsItem2
        | _CodeInterpreter
        | _ImageGeneration
        | _Mcp
        | _LocalShell
        | _InputToolSearchOutputToolsItem3
    ]


class _InputCompaction(TypedDict):
    """Canonical InputCompaction fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[Literal["in_progress", "completed", "incomplete", "failed"]]
    assistantMessageId: str
    type: Literal["compaction"]
    encryptedContent: str
    createdBy: NotRequired[str]


class _InputContextCompaction(TypedDict):
    """Canonical InputContextCompaction fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[Literal["in_progress", "completed", "incomplete", "failed"]]
    assistantMessageId: str
    type: Literal["context_compaction"]
    encryptedContent: NotRequired[str]


class _InputItemReference(TypedDict):
    """Canonical InputItemReference fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    type: Literal["item_reference"]
    id: str


class _InputCompactionTrigger(TypedDict):
    """Canonical InputCompactionTrigger fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    type: Literal["compaction_trigger"]
    payload: dict[str, Any]


class _InputOpaque(TypedDict):
    """Canonical InputOpaque fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: NotRequired[str]
    idSource: NotRequired[Literal["provider", "router"]]
    type: Literal["opaque"]
    dialect: str
    nativeType: str
    data: dict[str, Any]
    assistantMessageId: NotRequired[str]


class _OutputMessageAssistant(TypedDict):
    """Canonical OutputMessageAssistant fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[Literal["in_progress", "completed", "incomplete", "failed"]]
    assistantMessageId: str
    type: Literal["message"]
    role: Literal["assistant"]
    content: str | list[_OutputText | _Refusal | _ReasoningText | _OutputAudio | _OutputMedia]
    phase: NotRequired[Literal["commentary", "final_answer"] | None]
    name: NotRequired[str]


class _OutputReasoning(TypedDict):
    """Canonical OutputReasoning fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[Literal["in_progress", "completed", "incomplete", "failed"]]
    assistantMessageId: str
    providerState: NotRequired[
        list[
            _OpenaiReasoning
            | _XaiReasoning
            | _AnthropicThinking
            | _MinimaxThinking
            | _AnthropicRedactedThinking
            | _BedrockReasoning
            | _BedrockRedactedReasoning
        ]
    ]
    type: Literal["reasoning"]
    content: list[_ReasoningText]
    summary: list[_SummaryText]
    encryptedContent: NotRequired[str | None]


class _OutputFunctionCall(TypedDict):
    """Canonical OutputFunctionCall fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[Literal["in_progress", "completed", "incomplete", "failed"]]
    assistantMessageId: str
    providerState: NotRequired[list[_GoogleThoughtSignature]]
    type: Literal["function_call"]
    callId: str
    callIdSource: Literal["provider", "router"]
    name: str
    arguments: str
    argumentsMalformed: NotRequired[bool]
    namespace: NotRequired[str]
    caller: NotRequired[dict[str, Any]]
    promptCacheBreakpoint: NotRequired[_PromptCacheBreakpoint]


class _OutputFunctionCallOutput(TypedDict):
    """Canonical OutputFunctionCallOutput fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[Literal["in_progress", "completed", "incomplete", "failed"]]
    type: Literal["function_call_output"]
    callId: str
    output: str | list[_InputText | _InputImage | _InputFile | _InputAudio | _InputVideo]
    isError: NotRequired[bool | None]
    name: NotRequired[str]
    namespace: NotRequired[str]
    caller: NotRequired[dict[str, Any]]
    createdBy: NotRequired[str]
    promptCacheBreakpoint: NotRequired[_PromptCacheBreakpoint]


class _OutputCustomToolCall(TypedDict):
    """Canonical OutputCustomToolCall fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[Literal["in_progress", "completed", "incomplete", "failed"]]
    assistantMessageId: str
    type: Literal["custom_tool_call"]
    callId: str
    callIdSource: Literal["provider", "router"]
    name: str
    input: str
    namespace: NotRequired[str]
    caller: NotRequired[dict[str, Any]]
    promptCacheBreakpoint: NotRequired[_PromptCacheBreakpoint]


class _OutputCustomToolCallOutput(TypedDict):
    """Canonical OutputCustomToolCallOutput fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[Literal["in_progress", "completed", "incomplete", "failed"]]
    type: Literal["custom_tool_call_output"]
    callId: str
    output: str | list[_InputText | _InputImage | _InputFile | _InputAudio | _InputVideo]
    name: NotRequired[str]
    caller: NotRequired[dict[str, Any]]
    createdBy: NotRequired[str]
    promptCacheBreakpoint: NotRequired[_PromptCacheBreakpoint]


class _OutputFileSearchCall(TypedDict):
    """Canonical OutputFileSearchCall fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["file_search_call"]
    queries: list[str]
    results: NotRequired[list[dict[str, Any]] | None]


class _OutputWebSearchCall(TypedDict):
    """Canonical OutputWebSearchCall fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["web_search_call"]
    action: dict[str, Any]


class _OutputComputerCall(TypedDict):
    """Canonical OutputComputerCall fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["computer_call"]
    callId: str
    action: NotRequired[dict[str, Any]]
    actions: NotRequired[list[dict[str, Any]]]
    pendingSafetyChecks: list[dict[str, Any]]


class _OutputComputerCallOutput(TypedDict):
    """Canonical OutputComputerCallOutput fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    type: Literal["computer_call_output"]
    callId: str
    output: _InputComputerCallOutputOutput
    acknowledgedSafetyChecks: NotRequired[list[dict[str, Any]]]
    createdBy: NotRequired[str]


class _OutputCodeInterpreterCall(TypedDict):
    """Canonical OutputCodeInterpreterCall fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["code_interpreter_call"]
    containerId: str
    code: NotRequired[str | None]
    outputs: NotRequired[list[dict[str, Any]] | None]


class _OutputImageGenerationCall(TypedDict):
    """Canonical OutputImageGenerationCall fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["image_generation_call"]
    result: NotRequired[str | None]


class _OutputMcpCall(TypedDict):
    """Canonical OutputMcpCall fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["mcp_call"]
    serverLabel: str
    name: str
    arguments: str
    output: NotRequired[str | None]
    error: NotRequired[str | None]
    approvalRequestId: NotRequired[str | None]


class _OutputMcpListTools(TypedDict):
    """Canonical OutputMcpListTools fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["mcp_list_tools"]
    serverLabel: str
    tools: list[dict[str, Any]]
    error: NotRequired[str | None]


class _OutputMcpApprovalRequest(TypedDict):
    """Canonical OutputMcpApprovalRequest fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["mcp_approval_request"]
    serverLabel: str
    name: str
    arguments: str


class _OutputMcpApprovalResponse(TypedDict):
    """Canonical OutputMcpApprovalResponse fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    type: Literal["mcp_approval_response"]
    approvalRequestId: str
    approve: bool
    reason: NotRequired[str | None]


class _OutputLocalShellCall(TypedDict):
    """Canonical OutputLocalShellCall fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["local_shell_call"]
    callId: str
    action: dict[str, Any]


class _OutputLocalShellCallOutput(TypedDict):
    """Canonical OutputLocalShellCallOutput fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    type: Literal["local_shell_call_output"]
    callId: str
    output: str


class _OutputShellCall(TypedDict):
    """Canonical OutputShellCall fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["shell_call"]
    callId: str
    action: dict[str, Any]
    environment: Any
    caller: NotRequired[dict[str, Any]]
    createdBy: NotRequired[str]


class _OutputShellCallOutput(TypedDict):
    """Canonical OutputShellCallOutput fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    type: Literal["shell_call_output"]
    callId: str
    output: list[dict[str, Any]]
    maxOutputLength: float | None
    caller: NotRequired[dict[str, Any]]
    createdBy: NotRequired[str]


class _OutputApplyPatchCall(TypedDict):
    """Canonical OutputApplyPatchCall fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["apply_patch_call"]
    callId: str
    operation: dict[str, Any]
    caller: NotRequired[dict[str, Any]]
    createdBy: NotRequired[str]


class _OutputApplyPatchCallOutput(TypedDict):
    """Canonical OutputApplyPatchCallOutput fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    type: Literal["apply_patch_call_output"]
    callId: str
    output: NotRequired[str | None]
    caller: NotRequired[dict[str, Any]]
    createdBy: NotRequired[str]


class _OutputToolSearchCall(TypedDict):
    """Canonical OutputToolSearchCall fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["tool_search_call"]
    callId: str | None
    execution: str
    arguments: Any
    createdBy: NotRequired[str]


class _OutputToolSearchOutput(TypedDict):
    """Canonical OutputToolSearchOutput fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    type: Literal["tool_search_output"]
    callId: str | None
    execution: str
    tools: list[
        _Function
        | _Custom
        | _InputToolSearchOutputToolsItem
        | _FileSearch
        | _InputToolSearchOutputToolsItem2
        | _CodeInterpreter
        | _ImageGeneration
        | _Mcp
        | _LocalShell
        | _InputToolSearchOutputToolsItem3
    ]
    createdBy: NotRequired[str]
    assistantMessageId: NotRequired[str]


class _OutputProgram(TypedDict):
    """Canonical OutputProgram fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    assistantMessageId: str
    type: Literal["program"]
    callId: str
    code: str
    fingerprint: str


class _OutputProgramOutput(TypedDict):
    """Canonical OutputProgramOutput fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[
        Literal[
            "in_progress",
            "searching",
            "interpreting",
            "generating",
            "completed",
            "incomplete",
            "failed",
        ]
    ]
    type: Literal["program_output"]
    callId: str
    result: str


class _OutputAdditionalTools(TypedDict):
    """Canonical OutputAdditionalTools fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    type: Literal["additional_tools"]
    role: Literal["user", "system", "developer"]
    tools: list[
        _Function
        | _Custom
        | _InputToolSearchOutputToolsItem
        | _FileSearch
        | _InputToolSearchOutputToolsItem2
        | _CodeInterpreter
        | _ImageGeneration
        | _Mcp
        | _LocalShell
        | _InputToolSearchOutputToolsItem3
    ]


class _OutputAdditionalToolsAssistant(TypedDict):
    """Canonical OutputAdditionalToolsAssistant fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[Literal["in_progress", "completed", "incomplete", "failed"]]
    assistantMessageId: str
    type: Literal["additional_tools"]
    role: Literal["assistant"]
    tools: list[
        _Function
        | _Custom
        | _InputToolSearchOutputToolsItem
        | _FileSearch
        | _InputToolSearchOutputToolsItem2
        | _CodeInterpreter
        | _ImageGeneration
        | _Mcp
        | _LocalShell
        | _InputToolSearchOutputToolsItem3
    ]


class _OutputCompaction(TypedDict):
    """Canonical OutputCompaction fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[Literal["in_progress", "completed", "incomplete", "failed"]]
    assistantMessageId: str
    type: Literal["compaction"]
    encryptedContent: str
    createdBy: NotRequired[str]


class _OutputContextCompaction(TypedDict):
    """Canonical OutputContextCompaction fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    status: NotRequired[Literal["in_progress", "completed", "incomplete", "failed"]]
    assistantMessageId: str
    type: Literal["context_compaction"]
    encryptedContent: NotRequired[str]


class _OutputOpaque(TypedDict):
    """Canonical OutputOpaque fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    idSource: NotRequired[Literal["provider", "router"]]
    type: Literal["opaque"]
    dialect: str
    nativeType: str
    data: dict[str, Any]
    assistantMessageId: NotRequired[str]


class _ResponseCoordinate(TypedDict):
    """Canonical ResponseCoordinate fields; wire spellings are preserved."""

    responseIndex: int
    inputIndex: int
    candidateIndex: int


class _TokenIds(TypedDict):
    """Canonical TokenIds fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    type: Literal["token_ids"]
    tokenIds: list[int]


class _PromptBatch(TypedDict):
    """Canonical PromptBatch fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    type: Literal["prompt_batch"]
    prompts: list[str | _TokenIds]


class _AllowedToolsToolsItem(TypedDict):
    """Canonical AllowedToolsToolsItem fields; wire spellings are preserved."""

    type: Literal["function", "custom"]
    name: str


class _Mcp2(TypedDict):
    """Canonical Mcp fields; wire spellings are preserved."""

    type: Literal["mcp"]
    serverLabel: str
    name: NotRequired[str]


class _AllowedToolsToolsItem2(TypedDict):
    """Canonical AllowedToolsToolsItem fields; wire spellings are preserved."""

    type: Literal[
        "file_search",
        "web_search",
        "web_search_preview",
        "computer",
        "computer_use_preview",
        "code_interpreter",
        "image_generation",
        "local_shell",
        "function_shell",
        "apply_patch",
        "programmatic",
        "namespace",
        "tool_search",
        "deferred",
    ]


class _AllowedTools(TypedDict):
    """Canonical AllowedTools fields; wire spellings are preserved."""

    type: Literal["allowed_tools"]
    mode: Literal["auto", "required"]
    tools: list[_AllowedToolsToolsItem | _Mcp2 | _AllowedToolsToolsItem2]


class _Text(TypedDict):
    """Canonical Text fields; wire spellings are preserved."""

    type: Literal["text"]


class _JsonObject(TypedDict):
    """Canonical JsonObject fields; wire spellings are preserved."""

    type: Literal["json_object"]


class _JsonSchema(TypedDict):
    """Canonical JsonSchema fields; wire spellings are preserved."""

    type: Literal["json_schema"]
    name: str
    description: NotRequired[str]
    schema: dict[str, Any]
    strict: NotRequired[bool | None]


class _Grammar(TypedDict):
    """Canonical Grammar fields; wire spellings are preserved."""

    type: Literal["grammar"]
    name: NotRequired[str]
    syntax: Literal["lark", "regex"]
    definition: str


class _Python(TypedDict):
    """Canonical Python fields; wire spellings are preserved."""

    type: Literal["python"]


class _ResponseText(TypedDict):
    """Canonical ResponseText fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    format: NotRequired[_Text | _JsonObject | _JsonSchema | _Grammar | _Python | None]
    verbosity: NotRequired[Literal["low", "medium", "high"] | None]


class _ResponseReasoning(TypedDict):
    """Canonical ResponseReasoning fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    mode: NotRequired[str | None]
    effort: NotRequired[
        Literal["none", "minimal", "low", "medium", "high", "xhigh", "max"] | float | None
    ]
    summary: NotRequired[Literal["auto", "concise", "detailed"] | None]
    context: NotRequired[Literal["auto", "current_turn", "all_turns"] | None]
    budgetTokens: NotRequired[float | None]
    display: NotRequired[Literal["summarized", "omitted"] | None]
    includeThoughts: NotRequired[bool]


class _ResponsePromptCache(TypedDict):
    """Canonical ResponsePromptCache fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    key: NotRequired[str | None]
    retention: NotRequired[str | None]
    mode: NotRequired[str | None]
    ttl: NotRequired[str | None]


class _ResponseLogprobs(TypedDict):
    """Canonical ResponseLogprobs fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    enabled: bool
    topLogprobs: NotRequired[float | None]


class _ResponseAudio(TypedDict):
    """Canonical ResponseAudio fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    format: str
    voice: str


class _ResponseStreamOptions(TypedDict):
    """Canonical ResponseStreamOptions fields; wire spellings are preserved."""

    includeObfuscation: NotRequired[bool]
    includeUsage: NotRequired[bool]


class _ResponseConversation(TypedDict):
    """Canonical ResponseConversation fields; wire spellings are preserved."""

    id: str


class _New(TypedDict):
    """Canonical New fields; wire spellings are preserved."""

    type: Literal["new"]


class _ResponsePrompt(TypedDict):
    """Canonical ResponsePrompt fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    id: str
    version: NotRequired[str | None]
    variables: NotRequired[dict[str, Any] | None]


class _ResponseOpenaiOptions(TypedDict):
    """Canonical ResponseOpenaiOptions fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    prediction: NotRequired[dict[str, Any] | None]
    moderation: NotRequired[dict[str, Any] | None]
    safetyIdentifier: NotRequired[str | None]


class _ResponseGoogleOptions(TypedDict):
    """Canonical ResponseGoogleOptions fields; wire spellings are preserved."""

    extensions: NotRequired[dict[str, dict[str, Any]]]
    safetySettings: NotRequired[list[dict[str, Any]] | None]
    cachedContent: NotRequired[str | None]


InputItem: TypeAlias = (
    _InputMessage
    | _InputMessageAssistant
    | _InputReasoning
    | _InputFunctionCall
    | _InputFunctionCallOutput
    | _InputCustomToolCall
    | _InputCustomToolCallOutput
    | _InputFileSearchCall
    | _InputWebSearchCall
    | _InputComputerCall
    | _InputComputerCallOutput
    | _InputCodeInterpreterCall
    | _InputImageGenerationCall
    | _InputMcpCall
    | _InputMcpListTools
    | _InputMcpApprovalRequest
    | _InputMcpApprovalResponse
    | _InputLocalShellCall
    | _InputLocalShellCallOutput
    | _InputShellCall
    | _InputShellCallOutput
    | _InputApplyPatchCall
    | _InputApplyPatchCallOutput
    | _InputToolSearchCall
    | _InputToolSearchOutput
    | _InputProgram
    | _InputProgramOutput
    | _InputAdditionalTools
    | _InputAdditionalToolsAssistant
    | _InputCompaction
    | _InputContextCompaction
    | _InputItemReference
    | _InputCompactionTrigger
    | _InputOpaque
)

OutputItem: TypeAlias = (
    _OutputMessageAssistant
    | _OutputReasoning
    | _OutputFunctionCall
    | _OutputFunctionCallOutput
    | _OutputCustomToolCall
    | _OutputCustomToolCallOutput
    | _OutputFileSearchCall
    | _OutputWebSearchCall
    | _OutputComputerCall
    | _OutputComputerCallOutput
    | _OutputCodeInterpreterCall
    | _OutputImageGenerationCall
    | _OutputMcpCall
    | _OutputMcpListTools
    | _OutputMcpApprovalRequest
    | _OutputMcpApprovalResponse
    | _OutputLocalShellCall
    | _OutputLocalShellCallOutput
    | _OutputShellCall
    | _OutputShellCallOutput
    | _OutputApplyPatchCall
    | _OutputApplyPatchCallOutput
    | _OutputToolSearchCall
    | _OutputToolSearchOutput
    | _OutputProgram
    | _OutputProgramOutput
    | _OutputAdditionalTools
    | _OutputAdditionalToolsAssistant
    | _OutputCompaction
    | _OutputContextCompaction
    | _OutputOpaque
)

ProviderReplayState: TypeAlias = (
    _OpenaiReasoning
    | _XaiReasoning
    | _OpenaiAudio
    | _AnthropicThinking
    | _MinimaxThinking
    | _AnthropicRedactedThinking
    | _BedrockReasoning
    | _BedrockRedactedReasoning
    | _GoogleThoughtSignature
)

ResponseCoordinate: TypeAlias = _ResponseCoordinate

ResponseInputObject: TypeAlias = _TokenIds | _PromptBatch

ResponseTool: TypeAlias = (
    _Function
    | _Custom
    | _InputToolSearchOutputToolsItem
    | _FileSearch
    | _InputToolSearchOutputToolsItem2
    | _CodeInterpreter
    | _ImageGeneration
    | _Mcp
    | _LocalShell
    | _InputToolSearchOutputToolsItem3
)

ResponseToolChoice: TypeAlias = (
    Literal["none", "auto", "required"]
    | _AllowedTools
    | _AllowedToolsToolsItem
    | _Mcp2
    | _AllowedToolsToolsItem2
    | None
)

ResponseText: TypeAlias = _ResponseText | None

ResponseReasoning: TypeAlias = _ResponseReasoning | None

ResponsePromptCache: TypeAlias = _ResponsePromptCache | None

ResponseLogprobs: TypeAlias = _ResponseLogprobs | None

ResponseAudio: TypeAlias = _ResponseAudio | None

ResponseStreamOptions: TypeAlias = _ResponseStreamOptions | None

ResponseConversation: TypeAlias = str | _ResponseConversation | _New | None

ResponsePrompt: TypeAlias = _ResponsePrompt | None

ResponseOpenaiOptions: TypeAlias = _ResponseOpenaiOptions

ResponseGoogleOptions: TypeAlias = _ResponseGoogleOptions
