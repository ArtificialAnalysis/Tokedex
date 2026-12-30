"""The Bedrock Converse codec, case for case with the TypeScript codec's tests.

Every body here is invented: no recorded provider bytes, no real model id.
"""

from __future__ import annotations

import copy
import json
from collections.abc import Sequence
from typing import Any

import pytest

from tokedex.codecs import bedrock_converse as codec
from tokedex.codecs.bedrock_converse import ConverseWire, StreamEndedEarly
from tokedex.core._ir_validation import CanonicalValidationError
from tokedex.core.ir import FidelityError, FidelityPolicy, request_dict

Json = dict[str, Any]

MODEL = "fixture-converse-model"
POLICIES: tuple[FidelityPolicy, ...] = ("strict", "best_effort")
TOOL: Json = {
    "type": "function",
    "name": "lookup",
    "description": "Find a fixture",
    "parameters": {"type": "object", "properties": {"q": {"type": "string"}}},
}


def request(input_value: Any, **rest: Any) -> Json:
    return request_dict({"model": MODEL, "input": input_value, **rest})


def encode(value: Json, wire: ConverseWire | None = None) -> Json:
    return codec.encode(value, wire)


def refused(
    value: Json,
    path: str,
    wire: ConverseWire | None = None,
    policies: Sequence[FidelityPolicy] = POLICIES,
) -> None:
    """Refused at both fidelities, unless told otherwise, with the issue at ``path``."""
    for policy in policies:
        found = codec.analysis(value, policy, wire)
        assert found["decision"] is None, (policy, path)
        assert any(issue["path"] == path and issue.get("reason") for issue in found["issues"]), (
            found["issues"]
        )
        with pytest.raises(FidelityError) as raised:
            encode(value, wire)
        assert any(issue.path == path for issue in raised.value.issues)


BUFFERED: Json = {
    "output": {
        "message": {
            "role": "assistant",
            "content": [
                {
                    "reasoningContent": {
                        "reasoningText": {
                            "text": "Think about the fixture.",
                            "signature": "fixture-signature-1",
                        }
                    }
                },
                {"reasoningContent": {"redactedContent": "cmVkYWN0ZWQtZml4dHVyZQ=="}},
                {"text": "Looking it up."},
                {
                    "toolUse": {
                        "toolUseId": "tooluse_fixture_1",
                        "name": "lookup",
                        "input": {"q": "fixture"},
                    }
                },
            ],
        }
    },
    "stopReason": "tool_use",
    "usage": {
        "inputTokens": 10,
        "outputTokens": 20,
        "totalTokens": 37,
        "cacheReadInputTokens": 4,
        "cacheWriteInputTokens": 3,
    },
    "metrics": {"latencyMs": 5},
}


def decode(raw: Json) -> Json:
    return codec.decode_response(raw, "amazon-bedrock", MODEL).model_dump(
        by_alias=True, exclude_unset=True
    )


def with_content(content: list[Json], **rest: Any) -> Json:
    return {**BUFFERED, "output": {"message": {"role": "assistant", "content": content}}, **rest}


# ── Request ─────────────────────────────────────────────────────────────


def test_system_text_first_user_text_and_images_and_inference_controls_without_the_model() -> None:
    body = encode(
        request(
            [
                {"type": "message", "role": "system", "content": "Be brief."},
                {
                    "type": "message",
                    "role": "user",
                    "content": [
                        {"type": "input_text", "text": "What is this?"},
                        {
                            "type": "input_image",
                            "source": {
                                "type": "base64",
                                "mediaType": "image/png",
                                "data": "iVBORw0K",
                            },
                        },
                    ],
                },
                {
                    "type": "message",
                    "role": "assistant",
                    "assistantMessageId": "am_1",
                    "content": [{"type": "output_text", "text": "A fixture.", "annotations": []}],
                },
                {"type": "message", "role": "user", "content": "Thanks."},
            ],
            instructions="You are a fixture.",
            maxOutputTokens=2048,
            temperature=0.2,
            topP=0.9,
            stop="END",
            store=False,
            truncation="disabled",
        )
    )
    assert body == {
        "system": [{"text": "You are a fixture."}, {"text": "Be brief."}],
        "messages": [
            {
                "role": "user",
                "content": [
                    {"text": "What is this?"},
                    {"image": {"format": "png", "source": {"bytes": "iVBORw0K"}}},
                ],
            },
            {"role": "assistant", "content": [{"text": "A fixture."}]},
            {"role": "user", "content": [{"text": "Thanks."}]},
        ],
        "inferenceConfig": {
            "maxTokens": 2048,
            "temperature": 0.2,
            "topP": 0.9,
            "stopSequences": ["END"],
        },
    }


@pytest.mark.parametrize(
    ("extra", "path"),
    [
        ({"seed": 7}, "$.seed"),
        ({"topK": 40}, "$.topK"),
        ({"frequencyPenalty": 0.5}, "$.frequencyPenalty"),
        ({"presencePenalty": 0.5}, "$.presencePenalty"),
        ({"logprobs": {"enabled": True, "topLogprobs": 2}}, "$.logprobs"),
        ({"logitBias": {"1": 1}}, "$.logitBias"),
        ({"store": True}, "$.store"),
        ({"reasoning": {"effort": "low"}}, "$.reasoning"),
        ({"text": {"format": {"type": "json_object"}}}, "$.text.format"),
        ({"candidateCount": 2}, "$.candidateCount"),
        ({"parallelToolCalls": False}, "$.parallelToolCalls"),
        ({"include": ["message.output_text.logprobs"]}, "$.include"),
        ({"streamOptions": {"includeUsage": False}}, "$.streamOptions.includeUsage"),
        ({"user": "u"}, "$.user"),
    ],
)
def test_refuses_every_control_converse_has_no_carrier_for(extra: Json, path: str) -> None:
    refused(request("hi", **extra), path)


def test_asking_for_encrypted_reasoning_asks_for_nothing() -> None:
    found = codec.analysis(request("hi", include=["reasoning.encrypted_content"]), "strict")
    assert found["decision"] is not None
    assert found["decision"]["fidelity"] == "native"


def test_turning_logprobs_off_asks_for_nothing() -> None:
    off = request("hi", logprobs={"enabled": False})
    assert codec.analysis(off, "strict")["decision"]["fidelity"] == "native"
    assert codec.encode(off) == codec.encode(request("hi"))


def test_a_prompt_cache_hint_is_dropped_at_best_effort_and_refused_under_strict() -> None:
    hinted = request("hi", promptCache={"key": "k"})
    code = "provider.degradation.bedrock.prompt_cache_hint_omitted"
    strict = codec.analysis(hinted, "strict")
    assert strict["decision"] is None
    assert [(issue["code"], issue["path"]) for issue in strict["issues"]] == [
        (code, "$.promptCache")
    ]
    dropped = codec.analysis(hinted, "best_effort")
    assert dropped["issues"] == []
    assert [
        (entry["code"], entry["path"], entry["action"])
        for entry in dropped["decision"]["degradations"]
    ] == [(code, "$.promptCache", "omit")]
    assert codec.encode(hinted) == codec.encode(request("hi"))


def _marked_history(marked: bool) -> Json:
    mark: Json = {"promptCacheBreakpoint": {"type": "prompt_cache_breakpoint"}} if marked else {}
    image = {"type": "base64", "mediaType": "image/png", "data": "iVBORw0K"}
    return request(
        [
            {
                "type": "message",
                "role": "system",
                "content": [{"type": "input_text", "text": "Be brief.", **mark}],
            },
            {
                "type": "message",
                "role": "user",
                "content": [
                    {"type": "input_text", "text": "go", **mark},
                    {"type": "input_image", "source": image, **mark},
                ],
            },
            {
                "type": "function_call",
                "assistantMessageId": "am_1",
                "callId": "c1",
                "callIdSource": "provider",
                "name": "lookup",
                "arguments": "{}",
            },
            {
                "type": "function_call_output",
                "callId": "c1",
                "output": [{"type": "input_text", "text": "ok", **mark}],
                **mark,
            },
        ],
        tools=[{**TOOL, **mark}],
    )


@pytest.mark.parametrize(
    ("sent", "bare", "name", "path"),
    [
        (
            request("hi", providerOptions={"anthropic": {"betas": ["fixture-beta"]}}),
            request("hi"),
            "public_beta_omitted",
            "$.providerOptions.anthropic.betas",
        ),
        (
            _marked_history(True),
            _marked_history(False),
            "cache_control_omitted",
            "$.promptCacheBreakpoint",
        ),
        (
            request("hi", metadata={"user_id": "fixture"}),
            request("hi"),
            "request_metadata_omitted",
            "$.metadata",
        ),
        (
            request("hi", contextManagement=[{"type": "clear_thinking_20251015"}]),
            request("hi"),
            "context_management_noop",
            "$.contextManagement",
        ),
    ],
)
def test_what_a_messages_caller_sends_for_anthropic_alone_is_dropped_at_best_effort(
    sent: Json, bare: Json, name: str, path: str
) -> None:
    code = f"provider.degradation.bedrock.{name}"
    strict = codec.analysis(sent, "strict")
    assert strict["decision"] is None
    assert [(issue["code"], issue["path"]) for issue in strict["issues"]] == [(code, path)]
    dropped = codec.analysis(sent, "best_effort")
    assert dropped["issues"] == []
    assert [(entry["code"], entry["path"]) for entry in dropped["decision"]["degradations"]] == [
        (code, path)
    ]
    assert codec.encode(sent) == codec.encode(bare)


def test_another_anthropic_option_is_refused() -> None:
    refused(
        request("hi", providerOptions={"anthropic": {"container": "fixture"}}),
        "$.providerOptions.anthropic",
    )


def _texts(role: str, *texts: str) -> Json:
    return {"role": role, "content": [{"text": text} for text in texts]}


_USER_A: Json = {"type": "message", "role": "user", "content": "a"}
_USER_B: Json = {"type": "message", "role": "user", "content": "b"}
_LATER: Json = {"type": "message", "role": "system", "content": "Later."}
_ASSISTANT: Json = {
    "type": "message",
    "role": "assistant",
    "assistantMessageId": "am_1",
    "content": "ok",
}
_CALL: Json = {
    "type": "function_call",
    "assistantMessageId": "am_c",
    "callId": "c1",
    "callIdSource": "provider",
    "name": "lookup",
    "arguments": "{}",
}
_RESULT: Json = {"type": "function_call_output", "callId": "c1", "output": "found"}
_AFTER_CALL: list[Json] = [
    _texts("user", "a"),
    {
        "role": "assistant",
        "content": [{"toolUse": {"toolUseId": "c1", "name": "lookup", "input": {}}}],
    },
    {
        "role": "user",
        "content": [
            {"toolResult": {"toolUseId": "c1", "content": [{"text": "found"}]}},
            {"text": "Later."},
        ],
    },
]


@pytest.mark.parametrize(
    ("items", "system", "messages"),
    [
        # After the user's last message, as Claude Code sends one.
        ([_USER_A, _LATER], None, [_texts("user", "a", "Later.")]),
        (
            [_USER_A, _LATER, _ASSISTANT, _USER_B],
            None,
            [_texts("user", "a", "Later."), _texts("assistant", "ok"), _texts("user", "b")],
        ),
        (
            [_USER_A, _ASSISTANT, _LATER, _USER_B],
            None,
            [_texts("user", "a"), _texts("assistant", "ok"), _texts("user", "Later.", "b")],
        ),
        # Tool results come first in their turn.
        ([_USER_A, _CALL, _LATER, _RESULT], None, _AFTER_CALL),
        ([_USER_A, _CALL, _RESULT, _LATER], None, _AFTER_CALL),
        # A trailing assistant turn is a prefill, which a user turn would end.
        (
            [_USER_A, _ASSISTANT, _LATER],
            [{"text": "Later."}],
            [_texts("user", "a"), _texts("assistant", "ok")],
        ),
        # Blank text is not sent: Converse refuses it.
        ([_USER_A, {**_LATER, "content": " "}], None, [_texts("user", "a")]),
    ],
)
def test_an_instruction_inside_the_conversation_goes_in_the_user_turn_beside_it(
    items: list[Json], system: list[Json] | None, messages: list[Json]
) -> None:
    code = "provider.degradation.bedrock.non_leading_instruction_hoisted"
    sent = request(items, tools=[TOOL])
    strict = codec.analysis(sent, "strict")
    assert strict["decision"] is None
    assert [(issue["code"], issue["path"]) for issue in strict["issues"]] == [(code, "$.input")]
    dropped = codec.analysis(sent, "best_effort")
    assert [entry["code"] for entry in dropped["decision"]["degradations"]] == [code]
    body = codec.encode(sent)
    assert (body.get("system"), body["messages"]) == (system, messages)


CALL: Json = {
    "type": "function_call",
    "assistantMessageId": "assistant_1",
    "callId": "tooluse_1",
    "callIdSource": "provider",
    "name": "lookup",
    "arguments": '{"q":"fixture"}',
}
RESULT: Json = {"type": "function_call_output", "callId": "tooluse_1", "output": "found"}


def test_items_in_the_instructions_are_the_start_of_the_conversation() -> None:
    items = [{"type": "message", "role": "user", "content": "Look it up."}, CALL, RESULT]
    ask = {"type": "message", "role": "user", "content": "Thanks."}
    sent = encode(request([ask], instructions=items, tools=[TOOL]))
    assert sent == encode(request([*items, ask], tools=[TOOL]))
    assert [turn["role"] for turn in sent["messages"]] == ["user", "assistant", "user"]
    assert "system" not in sent


def test_a_leading_instruction_item_is_the_system_text() -> None:
    items = [{"type": "message", "role": "developer", "content": "Be brief."}]
    assert encode(request("Hi", instructions=items)) == encode(
        request("Hi", instructions="Be brief.")
    )


@pytest.mark.parametrize(
    "item",
    [
        {**CALL, "caller": {"type": "program", "caller_id": "prog_1"}},
        {
            "type": "opaque",
            "dialect": "openai.responses",
            "nativeType": "fixture_call",
            "data": {"type": "fixture_call"},
        },
    ],
    ids=["program", "opaque"],
)
@pytest.mark.parametrize("field", ["instructions", "input"])
def test_strict_refuses_an_item_converse_has_no_place_for_wherever_it_stands(
    field: str, item: Json
) -> None:
    ask = {"type": "message", "role": "user", "content": "Hi"}
    value: Json = {"instructions": [ask, item]} if field == "instructions" else {}
    refused(
        request([ask, *([item] if field == "input" else [])], tools=[TOOL], **value),
        f"$.{field}[1]",
        policies=("strict",),
    )


@pytest.mark.parametrize("content", ["", " \n"])
def test_blank_assistant_text_which_converse_refuses_is_not_sent(content: str) -> None:
    blank = {**_ASSISTANT, "content": content}
    sent = codec.encode(request([_USER_A, blank, _CALL, _RESULT], tools=[TOOL]))
    assert sent == codec.encode(request([_USER_A, _CALL, _RESULT], tools=[TOOL]))


@pytest.mark.parametrize(
    "extra",
    [{"reasoning": {}}, {"reasoning": {"effort": None}}, {"promptCache": {"key": None}}],
)
def test_a_control_with_no_member_set_asks_for_nothing(extra: Json) -> None:
    found = codec.analysis(request("hi", **extra), "strict")
    assert found["decision"]["fidelity"] == "native"


def test_refuses_remote_and_unsupported_images_and_files() -> None:
    def user(part: Json) -> Json:
        return request([{"type": "message", "role": "user", "content": [part]}])

    refused(
        user(
            {
                "type": "input_image",
                "source": {"type": "url", "url": "https://example.invalid/a.png"},
            }
        ),
        "$.input[0].content[0].source",
    )
    refused(
        user(
            {
                "type": "input_image",
                "source": {"type": "base64", "mediaType": "image/tiff", "data": "AAAA"},
            }
        ),
        "$.input[0].content[0].source.mediaType",
    )
    refused(
        user(
            {
                "type": "input_file",
                "source": {"type": "base64", "mediaType": "application/pdf", "data": "AAAA"},
            }
        ),
        "$.input[0].content[0]",
    )


def test_maps_tools_and_tool_choice_and_a_named_choice_needs_its_wire_fact() -> None:
    spec = {
        "toolSpec": {
            "name": "lookup",
            "description": "Find a fixture",
            "inputSchema": {"json": TOOL["parameters"]},
        }
    }
    assert encode(request("hi", tools=[TOOL]))["toolConfig"] == {"tools": [spec]}
    assert encode(request("hi", tools=[TOOL], toolChoice="auto"))["toolConfig"] == {"tools": [spec]}
    assert encode(request("hi", tools=[TOOL], toolChoice="required"))["toolConfig"] == {
        "tools": [spec],
        "toolChoice": {"any": {}},
    }
    named = request("hi", tools=[TOOL], toolChoice={"type": "function", "name": "lookup"})
    assert encode(named, ConverseWire(named_tool_choice=True))["toolConfig"] == {
        "tools": [spec],
        "toolChoice": {"tool": {"name": "lookup"}},
    }
    refused(named, "$.toolChoice")
    _, features = codec.analyze(named, ConverseWire(named_tool_choice=True))
    assert features == {"tool_choice.named"}


def test_refuses_tool_choice_none_and_under_strict_tool_history_without_tools() -> None:
    refused(request("hi", tools=[TOOL], toolChoice="none"), "$.toolChoice")
    refused(request("hi", toolChoice="none"), "$.toolChoice")
    refused(
        request(
            [
                {"type": "message", "role": "user", "content": "go"},
                {
                    "type": "function_call",
                    "assistantMessageId": "am_1",
                    "callId": "c1",
                    "callIdSource": "provider",
                    "name": "lookup",
                    "arguments": "{}",
                },
                {"type": "function_call_output", "callId": "c1", "output": "ok"},
            ]
        ),
        "$.tools",
        policies=("strict",),
    )


def _tool_history(is_error: Any = ...) -> Json:
    output: Json = {"type": "function_call_output", "callId": "c1", "output": "failed"}
    if is_error is not ...:
        output["isError"] = is_error
    return request(
        [
            {"type": "message", "role": "user", "content": "go"},
            {
                "type": "function_call",
                "assistantMessageId": "am_1",
                "callId": "c1",
                "callIdSource": "provider",
                "name": "lookup",
                "arguments": '{"q":"x"}',
            },
            output,
        ],
        tools=[TOOL],
    )


def test_a_program_named_by_a_call_or_result_is_refused_or_left_out() -> None:
    call: Json = {"type": "function_call", "assistantMessageId": "a1", "callId": "c1"}
    call |= {"callIdSource": "provider", "name": "lookup", "arguments": "{}"}
    output: Json = {"type": "function_call_output", "callId": "c1", "output": "found"}
    user: Json = {"type": "message", "role": "user", "content": "Hi"}

    def turn(called: Json, answered: Json) -> Json:
        return request([user, {**call, **called}, {**output, **answered}], tools=[TOOL])

    program: Json = {"caller": {"type": "program", "callerId": "prog_1"}}
    for value, path in (
        (turn(program, {}), "$.input[1]"),
        (turn({}, program), "$.input[2].caller"),
    ):
        refused(value, path, policies=("strict",))
        report = codec.analysis(value, "best_effort")
        assert [loss["feature"] for loss in report["decision"]["degradations"]] == [
            "conversation detail"
        ]
    direct: Json = {"caller": {"type": "direct"}}
    assert encode(turn(direct, direct)) == encode(turn({}, {}))


def test_sends_a_tool_result_status_only_for_an_error_and_only_where_the_model_takes_it() -> None:
    def result(body: Json) -> Json:
        return body["messages"][2]["content"][0]

    # Absent and null are canonically the same, and false says nothing either.
    for is_error in (..., None, False):
        for wire in (ConverseWire(), ConverseWire(tool_result_status=True)):
            assert result(encode(_tool_history(is_error), wire)) == {
                "toolResult": {"toolUseId": "c1", "content": [{"text": "failed"}]}
            }
    assert result(encode(_tool_history(True), ConverseWire(tool_result_status=True))) == {
        "toolResult": {"toolUseId": "c1", "content": [{"text": "failed"}], "status": "error"}
    }
    refused(_tool_history(True), "$.input[2].isError")


def _turn(identifier: str, signed: bool) -> list[Json]:
    reasoning: list[Json] = (
        [
            {
                "type": "reasoning",
                "assistantMessageId": identifier,
                "content": [{"type": "reasoning_text", "text": "t"}],
                "summary": [],
                "providerState": [{"type": "bedrock.reasoning", "signature": f"sig-{identifier}"}],
            }
        ]
        if signed
        else []
    )
    return [
        *reasoning,
        {
            "type": "message",
            "role": "assistant",
            "assistantMessageId": identifier,
            "content": f"from {identifier}",
        },
    ]


def test_merges_same_role_turns_but_never_assistant_turns_with_signed_reasoning() -> None:
    unsigned = encode(
        request(
            [
                {"type": "message", "role": "user", "content": "a"},
                {"type": "message", "role": "user", "content": "b"},
                *_turn("am_1", False),
                *_turn("am_2", False),
            ]
        )
    )
    assert unsigned["messages"] == [
        {"role": "user", "content": [{"text": "a"}, {"text": "b"}]},
        {"role": "assistant", "content": [{"text": "from am_1"}, {"text": "from am_2"}]},
    ]
    refused(
        request(
            [
                {"type": "message", "role": "user", "content": "a"},
                *_turn("am_1", True),
                *_turn("am_2", False),
            ]
        ),
        "$.input[3]",
    )


def test_refuses_reasoning_it_cannot_replay_unsigned_foreign_or_summarised() -> None:
    def reasoning(**extra: Any) -> Json:
        return request(
            [
                {"type": "message", "role": "user", "content": "a"},
                {
                    "type": "reasoning",
                    "assistantMessageId": "am_1",
                    "content": [{"type": "reasoning_text", "text": "t"}],
                    "summary": [],
                    **extra,
                },
                {"type": "message", "role": "user", "content": "b"},
            ]
        )

    refused(reasoning(), "$.input[1]")
    refused(
        reasoning(providerState=[{"type": "anthropic.thinking", "signature": "foreign"}]),
        "$.input[1].providerState",
    )
    refused(
        reasoning(
            providerState=[{"type": "bedrock.reasoning", "signature": "s"}],
            summary=[{"type": "summary_text", "text": "x"}],
        ),
        "$.input[1].summary",
    )


def test_strict_refuses_another_providers_replay_state_on_assistant_text() -> None:
    refused(
        request(
            [
                {"type": "message", "role": "user", "content": "a"},
                {
                    "type": "message",
                    "role": "assistant",
                    "assistantMessageId": "am_1",
                    "content": [
                        {
                            "type": "output_text",
                            "text": "x",
                            "annotations": [],
                            "providerState": [
                                {
                                    "type": "google.thought_signature",
                                    "signature": "U0lH",
                                    "encoding": "base64",
                                }
                            ],
                        }
                    ],
                },
                {"type": "message", "role": "user", "content": "b"},
            ]
        ),
        "$.input[1].content[0].providerState",
        policies=("strict",),
    )


def test_refuses_a_non_object_tool_schema_and_keeps_the_absent_schema_fallback() -> None:
    refused(
        request(
            "hi", tools=[{**TOOL, "parameters": {"type": "array", "items": {"type": "string"}}}]
        ),
        "$.tools[0].parameters",
    )
    refused(
        request("hi", tools=[{**TOOL, "parameters": {"anyOf": [{"type": "object"}]}}]),
        "$.tools[0].parameters",
    )
    # An explicit null is not an omission.
    refused(
        request("hi", tools=[{"type": "function", "name": "bare", "parameters": None}]),
        "$.tools[0].parameters",
    )
    fallback = encode(request("hi", tools=[{"type": "function", "name": "bare"}]))["toolConfig"]
    assert fallback == {
        "tools": [
            {
                "toolSpec": {
                    "name": "bare",
                    "inputSchema": {"json": {"type": "object", "properties": {}}},
                }
            }
        ]
    }
    assert codec.PROFILE["functionInputSchema"]["topLevel"] == "object"


def test_strict_refuses_images_in_a_tool_result() -> None:
    refused(
        request(
            [
                {"type": "message", "role": "user", "content": "go"},
                {
                    "type": "function_call",
                    "assistantMessageId": "am_1",
                    "callId": "c1",
                    "callIdSource": "provider",
                    "name": "lookup",
                    "arguments": "{}",
                },
                {
                    "type": "function_call_output",
                    "callId": "c1",
                    "output": [
                        {
                            "type": "input_image",
                            "source": {
                                "type": "base64",
                                "mediaType": "image/png",
                                "data": "iVBORw0K",
                            },
                        }
                    ],
                },
            ],
            tools=[TOOL],
        ),
        "$.input[2].output[0]",
        policies=("strict",),
    )


@pytest.mark.parametrize("name", ["constructor", "__proto__", "toString", "get"])
def test_never_resolves_a_mapping_member_as_a_media_type_or_stop_reason(name: str) -> None:
    refused(
        request(
            [
                {
                    "type": "message",
                    "role": "user",
                    "content": [
                        {
                            "type": "input_image",
                            "source": {"type": "base64", "mediaType": name, "data": "AAAA"},
                        }
                    ],
                }
            ]
        ),
        "$.input[0].content[0].source.mediaType",
    )
    response = decode(with_content([{"text": "x"}], stopReason=name))
    assert response["termination"] == {"reason": "unknown", "nativeReason": name}


# ── Response ────────────────────────────────────────────────────────────


def test_decodes_reasoning_text_and_a_tool_use_one_item_per_block_with_cache_exclusive_usage() -> (
    None
):
    response = decode(BUFFERED)
    assert [item["type"] for item in response["output"]] == [
        "reasoning",
        "reasoning",
        "message",
        "function_call",
    ]
    assert response["output"][0]["content"] == [
        {"type": "reasoning_text", "text": "Think about the fixture."}
    ]
    assert response["output"][0]["providerState"] == [
        {"type": "bedrock.reasoning", "signature": "fixture-signature-1"}
    ]
    assert response["output"][1]["providerState"] == [
        {"type": "bedrock.redacted_reasoning", "data": "cmVkYWN0ZWQtZml4dHVyZQ=="}
    ]
    assert response["output"][3]["arguments"] == '{"q":"fixture"}'
    assert response["termination"] == {"reason": "tool_calls", "nativeReason": "tool_use"}
    assert response["usage"]["inputTokens"] == 17
    assert response["usage"]["inputTokensDetails"]["cachedTokens"] == 4
    assert response["usage"]["inputTokensDetails"]["cacheWriteTokens"] == 3
    assert response["usage"]["totalTokens"] == 37


@pytest.mark.parametrize(
    ("native", "reason", "status"),
    [
        ("end_turn", "stop", "completed"),
        ("stop_sequence", "stop", "completed"),
        ("tool_use", "tool_calls", "completed"),
        ("max_tokens", "length", "incomplete"),
        ("model_context_window_exceeded", "length", "incomplete"),
        ("guardrail_intervened", "content_filter", "incomplete"),
        ("content_filtered", "content_filter", "incomplete"),
    ],
)
def test_maps_each_stop_reason(native: str, reason: str, status: str) -> None:
    response = decode(with_content([{"text": "x"}], stopReason=native))
    assert (response["termination"], response["status"]) == (
        {"reason": reason, "nativeReason": native},
        status,
    )


@pytest.mark.parametrize("native", ["malformed_model_output", "malformed_tool_use"])
def test_a_malformed_stop_reason_is_an_invalid_response(native: str) -> None:
    with pytest.raises(ValueError):
        decode(with_content([{"text": "x"}], stopReason=native))


def test_refuses_a_total_that_disagrees_with_the_counts() -> None:
    with pytest.raises(CanonicalValidationError):
        decode({**BUFFERED, "usage": {**BUFFERED["usage"], "totalTokens": 30}})


@pytest.mark.parametrize(
    "block",
    [
        {"image": {"format": "png", "source": {"bytes": "AAAA"}}},
        {"toolUse": {"toolUseId": "t", "name": "n", "input": {}, "type": "server_tool_use"}},
        {"text": "a", "citationsContent": {}},
        {"reasoningContent": {"redactedContent": "not base64!"}},
    ],
)
def test_refuses_blocks_it_does_not_carry(block: Json) -> None:
    with pytest.raises(ValueError):
        decode(with_content([block]))


TYPED_NATIVE: Json = {
    "output": {
        "message": {
            "role": "assistant",
            "content": [
                {
                    "toolUse": {
                        "input": {"city": "Paris"},
                        "name": "lookup",
                        "toolUseId": "tooluse_fixture_typed",
                        "type": "tool_use",
                    }
                }
            ],
        }
    },
    "stopReason": "tool_use",
    "usage": {
        "cacheReadInputTokenCount": 0,
        "cacheReadInputTokens": 0,
        "cacheWriteInputTokenCount": 0,
        "cacheWriteInputTokens": 0,
        "inputTokens": 61,
        "outputTokens": 38,
        "serverToolUsage": {},
        "totalTokens": 99,
    },
    "metrics": {"latencyMs": 498},
}


def test_reads_a_typed_client_tool_use_and_replays_it_without_the_type() -> None:
    response = decode(TYPED_NATIVE)
    call = next(item for item in response["output"] if item["type"] == "function_call")
    assert (call["callId"], call["name"], json.loads(call["arguments"])) == (
        "tooluse_fixture_typed",
        "lookup",
        {"city": "Paris"},
    )
    body = encode(
        request(
            [
                {"type": "message", "role": "user", "content": "Weather in Paris?"},
                *response["output"],
                {
                    "type": "function_call_output",
                    "callId": "tooluse_fixture_typed",
                    "output": "sunny",
                },
            ],
            tools=[TOOL],
        )
    )
    assert body["messages"][1]["content"] == [
        {
            "toolUse": {
                "toolUseId": "tooluse_fixture_typed",
                "name": "lookup",
                "input": {"city": "Paris"},
            }
        }
    ]


@pytest.mark.parametrize("kind", ["server_tool_use", "tool", "", None, 1])
def test_refuses_any_other_tool_use_type(kind: Any) -> None:
    typed = copy.deepcopy(TYPED_NATIVE)
    typed["output"]["message"]["content"][0]["toolUse"]["type"] = kind
    with pytest.raises(ValueError, match=r"toolUse\.type: unsupported Converse tool use"):
        decode(typed)


def test_replays_a_decoded_turn_with_its_blocks_and_boundaries_unchanged() -> None:
    response = decode(BUFFERED)
    body = encode(
        request(
            [
                {"type": "message", "role": "user", "content": "Find the fixture."},
                *response["output"],
                {"type": "function_call_output", "callId": "tooluse_fixture_1", "output": "found"},
            ],
            tools=[TOOL],
        )
    )
    assert body["messages"] == [
        {"role": "user", "content": [{"text": "Find the fixture."}]},
        {"role": "assistant", "content": BUFFERED["output"]["message"]["content"]},
        {
            "role": "user",
            "content": [
                {"toolResult": {"toolUseId": "tooluse_fixture_1", "content": [{"text": "found"}]}}
            ],
        },
    ]


# ── Stream ──────────────────────────────────────────────────────────────

Frame = tuple[str, Any]

STREAM: list[Frame] = [
    ("messageStart", {"role": "assistant"}),
    (
        "contentBlockDelta",
        {"contentBlockIndex": 0, "delta": {"reasoningContent": {"text": "Think about "}}},
    ),
    (
        "contentBlockDelta",
        {"contentBlockIndex": 0, "delta": {"reasoningContent": {"text": "the fixture."}}},
    ),
    (
        "contentBlockDelta",
        {
            "contentBlockIndex": 0,
            "delta": {"reasoningContent": {"signature": "fixture-signature-1"}},
        },
    ),
    ("contentBlockStop", {"contentBlockIndex": 0}),
    (
        "contentBlockDelta",
        {
            "contentBlockIndex": 1,
            "delta": {"reasoningContent": {"redactedContent": "cmVkYWN0ZWQtZml4dHVyZQ=="}},
        },
    ),
    ("contentBlockStop", {"contentBlockIndex": 1}),
    ("contentBlockDelta", {"contentBlockIndex": 2, "delta": {"text": "Looking "}}),
    ("contentBlockDelta", {"contentBlockIndex": 2, "delta": {"text": "it up."}}),
    ("contentBlockStop", {"contentBlockIndex": 2}),
    (
        "contentBlockStart",
        {
            "contentBlockIndex": 3,
            "start": {"toolUse": {"toolUseId": "tooluse_fixture_1", "name": "lookup"}},
        },
    ),
    ("contentBlockDelta", {"contentBlockIndex": 3, "delta": {"toolUse": {"input": '{"q":'}}}),
    ("contentBlockDelta", {"contentBlockIndex": 3, "delta": {"toolUse": {"input": '"fixture"}'}}}),
    ("contentBlockStop", {"contentBlockIndex": 3}),
    ("messageStop", {"stopReason": "tool_use"}),
    ("metadata", {"usage": BUFFERED["usage"], "metrics": {"latencyMs": 5}}),
]
LAST = len(STREAM) - 1


def run(frames: list[Frame]) -> list[Json]:
    decoder = codec.ConverseStream("amazon-bedrock", MODEL)
    events = [event for name, payload in frames for event in decoder.feed(payload, name)]
    events += decoder.finish()
    return [event.model_dump(by_alias=True, exclude_unset=True)["event"] for event in events]


def _shape(items: list[Json]) -> list[Json]:
    return [
        {k: v for k, v in item.items() if k not in ("id", "assistantMessageId")} for item in items
    ]


def test_stream_yields_the_buffered_response_from_fragmented_deltas() -> None:
    events = run(STREAM)
    terminal = events[-1]
    assert terminal["type"] == "response.completed"
    buffered = decode(BUFFERED)
    assert _shape(terminal["response"]["output"]) == _shape(buffered["output"])
    assert terminal["response"]["usage"] == buffered["usage"]
    assert [event["type"] for event in events].count("response.provider_replay_state.added") == 1


def _typed_start(kind: Any) -> list[Frame]:
    start: Json = {"toolUseId": "tooluse_fixture_1", "name": "lookup", "type": kind}
    return [
        (name, {"contentBlockIndex": 3, "start": {"toolUse": start}})
        if name == "contentBlockStart"
        else (name, payload)
        for name, payload in STREAM
    ]


def test_streams_a_typed_client_tool_use_start() -> None:
    done = [
        event
        for event in run(_typed_start("tool_use"))
        if event["type"] == "response.output_item.done"
    ]
    assert (done[-1]["item"]["callId"], done[-1]["item"]["arguments"]) == (
        "tooluse_fixture_1",
        '{"q":"fixture"}',
    )


@pytest.mark.parametrize("kind", ["server_tool_use", "tool", "", None, 1])
def test_refuses_any_other_tool_use_start_type(kind: Any) -> None:
    with pytest.raises(ValueError, match=r"start\.toolUse\.type: unsupported Converse tool use"):
        run(_typed_start(kind))


def test_reads_an_empty_tool_input_as_an_empty_object() -> None:
    events = run(
        [
            ("messageStart", {"role": "assistant"}),
            (
                "contentBlockStart",
                {
                    "contentBlockIndex": 0,
                    "start": {"toolUse": {"toolUseId": "t0", "name": "lookup"}},
                },
            ),
            ("contentBlockStop", {"contentBlockIndex": 0}),
            ("messageStop", {"stopReason": "tool_use"}),
            (
                "metadata",
                {
                    "usage": {"inputTokens": 1, "outputTokens": 1, "totalTokens": 2},
                    "metrics": {"latencyMs": 1},
                },
            ),
        ]
    )
    done = next(event for event in events if event["type"] == "response.output_item.done")
    assert done["item"]["arguments"] == "{}"


def test_skips_an_event_name_it_does_not_know() -> None:
    frames = [STREAM[0], ("futureEvent", {"anything": True}), *STREAM[1:]]
    assert run(frames)[-1]["type"] == "response.completed"


USAGE: Json = BUFFERED["usage"]
NO_METRICS: Json = {}


@pytest.mark.parametrize(
    "frames",
    [
        pytest.param([*STREAM, STREAM[LAST]], id="second metadata"),
        pytest.param(
            [*STREAM, ("contentBlockDelta", {"contentBlockIndex": 9, "delta": {"text": "x"}})],
            id="event after metadata",
        ),
        pytest.param([*STREAM[: LAST - 1], STREAM[LAST]], id="metadata before messageStop"),
        pytest.param([STREAM[0], *STREAM], id="second messageStart"),
        pytest.param(STREAM[1:], id="event before messageStart"),
        pytest.param(
            [
                *STREAM[:5],
                (
                    "contentBlockDelta",
                    {"contentBlockIndex": 0, "delta": {"reasoningContent": {"text": "x"}}},
                ),
            ],
            id="delta on a stopped block",
        ),
        pytest.param(
            [*STREAM[:2], ("contentBlockDelta", {"contentBlockIndex": 0, "delta": {"text": "x"}})],
            id="text on a reasoning block",
        ),
        pytest.param(
            [
                *STREAM[:4],
                (
                    "contentBlockDelta",
                    {"contentBlockIndex": 0, "delta": {"reasoningContent": {"text": "x"}}},
                ),
            ],
            id="reasoning text after its signature",
        ),
        pytest.param(
            [
                STREAM[0],
                (
                    "contentBlockDelta",
                    {"contentBlockIndex": 0, "delta": {"toolUse": {"input": "{}"}}},
                ),
            ],
            id="tool input for no tool",
        ),
        pytest.param(
            [
                STREAM[0],
                (
                    "contentBlockStart",
                    {"contentBlockIndex": 0, "start": {"image": {"format": "png"}}},
                ),
            ],
            id="image block start",
        ),
        pytest.param(
            [
                STREAM[0],
                (
                    "contentBlockStart",
                    {
                        "contentBlockIndex": 0,
                        "start": {
                            "toolUse": {"toolUseId": "t", "name": "n", "type": "server_tool_use"}
                        },
                    },
                ),
            ],
            id="server tool use start",
        ),
        pytest.param(
            [
                STREAM[0],
                STREAM[10],
                (
                    "contentBlockDelta",
                    {"contentBlockIndex": 3, "delta": {"toolUse": {"input": "[1]"}}},
                ),
                STREAM[13],
            ],
            id="tool input that is not an object",
        ),
        pytest.param(
            [*STREAM[:14], ("messageStop", {"stopReason": "malformed_tool_use"})],
            id="malformed stop reason",
        ),
        pytest.param([*STREAM[:3], STREAM[14]], id="messageStop with a block open"),
        pytest.param(
            [*STREAM[:LAST], ("metadata", {"usage": USAGE})], id="metadata without metrics"
        ),
        pytest.param(
            [*STREAM[:LAST], ("metadata", {"usage": USAGE, "metrics": NO_METRICS})],
            id="metadata with empty metrics",
        ),
        pytest.param(
            [*STREAM[:LAST], ("metadata", {"usage": USAGE, "metrics": {"latencyMs": "oops"}})],
            id="non-numeric latency",
        ),
        pytest.param(
            [STREAM[0], ("contentBlockDelta", {"contentBlockIndex": 1, "delta": {"text": "1"}})],
            id="a block opened before an earlier index",
        ),
        pytest.param(
            [
                STREAM[0],
                (
                    "contentBlockStart",
                    {"contentBlockIndex": 1, "start": {"toolUse": {"toolUseId": "t", "name": "n"}}},
                ),
            ],
            id="a tool start that skips an index",
        ),
        pytest.param(
            [
                STREAM[0],
                (
                    "contentBlockDelta",
                    {
                        "contentBlockIndex": 2,
                        "delta": {"reasoningContent": {"redactedContent": "AAAA"}},
                    },
                ),
            ],
            id="a redacted block that skips an index",
        ),
    ],
)
def test_fails_a_stream_whose_lifecycle_is_out_of_order(frames: list[Frame]) -> None:
    with pytest.raises(ValueError):
        run(frames)


def test_names_what_an_early_end_is_missing() -> None:
    with pytest.raises(StreamEndedEarly, match="ended before its metadata"):
        run(STREAM[:LAST])
    with pytest.raises(StreamEndedEarly, match="ended before messageStop"):
        run(STREAM[: LAST - 1])
    # Otherwise complete: index 1 finishes before index 0 opens, which would publish
    # the blocks reversed.
    with pytest.raises(ValueError, match="block 1 opened before block 0"):
        run(
            [
                STREAM[0],
                ("contentBlockDelta", {"contentBlockIndex": 1, "delta": {"text": "1"}}),
                ("contentBlockStop", {"contentBlockIndex": 1}),
                ("contentBlockDelta", {"contentBlockIndex": 0, "delta": {"text": "0"}}),
                ("contentBlockStop", {"contentBlockIndex": 0}),
                ("messageStop", {"stopReason": "end_turn"}),
                (
                    "metadata",
                    {
                        "usage": {"inputTokens": 1, "outputTokens": 1, "totalTokens": 2},
                        "metrics": {"latencyMs": 1},
                    },
                ),
            ]
        )
