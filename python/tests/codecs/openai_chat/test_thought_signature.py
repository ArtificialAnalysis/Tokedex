"""Google thought-signature interop through the OpenAI-Chat dialect — port of
``openai-chat/thought-signature.test.ts``.

Egress puts the opaque ``ToolCall.signature`` on the wire at the SAME path
Gemini's own OpenAI-compatibility layer uses
(``tool_call.extra_content.google.thought_signature``) so clients that echo
``tool_calls`` verbatim round-trip it back; ingress reads it back off that path
onto ``ToolCall.signature``.
"""

from __future__ import annotations

from typing import Any, cast

from tests.codecs.native_helpers import decode_provider_response

from tokedex.codecs.openai_chat.decode_request import decode_request
from tokedex.codecs.openai_chat.encode import encode_response
from tokedex.core.codec import EncodeMeta
from tokedex.core.types import AssistantMessage, ChatResponse, ToolCall, Usage

META = EncodeMeta(id="chatcmpl-x", model="gemini-3-pro", created=1_700_000_000)


def _base(tool_calls: list[ToolCall]) -> ChatResponse:
    return ChatResponse(
        id="chatcmpl-x",
        provider="google",
        model="gemini-3-pro",
        text="",
        tool_calls=tool_calls,
        finish_reason="tool_calls",
        usage=Usage(input_tokens=1, output_tokens=1, total_tokens=2),
    )


# ── egress ───────────────────────────────────────────────────────────────────


def test_encode_treats_an_empty_signature_as_absent() -> None:
    wire = encode_response(
        _base([ToolCall(id="call_0", name="record_result", arguments={"v": 1}, signature="")]),
        META,
    )
    tc = wire["choices"][0]["message"]["tool_calls"][0]
    assert "extra_content" not in tc


# ── ingress ──────────────────────────────────────────────────────────────────


def _assistant_tool_call(decoded: Any) -> ToolCall:
    msg = decoded.request.messages[0]
    assert isinstance(msg, AssistantMessage)
    assert msg.tool_calls is not None
    return msg.tool_calls[0]


def test_decode_reads_extra_content_back_onto_tool_call_signature() -> None:
    decoded = decode_request(
        {
            "model": "m",
            "messages": [
                {
                    "role": "assistant",
                    "content": None,
                    "tool_calls": [
                        {
                            "id": "call_0",
                            "type": "function",
                            "function": {"name": "record_result", "arguments": '{"v":1}'},
                            "extra_content": {"google": {"thought_signature": "SIG=="}},
                        }
                    ],
                }
            ],
        }
    )
    assert _assistant_tool_call(decoded).signature == "SIG=="


def test_decode_tool_call_without_extra_content_has_no_signature() -> None:
    decoded = decode_request(
        {
            "model": "m",
            "messages": [
                {
                    "role": "assistant",
                    "content": None,
                    "tool_calls": [
                        {
                            "id": "call_0",
                            "type": "function",
                            "function": {"name": "f", "arguments": "{}"},
                        }
                    ],
                }
            ],
        }
    )
    assert _assistant_tool_call(decoded).signature is None


def test_decode_ignores_a_signature_under_provider_specific_fields() -> None:
    # CANON: `extra_content` is the ONE ingress carrier. `provider_specific_fields`
    # — LiteLLM's prior art, and this design's own earlier draft — is NOT a second
    # accept lane; a signature spelled there is invisible, like any unknown key.
    decoded = decode_request(
        {
            "model": "m",
            "messages": [
                {
                    "role": "assistant",
                    "content": None,
                    "tool_calls": [
                        {
                            "id": "call_0",
                            "type": "function",
                            "function": {"name": "f", "arguments": "{}"},
                            "provider_specific_fields": {"google": {"thought_signature": "PSF=="}},
                        }
                    ],
                }
            ],
        }
    )
    assert _assistant_tool_call(decoded).signature is None


def test_full_round_trip_egress_signature_client_echo_ingress_verbatim() -> None:
    wire = encode_response(
        _base(
            [
                ToolCall(
                    id="call_0", name="record_result", arguments={"v": 1}, signature="ROUNDTRIP=="
                )
            ]
        ),
        META,
    )
    # A verbatim-echoing client replays the assistant message as-is.
    echoed = cast("list[Any]", wire["choices"][0]["message"]["tool_calls"])
    decoded = decode_request(
        {"model": "m", "messages": [{"role": "assistant", "content": None, "tool_calls": echoed}]}
    )
    assert _assistant_tool_call(decoded).signature == "ROUNDTRIP=="


def test_decode_treats_an_empty_signature_as_absent() -> None:
    decoded = decode_request(
        {
            "model": "m",
            "messages": [
                {
                    "role": "assistant",
                    "content": None,
                    "tool_calls": [
                        {
                            "id": "call_0",
                            "type": "function",
                            "function": {"name": "f", "arguments": "{}"},
                            "extra_content": {"google": {"thought_signature": ""}},
                        }
                    ],
                }
            ],
        }
    )
    assert _assistant_tool_call(decoded).signature is None


def test_response_parse_treats_an_empty_signature_as_absent() -> None:
    # The response decoder is the fourth OpenAI-wire touchpoint; it must apply the
    # SAME presence rule as decode_request (empty means absent) so an upstream
    # blank never becomes a `ToolCall.signature`.
    response = decode_provider_response(
        {
            "id": "chatcmpl-1",
            "model": "gpt-4o",
            "choices": [
                {
                    "index": 0,
                    "message": {
                        "role": "assistant",
                        "content": None,
                        "tool_calls": [
                            {
                                "id": "call_0",
                                "type": "function",
                                "function": {"name": "f", "arguments": "{}"},
                                "extra_content": {"google": {"thought_signature": ""}},
                            }
                        ],
                    },
                    "finish_reason": "tool_calls",
                }
            ],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
        },
    )
    assert response.tool_calls[0].signature is None
