"""Generated attribute-access wire results. Do not edit by hand."""

from __future__ import annotations

# ruff: noqa: UP007
from typing import Any, Literal, TypeAlias, Union, cast

from pydantic import BaseModel, ConfigDict, Field

from tokedex.codecs import _native_wire_views as views
from tokedex.codecs.native_wire import validate_wire


class WireModel(BaseModel):
    """A strict wire value retaining additional native fields."""

    model_config = ConfigDict(
        extra="allow", strict=True, populate_by_name=True, serialize_by_alias=True
    )


class Response(WireModel):
    """Generated native ResponseObject value."""

    id: str
    object: Literal["response"]
    created_at: float
    completed_at: Union[None, int] = None
    model: str
    status: Union[
        Literal["queued"],
        Literal["in_progress"],
        Literal["completed"],
        Literal["incomplete"],
        Literal["failed"],
        Literal["cancelled"],
    ]
    output: list[
        Union[
            ResponseFunctionCall,
            WireResponseObjectOutputItemVariant1,
            WireResponseObjectOutputItemVariant2,
            WireResponseObjectOutputItemVariant3,
            WireResponseObjectOutputItemVariant4,
            WireResponseObjectOutputItemVariant5,
            WireResponseObjectOutputItemVariant6,
            ResponseOutputMessage,
        ]
    ]
    usage: Union[None, ResponseUsage] = None
    error: Union[None, WireResponseObjectErrorVariant1] = None
    incomplete_details: Union[None, WireResponseObjectIncompleteDetailsVariant1] = None
    previous_response_id: Union[None, str] = None
    x_tokedex_fidelity_v1_: Union[WireFidelityDecision, None] = Field(
        default=None, alias="x-tokedex-fidelity-v1"
    )
    tools: Union[
        None,
        list[
            Union[
                WireFunctionTool,
                WireResponseMcpTool,
                WireResponseWebSearchTool,
                WireResponseObjectToolsVariant1ItemVariant3,
            ]
        ],
    ] = None
    tool_choice: Union[
        None,
        Literal["auto"],
        Literal["none"],
        Literal["required"],
        WireResponseObjectToolChoiceVariant4,
        WireResponseObjectToolChoiceVariant5,
        WireResponseObjectToolChoiceVariant6,
        WireResponseObjectToolChoiceVariant7,
    ] = None
    context_management: Union[None, list[WireReadonly2]] = None
    text: Union[None, WireResponseObjectTextVariant1] = None
    audio: Union[None, WireResponseObjectAudioVariant1] = None
    instructions: Union[None, str, list[WireResponseItem]] = None
    store: Union[None, Literal[False], Literal[True]] = None
    conversation: Union[None, str, WireResponseObjectConversationVariant2] = None
    background: Union[None, Literal[False], Literal[True]] = None
    parallel_tool_calls: Union[None, Literal[False], Literal[True]] = None
    max_tool_calls: Union[None, int | float] = None
    temperature: Union[None, float] = None
    top_p: Union[None, float] = None
    max_output_tokens: Union[None, int | float] = None
    reasoning: Union[None, WireReasoning] = None
    include: Union[None, list[str]] = None
    top_logprobs: Union[None, int | float] = None
    metadata: Union[None, WireReadonly5] = None
    service_tier: Union[None, str] = None
    modalities: Union[None, list[Union[Literal["text"], Literal["audio"]]]] = None
    seed: Union[None, int | float] = None
    truncation: Union[None, Literal["auto"], Literal["disabled"]] = None
    prompt_cache_key: Union[None, str] = None
    prompt_cache_retention: Union[None, str] = None
    prompt_cache_options: Union[WireResponseObjectPromptCacheOptions, None] = None
    user: Union[None, str] = None
    safety_identifier: Union[None, str] = None
    prompt: Union[None, WireResponseObjectPromptVariant1] = None
    moderation: Union[None, WireReadonly2] = None

    @property
    def output_text(self) -> str:
        """Join native output text parts in their original order."""
        return "".join(
            cast(str, getattr(part, "text"))
            for item in self.output
            if getattr(item, "type", None) == "message"
            for part in getattr(item, "content", ())
            if getattr(part, "type", None) == "output_text"
        )


class ResponseFunctionCall(WireModel):
    """Generated native ResponseFunctionCall value."""

    type: Literal["function_call"]
    id: str
    call_id: str
    name: str
    arguments: str
    status: Union[str, None] = None
    namespace: Union[str, None] = None
    caller: Union[None, WireReadonly2] = None
    extra_content: Union[WireResponseFunctionCallExtraContent, None] = None


WireReadonly2: TypeAlias = dict[str, Any]


class WireResponseFunctionCallExtraContent(WireModel):
    """Generated native ResponseFunctionCallExtraContent value."""

    google: WireResponseFunctionCallExtraContentGoogle


class WireResponseFunctionCallExtraContentGoogle(WireModel):
    """Generated native ResponseFunctionCallExtraContentGoogle value."""

    thought_signature: str


class WireResponseObjectOutputItemVariant1(WireModel):
    """Generated native ResponseObjectOutputItemVariant1 value."""

    type: Literal["function_call_output"]
    id: str
    call_id: str
    output: Union[str, list[WireResponsePart]]
    caller: Union[None, WireReadonly2] = None
    status: Union[str, None] = None


WireResponsePart: TypeAlias = Union[
    "WireResponsePartVariant0",
    "WireResponsePartVariant1",
    "WireResponsePartVariant2",
    "WireResponsePartVariant3",
    "WireResponsePartVariant4",
    "WireResponsePartVariant5",
    "WireResponsePartVariant6",
    "WireResponsePartVariant7",
]


class WireResponsePartVariant0(WireModel):
    """Generated native ResponsePartVariant0 value."""

    type: Literal["input_text"]
    text: str
    prompt_cache_breakpoint: Union[WireResponsePartVariant0PromptCacheBreakpoint, None] = None


class WireResponsePartVariant0PromptCacheBreakpoint(WireModel):
    """Generated native ResponsePartVariant0PromptCacheBreakpoint value."""

    mode: Literal["explicit"]


class WireResponsePartVariant1(WireModel):
    """Generated native ResponsePartVariant1 value."""

    type: Literal["input_image"]
    image_url: Union[str, None] = None
    file_id: Union[str, None] = None
    media_type: Union[str, None] = None
    detail: Union[None, Literal["low"], Literal["high"], Literal["auto"], Literal["original"]] = (
        None
    )
    prompt_cache_breakpoint: Union[WireResponsePartVariant1PromptCacheBreakpoint, None] = None


class WireResponsePartVariant1PromptCacheBreakpoint(WireModel):
    """Generated native ResponsePartVariant1PromptCacheBreakpoint value."""

    mode: Literal["explicit"]


class WireResponsePartVariant2(WireModel):
    """Generated native ResponsePartVariant2 value."""

    type: Literal["input_file"]
    file_id: Union[str, None] = None
    file_data: Union[str, None] = None
    file_url: Union[str, None] = None
    filename: Union[None, str] = None
    media_type: Union[str, None] = None
    detail: Union[None, Literal["low"], Literal["high"], Literal["auto"]] = None


class WireResponsePartVariant3(WireModel):
    """Generated native ResponsePartVariant3 value."""

    type: Literal["input_audio"]
    input_audio: WireResponsePartVariant3InputAudio


class WireResponsePartVariant3InputAudio(WireModel):
    """Generated native ResponsePartVariant3InputAudio value."""

    data: str
    format: str


class WireResponsePartVariant4(WireModel):
    """Generated native ResponsePartVariant4 value."""

    type: Literal["output_text"]
    text: str
    annotations: Union[list[WireReadonly2], None] = None
    logprobs: Union[list[WireReadonly2], None] = None


class WireResponsePartVariant5(WireModel):
    """Generated native ResponsePartVariant5 value."""

    type: Literal["refusal"]
    refusal: str


class WireResponsePartVariant6(WireModel):
    """Generated native ResponsePartVariant6 value."""

    type: Literal["reasoning_text"]
    text: str


class WireResponsePartVariant7(WireModel):
    """Generated native ResponsePartVariant7 value."""

    type: Literal["output_audio"]
    id: Union[str, None] = None
    data: Union[str, None] = None
    transcript: Union[str, None] = None
    expires_at: Union[int, None] = None
    format: Union[str, None] = None


class WireResponseObjectOutputItemVariant2(WireModel):
    """Generated native ResponseObjectOutputItemVariant2 value."""

    type: Literal["reasoning"]
    id: str
    summary: Union[list[WireResponseObjectOutputItemVariant2SummaryItem], None] = None
    content: Union[list[WireResponseObjectOutputItemVariant2ContentItem], None] = None
    encrypted_content: Union[None, str] = None
    status: Union[str, None] = None


class WireResponseObjectOutputItemVariant2SummaryItem(WireModel):
    """Generated native ResponseObjectOutputItemVariant2SummaryItem value."""

    type: Literal["summary_text"]
    text: str


class WireResponseObjectOutputItemVariant2ContentItem(WireModel):
    """Generated native ResponseObjectOutputItemVariant2ContentItem value."""

    type: Literal["reasoning_text"]
    text: str


class WireResponseObjectOutputItemVariant3(WireModel):
    """Generated native ResponseObjectOutputItemVariant3 value."""

    type: Literal["item_reference"]
    id: str


class WireResponseObjectOutputItemVariant4(WireModel):
    """Generated native ResponseObjectOutputItemVariant4 value."""

    type: Literal["custom_tool_call"]
    id: str
    call_id: str
    name: str
    input: str
    namespace: Union[str, None] = None
    caller: Union[None, WireReadonly2] = None
    status: Union[str, None] = None


class WireResponseObjectOutputItemVariant5(WireModel):
    """Generated native ResponseObjectOutputItemVariant5 value."""

    type: Literal["custom_tool_call_output"]
    id: str
    call_id: str
    output: Union[str, list[WireResponsePart]]
    caller: Union[None, WireReadonly2] = None
    status: Union[str, None] = None


class WireResponseObjectOutputItemVariant6(WireModel):
    """Generated native ResponseObjectOutputItemVariant6 value."""

    type: WireHostedItemType
    id: str


WireHostedItemType: TypeAlias = Union[
    Literal["file_search_call"],
    Literal["web_search_call"],
    Literal["computer_call"],
    Literal["computer_call_output"],
    Literal["code_interpreter_call"],
    Literal["image_generation_call"],
    Literal["mcp_call"],
    Literal["mcp_list_tools"],
    Literal["mcp_approval_request"],
    Literal["mcp_approval_response"],
    Literal["local_shell_call"],
    Literal["local_shell_call_output"],
    Literal["shell_call"],
    Literal["shell_call_output"],
    Literal["apply_patch_call"],
    Literal["apply_patch_call_output"],
    Literal["tool_search_call"],
    Literal["tool_search_output"],
    Literal["program"],
    Literal["program_output"],
    Literal["compaction"],
    Literal["context_compaction"],
    Literal["compaction_trigger"],
    Literal["additional_tools"],
]


class ResponseOutputMessage(WireModel):
    """Generated native ResponseOutputMessage value."""

    type: Literal["message"]
    id: str
    role: Literal["assistant"]
    content: list[
        Union[
            ResponseOutputText,
            WireResponseOutputMessageContentItemVariant1,
            WireResponseOutputMessageContentItemVariant2,
            WireResponseOutputMessageContentItemVariant3,
        ]
    ]
    status: Union[Literal["in_progress"], Literal["completed"], Literal["incomplete"]]
    phase: Union[Union[Literal["commentary"], Literal["final_answer"]], None] = None


class ResponseOutputText(WireModel):
    """Generated native ResponseOutputText value."""

    type: Literal["output_text"]
    text: str
    annotations: Union[list[WireReadonly2], None] = None
    logprobs: Union[list[WireReadonly2], None] = None


class WireResponseOutputMessageContentItemVariant1(WireModel):
    """Generated native ResponseOutputMessageContentItemVariant1 value."""

    type: Literal["refusal"]
    refusal: str


class WireResponseOutputMessageContentItemVariant2(WireModel):
    """Generated native ResponseOutputMessageContentItemVariant2 value."""

    type: Literal["reasoning_text"]
    text: str


class WireResponseOutputMessageContentItemVariant3(WireModel):
    """Generated native ResponseOutputMessageContentItemVariant3 value."""

    type: Literal["output_audio"]
    id: Union[str, None] = None
    data: Union[str, None] = None
    transcript: Union[str, None] = None
    expires_at: Union[int, None] = None
    format: Union[str, None] = None


class ResponseUsage(WireModel):
    """Generated native ResponseUsage value."""

    input_tokens: int
    output_tokens: int
    total_tokens: int
    input_tokens_details: Union[WireResponseUsageInputTokensDetails, None] = None
    output_tokens_details: Union[WireResponseUsageOutputTokensDetails, None] = None


class WireResponseUsageInputTokensDetails(WireModel):
    """Generated native ResponseUsageInputTokensDetails value."""

    cached_tokens: Union[int, None] = None
    cache_write_tokens: Union[int, None] = None
    audio_tokens: Union[int, None] = None
    image_tokens: Union[int, None] = None
    cache_write_tokens_details: Union[WireReadonly3, None] = None


WireReadonly3: TypeAlias = dict[str, float]


class WireResponseUsageOutputTokensDetails(WireModel):
    """Generated native ResponseUsageOutputTokensDetails value."""

    reasoning_tokens: Union[int, None] = None
    audio_tokens: Union[int, None] = None
    image_tokens: Union[int, None] = None


class WireResponseObjectErrorVariant1(WireModel):
    """Generated native ResponseObjectErrorVariant1 value."""

    code: str
    message: str
    param: Union[None, str] = None


class WireResponseObjectIncompleteDetailsVariant1(WireModel):
    """Generated native ResponseObjectIncompleteDetailsVariant1 value."""

    reason: str


class WireFidelityDecision(WireModel):
    """Generated native FidelityDecision value."""

    policy: WireFidelityPolicy
    providerProfileId: str
    fidelity: Union[Literal["native"], Literal["lossless_transform"], Literal["lossy_transform"]]
    degradations: list[WireFidelityDegradation]
    issues: Union[list[WireFidelityIssue], None] = None


WireFidelityPolicy: TypeAlias = Union[Literal["strict"], Literal["best_effort"]]


class WireFidelityDegradation(WireModel):
    """Generated native FidelityDegradation value."""

    code: str
    path: str
    relatedPaths: Union[list[str], None] = None
    feature: str
    action: WireFidelityDegradationAction
    source: str
    target: Union[str, None] = None
    reasoning: Union[WireFidelityDegradationReasoning, None] = None
    reason: str
    providerProfileId: Union[str, None] = None


WireFidelityDegradationAction: TypeAlias = Union[
    Literal["approximate"],
    Literal["omit"],
    Literal["provider_default"],
    Literal["forward_unhonoured"],
    Literal["serialize"],
]


class WireFidelityDegradationReasoning(WireModel):
    """Generated native FidelityDegradationReasoning value."""

    requested: WireFidelityReasoningSettings
    effective: WireFidelityReasoningSettings


class WireFidelityReasoningSettings(WireModel):
    """Generated native FidelityReasoningSettings value."""

    mode: Union[
        Union[
            Literal["disabled"],
            Literal["adaptive"],
            Literal["standard"],
            Literal["manual"],
            Literal["pro"],
        ],
        None,
    ] = None
    effort: Union[WireReasoningEffort, None] = None
    budgetTokens: Union[float, None] = None
    summary: Union[Union[Literal["auto"], Literal["concise"], Literal["detailed"]], None] = None
    display: Union[Union[Literal["summarized"], Literal["omitted"]], None] = None


WireReasoningEffort: TypeAlias = Union[
    float,
    Literal["low"],
    Literal["medium"],
    Literal["high"],
    Literal["none"],
    Literal["minimal"],
    Literal["xhigh"],
    Literal["max"],
]


class WireFidelityIssue(WireModel):
    """Generated native FidelityIssue value."""

    code: Union[str, None] = None
    path: str
    relatedPaths: Union[list[str], None] = None
    feature: str
    fidelity: WireFidelity
    reason: Union[str, None] = None
    providerProfileId: Union[str, None] = None


WireFidelity: TypeAlias = Union[
    Literal["native"],
    Literal["lossless_transform"],
    Literal["lossy_transform"],
    Literal["unsupported"],
]


class WireFunctionTool(WireModel):
    """Generated native FunctionTool value."""

    type: Literal["function"]
    name: str
    description: Union[None, str] = None
    parameters: Union[None, WireReadonly] = None
    strict: Union[None, Literal[False], Literal[True]] = None
    output_schema: Union[None, WireReadonly] = None
    allowed_callers: Union[None, list[str]] = None
    defer_loading: Union[None, Literal[False], Literal[True]] = None


WireReadonly: TypeAlias = dict[str, Any]


class WireResponseMcpTool(WireModel):
    """Generated native ResponseMcpTool value."""

    type: Literal["mcp"]
    server_label: str
    server_url: Union[str, None] = None
    connector_id: Union[str, None] = None
    authorization: Union[str, None] = None
    headers: Union[WireReadonly5, None] = None


WireReadonly5: TypeAlias = dict[str, str]


class WireResponseWebSearchTool(WireModel):
    """Generated native ResponseWebSearchTool value."""

    type: Literal["web_search"]
    external_web_access: Union[None, Literal[False], Literal[True]] = None


class WireResponseObjectToolsVariant1ItemVariant3(WireModel):
    """Generated native ResponseObjectToolsVariant1ItemVariant3 value."""

    type: Union[
        Literal["custom"],
        Literal["file_search"],
        Literal["web_search_preview"],
        Literal["computer"],
        Literal["computer_use_preview"],
        Literal["code_interpreter"],
        Literal["image_generation"],
        Literal["local_shell"],
        Literal["shell"],
        Literal["apply_patch"],
        Literal["tool_search"],
        Literal["namespace"],
        Literal["deferred"],
        Literal["function_shell"],
        Literal["programmatic"],
    ]


class WireResponseObjectToolChoiceVariant4(WireModel):
    """Generated native ResponseObjectToolChoiceVariant4 value."""

    type: Union[Literal["function"], Literal["custom"]]
    name: str


class WireResponseObjectToolChoiceVariant5(WireModel):
    """Generated native ResponseObjectToolChoiceVariant5 value."""

    type: Literal["mcp"]
    server_label: str
    name: Union[str, None] = None


class WireResponseObjectToolChoiceVariant6(WireModel):
    """Generated native ResponseObjectToolChoiceVariant6 value."""

    type: Union[
        Literal["file_search"],
        Literal["web_search"],
        Literal["web_search_preview"],
        Literal["computer"],
        Literal["computer_use_preview"],
        Literal["code_interpreter"],
        Literal["image_generation"],
        Literal["local_shell"],
        Literal["apply_patch"],
        Literal["tool_search"],
        Literal["namespace"],
        Literal["deferred"],
        Literal["function_shell"],
        Literal["programmatic"],
    ]


class WireResponseObjectToolChoiceVariant7(WireModel):
    """Generated native ResponseObjectToolChoiceVariant7 value."""

    type: Literal["allowed_tools"]
    mode: Union[Literal["auto"], Literal["required"]]
    tools: list[WireResponseToolTarget]


WireResponseToolTarget: TypeAlias = Union[
    "WireResponseToolTargetVariant0",
    "WireResponseToolTargetVariant1",
    "WireResponseToolTargetVariant2",
]


class WireResponseToolTargetVariant0(WireModel):
    """Generated native ResponseToolTargetVariant0 value."""

    type: Union[Literal["function"], Literal["custom"]]
    name: str


class WireResponseToolTargetVariant1(WireModel):
    """Generated native ResponseToolTargetVariant1 value."""

    type: Literal["mcp"]
    server_label: str
    name: Union[str, None] = None


class WireResponseToolTargetVariant2(WireModel):
    """Generated native ResponseToolTargetVariant2 value."""

    type: Union[
        Literal["file_search"],
        Literal["web_search"],
        Literal["web_search_preview"],
        Literal["computer"],
        Literal["computer_use_preview"],
        Literal["code_interpreter"],
        Literal["image_generation"],
        Literal["local_shell"],
        Literal["apply_patch"],
        Literal["tool_search"],
        Literal["namespace"],
        Literal["deferred"],
        Literal["function_shell"],
        Literal["programmatic"],
    ]


class WireResponseObjectTextVariant1(WireModel):
    """Generated native ResponseObjectTextVariant1 value."""

    format: Union[WireResponseFormat, None] = None
    verbosity: Union[None, Literal["low"], Literal["medium"], Literal["high"]] = None


WireResponseFormat: TypeAlias = Union["WireResponseFormatVariant0", "WireResponseFormatVariant1"]


class WireResponseFormatVariant0(WireModel):
    """Generated native ResponseFormatVariant0 value."""

    type: Union[Literal["text"], Literal["json_object"]]


class WireResponseFormatVariant1(WireModel):
    """Generated native ResponseFormatVariant1 value."""

    type: Literal["json_schema"]
    name: str
    schema_: WireReadonly = Field(default=..., alias="schema")
    strict: Union[None, Literal[False], Literal[True]] = None
    description: Union[str, None] = None


class WireResponseObjectAudioVariant1(WireModel):
    """Generated native ResponseObjectAudioVariant1 value."""

    voice: Union[str, None] = None
    format: Union[str, None] = None


WireResponseItem: TypeAlias = Union[
    "WireResponseMessage",
    "WireResponseItemVariant1",
    "WireResponseItemVariant2",
    "WireResponseItemVariant3",
    "WireResponseItemVariant4",
    "WireResponseItemVariant5",
    "WireResponseItemVariant6",
    "WireResponseItemVariant7",
]


class WireResponseMessage(WireModel):
    """Generated native ResponseMessage value."""

    type: Union[Literal["message"], None] = None
    id: Union[str, None] = None
    role: Union[Literal["system"], Literal["assistant"], Literal["user"], Literal["developer"]]
    content: Union[None, str, list[WireResponsePart]] = None
    status: Union[
        Union[Literal["in_progress"], Literal["completed"], Literal["incomplete"]], None
    ] = None
    phase: Union[Union[Literal["commentary"], Literal["final_answer"]], None] = None


class WireResponseItemVariant1(WireModel):
    """Generated native ResponseItemVariant1 value."""

    type: Literal["function_call"]
    id: Union[str, None] = None
    call_id: str
    name: str
    arguments: str
    status: Union[str, None] = None
    namespace: Union[str, None] = None
    caller: Union[None, WireReadonly2] = None
    extra_content: Union[WireResponseItemVariant1ExtraContent, None] = None


class WireResponseItemVariant1ExtraContent(WireModel):
    """Generated native ResponseItemVariant1ExtraContent value."""

    google: WireResponseItemVariant1ExtraContentGoogle


class WireResponseItemVariant1ExtraContentGoogle(WireModel):
    """Generated native ResponseItemVariant1ExtraContentGoogle value."""

    thought_signature: str


class WireResponseItemVariant2(WireModel):
    """Generated native ResponseItemVariant2 value."""

    type: Literal["function_call_output"]
    id: Union[str, None] = None
    call_id: str
    output: Union[str, list[WireResponsePart]]
    caller: Union[None, WireReadonly2] = None
    status: Union[str, None] = None


class WireResponseItemVariant3(WireModel):
    """Generated native ResponseItemVariant3 value."""

    type: Literal["reasoning"]
    id: Union[str, None] = None
    summary: Union[list[WireResponseItemVariant3SummaryItem], None] = None
    content: Union[list[WireResponseItemVariant3ContentItem], None] = None
    encrypted_content: Union[None, str] = None
    status: Union[str, None] = None


class WireResponseItemVariant3SummaryItem(WireModel):
    """Generated native ResponseItemVariant3SummaryItem value."""

    type: Literal["summary_text"]
    text: str


class WireResponseItemVariant3ContentItem(WireModel):
    """Generated native ResponseItemVariant3ContentItem value."""

    type: Literal["reasoning_text"]
    text: str


class WireResponseItemVariant4(WireModel):
    """Generated native ResponseItemVariant4 value."""

    type: Literal["item_reference"]
    id: str


class WireResponseItemVariant5(WireModel):
    """Generated native ResponseItemVariant5 value."""

    type: Literal["custom_tool_call"]
    id: Union[str, None] = None
    call_id: str
    name: str
    input: str
    namespace: Union[str, None] = None
    caller: Union[None, WireReadonly2] = None
    status: Union[str, None] = None


class WireResponseItemVariant6(WireModel):
    """Generated native ResponseItemVariant6 value."""

    type: Literal["custom_tool_call_output"]
    id: Union[str, None] = None
    call_id: str
    output: Union[str, list[WireResponsePart]]
    caller: Union[None, WireReadonly2] = None
    status: Union[str, None] = None


class WireResponseItemVariant7(WireModel):
    """Generated native ResponseItemVariant7 value."""

    type: WireHostedItemType
    id: Union[str, None] = None


class WireResponseObjectConversationVariant2(WireModel):
    """Generated native ResponseObjectConversationVariant2 value."""

    id: str


class WireReasoning(WireModel):
    """Generated native Reasoning value."""

    mode: Union[Union[Literal["adaptive"], Literal["manual"]], None] = None
    budget_tokens: Union[None, int | float] = None
    effort: Union[
        None,
        Literal["low"],
        Literal["medium"],
        Literal["high"],
        Literal["none"],
        Literal["minimal"],
        Literal["xhigh"],
        Literal["max"],
    ] = None
    summary: Union[None, Literal["auto"], Literal["concise"], Literal["detailed"]] = None
    context: Union[None, Literal["auto"], Literal["all_turns"], Literal["current_turn"]] = None


class WireResponseObjectPromptCacheOptions(WireModel):
    """Generated native ResponseObjectPromptCacheOptions value."""

    mode: Union[Literal["explicit"], None] = None
    ttl: Union[str, None] = None


class WireResponseObjectPromptVariant1(WireModel):
    """Generated native ResponseObjectPromptVariant1 value."""

    id: str
    version: Union[str, None] = None
    variables: Union[WireReadonly6, None] = None


WireReadonly6: TypeAlias = dict[str, Any]


class GeminiResponse(WireModel):
    """Generated native GeminiResponse value."""

    candidates: Union[list[WireGeminiResponseCandidatesItem], None] = None
    responseId: Union[str, None] = None
    modelVersion: Union[str, None] = None
    usageMetadata: Union[WireReadonly, None] = None
    promptFeedback: Union[None, WireReadonly] = None
    modelStatus: Union[WireReadonly, None] = None


class WireGeminiResponseCandidatesItem(WireModel):
    """Generated native GeminiResponseCandidatesItem value."""

    index: int
    content: Union[WireGeminiContent, None] = None
    finishReason: Union[str, None] = None
    safetyRatings: Union[None, list[WireReadonly]] = None
    citationMetadata: Union[None, WireReadonly] = None
    finishMessage: Union[None, str] = None
    groundingMetadata: Union[None, WireReadonly] = None
    urlContextMetadata: Union[None, WireReadonly] = None
    avgLogprobs: Union[None, float] = None
    logprobsResult: Union[None, WireReadonly] = None
    tokenCount: Union[None, float] = None


class WireGeminiContent(WireModel):
    """Generated native GeminiContent value."""

    role: Union[Union[Literal["model"], Literal["user"]], None] = None
    parts: list[WireGeminiPart]


WireGeminiPart: TypeAlias = Union[
    "GeminiTextPart",
    "WireGeminiPartVariant1",
    "WireGeminiPartVariant2",
    "WireGeminiPartVariant3",
    "WireGeminiPartVariant4",
    "WireGeminiPartVariant5",
    "WireGeminiPartVariant6",
    "WireGeminiPartVariant7",
    "WireGeminiPartVariant8",
]


class GeminiTextPart(WireModel):
    """Generated native GeminiTextPart value."""

    text: str
    thought: Union[bool, None] = None
    thoughtSignature: Union[str, None] = None


class WireGeminiPartVariant1(WireModel):
    """Generated native GeminiPartVariant1 value."""

    inlineData: WireGeminiPartVariant1Inlinedata
    videoMetadata: Union[WireGeminiVideoMetadata, None] = None
    mediaResolution: Union[WireGeminiPartMediaResolution, None] = None


class WireGeminiPartVariant1Inlinedata(WireModel):
    """Generated native GeminiPartVariant1Inlinedata value."""

    mimeType: str
    data: str


class WireGeminiVideoMetadata(WireModel):
    """Generated native GeminiVideoMetadata value."""

    fps: Union[float, None] = None
    startOffset: Union[str, None] = None
    endOffset: Union[str, None] = None


class WireGeminiPartMediaResolution(WireModel):
    """Generated native GeminiPartMediaResolution value."""

    level: WireGeminiMediaResolution


WireGeminiMediaResolution: TypeAlias = Union[
    Literal["MEDIA_RESOLUTION_UNSPECIFIED"],
    Literal["MEDIA_RESOLUTION_LOW"],
    Literal["MEDIA_RESOLUTION_MEDIUM"],
    Literal["MEDIA_RESOLUTION_HIGH"],
    Literal["MEDIA_RESOLUTION_ULTRA_HIGH"],
]


class WireGeminiPartVariant2(WireModel):
    """Generated native GeminiPartVariant2 value."""

    fileData: WireGeminiPartVariant2Filedata
    videoMetadata: Union[WireGeminiVideoMetadata, None] = None
    mediaResolution: Union[WireGeminiPartMediaResolution, None] = None


class WireGeminiPartVariant2Filedata(WireModel):
    """Generated native GeminiPartVariant2Filedata value."""

    fileUri: str
    mimeType: Union[str, None] = None


class WireGeminiPartVariant3(WireModel):
    """Generated native GeminiPartVariant3 value."""

    functionCall: WireGeminiPartVariant3Functioncall
    thoughtSignature: Union[str, None] = None


class WireGeminiPartVariant3Functioncall(WireModel):
    """Generated native GeminiPartVariant3Functioncall value."""

    id: Union[str, None] = None
    name: str
    args: Union[WireReadonly, None] = None


class WireGeminiPartVariant4(WireModel):
    """Generated native GeminiPartVariant4 value."""

    functionResponse: WireGeminiPartVariant4Functionresponse


class WireGeminiPartVariant4Functionresponse(WireModel):
    """Generated native GeminiPartVariant4Functionresponse value."""

    id: Union[str, None] = None
    name: str
    response: WireReadonly


class WireGeminiPartVariant5(WireModel):
    """Generated native GeminiPartVariant5 value."""

    executableCode: WireGeminiPartVariant5Executablecode
    thoughtSignature: Union[str, None] = None


class WireGeminiPartVariant5Executablecode(WireModel):
    """Generated native GeminiPartVariant5Executablecode value."""

    id: Union[str, None] = None
    language: str
    code: str


class WireGeminiPartVariant6(WireModel):
    """Generated native GeminiPartVariant6 value."""

    codeExecutionResult: WireGeminiPartVariant6Codeexecutionresult
    thoughtSignature: Union[str, None] = None


class WireGeminiPartVariant6Codeexecutionresult(WireModel):
    """Generated native GeminiPartVariant6Codeexecutionresult value."""

    id: Union[str, None] = None
    outcome: str
    output: Union[str, None] = None


class WireGeminiPartVariant7(WireModel):
    """Generated native GeminiPartVariant7 value."""

    toolCall: WireGeminiPartVariant7Toolcall
    thoughtSignature: Union[str, None] = None


class WireGeminiPartVariant7Toolcall(WireModel):
    """Generated native GeminiPartVariant7Toolcall value."""

    id: Union[str, None] = None
    toolType: str
    args: Union[WireReadonly, None] = None


class WireGeminiPartVariant8(WireModel):
    """Generated native GeminiPartVariant8 value."""

    toolResponse: WireGeminiPartVariant8Toolresponse
    thoughtSignature: Union[str, None] = None


class WireGeminiPartVariant8Toolresponse(WireModel):
    """Generated native GeminiPartVariant8Toolresponse value."""

    id: Union[str, None] = None
    toolType: str
    response: Union[WireReadonly, None] = None


class Message(WireModel):
    """Generated native MessageResponse value."""

    id: str
    type: Literal["message"]
    role: Literal["assistant"]
    model: str
    content: list[WireMessageOutputBlock]
    stop_reason: Union[None, str]
    stop_sequence: Union[None, str]
    usage: MessageUsage
    stop_details: Union[None, WireReadonly2] = None
    container: Union[None, WireReadonly2] = None
    context_management: Union[None, WireMessageResponseContextManagementVariant1] = None
    diagnostics: Union[None, WireReadonly2] = None
    input_transformations: Union[None, WireReadonly2] = None


WireMessageOutputBlock: TypeAlias = Union[
    "TextBlock",
    "WireMessageOutputBlockVariant1",
    "WireMessageOutputBlockVariant2",
    "ThinkingBlock",
    "RedactedThinkingBlock",
    "ToolUseBlock",
    "FallbackBlock",
]


class TextBlock(WireModel):
    """Generated native MessageTextBlock value."""

    type: Literal["text"]
    text: str
    cache_control: Union[WireCacheControl, None] = None
    citations: Union[list[WireReadonly2], None] = None


class WireCacheControl(WireModel):
    """Generated native CacheControl value."""

    type: Literal["ephemeral"]
    ttl: Union[str, None] = None


class WireMessageOutputBlockVariant1(WireModel):
    """Generated native MessageOutputBlockVariant1 value."""

    type: Literal["server_tool_use"]
    id: str
    name: Literal["web_search"]
    input: WireReadonly2
    cache_control: Union[WireCacheControl, None] = None
    caller: Union[WireMessageOutputBlockVariant1Caller, None] = None


class WireMessageOutputBlockVariant1Caller(WireModel):
    """Generated native MessageOutputBlockVariant1Caller value."""

    type: Literal["direct"]


class WireMessageOutputBlockVariant2(WireModel):
    """Generated native MessageOutputBlockVariant2 value."""

    type: Literal["web_search_tool_result"]
    tool_use_id: str
    cache_control: Union[WireCacheControl, None] = None
    caller: Union[WireMessageOutputBlockVariant2Caller, None] = None
    content: Union[
        list[WireMessageOutputBlockVariant2ContentVariant0Item],
        WireMessageOutputBlockVariant2ContentVariant1,
    ]


class WireMessageOutputBlockVariant2Caller(WireModel):
    """Generated native MessageOutputBlockVariant2Caller value."""

    type: Literal["direct"]


class WireMessageOutputBlockVariant2ContentVariant0Item(WireModel):
    """Generated native MessageOutputBlockVariant2ContentVariant0Item value."""

    type: Literal["web_search_result"]
    url: str
    title: str
    encrypted_content: str
    page_age: Union[None, str] = None


class WireMessageOutputBlockVariant2ContentVariant1(WireModel):
    """Generated native MessageOutputBlockVariant2ContentVariant1 value."""

    type: Literal["web_search_tool_result_error"]
    error_code: str


class ThinkingBlock(WireModel):
    """Generated native ThinkingBlock value."""

    type: Literal["thinking"]
    thinking: str
    signature: Union[str, None] = None


class RedactedThinkingBlock(WireModel):
    """Generated native RedactedThinkingBlock value."""

    type: Literal["redacted_thinking"]
    data: str


class ToolUseBlock(WireModel):
    """Generated native ToolUseBlock value."""

    type: Literal["tool_use"]
    id: str
    name: str
    input: WireReadonly2
    signature: Union[str, None] = None
    cache_control: Union[WireCacheControl, None] = None
    caller: Union[WireToolUseBlockCaller, None] = None
    toolset_name: None = None


class WireToolUseBlockCaller(WireModel):
    """Generated native ToolUseBlockCaller value."""

    type: Literal["direct"]


class FallbackBlock(WireModel):
    """Generated native FallbackBlock value."""

    type: Literal["fallback"]
    from_: WireFallbackBlockFrom = Field(default=..., alias="from")
    to: WireFallbackBlockTo
    trigger: Union[None, WireReadonly2] = None


class WireFallbackBlockFrom(WireModel):
    """Generated native FallbackBlockFrom value."""

    model: str


class WireFallbackBlockTo(WireModel):
    """Generated native FallbackBlockTo value."""

    model: str


class MessageUsage(WireModel):
    """Generated native MessageUsage value."""

    input_tokens: int
    output_tokens: int
    cache_read_input_tokens: Union[int, None] = None
    cache_creation_input_tokens: Union[int, None] = None
    output_tokens_details: Union[None, WireAnthropicOutputTokensDetailsWire] = None
    cache_creation: Union[None, WireMessageCacheCreation] = None
    inference_geo: Union[None, str] = None
    speed: Union[None, Literal["standard"], Literal["fast"]] = None
    service_tier: Union[None, Literal["standard"], Literal["priority"], Literal["batch"]] = None
    server_tool_use: Union[None, WireMessageUsageServerToolUseVariant1] = None
    iterations: Union[
        None,
        list[
            Union[
                WireMessageUsageIterationsVariant1ItemVariant0,
                WireMessageUsageIterationsVariant1ItemVariant1,
            ]
        ],
    ] = None
    fallback_credit: Union[None, WireMessageUsageFallbackCreditVariant1] = None


class WireAnthropicOutputTokensDetailsWire(WireModel):
    """Generated native AnthropicOutputTokensDetailsWire value."""

    thinking_tokens: int


class WireMessageCacheCreation(WireModel):
    """Generated native MessageCacheCreation value."""

    ephemeral_1h_input_tokens: int
    ephemeral_5m_input_tokens: int


class WireMessageUsageServerToolUseVariant1(WireModel):
    """Generated native MessageUsageServerToolUseVariant1 value."""

    web_fetch_requests: float
    web_search_requests: float


class WireMessageUsageIterationsVariant1ItemVariant0(WireModel):
    """Generated native MessageUsageIterationsVariant1ItemVariant0 value."""

    type: Union[Literal["message"], Literal["advisor_message"], Literal["fallback_message"]]
    model: Union[None, str]
    input_tokens: int
    output_tokens: int
    cache_creation_input_tokens: int
    cache_read_input_tokens: int
    cache_creation: Union[None, WireMessageCacheCreation] = None


class WireMessageUsageIterationsVariant1ItemVariant1(WireModel):
    """Generated native MessageUsageIterationsVariant1ItemVariant1 value."""

    type: Literal["compaction"]
    input_tokens: int
    output_tokens: int
    cache_creation_input_tokens: int
    cache_read_input_tokens: int
    cache_creation: Union[None, WireMessageCacheCreation] = None


class WireMessageUsageFallbackCreditVariant1(WireModel):
    """Generated native MessageUsageFallbackCreditVariant1 value."""

    status: Union[
        WireMessageUsageFallbackCreditVariant1StatusVariant0,
        WireMessageUsageFallbackCreditVariant1StatusVariant1,
    ]


class WireMessageUsageFallbackCreditVariant1StatusVariant0(WireModel):
    """Generated native MessageUsageFallbackCreditVariant1StatusVariant0 value."""

    type: Literal["redeemed"]


class WireMessageUsageFallbackCreditVariant1StatusVariant1(WireModel):
    """Generated native MessageUsageFallbackCreditVariant1StatusVariant1 value."""

    type: Literal["not_applied"]
    reason: str
    remove_to_redeem: Union[list[str], None] = None


class WireMessageResponseContextManagementVariant1(WireModel):
    """Generated native MessageResponseContextManagementVariant1 value."""

    applied_edits: list[WireReadonly2]


class MessageTokenCount(WireModel):
    """Generated native MessageTokenCount value."""

    fidelity: Union[WireFidelityDecision, None] = None
    input_tokens: int
    estimated: bool


class ChatCompletion(WireModel):
    """Generated native ChatCompletion value."""

    object: Literal["chat.completion"]
    id: str
    created: int
    model: str
    usage: Union[ChatUsage, None] = None
    x_tokedex_fidelity_v1_: Union[WireFidelityDecision, None] = Field(
        default=None, alias="x-tokedex-fidelity-v1"
    )
    choices: list[ChatChoice]


class ChatUsage(WireModel):
    """Generated native WireUsage value."""

    prompt_tokens: int
    completion_tokens: int
    total_tokens: int
    prompt_tokens_details: Union[WireWireUsagePromptTokensDetails, None] = None
    completion_tokens_details: Union[WireWireUsageCompletionTokensDetails, None] = None


class WireWireUsagePromptTokensDetails(WireModel):
    """Generated native WireUsagePromptTokensDetails value."""

    cached_tokens: Union[int, None] = None
    cache_write_tokens: Union[int, None] = None


class WireWireUsageCompletionTokensDetails(WireModel):
    """Generated native WireUsageCompletionTokensDetails value."""

    reasoning_tokens: int


class ChatChoice(WireModel):
    """Generated native ChatCompletionChoicesItem value."""

    index: int
    finish_reason: str
    logprobs: Union[None, WireReadonly4]
    message: ChatCompletionMessage


WireReadonly4: TypeAlias = dict[str, Any]


class ChatCompletionMessage(WireModel):
    """Generated native ChatCompletionChoicesItemMessage value."""

    role: Literal["assistant"]
    content: Union[None, str]
    refusal: Union[str, None] = None
    reasoning_content: Union[str, None] = None
    tool_calls: Union[list[WirePublicWireToolCall], None] = None
    reasoning_details: Union[list[WireChatReasoningDetail], None] = None
    annotations: Union[list[WireChatUrlCitation], None] = None


WirePublicWireToolCall: TypeAlias = Union["WireWireToolCall", "ChatCustomToolCall"]


class WireWireToolCall(WireModel):
    """Generated native WireToolCall value."""

    id: str
    type: Literal["function"]
    function: WireWireToolCallFunction
    extra_content: Union[WireToolCallSignatureExtra, None] = None


class WireWireToolCallFunction(WireModel):
    """Generated native WireToolCallFunction value."""

    name: str
    arguments: str


class WireToolCallSignatureExtra(WireModel):
    """Generated native ToolCallSignatureExtra value."""

    google: WireToolCallSignatureExtraGoogle


class WireToolCallSignatureExtraGoogle(WireModel):
    """Generated native ToolCallSignatureExtraGoogle value."""

    thought_signature: str


class ChatCustomToolCall(WireModel):
    """Generated native ChatCustomToolCall value."""

    id: str
    type: Literal["custom"]
    custom: CustomCall


class CustomCall(WireModel):
    """Generated native ChatCustomToolCallCustom value."""

    name: str
    input: str


class WireChatReasoningDetail(WireModel):
    """Generated native ChatReasoningDetail value."""

    type: Union[
        Literal["reasoning.summary"], Literal["reasoning.text"], Literal["reasoning.encrypted"]
    ]
    id: Union[str, None] = None
    format: Union[
        Literal["openai-responses-v1"],
        Literal["anthropic-claude-v1"],
        Literal["bedrock-converse-v1"],
    ]
    index: int
    summary: Union[str, None] = None
    text: Union[str, None] = None
    signature: Union[str, None] = None
    data: Union[str, None] = None
    tokedex: WireChatReasoningDetailTokedex


class WireChatReasoningDetailTokedex(WireModel):
    """Generated native ChatReasoningDetailTokedex value."""

    provider: str
    continuation_domain: str
    model: str


class WireChatUrlCitation(WireModel):
    """Generated native ChatUrlCitation value."""

    type: Literal["url_citation"]
    url_citation: WireChatUrlCitationUrlCitation


class WireChatUrlCitationUrlCitation(WireModel):
    """Generated native ChatUrlCitationUrlCitation value."""

    url: str
    title: str
    start_index: int
    end_index: int


class ChatCompletionChunk(WireModel):
    """Generated native ChatCompletionChunk value."""

    id: str
    object: Literal["chat.completion.chunk"]
    created: int
    model: str
    choices: list[ChatChunkChoice]
    usage: Union[None, ChatUsage] = None
    x_tokedex_fidelity_v1_: Union[WireFidelityDecision, None] = Field(
        default=None, alias="x-tokedex-fidelity-v1"
    )

    def typed(self) -> views.NativeChatCompletionChunk:
        """Return the validated discriminated shared wire view."""
        value = self.model_dump(exclude_unset=True, by_alias=True)
        validate_wire("ChatCompletionChunk", value)
        return cast(views.NativeChatCompletionChunk, value)


class ChatChunkChoice(WireModel):
    """Generated native ChatCompletionChunkChoicesItem value."""

    index: int
    delta: ChatDelta
    finish_reason: Union[None, str]
    logprobs: Union[None, WireReadonly2] = None


class ChatDelta(WireModel):
    """Generated native ChatCompletionChunkChoicesItemDelta value."""

    role: Union[Literal["assistant"], None] = None
    content: Union[None, str] = None
    refusal: Union[str, None] = None
    reasoning_content: Union[str, None] = None
    reasoning_details: Union[list[WireChatReasoningDetail], None] = None
    annotations: Union[list[WireChatUrlCitation], None] = None
    tool_calls: Union[list[WireChatCompletionChunkChoicesItemDeltaToolCallsItem], None] = None


class WireChatCompletionChunkChoicesItemDeltaToolCallsItem(WireModel):
    """Generated native ChatCompletionChunkChoicesItemDeltaToolCallsItem value."""

    index: int
    id: Union[str, None] = None
    type: Union[Union[Literal["function"], Literal["custom"]], None] = None
    function: Union[WireChatCompletionChunkChoicesItemDeltaToolCallsItemFunction, None] = None
    custom: Union[WireChatCompletionChunkChoicesItemDeltaToolCallsItemCustom, None] = None


class WireChatCompletionChunkChoicesItemDeltaToolCallsItemFunction(WireModel):
    """Generated native ChatCompletionChunkChoicesItemDeltaToolCallsItemFunction value."""

    name: Union[str, None] = None
    arguments: Union[str, None] = None


class WireChatCompletionChunkChoicesItemDeltaToolCallsItemCustom(WireModel):
    """Generated native ChatCompletionChunkChoicesItemDeltaToolCallsItemCustom value."""

    name: Union[str, None] = None
    input: Union[str, None] = None


class ResponseStreamEvent(WireModel):
    """Generated native ResponseStreamEvent value."""

    type: Union[
        Union[
            Union[
                Literal["response.created"],
                Literal["response.queued"],
                Literal["response.in_progress"],
                Literal["response.completed"],
                Literal["response.incomplete"],
                Literal["response.failed"],
            ],
            Union[
                Literal["response.output_text.delta"],
                Literal["response.refusal.delta"],
                Literal["response.function_call_arguments.delta"],
                Literal["response.custom_tool_call_input.delta"],
                Literal["response.reasoning_summary_text.delta"],
                Literal["response.reasoning_text.delta"],
                Literal["response.mcp_call_arguments.delta"],
                Literal["response.code_interpreter_call_code.delta"],
            ],
            Union[
                Literal["response.output_text.done"],
                Literal["response.reasoning_text.done"],
                Literal["response.reasoning_summary_text.done"],
            ],
            Literal["response.refusal.done"],
            Union[
                Literal["response.function_call_arguments.done"],
                Literal["response.mcp_call_arguments.done"],
            ],
            Literal["response.custom_tool_call_input.done"],
            Literal["response.code_interpreter_call_code.done"],
            Union[Literal["response.audio.delta"], Literal["response.audio.transcript.delta"]],
            Union[Literal["response.audio.done"], Literal["response.audio.transcript.done"]],
            Union[Literal["response.output_item.added"], Literal["response.output_item.done"]],
            Union[Literal["response.content_part.added"], Literal["response.content_part.done"]],
            Union[
                Literal["response.reasoning_summary_part.added"],
                Literal["response.reasoning_summary_part.done"],
            ],
            Literal["response.output_text.annotation.added"],
            Union[
                Literal["response.file_search_call.in_progress"],
                Literal["response.file_search_call.completed"],
                Literal["response.file_search_call.failed"],
                Literal["response.file_search_call.searching"],
                Literal["response.file_search_call.interpreting"],
                Literal["response.file_search_call.generating"],
                Literal["response.web_search_call.in_progress"],
                Literal["response.web_search_call.completed"],
                Literal["response.web_search_call.failed"],
                Literal["response.web_search_call.searching"],
                Literal["response.web_search_call.interpreting"],
                Literal["response.web_search_call.generating"],
                Literal["response.computer_call.in_progress"],
                Literal["response.computer_call.completed"],
                Literal["response.computer_call.failed"],
                Literal["response.computer_call.searching"],
                Literal["response.computer_call.interpreting"],
                Literal["response.computer_call.generating"],
                Literal["response.code_interpreter_call.in_progress"],
                Literal["response.code_interpreter_call.completed"],
                Literal["response.code_interpreter_call.failed"],
                Literal["response.code_interpreter_call.searching"],
                Literal["response.code_interpreter_call.interpreting"],
                Literal["response.code_interpreter_call.generating"],
                Literal["response.image_generation_call.in_progress"],
                Literal["response.image_generation_call.completed"],
                Literal["response.image_generation_call.failed"],
                Literal["response.image_generation_call.searching"],
                Literal["response.image_generation_call.interpreting"],
                Literal["response.image_generation_call.generating"],
                Literal["response.mcp_call.in_progress"],
                Literal["response.mcp_call.completed"],
                Literal["response.mcp_call.failed"],
                Literal["response.mcp_call.searching"],
                Literal["response.mcp_call.interpreting"],
                Literal["response.mcp_call.generating"],
                Literal["response.mcp_list_tools.in_progress"],
                Literal["response.mcp_list_tools.completed"],
                Literal["response.mcp_list_tools.failed"],
                Literal["response.mcp_list_tools.searching"],
                Literal["response.mcp_list_tools.interpreting"],
                Literal["response.mcp_list_tools.generating"],
                Literal["response.local_shell_call.in_progress"],
                Literal["response.local_shell_call.completed"],
                Literal["response.local_shell_call.failed"],
                Literal["response.local_shell_call.searching"],
                Literal["response.local_shell_call.interpreting"],
                Literal["response.local_shell_call.generating"],
                Literal["response.shell_call.in_progress"],
                Literal["response.shell_call.completed"],
                Literal["response.shell_call.failed"],
                Literal["response.shell_call.searching"],
                Literal["response.shell_call.interpreting"],
                Literal["response.shell_call.generating"],
                Literal["response.apply_patch_call.in_progress"],
                Literal["response.apply_patch_call.completed"],
                Literal["response.apply_patch_call.failed"],
                Literal["response.apply_patch_call.searching"],
                Literal["response.apply_patch_call.interpreting"],
                Literal["response.apply_patch_call.generating"],
                Literal["response.tool_search_call.in_progress"],
                Literal["response.tool_search_call.completed"],
                Literal["response.tool_search_call.failed"],
                Literal["response.tool_search_call.searching"],
                Literal["response.tool_search_call.interpreting"],
                Literal["response.tool_search_call.generating"],
            ],
            Literal["error"],
        ],
        str,
    ]
    sequence_number: int
    response: Union[Response, None] = None
    x_tokedex_fidelity_v1_: Union[WireFidelityDecision, None] = Field(
        default=None, alias="x-tokedex-fidelity-v1"
    )
    item_id: Union[str, None] = None
    output_index: Union[int, None] = None
    content_index: Union[int, None] = None
    summary_index: Union[int, None] = None
    delta: Union[str, None] = None
    logprobs: Union[list[WireReadonly2], None] = None
    text: Union[str, None] = None
    refusal: Union[str, None] = None
    arguments: Union[str, None] = None
    name: Union[str, None] = None
    input: Union[str, None] = None
    code: Union[str, None] = None
    response_id: Union[str, None] = None
    item: Union[
        Union[
            WireResponseStreamEventItemVariant0,
            WireResponseStreamEventItemVariant1,
            WireResponseStreamEventItemVariant2,
            WireResponseStreamEventItemVariant3,
            WireResponseStreamEventItemVariant4,
            WireResponseStreamEventItemVariant5,
            WireResponseStreamEventItemVariant6,
            WireResponseStreamEventItemVariant7,
        ],
        None,
    ] = None
    part: Union[Union[WireResponsePart, WireResponseStreamEventPartVariant1], None] = None
    annotation_index: Union[int, None] = None
    annotation: Union[WireReadonly2, None] = None
    message: Union[str, None] = None
    param: Union[None, str] = None

    def typed(self) -> views.NativeResponseStreamEvent:
        """Return the validated discriminated shared wire view."""
        value = self.model_dump(exclude_unset=True, by_alias=True)
        validate_wire("ResponseStreamEvent", value)
        return cast(views.NativeResponseStreamEvent, value)


class WireResponseStreamEventItemVariant0(WireModel):
    """Generated native ResponseStreamEventItemVariant0 value."""

    type: Literal["function_call"]
    id: str
    call_id: str
    name: str
    arguments: str
    status: Union[str, None] = None
    namespace: Union[str, None] = None
    caller: Union[None, WireReadonly2] = None
    extra_content: Union[WireResponseStreamEventItemVariant0ExtraContent, None] = None


class WireResponseStreamEventItemVariant0ExtraContent(WireModel):
    """Generated native ResponseStreamEventItemVariant0ExtraContent value."""

    google: WireResponseStreamEventItemVariant0ExtraContentGoogle


class WireResponseStreamEventItemVariant0ExtraContentGoogle(WireModel):
    """Generated native ResponseStreamEventItemVariant0ExtraContentGoogle value."""

    thought_signature: str


class WireResponseStreamEventItemVariant1(WireModel):
    """Generated native ResponseStreamEventItemVariant1 value."""

    type: Literal["function_call_output"]
    id: str
    call_id: str
    output: Union[str, list[WireResponsePart]]
    caller: Union[None, WireReadonly2] = None
    status: Union[str, None] = None


class WireResponseStreamEventItemVariant2(WireModel):
    """Generated native ResponseStreamEventItemVariant2 value."""

    type: Literal["reasoning"]
    id: str
    summary: Union[list[WireResponseStreamEventItemVariant2SummaryItem], None] = None
    content: Union[list[WireResponseStreamEventItemVariant2ContentItem], None] = None
    encrypted_content: Union[None, str] = None
    status: Union[str, None] = None


class WireResponseStreamEventItemVariant2SummaryItem(WireModel):
    """Generated native ResponseStreamEventItemVariant2SummaryItem value."""

    type: Literal["summary_text"]
    text: str


class WireResponseStreamEventItemVariant2ContentItem(WireModel):
    """Generated native ResponseStreamEventItemVariant2ContentItem value."""

    type: Literal["reasoning_text"]
    text: str


class WireResponseStreamEventItemVariant3(WireModel):
    """Generated native ResponseStreamEventItemVariant3 value."""

    type: Literal["item_reference"]
    id: str


class WireResponseStreamEventItemVariant4(WireModel):
    """Generated native ResponseStreamEventItemVariant4 value."""

    type: Literal["custom_tool_call"]
    id: str
    call_id: str
    name: str
    input: str
    namespace: Union[str, None] = None
    caller: Union[None, WireReadonly2] = None
    status: Union[str, None] = None


class WireResponseStreamEventItemVariant5(WireModel):
    """Generated native ResponseStreamEventItemVariant5 value."""

    type: Literal["custom_tool_call_output"]
    id: str
    call_id: str
    output: Union[str, list[WireResponsePart]]
    caller: Union[None, WireReadonly2] = None
    status: Union[str, None] = None


class WireResponseStreamEventItemVariant6(WireModel):
    """Generated native ResponseStreamEventItemVariant6 value."""

    type: WireHostedItemType
    id: str


class WireResponseStreamEventItemVariant7(WireModel):
    """Generated native ResponseStreamEventItemVariant7 value."""

    type: Literal["message"]
    id: str
    role: Literal["assistant"]
    content: list[
        Union[
            WireResponseStreamEventItemVariant7ContentItemVariant0,
            WireResponseStreamEventItemVariant7ContentItemVariant1,
            WireResponseStreamEventItemVariant7ContentItemVariant2,
            WireResponseStreamEventItemVariant7ContentItemVariant3,
        ]
    ]
    status: Union[Literal["in_progress"], Literal["completed"], Literal["incomplete"]]
    phase: Union[Union[Literal["commentary"], Literal["final_answer"]], None] = None


class WireResponseStreamEventItemVariant7ContentItemVariant0(WireModel):
    """Generated native ResponseStreamEventItemVariant7ContentItemVariant0 value."""

    type: Literal["output_text"]
    text: str
    annotations: Union[list[WireReadonly2], None] = None
    logprobs: Union[list[WireReadonly2], None] = None


class WireResponseStreamEventItemVariant7ContentItemVariant1(WireModel):
    """Generated native ResponseStreamEventItemVariant7ContentItemVariant1 value."""

    type: Literal["refusal"]
    refusal: str


class WireResponseStreamEventItemVariant7ContentItemVariant2(WireModel):
    """Generated native ResponseStreamEventItemVariant7ContentItemVariant2 value."""

    type: Literal["reasoning_text"]
    text: str


class WireResponseStreamEventItemVariant7ContentItemVariant3(WireModel):
    """Generated native ResponseStreamEventItemVariant7ContentItemVariant3 value."""

    type: Literal["output_audio"]
    id: Union[str, None] = None
    data: Union[str, None] = None
    transcript: Union[str, None] = None
    expires_at: Union[int, None] = None
    format: Union[str, None] = None


class WireResponseStreamEventPartVariant1(WireModel):
    """Generated native ResponseStreamEventPartVariant1 value."""

    type: Literal["summary_text"]
    text: str


class MessageStreamEvent(WireModel):
    """Generated native MessageStreamEvent value."""

    type: Union[
        Literal["message_start"],
        Literal["content_block_start"],
        Literal["content_block_delta"],
        Literal["content_block_stop"],
        Literal["message_delta"],
        Union[Literal["message_stop"], Literal["ping"]],
        Literal["error"],
    ]
    message: Union[Message, None] = None
    index: Union[int, None] = None
    content_block: Union[WireMessageOutputBlock, None] = None
    delta: Union[MessageDelta, None] = None
    usage: Union[WirePartial, None] = None
    x_tokedex_fidelity_v1_: Union[WireFidelityDecision, None] = Field(
        default=None, alias="x-tokedex-fidelity-v1"
    )
    context_management: Union[None, WireMessageStreamEventContextManagementVariant1] = None
    error: Union[WireMessageStreamEventError, None] = None

    def typed(self) -> views.NativeMessageStreamEvent:
        """Return the validated discriminated shared wire view."""
        value = self.model_dump(exclude_unset=True, by_alias=True)
        validate_wire("MessageStreamEvent", value)
        return cast(views.NativeMessageStreamEvent, value)


class MessageDelta(WireModel):
    """Generated native MessageDelta value."""

    type: Union[
        Union[
            Literal["text_delta"],
            Literal["thinking_delta"],
            Literal["signature_delta"],
            Literal["input_json_delta"],
            Literal["citations_delta"],
        ],
        None,
    ] = None
    text: Union[str, None] = None
    thinking: Union[str, None] = None
    signature: Union[str, None] = None
    partial_json: Union[str, None] = None
    citation: Union[WireReadonly2, None] = None
    stop_reason: Union[None, str] = None
    stop_sequence: Union[None, str] = None
    stop_details: Union[None, WireReadonly2] = None
    container: Union[None, WireReadonly2] = None


class WirePartial(WireModel):
    """Generated native Partial value."""

    input_tokens: Union[int, None] = None
    output_tokens: Union[int, None] = None
    cache_read_input_tokens: Union[int, None] = None
    cache_creation_input_tokens: Union[int, None] = None
    output_tokens_details: Union[None, WireAnthropicOutputTokensDetailsWire] = None
    cache_creation: Union[None, WireMessageCacheCreation] = None
    inference_geo: Union[None, str] = None
    speed: Union[None, Literal["standard"], Literal["fast"]] = None
    service_tier: Union[None, Literal["standard"], Literal["priority"], Literal["batch"]] = None
    server_tool_use: Union[None, WirePartialServerToolUseVariant1] = None
    iterations: Union[
        None,
        list[
            Union[
                WirePartialIterationsVariant1ItemVariant0, WirePartialIterationsVariant1ItemVariant1
            ]
        ],
    ] = None
    fallback_credit: Union[None, WirePartialFallbackCreditVariant1] = None


class WirePartialServerToolUseVariant1(WireModel):
    """Generated native PartialServerToolUseVariant1 value."""

    web_fetch_requests: float
    web_search_requests: float


class WirePartialIterationsVariant1ItemVariant0(WireModel):
    """Generated native PartialIterationsVariant1ItemVariant0 value."""

    type: Union[Literal["message"], Literal["advisor_message"], Literal["fallback_message"]]
    model: Union[None, str]
    input_tokens: int
    output_tokens: int
    cache_creation_input_tokens: int
    cache_read_input_tokens: int
    cache_creation: Union[None, WireMessageCacheCreation] = None


class WirePartialIterationsVariant1ItemVariant1(WireModel):
    """Generated native PartialIterationsVariant1ItemVariant1 value."""

    type: Literal["compaction"]
    input_tokens: int
    output_tokens: int
    cache_creation_input_tokens: int
    cache_read_input_tokens: int
    cache_creation: Union[None, WireMessageCacheCreation] = None


class WirePartialFallbackCreditVariant1(WireModel):
    """Generated native PartialFallbackCreditVariant1 value."""

    status: Union[
        WirePartialFallbackCreditVariant1StatusVariant0,
        WirePartialFallbackCreditVariant1StatusVariant1,
    ]


class WirePartialFallbackCreditVariant1StatusVariant0(WireModel):
    """Generated native PartialFallbackCreditVariant1StatusVariant0 value."""

    type: Literal["redeemed"]


class WirePartialFallbackCreditVariant1StatusVariant1(WireModel):
    """Generated native PartialFallbackCreditVariant1StatusVariant1 value."""

    type: Literal["not_applied"]
    reason: str
    remove_to_redeem: Union[list[str], None] = None


class WireMessageStreamEventContextManagementVariant1(WireModel):
    """Generated native MessageStreamEventContextManagementVariant1 value."""

    applied_edits: list[WireReadonly2]


class WireMessageStreamEventError(WireModel):
    """Generated native MessageStreamEventError value."""

    type: str
    message: str


Response.model_rebuild()

ResponseFunctionCall.model_rebuild()

WireResponseFunctionCallExtraContent.model_rebuild()

WireResponseFunctionCallExtraContentGoogle.model_rebuild()

WireResponseObjectOutputItemVariant1.model_rebuild()

WireResponsePartVariant0.model_rebuild()

WireResponsePartVariant0PromptCacheBreakpoint.model_rebuild()

WireResponsePartVariant1.model_rebuild()

WireResponsePartVariant1PromptCacheBreakpoint.model_rebuild()

WireResponsePartVariant2.model_rebuild()

WireResponsePartVariant3.model_rebuild()

WireResponsePartVariant3InputAudio.model_rebuild()

WireResponsePartVariant4.model_rebuild()

WireResponsePartVariant5.model_rebuild()

WireResponsePartVariant6.model_rebuild()

WireResponsePartVariant7.model_rebuild()

WireResponseObjectOutputItemVariant2.model_rebuild()

WireResponseObjectOutputItemVariant2SummaryItem.model_rebuild()

WireResponseObjectOutputItemVariant2ContentItem.model_rebuild()

WireResponseObjectOutputItemVariant3.model_rebuild()

WireResponseObjectOutputItemVariant4.model_rebuild()

WireResponseObjectOutputItemVariant5.model_rebuild()

WireResponseObjectOutputItemVariant6.model_rebuild()

ResponseOutputMessage.model_rebuild()

ResponseOutputText.model_rebuild()

WireResponseOutputMessageContentItemVariant1.model_rebuild()

WireResponseOutputMessageContentItemVariant2.model_rebuild()

WireResponseOutputMessageContentItemVariant3.model_rebuild()

ResponseUsage.model_rebuild()

WireResponseUsageInputTokensDetails.model_rebuild()

WireResponseUsageOutputTokensDetails.model_rebuild()

WireResponseObjectErrorVariant1.model_rebuild()

WireResponseObjectIncompleteDetailsVariant1.model_rebuild()

WireFidelityDecision.model_rebuild()

WireFidelityDegradation.model_rebuild()

WireFidelityDegradationReasoning.model_rebuild()

WireFidelityReasoningSettings.model_rebuild()

WireFidelityIssue.model_rebuild()

WireFunctionTool.model_rebuild()

WireResponseMcpTool.model_rebuild()

WireResponseWebSearchTool.model_rebuild()

WireResponseObjectToolsVariant1ItemVariant3.model_rebuild()

WireResponseObjectToolChoiceVariant4.model_rebuild()

WireResponseObjectToolChoiceVariant5.model_rebuild()

WireResponseObjectToolChoiceVariant6.model_rebuild()

WireResponseObjectToolChoiceVariant7.model_rebuild()

WireResponseToolTargetVariant0.model_rebuild()

WireResponseToolTargetVariant1.model_rebuild()

WireResponseToolTargetVariant2.model_rebuild()

WireResponseObjectTextVariant1.model_rebuild()

WireResponseFormatVariant0.model_rebuild()

WireResponseFormatVariant1.model_rebuild()

WireResponseObjectAudioVariant1.model_rebuild()

WireResponseMessage.model_rebuild()

WireResponseItemVariant1.model_rebuild()

WireResponseItemVariant1ExtraContent.model_rebuild()

WireResponseItemVariant1ExtraContentGoogle.model_rebuild()

WireResponseItemVariant2.model_rebuild()

WireResponseItemVariant3.model_rebuild()

WireResponseItemVariant3SummaryItem.model_rebuild()

WireResponseItemVariant3ContentItem.model_rebuild()

WireResponseItemVariant4.model_rebuild()

WireResponseItemVariant5.model_rebuild()

WireResponseItemVariant6.model_rebuild()

WireResponseItemVariant7.model_rebuild()

WireResponseObjectConversationVariant2.model_rebuild()

WireReasoning.model_rebuild()

WireResponseObjectPromptCacheOptions.model_rebuild()

WireResponseObjectPromptVariant1.model_rebuild()

GeminiResponse.model_rebuild()

WireGeminiResponseCandidatesItem.model_rebuild()

WireGeminiContent.model_rebuild()

GeminiTextPart.model_rebuild()

WireGeminiPartVariant1.model_rebuild()

WireGeminiPartVariant1Inlinedata.model_rebuild()

WireGeminiVideoMetadata.model_rebuild()

WireGeminiPartMediaResolution.model_rebuild()

WireGeminiPartVariant2.model_rebuild()

WireGeminiPartVariant2Filedata.model_rebuild()

WireGeminiPartVariant3.model_rebuild()

WireGeminiPartVariant3Functioncall.model_rebuild()

WireGeminiPartVariant4.model_rebuild()

WireGeminiPartVariant4Functionresponse.model_rebuild()

WireGeminiPartVariant5.model_rebuild()

WireGeminiPartVariant5Executablecode.model_rebuild()

WireGeminiPartVariant6.model_rebuild()

WireGeminiPartVariant6Codeexecutionresult.model_rebuild()

WireGeminiPartVariant7.model_rebuild()

WireGeminiPartVariant7Toolcall.model_rebuild()

WireGeminiPartVariant8.model_rebuild()

WireGeminiPartVariant8Toolresponse.model_rebuild()

Message.model_rebuild()

TextBlock.model_rebuild()

WireCacheControl.model_rebuild()

WireMessageOutputBlockVariant1.model_rebuild()

WireMessageOutputBlockVariant1Caller.model_rebuild()

WireMessageOutputBlockVariant2.model_rebuild()

WireMessageOutputBlockVariant2Caller.model_rebuild()

WireMessageOutputBlockVariant2ContentVariant0Item.model_rebuild()

WireMessageOutputBlockVariant2ContentVariant1.model_rebuild()

ThinkingBlock.model_rebuild()

RedactedThinkingBlock.model_rebuild()

ToolUseBlock.model_rebuild()

WireToolUseBlockCaller.model_rebuild()

FallbackBlock.model_rebuild()

WireFallbackBlockFrom.model_rebuild()

WireFallbackBlockTo.model_rebuild()

MessageUsage.model_rebuild()

WireAnthropicOutputTokensDetailsWire.model_rebuild()

WireMessageCacheCreation.model_rebuild()

WireMessageUsageServerToolUseVariant1.model_rebuild()

WireMessageUsageIterationsVariant1ItemVariant0.model_rebuild()

WireMessageUsageIterationsVariant1ItemVariant1.model_rebuild()

WireMessageUsageFallbackCreditVariant1.model_rebuild()

WireMessageUsageFallbackCreditVariant1StatusVariant0.model_rebuild()

WireMessageUsageFallbackCreditVariant1StatusVariant1.model_rebuild()

WireMessageResponseContextManagementVariant1.model_rebuild()

MessageTokenCount.model_rebuild()

ChatCompletion.model_rebuild()

ChatUsage.model_rebuild()

WireWireUsagePromptTokensDetails.model_rebuild()

WireWireUsageCompletionTokensDetails.model_rebuild()

ChatChoice.model_rebuild()

ChatCompletionMessage.model_rebuild()

WireWireToolCall.model_rebuild()

WireWireToolCallFunction.model_rebuild()

WireToolCallSignatureExtra.model_rebuild()

WireToolCallSignatureExtraGoogle.model_rebuild()

ChatCustomToolCall.model_rebuild()

CustomCall.model_rebuild()

WireChatReasoningDetail.model_rebuild()

WireChatReasoningDetailTokedex.model_rebuild()

WireChatUrlCitation.model_rebuild()

WireChatUrlCitationUrlCitation.model_rebuild()

ChatCompletionChunk.model_rebuild()

ChatChunkChoice.model_rebuild()

ChatDelta.model_rebuild()

WireChatCompletionChunkChoicesItemDeltaToolCallsItem.model_rebuild()

WireChatCompletionChunkChoicesItemDeltaToolCallsItemFunction.model_rebuild()

WireChatCompletionChunkChoicesItemDeltaToolCallsItemCustom.model_rebuild()

ResponseStreamEvent.model_rebuild()

WireResponseStreamEventItemVariant0.model_rebuild()

WireResponseStreamEventItemVariant0ExtraContent.model_rebuild()

WireResponseStreamEventItemVariant0ExtraContentGoogle.model_rebuild()

WireResponseStreamEventItemVariant1.model_rebuild()

WireResponseStreamEventItemVariant2.model_rebuild()

WireResponseStreamEventItemVariant2SummaryItem.model_rebuild()

WireResponseStreamEventItemVariant2ContentItem.model_rebuild()

WireResponseStreamEventItemVariant3.model_rebuild()

WireResponseStreamEventItemVariant4.model_rebuild()

WireResponseStreamEventItemVariant5.model_rebuild()

WireResponseStreamEventItemVariant6.model_rebuild()

WireResponseStreamEventItemVariant7.model_rebuild()

WireResponseStreamEventItemVariant7ContentItemVariant0.model_rebuild()

WireResponseStreamEventItemVariant7ContentItemVariant1.model_rebuild()

WireResponseStreamEventItemVariant7ContentItemVariant2.model_rebuild()

WireResponseStreamEventItemVariant7ContentItemVariant3.model_rebuild()

WireResponseStreamEventPartVariant1.model_rebuild()

MessageDelta.model_rebuild()

MessageStreamEvent.model_rebuild()

WirePartial.model_rebuild()

WirePartialServerToolUseVariant1.model_rebuild()

WirePartialIterationsVariant1ItemVariant0.model_rebuild()

WirePartialIterationsVariant1ItemVariant1.model_rebuild()

WirePartialFallbackCreditVariant1.model_rebuild()

WirePartialFallbackCreditVariant1StatusVariant0.model_rebuild()

WirePartialFallbackCreditVariant1StatusVariant1.model_rebuild()

WireMessageStreamEventContextManagementVariant1.model_rebuild()

WireMessageStreamEventError.model_rebuild()
