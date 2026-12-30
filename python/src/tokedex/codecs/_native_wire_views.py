"""Generated native wire views. Regenerate using the upstream aa-router tooling."""
# Generated from conformance/native-wire.v1.json; do not edit.

# Functional TypedDicts retain protocol keywords; Union retains forward references.
# ruff: noqa: UP007, UP013
from typing import Any, Literal, Required, TypeAlias, Union

from typing_extensions import TypedDict

NativeChatCompletionRequest = TypedDict(
    "NativeChatCompletionRequest",
    {
        "task_type": Literal["general"],
        "model": Required[str],
        "messages": Required[list["NativeChatMessage"]],
        "stream": bool,
        "stream_options": "NativeChatCompletionRequestStreamOptions",
        "web_search_options": Union[None, "NativeChatCompletionRequestWebSearchOptionsVariant1"],
        "tools": list[
            Union[
                "NativeChatCompletionRequestToolsItemVariant0",
                "NativeChatCompletionRequestToolsItemVariant1",
            ]
        ],
        "tool_choice": Union[
            Literal["auto"],
            Literal["none"],
            Literal["required"],
            "NativeChatCompletionRequestToolChoiceVariant3",
            "NativeChatCompletionRequestToolChoiceVariant4",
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
            "NativeChatCompletionRequestResponseFormatVariant0",
            "NativeChatCompletionRequestResponseFormatVariant1",
        ],
        "stop": Union[None, str, list[str]],
        "seed": Union[None, float],
        "logprobs": Union[None, Literal[False], Literal[True]],
        "top_logprobs": Union[None, float],
        "logit_bias": Union[None, "NativeReadonly3"],
        "frequency_penalty": Union[None, float],
        "presence_penalty": Union[None, float],
        "n": float,
        "user": str,
    },
    total=False,
)

NativeChatCompletionRequestStreamOptions = TypedDict(
    "NativeChatCompletionRequestStreamOptions",
    {
        "include_usage": bool,
        "include_obfuscation": bool,
    },
    total=False,
)

NativeChatCompletionRequestWebSearchOptionsVariant1 = TypedDict(
    "NativeChatCompletionRequestWebSearchOptionsVariant1",
    {
        "search_context_size": Union[Literal["low"], Literal["medium"], Literal["high"]],
        "user_location": Union[
            None, "NativeChatCompletionRequestWebSearchOptionsVariant1Uc6328d0c"
        ],
    },
    total=False,
)

NativeChatCompletionRequestWebSearchOptionsVariant1Uc6328d0c = TypedDict(
    "NativeChatCompletionRequestWebSearchOptionsVariant1Uc6328d0c",
    {
        "type": Required[Literal["approximate"]],
        "approximate": Required["NativeChatCompletionRequestWebSearchOptionsVariant1U9153ccf8"],
    },
    total=False,
)

NativeChatCompletionRequestWebSearchOptionsVariant1U9153ccf8 = TypedDict(
    "NativeChatCompletionRequestWebSearchOptionsVariant1U9153ccf8",
    {
        "city": str,
        "country": str,
        "region": str,
        "timezone": str,
    },
    total=False,
)

NativeChatCompletionRequestToolsItemVariant0 = TypedDict(
    "NativeChatCompletionRequestToolsItemVariant0",
    {
        "type": Required[Literal["function"]],
        "function": Required["NativeChatCompletionRequestToolsItemVariant0Function"],
        "cache_control": "NativeCacheControl",
    },
    total=False,
)

NativeChatCompletionRequestToolsItemVariant0Function = TypedDict(
    "NativeChatCompletionRequestToolsItemVariant0Function",
    {
        "name": Required[str],
        "description": Union[None, str],
        "parameters": Union[None, "NativeReadonly"],
        "strict": Union[None, Literal[False], Literal[True]],
        "output_schema": Union[None, "NativeReadonly"],
        "allowed_callers": Union[None, list[str]],
        "defer_loading": Union[None, Literal[False], Literal[True]],
        "cache_control": "NativeCacheControl",
    },
    total=False,
)

NativeChatCompletionRequestToolsItemVariant1 = TypedDict(
    "NativeChatCompletionRequestToolsItemVariant1",
    {
        "type": Required[Literal["custom"]],
        "custom": Required["NativeChatCompletionRequestToolsItemVariant1Custom"],
        "cache_control": "NativeCacheControl",
    },
    total=False,
)

NativeChatCompletionRequestToolsItemVariant1Custom = TypedDict(
    "NativeChatCompletionRequestToolsItemVariant1Custom",
    {
        "name": Required[str],
        "description": str,
        "format": "NativeReadonly2",
    },
    total=False,
)

NativeChatCompletionRequestToolChoiceVariant3 = TypedDict(
    "NativeChatCompletionRequestToolChoiceVariant3",
    {
        "type": Required[Literal["function"]],
        "function": Required["NativeChatCompletionRequestToolChoiceVariant3Function"],
    },
    total=False,
)

NativeChatCompletionRequestToolChoiceVariant3Function = TypedDict(
    "NativeChatCompletionRequestToolChoiceVariant3Function",
    {
        "name": Required[str],
    },
    total=False,
)

NativeChatCompletionRequestToolChoiceVariant4 = TypedDict(
    "NativeChatCompletionRequestToolChoiceVariant4",
    {
        "type": Required[Literal["custom"]],
        "custom": Required["NativeChatCompletionRequestToolChoiceVariant4Custom"],
    },
    total=False,
)

NativeChatCompletionRequestToolChoiceVariant4Custom = TypedDict(
    "NativeChatCompletionRequestToolChoiceVariant4Custom",
    {
        "name": Required[str],
    },
    total=False,
)

NativeChatCompletionRequestResponseFormatVariant0 = TypedDict(
    "NativeChatCompletionRequestResponseFormatVariant0",
    {
        "type": Required[Union[Literal["text"], Literal["json_object"]]],
    },
    total=False,
)

NativeChatCompletionRequestResponseFormatVariant1 = TypedDict(
    "NativeChatCompletionRequestResponseFormatVariant1",
    {
        "type": Required[Literal["json_schema"]],
        "json_schema": Required["NativeOmit"],
    },
    total=False,
)

NativeChatCompletion = TypedDict(
    "NativeChatCompletion",
    {
        "object": Required[Literal["chat.completion"]],
        "id": Required[str],
        "created": Required[float],
        "model": Required[str],
        "usage": "NativeWireUsage",
        "x-tokedex-fidelity-v1": "NativeFidelityDecision",
        "choices": Required[list["NativeChatCompletionChoicesItem"]],
    },
    total=False,
)

NativeChatCompletionChoicesItem = TypedDict(
    "NativeChatCompletionChoicesItem",
    {
        "index": Required[float],
        "finish_reason": Required[str],
        "logprobs": Required[Union[None, "NativeReadonly4"]],
        "message": Required["NativeChatCompletionChoicesItemMessage"],
    },
    total=False,
)

NativeChatCompletionChoicesItemMessage = TypedDict(
    "NativeChatCompletionChoicesItemMessage",
    {
        "role": Required[Literal["assistant"]],
        "content": Required[Union[None, str]],
        "refusal": str,
        "reasoning_content": str,
        "tool_calls": list["NativePublicWireToolCall"],
        "reasoning_details": list["NativeChatReasoningDetail"],
        "annotations": list["NativeChatUrlCitation"],
    },
    total=False,
)

NativeChatCompletionChunk = TypedDict(
    "NativeChatCompletionChunk",
    {
        "id": Required[str],
        "object": Required[Literal["chat.completion.chunk"]],
        "created": Required[float],
        "model": Required[str],
        "choices": Required[list["NativeChatCompletionChunkChoicesItem"]],
        "usage": Union[None, "NativeWireUsage"],
        "x-tokedex-fidelity-v1": "NativeFidelityDecision",
    },
    total=False,
)

NativeChatCompletionChunkChoicesItem = TypedDict(
    "NativeChatCompletionChunkChoicesItem",
    {
        "index": Required[float],
        "delta": Required["NativeChatCompletionChunkChoicesItemDelta"],
        "finish_reason": Required[Union[None, str]],
        "logprobs": Union[None, "NativeReadonly2"],
    },
    total=False,
)

NativeChatCompletionChunkChoicesItemDelta = TypedDict(
    "NativeChatCompletionChunkChoicesItemDelta",
    {
        "role": Literal["assistant"],
        "content": Union[None, str],
        "refusal": str,
        "reasoning_content": str,
        "reasoning_details": list["NativeChatReasoningDetail"],
        "annotations": list["NativeChatUrlCitation"],
        "tool_calls": list["NativeChatCompletionChunkChoicesItemDeltaToolCallsItem"],
    },
    total=False,
)

NativeChatCompletionChunkChoicesItemDeltaToolCallsItem = TypedDict(
    "NativeChatCompletionChunkChoicesItemDeltaToolCallsItem",
    {
        "index": Required[float],
        "id": str,
        "type": Union[Literal["function"], Literal["custom"]],
        "function": "NativeChatCompletionChunkChoicesItemDeltaToolCallsItemFunction",
        "custom": "NativeChatCompletionChunkChoicesItemDeltaToolCallsItemCustom",
    },
    total=False,
)

NativeChatCompletionChunkChoicesItemDeltaToolCallsItemFunction = TypedDict(
    "NativeChatCompletionChunkChoicesItemDeltaToolCallsItemFunction",
    {
        "name": str,
        "arguments": str,
    },
    total=False,
)

NativeChatCompletionChunkChoicesItemDeltaToolCallsItemCustom = TypedDict(
    "NativeChatCompletionChunkChoicesItemDeltaToolCallsItemCustom",
    {
        "name": str,
        "input": str,
    },
    total=False,
)

NativeResponseRequest = TypedDict(
    "NativeResponseRequest",
    {
        "task_type": Literal["general"],
        "model": Required[str],
        "input": Union[str, list["NativeResponseItem"]],
        "instructions": Union[None, str, list["NativeResponseItem"]],
        "stream": bool,
        "stream_options": Union[None, "NativeResponseRequestStreamOptionsVariant1"],
        "store": Union[None, Literal[False], Literal[True]],
        "previous_response_id": Union[None, str],
        "conversation": Union[None, str, "NativeResponseRequestConversationVariant2"],
        "background": Union[None, Literal[False], Literal[True]],
        "tools": Union[
            None,
            list[
                Union[
                    "NativeFunctionTool",
                    "NativeResponseMcpTool",
                    "NativeResponseWebSearchTool",
                    "NativeResponseRequestToolsVariant1ItemVariant3",
                ]
            ],
        ],
        "tool_choice": Union[
            None,
            Literal["auto"],
            Literal["none"],
            Literal["required"],
            "NativeResponseRequestToolChoiceVariant4",
            "NativeResponseRequestToolChoiceVariant5",
            "NativeResponseRequestToolChoiceVariant6",
            "NativeResponseRequestToolChoiceVariant7",
        ],
        "parallel_tool_calls": Union[None, Literal[False], Literal[True]],
        "max_tool_calls": Union[None, float],
        "temperature": Union[None, float],
        "top_p": Union[None, float],
        "max_output_tokens": Union[None, float],
        "reasoning": Union[None, "NativeReasoning"],
        "text": Union[None, "NativeResponseRequestTextVariant1"],
        "include": Union[None, list[str]],
        "top_logprobs": Union[None, float],
        "metadata": Union[None, "NativeReadonly5"],
        "service_tier": Union[None, str],
        "context_management": Union[None, list["NativeReadonly2"]],
        "modalities": Union[None, list[Union[Literal["text"], Literal["audio"]]]],
        "audio": Union[None, "NativeResponseRequestAudioVariant1"],
        "seed": Union[None, float],
        "truncation": Union[None, Literal["auto"], Literal["disabled"]],
        "prompt_cache_key": Union[None, str],
        "prompt_cache_retention": Union[None, str],
        "prompt_cache_options": "NativeResponseRequestPromptCacheOptions",
        "user": Union[None, str],
        "safety_identifier": Union[None, str],
        "prompt": Union[None, "NativeResponseRequestPromptVariant1"],
        "moderation": Union[None, "NativeReadonly2"],
    },
    total=False,
)

NativeResponseRequestStreamOptionsVariant1 = TypedDict(
    "NativeResponseRequestStreamOptionsVariant1",
    {
        "include_obfuscation": bool,
        "include_usage": bool,
    },
    total=False,
)

NativeResponseRequestConversationVariant2 = TypedDict(
    "NativeResponseRequestConversationVariant2",
    {
        "id": Required[str],
    },
    total=False,
)

NativeResponseRequestToolsVariant1ItemVariant3 = TypedDict(
    "NativeResponseRequestToolsVariant1ItemVariant3",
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

NativeResponseRequestToolChoiceVariant4 = TypedDict(
    "NativeResponseRequestToolChoiceVariant4",
    {
        "type": Required[Union[Literal["function"], Literal["custom"]]],
        "name": Required[str],
    },
    total=False,
)

NativeResponseRequestToolChoiceVariant5 = TypedDict(
    "NativeResponseRequestToolChoiceVariant5",
    {
        "type": Required[Literal["mcp"]],
        "server_label": Required[str],
        "name": str,
    },
    total=False,
)

NativeResponseRequestToolChoiceVariant6 = TypedDict(
    "NativeResponseRequestToolChoiceVariant6",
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

NativeResponseRequestToolChoiceVariant7 = TypedDict(
    "NativeResponseRequestToolChoiceVariant7",
    {
        "type": Required[Literal["allowed_tools"]],
        "mode": Required[Union[Literal["auto"], Literal["required"]]],
        "tools": Required[list["NativeResponseToolTarget"]],
    },
    total=False,
)

NativeResponseRequestTextVariant1 = TypedDict(
    "NativeResponseRequestTextVariant1",
    {
        "format": "NativeResponseFormat",
        "verbosity": Union[None, Literal["low"], Literal["medium"], Literal["high"]],
    },
    total=False,
)

NativeResponseRequestAudioVariant1 = TypedDict(
    "NativeResponseRequestAudioVariant1",
    {
        "voice": str,
        "format": str,
    },
    total=False,
)

NativeResponseRequestPromptCacheOptions = TypedDict(
    "NativeResponseRequestPromptCacheOptions",
    {
        "mode": Literal["explicit"],
        "ttl": str,
    },
    total=False,
)

NativeResponseRequestPromptVariant1 = TypedDict(
    "NativeResponseRequestPromptVariant1",
    {
        "id": Required[str],
        "version": str,
        "variables": "NativeReadonly6",
    },
    total=False,
)

NativeResponseObject = TypedDict(
    "NativeResponseObject",
    {
        "id": Required[str],
        "object": Required[Literal["response"]],
        "created_at": Required[float],
        "completed_at": Union[None, float],
        "model": Required[str],
        "status": Required[
            Union[
                Literal["queued"],
                Literal["in_progress"],
                Literal["completed"],
                Literal["incomplete"],
                Literal["failed"],
                Literal["cancelled"],
            ]
        ],
        "output": Required[
            list[
                Union[
                    "NativeResponseObjectOutputItemVariant0",
                    "NativeResponseObjectOutputItemVariant1",
                    "NativeResponseObjectOutputItemVariant2",
                    "NativeResponseObjectOutputItemVariant3",
                    "NativeResponseObjectOutputItemVariant4",
                    "NativeResponseObjectOutputItemVariant5",
                    "NativeResponseObjectOutputItemVariant6",
                    "NativeResponseObjectOutputItemVariant7",
                ]
            ]
        ],
        "usage": Union[None, "NativeResponseObjectUsageVariant1"],
        "error": Union[None, "NativeResponseObjectErrorVariant1"],
        "incomplete_details": Union[None, "NativeResponseObjectIncompleteDetailsVariant1"],
        "previous_response_id": Union[None, str],
        "x-tokedex-fidelity-v1": "NativeFidelityDecision",
        "tools": Union[
            None,
            list[
                Union[
                    "NativeFunctionTool",
                    "NativeResponseMcpTool",
                    "NativeResponseWebSearchTool",
                    "NativeResponseObjectToolsVariant1ItemVariant3",
                ]
            ],
        ],
        "tool_choice": Union[
            None,
            Literal["auto"],
            Literal["none"],
            Literal["required"],
            "NativeResponseObjectToolChoiceVariant4",
            "NativeResponseObjectToolChoiceVariant5",
            "NativeResponseObjectToolChoiceVariant6",
            "NativeResponseObjectToolChoiceVariant7",
        ],
        "context_management": Union[None, list["NativeReadonly2"]],
        "text": Union[None, "NativeResponseObjectTextVariant1"],
        "audio": Union[None, "NativeResponseObjectAudioVariant1"],
        "instructions": Union[None, str, list["NativeResponseItem"]],
        "store": Union[None, Literal[False], Literal[True]],
        "conversation": Union[None, str, "NativeResponseObjectConversationVariant2"],
        "background": Union[None, Literal[False], Literal[True]],
        "parallel_tool_calls": Union[None, Literal[False], Literal[True]],
        "max_tool_calls": Union[None, float],
        "temperature": Union[None, float],
        "top_p": Union[None, float],
        "max_output_tokens": Union[None, float],
        "reasoning": Union[None, "NativeReasoning"],
        "include": Union[None, list[str]],
        "top_logprobs": Union[None, float],
        "metadata": Union[None, "NativeReadonly5"],
        "service_tier": Union[None, str],
        "modalities": Union[None, list[Union[Literal["text"], Literal["audio"]]]],
        "seed": Union[None, float],
        "truncation": Union[None, Literal["auto"], Literal["disabled"]],
        "prompt_cache_key": Union[None, str],
        "prompt_cache_retention": Union[None, str],
        "prompt_cache_options": "NativeResponseObjectPromptCacheOptions",
        "user": Union[None, str],
        "safety_identifier": Union[None, str],
        "prompt": Union[None, "NativeResponseObjectPromptVariant1"],
        "moderation": Union[None, "NativeReadonly2"],
    },
    total=False,
)

NativeResponseObjectOutputItemVariant0 = TypedDict(
    "NativeResponseObjectOutputItemVariant0",
    {
        "type": Required[Literal["function_call"]],
        "id": Required[str],
        "call_id": Required[str],
        "name": Required[str],
        "arguments": Required[str],
        "status": str,
        "namespace": str,
        "caller": Union[None, "NativeReadonly2"],
        "extra_content": "NativeResponseObjectOutputItemVariant0ExtraContent",
    },
    total=False,
)

NativeResponseObjectOutputItemVariant0ExtraContent = TypedDict(
    "NativeResponseObjectOutputItemVariant0ExtraContent",
    {
        "google": Required["NativeResponseObjectOutputItemVariant0ExtraContentGoogle"],
    },
    total=False,
)

NativeResponseObjectOutputItemVariant0ExtraContentGoogle = TypedDict(
    "NativeResponseObjectOutputItemVariant0ExtraContentGoogle",
    {
        "thought_signature": Required[str],
    },
    total=False,
)

NativeResponseObjectOutputItemVariant1 = TypedDict(
    "NativeResponseObjectOutputItemVariant1",
    {
        "type": Required[Literal["function_call_output"]],
        "id": Required[str],
        "call_id": Required[str],
        "output": Required[Union[str, list["NativeResponsePart"]]],
        "caller": Union[None, "NativeReadonly2"],
        "status": str,
    },
    total=False,
)

NativeResponseObjectOutputItemVariant2 = TypedDict(
    "NativeResponseObjectOutputItemVariant2",
    {
        "type": Required[Literal["reasoning"]],
        "id": Required[str],
        "summary": list["NativeResponseObjectOutputItemVariant2SummaryItem"],
        "content": list["NativeResponseObjectOutputItemVariant2ContentItem"],
        "encrypted_content": Union[None, str],
        "status": str,
    },
    total=False,
)

NativeResponseObjectOutputItemVariant2SummaryItem = TypedDict(
    "NativeResponseObjectOutputItemVariant2SummaryItem",
    {
        "type": Required[Literal["summary_text"]],
        "text": Required[str],
    },
    total=False,
)

NativeResponseObjectOutputItemVariant2ContentItem = TypedDict(
    "NativeResponseObjectOutputItemVariant2ContentItem",
    {
        "type": Required[Literal["reasoning_text"]],
        "text": Required[str],
    },
    total=False,
)

NativeResponseObjectOutputItemVariant3 = TypedDict(
    "NativeResponseObjectOutputItemVariant3",
    {
        "type": Required[Literal["item_reference"]],
        "id": Required[str],
    },
    total=False,
)

NativeResponseObjectOutputItemVariant4 = TypedDict(
    "NativeResponseObjectOutputItemVariant4",
    {
        "type": Required[Literal["custom_tool_call"]],
        "id": Required[str],
        "call_id": Required[str],
        "name": Required[str],
        "input": Required[str],
        "namespace": str,
        "caller": Union[None, "NativeReadonly2"],
        "status": str,
    },
    total=False,
)

NativeResponseObjectOutputItemVariant5 = TypedDict(
    "NativeResponseObjectOutputItemVariant5",
    {
        "type": Required[Literal["custom_tool_call_output"]],
        "id": Required[str],
        "call_id": Required[str],
        "output": Required[Union[str, list["NativeResponsePart"]]],
        "caller": Union[None, "NativeReadonly2"],
        "status": str,
    },
    total=False,
)

NativeResponseObjectOutputItemVariant6 = TypedDict(
    "NativeResponseObjectOutputItemVariant6",
    {
        "type": Required["NativeHostedItemType"],
        "id": Required[str],
    },
    total=False,
)

NativeResponseObjectOutputItemVariant7 = TypedDict(
    "NativeResponseObjectOutputItemVariant7",
    {
        "type": Required[Literal["message"]],
        "id": Required[str],
        "role": Required[Literal["assistant"]],
        "content": Required[
            list[
                Union[
                    "NativeResponseObjectOutputItemVariant7ContentItemVariant0",
                    "NativeResponseObjectOutputItemVariant7ContentItemVariant1",
                    "NativeResponseObjectOutputItemVariant7ContentItemVariant2",
                    "NativeResponseObjectOutputItemVariant7ContentItemVariant3",
                ]
            ]
        ],
        "status": Required[
            Union[Literal["in_progress"], Literal["completed"], Literal["incomplete"]]
        ],
        "phase": Union[Literal["commentary"], Literal["final_answer"]],
    },
    total=False,
)

NativeResponseObjectOutputItemVariant7ContentItemVariant0 = TypedDict(
    "NativeResponseObjectOutputItemVariant7ContentItemVariant0",
    {
        "type": Required[Literal["output_text"]],
        "text": Required[str],
        "annotations": list["NativeReadonly2"],
        "logprobs": list["NativeReadonly2"],
    },
    total=False,
)

NativeResponseObjectOutputItemVariant7ContentItemVariant1 = TypedDict(
    "NativeResponseObjectOutputItemVariant7ContentItemVariant1",
    {
        "type": Required[Literal["refusal"]],
        "refusal": Required[str],
    },
    total=False,
)

NativeResponseObjectOutputItemVariant7ContentItemVariant2 = TypedDict(
    "NativeResponseObjectOutputItemVariant7ContentItemVariant2",
    {
        "type": Required[Literal["reasoning_text"]],
        "text": Required[str],
    },
    total=False,
)

NativeResponseObjectOutputItemVariant7ContentItemVariant3 = TypedDict(
    "NativeResponseObjectOutputItemVariant7ContentItemVariant3",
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

NativeResponseObjectUsageVariant1 = TypedDict(
    "NativeResponseObjectUsageVariant1",
    {
        "input_tokens": Required[float],
        "output_tokens": Required[float],
        "total_tokens": Required[float],
        "input_tokens_details": "NativeResponseObjectUsageVariant1InputTokensDetails",
        "output_tokens_details": "NativeResponseObjectUsageVariant1OutputTokensDetails",
    },
    total=False,
)

NativeResponseObjectUsageVariant1InputTokensDetails = TypedDict(
    "NativeResponseObjectUsageVariant1InputTokensDetails",
    {
        "cached_tokens": float,
        "cache_write_tokens": float,
        "audio_tokens": float,
        "image_tokens": float,
        "cache_write_tokens_details": "NativeReadonly3",
    },
    total=False,
)

NativeResponseObjectUsageVariant1OutputTokensDetails = TypedDict(
    "NativeResponseObjectUsageVariant1OutputTokensDetails",
    {
        "reasoning_tokens": float,
        "audio_tokens": float,
        "image_tokens": float,
    },
    total=False,
)

NativeResponseObjectErrorVariant1 = TypedDict(
    "NativeResponseObjectErrorVariant1",
    {
        "code": Required[str],
        "message": Required[str],
        "param": Union[None, str],
    },
    total=False,
)

NativeResponseObjectIncompleteDetailsVariant1 = TypedDict(
    "NativeResponseObjectIncompleteDetailsVariant1",
    {
        "reason": Required[str],
    },
    total=False,
)

NativeResponseObjectToolsVariant1ItemVariant3 = TypedDict(
    "NativeResponseObjectToolsVariant1ItemVariant3",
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

NativeResponseObjectToolChoiceVariant4 = TypedDict(
    "NativeResponseObjectToolChoiceVariant4",
    {
        "type": Required[Union[Literal["function"], Literal["custom"]]],
        "name": Required[str],
    },
    total=False,
)

NativeResponseObjectToolChoiceVariant5 = TypedDict(
    "NativeResponseObjectToolChoiceVariant5",
    {
        "type": Required[Literal["mcp"]],
        "server_label": Required[str],
        "name": str,
    },
    total=False,
)

NativeResponseObjectToolChoiceVariant6 = TypedDict(
    "NativeResponseObjectToolChoiceVariant6",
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

NativeResponseObjectToolChoiceVariant7 = TypedDict(
    "NativeResponseObjectToolChoiceVariant7",
    {
        "type": Required[Literal["allowed_tools"]],
        "mode": Required[Union[Literal["auto"], Literal["required"]]],
        "tools": Required[list["NativeResponseToolTarget"]],
    },
    total=False,
)

NativeResponseObjectTextVariant1 = TypedDict(
    "NativeResponseObjectTextVariant1",
    {
        "format": "NativeResponseFormat",
        "verbosity": Union[None, Literal["low"], Literal["medium"], Literal["high"]],
    },
    total=False,
)

NativeResponseObjectAudioVariant1 = TypedDict(
    "NativeResponseObjectAudioVariant1",
    {
        "voice": str,
        "format": str,
    },
    total=False,
)

NativeResponseObjectConversationVariant2 = TypedDict(
    "NativeResponseObjectConversationVariant2",
    {
        "id": Required[str],
    },
    total=False,
)

NativeResponseObjectPromptCacheOptions = TypedDict(
    "NativeResponseObjectPromptCacheOptions",
    {
        "mode": Literal["explicit"],
        "ttl": str,
    },
    total=False,
)

NativeResponseObjectPromptVariant1 = TypedDict(
    "NativeResponseObjectPromptVariant1",
    {
        "id": Required[str],
        "version": str,
        "variables": "NativeReadonly6",
    },
    total=False,
)

NativeResponseStreamEvent: TypeAlias = Union[
    "NativeResponseStreamEventVariant0",
    "NativeResponseStreamEventVariant1",
    "NativeResponseStreamEventVariant2",
    "NativeResponseStreamEventVariant3",
    "NativeResponseStreamEventVariant4",
    "NativeResponseStreamEventVariant5",
    "NativeResponseStreamEventVariant6",
    "NativeResponseStreamEventVariant7",
    "NativeResponseStreamEventVariant8",
    "NativeResponseStreamEventVariant9",
    "NativeResponseStreamEventVariant10",
    "NativeResponseStreamEventVariant11",
    "NativeResponseStreamEventVariant12",
    "NativeResponseStreamEventVariant13",
    "NativeResponseStreamEventVariant14",
]

NativeResponseStreamEventVariant0 = TypedDict(
    "NativeResponseStreamEventVariant0",
    {
        "type": Required[
            Union[
                Literal["response.created"],
                Literal["response.queued"],
                Literal["response.in_progress"],
                Literal["response.completed"],
                Literal["response.incomplete"],
                Literal["response.failed"],
            ]
        ],
        "sequence_number": Required[float],
        "response": Required["NativeResponseObject"],
        "x-tokedex-fidelity-v1": "NativeFidelityDecision",
    },
    total=False,
)

NativeResponseStreamEventVariant1 = TypedDict(
    "NativeResponseStreamEventVariant1",
    {
        "type": Required[
            Union[
                Literal["response.output_text.delta"],
                Literal["response.refusal.delta"],
                Literal["response.function_call_arguments.delta"],
                Literal["response.custom_tool_call_input.delta"],
                Literal["response.reasoning_summary_text.delta"],
                Literal["response.reasoning_text.delta"],
                Literal["response.mcp_call_arguments.delta"],
                Literal["response.code_interpreter_call_code.delta"],
            ]
        ],
        "sequence_number": Required[float],
        "item_id": Required[str],
        "output_index": Required[float],
        "content_index": float,
        "summary_index": float,
        "delta": Required[str],
        "logprobs": list["NativeReadonly2"],
        "x-tokedex-fidelity-v1": "NativeFidelityDecision",
    },
    total=False,
)

NativeResponseStreamEventVariant2 = TypedDict(
    "NativeResponseStreamEventVariant2",
    {
        "type": Required[
            Union[
                Literal["response.output_text.done"],
                Literal["response.reasoning_text.done"],
                Literal["response.reasoning_summary_text.done"],
            ]
        ],
        "sequence_number": Required[float],
        "item_id": Required[str],
        "output_index": Required[float],
        "content_index": float,
        "summary_index": float,
        "text": Required[str],
        "logprobs": list["NativeReadonly2"],
        "x-tokedex-fidelity-v1": "NativeFidelityDecision",
    },
    total=False,
)

NativeResponseStreamEventVariant3 = TypedDict(
    "NativeResponseStreamEventVariant3",
    {
        "type": Required[Literal["response.refusal.done"]],
        "sequence_number": Required[float],
        "item_id": Required[str],
        "output_index": Required[float],
        "content_index": Required[float],
        "refusal": Required[str],
        "x-tokedex-fidelity-v1": "NativeFidelityDecision",
    },
    total=False,
)

NativeResponseStreamEventVariant4 = TypedDict(
    "NativeResponseStreamEventVariant4",
    {
        "type": Required[
            Union[
                Literal["response.function_call_arguments.done"],
                Literal["response.mcp_call_arguments.done"],
            ]
        ],
        "sequence_number": Required[float],
        "item_id": Required[str],
        "output_index": Required[float],
        "arguments": Required[str],
        "name": str,
        "x-tokedex-fidelity-v1": "NativeFidelityDecision",
    },
    total=False,
)

NativeResponseStreamEventVariant5 = TypedDict(
    "NativeResponseStreamEventVariant5",
    {
        "type": Required[Literal["response.custom_tool_call_input.done"]],
        "sequence_number": Required[float],
        "item_id": Required[str],
        "output_index": Required[float],
        "input": Required[str],
        "x-tokedex-fidelity-v1": "NativeFidelityDecision",
    },
    total=False,
)

NativeResponseStreamEventVariant6 = TypedDict(
    "NativeResponseStreamEventVariant6",
    {
        "type": Required[Literal["response.code_interpreter_call_code.done"]],
        "sequence_number": Required[float],
        "item_id": Required[str],
        "output_index": Required[float],
        "code": Required[str],
        "x-tokedex-fidelity-v1": "NativeFidelityDecision",
    },
    total=False,
)

NativeResponseStreamEventVariant7 = TypedDict(
    "NativeResponseStreamEventVariant7",
    {
        "type": Required[
            Union[Literal["response.audio.delta"], Literal["response.audio.transcript.delta"]]
        ],
        "sequence_number": Required[float],
        "response_id": Required[str],
        "delta": Required[str],
        "x-tokedex-fidelity-v1": "NativeFidelityDecision",
    },
    total=False,
)

NativeResponseStreamEventVariant8 = TypedDict(
    "NativeResponseStreamEventVariant8",
    {
        "type": Required[
            Union[Literal["response.audio.done"], Literal["response.audio.transcript.done"]]
        ],
        "sequence_number": Required[float],
        "response_id": Required[str],
        "x-tokedex-fidelity-v1": "NativeFidelityDecision",
    },
    total=False,
)

NativeResponseStreamEventVariant9 = TypedDict(
    "NativeResponseStreamEventVariant9",
    {
        "type": Required[
            Union[Literal["response.output_item.added"], Literal["response.output_item.done"]]
        ],
        "sequence_number": Required[float],
        "output_index": Required[float],
        "item": Required[
            Union[
                "NativeResponseStreamEventVariant9ItemVariant0",
                "NativeResponseStreamEventVariant9ItemVariant1",
                "NativeResponseStreamEventVariant9ItemVariant2",
                "NativeResponseStreamEventVariant9ItemVariant3",
                "NativeResponseStreamEventVariant9ItemVariant4",
                "NativeResponseStreamEventVariant9ItemVariant5",
                "NativeResponseStreamEventVariant9ItemVariant6",
                "NativeResponseStreamEventVariant9ItemVariant7",
            ]
        ],
        "x-tokedex-fidelity-v1": "NativeFidelityDecision",
    },
    total=False,
)

NativeResponseStreamEventVariant9ItemVariant0 = TypedDict(
    "NativeResponseStreamEventVariant9ItemVariant0",
    {
        "type": Required[Literal["function_call"]],
        "id": Required[str],
        "call_id": Required[str],
        "name": Required[str],
        "arguments": Required[str],
        "status": str,
        "namespace": str,
        "caller": Union[None, "NativeReadonly2"],
        "extra_content": "NativeResponseStreamEventVariant9ItemVariant0ExtraContent",
    },
    total=False,
)

NativeResponseStreamEventVariant9ItemVariant0ExtraContent = TypedDict(
    "NativeResponseStreamEventVariant9ItemVariant0ExtraContent",
    {
        "google": Required["NativeResponseStreamEventVariant9ItemVariant0ExtraContentGoogle"],
    },
    total=False,
)

NativeResponseStreamEventVariant9ItemVariant0ExtraContentGoogle = TypedDict(
    "NativeResponseStreamEventVariant9ItemVariant0ExtraContentGoogle",
    {
        "thought_signature": Required[str],
    },
    total=False,
)

NativeResponseStreamEventVariant9ItemVariant1 = TypedDict(
    "NativeResponseStreamEventVariant9ItemVariant1",
    {
        "type": Required[Literal["function_call_output"]],
        "id": Required[str],
        "call_id": Required[str],
        "output": Required[Union[str, list["NativeResponsePart"]]],
        "caller": Union[None, "NativeReadonly2"],
        "status": str,
    },
    total=False,
)

NativeResponseStreamEventVariant9ItemVariant2 = TypedDict(
    "NativeResponseStreamEventVariant9ItemVariant2",
    {
        "type": Required[Literal["reasoning"]],
        "id": Required[str],
        "summary": list["NativeResponseStreamEventVariant9ItemVariant2SummaryItem"],
        "content": list["NativeResponseStreamEventVariant9ItemVariant2ContentItem"],
        "encrypted_content": Union[None, str],
        "status": str,
    },
    total=False,
)

NativeResponseStreamEventVariant9ItemVariant2SummaryItem = TypedDict(
    "NativeResponseStreamEventVariant9ItemVariant2SummaryItem",
    {
        "type": Required[Literal["summary_text"]],
        "text": Required[str],
    },
    total=False,
)

NativeResponseStreamEventVariant9ItemVariant2ContentItem = TypedDict(
    "NativeResponseStreamEventVariant9ItemVariant2ContentItem",
    {
        "type": Required[Literal["reasoning_text"]],
        "text": Required[str],
    },
    total=False,
)

NativeResponseStreamEventVariant9ItemVariant3 = TypedDict(
    "NativeResponseStreamEventVariant9ItemVariant3",
    {
        "type": Required[Literal["item_reference"]],
        "id": Required[str],
    },
    total=False,
)

NativeResponseStreamEventVariant9ItemVariant4 = TypedDict(
    "NativeResponseStreamEventVariant9ItemVariant4",
    {
        "type": Required[Literal["custom_tool_call"]],
        "id": Required[str],
        "call_id": Required[str],
        "name": Required[str],
        "input": Required[str],
        "namespace": str,
        "caller": Union[None, "NativeReadonly2"],
        "status": str,
    },
    total=False,
)

NativeResponseStreamEventVariant9ItemVariant5 = TypedDict(
    "NativeResponseStreamEventVariant9ItemVariant5",
    {
        "type": Required[Literal["custom_tool_call_output"]],
        "id": Required[str],
        "call_id": Required[str],
        "output": Required[Union[str, list["NativeResponsePart"]]],
        "caller": Union[None, "NativeReadonly2"],
        "status": str,
    },
    total=False,
)

NativeResponseStreamEventVariant9ItemVariant6 = TypedDict(
    "NativeResponseStreamEventVariant9ItemVariant6",
    {
        "type": Required["NativeHostedItemType"],
        "id": Required[str],
    },
    total=False,
)

NativeResponseStreamEventVariant9ItemVariant7 = TypedDict(
    "NativeResponseStreamEventVariant9ItemVariant7",
    {
        "type": Required[Literal["message"]],
        "id": Required[str],
        "role": Required[Literal["assistant"]],
        "content": Required[
            list[
                Union[
                    "NativeResponseStreamEventVariant9ItemVariant7ContentItemVariant0",
                    "NativeResponseStreamEventVariant9ItemVariant7ContentItemVariant1",
                    "NativeResponseStreamEventVariant9ItemVariant7ContentItemVariant2",
                    "NativeResponseStreamEventVariant9ItemVariant7ContentItemVariant3",
                ]
            ]
        ],
        "status": Required[
            Union[Literal["in_progress"], Literal["completed"], Literal["incomplete"]]
        ],
        "phase": Union[Literal["commentary"], Literal["final_answer"]],
    },
    total=False,
)

NativeResponseStreamEventVariant9ItemVariant7ContentItemVariant0 = TypedDict(
    "NativeResponseStreamEventVariant9ItemVariant7ContentItemVariant0",
    {
        "type": Required[Literal["output_text"]],
        "text": Required[str],
        "annotations": list["NativeReadonly2"],
        "logprobs": list["NativeReadonly2"],
    },
    total=False,
)

NativeResponseStreamEventVariant9ItemVariant7ContentItemVariant1 = TypedDict(
    "NativeResponseStreamEventVariant9ItemVariant7ContentItemVariant1",
    {
        "type": Required[Literal["refusal"]],
        "refusal": Required[str],
    },
    total=False,
)

NativeResponseStreamEventVariant9ItemVariant7ContentItemVariant2 = TypedDict(
    "NativeResponseStreamEventVariant9ItemVariant7ContentItemVariant2",
    {
        "type": Required[Literal["reasoning_text"]],
        "text": Required[str],
    },
    total=False,
)

NativeResponseStreamEventVariant9ItemVariant7ContentItemVariant3 = TypedDict(
    "NativeResponseStreamEventVariant9ItemVariant7ContentItemVariant3",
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

NativeResponseStreamEventVariant10 = TypedDict(
    "NativeResponseStreamEventVariant10",
    {
        "type": Required[
            Union[Literal["response.content_part.added"], Literal["response.content_part.done"]]
        ],
        "sequence_number": Required[float],
        "item_id": Required[str],
        "output_index": Required[float],
        "content_index": Required[float],
        "part": Required["NativeResponsePart"],
        "x-tokedex-fidelity-v1": "NativeFidelityDecision",
    },
    total=False,
)

NativeResponseStreamEventVariant11 = TypedDict(
    "NativeResponseStreamEventVariant11",
    {
        "type": Required[
            Union[
                Literal["response.reasoning_summary_part.added"],
                Literal["response.reasoning_summary_part.done"],
            ]
        ],
        "sequence_number": Required[float],
        "item_id": Required[str],
        "output_index": Required[float],
        "summary_index": Required[float],
        "part": Required["NativeResponseStreamEventVariant11Part"],
        "x-tokedex-fidelity-v1": "NativeFidelityDecision",
    },
    total=False,
)

NativeResponseStreamEventVariant11Part = TypedDict(
    "NativeResponseStreamEventVariant11Part",
    {
        "type": Required[Literal["summary_text"]],
        "text": Required[str],
    },
    total=False,
)

NativeResponseStreamEventVariant12 = TypedDict(
    "NativeResponseStreamEventVariant12",
    {
        "type": Required[Literal["response.output_text.annotation.added"]],
        "sequence_number": Required[float],
        "item_id": Required[str],
        "output_index": Required[float],
        "content_index": Required[float],
        "annotation_index": Required[float],
        "annotation": Required["NativeReadonly2"],
        "x-tokedex-fidelity-v1": "NativeFidelityDecision",
    },
    total=False,
)

NativeResponseStreamEventVariant13 = TypedDict(
    "NativeResponseStreamEventVariant13",
    {
        "type": Required[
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
            ]
        ],
        "sequence_number": Required[float],
        "item_id": Required[str],
        "output_index": Required[float],
        "x-tokedex-fidelity-v1": "NativeFidelityDecision",
    },
    total=False,
)

NativeResponseStreamEventVariant14 = TypedDict(
    "NativeResponseStreamEventVariant14",
    {
        "type": Required[Literal["error"]],
        "sequence_number": Required[float],
        "code": Required[str],
        "message": Required[str],
        "param": Required[Union[None, str]],
        "x-tokedex-fidelity-v1": "NativeFidelityDecision",
    },
    total=False,
)

NativeMessageRequest = TypedDict(
    "NativeMessageRequest",
    {
        "task_type": Literal["general"],
        "model": Required[str],
        "messages": Required[
            list[
                Union[
                    "NativeMessageRequestMessagesItemVariant0",
                    "NativeMessageRequestMessagesItemVariant1",
                ]
            ]
        ],
        "max_tokens": float,
        "system": Union[None, str, list["NativeMessageTextBlock"]],
        "stream": bool,
        "temperature": float,
        "top_p": float,
        "top_k": Union[None, float],
        "cache_control": Union[None, "NativeCacheControl"],
        "stop_sequences": list[str],
        "tools": list[
            Union["NativeMessageRequestToolsItemVariant0", "NativeMessageRequestToolsItemVariant1"]
        ],
        "mcp_servers": list["NativeMessageRequestMcpServersItem"],
        "tool_choice": Union[
            "NativeMessageRequestToolChoiceVariant0", "NativeMessageRequestToolChoiceVariant1"
        ],
        "thinking": Union[
            "NativeMessageRequestThinkingVariant0", "NativeMessageRequestThinkingVariant1"
        ],
        "output_config": "NativeMessageRequestOutputConfig",
        "metadata": Union[None, "NativeReadonly5"],
        "context_management": Union[None, "NativeMessageRequestContextManagementVariant1"],
        "speed": Union[Literal["standard"], Literal["fast"]],
        "fallbacks": Union[None, Literal["default"], list["NativeMessageFallback"]],
        "fallback_credit_token": Union[
            None, str, "NativeMessageRequestFallbackCreditTokenVariant2"
        ],
        "container": Union[None, str, "NativeReadonly2"],
        "service_tier": Union[None, Literal["auto"], Literal["standard_only"]],
        "inference_geo": str,
    },
    total=False,
)

NativeMessageRequestMessagesItemVariant0 = TypedDict(
    "NativeMessageRequestMessagesItemVariant0",
    {
        "role": Required[Union[Literal["assistant"], Literal["user"]]],
        "content": Required[Union[str, list["NativeMessageInputBlock"]]],
    },
    total=False,
)

NativeMessageRequestMessagesItemVariant1 = TypedDict(
    "NativeMessageRequestMessagesItemVariant1",
    {
        "role": Required[Literal["system"]],
        "content": Required[Union[str, list["NativeMessageTextBlock"]]],
        "output_config": "NativeMessageRequestMessagesItemVariant1OutputConfig",
    },
    total=False,
)

NativeMessageRequestMessagesItemVariant1OutputConfig = TypedDict(
    "NativeMessageRequestMessagesItemVariant1OutputConfig",
    {
        "effort": Required[
            Union[
                Literal["low"], Literal["medium"], Literal["high"], Literal["xhigh"], Literal["max"]
            ]
        ],
    },
    total=False,
)

NativeMessageRequestToolsItemVariant0 = TypedDict(
    "NativeMessageRequestToolsItemVariant0",
    {
        "name": Required[str],
        "description": str,
        "input_schema": Required["NativeReadonly"],
        "strict": bool,
        "cache_control": "NativeCacheControl",
        "eager_input_streaming": bool,
        "defer_loading": bool,
    },
    total=False,
)

NativeMessageRequestToolsItemVariant1 = TypedDict(
    "NativeMessageRequestToolsItemVariant1",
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
        "allowed_domains": list[str],
        "blocked_domains": list[str],
        "cache_control": "NativeCacheControl",
    },
    total=False,
)

NativeMessageRequestMcpServersItem = TypedDict(
    "NativeMessageRequestMcpServersItem",
    {
        "type": Required[Literal["url"]],
        "name": Required[str],
        "url": Required[str],
        "authorization_token": str,
        "tool_configuration": Union[None, "NativeReadonly2"],
    },
    total=False,
)

NativeMessageRequestToolChoiceVariant0 = TypedDict(
    "NativeMessageRequestToolChoiceVariant0",
    {
        "type": Required[Union[Literal["auto"], Literal["none"], Literal["any"]]],
        "disable_parallel_tool_use": bool,
    },
    total=False,
)

NativeMessageRequestToolChoiceVariant1 = TypedDict(
    "NativeMessageRequestToolChoiceVariant1",
    {
        "type": Required[Literal["tool"]],
        "name": Required[str],
        "disable_parallel_tool_use": bool,
    },
    total=False,
)

NativeMessageRequestThinkingVariant0 = TypedDict(
    "NativeMessageRequestThinkingVariant0",
    {
        "type": Required[Literal["enabled"]],
        "budget_tokens": Required[float],
        "display": Union[None, Literal["summarized"], Literal["omitted"], Literal["updates"]],
    },
    total=False,
)

NativeMessageRequestThinkingVariant1 = TypedDict(
    "NativeMessageRequestThinkingVariant1",
    {
        "type": Required[Union[Literal["disabled"], Literal["adaptive"]]],
        "display": Union[None, Literal["summarized"], Literal["omitted"], Literal["updates"]],
    },
    total=False,
)

NativeMessageRequestOutputConfig = TypedDict(
    "NativeMessageRequestOutputConfig",
    {
        "effort": Union[
            Literal["low"], Literal["medium"], Literal["high"], Literal["xhigh"], Literal["max"]
        ],
        "format": "NativeMessageRequestOutputConfigFormat",
    },
    total=False,
)

NativeMessageRequestOutputConfigFormat = TypedDict(
    "NativeMessageRequestOutputConfigFormat",
    {
        "type": Required[Literal["json_schema"]],
        "schema": Required["NativeReadonly"],
    },
    total=False,
)

NativeMessageRequestContextManagementVariant1 = TypedDict(
    "NativeMessageRequestContextManagementVariant1",
    {
        "edits": Required[list["NativeReadonly2"]],
    },
    total=False,
)

NativeMessageRequestFallbackCreditTokenVariant2 = TypedDict(
    "NativeMessageRequestFallbackCreditTokenVariant2",
    {
        "token": Required[str],
        "mode": Union[Literal["strict"], Literal["best_effort"]],
    },
    total=False,
)

NativeMessageResponse = TypedDict(
    "NativeMessageResponse",
    {
        "id": Required[str],
        "type": Required[Literal["message"]],
        "role": Required[Literal["assistant"]],
        "model": Required[str],
        "content": Required[list["NativeMessageOutputBlock"]],
        "stop_reason": Required[Union[None, str]],
        "stop_sequence": Required[Union[None, str]],
        "usage": Required["NativeMessageUsage"],
        "stop_details": Union[None, "NativeReadonly2"],
        "container": Union[None, "NativeReadonly2"],
        "context_management": Union[None, "NativeMessageResponseContextManagementVariant1"],
        "diagnostics": Union[None, "NativeReadonly2"],
        "input_transformations": Union[None, "NativeReadonly2"],
    },
    total=False,
)

NativeMessageResponseContextManagementVariant1 = TypedDict(
    "NativeMessageResponseContextManagementVariant1",
    {
        "applied_edits": Required[list["NativeReadonly2"]],
    },
    total=False,
)

NativeMessageStreamEvent: TypeAlias = Union[
    "NativeMessageStreamEventVariant0",
    "NativeMessageStreamEventVariant1",
    "NativeMessageStreamEventVariant2",
    "NativeMessageStreamEventVariant3",
    "NativeMessageStreamEventVariant4",
    "NativeMessageStreamEventVariant5",
    "NativeMessageStreamEventVariant6",
]

NativeMessageStreamEventVariant0 = TypedDict(
    "NativeMessageStreamEventVariant0",
    {
        "type": Required[Literal["message_start"]],
        "message": Required["NativeMessageResponse"],
    },
    total=False,
)

NativeMessageStreamEventVariant1 = TypedDict(
    "NativeMessageStreamEventVariant1",
    {
        "type": Required[Literal["content_block_start"]],
        "index": Required[float],
        "content_block": Required["NativeMessageOutputBlock"],
    },
    total=False,
)

NativeMessageStreamEventVariant2 = TypedDict(
    "NativeMessageStreamEventVariant2",
    {
        "type": Required[Literal["content_block_delta"]],
        "index": Required[float],
        "delta": Required[
            Union[
                "NativeMessageStreamEventVariant2DeltaVariant0",
                "NativeMessageStreamEventVariant2DeltaVariant1",
                "NativeMessageStreamEventVariant2DeltaVariant2",
                "NativeMessageStreamEventVariant2DeltaVariant3",
                "NativeMessageStreamEventVariant2DeltaVariant4",
            ]
        ],
    },
    total=False,
)

NativeMessageStreamEventVariant2DeltaVariant0 = TypedDict(
    "NativeMessageStreamEventVariant2DeltaVariant0",
    {
        "type": Required[Literal["text_delta"]],
        "text": Required[str],
    },
    total=False,
)

NativeMessageStreamEventVariant2DeltaVariant1 = TypedDict(
    "NativeMessageStreamEventVariant2DeltaVariant1",
    {
        "type": Required[Literal["thinking_delta"]],
        "thinking": Required[str],
    },
    total=False,
)

NativeMessageStreamEventVariant2DeltaVariant2 = TypedDict(
    "NativeMessageStreamEventVariant2DeltaVariant2",
    {
        "type": Required[Literal["signature_delta"]],
        "signature": Required[str],
    },
    total=False,
)

NativeMessageStreamEventVariant2DeltaVariant3 = TypedDict(
    "NativeMessageStreamEventVariant2DeltaVariant3",
    {
        "type": Required[Literal["input_json_delta"]],
        "partial_json": Required[str],
    },
    total=False,
)

NativeMessageStreamEventVariant2DeltaVariant4 = TypedDict(
    "NativeMessageStreamEventVariant2DeltaVariant4",
    {
        "type": Required[Literal["citations_delta"]],
        "citation": Required["NativeReadonly2"],
    },
    total=False,
)

NativeMessageStreamEventVariant3 = TypedDict(
    "NativeMessageStreamEventVariant3",
    {
        "type": Required[Literal["content_block_stop"]],
        "index": Required[float],
    },
    total=False,
)

NativeMessageStreamEventVariant4 = TypedDict(
    "NativeMessageStreamEventVariant4",
    {
        "type": Required[Literal["message_delta"]],
        "delta": Required["NativeMessageStreamEventVariant4Delta"],
        "usage": Required["NativePartial"],
        "x-tokedex-fidelity-v1": "NativeFidelityDecision",
        "context_management": Union[
            None, "NativeMessageStreamEventVariant4ContextManagementVariant1"
        ],
    },
    total=False,
)

NativeMessageStreamEventVariant4Delta = TypedDict(
    "NativeMessageStreamEventVariant4Delta",
    {
        "stop_reason": Required[Union[None, str]],
        "stop_sequence": Required[Union[None, str]],
        "stop_details": Union[None, "NativeReadonly2"],
        "container": Union[None, "NativeReadonly2"],
    },
    total=False,
)

NativeMessageStreamEventVariant4ContextManagementVariant1 = TypedDict(
    "NativeMessageStreamEventVariant4ContextManagementVariant1",
    {
        "applied_edits": Required[list["NativeReadonly2"]],
    },
    total=False,
)

NativeMessageStreamEventVariant5 = TypedDict(
    "NativeMessageStreamEventVariant5",
    {
        "type": Required[Union[Literal["message_stop"], Literal["ping"]]],
    },
    total=False,
)

NativeMessageStreamEventVariant6 = TypedDict(
    "NativeMessageStreamEventVariant6",
    {
        "type": Required[Literal["error"]],
        "error": Required["NativeMessageStreamEventVariant6Error"],
        "x-tokedex-fidelity-v1": "NativeFidelityDecision",
    },
    total=False,
)

NativeMessageStreamEventVariant6Error = TypedDict(
    "NativeMessageStreamEventVariant6Error",
    {
        "type": Required[str],
        "message": Required[str],
    },
    total=False,
)

NativeMessageCountTokensRequest = TypedDict(
    "NativeMessageCountTokensRequest",
    {
        "model": Required[str],
        "messages": Required[
            list[
                Union[
                    "NativeMessageCountTokensRequestMessagesItemVariant0",
                    "NativeMessageCountTokensRequestMessagesItemVariant1",
                ]
            ]
        ],
        "system": Union[None, str, list["NativeMessageTextBlock"]],
        "tools": list[
            Union[
                "NativeMessageCountTokensRequestToolsItemVariant0",
                "NativeMessageCountTokensRequestToolsItemVariant1",
            ]
        ],
        "tool_choice": Union[
            "NativeMessageCountTokensRequestToolChoiceVariant0",
            "NativeMessageCountTokensRequestToolChoiceVariant1",
        ],
        "thinking": Union[
            "NativeMessageCountTokensRequestThinkingVariant0",
            "NativeMessageCountTokensRequestThinkingVariant1",
        ],
        "context_management": Union[
            None, "NativeMessageCountTokensRequestContextManagementVariant1"
        ],
        "output_config": "NativeMessageCountTokensRequestOutputConfig",
        "mcp_servers": list["NativeMessageCountTokensRequestMcpServersItem"],
        "task_type": Literal["general"],
    },
    total=False,
)

NativeMessageCountTokensRequestMessagesItemVariant0 = TypedDict(
    "NativeMessageCountTokensRequestMessagesItemVariant0",
    {
        "role": Required[Union[Literal["assistant"], Literal["user"]]],
        "content": Required[Union[str, list["NativeMessageInputBlock"]]],
    },
    total=False,
)

NativeMessageCountTokensRequestMessagesItemVariant1 = TypedDict(
    "NativeMessageCountTokensRequestMessagesItemVariant1",
    {
        "role": Required[Literal["system"]],
        "content": Required[Union[str, list["NativeMessageTextBlock"]]],
        "output_config": "NativeMessageCountTokensRequestMessagesItemVariant1OutputConfig",
    },
    total=False,
)

NativeMessageCountTokensRequestMessagesItemVariant1OutputConfig = TypedDict(
    "NativeMessageCountTokensRequestMessagesItemVariant1OutputConfig",
    {
        "effort": Required[
            Union[
                Literal["low"], Literal["medium"], Literal["high"], Literal["xhigh"], Literal["max"]
            ]
        ],
    },
    total=False,
)

NativeMessageCountTokensRequestToolsItemVariant0 = TypedDict(
    "NativeMessageCountTokensRequestToolsItemVariant0",
    {
        "name": Required[str],
        "description": str,
        "input_schema": Required["NativeReadonly"],
        "strict": bool,
        "cache_control": "NativeCacheControl",
        "eager_input_streaming": bool,
        "defer_loading": bool,
    },
    total=False,
)

NativeMessageCountTokensRequestToolsItemVariant1 = TypedDict(
    "NativeMessageCountTokensRequestToolsItemVariant1",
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
        "allowed_domains": list[str],
        "blocked_domains": list[str],
        "cache_control": "NativeCacheControl",
    },
    total=False,
)

NativeMessageCountTokensRequestToolChoiceVariant0 = TypedDict(
    "NativeMessageCountTokensRequestToolChoiceVariant0",
    {
        "type": Required[Union[Literal["auto"], Literal["none"], Literal["any"]]],
        "disable_parallel_tool_use": bool,
    },
    total=False,
)

NativeMessageCountTokensRequestToolChoiceVariant1 = TypedDict(
    "NativeMessageCountTokensRequestToolChoiceVariant1",
    {
        "type": Required[Literal["tool"]],
        "name": Required[str],
        "disable_parallel_tool_use": bool,
    },
    total=False,
)

NativeMessageCountTokensRequestThinkingVariant0 = TypedDict(
    "NativeMessageCountTokensRequestThinkingVariant0",
    {
        "type": Required[Literal["enabled"]],
        "budget_tokens": Required[float],
        "display": Union[None, Literal["summarized"], Literal["omitted"], Literal["updates"]],
    },
    total=False,
)

NativeMessageCountTokensRequestThinkingVariant1 = TypedDict(
    "NativeMessageCountTokensRequestThinkingVariant1",
    {
        "type": Required[Union[Literal["disabled"], Literal["adaptive"]]],
        "display": Union[None, Literal["summarized"], Literal["omitted"], Literal["updates"]],
    },
    total=False,
)

NativeMessageCountTokensRequestContextManagementVariant1 = TypedDict(
    "NativeMessageCountTokensRequestContextManagementVariant1",
    {
        "edits": Required[list["NativeReadonly2"]],
    },
    total=False,
)

NativeMessageCountTokensRequestOutputConfig = TypedDict(
    "NativeMessageCountTokensRequestOutputConfig",
    {
        "effort": Union[
            Literal["low"], Literal["medium"], Literal["high"], Literal["xhigh"], Literal["max"]
        ],
        "format": "NativeMessageCountTokensRequestOutputConfigFormat",
    },
    total=False,
)

NativeMessageCountTokensRequestOutputConfigFormat = TypedDict(
    "NativeMessageCountTokensRequestOutputConfigFormat",
    {
        "type": Required[Literal["json_schema"]],
        "schema": Required["NativeReadonly"],
    },
    total=False,
)

NativeMessageCountTokensRequestMcpServersItem = TypedDict(
    "NativeMessageCountTokensRequestMcpServersItem",
    {
        "type": Required[Literal["url"]],
        "name": Required[str],
        "url": Required[str],
        "authorization_token": str,
        "tool_configuration": Union[None, "NativeReadonly2"],
    },
    total=False,
)

NativeMessageTokenCount = TypedDict(
    "NativeMessageTokenCount",
    {
        "fidelity": "NativeFidelityDecision",
        "input_tokens": Required[float],
        "estimated": Required[bool],
    },
    total=False,
)

NativeGeminiRequest = TypedDict(
    "NativeGeminiRequest",
    {
        "task_type": Literal["general"],
        "contents": Required[list["NativeGeminiContent"]],
        "systemInstruction": "NativeGeminiRequestSysteminstruction",
        "generationConfig": "NativeGeminiGenerationConfig",
        "tools": list[
            Union["NativeGeminiRequestToolsItemVariant0", "NativeGeminiRequestToolsItemVariant1"]
        ],
        "toolConfig": "NativeGeminiRequestToolconfig",
        "safetySettings": list["NativeGeminiRequestSafetysettingsItem"],
    },
    total=False,
)

NativeGeminiRequestSysteminstruction = TypedDict(
    "NativeGeminiRequestSysteminstruction",
    {
        "role": str,
        "parts": Required[list["NativeGeminiRequestSysteminstructionPartsItem"]],
    },
    total=False,
)

NativeGeminiRequestSysteminstructionPartsItem = TypedDict(
    "NativeGeminiRequestSysteminstructionPartsItem",
    {
        "text": Required[str],
    },
    total=False,
)

NativeGeminiRequestToolsItemVariant0 = TypedDict(
    "NativeGeminiRequestToolsItemVariant0",
    {
        "functionDeclarations": Required[
            list["NativeGeminiRequestToolsItemVariant0FunctiondeclarationsItem"]
        ],
    },
    total=False,
)

NativeGeminiRequestToolsItemVariant0FunctiondeclarationsItem = TypedDict(
    "NativeGeminiRequestToolsItemVariant0FunctiondeclarationsItem",
    {
        "name": Required[str],
        "description": str,
        "parameters": Union[None, "NativeReadonly"],
        "parametersJsonSchema": Union[None, "NativeReadonly"],
    },
    total=False,
)

NativeGeminiRequestToolsItemVariant1 = TypedDict(
    "NativeGeminiRequestToolsItemVariant1",
    {
        "googleSearch": Required["NativeReadonly2"],
    },
    total=False,
)

NativeGeminiRequestToolconfig = TypedDict(
    "NativeGeminiRequestToolconfig",
    {
        "functionCallingConfig": Required["NativeGeminiRequestToolconfigFunctioncallingconfig"],
    },
    total=False,
)

NativeGeminiRequestToolconfigFunctioncallingconfig = TypedDict(
    "NativeGeminiRequestToolconfigFunctioncallingconfig",
    {
        "mode": Required[Union[Literal["AUTO"], Literal["NONE"], Literal["ANY"]]],
        "allowedFunctionNames": list[str],
    },
    total=False,
)

NativeGeminiRequestSafetysettingsItem = TypedDict(
    "NativeGeminiRequestSafetysettingsItem",
    {
        "category": Required[str],
        "threshold": Required[str],
    },
    total=False,
)

NativeGeminiResponse = TypedDict(
    "NativeGeminiResponse",
    {
        "candidates": list["NativeGeminiResponseCandidatesItem"],
        "responseId": str,
        "modelVersion": str,
        "usageMetadata": "NativeReadonly",
        "promptFeedback": Union[None, "NativeReadonly"],
        "modelStatus": "NativeReadonly",
    },
    total=False,
)

NativeGeminiResponseCandidatesItem = TypedDict(
    "NativeGeminiResponseCandidatesItem",
    {
        "index": Required[float],
        "content": "NativeGeminiContent",
        "finishReason": str,
        "safetyRatings": Union[None, list["NativeReadonly"]],
        "citationMetadata": Union[None, "NativeReadonly"],
        "finishMessage": Union[None, str],
        "groundingMetadata": Union[None, "NativeReadonly"],
        "urlContextMetadata": Union[None, "NativeReadonly"],
        "avgLogprobs": Union[None, float],
        "logprobsResult": Union[None, "NativeReadonly"],
        "tokenCount": Union[None, float],
    },
    total=False,
)

NativeChatMessage: TypeAlias = Union[
    "NativeChatMessageVariant0", "NativeChatMessageVariant1", "NativeChatMessageVariant2"
]

NativeChatMessageVariant0 = TypedDict(
    "NativeChatMessageVariant0",
    {
        "role": Required[Union[Literal["system"], Literal["user"], Literal["developer"]]],
        "content": Required[Union[str, list["NativeChatPart"]]],
        "name": str,
        "cache_control": "NativeCacheControl",
    },
    total=False,
)

NativeChatMessageVariant1 = TypedDict(
    "NativeChatMessageVariant1",
    {
        "role": Required[Literal["assistant"]],
        "annotations": list["NativeChatUrlCitation"],
        "content": Union[None, str, list["NativeAssistantChatPart"]],
        "name": str,
        "tool_calls": list[Union["NativeFunctionCall", "NativeCustomCall"]],
        "refusal": Union[None, str],
        "reasoning_content": Union[None, str],
        "reasoning_details": list["NativeChatReasoningDetail"],
        "cache_control": "NativeCacheControl",
    },
    total=False,
)

NativeChatMessageVariant2 = TypedDict(
    "NativeChatMessageVariant2",
    {
        "role": Required[Literal["tool"]],
        "tool_call_id": Required[str],
        "content": Required[Union[str, list["NativeChatPart"]]],
        "name": str,
        "cache_control": "NativeCacheControl",
    },
    total=False,
)

NativeReadonly: TypeAlias = dict[str, "NativeJsonValue"]

NativeCacheControl = TypedDict(
    "NativeCacheControl",
    {
        "type": Required[Literal["ephemeral"]],
        "ttl": str,
    },
    total=False,
)

NativeReadonly2: TypeAlias = dict[str, "NativeJsonValue"]

NativeOmit = TypedDict(
    "NativeOmit",
    {
        "name": Required[str],
        "description": str,
        "strict": Union[None, Literal[False], Literal[True]],
        "schema": Required["NativeReadonly"],
    },
    total=False,
)

NativeReadonly3: TypeAlias = dict[str, float]

NativeWireUsage = TypedDict(
    "NativeWireUsage",
    {
        "prompt_tokens": Required[float],
        "completion_tokens": Required[float],
        "total_tokens": Required[float],
        "prompt_tokens_details": "NativeWireUsagePromptTokensDetails",
        "completion_tokens_details": "NativeWireUsageCompletionTokensDetails",
    },
    total=False,
)

NativeWireUsagePromptTokensDetails = TypedDict(
    "NativeWireUsagePromptTokensDetails",
    {
        "cached_tokens": float,
        "cache_write_tokens": float,
    },
    total=False,
)

NativeWireUsageCompletionTokensDetails = TypedDict(
    "NativeWireUsageCompletionTokensDetails",
    {
        "reasoning_tokens": Required[float],
    },
    total=False,
)

NativeFidelityDecision = TypedDict(
    "NativeFidelityDecision",
    {
        "policy": Required["NativeFidelityPolicy"],
        "providerProfileId": Required[str],
        "fidelity": Required[
            Union[Literal["native"], Literal["lossless_transform"], Literal["lossy_transform"]]
        ],
        "degradations": Required[list["NativeFidelityDegradation"]],
        "issues": list["NativeFidelityIssue"],
    },
    total=False,
)

NativeReadonly4: TypeAlias = dict[str, Any]

NativePublicWireToolCall: TypeAlias = Union[
    "NativeWireToolCall", "NativePublicWireToolCallVariant1"
]

NativePublicWireToolCallVariant1 = TypedDict(
    "NativePublicWireToolCallVariant1",
    {
        "id": Required[str],
        "type": Required[Literal["custom"]],
        "custom": Required["NativePublicWireToolCallVariant1Custom"],
    },
    total=False,
)

NativePublicWireToolCallVariant1Custom = TypedDict(
    "NativePublicWireToolCallVariant1Custom",
    {
        "name": Required[str],
        "input": Required[str],
    },
    total=False,
)

NativeChatReasoningDetail = TypedDict(
    "NativeChatReasoningDetail",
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
        "tokedex": Required["NativeChatReasoningDetailTokedex"],
    },
    total=False,
)

NativeChatReasoningDetailTokedex = TypedDict(
    "NativeChatReasoningDetailTokedex",
    {
        "provider": Required[str],
        "continuation_domain": Required[str],
        "model": Required[str],
    },
    total=False,
)

NativeChatUrlCitation = TypedDict(
    "NativeChatUrlCitation",
    {
        "type": Required[Literal["url_citation"]],
        "url_citation": Required["NativeChatUrlCitationUrlCitation"],
    },
    total=False,
)

NativeChatUrlCitationUrlCitation = TypedDict(
    "NativeChatUrlCitationUrlCitation",
    {
        "url": Required[str],
        "title": Required[str],
        "start_index": Required[float],
        "end_index": Required[float],
    },
    total=False,
)

NativeResponseItem: TypeAlias = Union[
    "NativeResponseMessage",
    "NativeResponseItemVariant1",
    "NativeResponseItemVariant2",
    "NativeResponseItemVariant3",
    "NativeResponseItemVariant4",
    "NativeResponseItemVariant5",
    "NativeResponseItemVariant6",
    "NativeResponseItemVariant7",
]

NativeResponseItemVariant1 = TypedDict(
    "NativeResponseItemVariant1",
    {
        "type": Required[Literal["function_call"]],
        "id": str,
        "call_id": Required[str],
        "name": Required[str],
        "arguments": Required[str],
        "status": str,
        "namespace": str,
        "caller": Union[None, "NativeReadonly2"],
        "extra_content": "NativeResponseItemVariant1ExtraContent",
    },
    total=False,
)

NativeResponseItemVariant1ExtraContent = TypedDict(
    "NativeResponseItemVariant1ExtraContent",
    {
        "google": Required["NativeResponseItemVariant1ExtraContentGoogle"],
    },
    total=False,
)

NativeResponseItemVariant1ExtraContentGoogle = TypedDict(
    "NativeResponseItemVariant1ExtraContentGoogle",
    {
        "thought_signature": Required[str],
    },
    total=False,
)

NativeResponseItemVariant2 = TypedDict(
    "NativeResponseItemVariant2",
    {
        "type": Required[Literal["function_call_output"]],
        "id": str,
        "call_id": Required[str],
        "output": Required[Union[str, list["NativeResponsePart"]]],
        "caller": Union[None, "NativeReadonly2"],
        "status": str,
    },
    total=False,
)

NativeResponseItemVariant3 = TypedDict(
    "NativeResponseItemVariant3",
    {
        "type": Required[Literal["reasoning"]],
        "id": str,
        "summary": list["NativeResponseItemVariant3SummaryItem"],
        "content": list["NativeResponseItemVariant3ContentItem"],
        "encrypted_content": Union[None, str],
        "status": str,
    },
    total=False,
)

NativeResponseItemVariant3SummaryItem = TypedDict(
    "NativeResponseItemVariant3SummaryItem",
    {
        "type": Required[Literal["summary_text"]],
        "text": Required[str],
    },
    total=False,
)

NativeResponseItemVariant3ContentItem = TypedDict(
    "NativeResponseItemVariant3ContentItem",
    {
        "type": Required[Literal["reasoning_text"]],
        "text": Required[str],
    },
    total=False,
)

NativeResponseItemVariant4 = TypedDict(
    "NativeResponseItemVariant4",
    {
        "type": Required[Literal["item_reference"]],
        "id": Required[str],
    },
    total=False,
)

NativeResponseItemVariant5 = TypedDict(
    "NativeResponseItemVariant5",
    {
        "type": Required[Literal["custom_tool_call"]],
        "id": str,
        "call_id": Required[str],
        "name": Required[str],
        "input": Required[str],
        "namespace": str,
        "caller": Union[None, "NativeReadonly2"],
        "status": str,
    },
    total=False,
)

NativeResponseItemVariant6 = TypedDict(
    "NativeResponseItemVariant6",
    {
        "type": Required[Literal["custom_tool_call_output"]],
        "id": str,
        "call_id": Required[str],
        "output": Required[Union[str, list["NativeResponsePart"]]],
        "caller": Union[None, "NativeReadonly2"],
        "status": str,
    },
    total=False,
)

NativeResponseItemVariant7 = TypedDict(
    "NativeResponseItemVariant7",
    {
        "type": Required["NativeHostedItemType"],
        "id": str,
    },
    total=False,
)

NativeFunctionTool = TypedDict(
    "NativeFunctionTool",
    {
        "type": Required[Literal["function"]],
        "name": Required[str],
        "description": Union[None, str],
        "parameters": Union[None, "NativeReadonly"],
        "strict": Union[None, Literal[False], Literal[True]],
        "output_schema": Union[None, "NativeReadonly"],
        "allowed_callers": Union[None, list[str]],
        "defer_loading": Union[None, Literal[False], Literal[True]],
    },
    total=False,
)

NativeResponseMcpTool = TypedDict(
    "NativeResponseMcpTool",
    {
        "type": Required[Literal["mcp"]],
        "server_label": Required[str],
        "server_url": str,
        "connector_id": str,
        "authorization": str,
        "headers": "NativeReadonly5",
    },
    total=False,
)

NativeResponseWebSearchTool = TypedDict(
    "NativeResponseWebSearchTool",
    {
        "type": Required[Literal["web_search"]],
        "external_web_access": Union[None, Literal[False], Literal[True]],
    },
    total=False,
)

NativeJsonValue: TypeAlias = Union[
    None,
    str,
    float,
    Literal[False],
    Literal[True],
    list["NativeJsonValue"],
    dict[str, "NativeJsonValue"],
]

NativeResponseToolTarget: TypeAlias = Union[
    "NativeResponseToolTargetVariant0",
    "NativeResponseToolTargetVariant1",
    "NativeResponseToolTargetVariant2",
]

NativeResponseToolTargetVariant0 = TypedDict(
    "NativeResponseToolTargetVariant0",
    {
        "type": Required[Union[Literal["function"], Literal["custom"]]],
        "name": Required[str],
    },
    total=False,
)

NativeResponseToolTargetVariant1 = TypedDict(
    "NativeResponseToolTargetVariant1",
    {
        "type": Required[Literal["mcp"]],
        "server_label": Required[str],
        "name": str,
    },
    total=False,
)

NativeResponseToolTargetVariant2 = TypedDict(
    "NativeResponseToolTargetVariant2",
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

NativeReasoning = TypedDict(
    "NativeReasoning",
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

NativeResponseFormat: TypeAlias = Union[
    "NativeResponseFormatVariant0", "NativeResponseFormatVariant1"
]

NativeResponseFormatVariant0 = TypedDict(
    "NativeResponseFormatVariant0",
    {
        "type": Required[Union[Literal["text"], Literal["json_object"]]],
    },
    total=False,
)

NativeResponseFormatVariant1 = TypedDict(
    "NativeResponseFormatVariant1",
    {
        "type": Required[Literal["json_schema"]],
        "name": Required[str],
        "schema": Required["NativeReadonly"],
        "strict": Union[None, Literal[False], Literal[True]],
        "description": str,
    },
    total=False,
)

NativeReadonly5: TypeAlias = dict[str, str]

NativeReadonly6: TypeAlias = dict[str, "NativeJsonValue"]

NativeResponsePart: TypeAlias = Union[
    "NativeResponsePartVariant0",
    "NativeResponsePartVariant1",
    "NativeResponsePartVariant2",
    "NativeResponsePartVariant3",
    "NativeResponsePartVariant4",
    "NativeResponsePartVariant5",
    "NativeResponsePartVariant6",
    "NativeResponsePartVariant7",
]

NativeResponsePartVariant0 = TypedDict(
    "NativeResponsePartVariant0",
    {
        "type": Required[Literal["input_text"]],
        "text": Required[str],
        "prompt_cache_breakpoint": "NativeResponsePartVariant0PromptCacheBreakpoint",
    },
    total=False,
)

NativeResponsePartVariant0PromptCacheBreakpoint = TypedDict(
    "NativeResponsePartVariant0PromptCacheBreakpoint",
    {
        "mode": Required[Literal["explicit"]],
    },
    total=False,
)

NativeResponsePartVariant1 = TypedDict(
    "NativeResponsePartVariant1",
    {
        "type": Required[Literal["input_image"]],
        "image_url": str,
        "file_id": str,
        "media_type": str,
        "detail": Union[
            None, Literal["low"], Literal["high"], Literal["auto"], Literal["original"]
        ],
        "prompt_cache_breakpoint": "NativeResponsePartVariant1PromptCacheBreakpoint",
    },
    total=False,
)

NativeResponsePartVariant1PromptCacheBreakpoint = TypedDict(
    "NativeResponsePartVariant1PromptCacheBreakpoint",
    {
        "mode": Required[Literal["explicit"]],
    },
    total=False,
)

NativeResponsePartVariant2 = TypedDict(
    "NativeResponsePartVariant2",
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

NativeResponsePartVariant3 = TypedDict(
    "NativeResponsePartVariant3",
    {
        "type": Required[Literal["input_audio"]],
        "input_audio": Required["NativeResponsePartVariant3InputAudio"],
    },
    total=False,
)

NativeResponsePartVariant3InputAudio = TypedDict(
    "NativeResponsePartVariant3InputAudio",
    {
        "data": Required[str],
        "format": Required[str],
    },
    total=False,
)

NativeResponsePartVariant4 = TypedDict(
    "NativeResponsePartVariant4",
    {
        "type": Required[Literal["output_text"]],
        "text": Required[str],
        "annotations": list["NativeReadonly2"],
        "logprobs": list["NativeReadonly2"],
    },
    total=False,
)

NativeResponsePartVariant5 = TypedDict(
    "NativeResponsePartVariant5",
    {
        "type": Required[Literal["refusal"]],
        "refusal": Required[str],
    },
    total=False,
)

NativeResponsePartVariant6 = TypedDict(
    "NativeResponsePartVariant6",
    {
        "type": Required[Literal["reasoning_text"]],
        "text": Required[str],
    },
    total=False,
)

NativeResponsePartVariant7 = TypedDict(
    "NativeResponsePartVariant7",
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

NativeHostedItemType: TypeAlias = Union[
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

NativeMessageInputBlock: TypeAlias = Union[
    "NativeMessageTextBlock",
    "NativeMessageInputBlockVariant1",
    "NativeMessageInputBlockVariant2",
    "NativeMessageInputBlockVariant3",
    "NativeMessageInputBlockVariant4",
    "NativeMessageInputBlockVariant5",
    "NativeMessageInputBlockVariant6",
    "NativeMessageInputBlockVariant7",
    "NativeMessageInputBlockVariant8",
    "NativeMessageInputBlockVariant9",
]

NativeMessageInputBlockVariant1 = TypedDict(
    "NativeMessageInputBlockVariant1",
    {
        "type": Required[Literal["server_tool_use"]],
        "id": Required[str],
        "name": Required[Literal["web_search"]],
        "input": Required["NativeReadonly2"],
        "cache_control": "NativeCacheControl",
        "caller": "NativeMessageInputBlockVariant1Caller",
    },
    total=False,
)

NativeMessageInputBlockVariant1Caller = TypedDict(
    "NativeMessageInputBlockVariant1Caller",
    {
        "type": Required[Literal["direct"]],
    },
    total=False,
)

NativeMessageInputBlockVariant2 = TypedDict(
    "NativeMessageInputBlockVariant2",
    {
        "type": Required[Literal["web_search_tool_result"]],
        "tool_use_id": Required[str],
        "cache_control": "NativeCacheControl",
        "caller": "NativeMessageInputBlockVariant2Caller",
        "content": Required[
            Union[
                list["NativeMessageInputBlockVariant2ContentVariant0Item"],
                "NativeMessageInputBlockVariant2ContentVariant1",
            ]
        ],
    },
    total=False,
)

NativeMessageInputBlockVariant2Caller = TypedDict(
    "NativeMessageInputBlockVariant2Caller",
    {
        "type": Required[Literal["direct"]],
    },
    total=False,
)

NativeMessageInputBlockVariant2ContentVariant0Item = TypedDict(
    "NativeMessageInputBlockVariant2ContentVariant0Item",
    {
        "type": Required[Literal["web_search_result"]],
        "url": Required[str],
        "title": Required[str],
        "encrypted_content": Required[str],
        "page_age": Union[None, str],
    },
    total=False,
)

NativeMessageInputBlockVariant2ContentVariant1 = TypedDict(
    "NativeMessageInputBlockVariant2ContentVariant1",
    {
        "type": Required[Literal["web_search_tool_result_error"]],
        "error_code": Required[str],
    },
    total=False,
)

NativeMessageInputBlockVariant3 = TypedDict(
    "NativeMessageInputBlockVariant3",
    {
        "type": Required[Literal["thinking"]],
        "thinking": Required[str],
        "signature": str,
    },
    total=False,
)

NativeMessageInputBlockVariant4 = TypedDict(
    "NativeMessageInputBlockVariant4",
    {
        "type": Required[Literal["redacted_thinking"]],
        "data": Required[str],
    },
    total=False,
)

NativeMessageInputBlockVariant5 = TypedDict(
    "NativeMessageInputBlockVariant5",
    {
        "type": Required[Literal["tool_use"]],
        "id": Required[str],
        "name": Required[str],
        "input": Required["NativeReadonly2"],
        "signature": str,
        "cache_control": "NativeCacheControl",
        "caller": "NativeMessageInputBlockVariant5Caller",
        "toolset_name": None,
    },
    total=False,
)

NativeMessageInputBlockVariant5Caller = TypedDict(
    "NativeMessageInputBlockVariant5Caller",
    {
        "type": Required[Literal["direct"]],
    },
    total=False,
)

NativeMessageInputBlockVariant6 = TypedDict(
    "NativeMessageInputBlockVariant6",
    {
        "type": Required[Literal["fallback"]],
        "from": Required["NativeMessageInputBlockVariant6From"],
        "to": Required["NativeMessageInputBlockVariant6To"],
        "trigger": Union[None, "NativeReadonly2"],
    },
    total=False,
)

NativeMessageInputBlockVariant6From = TypedDict(
    "NativeMessageInputBlockVariant6From",
    {
        "model": Required[str],
    },
    total=False,
)

NativeMessageInputBlockVariant6To = TypedDict(
    "NativeMessageInputBlockVariant6To",
    {
        "model": Required[str],
    },
    total=False,
)

NativeMessageInputBlockVariant7 = TypedDict(
    "NativeMessageInputBlockVariant7",
    {
        "type": Required[Literal["image"]],
        "source": Required["NativeMessageMediaSource"],
        "cache_control": "NativeCacheControl",
    },
    total=False,
)

NativeMessageInputBlockVariant8 = TypedDict(
    "NativeMessageInputBlockVariant8",
    {
        "type": Required[Literal["document"]],
        "source": Required[
            Union[
                "NativeMessageInputBlockVariant8SourceVariant0",
                "NativeMessageInputBlockVariant8SourceVariant1",
                "NativeMessageInputBlockVariant8SourceVariant2",
                "NativeMessageInputBlockVariant8SourceVariant3",
                "NativeMessageInputBlockVariant8SourceVariant4",
            ]
        ],
        "title": Union[None, str],
        "context": Union[None, str],
        "citations": Union[None, "NativeMessageInputBlockVariant8CitationsVariant1"],
        "cache_control": "NativeCacheControl",
    },
    total=False,
)

NativeMessageInputBlockVariant8SourceVariant0 = TypedDict(
    "NativeMessageInputBlockVariant8SourceVariant0",
    {
        "type": Required[Literal["base64"]],
        "media_type": Required[str],
        "data": Required[str],
    },
    total=False,
)

NativeMessageInputBlockVariant8SourceVariant1 = TypedDict(
    "NativeMessageInputBlockVariant8SourceVariant1",
    {
        "type": Required[Literal["url"]],
        "url": Required[str],
    },
    total=False,
)

NativeMessageInputBlockVariant8SourceVariant2 = TypedDict(
    "NativeMessageInputBlockVariant8SourceVariant2",
    {
        "type": Required[Literal["file"]],
        "file_id": Required[str],
    },
    total=False,
)

NativeMessageInputBlockVariant8SourceVariant3 = TypedDict(
    "NativeMessageInputBlockVariant8SourceVariant3",
    {
        "type": Required[Literal["text"]],
        "media_type": Required[Literal["text/plain"]],
        "data": Required[str],
    },
    total=False,
)

NativeMessageInputBlockVariant8SourceVariant4 = TypedDict(
    "NativeMessageInputBlockVariant8SourceVariant4",
    {
        "type": Required[Literal["content"]],
        "content": Required[
            Union[
                str,
                list[
                    Union[
                        "NativeMessageInputBlockVariant8SourceVariant4Content9d0699b6",
                        "NativeMessageInputBlockVariant8SourceVariant4Contentcb03f1cf",
                    ]
                ],
            ]
        ],
    },
    total=False,
)

NativeMessageInputBlockVariant8SourceVariant4Content9d0699b6 = TypedDict(
    "NativeMessageInputBlockVariant8SourceVariant4Content9d0699b6",
    {
        "type": Required[Literal["text"]],
        "text": Required[str],
    },
    total=False,
)

NativeMessageInputBlockVariant8SourceVariant4Contentcb03f1cf = TypedDict(
    "NativeMessageInputBlockVariant8SourceVariant4Contentcb03f1cf",
    {
        "type": Required[Literal["image"]],
        "source": Required["NativeMessageMediaSource"],
    },
    total=False,
)

NativeMessageInputBlockVariant8CitationsVariant1 = TypedDict(
    "NativeMessageInputBlockVariant8CitationsVariant1",
    {
        "enabled": bool,
    },
    total=False,
)

NativeMessageInputBlockVariant9 = TypedDict(
    "NativeMessageInputBlockVariant9",
    {
        "type": Required[Literal["tool_result"]],
        "tool_use_id": Required[str],
        "content": Union[
            None,
            str,
            list[
                Union[
                    "NativeMessageTextBlock",
                    "NativeMessageInputBlockVariant9ContentVariant2ItemVariant1",
                    "NativeMessageInputBlockVariant9ContentVariant2ItemVariant2",
                ]
            ],
        ],
        "is_error": bool,
        "cache_control": "NativeCacheControl",
    },
    total=False,
)

NativeMessageInputBlockVariant9ContentVariant2ItemVariant1 = TypedDict(
    "NativeMessageInputBlockVariant9ContentVariant2ItemVariant1",
    {
        "type": Required[Literal["image"]],
        "source": Required["NativeMessageMediaSource"],
        "cache_control": "NativeCacheControl",
    },
    total=False,
)

NativeMessageInputBlockVariant9ContentVariant2ItemVariant2 = TypedDict(
    "NativeMessageInputBlockVariant9ContentVariant2ItemVariant2",
    {
        "type": Required[Literal["document"]],
        "source": Required[
            Union[
                "NativeMessageInputBlockVariant9ContentVariant2ItemVa1490c6bf",
                "NativeMessageInputBlockVariant9ContentVariant2ItemVab18903ce",
                "NativeMessageInputBlockVariant9ContentVariant2ItemVac22b6bda",
                "NativeMessageInputBlockVariant9ContentVariant2ItemVa3d250c3c",
                "NativeMessageInputBlockVariant9ContentVariant2ItemVaf596972f",
            ]
        ],
        "title": Union[None, str],
        "context": Union[None, str],
        "citations": Union[None, "NativeMessageInputBlockVariant9ContentVariant2ItemVa9538bfad"],
        "cache_control": "NativeCacheControl",
    },
    total=False,
)

NativeMessageInputBlockVariant9ContentVariant2ItemVa1490c6bf = TypedDict(
    "NativeMessageInputBlockVariant9ContentVariant2ItemVa1490c6bf",
    {
        "type": Required[Literal["base64"]],
        "media_type": Required[str],
        "data": Required[str],
    },
    total=False,
)

NativeMessageInputBlockVariant9ContentVariant2ItemVab18903ce = TypedDict(
    "NativeMessageInputBlockVariant9ContentVariant2ItemVab18903ce",
    {
        "type": Required[Literal["url"]],
        "url": Required[str],
    },
    total=False,
)

NativeMessageInputBlockVariant9ContentVariant2ItemVac22b6bda = TypedDict(
    "NativeMessageInputBlockVariant9ContentVariant2ItemVac22b6bda",
    {
        "type": Required[Literal["file"]],
        "file_id": Required[str],
    },
    total=False,
)

NativeMessageInputBlockVariant9ContentVariant2ItemVa3d250c3c = TypedDict(
    "NativeMessageInputBlockVariant9ContentVariant2ItemVa3d250c3c",
    {
        "type": Required[Literal["text"]],
        "media_type": Required[Literal["text/plain"]],
        "data": Required[str],
    },
    total=False,
)

NativeMessageInputBlockVariant9ContentVariant2ItemVaf596972f = TypedDict(
    "NativeMessageInputBlockVariant9ContentVariant2ItemVaf596972f",
    {
        "type": Required[Literal["content"]],
        "content": Required[
            Union[
                str,
                list[
                    Union[
                        "NativeMessageInputBlockVariant9ContentVariant2ItemVa6a361372",
                        "NativeMessageInputBlockVariant9ContentVariant2ItemVaa560a28f",
                    ]
                ],
            ]
        ],
    },
    total=False,
)

NativeMessageInputBlockVariant9ContentVariant2ItemVa6a361372 = TypedDict(
    "NativeMessageInputBlockVariant9ContentVariant2ItemVa6a361372",
    {
        "type": Required[Literal["text"]],
        "text": Required[str],
    },
    total=False,
)

NativeMessageInputBlockVariant9ContentVariant2ItemVaa560a28f = TypedDict(
    "NativeMessageInputBlockVariant9ContentVariant2ItemVaa560a28f",
    {
        "type": Required[Literal["image"]],
        "source": Required["NativeMessageMediaSource"],
    },
    total=False,
)

NativeMessageInputBlockVariant9ContentVariant2ItemVa9538bfad = TypedDict(
    "NativeMessageInputBlockVariant9ContentVariant2ItemVa9538bfad",
    {
        "enabled": bool,
    },
    total=False,
)

NativeMessageTextBlock = TypedDict(
    "NativeMessageTextBlock",
    {
        "type": Required[Literal["text"]],
        "text": Required[str],
        "cache_control": "NativeCacheControl",
        "citations": list["NativeReadonly2"],
    },
    total=False,
)

NativeMessageFallback = TypedDict(
    "NativeMessageFallback",
    {
        "model": Required[str],
        "max_tokens": Union[None, float],
        "thinking": Union[
            None,
            "NativeMessageFallbackThinkingVariant1",
            "NativeMessageFallbackThinkingVariant2",
            "NativeMessageFallbackThinkingVariant3",
        ],
        "output_config": Union[None, "NativeMessageFallbackOutputConfig"],
        "speed": Union[None, Literal["standard"], Literal["fast"]],
    },
    total=False,
)

NativeMessageFallbackThinkingVariant1 = TypedDict(
    "NativeMessageFallbackThinkingVariant1",
    {
        "type": Required[Literal["enabled"]],
        "budget_tokens": Required[float],
        "display": Union[None, Literal["summarized"], Literal["omitted"], Literal["updates"]],
        "block_binding": Union[None, "NativeMessageFallbackThinkingVariant1BlockBindingVariant1"],
    },
    total=False,
)

NativeMessageFallbackThinkingVariant1BlockBindingVariant1 = TypedDict(
    "NativeMessageFallbackThinkingVariant1BlockBindingVariant1",
    {
        "prefix_mismatch_behavior": Union[None, Literal["error"], Literal["drop_block"]],
    },
    total=False,
)

NativeMessageFallbackThinkingVariant2 = TypedDict(
    "NativeMessageFallbackThinkingVariant2",
    {
        "type": Required[Literal["adaptive"]],
        "display": Union[None, Literal["summarized"], Literal["omitted"], Literal["updates"]],
        "block_binding": Union[None, "NativeMessageFallbackThinkingVariant2BlockBindingVariant1"],
    },
    total=False,
)

NativeMessageFallbackThinkingVariant2BlockBindingVariant1 = TypedDict(
    "NativeMessageFallbackThinkingVariant2BlockBindingVariant1",
    {
        "prefix_mismatch_behavior": Union[None, Literal["error"], Literal["drop_block"]],
    },
    total=False,
)

NativeMessageFallbackThinkingVariant3 = TypedDict(
    "NativeMessageFallbackThinkingVariant3",
    {
        "type": Required[Union[Literal["disabled"], Literal["between_tools"]]],
    },
    total=False,
)

NativeMessageOutputBlock: TypeAlias = Union[
    "NativeMessageTextBlock",
    "NativeMessageOutputBlockVariant1",
    "NativeMessageOutputBlockVariant2",
    "NativeMessageOutputBlockVariant3",
    "NativeMessageOutputBlockVariant4",
    "NativeMessageOutputBlockVariant5",
    "NativeMessageOutputBlockVariant6",
]

NativeMessageOutputBlockVariant1 = TypedDict(
    "NativeMessageOutputBlockVariant1",
    {
        "type": Required[Literal["server_tool_use"]],
        "id": Required[str],
        "name": Required[Literal["web_search"]],
        "input": Required["NativeReadonly2"],
        "cache_control": "NativeCacheControl",
        "caller": "NativeMessageOutputBlockVariant1Caller",
    },
    total=False,
)

NativeMessageOutputBlockVariant1Caller = TypedDict(
    "NativeMessageOutputBlockVariant1Caller",
    {
        "type": Required[Literal["direct"]],
    },
    total=False,
)

NativeMessageOutputBlockVariant2 = TypedDict(
    "NativeMessageOutputBlockVariant2",
    {
        "type": Required[Literal["web_search_tool_result"]],
        "tool_use_id": Required[str],
        "cache_control": "NativeCacheControl",
        "caller": "NativeMessageOutputBlockVariant2Caller",
        "content": Required[
            Union[
                list["NativeMessageOutputBlockVariant2ContentVariant0Item"],
                "NativeMessageOutputBlockVariant2ContentVariant1",
            ]
        ],
    },
    total=False,
)

NativeMessageOutputBlockVariant2Caller = TypedDict(
    "NativeMessageOutputBlockVariant2Caller",
    {
        "type": Required[Literal["direct"]],
    },
    total=False,
)

NativeMessageOutputBlockVariant2ContentVariant0Item = TypedDict(
    "NativeMessageOutputBlockVariant2ContentVariant0Item",
    {
        "type": Required[Literal["web_search_result"]],
        "url": Required[str],
        "title": Required[str],
        "encrypted_content": Required[str],
        "page_age": Union[None, str],
    },
    total=False,
)

NativeMessageOutputBlockVariant2ContentVariant1 = TypedDict(
    "NativeMessageOutputBlockVariant2ContentVariant1",
    {
        "type": Required[Literal["web_search_tool_result_error"]],
        "error_code": Required[str],
    },
    total=False,
)

NativeMessageOutputBlockVariant3 = TypedDict(
    "NativeMessageOutputBlockVariant3",
    {
        "type": Required[Literal["thinking"]],
        "thinking": Required[str],
        "signature": str,
    },
    total=False,
)

NativeMessageOutputBlockVariant4 = TypedDict(
    "NativeMessageOutputBlockVariant4",
    {
        "type": Required[Literal["redacted_thinking"]],
        "data": Required[str],
    },
    total=False,
)

NativeMessageOutputBlockVariant5 = TypedDict(
    "NativeMessageOutputBlockVariant5",
    {
        "type": Required[Literal["tool_use"]],
        "id": Required[str],
        "name": Required[str],
        "input": Required["NativeReadonly2"],
        "signature": str,
        "cache_control": "NativeCacheControl",
        "caller": "NativeMessageOutputBlockVariant5Caller",
        "toolset_name": None,
    },
    total=False,
)

NativeMessageOutputBlockVariant5Caller = TypedDict(
    "NativeMessageOutputBlockVariant5Caller",
    {
        "type": Required[Literal["direct"]],
    },
    total=False,
)

NativeMessageOutputBlockVariant6 = TypedDict(
    "NativeMessageOutputBlockVariant6",
    {
        "type": Required[Literal["fallback"]],
        "from": Required["NativeMessageOutputBlockVariant6From"],
        "to": Required["NativeMessageOutputBlockVariant6To"],
        "trigger": Union[None, "NativeReadonly2"],
    },
    total=False,
)

NativeMessageOutputBlockVariant6From = TypedDict(
    "NativeMessageOutputBlockVariant6From",
    {
        "model": Required[str],
    },
    total=False,
)

NativeMessageOutputBlockVariant6To = TypedDict(
    "NativeMessageOutputBlockVariant6To",
    {
        "model": Required[str],
    },
    total=False,
)

NativeMessageUsage = TypedDict(
    "NativeMessageUsage",
    {
        "input_tokens": Required[float],
        "output_tokens": Required[float],
        "cache_read_input_tokens": float,
        "cache_creation_input_tokens": float,
        "output_tokens_details": Union[None, "NativeAnthropicOutputTokensDetailsWire"],
        "cache_creation": Union[None, "NativeMessageCacheCreation"],
        "inference_geo": Union[None, str],
        "speed": Union[None, Literal["standard"], Literal["fast"]],
        "service_tier": Union[None, Literal["standard"], Literal["priority"], Literal["batch"]],
        "server_tool_use": Union[None, "NativeMessageUsageServerToolUseVariant1"],
        "iterations": Union[
            None,
            list[
                Union[
                    "NativeMessageUsageIterationsVariant1ItemVariant0",
                    "NativeMessageUsageIterationsVariant1ItemVariant1",
                ]
            ],
        ],
        "fallback_credit": Union[None, "NativeMessageUsageFallbackCreditVariant1"],
    },
    total=False,
)

NativeMessageUsageServerToolUseVariant1 = TypedDict(
    "NativeMessageUsageServerToolUseVariant1",
    {
        "web_fetch_requests": Required[float],
        "web_search_requests": Required[float],
    },
    total=False,
)

NativeMessageUsageIterationsVariant1ItemVariant0 = TypedDict(
    "NativeMessageUsageIterationsVariant1ItemVariant0",
    {
        "type": Required[
            Union[Literal["message"], Literal["advisor_message"], Literal["fallback_message"]]
        ],
        "model": Required[Union[None, str]],
        "input_tokens": Required[float],
        "output_tokens": Required[float],
        "cache_creation_input_tokens": Required[float],
        "cache_read_input_tokens": Required[float],
        "cache_creation": Union[None, "NativeMessageCacheCreation"],
    },
    total=False,
)

NativeMessageUsageIterationsVariant1ItemVariant1 = TypedDict(
    "NativeMessageUsageIterationsVariant1ItemVariant1",
    {
        "type": Required[Literal["compaction"]],
        "input_tokens": Required[float],
        "output_tokens": Required[float],
        "cache_creation_input_tokens": Required[float],
        "cache_read_input_tokens": Required[float],
        "cache_creation": Union[None, "NativeMessageCacheCreation"],
    },
    total=False,
)

NativeMessageUsageFallbackCreditVariant1 = TypedDict(
    "NativeMessageUsageFallbackCreditVariant1",
    {
        "status": Required[
            Union[
                "NativeMessageUsageFallbackCreditVariant1StatusVariant0",
                "NativeMessageUsageFallbackCreditVariant1StatusVariant1",
            ]
        ],
    },
    total=False,
)

NativeMessageUsageFallbackCreditVariant1StatusVariant0 = TypedDict(
    "NativeMessageUsageFallbackCreditVariant1StatusVariant0",
    {
        "type": Required[Literal["redeemed"]],
    },
    total=False,
)

NativeMessageUsageFallbackCreditVariant1StatusVariant1 = TypedDict(
    "NativeMessageUsageFallbackCreditVariant1StatusVariant1",
    {
        "type": Required[Literal["not_applied"]],
        "reason": Required[str],
        "remove_to_redeem": list[str],
    },
    total=False,
)

NativePartial = TypedDict(
    "NativePartial",
    {
        "input_tokens": float,
        "output_tokens": float,
        "cache_read_input_tokens": float,
        "cache_creation_input_tokens": float,
        "output_tokens_details": Union[None, "NativeAnthropicOutputTokensDetailsWire"],
        "cache_creation": Union[None, "NativeMessageCacheCreation"],
        "inference_geo": Union[None, str],
        "speed": Union[None, Literal["standard"], Literal["fast"]],
        "service_tier": Union[None, Literal["standard"], Literal["priority"], Literal["batch"]],
        "server_tool_use": Union[None, "NativePartialServerToolUseVariant1"],
        "iterations": Union[
            None,
            list[
                Union[
                    "NativePartialIterationsVariant1ItemVariant0",
                    "NativePartialIterationsVariant1ItemVariant1",
                ]
            ],
        ],
        "fallback_credit": Union[None, "NativePartialFallbackCreditVariant1"],
    },
    total=False,
)

NativePartialServerToolUseVariant1 = TypedDict(
    "NativePartialServerToolUseVariant1",
    {
        "web_fetch_requests": Required[float],
        "web_search_requests": Required[float],
    },
    total=False,
)

NativePartialIterationsVariant1ItemVariant0 = TypedDict(
    "NativePartialIterationsVariant1ItemVariant0",
    {
        "type": Required[
            Union[Literal["message"], Literal["advisor_message"], Literal["fallback_message"]]
        ],
        "model": Required[Union[None, str]],
        "input_tokens": Required[float],
        "output_tokens": Required[float],
        "cache_creation_input_tokens": Required[float],
        "cache_read_input_tokens": Required[float],
        "cache_creation": Union[None, "NativeMessageCacheCreation"],
    },
    total=False,
)

NativePartialIterationsVariant1ItemVariant1 = TypedDict(
    "NativePartialIterationsVariant1ItemVariant1",
    {
        "type": Required[Literal["compaction"]],
        "input_tokens": Required[float],
        "output_tokens": Required[float],
        "cache_creation_input_tokens": Required[float],
        "cache_read_input_tokens": Required[float],
        "cache_creation": Union[None, "NativeMessageCacheCreation"],
    },
    total=False,
)

NativePartialFallbackCreditVariant1 = TypedDict(
    "NativePartialFallbackCreditVariant1",
    {
        "status": Required[
            Union[
                "NativePartialFallbackCreditVariant1StatusVariant0",
                "NativePartialFallbackCreditVariant1StatusVariant1",
            ]
        ],
    },
    total=False,
)

NativePartialFallbackCreditVariant1StatusVariant0 = TypedDict(
    "NativePartialFallbackCreditVariant1StatusVariant0",
    {
        "type": Required[Literal["redeemed"]],
    },
    total=False,
)

NativePartialFallbackCreditVariant1StatusVariant1 = TypedDict(
    "NativePartialFallbackCreditVariant1StatusVariant1",
    {
        "type": Required[Literal["not_applied"]],
        "reason": Required[str],
        "remove_to_redeem": list[str],
    },
    total=False,
)

NativeGeminiContent = TypedDict(
    "NativeGeminiContent",
    {
        "role": Union[Literal["model"], Literal["user"]],
        "parts": Required[list["NativeGeminiPart"]],
    },
    total=False,
)

NativeGeminiGenerationConfig = TypedDict(
    "NativeGeminiGenerationConfig",
    {
        "temperature": float,
        "topP": float,
        "topK": float,
        "seed": float,
        "presencePenalty": float,
        "frequencyPenalty": float,
        "maxOutputTokens": float,
        "stopSequences": list[str],
        "candidateCount": float,
        "thinkingConfig": "NativeGeminiGenerationConfigThinkingconfig",
        "responseLogprobs": bool,
        "logprobs": float,
        "responseMimeType": str,
        "responseSchema": "NativeReadonly",
        "responseJsonSchema": "NativeReadonly",
        "responseModalities": list[Literal["TEXT"]],
        "mediaResolution": "NativeGeminiMediaResolution",
        "enableEnhancedCivicAnswers": bool,
    },
    total=False,
)

NativeGeminiGenerationConfigThinkingconfig = TypedDict(
    "NativeGeminiGenerationConfigThinkingconfig",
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

NativeChatPart: TypeAlias = Union[
    "NativeChatPartVariant0",
    "NativeChatPartVariant1",
    "NativeChatPartVariant2",
    "NativeChatPartVariant3",
]

NativeChatPartVariant0 = TypedDict(
    "NativeChatPartVariant0",
    {
        "type": Required[Literal["text"]],
        "text": Required[str],
        "cache_control": "NativeCacheControl",
    },
    total=False,
)

NativeChatPartVariant1 = TypedDict(
    "NativeChatPartVariant1",
    {
        "type": Required[Literal["image_url"]],
        "image_url": Required["NativeChatPartVariant1ImageUrl"],
    },
    total=False,
)

NativeChatPartVariant1ImageUrl = TypedDict(
    "NativeChatPartVariant1ImageUrl",
    {
        "url": Required[str],
        "detail": "NativeImageDetail",
    },
    total=False,
)

NativeChatPartVariant2 = TypedDict(
    "NativeChatPartVariant2",
    {
        "type": Required[Literal["input_audio"]],
        "input_audio": Required["NativeChatPartVariant2InputAudio"],
    },
    total=False,
)

NativeChatPartVariant2InputAudio = TypedDict(
    "NativeChatPartVariant2InputAudio",
    {
        "data": Required[str],
        "format": Required[str],
    },
    total=False,
)

NativeChatPartVariant3 = TypedDict(
    "NativeChatPartVariant3",
    {
        "type": Required[Literal["file"]],
        "file": Required["NativeChatPartVariant3File"],
    },
    total=False,
)

NativeChatPartVariant3File = TypedDict(
    "NativeChatPartVariant3File",
    {
        "file_id": str,
        "file_data": str,
        "filename": str,
    },
    total=False,
)

NativeAssistantChatPart: TypeAlias = Union[
    "NativeAssistantChatPartVariant0", "NativeAssistantChatPartVariant1"
]

NativeAssistantChatPartVariant0 = TypedDict(
    "NativeAssistantChatPartVariant0",
    {
        "type": Required[Literal["text"]],
        "text": Required[str],
        "cache_control": "NativeCacheControl",
    },
    total=False,
)

NativeAssistantChatPartVariant1 = TypedDict(
    "NativeAssistantChatPartVariant1",
    {
        "type": Required[Literal["refusal"]],
        "refusal": Required[str],
    },
    total=False,
)

NativeFunctionCall = TypedDict(
    "NativeFunctionCall",
    {
        "id": Required[str],
        "type": Required[Literal["function"]],
        "function": Required["NativeFunctionCallFunction"],
    },
    total=False,
)

NativeFunctionCallFunction = TypedDict(
    "NativeFunctionCallFunction",
    {
        "name": Required[str],
        "arguments": Required[str],
    },
    total=False,
)

NativeCustomCall = TypedDict(
    "NativeCustomCall",
    {
        "id": Required[str],
        "type": Required[Literal["custom"]],
        "custom": Required["NativeCustomCallCustom"],
    },
    total=False,
)

NativeCustomCallCustom = TypedDict(
    "NativeCustomCallCustom",
    {
        "name": Required[str],
        "input": Required[str],
    },
    total=False,
)

NativeFidelityPolicy: TypeAlias = Union[Literal["strict"], Literal["best_effort"]]

NativeFidelityDegradation = TypedDict(
    "NativeFidelityDegradation",
    {
        "code": Required[str],
        "path": Required[str],
        "relatedPaths": list[str],
        "feature": Required[str],
        "action": Required["NativeFidelityDegradationAction"],
        "source": Required[str],
        "target": str,
        "reasoning": "NativeFidelityDegradationReasoning",
        "reason": Required[str],
        "providerProfileId": str,
    },
    total=False,
)

NativeFidelityDegradationReasoning = TypedDict(
    "NativeFidelityDegradationReasoning",
    {
        "requested": Required["NativeFidelityReasoningSettings"],
        "effective": Required["NativeFidelityReasoningSettings"],
    },
    total=False,
)

NativeFidelityIssue = TypedDict(
    "NativeFidelityIssue",
    {
        "code": str,
        "path": Required[str],
        "relatedPaths": list[str],
        "feature": Required[str],
        "fidelity": Required["NativeFidelity"],
        "reason": str,
        "providerProfileId": str,
    },
    total=False,
)

NativeWireToolCall = TypedDict(
    "NativeWireToolCall",
    {
        "id": Required[str],
        "type": Required[Literal["function"]],
        "function": Required["NativeWireToolCallFunction"],
        "extra_content": "NativeToolCallSignatureExtra",
    },
    total=False,
)

NativeWireToolCallFunction = TypedDict(
    "NativeWireToolCallFunction",
    {
        "name": Required[str],
        "arguments": Required[str],
    },
    total=False,
)

NativeResponseMessage = TypedDict(
    "NativeResponseMessage",
    {
        "type": Literal["message"],
        "id": str,
        "role": Required[
            Union[Literal["system"], Literal["assistant"], Literal["user"], Literal["developer"]]
        ],
        "content": Union[None, str, list["NativeResponsePart"]],
        "status": Union[Literal["in_progress"], Literal["completed"], Literal["incomplete"]],
        "phase": Union[Literal["commentary"], Literal["final_answer"]],
    },
    total=False,
)

NativeMessageMediaSource: TypeAlias = Union[
    "NativeMessageMediaSourceVariant0",
    "NativeMessageMediaSourceVariant1",
    "NativeMessageMediaSourceVariant2",
]

NativeMessageMediaSourceVariant0 = TypedDict(
    "NativeMessageMediaSourceVariant0",
    {
        "type": Required[Literal["base64"]],
        "media_type": Required[str],
        "data": Required[str],
    },
    total=False,
)

NativeMessageMediaSourceVariant1 = TypedDict(
    "NativeMessageMediaSourceVariant1",
    {
        "type": Required[Literal["url"]],
        "url": Required[str],
    },
    total=False,
)

NativeMessageMediaSourceVariant2 = TypedDict(
    "NativeMessageMediaSourceVariant2",
    {
        "type": Required[Literal["file"]],
        "file_id": Required[str],
    },
    total=False,
)

NativeMessageFallbackOutputConfig = TypedDict(
    "NativeMessageFallbackOutputConfig",
    {
        "effort": Union[
            None,
            Literal["low"],
            Literal["medium"],
            Literal["high"],
            Literal["xhigh"],
            Literal["max"],
        ],
        "format": Union[None, "NativeMessageFallbackOutputConfigFormatVariant1"],
        "task_budget": Union[None, "NativeMessageFallbackOutputConfigTaskBudgetVariant1"],
    },
    total=False,
)

NativeMessageFallbackOutputConfigFormatVariant1 = TypedDict(
    "NativeMessageFallbackOutputConfigFormatVariant1",
    {
        "type": Required[Literal["json_schema"]],
        "schema": Required["NativeReadonly"],
    },
    total=False,
)

NativeMessageFallbackOutputConfigTaskBudgetVariant1 = TypedDict(
    "NativeMessageFallbackOutputConfigTaskBudgetVariant1",
    {
        "type": Required[Literal["tokens"]],
        "total": Required[float],
        "remaining": Union[None, float],
    },
    total=False,
)

NativeAnthropicOutputTokensDetailsWire = TypedDict(
    "NativeAnthropicOutputTokensDetailsWire",
    {
        "thinking_tokens": Required[float],
    },
    total=False,
)

NativeMessageCacheCreation = TypedDict(
    "NativeMessageCacheCreation",
    {
        "ephemeral_1h_input_tokens": Required[float],
        "ephemeral_5m_input_tokens": Required[float],
    },
    total=False,
)

NativeGeminiPart: TypeAlias = Union[
    "NativeGeminiPartVariant0",
    "NativeGeminiPartVariant1",
    "NativeGeminiPartVariant2",
    "NativeGeminiPartVariant3",
    "NativeGeminiPartVariant4",
    "NativeGeminiPartVariant5",
    "NativeGeminiPartVariant6",
    "NativeGeminiPartVariant7",
    "NativeGeminiPartVariant8",
]

NativeGeminiPartVariant0 = TypedDict(
    "NativeGeminiPartVariant0",
    {
        "text": Required[str],
        "thought": bool,
        "thoughtSignature": str,
    },
    total=False,
)

NativeGeminiPartVariant1 = TypedDict(
    "NativeGeminiPartVariant1",
    {
        "inlineData": Required["NativeGeminiPartVariant1Inlinedata"],
        "videoMetadata": "NativeGeminiVideoMetadata",
        "mediaResolution": "NativeGeminiPartMediaResolution",
    },
    total=False,
)

NativeGeminiPartVariant1Inlinedata = TypedDict(
    "NativeGeminiPartVariant1Inlinedata",
    {
        "mimeType": Required[str],
        "data": Required[str],
    },
    total=False,
)

NativeGeminiPartVariant2 = TypedDict(
    "NativeGeminiPartVariant2",
    {
        "fileData": Required["NativeGeminiPartVariant2Filedata"],
        "videoMetadata": "NativeGeminiVideoMetadata",
        "mediaResolution": "NativeGeminiPartMediaResolution",
    },
    total=False,
)

NativeGeminiPartVariant2Filedata = TypedDict(
    "NativeGeminiPartVariant2Filedata",
    {
        "fileUri": Required[str],
        "mimeType": str,
    },
    total=False,
)

NativeGeminiPartVariant3 = TypedDict(
    "NativeGeminiPartVariant3",
    {
        "functionCall": Required["NativeGeminiPartVariant3Functioncall"],
        "thoughtSignature": str,
    },
    total=False,
)

NativeGeminiPartVariant3Functioncall = TypedDict(
    "NativeGeminiPartVariant3Functioncall",
    {
        "id": str,
        "name": Required[str],
        "args": "NativeReadonly",
    },
    total=False,
)

NativeGeminiPartVariant4 = TypedDict(
    "NativeGeminiPartVariant4",
    {
        "functionResponse": Required["NativeGeminiPartVariant4Functionresponse"],
    },
    total=False,
)

NativeGeminiPartVariant4Functionresponse = TypedDict(
    "NativeGeminiPartVariant4Functionresponse",
    {
        "id": str,
        "name": Required[str],
        "response": Required["NativeReadonly"],
    },
    total=False,
)

NativeGeminiPartVariant5 = TypedDict(
    "NativeGeminiPartVariant5",
    {
        "executableCode": Required["NativeGeminiPartVariant5Executablecode"],
        "thoughtSignature": str,
    },
    total=False,
)

NativeGeminiPartVariant5Executablecode = TypedDict(
    "NativeGeminiPartVariant5Executablecode",
    {
        "id": str,
        "language": Required[str],
        "code": Required[str],
    },
    total=False,
)

NativeGeminiPartVariant6 = TypedDict(
    "NativeGeminiPartVariant6",
    {
        "codeExecutionResult": Required["NativeGeminiPartVariant6Codeexecutionresult"],
        "thoughtSignature": str,
    },
    total=False,
)

NativeGeminiPartVariant6Codeexecutionresult = TypedDict(
    "NativeGeminiPartVariant6Codeexecutionresult",
    {
        "id": str,
        "outcome": Required[str],
        "output": str,
    },
    total=False,
)

NativeGeminiPartVariant7 = TypedDict(
    "NativeGeminiPartVariant7",
    {
        "toolCall": Required["NativeGeminiPartVariant7Toolcall"],
        "thoughtSignature": str,
    },
    total=False,
)

NativeGeminiPartVariant7Toolcall = TypedDict(
    "NativeGeminiPartVariant7Toolcall",
    {
        "id": str,
        "toolType": Required[str],
        "args": "NativeReadonly",
    },
    total=False,
)

NativeGeminiPartVariant8 = TypedDict(
    "NativeGeminiPartVariant8",
    {
        "toolResponse": Required["NativeGeminiPartVariant8Toolresponse"],
        "thoughtSignature": str,
    },
    total=False,
)

NativeGeminiPartVariant8Toolresponse = TypedDict(
    "NativeGeminiPartVariant8Toolresponse",
    {
        "id": str,
        "toolType": Required[str],
        "response": "NativeReadonly",
    },
    total=False,
)

NativeGeminiMediaResolution: TypeAlias = Union[
    Literal["MEDIA_RESOLUTION_UNSPECIFIED"],
    Literal["MEDIA_RESOLUTION_LOW"],
    Literal["MEDIA_RESOLUTION_MEDIUM"],
    Literal["MEDIA_RESOLUTION_HIGH"],
    Literal["MEDIA_RESOLUTION_ULTRA_HIGH"],
]

NativeImageDetail: TypeAlias = Union[
    Literal["low"], Literal["high"], Literal["auto"], Literal["original"]
]

NativeFidelityDegradationAction: TypeAlias = Union[
    Literal["approximate"],
    Literal["omit"],
    Literal["provider_default"],
    Literal["forward_unhonoured"],
    Literal["serialize"],
]

NativeFidelityReasoningSettings = TypedDict(
    "NativeFidelityReasoningSettings",
    {
        "mode": Union[
            Literal["disabled"],
            Literal["adaptive"],
            Literal["standard"],
            Literal["manual"],
            Literal["pro"],
        ],
        "effort": "NativeReasoningEffort",
        "budgetTokens": float,
        "summary": Union[Literal["auto"], Literal["concise"], Literal["detailed"]],
        "display": Union[Literal["summarized"], Literal["omitted"]],
    },
    total=False,
)

NativeFidelity: TypeAlias = Union[
    Literal["native"],
    Literal["lossless_transform"],
    Literal["lossy_transform"],
    Literal["unsupported"],
]

NativeToolCallSignatureExtra = TypedDict(
    "NativeToolCallSignatureExtra",
    {
        "google": Required["NativeToolCallSignatureExtraGoogle"],
    },
    total=False,
)

NativeToolCallSignatureExtraGoogle = TypedDict(
    "NativeToolCallSignatureExtraGoogle",
    {
        "thought_signature": Required[str],
    },
    total=False,
)

NativeGeminiVideoMetadata = TypedDict(
    "NativeGeminiVideoMetadata",
    {
        "fps": float,
        "startOffset": str,
        "endOffset": str,
    },
    total=False,
)

NativeGeminiPartMediaResolution = TypedDict(
    "NativeGeminiPartMediaResolution",
    {
        "level": Required["NativeGeminiMediaResolution"],
    },
    total=False,
)

NativeReasoningEffort: TypeAlias = Union[
    float,
    Literal["low"],
    Literal["medium"],
    Literal["high"],
    Literal["none"],
    Literal["minimal"],
    Literal["xhigh"],
    Literal["max"],
]
