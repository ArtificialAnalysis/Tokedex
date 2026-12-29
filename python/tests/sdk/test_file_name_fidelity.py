"""Dropped file labels remain visible without rejecting strict media requests."""

from __future__ import annotations

import json
from typing import Any

import httpx2
import pytest

from tokedex.core import ResponseCallOptions, Route, create_router, respond
from tokedex.providers.anthropic import anthropic
from tokedex.providers.google import google
from tokedex.providers.openai import openai


@pytest.mark.parametrize("family", ["responses", "chat", "anthropic", "google"])
async def test_public_strict_file_request_discloses_only_labels_the_wire_omits(family: str) -> None:
    sent: list[dict[str, Any]] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        if family == "responses":
            raw: dict[str, Any] = {
                "id": "native",
                "model": "invented",
                "status": "completed",
                "output": [],
            }
        elif family == "chat":
            raw = {
                "id": "native",
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": "ready"},
                        "finish_reason": "stop",
                    }
                ],
            }
        elif family == "anthropic":
            raw = {
                "id": "native",
                "model": "invented",
                "content": [{"type": "text", "text": "ready"}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 1, "output_tokens": 1},
            }
        else:
            raw = {
                "responseId": "native",
                "modelVersion": "invented",
                "candidates": [
                    {
                        "index": 0,
                        "content": {"role": "model", "parts": [{"text": "ready"}]},
                        "finishReason": "STOP",
                    }
                ],
            }
        return httpx2.Response(200, json=raw)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        if family == "anthropic":
            provider = anthropic(
                api_key="fixture",
                http_client=client,
                input_modalities=["image", "file"],
                max_output_tokens=128,
            )
        elif family == "google":
            provider = google(
                api_key="fixture", http_client=client, input_modalities=["image", "file"]
            )
        else:
            provider = openai(
                api_key="fixture",
                http_client=client,
                input_modalities=["image", "file"],
                api="chat_completions" if family == "chat" else "responses",
            )
        router = create_router(routes=[Route(provider=provider, model="invented")])
        parts: list[dict[str, Any]] = [
            {
                "type": "input_file",
                "filename": "omitted.png",
                "source": {"type": "base64", "mediaType": "image/png", "data": "AQID"},
            },
            {
                "type": "input_file",
                "filename": "kept.pdf",
                "source": {"type": "base64", "mediaType": "application/pdf", "data": "AQID"},
            },
        ]
        if family == "chat":
            parts.append(
                {
                    "type": "input_file",
                    "filename": "note.txt",
                    "source": {"type": "base64", "mediaType": "text/plain", "data": "aGVsbG8="},
                }
            )
        if family == "responses":
            parts.append(
                {
                    "type": "input_file",
                    "filename": "remote.pdf",
                    "source": {
                        "type": "url",
                        "mediaType": "application/pdf",
                        "url": "https://files.example/fixture.pdf",
                    },
                }
            )
        result = await respond(
            router,
            {
                "model": "public",
                "input": [
                    {
                        "type": "message",
                        "role": "user",
                        "content": parts,
                    }
                ],
            },
            ResponseCallOptions(fidelity="strict"),
        )
    assert result.fidelity is not None
    code = (
        "provider."
        + (family if family in {"anthropic", "google"} else "openai")
        + ".file_name_omitted"
    )
    issues = [issue for issue in result.fidelity.issues or [] if issue.code == code]
    assert len(issues) == 1
    issue = issues[0]
    assert issue.fidelity == "native"
    assert issue.path == "$.input[0].content[0].filename"
    assert issue.feature == "file name"
    reason = {
        "responses": (
            "The Responses API takes a file name only beside inline bytes, "
            "and sends an image file as an image"
        ),
        "chat": (
            "Chat Completions takes a file name only beside inline document bytes, "
            "and sends an image, audio or video file in that medium's own part"
        ),
        "anthropic": "Anthropic sends an image file as an image block, which has no title",
        "google": "Gemini file parts have no name field",
    }[family]
    assert issue.reason == reason + (
        ", so 2 files are sent without their names."
        if family in {"google", "responses"}
        else ", so one file is sent without its name."
    )
    assert not result.fidelity.degradations
    assert len(sent) == 1
    wire = json.dumps(sent[0])
    if family == "chat":
        assert "note.txt" in wire and "hello" in wire
        (inline,) = [
            i for i in result.fidelity.issues or [] if i.code == "provider.openai.text_file_inlined"
        ]
        assert (inline.path, inline.fidelity) == ("$.input[0].content[2]", "lossless_transform")
    assert "omitted.png" not in wire
    assert "remote.pdf" not in wire
    assert ("kept.pdf" in wire) == (family != "google")
