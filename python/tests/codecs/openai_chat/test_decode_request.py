"""codecs.openai_chat.decode_request — OpenAI Chat wire request → IR.

Ports ``codecs/src/openai-chat/decode-request.test.ts`` plus a vector-driven
round-trip (Chat request → canonical encoder → decode_request) proving the wire⇄IR
pair agrees on the OpenAI dialect.
"""

from __future__ import annotations

import json
from typing import Any

import pytest

from tokedex.codecs.openai_chat.decode_request import decode_request
from tokedex.codecs.public import chat_completions_request
from tokedex.codecs.shared.errors import WireParseError
from tokedex.conformance.vectors import (
    vectors_root,
)
from tokedex.core.types import (
    AssistantMessage,
    AudioPart,
    ToolMessage,
    UserMessage,
    VideoPart,
)


def _user(content: Any) -> dict[str, Any]:
    return {"role": "user", "content": content}


# ── canonical scalar routing (seed / logprobs / parallel_tool_calls) ─────────


@pytest.mark.parametrize(("number", "kind"), [(17.0, int), (0.5, float)])
def test_chat_wire_preserves_fractions_and_serializes_integral_controls_as_integers(
    number: float,
    kind: type,
) -> None:
    raw = dict(seed=number, max_completion_tokens=number, top_logprobs=number)
    decoded = decode_request({"model": "m", "messages": [_user("hi")], **raw})
    wire = json.loads(decoded.request.model_dump_json(by_alias=True))
    for key in ("seed", "maxOutputTokens", "topLogprobs"):
        assert type(wire[key]) is kind and wire[key] == number


def test_decodes_chat_cache_key_as_canonical_affinity() -> None:
    body = {"model": "fixture", "messages": [_user("hi")]}
    assert chat_completions_request({**body, "prompt_cache_key": "session"})["promptCache"] == {
        "key": "session"
    }
    assert "promptCache" not in chat_completions_request({**body, "prompt_cache_key": None})
    with pytest.raises(WireParseError, match="prompt_cache_key"):
        decode_request({**body, "prompt_cache_key": 4})


def test_leaves_seed_unset_when_absent() -> None:
    decoded = decode_request({"model": "m", "messages": [_user("hi")]})
    assert decoded.request.seed is None


# ── validation + required fields ─────────────────────────────────────────────


@pytest.mark.parametrize("body", [None, "nope", 5, []])
def test_rejects_non_object_body(body: Any) -> None:
    with pytest.raises(WireParseError, match="must be a JSON object"):
        decode_request(body)


@pytest.mark.parametrize(
    "body", [{"messages": [_user("hi")]}, {"model": "", "messages": [_user("hi")]}]
)
def test_rejects_missing_or_empty_model(body: Any) -> None:
    with pytest.raises(WireParseError, match='"model" is required'):
        decode_request(body)


@pytest.mark.parametrize("body", [{"model": "m"}, {"model": "m", "messages": []}])
def test_rejects_missing_or_empty_messages(body: Any) -> None:
    with pytest.raises(WireParseError, match='"messages" is required'):
        decode_request(body)


# ── message roles ────────────────────────────────────────────────────────────


def test_throws_on_unsupported_role() -> None:
    with pytest.raises(WireParseError, match="unsupported message role"):
        decode_request({"model": "m", "messages": [{"role": "spooky", "content": "x"}]})


# ── multimodal user content ──────────────────────────────────────────────────


def test_drops_unrecognized_detail() -> None:
    decoded = decode_request(
        {
            "model": "m",
            "messages": [
                _user(
                    [
                        {
                            "type": "image_url",
                            "image_url": {"url": "https://x/y.png", "detail": "ultra"},
                        }
                    ]
                )
            ],
        }
    )
    msg = decoded.request.messages[0]
    assert isinstance(msg, UserMessage) and isinstance(msg.content, list)
    assert msg.content[0].model_dump(by_alias=True, exclude_none=True) == {
        "type": "image",
        "source": {"type": "url", "url": "https://x/y.png"},
    }


def test_throws_on_bad_image_url_and_unknown_part_type() -> None:
    with pytest.raises(WireParseError, match="image_url"):
        decode_request(
            {"model": "m", "messages": [_user([{"type": "image_url", "image_url": {}}])]}
        )
    with pytest.raises(WireParseError, match="unsupported user content part type"):
        decode_request({"model": "m", "messages": [_user([{"type": "video", "url": "x"}])]})


@pytest.mark.parametrize("media_type", ["video/mp4", "VIDEO/MP4"])
@pytest.mark.parametrize("filename", [None, "fixture.mp4"])
def test_decodes_video_file_data_url(media_type: str, filename: str | None) -> None:
    decoded = decode_request(
        {
            "model": "m",
            "messages": [
                _user(
                    [
                        {
                            "type": "file",
                            "file": {
                                "file_data": f"data:{media_type};base64,AAAA",
                                **({"filename": filename} if filename is not None else {}),
                            },
                        }
                    ]
                )
            ],
        }
    )
    msg = decoded.request.messages[0]
    assert isinstance(msg, UserMessage) and isinstance(msg.content, list)
    assert isinstance(msg.content[0], VideoPart)
    assert msg.content[0].model_dump(by_alias=True, exclude_none=True) == {
        "type": "video",
        "source": {"type": "base64", "mediaType": "video/mp4", "data": "AAAA"},
    }


@pytest.mark.parametrize(
    "file",
    [
        {"file_id": "", "file_data": "data:application/pdf;base64,AQID"},
        {"file_id": None, "file_data": "data:application/pdf;base64,AQID"},
        {"file_id": 0, "file_data": "data:application/pdf;base64,AQID"},
        {"file_id": "file_fixture", "file_data": None},
        {"file_id": "file_fixture", "file_data": "data:application/pdf;base64,AQID"},
    ],
)
def test_file_carriers_are_exclusive_by_presence(file: dict[str, Any]) -> None:
    with pytest.raises(WireParseError):
        decode_request({"model": "fixture", "messages": [_user([{"type": "file", "file": file}])]})


@pytest.mark.parametrize(
    ("audio_format", "media_type"), [("wav", "audio/wav"), ("mp3", "audio/mpeg")]
)
def test_decodes_input_audio(audio_format: str, media_type: str) -> None:
    decoded = decode_request(
        {
            "model": "m",
            "messages": [
                _user(
                    [
                        {
                            "type": "input_audio",
                            "input_audio": {"data": "SUQz", "format": audio_format},
                        }
                    ]
                )
            ],
        }
    )
    msg = decoded.request.messages[0]
    assert isinstance(msg, UserMessage) and isinstance(msg.content, list)
    assert isinstance(msg.content[0], AudioPart)
    assert msg.content[0].model_dump(by_alias=True, exclude_none=True) == {
        "type": "audio",
        "source": {"type": "base64", "mediaType": media_type, "data": "SUQz"},
    }


def test_rejects_malformed_video_and_unsupported_audio_format() -> None:
    with pytest.raises(WireParseError, match="must be a base64 data URL"):
        decode_request(
            {
                "model": "m",
                "messages": [_user([{"type": "file", "file": {"file_data": "fixture-invalid"}}])],
            }
        )
    with pytest.raises(WireParseError, match='unsupported input_audio format "flac"'):
        decode_request(
            {
                "model": "m",
                "messages": [
                    _user(
                        [
                            {
                                "type": "input_audio",
                                "input_audio": {"data": "AAAA", "format": "flac"},
                            }
                        ]
                    )
                ],
            }
        )


def test_shared_openai_chat_content_part_conformance_vectors() -> None:
    vector_path = vectors_root() / "openai-chat" / "content-parts.json"
    vectors = json.loads(vector_path.read_text(encoding="utf-8"))

    for case in vectors["successCases"]:
        decoded = decode_request({"model": "m", "messages": [_user([case["wirePart"]])]})
        msg = decoded.request.messages[0]
        assert isinstance(msg, UserMessage) and isinstance(msg.content, list), case["name"]
        assert (
            msg.content[0].model_dump(by_alias=True, exclude_none=True) == case["canonicalPart"]
        ), case["name"]

    for case in vectors["errorCases"]:
        message = (
            _tool([case["wirePart"]]) if case.get("role") == "tool" else _user([case["wirePart"]])
        )
        with pytest.raises(WireParseError) as exc_info:
            decode_request({"model": "m", "messages": [message]})
        assert str(exc_info.value) == case["error"], case["name"]


# ── multimodal tool content (OpenAI superset, §5.1) ──────────────────────────


def _tool(content: Any) -> dict[str, Any]:
    return {"role": "tool", "tool_call_id": "call_1", "content": content}


def test_tool_array_with_image_url_parses_to_content_parts() -> None:
    decoded = decode_request(
        {
            "model": "m",
            "messages": [
                _tool(
                    [
                        {"type": "text", "text": "36 rows"},
                        {"type": "image_url", "image_url": {"url": "data:image/png;base64,SGk="}},
                    ]
                )
            ],
        }
    )
    msg = decoded.request.messages[0]
    assert isinstance(msg, ToolMessage) and isinstance(msg.content, list)
    assert msg.content[0].model_dump(by_alias=True, exclude_none=True) == {
        "type": "text",
        "text": "36 rows",
    }
    assert msg.content[1].model_dump(by_alias=True, exclude_none=True) == {
        "type": "image",
        "source": {"type": "base64", "mediaType": "image/png", "data": "SGk="},
    }


@pytest.mark.parametrize("part_type", ["video_url", "input_audio"])
def test_tool_array_with_unsupported_part_is_rejected(part_type: str) -> None:
    with pytest.raises(WireParseError, match=f'unsupported tool content part type "{part_type}"'):
        decode_request({"model": "m", "messages": [_tool([{"type": part_type}])]})


# ── assistant tool_calls (string args preserved) ─────────────────────────────


def test_keeps_tool_call_arguments_as_raw_string() -> None:
    decoded = decode_request(
        {
            "model": "m",
            "messages": [
                {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [
                        {
                            "id": "c1",
                            "type": "function",
                            "function": {"name": "get_weather", "arguments": '{"city":"SF"}'},
                        }
                    ],
                },
            ],
        }
    )
    msg = decoded.request.messages[0]
    assert isinstance(msg, AssistantMessage) and msg.tool_calls is not None
    tc = msg.tool_calls[0]
    assert tc.id == "c1"
    assert tc.name == "get_weather"
    assert tc.arguments == '{"city":"SF"}'  # STRING, not parsed (decode side)


def test_reads_namespaced_thought_signature_onto_tool_call() -> None:
    # TP2 (request ingress): a namespaced Gemini signature on an inbound assistant
    # tool call round-trips onto ToolCall.signature (§4).
    decoded = decode_request(
        {
            "model": "m",
            "messages": [
                {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [
                        {
                            "id": "c1",
                            "type": "function",
                            "function": {"name": "f", "arguments": "{}"},
                            "extra_content": {"google": {"thought_signature": "c2lnLTEyMw=="}},
                        }
                    ],
                }
            ],
        }
    )
    msg = decoded.request.messages[0]
    assert isinstance(msg, AssistantMessage) and msg.tool_calls is not None
    assert msg.tool_calls[0].signature == "c2lnLTEyMw=="


def test_unsigned_tool_call_leaves_signature_unset() -> None:
    decoded = decode_request(
        {
            "model": "m",
            "messages": [
                {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [
                        {
                            "id": "c1",
                            "type": "function",
                            "function": {"name": "f", "arguments": "{}"},
                        }
                    ],
                }
            ],
        }
    )
    msg = decoded.request.messages[0]
    assert isinstance(msg, AssistantMessage) and msg.tool_calls is not None
    assert msg.tool_calls[0].signature is None


def test_throws_on_malformed_tool_calls() -> None:
    with pytest.raises(WireParseError, match="must be an array"):
        decode_request(
            {"model": "m", "messages": [{"role": "assistant", "content": "", "tool_calls": {}}]}
        )
    with pytest.raises(WireParseError, match='string "id"'):
        decode_request(
            {
                "model": "m",
                "messages": [
                    {
                        "role": "assistant",
                        "content": "",
                        "tool_calls": [{"function": {"name": "f", "arguments": "{}"}}],
                    }
                ],
            }
        )
    with pytest.raises(WireParseError, match='string "name"'):
        decode_request(
            {
                "model": "m",
                "messages": [
                    {
                        "role": "assistant",
                        "content": "",
                        "tool_calls": [{"id": "c1", "function": {}}],
                    }
                ],
            }
        )


# ── tools / tool_choice / response_format / stop ─────────────────────────────


# ── max-token spellings + provider_params collect-all ────────────────────────


def test_collects_non_canonical_knobs_and_excludes_canonical() -> None:
    decoded = decode_request(
        {
            "model": "m",
            "messages": [_user("hi")],
            "temperature": 0.5,
            "frequency_penalty": 0.7,
            "user": "u-42",
        }
    )
    pp = decoded.provider_params or {}
    assert pp["frequency_penalty"] == 0.7
    assert pp["user"] == "u-42"
    assert "temperature" not in pp  # canonical key not swept into the lane
    assert "model" not in pp
