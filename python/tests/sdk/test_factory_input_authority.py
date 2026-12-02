"""Generic native document carriers remain subject to declared input authority."""

from __future__ import annotations

import json
from typing import Any

import httpx2
import pytest

from tokedex.core import ChatRequest, Route, chat, create_router
from tokedex.core.errors import ConfigurationError
from tokedex.core.provider import CancelToken, RequestContext
from tokedex.providers.anthropic import anthropic
from tokedex.providers.google import google
from tokedex.providers.openai import openai
from tokedex.providers.openai_compatible import (
    OpenAiCompatibleDocumentInput,
    openai_compatible,
    xai,
)


async def test_native_documents_do_not_require_vision_but_do_not_authorize_images() -> None:
    sent: list[dict[str, Any]] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200,
            json={
                "id": "fixture-native",
                "choices": [
                    {"message": {"role": "assistant", "content": "ready"}, "finish_reason": "stop"}
                ],
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = openai_compatible(
            base_url="https://fixture.invalid",
            capabilities=[],
            input_modalities=["file"],
            document_input=OpenAiCompatibleDocumentInput(),
            http_client=client,
        )
        router = create_router(routes=[Route(provider=provider, model="fixture-upstream")])
        request: dict[str, Any] = {
            "model": "fixture-public",
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "file",
                            "filename": "fixture.pdf",
                            "source": {
                                "type": "base64",
                                "mediaType": "application/pdf",
                                "data": "JVBERg==",
                            },
                        }
                    ],
                }
            ],
        }
        result = await chat(router, ChatRequest.model_validate(request))
        assert result.text == "ready"
        assert sent[0]["messages"][0]["content"] == [
            {
                "type": "file",
                "file": {
                    "filename": "fixture.pdf",
                    "file_data": "data:application/pdf;base64,JVBERg==",
                },
            }
        ]
        request["messages"][0]["content"][0] = {
            "type": "image",
            "source": {"type": "url", "url": "https://media.fixture.invalid/image.png"},
        }
        with pytest.raises(ConfigurationError):
            await chat(router, ChatRequest.model_validate(request))
        assert len(sent) == 1


@pytest.mark.parametrize("name", ["openai", "anthropic", "google", "xai"])
@pytest.mark.parametrize("empty_static_key", [True, False])
async def test_authorizer_owns_credentials_without_resolving_the_static_key(
    name: str, empty_static_key: bool
) -> None:
    sent: list[httpx2.Request] = []
    authorized: list[dict[str, Any]] = []

    def unused_key() -> str:
        raise AssertionError("the authorizer owns credential resolution")

    def authorize(request: dict[str, Any], context: RequestContext) -> dict[str, Any]:
        authorized.append(request)
        return {**request["headers"], "authorization": "Bearer fixture-authorizer"}

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        raw: dict[str, Any] = {
            "id": "fixture-native",
            "choices": [{"message": {"content": "ready"}, "finish_reason": "stop"}],
        }
        if name == "anthropic":
            raw = {
                "id": "fixture-native",
                "type": "message",
                "role": "assistant",
                "content": [{"type": "text", "text": "ready"}],
                "stop_reason": "end_turn",
            }
        elif name == "google":
            raw = {
                "candidates": [
                    {
                        "content": {"role": "model", "parts": [{"text": "ready"}]},
                        "finishReason": "STOP",
                    }
                ]
            }
        return httpx2.Response(200, json=raw)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        arguments: dict[str, Any] = {
            "api_key": "" if empty_static_key else unused_key,
            "authorize": authorize,
            "http_client": client,
        }
        if name == "openai":
            provider = openai(api="chat_completions", **arguments)
        elif name == "anthropic":
            provider = anthropic(max_output_tokens=1024, **arguments)
        elif name == "google":
            provider = google(**arguments)
        else:
            provider = xai(**arguments)
        response = await provider.chat(
            ChatRequest.model_validate(
                {"model": "fixture-upstream", "messages": [{"role": "user", "content": "hello"}]}
            ),
            RequestContext(cancel=CancelToken()),
        )
    assert response.text == "ready"
    assert len(authorized) == len(sent) == 1
    assert sent[0].headers["authorization"] == "Bearer fixture-authorizer"
