"""Native Messages documents and citations preserve the gateway's canonical carriers."""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

import httpx2
import pytest

from tokedex import Router, RouterCustomModel, RouterMessagesConfig
from tokedex.codecs.public import messages_request
from tokedex.core.ir import request_dict

Json = dict[str, Any]
_CITATION: Json = {
    "type": "char_location",
    "cited_text": "evidence",
    "document_index": 0,
    "document_title": "Note",
    "start_char_index": 0,
    "end_char_index": 8,
}


@pytest.mark.parametrize("streaming", [False, True])
def test_native_messages_preserves_provider_citations(streaming: bool) -> None:
    fixture: Json = json.loads(
        (Path(__file__).parents[3] / "conformance/sdk-runtime/custom-endpoints.v1.json").read_text()
    )["responses"]["anthropic.messages"]

    def respond(_: httpx2.Request) -> httpx2.Response:
        if streaming:
            delta = {
                "type": "content_block_delta",
                "index": 0,
                "delta": {"type": "citations_delta", "citation": _CITATION},
            }
            text = fixture["streamed"]["text"].replace(
                "event: content_block_stop",
                "event: content_block_delta\ndata: "
                + json.dumps(delta)
                + "\n\nevent: content_block_stop",
            )
            return httpx2.Response(200, text=text, headers={"content-type": "text/event-stream"})
        body = copy.deepcopy(fixture["buffered"]["json"])
        body["content"][0]["citations"] = [_CITATION]
        return httpx2.Response(200, json=body)

    with (
        httpx2.Client(transport=httpx2.MockTransport(respond)) as client,
        Router(
            custom_models=[
                RouterCustomModel(
                    "fixture-native",
                    "https://example.invalid/v1",
                    protocol="anthropic.messages",
                    messages=RouterMessagesConfig(api_version="2023-06-01", max_output_tokens=1024),
                )
            ],
            http_client=client,
        ) as router,
    ):
        if streaming:
            with router.messages.stream(
                model="fixture-native",
                messages=[{"role": "user", "content": "hello"}],
                max_tokens=64,
            ) as events:
                citations = [
                    event.model_dump(exclude_unset=True)["delta"]["citation"]
                    for event in events
                    if event.delta is not None and event.delta.type == "citations_delta"
                ]
            assert citations == [_CITATION]
        else:
            response = router.messages.create(
                model="fixture-native",
                messages=[{"role": "user", "content": "hello"}],
                max_tokens=64,
            )
            assert response.model_dump(exclude_unset=True)["content"][0]["citations"] == [_CITATION]


def test_messages_content_document_keeps_order_title_context_and_cache_boundary() -> None:
    request = request_dict(
        messages_request(
            {
                "model": "fixture-native",
                "max_tokens": 64,
                "messages": [
                    {
                        "role": "user",
                        "content": [
                            {
                                "type": "document",
                                "title": "Note",
                                "context": "Context",
                                "citations": {"enabled": True},
                                "cache_control": {"type": "ephemeral"},
                                "source": {
                                    "type": "content",
                                    "content": [
                                        {"type": "text", "text": "document"},
                                        {
                                            "type": "image",
                                            "source": {
                                                "type": "base64",
                                                "media_type": "image/png",
                                                "data": "AA==",
                                            },
                                        },
                                    ],
                                },
                            }
                        ],
                    }
                ],
            }
        )
    )
    parts = request["input"][0]["content"]
    assert [part["type"] for part in parts] == ["input_file", "input_image"]
    assert parts[0]["filename"] == "Note"
    assert parts[0]["extensions"]["anthropic.messages"] == {
        "contentSource": {"block": 0, "blocks": 2},
        "title": "Note",
        "context": "Context",
        "citations": {"enabled": True},
    }
    assert "promptCacheBreakpoint" not in parts[0]
    assert parts[1]["promptCacheBreakpoint"] == {"type": "prompt_cache_breakpoint"}


@pytest.mark.parametrize(
    ("native", "canonical"),
    [
        ("refusal", "content_filter"),
        ("pause_turn", "pause"),
        ("model_context_window_exceeded", "length"),
        ("schema_enforcement_failed", "length"),
        ("end_turn", "stop"),
        ("stop_sequence", "stop"),
        ("unknown_fixture_reason", "unknown"),
    ],
)
def test_messages_terminal_reason_is_authoritative(native: str, canonical: str) -> None:
    from tokedex.codecs.canonical import MESSAGES, decode_response
    from tokedex.codecs.public import messages_response

    response = decode_response(
        {
            "id": "msg_fixture",
            "type": "message",
            "role": "assistant",
            "model": "fixture",
            "content": [{"type": "tool_use", "id": "call_fixture", "name": "lookup", "input": {}}],
            "stop_reason": native,
            "stop_sequence": "END" if native == "stop_sequence" else None,
            "stop_details": {"category": "fixture", "nested_detail": {"wire_key": "value"}},
            "usage": {"input_tokens": 2, "output_tokens": 1},
        },
        MESSAGES,
        "anthropic",
        "fixture",
    )
    assert response.termination is not None and response.termination["reason"] == canonical
    # The details of a reason nobody has named are the provider's own, so they stay as sent.
    detail = (
        {"nested_detail": {"wire_key": "value"}}
        if canonical == "unknown"
        else {"nestedDetail": {"wireKey": "value"}}
    )
    assert response.termination["details"] == {"category": "fixture", **detail}
    assert messages_response(response, "fixture")["stop_reason"] == native
    if native == "stop_sequence":
        assert messages_response(response, "fixture")["stop_sequence"] == "END"
    if native == "refusal":
        assert (
            messages_response(response, "fixture")["stop_details"]
            == response.termination["details"]
        )


def test_native_chat_rejects_video_url_before_engine_dispatch() -> None:
    from tokedex.codecs.public import chat_completions_request

    with pytest.raises(ValueError, match=r"\$\.messages\[0\]: violates native"):
        chat_completions_request(
            {
                "model": "fixture",
                "messages": [
                    {
                        "role": "user",
                        "content": [
                            {
                                "type": "video_url",
                                "video_url": {"url": "https://fixture.invalid/video.mp4"},
                            }
                        ],
                    }
                ],
            }
        )
