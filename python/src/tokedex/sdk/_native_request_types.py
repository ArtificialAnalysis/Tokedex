"""Generated native request authoring types; preserve application JSON keys."""

# Generated from conformance/native-wire.v1.json; do not edit.
# ruff: noqa: UP007, UP013
from collections.abc import Mapping, Sequence
from typing import Any, Literal, Required, TypeAlias, Union

from typing_extensions import TypedDict

from tokedex.sdk._request_options import CommonCallKeywordOptions

InputResponseRequest = TypedDict(
    "InputResponseRequest",
    {
        "task_type": Literal["general"],
        "model": Required[str],
        "input": Union[str, Sequence["InputResponseItem"]],
        "instructions": Union[None, str, Sequence["InputResponseItem"]],
        "stream": bool,
        "stream_options": Union[None, "InputResponseRequestStreamOptionsVariant1"],
        "store": Union[None, Literal[False], Literal[True]],
        "previous_response_id": Union[None, str],
        "conversation": Union[None, str, "InputResponseRequestConversationVariant2"],
        "background": Union[None, Literal[False], Literal[True]],
        "tools": Union[
            None,
            Sequence[
                Union[
                    "InputFunctionTool",
                    "InputResponseMcpTool",
                    "InputResponseWebSearchTool",
                    "InputResponseRequestToolsVariant1ItemVariant3",
                ]
            ],
        ],
        "tool_choice": Union[
            None,
            Literal["auto"],
            Literal["none"],
            Literal["required"],
            "InputResponseRequestToolChoiceVariant4",
            "InputResponseRequestToolChoiceVariant5",
            "InputResponseRequestToolChoiceVariant6",
            "InputResponseRequestToolChoiceVariant7",
        ],
        "parallel_tool_calls": Union[None, Literal[False], Literal[True]],
        "max_tool_calls": Union[None, float],
        "temperature": Union[None, float],
        "top_p": Union[None, float],
        "max_output_tokens": Union[None, float],
        "reasoning": Union[None, "InputReasoning"],
        "text": Union[None, "InputResponseRequestTextVariant1"],
        "include": Union[None, Sequence[str]],
        "top_logprobs": Union[None, float],
        "metadata": Union[None, "InputReadonly5"],
        "service_tier": Union[None, str],
        "context_management": Union[None, Sequence["InputReadonly2"]],
        "modalities": Union[None, Sequence[Union[Literal["text"], Literal["audio"]]]],
        "audio": Union[None, "InputResponseRequestAudioVariant1"],
        "seed": Union[None, float],
        "truncation": Union[None, Literal["auto"], Literal["disabled"]],
        "prompt_cache_key": Union[None, str],
        "prompt_cache_retention": Union[None, str],
        "prompt_cache_options": "InputResponseRequestPromptCacheOptions",
        "user": Union[None, str],
        "safety_identifier": Union[None, str],
        "prompt": Union[None, "InputResponseRequestPromptVariant1"],
        "moderation": Union[None, "InputReadonly2"],
    },
    total=False,
)

InputResponseItem: TypeAlias = Union[
    "InputResponseMessage",
    "InputResponseItemVariant1",
    "InputResponseItemVariant2",
    "InputResponseItemVariant3",
    "InputResponseItemVariant4",
    "InputResponseItemVariant5",
    "InputResponseItemVariant6",
    "InputResponseItemVariant7",
]

InputResponseMessage = TypedDict(
    "InputResponseMessage",
    {
        "type": Literal["message"],
        "id": str,
        "role": Required[
            Union[Literal["system"], Literal["assistant"], Literal["user"], Literal["developer"]]
        ],
        "content": Union[None, str, Sequence["InputResponsePart"]],
        "status": Union[Literal["in_progress"], Literal["completed"], Literal["incomplete"]],
        "phase": Union[Literal["commentary"], Literal["final_answer"]],
    },
    total=False,
)

InputResponsePart: TypeAlias = Union[
    "InputResponseInputText",
    "InputResponseInputImage",
    "InputResponseInputFile",
    "InputResponsePartVariant3",
    "InputResponsePartVariant4",
    "InputResponsePartVariant5",
    "InputResponsePartVariant6",
    "InputResponsePartVariant7",
]

InputResponseInputText = TypedDict(
    "InputResponseInputText",
    {
        "type": Required[Literal["input_text"]],
        "text": Required[str],
        "prompt_cache_breakpoint": "InputResponseInputTextPromptCacheBreakpoint",
    },
    total=False,
)

InputResponseInputTextPromptCacheBreakpoint = TypedDict(
    "InputResponseInputTextPromptCacheBreakpoint",
    {
        "mode": Required[Literal["explicit"]],
    },
    total=False,
)

InputResponseInputImage = TypedDict(
    "InputResponseInputImage",
    {
        "type": Required[Literal["input_image"]],
        "image_url": str,
        "file_id": str,
        "media_type": str,
        "detail": Union[
            None, Literal["low"], Literal["high"], Literal["auto"], Literal["original"]
        ],
        "prompt_cache_breakpoint": "InputResponseInputImagePromptCacheBreakpoint",
    },
    total=False,
)

InputResponseInputImagePromptCacheBreakpoint = TypedDict(
    "InputResponseInputImagePromptCacheBreakpoint",
    {
        "mode": Required[Literal["explicit"]],
    },
    total=False,
)

InputResponseInputFile = TypedDict(
    "InputResponseInputFile",
    {
        "type": Required[Literal["input_file"]],
        "file_id": str,
        "file_data": str,
        "file_url": str,
        "filename": Union[None, str],
        "media_type": str,
        "detail": Union[None, Literal["low"], Literal["high"], Literal["auto"]],
    },
    total=False,
)

InputResponsePartVariant3 = TypedDict(
    "InputResponsePartVariant3",
    {
        "type": Required[Literal["input_audio"]],
        "input_audio": Required["InputResponsePartVariant3InputAudio"],
    },
    total=False,
)

InputResponsePartVariant3InputAudio = TypedDict(
    "InputResponsePartVariant3InputAudio",
    {
        "data": Required[str],
        "format": Required[str],
    },
    total=False,
)

InputResponsePartVariant4 = TypedDict(
    "InputResponsePartVariant4",
    {
        "type": Required[Literal["output_text"]],
        "text": Required[str],
        "annotations": Sequence["InputReadonly2"],
        "logprobs": Sequence["InputReadonly2"],
    },
    total=False,
)

InputReadonly2: TypeAlias = dict[str, "InputJsonValue"]

InputJsonValue: TypeAlias = Union[
    None,
    str,
    float,
    Literal[False],
    Literal[True],
    Sequence["InputJsonValue"],
    dict[str, "InputJsonValue"],
]

InputResponsePartVariant5 = TypedDict(
    "InputResponsePartVariant5",
    {
        "type": Required[Literal["refusal"]],
        "refusal": Required[str],
    },
    total=False,
)

InputResponsePartVariant6 = TypedDict(
    "InputResponsePartVariant6",
    {
        "type": Required[Literal["reasoning_text"]],
        "text": Required[str],
    },
    total=False,
)

InputResponsePartVariant7 = TypedDict(
    "InputResponsePartVariant7",
    {
        "type": Required[Literal["output_audio"]],
        "id": str,
        "data": str,
        "transcript": str,
        "expires_at": float,
        "format": str,
    },
    total=False,
)

InputResponseItemVariant1 = TypedDict(
    "InputResponseItemVariant1",
    {
        "type": Required[Literal["function_call"]],
        "id": str,
        "call_id": Required[str],
        "name": Required[str],
        "arguments": Required[str],
        "status": str,
        "namespace": str,
        "caller": Union[None, "InputReadonly2"],
        "extra_content": "InputResponseItemVariant1ExtraContent",
    },
    total=False,
)

InputResponseItemVariant1ExtraContent = TypedDict(
    "InputResponseItemVariant1ExtraContent",
    {
        "google": Required["InputResponseItemVariant1ExtraContentGoogle"],
    },
    total=False,
)

InputResponseItemVariant1ExtraContentGoogle = TypedDict(
    "InputResponseItemVariant1ExtraContentGoogle",
    {
        "thought_signature": Required[str],
    },
    total=False,
)

InputResponseItemVariant2 = TypedDict(
    "InputResponseItemVariant2",
    {
        "type": Required[Literal["function_call_output"]],
        "id": str,
        "call_id": Required[str],
        "output": Required[Union[str, Sequence["InputResponsePart"]]],
        "caller": Union[None, "InputReadonly2"],
        "status": str,
    },
    total=False,
)

InputResponseItemVariant3 = TypedDict(
    "InputResponseItemVariant3",
    {
        "type": Required[Literal["reasoning"]],
        "id": str,
        "summary": Sequence["InputResponseItemVariant3SummaryItem"],
        "content": Sequence["InputResponseItemVariant3ContentItem"],
        "encrypted_content": Union[None, str],
        "status": str,
    },
    total=False,
)

InputResponseItemVariant3SummaryItem = TypedDict(
    "InputResponseItemVariant3SummaryItem",
    {
        "type": Required[Literal["summary_text"]],
        "text": Required[str],
    },
    total=False,
)

InputResponseItemVariant3ContentItem = TypedDict(
    "InputResponseItemVariant3ContentItem",
    {
        "type": Required[Literal["reasoning_text"]],
        "text": Required[str],
    },
    total=False,
)

InputResponseItemVariant4 = TypedDict(
    "InputResponseItemVariant4",
    {
        "type": Required[Literal["item_reference"]],
        "id": Required[str],
    },
    total=False,
)

InputResponseItemVariant5 = TypedDict(
    "InputResponseItemVariant5",
    {
        "type": Required[Literal["custom_tool_call"]],
        "id": str,
        "call_id": Required[str],
        "name": Required[str],
        "input": Required[str],
        "namespace": str,
        "caller": Union[None, "InputReadonly2"],
        "status": str,
    },
    total=False,
)

InputResponseItemVariant6 = TypedDict(
    "InputResponseItemVariant6",
    {
        "type": Required[Literal["custom_tool_call_output"]],
        "id": str,
        "call_id": Required[str],
        "output": Required[Union[str, Sequence["InputResponsePart"]]],
        "caller": Union[None, "InputReadonly2"],
        "status": str,
    },
    total=False,
)

InputResponseItemVariant7 = TypedDict(
    "InputResponseItemVariant7",
    {
        "type": Required["InputHostedItemType"],
        "id": str,
    },
    total=False,
)

InputHostedItemType: TypeAlias = Union[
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

InputResponseRequestStreamOptionsVariant1 = TypedDict(
    "InputResponseRequestStreamOptionsVariant1",
    {
        "include_obfuscation": bool,
        "include_usage": bool,
    },
    total=False,
)

InputResponseRequestConversationVariant2 = TypedDict(
    "InputResponseRequestConversationVariant2",
    {
        "id": Required[str],
    },
    total=False,
)

InputFunctionTool = TypedDict(
    "InputFunctionTool",
    {
        "type": Required[Literal["function"]],
        "name": Required[str],
        "description": Union[None, str],
        "parameters": Union[None, "InputReadonly"],
        "strict": Union[None, Literal[False], Literal[True]],
        "output_schema": Union[None, "InputReadonly"],
        "allowed_callers": Union[None, Sequence[str]],
        "defer_loading": Union[None, Literal[False], Literal[True]],
    },
    total=False,
)

InputReadonly: TypeAlias = dict[str, "InputJsonValue"]

InputResponseMcpTool = TypedDict(
    "InputResponseMcpTool",
    {
        "type": Required[Literal["mcp"]],
        "server_label": Required[str],
        "server_url": str,
        "connector_id": str,
        "authorization": str,
        "headers": "InputReadonly5",
    },
    total=False,
)

InputReadonly5: TypeAlias = dict[str, str]

InputResponseWebSearchTool = TypedDict(
    "InputResponseWebSearchTool",
    {
        "type": Required[Literal["web_search"]],
        "external_web_access": Union[None, Literal[False], Literal[True]],
    },
    total=False,
)

InputResponseRequestToolsVariant1ItemVariant3 = TypedDict(
    "InputResponseRequestToolsVariant1ItemVariant3",
    {
        "type": Required[
            Union[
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
        ],
    },
    total=False,
)

InputResponseRequestToolChoiceVariant4 = TypedDict(
    "InputResponseRequestToolChoiceVariant4",
    {
        "type": Required[Union[Literal["function"], Literal["custom"]]],
        "name": Required[str],
    },
    total=False,
)

InputResponseRequestToolChoiceVariant5 = TypedDict(
    "InputResponseRequestToolChoiceVariant5",
    {
        "type": Required[Literal["mcp"]],
        "server_label": Required[str],
        "name": str,
    },
    total=False,
)

InputResponseRequestToolChoiceVariant6 = TypedDict(
    "InputResponseRequestToolChoiceVariant6",
    {
        "type": Required[
            Union[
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
        ],
    },
    total=False,
)

InputResponseRequestToolChoiceVariant7 = TypedDict(
    "InputResponseRequestToolChoiceVariant7",
    {
        "type": Required[Literal["allowed_tools"]],
        "mode": Required[Union[Literal["auto"], Literal["required"]]],
        "tools": Required[Sequence["InputResponseToolTarget"]],
    },
    total=False,
)

InputResponseToolTarget: TypeAlias = Union[
    "InputResponseToolTargetVariant0",
    "InputResponseToolTargetVariant1",
    "InputResponseToolTargetVariant2",
]

InputResponseToolTargetVariant0 = TypedDict(
    "InputResponseToolTargetVariant0",
    {
        "type": Required[Union[Literal["function"], Literal["custom"]]],
        "name": Required[str],
    },
    total=False,
)

InputResponseToolTargetVariant1 = TypedDict(
    "InputResponseToolTargetVariant1",
    {
        "type": Required[Literal["mcp"]],
        "server_label": Required[str],
        "name": str,
    },
    total=False,
)

InputResponseToolTargetVariant2 = TypedDict(
    "InputResponseToolTargetVariant2",
    {
        "type": Required[
            Union[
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
        ],
    },
    total=False,
)

InputReasoning = TypedDict(
    "InputReasoning",
    {
        "mode": Union[Literal["adaptive"], Literal["manual"]],
        "budget_tokens": Union[None, float],
        "effort": Union[
            None,
            Literal["low"],
            Literal["medium"],
            Literal["high"],
            Literal["none"],
            Literal["minimal"],
            Literal["xhigh"],
            Literal["max"],
        ],
        "summary": Union[None, Literal["auto"], Literal["concise"], Literal["detailed"]],
        "context": Union[None, Literal["auto"], Literal["all_turns"], Literal["current_turn"]],
    },
    total=False,
)

InputResponseRequestTextVariant1 = TypedDict(
    "InputResponseRequestTextVariant1",
    {
        "format": "InputResponseFormat",
        "verbosity": Union[None, Literal["low"], Literal["medium"], Literal["high"]],
    },
    total=False,
)

InputResponseFormat: TypeAlias = Union["InputResponseFormatVariant0", "InputResponseFormatVariant1"]

InputResponseFormatVariant0 = TypedDict(
    "InputResponseFormatVariant0",
    {
        "type": Required[Union[Literal["text"], Literal["json_object"]]],
    },
    total=False,
)

InputResponseFormatVariant1 = TypedDict(
    "InputResponseFormatVariant1",
    {
        "type": Required[Literal["json_schema"]],
        "name": Required[str],
        "schema": Required["InputReadonly"],
        "strict": Union[None, Literal[False], Literal[True]],
        "description": str,
    },
    total=False,
)

InputResponseRequestAudioVariant1 = TypedDict(
    "InputResponseRequestAudioVariant1",
    {
        "voice": str,
        "format": str,
    },
    total=False,
)

InputResponseRequestPromptCacheOptions = TypedDict(
    "InputResponseRequestPromptCacheOptions",
    {
        "mode": Literal["explicit"],
        "ttl": str,
    },
    total=False,
)

InputResponseRequestPromptVariant1 = TypedDict(
    "InputResponseRequestPromptVariant1",
    {
        "id": Required[str],
        "version": str,
        "variables": "InputReadonly6",
    },
    total=False,
)

InputReadonly6: TypeAlias = dict[str, "InputJsonValue"]

InputMessageRequest = TypedDict(
    "InputMessageRequest",
    {
        "task_type": Literal["general"],
        "model": Required[str],
        "messages": Required[Sequence[Union["InputConversationMessage", "InputSystemMessage"]]],
        "max_tokens": float,
        "system": Union[None, str, Sequence["InputMessageTextBlock"]],
        "stream": bool,
        "temperature": float,
        "top_p": float,
        "top_k": Union[None, float],
        "cache_control": Union[None, "InputCacheControl"],
        "stop_sequences": Sequence[str],
        "tools": Sequence[
            Union["InputMessageRequestToolsItemVariant0", "InputMessageRequestToolsItemVariant1"]
        ],
        "mcp_servers": Sequence["InputMessageRequestMcpServersItem"],
        "tool_choice": Union[
            "InputMessageRequestToolChoiceVariant0", "InputMessageRequestToolChoiceVariant1"
        ],
        "thinking": Union[
            "InputMessageRequestThinkingVariant0", "InputMessageRequestThinkingVariant1"
        ],
        "output_config": "InputMessageRequestOutputConfig",
        "metadata": Union[None, "InputReadonly5"],
        "context_management": Union[None, "InputMessageRequestContextManagementVariant1"],
        "speed": Union[Literal["standard"], Literal["fast"]],
        "fallbacks": Union[None, Literal["default"], Sequence["InputMessageFallback"]],
        "fallback_credit_token": Union[None, str, "InputMessageRequestFallbackCreditTokenVariant2"],
        "container": Union[None, str, "InputReadonly2"],
        "service_tier": Union[None, Literal["auto"], Literal["standard_only"]],
        "inference_geo": str,
    },
    total=False,
)

InputConversationMessage = TypedDict(
    "InputConversationMessage",
    {
        "role": Required[Union[Literal["assistant"], Literal["user"]]],
        "content": Required[Union[str, Sequence["InputMessageInputBlock"]]],
    },
    total=False,
)

InputMessageInputBlock: TypeAlias = Union[
    "InputMessageTextBlock",
    "InputMessageInputBlockVariant1",
    "InputMessageInputBlockVariant2",
    "InputMessageInputBlockVariant3",
    "InputMessageInputBlockVariant4",
    "InputMessageInputBlockVariant5",
    "InputMessageInputBlockVariant6",
    "InputMessageInputBlockVariant7",
    "InputMessageInputBlockVariant8",
    "InputMessageInputBlockVariant9",
]

InputMessageTextBlock = TypedDict(
    "InputMessageTextBlock",
    {
        "type": Required[Literal["text"]],
        "text": Required[str],
        "cache_control": "InputCacheControl",
        "citations": Sequence["InputReadonly2"],
    },
    total=False,
)

InputCacheControl = TypedDict(
    "InputCacheControl",
    {
        "type": Required[Literal["ephemeral"]],
        "ttl": str,
    },
    total=False,
)

InputMessageInputBlockVariant1 = TypedDict(
    "InputMessageInputBlockVariant1",
    {
        "type": Required[Literal["server_tool_use"]],
        "id": Required[str],
        "name": Required[Literal["web_search"]],
        "input": Required["InputReadonly2"],
        "cache_control": "InputCacheControl",
        "caller": "InputMessageInputBlockVariant1Caller",
    },
    total=False,
)

InputMessageInputBlockVariant1Caller = TypedDict(
    "InputMessageInputBlockVariant1Caller",
    {
        "type": Required[Literal["direct"]],
    },
    total=False,
)

InputMessageInputBlockVariant2 = TypedDict(
    "InputMessageInputBlockVariant2",
    {
        "type": Required[Literal["web_search_tool_result"]],
        "tool_use_id": Required[str],
        "cache_control": "InputCacheControl",
        "caller": "InputMessageInputBlockVariant2Caller",
        "content": Required[
            Union[
                Sequence["InputMessageInputBlockVariant2ContentVariant0Item"],
                "InputMessageInputBlockVariant2ContentVariant1",
            ]
        ],
    },
    total=False,
)

InputMessageInputBlockVariant2Caller = TypedDict(
    "InputMessageInputBlockVariant2Caller",
    {
        "type": Required[Literal["direct"]],
    },
    total=False,
)

InputMessageInputBlockVariant2ContentVariant0Item = TypedDict(
    "InputMessageInputBlockVariant2ContentVariant0Item",
    {
        "type": Required[Literal["web_search_result"]],
        "url": Required[str],
        "title": Required[str],
        "encrypted_content": Required[str],
        "page_age": Union[None, str],
    },
    total=False,
)

InputMessageInputBlockVariant2ContentVariant1 = TypedDict(
    "InputMessageInputBlockVariant2ContentVariant1",
    {
        "type": Required[Literal["web_search_tool_result_error"]],
        "error_code": Required[str],
    },
    total=False,
)

InputMessageInputBlockVariant3 = TypedDict(
    "InputMessageInputBlockVariant3",
    {
        "type": Required[Literal["thinking"]],
        "thinking": Required[str],
        "signature": str,
    },
    total=False,
)

InputMessageInputBlockVariant4 = TypedDict(
    "InputMessageInputBlockVariant4",
    {
        "type": Required[Literal["redacted_thinking"]],
        "data": Required[str],
    },
    total=False,
)

InputMessageInputBlockVariant5 = TypedDict(
    "InputMessageInputBlockVariant5",
    {
        "type": Required[Literal["tool_use"]],
        "id": Required[str],
        "name": Required[str],
        "input": Required["InputReadonly2"],
        "signature": str,
        "cache_control": "InputCacheControl",
        "caller": "InputMessageInputBlockVariant5Caller",
        "toolset_name": None,
    },
    total=False,
)

InputMessageInputBlockVariant5Caller = TypedDict(
    "InputMessageInputBlockVariant5Caller",
    {
        "type": Required[Literal["direct"]],
    },
    total=False,
)

InputMessageInputBlockVariant6 = TypedDict(
    "InputMessageInputBlockVariant6",
    {
        "type": Required[Literal["fallback"]],
        "from": Required["InputMessageInputBlockVariant6From"],
        "to": Required["InputMessageInputBlockVariant6To"],
        "trigger": Union[None, "InputReadonly2"],
    },
    total=False,
)

InputMessageInputBlockVariant6From = TypedDict(
    "InputMessageInputBlockVariant6From",
    {
        "model": Required[str],
    },
    total=False,
)

InputMessageInputBlockVariant6To = TypedDict(
    "InputMessageInputBlockVariant6To",
    {
        "model": Required[str],
    },
    total=False,
)

InputMessageInputBlockVariant7 = TypedDict(
    "InputMessageInputBlockVariant7",
    {
        "type": Required[Literal["image"]],
        "source": Required["InputMessageMediaSource"],
        "cache_control": "InputCacheControl",
    },
    total=False,
)

InputMessageMediaSource: TypeAlias = Union[
    "InputMessageMediaSourceVariant0",
    "InputMessageMediaSourceVariant1",
    "InputMessageMediaSourceVariant2",
]

InputMessageMediaSourceVariant0 = TypedDict(
    "InputMessageMediaSourceVariant0",
    {
        "type": Required[Literal["base64"]],
        "media_type": Required[str],
        "data": Required[str],
    },
    total=False,
)

InputMessageMediaSourceVariant1 = TypedDict(
    "InputMessageMediaSourceVariant1",
    {
        "type": Required[Literal["url"]],
        "url": Required[str],
    },
    total=False,
)

InputMessageMediaSourceVariant2 = TypedDict(
    "InputMessageMediaSourceVariant2",
    {
        "type": Required[Literal["file"]],
        "file_id": Required[str],
    },
    total=False,
)

InputMessageInputBlockVariant8 = TypedDict(
    "InputMessageInputBlockVariant8",
    {
        "type": Required[Literal["document"]],
        "source": Required[
            Union[
                "InputMessageInputBlockVariant8SourceVariant0",
                "InputMessageInputBlockVariant8SourceVariant1",
                "InputMessageInputBlockVariant8SourceVariant2",
                "InputMessageInputBlockVariant8SourceVariant3",
                "InputMessageInputBlockVariant8SourceVariant4",
            ]
        ],
        "title": Union[None, str],
        "context": Union[None, str],
        "citations": Union[None, "InputMessageInputBlockVariant8CitationsVariant1"],
        "cache_control": "InputCacheControl",
    },
    total=False,
)

InputMessageInputBlockVariant8SourceVariant0 = TypedDict(
    "InputMessageInputBlockVariant8SourceVariant0",
    {
        "type": Required[Literal["base64"]],
        "media_type": Required[str],
        "data": Required[str],
    },
    total=False,
)

InputMessageInputBlockVariant8SourceVariant1 = TypedDict(
    "InputMessageInputBlockVariant8SourceVariant1",
    {
        "type": Required[Literal["url"]],
        "url": Required[str],
    },
    total=False,
)

InputMessageInputBlockVariant8SourceVariant2 = TypedDict(
    "InputMessageInputBlockVariant8SourceVariant2",
    {
        "type": Required[Literal["file"]],
        "file_id": Required[str],
    },
    total=False,
)

InputMessageInputBlockVariant8SourceVariant3 = TypedDict(
    "InputMessageInputBlockVariant8SourceVariant3",
    {
        "type": Required[Literal["text"]],
        "media_type": Required[Literal["text/plain"]],
        "data": Required[str],
    },
    total=False,
)

InputMessageInputBlockVariant8SourceVariant4 = TypedDict(
    "InputMessageInputBlockVariant8SourceVariant4",
    {
        "type": Required[Literal["content"]],
        "content": Required[
            Union[
                str,
                Sequence[
                    Union[
                        "InputMessageInputBlockVariant8SourceVariant4Content9d0699b6",
                        "InputMessageInputBlockVariant8SourceVariant4Contentcb03f1cf",
                    ]
                ],
            ]
        ],
    },
    total=False,
)

InputMessageInputBlockVariant8SourceVariant4Content9d0699b6 = TypedDict(
    "InputMessageInputBlockVariant8SourceVariant4Content9d0699b6",
    {
        "type": Required[Literal["text"]],
        "text": Required[str],
    },
    total=False,
)

InputMessageInputBlockVariant8SourceVariant4Contentcb03f1cf = TypedDict(
    "InputMessageInputBlockVariant8SourceVariant4Contentcb03f1cf",
    {
        "type": Required[Literal["image"]],
        "source": Required["InputMessageMediaSource"],
    },
    total=False,
)

InputMessageInputBlockVariant8CitationsVariant1 = TypedDict(
    "InputMessageInputBlockVariant8CitationsVariant1",
    {
        "enabled": bool,
    },
    total=False,
)

InputMessageInputBlockVariant9 = TypedDict(
    "InputMessageInputBlockVariant9",
    {
        "type": Required[Literal["tool_result"]],
        "tool_use_id": Required[str],
        "content": Union[
            None,
            str,
            Sequence[
                Union[
                    "InputMessageTextBlock",
                    "InputMessageInputBlockVariant9ContentVariant2ItemVariant1",
                    "InputMessageInputBlockVariant9ContentVariant2ItemVariant2",
                ]
            ],
        ],
        "is_error": bool,
        "cache_control": "InputCacheControl",
    },
    total=False,
)

InputMessageInputBlockVariant9ContentVariant2ItemVariant1 = TypedDict(
    "InputMessageInputBlockVariant9ContentVariant2ItemVariant1",
    {
        "type": Required[Literal["image"]],
        "source": Required["InputMessageMediaSource"],
        "cache_control": "InputCacheControl",
    },
    total=False,
)

InputMessageInputBlockVariant9ContentVariant2ItemVariant2 = TypedDict(
    "InputMessageInputBlockVariant9ContentVariant2ItemVariant2",
    {
        "type": Required[Literal["document"]],
        "source": Required[
            Union[
                "InputMessageInputBlockVariant9ContentVariant2ItemVa1490c6bf",
                "InputMessageInputBlockVariant9ContentVariant2ItemVab18903ce",
                "InputMessageInputBlockVariant9ContentVariant2ItemVac22b6bda",
                "InputMessageInputBlockVariant9ContentVariant2ItemVa3d250c3c",
                "InputMessageInputBlockVariant9ContentVariant2ItemVaf596972f",
            ]
        ],
        "title": Union[None, str],
        "context": Union[None, str],
        "citations": Union[None, "InputMessageInputBlockVariant9ContentVariant2ItemVa9538bfad"],
        "cache_control": "InputCacheControl",
    },
    total=False,
)

InputMessageInputBlockVariant9ContentVariant2ItemVa1490c6bf = TypedDict(
    "InputMessageInputBlockVariant9ContentVariant2ItemVa1490c6bf",
    {
        "type": Required[Literal["base64"]],
        "media_type": Required[str],
        "data": Required[str],
    },
    total=False,
)

InputMessageInputBlockVariant9ContentVariant2ItemVab18903ce = TypedDict(
    "InputMessageInputBlockVariant9ContentVariant2ItemVab18903ce",
    {
        "type": Required[Literal["url"]],
        "url": Required[str],
    },
    total=False,
)

InputMessageInputBlockVariant9ContentVariant2ItemVac22b6bda = TypedDict(
    "InputMessageInputBlockVariant9ContentVariant2ItemVac22b6bda",
    {
        "type": Required[Literal["file"]],
        "file_id": Required[str],
    },
    total=False,
)

InputMessageInputBlockVariant9ContentVariant2ItemVa3d250c3c = TypedDict(
    "InputMessageInputBlockVariant9ContentVariant2ItemVa3d250c3c",
    {
        "type": Required[Literal["text"]],
        "media_type": Required[Literal["text/plain"]],
        "data": Required[str],
    },
    total=False,
)

InputMessageInputBlockVariant9ContentVariant2ItemVaf596972f = TypedDict(
    "InputMessageInputBlockVariant9ContentVariant2ItemVaf596972f",
    {
        "type": Required[Literal["content"]],
        "content": Required[
            Union[
                str,
                Sequence[
                    Union[
                        "InputMessageInputBlockVariant9ContentVariant2ItemVa6a361372",
                        "InputMessageInputBlockVariant9ContentVariant2ItemVaa560a28f",
                    ]
                ],
            ]
        ],
    },
    total=False,
)

InputMessageInputBlockVariant9ContentVariant2ItemVa6a361372 = TypedDict(
    "InputMessageInputBlockVariant9ContentVariant2ItemVa6a361372",
    {
        "type": Required[Literal["text"]],
        "text": Required[str],
    },
    total=False,
)

InputMessageInputBlockVariant9ContentVariant2ItemVaa560a28f = TypedDict(
    "InputMessageInputBlockVariant9ContentVariant2ItemVaa560a28f",
    {
        "type": Required[Literal["image"]],
        "source": Required["InputMessageMediaSource"],
    },
    total=False,
)

InputMessageInputBlockVariant9ContentVariant2ItemVa9538bfad = TypedDict(
    "InputMessageInputBlockVariant9ContentVariant2ItemVa9538bfad",
    {
        "enabled": bool,
    },
    total=False,
)

InputSystemMessage = TypedDict(
    "InputSystemMessage",
    {
        "role": Required[Literal["system"]],
        "content": Required[Union[str, Sequence["InputMessageTextBlock"]]],
        "output_config": "InputSystemMessageOutputConfig",
    },
    total=False,
)

InputSystemMessageOutputConfig = TypedDict(
    "InputSystemMessageOutputConfig",
    {
        "effort": Required[
            Union[
                Literal["low"], Literal["medium"], Literal["high"], Literal["xhigh"], Literal["max"]
            ]
        ],
    },
    total=False,
)

InputMessageRequestToolsItemVariant0 = TypedDict(
    "InputMessageRequestToolsItemVariant0",
    {
        "name": Required[str],
        "description": str,
        "input_schema": Required["InputReadonly"],
        "strict": bool,
        "cache_control": "InputCacheControl",
        "eager_input_streaming": bool,
        "defer_loading": bool,
    },
    total=False,
)

InputMessageRequestToolsItemVariant1 = TypedDict(
    "InputMessageRequestToolsItemVariant1",
    {
        "type": Required[
            Union[
                Literal["web_search_20250305"],
                Literal["web_search_20260209"],
                Literal["web_search_20260318"],
            ]
        ],
        "name": Required[Literal["web_search"]],
        "max_uses": float,
        "allowed_domains": Sequence[str],
        "blocked_domains": Sequence[str],
        "cache_control": "InputCacheControl",
    },
    total=False,
)

InputMessageRequestMcpServersItem = TypedDict(
    "InputMessageRequestMcpServersItem",
    {
        "type": Required[Literal["url"]],
        "name": Required[str],
        "url": Required[str],
        "authorization_token": str,
        "tool_configuration": Union[None, "InputReadonly2"],
    },
    total=False,
)

InputMessageRequestToolChoiceVariant0 = TypedDict(
    "InputMessageRequestToolChoiceVariant0",
    {
        "type": Required[Union[Literal["auto"], Literal["none"], Literal["any"]]],
        "disable_parallel_tool_use": bool,
    },
    total=False,
)

InputMessageRequestToolChoiceVariant1 = TypedDict(
    "InputMessageRequestToolChoiceVariant1",
    {
        "type": Required[Literal["tool"]],
        "name": Required[str],
        "disable_parallel_tool_use": bool,
    },
    total=False,
)

InputMessageRequestThinkingVariant0 = TypedDict(
    "InputMessageRequestThinkingVariant0",
    {
        "type": Required[Literal["enabled"]],
        "budget_tokens": Required[float],
        "display": Union[None, Literal["summarized"], Literal["omitted"], Literal["updates"]],
    },
    total=False,
)

InputMessageRequestThinkingVariant1 = TypedDict(
    "InputMessageRequestThinkingVariant1",
    {
        "type": Required[Union[Literal["disabled"], Literal["adaptive"]]],
        "display": Union[None, Literal["summarized"], Literal["omitted"], Literal["updates"]],
    },
    total=False,
)

InputMessageRequestOutputConfig = TypedDict(
    "InputMessageRequestOutputConfig",
    {
        "effort": Union[
            Literal["low"], Literal["medium"], Literal["high"], Literal["xhigh"], Literal["max"]
        ],
        "format": "InputMessageRequestOutputConfigFormat",
    },
    total=False,
)

InputMessageRequestOutputConfigFormat = TypedDict(
    "InputMessageRequestOutputConfigFormat",
    {
        "type": Required[Literal["json_schema"]],
        "schema": Required["InputReadonly"],
    },
    total=False,
)

InputMessageRequestContextManagementVariant1 = TypedDict(
    "InputMessageRequestContextManagementVariant1",
    {
        "edits": Required[Sequence["InputReadonly2"]],
    },
    total=False,
)

InputMessageFallback = TypedDict(
    "InputMessageFallback",
    {
        "model": Required[str],
        "max_tokens": Union[None, float],
        "thinking": Union[
            None,
            "InputMessageFallbackThinkingVariant1",
            "InputMessageFallbackThinkingVariant2",
            "InputMessageFallbackThinkingVariant3",
        ],
        "output_config": Union[None, "InputMessageFallbackOutputConfig"],
        "speed": Union[None, Literal["standard"], Literal["fast"]],
    },
    total=False,
)

InputMessageFallbackThinkingVariant1 = TypedDict(
    "InputMessageFallbackThinkingVariant1",
    {
        "type": Required[Literal["enabled"]],
        "budget_tokens": Required[float],
        "display": Union[None, Literal["summarized"], Literal["omitted"], Literal["updates"]],
        "block_binding": Union[None, "InputMessageFallbackThinkingVariant1BlockBindingVariant1"],
    },
    total=False,
)

InputMessageFallbackThinkingVariant1BlockBindingVariant1 = TypedDict(
    "InputMessageFallbackThinkingVariant1BlockBindingVariant1",
    {
        "prefix_mismatch_behavior": Union[None, Literal["error"], Literal["drop_block"]],
    },
    total=False,
)

InputMessageFallbackThinkingVariant2 = TypedDict(
    "InputMessageFallbackThinkingVariant2",
    {
        "type": Required[Literal["adaptive"]],
        "display": Union[None, Literal["summarized"], Literal["omitted"], Literal["updates"]],
        "block_binding": Union[None, "InputMessageFallbackThinkingVariant2BlockBindingVariant1"],
    },
    total=False,
)

InputMessageFallbackThinkingVariant2BlockBindingVariant1 = TypedDict(
    "InputMessageFallbackThinkingVariant2BlockBindingVariant1",
    {
        "prefix_mismatch_behavior": Union[None, Literal["error"], Literal["drop_block"]],
    },
    total=False,
)

InputMessageFallbackThinkingVariant3 = TypedDict(
    "InputMessageFallbackThinkingVariant3",
    {
        "type": Required[Union[Literal["disabled"], Literal["between_tools"]]],
    },
    total=False,
)

InputMessageFallbackOutputConfig = TypedDict(
    "InputMessageFallbackOutputConfig",
    {
        "effort": Union[
            None,
            Literal["low"],
            Literal["medium"],
            Literal["high"],
            Literal["xhigh"],
            Literal["max"],
        ],
        "format": Union[None, "InputMessageFallbackOutputConfigFormatVariant1"],
        "task_budget": Union[None, "InputMessageFallbackOutputConfigTaskBudgetVariant1"],
    },
    total=False,
)

InputMessageFallbackOutputConfigFormatVariant1 = TypedDict(
    "InputMessageFallbackOutputConfigFormatVariant1",
    {
        "type": Required[Literal["json_schema"]],
        "schema": Required["InputReadonly"],
    },
    total=False,
)

InputMessageFallbackOutputConfigTaskBudgetVariant1 = TypedDict(
    "InputMessageFallbackOutputConfigTaskBudgetVariant1",
    {
        "type": Required[Literal["tokens"]],
        "total": Required[float],
        "remaining": Union[None, float],
    },
    total=False,
)

InputMessageRequestFallbackCreditTokenVariant2 = TypedDict(
    "InputMessageRequestFallbackCreditTokenVariant2",
    {
        "token": Required[str],
        "mode": Union[Literal["strict"], Literal["best_effort"]],
    },
    total=False,
)

InputChatCompletionRequest = TypedDict(
    "InputChatCompletionRequest",
    {
        "task_type": Literal["general"],
        "model": Required[str],
        "messages": Required[Sequence["InputChatMessage"]],
        "stream": bool,
        "stream_options": "InputChatCompletionRequestStreamOptions",
        "web_search_options": Union[None, "InputChatCompletionRequestWebSearchOptionsVariant1"],
        "tools": Sequence[
            Union[
                "InputChatCompletionRequestToolsItemVariant0",
                "InputChatCompletionRequestToolsItemVariant1",
            ]
        ],
        "tool_choice": Union[
            Literal["auto"],
            Literal["none"],
            Literal["required"],
            "InputChatCompletionRequestToolChoiceVariant3",
            "InputChatCompletionRequestToolChoiceVariant4",
        ],
        "parallel_tool_calls": bool,
        "temperature": Union[None, float],
        "top_p": Union[None, float],
        "max_completion_tokens": Union[None, float],
        "max_tokens": Union[None, float],
        "reasoning_effort": Union[
            None,
            Literal["low"],
            Literal["medium"],
            Literal["high"],
            Literal["none"],
            Literal["minimal"],
            Literal["xhigh"],
            Literal["max"],
        ],
        "prompt_cache_key": Union[None, str],
        "response_format": Union[
            "InputChatCompletionRequestResponseFormatVariant0",
            "InputChatCompletionRequestResponseFormatVariant1",
        ],
        "stop": Union[None, str, Sequence[str]],
        "seed": Union[None, float],
        "logprobs": Union[None, Literal[False], Literal[True]],
        "top_logprobs": Union[None, float],
        "logit_bias": Union[None, "InputReadonly3"],
        "frequency_penalty": Union[None, float],
        "presence_penalty": Union[None, float],
        "n": float,
        "user": str,
    },
    total=False,
)

InputChatMessage: TypeAlias = Union[
    "InputChatMessageVariant0", "InputChatMessageVariant1", "InputChatMessageVariant2"
]

InputChatMessageVariant0 = TypedDict(
    "InputChatMessageVariant0",
    {
        "role": Required[Union[Literal["system"], Literal["user"], Literal["developer"]]],
        "content": Required[Union[str, Sequence["InputChatPart"]]],
        "name": str,
        "cache_control": "InputCacheControl",
    },
    total=False,
)

InputChatPart: TypeAlias = Union[
    "InputChatPartVariant0",
    "InputChatPartVariant1",
    "InputChatPartVariant2",
    "InputChatPartVariant3",
]

InputChatPartVariant0 = TypedDict(
    "InputChatPartVariant0",
    {
        "type": Required[Literal["text"]],
        "text": Required[str],
        "cache_control": "InputCacheControl",
    },
    total=False,
)

InputChatPartVariant1 = TypedDict(
    "InputChatPartVariant1",
    {
        "type": Required[Literal["image_url"]],
        "image_url": Required["InputChatPartVariant1ImageUrl"],
    },
    total=False,
)

InputChatPartVariant1ImageUrl = TypedDict(
    "InputChatPartVariant1ImageUrl",
    {
        "url": Required[str],
        "detail": "InputImageDetail",
    },
    total=False,
)

InputImageDetail: TypeAlias = Union[
    Literal["low"], Literal["high"], Literal["auto"], Literal["original"]
]

InputChatPartVariant2 = TypedDict(
    "InputChatPartVariant2",
    {
        "type": Required[Literal["input_audio"]],
        "input_audio": Required["InputChatPartVariant2InputAudio"],
    },
    total=False,
)

InputChatPartVariant2InputAudio = TypedDict(
    "InputChatPartVariant2InputAudio",
    {
        "data": Required[str],
        "format": Required[str],
    },
    total=False,
)

InputChatPartVariant3 = TypedDict(
    "InputChatPartVariant3",
    {
        "type": Required[Literal["file"]],
        "file": Required["InputChatPartVariant3File"],
    },
    total=False,
)

InputChatPartVariant3File = TypedDict(
    "InputChatPartVariant3File",
    {
        "file_id": str,
        "file_data": str,
        "filename": str,
    },
    total=False,
)

InputChatMessageVariant1 = TypedDict(
    "InputChatMessageVariant1",
    {
        "role": Required[Literal["assistant"]],
        "annotations": Sequence["InputChatUrlCitation"],
        "content": Union[None, str, Sequence["InputAssistantChatPart"]],
        "name": str,
        "tool_calls": Sequence[Union["InputFunctionCall", "InputCustomCall"]],
        "refusal": Union[None, str],
        "reasoning_content": Union[None, str],
        "reasoning_details": Sequence["InputChatReasoningDetail"],
        "cache_control": "InputCacheControl",
    },
    total=False,
)

InputChatUrlCitation = TypedDict(
    "InputChatUrlCitation",
    {
        "type": Required[Literal["url_citation"]],
        "url_citation": Required["InputChatUrlCitationUrlCitation"],
    },
    total=False,
)

InputChatUrlCitationUrlCitation = TypedDict(
    "InputChatUrlCitationUrlCitation",
    {
        "url": Required[str],
        "title": Required[str],
        "start_index": Required[float],
        "end_index": Required[float],
    },
    total=False,
)

InputAssistantChatPart: TypeAlias = Union[
    "InputAssistantChatPartVariant0", "InputAssistantChatPartVariant1"
]

InputAssistantChatPartVariant0 = TypedDict(
    "InputAssistantChatPartVariant0",
    {
        "type": Required[Literal["text"]],
        "text": Required[str],
        "cache_control": "InputCacheControl",
    },
    total=False,
)

InputAssistantChatPartVariant1 = TypedDict(
    "InputAssistantChatPartVariant1",
    {
        "type": Required[Literal["refusal"]],
        "refusal": Required[str],
    },
    total=False,
)

InputFunctionCall = TypedDict(
    "InputFunctionCall",
    {
        "id": Required[str],
        "type": Required[Literal["function"]],
        "function": Required["InputFunctionCallFunction"],
    },
    total=False,
)

InputFunctionCallFunction = TypedDict(
    "InputFunctionCallFunction",
    {
        "name": Required[str],
        "arguments": Required[str],
    },
    total=False,
)

InputCustomCall = TypedDict(
    "InputCustomCall",
    {
        "id": Required[str],
        "type": Required[Literal["custom"]],
        "custom": Required["InputCustomCallCustom"],
    },
    total=False,
)

InputCustomCallCustom = TypedDict(
    "InputCustomCallCustom",
    {
        "name": Required[str],
        "input": Required[str],
    },
    total=False,
)

InputChatReasoningDetail = TypedDict(
    "InputChatReasoningDetail",
    {
        "type": Required[
            Union[
                Literal["reasoning.summary"],
                Literal["reasoning.text"],
                Literal["reasoning.encrypted"],
            ]
        ],
        "id": str,
        "format": Required[
            Union[
                Literal["openai-responses-v1"],
                Literal["anthropic-claude-v1"],
                Literal["bedrock-converse-v1"],
            ]
        ],
        "index": Required[float],
        "summary": str,
        "text": str,
        "signature": str,
        "data": str,
        "tokedex": Required["InputChatReasoningDetailTokedex"],
    },
    total=False,
)

InputChatReasoningDetailTokedex = TypedDict(
    "InputChatReasoningDetailTokedex",
    {
        "provider": Required[str],
        "continuation_domain": Required[str],
        "model": Required[str],
    },
    total=False,
)

InputChatMessageVariant2 = TypedDict(
    "InputChatMessageVariant2",
    {
        "role": Required[Literal["tool"]],
        "tool_call_id": Required[str],
        "content": Required[Union[str, Sequence["InputChatPart"]]],
        "name": str,
        "cache_control": "InputCacheControl",
    },
    total=False,
)

InputChatCompletionRequestStreamOptions = TypedDict(
    "InputChatCompletionRequestStreamOptions",
    {
        "include_usage": bool,
        "include_obfuscation": bool,
    },
    total=False,
)

InputChatCompletionRequestWebSearchOptionsVariant1 = TypedDict(
    "InputChatCompletionRequestWebSearchOptionsVariant1",
    {
        "search_context_size": Union[Literal["low"], Literal["medium"], Literal["high"]],
        "user_location": Union[None, "InputChatCompletionRequestWebSearchOptionsVariant1Uc6328d0c"],
    },
    total=False,
)

InputChatCompletionRequestWebSearchOptionsVariant1Uc6328d0c = TypedDict(
    "InputChatCompletionRequestWebSearchOptionsVariant1Uc6328d0c",
    {
        "type": Required[Literal["approximate"]],
        "approximate": Required["InputChatCompletionRequestWebSearchOptionsVariant1U9153ccf8"],
    },
    total=False,
)

InputChatCompletionRequestWebSearchOptionsVariant1U9153ccf8 = TypedDict(
    "InputChatCompletionRequestWebSearchOptionsVariant1U9153ccf8",
    {
        "city": str,
        "country": str,
        "region": str,
        "timezone": str,
    },
    total=False,
)

InputChatCompletionRequestToolsItemVariant0 = TypedDict(
    "InputChatCompletionRequestToolsItemVariant0",
    {
        "type": Required[Literal["function"]],
        "function": Required["InputChatCompletionRequestToolsItemVariant0Function"],
        "cache_control": "InputCacheControl",
    },
    total=False,
)

InputChatCompletionRequestToolsItemVariant0Function = TypedDict(
    "InputChatCompletionRequestToolsItemVariant0Function",
    {
        "name": Required[str],
        "description": Union[None, str],
        "parameters": Union[None, "InputReadonly"],
        "strict": Union[None, Literal[False], Literal[True]],
        "output_schema": Union[None, "InputReadonly"],
        "allowed_callers": Union[None, Sequence[str]],
        "defer_loading": Union[None, Literal[False], Literal[True]],
        "cache_control": "InputCacheControl",
    },
    total=False,
)

InputChatCompletionRequestToolsItemVariant1 = TypedDict(
    "InputChatCompletionRequestToolsItemVariant1",
    {
        "type": Required[Literal["custom"]],
        "custom": Required["InputChatCompletionRequestToolsItemVariant1Custom"],
        "cache_control": "InputCacheControl",
    },
    total=False,
)

InputChatCompletionRequestToolsItemVariant1Custom = TypedDict(
    "InputChatCompletionRequestToolsItemVariant1Custom",
    {
        "name": Required[str],
        "description": str,
        "format": "InputReadonly2",
    },
    total=False,
)

InputChatCompletionRequestToolChoiceVariant3 = TypedDict(
    "InputChatCompletionRequestToolChoiceVariant3",
    {
        "type": Required[Literal["function"]],
        "function": Required["InputChatCompletionRequestToolChoiceVariant3Function"],
    },
    total=False,
)

InputChatCompletionRequestToolChoiceVariant3Function = TypedDict(
    "InputChatCompletionRequestToolChoiceVariant3Function",
    {
        "name": Required[str],
    },
    total=False,
)

InputChatCompletionRequestToolChoiceVariant4 = TypedDict(
    "InputChatCompletionRequestToolChoiceVariant4",
    {
        "type": Required[Literal["custom"]],
        "custom": Required["InputChatCompletionRequestToolChoiceVariant4Custom"],
    },
    total=False,
)

InputChatCompletionRequestToolChoiceVariant4Custom = TypedDict(
    "InputChatCompletionRequestToolChoiceVariant4Custom",
    {
        "name": Required[str],
    },
    total=False,
)

InputChatCompletionRequestResponseFormatVariant0 = TypedDict(
    "InputChatCompletionRequestResponseFormatVariant0",
    {
        "type": Required[Union[Literal["text"], Literal["json_object"]]],
    },
    total=False,
)

InputChatCompletionRequestResponseFormatVariant1 = TypedDict(
    "InputChatCompletionRequestResponseFormatVariant1",
    {
        "type": Required[Literal["json_schema"]],
        "json_schema": Required["InputOmit"],
    },
    total=False,
)

InputOmit = TypedDict(
    "InputOmit",
    {
        "name": Required[str],
        "description": str,
        "strict": Union[None, Literal[False], Literal[True]],
        "schema": Required["InputReadonly"],
    },
    total=False,
)

InputReadonly3: TypeAlias = dict[str, float]

InputGeminiRequest = TypedDict(
    "InputGeminiRequest",
    {
        "task_type": Literal["general"],
        "contents": Required[Sequence["InputGeminiContent"]],
        "systemInstruction": "InputGeminiRequestSysteminstruction",
        "generationConfig": "InputGeminiGenerationConfig",
        "tools": Sequence[
            Union["InputGeminiRequestToolsItemVariant0", "InputGeminiRequestToolsItemVariant1"]
        ],
        "toolConfig": "InputGeminiRequestToolconfig",
        "safetySettings": Sequence["InputGeminiRequestSafetysettingsItem"],
    },
    total=False,
)

InputGeminiContent = TypedDict(
    "InputGeminiContent",
    {
        "role": Union[Literal["model"], Literal["user"]],
        "parts": Required[Sequence["InputGeminiPart"]],
    },
    total=False,
)

InputGeminiPart: TypeAlias = Union[
    "InputGeminiPartVariant0",
    "InputGeminiPartVariant1",
    "InputGeminiPartVariant2",
    "InputGeminiPartVariant3",
    "InputGeminiPartVariant4",
    "InputGeminiPartVariant5",
    "InputGeminiPartVariant6",
    "InputGeminiPartVariant7",
    "InputGeminiPartVariant8",
]

InputGeminiPartVariant0 = TypedDict(
    "InputGeminiPartVariant0",
    {
        "text": Required[str],
        "thought": bool,
        "thoughtSignature": str,
    },
    total=False,
)

InputGeminiPartVariant1 = TypedDict(
    "InputGeminiPartVariant1",
    {
        "inlineData": Required["InputGeminiPartVariant1Inlinedata"],
        "videoMetadata": "InputGeminiVideoMetadata",
        "mediaResolution": "InputGeminiPartMediaResolution",
    },
    total=False,
)

InputGeminiPartVariant1Inlinedata = TypedDict(
    "InputGeminiPartVariant1Inlinedata",
    {
        "mimeType": Required[str],
        "data": Required[str],
    },
    total=False,
)

InputGeminiVideoMetadata = TypedDict(
    "InputGeminiVideoMetadata",
    {
        "fps": float,
        "startOffset": str,
        "endOffset": str,
    },
    total=False,
)

InputGeminiPartMediaResolution = TypedDict(
    "InputGeminiPartMediaResolution",
    {
        "level": Required["InputGeminiMediaResolution"],
    },
    total=False,
)

InputGeminiMediaResolution: TypeAlias = Union[
    Literal["MEDIA_RESOLUTION_UNSPECIFIED"],
    Literal["MEDIA_RESOLUTION_LOW"],
    Literal["MEDIA_RESOLUTION_MEDIUM"],
    Literal["MEDIA_RESOLUTION_HIGH"],
    Literal["MEDIA_RESOLUTION_ULTRA_HIGH"],
]

InputGeminiPartVariant2 = TypedDict(
    "InputGeminiPartVariant2",
    {
        "fileData": Required["InputGeminiPartVariant2Filedata"],
        "videoMetadata": "InputGeminiVideoMetadata",
        "mediaResolution": "InputGeminiPartMediaResolution",
    },
    total=False,
)

InputGeminiPartVariant2Filedata = TypedDict(
    "InputGeminiPartVariant2Filedata",
    {
        "fileUri": Required[str],
        "mimeType": str,
    },
    total=False,
)

InputGeminiPartVariant3 = TypedDict(
    "InputGeminiPartVariant3",
    {
        "functionCall": Required["InputGeminiPartVariant3Functioncall"],
        "thoughtSignature": str,
    },
    total=False,
)

InputGeminiPartVariant3Functioncall = TypedDict(
    "InputGeminiPartVariant3Functioncall",
    {
        "id": str,
        "name": Required[str],
        "args": "InputReadonly",
    },
    total=False,
)

InputGeminiPartVariant4 = TypedDict(
    "InputGeminiPartVariant4",
    {
        "functionResponse": Required["InputGeminiPartVariant4Functionresponse"],
    },
    total=False,
)

InputGeminiPartVariant4Functionresponse = TypedDict(
    "InputGeminiPartVariant4Functionresponse",
    {
        "id": str,
        "name": Required[str],
        "response": Required["InputReadonly"],
    },
    total=False,
)

InputGeminiPartVariant5 = TypedDict(
    "InputGeminiPartVariant5",
    {
        "executableCode": Required["InputGeminiPartVariant5Executablecode"],
        "thoughtSignature": str,
    },
    total=False,
)

InputGeminiPartVariant5Executablecode = TypedDict(
    "InputGeminiPartVariant5Executablecode",
    {
        "id": str,
        "language": Required[str],
        "code": Required[str],
    },
    total=False,
)

InputGeminiPartVariant6 = TypedDict(
    "InputGeminiPartVariant6",
    {
        "codeExecutionResult": Required["InputGeminiPartVariant6Codeexecutionresult"],
        "thoughtSignature": str,
    },
    total=False,
)

InputGeminiPartVariant6Codeexecutionresult = TypedDict(
    "InputGeminiPartVariant6Codeexecutionresult",
    {
        "id": str,
        "outcome": Required[str],
        "output": str,
    },
    total=False,
)

InputGeminiPartVariant7 = TypedDict(
    "InputGeminiPartVariant7",
    {
        "toolCall": Required["InputGeminiPartVariant7Toolcall"],
        "thoughtSignature": str,
    },
    total=False,
)

InputGeminiPartVariant7Toolcall = TypedDict(
    "InputGeminiPartVariant7Toolcall",
    {
        "id": str,
        "toolType": Required[str],
        "args": "InputReadonly",
    },
    total=False,
)

InputGeminiPartVariant8 = TypedDict(
    "InputGeminiPartVariant8",
    {
        "toolResponse": Required["InputGeminiPartVariant8Toolresponse"],
        "thoughtSignature": str,
    },
    total=False,
)

InputGeminiPartVariant8Toolresponse = TypedDict(
    "InputGeminiPartVariant8Toolresponse",
    {
        "id": str,
        "toolType": Required[str],
        "response": "InputReadonly",
    },
    total=False,
)

InputGeminiRequestSysteminstruction = TypedDict(
    "InputGeminiRequestSysteminstruction",
    {
        "role": str,
        "parts": Required[Sequence["InputGeminiRequestSysteminstructionPartsItem"]],
    },
    total=False,
)

InputGeminiRequestSysteminstructionPartsItem = TypedDict(
    "InputGeminiRequestSysteminstructionPartsItem",
    {
        "text": Required[str],
    },
    total=False,
)

InputGeminiGenerationConfig = TypedDict(
    "InputGeminiGenerationConfig",
    {
        "temperature": float,
        "topP": float,
        "topK": float,
        "seed": float,
        "presencePenalty": float,
        "frequencyPenalty": float,
        "maxOutputTokens": float,
        "stopSequences": Sequence[str],
        "candidateCount": float,
        "thinkingConfig": "InputGeminiGenerationConfigThinkingconfig",
        "responseLogprobs": bool,
        "logprobs": float,
        "responseMimeType": str,
        "responseSchema": "InputReadonly",
        "responseJsonSchema": "InputReadonly",
        "responseModalities": Sequence[Literal["TEXT"]],
        "mediaResolution": "InputGeminiMediaResolution",
        "enableEnhancedCivicAnswers": bool,
    },
    total=False,
)

InputGeminiGenerationConfigThinkingconfig = TypedDict(
    "InputGeminiGenerationConfigThinkingconfig",
    {
        "thinkingBudget": float,
        "thinkingLevel": Union[
            Literal["low"],
            Literal["medium"],
            Literal["high"],
            Literal["minimal"],
            Literal["xhigh"],
            Literal["MINIMAL"],
            Literal["LOW"],
            Literal["MEDIUM"],
            Literal["HIGH"],
            Literal["XHIGH"],
        ],
        "includeThoughts": bool,
    },
    total=False,
)

InputGeminiRequestToolsItemVariant0 = TypedDict(
    "InputGeminiRequestToolsItemVariant0",
    {
        "functionDeclarations": Required[
            Sequence["InputGeminiRequestToolsItemVariant0FunctiondeclarationsItem"]
        ],
    },
    total=False,
)

InputGeminiRequestToolsItemVariant0FunctiondeclarationsItem = TypedDict(
    "InputGeminiRequestToolsItemVariant0FunctiondeclarationsItem",
    {
        "name": Required[str],
        "description": str,
        "parameters": Union[None, "InputReadonly"],
        "parametersJsonSchema": Union[None, "InputReadonly"],
    },
    total=False,
)

InputGeminiRequestToolsItemVariant1 = TypedDict(
    "InputGeminiRequestToolsItemVariant1",
    {
        "googleSearch": Required["InputReadonly2"],
    },
    total=False,
)

InputGeminiRequestToolconfig = TypedDict(
    "InputGeminiRequestToolconfig",
    {
        "functionCallingConfig": Required["InputGeminiRequestToolconfigFunctioncallingconfig"],
    },
    total=False,
)

InputGeminiRequestToolconfigFunctioncallingconfig = TypedDict(
    "InputGeminiRequestToolconfigFunctioncallingconfig",
    {
        "mode": Required[Union[Literal["AUTO"], Literal["NONE"], Literal["ANY"]]],
        "allowedFunctionNames": Sequence[str],
    },
    total=False,
)

InputGeminiRequestSafetysettingsItem = TypedDict(
    "InputGeminiRequestSafetysettingsItem",
    {
        "category": Required[str],
        "threshold": Required[str],
    },
    total=False,
)
ResponseRequestTaskType: TypeAlias = Literal["general"]

ResponseRequestInput: TypeAlias = Union[str, Sequence["InputResponseItem"]]

ResponseRequestInstructions: TypeAlias = Union[None, str, Sequence["InputResponseItem"]]

ResponseRequestStreamOptions: TypeAlias = Union[None, "InputResponseRequestStreamOptionsVariant1"]

ResponseRequestStore: TypeAlias = Union[None, Literal[False], Literal[True]]

ResponseRequestPreviousResponseId: TypeAlias = Union[None, str]

ResponseRequestConversation: TypeAlias = Union[
    None, str, "InputResponseRequestConversationVariant2"
]

ResponseRequestBackground: TypeAlias = Union[None, Literal[False], Literal[True]]

ResponseRequestTools: TypeAlias = Union[
    None,
    Sequence[
        Union[
            "InputFunctionTool",
            "InputResponseMcpTool",
            "InputResponseWebSearchTool",
            "InputResponseRequestToolsVariant1ItemVariant3",
        ]
    ],
]

ResponseRequestToolChoice: TypeAlias = Union[
    None,
    Literal["auto"],
    Literal["none"],
    Literal["required"],
    "InputResponseRequestToolChoiceVariant4",
    "InputResponseRequestToolChoiceVariant5",
    "InputResponseRequestToolChoiceVariant6",
    "InputResponseRequestToolChoiceVariant7",
]

ResponseRequestParallelToolCalls: TypeAlias = Union[None, Literal[False], Literal[True]]

ResponseRequestMaxToolCalls: TypeAlias = Union[None, float]

ResponseRequestTemperature: TypeAlias = Union[None, float]

ResponseRequestTopP: TypeAlias = Union[None, float]

ResponseRequestMaxOutputTokens: TypeAlias = Union[None, float]

ResponseRequestReasoning: TypeAlias = Union[None, "InputReasoning"]

ResponseRequestText: TypeAlias = Union[None, "InputResponseRequestTextVariant1"]

ResponseRequestInclude: TypeAlias = Union[None, Sequence[str]]

ResponseRequestTopLogprobs: TypeAlias = Union[None, float]

ResponseRequestMetadata: TypeAlias = Union[None, "InputReadonly5"]

ResponseRequestServiceTier: TypeAlias = Union[None, str]

ResponseRequestContextManagement: TypeAlias = Union[None, Sequence["InputReadonly2"]]

ResponseRequestModalities: TypeAlias = Union[
    None, Sequence[Union[Literal["text"], Literal["audio"]]]
]

ResponseRequestAudio: TypeAlias = Union[None, "InputResponseRequestAudioVariant1"]

ResponseRequestSeed: TypeAlias = Union[None, float]

ResponseRequestTruncation: TypeAlias = Union[None, Literal["auto"], Literal["disabled"]]

ResponseRequestPromptCacheKey: TypeAlias = Union[None, str]

ResponseRequestPromptCacheRetention: TypeAlias = Union[None, str]

ResponseRequestPromptCacheOptions: TypeAlias = "InputResponseRequestPromptCacheOptions"

ResponseRequestUser: TypeAlias = Union[None, str]

ResponseRequestSafetyIdentifier: TypeAlias = Union[None, str]

ResponseRequestPrompt: TypeAlias = Union[None, "InputResponseRequestPromptVariant1"]

ResponseRequestModeration: TypeAlias = Union[None, "InputReadonly2"]


class ResponsesOptions(CommonCallKeywordOptions, total=False):
    """Generated Responses keywords and shared call controls."""

    task_type: ResponseRequestTaskType
    instructions: ResponseRequestInstructions
    stream_options: ResponseRequestStreamOptions
    store: ResponseRequestStore
    previous_response_id: ResponseRequestPreviousResponseId
    conversation: ResponseRequestConversation
    background: ResponseRequestBackground
    tools: ResponseRequestTools
    tool_choice: ResponseRequestToolChoice
    parallel_tool_calls: ResponseRequestParallelToolCalls
    max_tool_calls: ResponseRequestMaxToolCalls
    temperature: ResponseRequestTemperature
    top_p: ResponseRequestTopP
    max_output_tokens: ResponseRequestMaxOutputTokens
    reasoning: ResponseRequestReasoning
    text: ResponseRequestText
    include: ResponseRequestInclude
    top_logprobs: ResponseRequestTopLogprobs
    metadata: ResponseRequestMetadata
    service_tier: ResponseRequestServiceTier
    context_management: ResponseRequestContextManagement
    modalities: ResponseRequestModalities
    audio: ResponseRequestAudio
    seed: ResponseRequestSeed
    truncation: ResponseRequestTruncation
    prompt_cache_key: ResponseRequestPromptCacheKey
    prompt_cache_retention: ResponseRequestPromptCacheRetention
    prompt_cache_options: ResponseRequestPromptCacheOptions
    user: ResponseRequestUser
    safety_identifier: ResponseRequestSafetyIdentifier
    prompt: ResponseRequestPrompt
    moderation: ResponseRequestModeration
    extra_headers: Mapping[str, str] | None
    extra_body: dict[str, Any]


MessageRequestTaskType: TypeAlias = Literal["general"]

MessageRequestMessages: TypeAlias = Sequence[
    Union["InputConversationMessage", "InputSystemMessage"]
]

MessageRequestMaxTokens: TypeAlias = float

MessageRequestSystem: TypeAlias = Union[None, str, Sequence["InputMessageTextBlock"]]

MessageRequestTemperature: TypeAlias = float

MessageRequestTopP: TypeAlias = float

MessageRequestTopK: TypeAlias = Union[None, float]

MessageRequestCacheControl: TypeAlias = Union[None, "InputCacheControl"]

MessageRequestStopSequences: TypeAlias = Sequence[str]

MessageRequestTools: TypeAlias = Sequence[
    Union["InputMessageRequestToolsItemVariant0", "InputMessageRequestToolsItemVariant1"]
]

MessageRequestMcpServers: TypeAlias = Sequence["InputMessageRequestMcpServersItem"]

MessageRequestToolChoice: TypeAlias = Union[
    "InputMessageRequestToolChoiceVariant0", "InputMessageRequestToolChoiceVariant1"
]

MessageRequestThinking: TypeAlias = Union[
    "InputMessageRequestThinkingVariant0", "InputMessageRequestThinkingVariant1"
]

MessageRequestOutputConfig: TypeAlias = "InputMessageRequestOutputConfig"

MessageRequestMetadata: TypeAlias = Union[None, "InputReadonly5"]

MessageRequestContextManagement: TypeAlias = Union[
    None, "InputMessageRequestContextManagementVariant1"
]

MessageRequestSpeed: TypeAlias = Union[Literal["standard"], Literal["fast"]]

MessageRequestFallbacks: TypeAlias = Union[
    None, Literal["default"], Sequence["InputMessageFallback"]
]

MessageRequestFallbackCreditToken: TypeAlias = Union[
    None, str, "InputMessageRequestFallbackCreditTokenVariant2"
]

MessageRequestContainer: TypeAlias = Union[None, str, "InputReadonly2"]

MessageRequestServiceTier: TypeAlias = Union[None, Literal["auto"], Literal["standard_only"]]

MessageRequestInferenceGeo: TypeAlias = str


class MessagesOptions(CommonCallKeywordOptions, total=False):
    """Generated Messages keywords and shared call controls."""

    task_type: MessageRequestTaskType
    system: MessageRequestSystem
    temperature: MessageRequestTemperature
    top_p: MessageRequestTopP
    top_k: MessageRequestTopK
    cache_control: MessageRequestCacheControl
    stop_sequences: MessageRequestStopSequences
    tools: MessageRequestTools
    mcp_servers: MessageRequestMcpServers
    tool_choice: MessageRequestToolChoice
    thinking: MessageRequestThinking
    output_config: MessageRequestOutputConfig
    metadata: MessageRequestMetadata
    context_management: MessageRequestContextManagement
    speed: MessageRequestSpeed
    fallbacks: MessageRequestFallbacks
    fallback_credit_token: MessageRequestFallbackCreditToken
    container: MessageRequestContainer
    service_tier: MessageRequestServiceTier
    inference_geo: MessageRequestInferenceGeo
    extra_headers: Mapping[str, str] | None
    extra_body: dict[str, Any]


ChatCompletionRequestTaskType: TypeAlias = Literal["general"]

ChatCompletionRequestMessages: TypeAlias = Sequence["InputChatMessage"]

ChatCompletionRequestStreamOptions: TypeAlias = "InputChatCompletionRequestStreamOptions"

ChatCompletionRequestWebSearchOptions: TypeAlias = Union[
    None, "InputChatCompletionRequestWebSearchOptionsVariant1"
]

ChatCompletionRequestTools: TypeAlias = Sequence[
    Union[
        "InputChatCompletionRequestToolsItemVariant0", "InputChatCompletionRequestToolsItemVariant1"
    ]
]

ChatCompletionRequestToolChoice: TypeAlias = Union[
    Literal["auto"],
    Literal["none"],
    Literal["required"],
    "InputChatCompletionRequestToolChoiceVariant3",
    "InputChatCompletionRequestToolChoiceVariant4",
]

ChatCompletionRequestParallelToolCalls: TypeAlias = bool

ChatCompletionRequestTemperature: TypeAlias = Union[None, float]

ChatCompletionRequestTopP: TypeAlias = Union[None, float]

ChatCompletionRequestMaxCompletionTokens: TypeAlias = Union[None, float]

ChatCompletionRequestMaxTokens: TypeAlias = Union[None, float]

ChatCompletionRequestReasoningEffort: TypeAlias = Union[
    None,
    Literal["low"],
    Literal["medium"],
    Literal["high"],
    Literal["none"],
    Literal["minimal"],
    Literal["xhigh"],
    Literal["max"],
]

ChatCompletionRequestPromptCacheKey: TypeAlias = Union[None, str]

ChatCompletionRequestResponseFormat: TypeAlias = Union[
    "InputChatCompletionRequestResponseFormatVariant0",
    "InputChatCompletionRequestResponseFormatVariant1",
]

ChatCompletionRequestStop: TypeAlias = Union[None, str, Sequence[str]]

ChatCompletionRequestSeed: TypeAlias = Union[None, float]

ChatCompletionRequestLogprobs: TypeAlias = Union[None, Literal[False], Literal[True]]

ChatCompletionRequestTopLogprobs: TypeAlias = Union[None, float]

ChatCompletionRequestLogitBias: TypeAlias = Union[None, "InputReadonly3"]

ChatCompletionRequestFrequencyPenalty: TypeAlias = Union[None, float]

ChatCompletionRequestPresencePenalty: TypeAlias = Union[None, float]

ChatCompletionRequestN: TypeAlias = float

ChatCompletionRequestUser: TypeAlias = str


class ChatCompletionsOptions(CommonCallKeywordOptions, total=False):
    """Generated ChatCompletions keywords and shared call controls."""

    task_type: ChatCompletionRequestTaskType
    stream_options: ChatCompletionRequestStreamOptions
    web_search_options: ChatCompletionRequestWebSearchOptions
    tools: ChatCompletionRequestTools
    tool_choice: ChatCompletionRequestToolChoice
    parallel_tool_calls: ChatCompletionRequestParallelToolCalls
    temperature: ChatCompletionRequestTemperature
    top_p: ChatCompletionRequestTopP
    max_completion_tokens: ChatCompletionRequestMaxCompletionTokens
    max_tokens: ChatCompletionRequestMaxTokens
    reasoning_effort: ChatCompletionRequestReasoningEffort
    prompt_cache_key: ChatCompletionRequestPromptCacheKey
    response_format: ChatCompletionRequestResponseFormat
    stop: ChatCompletionRequestStop
    seed: ChatCompletionRequestSeed
    logprobs: ChatCompletionRequestLogprobs
    top_logprobs: ChatCompletionRequestTopLogprobs
    logit_bias: ChatCompletionRequestLogitBias
    frequency_penalty: ChatCompletionRequestFrequencyPenalty
    presence_penalty: ChatCompletionRequestPresencePenalty
    n: ChatCompletionRequestN
    user: ChatCompletionRequestUser
    extra_headers: Mapping[str, str] | None
    extra_body: dict[str, Any]


GeminiRequestTaskType: TypeAlias = Literal["general"]

GeminiRequestContents: TypeAlias = Sequence["InputGeminiContent"]

GeminiRequestSysteminstruction: TypeAlias = "InputGeminiRequestSysteminstruction"

GeminiRequestGenerationconfig: TypeAlias = "InputGeminiGenerationConfig"

GeminiRequestTools: TypeAlias = Sequence[
    Union["InputGeminiRequestToolsItemVariant0", "InputGeminiRequestToolsItemVariant1"]
]

GeminiRequestToolconfig: TypeAlias = "InputGeminiRequestToolconfig"

GeminiRequestSafetysettings: TypeAlias = Sequence["InputGeminiRequestSafetysettingsItem"]


class GeminiOptions(CommonCallKeywordOptions, total=False):
    """Generated Gemini keywords and shared call controls."""

    task_type: GeminiRequestTaskType
    system_instruction: GeminiRequestSysteminstruction
    generation_config: GeminiRequestGenerationconfig
    tools: GeminiRequestTools
    tool_config: GeminiRequestToolconfig
    safety_settings: GeminiRequestSafetysettings
    extra_headers: Mapping[str, str] | None
    extra_body: dict[str, Any]
