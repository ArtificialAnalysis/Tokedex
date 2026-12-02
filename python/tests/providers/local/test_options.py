"""Public local preset options execute through the shared provider."""

from __future__ import annotations

import json

import httpx2
import pytest

from tokedex.core import CancelToken, ChatRequest, RequestContext, UserMessage
from tokedex.providers.local import LmStudioOptions, OllamaOptions, lm_studio, ollama


@pytest.mark.parametrize("preset", ["lm-studio", "ollama"])
async def test_local_options_drive_real_public_requests(preset: str) -> None:
    sent: list[httpx2.Request] = []
    resolutions = 0

    async def key() -> str:
        nonlocal resolutions
        resolutions += 1
        return "obvious-local-fixture"

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(
            200,
            json={
                "id": "native-local",
                "choices": [
                    {"message": {"role": "assistant", "content": "ready"}, "finish_reason": "stop"}
                ],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        if preset == "lm-studio":
            provider = lm_studio(
                LmStudioOptions(
                    base_url="http://localhost:9",
                    api_key=key,
                    default_args={"temperature": 0.25},
                    headers={"x-fixture": "installed"},
                    http_client=client,
                    keep_raw=True,
                )
            )
        else:
            provider = ollama(
                OllamaOptions(
                    base_url="http://localhost:9",
                    api_key=key,
                    default_args={"temperature": 0.25},
                    headers={"x-fixture": "installed"},
                    http_client=client,
                    keep_raw=True,
                )
            )
        result = await provider.chat(
            ChatRequest(model="invented-local", messages=[UserMessage(content="hello")]),
            RequestContext(cancel=CancelToken()),
        )
        assert result.text == "ready"
        assert result.raw is not None
        assert provider.name == preset
        assert resolutions == len(sent) == 1
        assert str(sent[0].url) == "http://localhost:9/v1/chat/completions"
        assert sent[0].headers["authorization"] == "Bearer obvious-local-fixture"
        assert sent[0].headers["x-fixture"] == "installed"
        assert json.loads(sent[0].content)["temperature"] == 0.25
