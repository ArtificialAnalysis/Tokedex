"""Request analysis and delivery share defaults and admission before external work."""

from __future__ import annotations

import json
from typing import Any

import httpx2
import pytest

from tokedex.core import Route, create_router, respond, stream_response
from tokedex.core.errors import ServerError
from tokedex.core.ir import FidelityError
from tokedex.providers.openai import openai
from tokedex.providers.openai_compatible import openai_compatible

Json = dict[str, Any]


@pytest.mark.parametrize(
    ("dialect", "provider"),
    [
        ("openai.chat-completions", "fixture"),
        ("openai.chat-completions", "openai"),
        ("openai.responses", "fixture"),
        ("openai.responses", "xai"),
        ("anthropic.messages", "fixture"),
        ("google.generate-content", "fixture"),
        ("cohere.chat", "fixture"),
        ("bedrock.converse", "fixture"),
    ],
)
def test_admission_and_continuation_use_the_unmodified_profile_id(
    dialect: str, provider: str
) -> None:
    from tokedex.catalogue import load_provider_facts
    from tokedex.providers.request_analysis import protocol_profile, protocol_profile_id

    facts = load_provider_facts()
    profile = protocol_profile(facts, dialect, provider)
    expected = profile["id"]
    profile["capabilities"].clear()
    profile["id"] = "mutated"
    assert protocol_profile_id(facts, dialect, provider) == expected
    assert protocol_profile(facts, dialect, provider)["capabilities"]


@pytest.mark.parametrize("streaming", [False, True])
@pytest.mark.parametrize("admitted", [False, True])
async def test_document_preparation_precedes_credentials_and_preserves_defaults(
    streaming: bool, admitted: bool
) -> None:
    effects: list[str] = []
    sent: list[Json] = []

    def document(request: httpx2.Request) -> httpx2.Response:
        effects.append("document")
        return httpx2.Response(200, content=b"%PDF-fixture")

    def credential() -> str:
        effects.append("credential")
        return "fixture-key"

    def upstream(request: httpx2.Request) -> httpx2.Response:
        effects.append("provider")
        sent.append(json.loads(request.content))
        raw = {
            "id": "native",
            "model": "invented",
            "choices": [
                {
                    "index": 0,
                    "finish_reason": "stop",
                    "delta" if streaming else "message": {
                        "role": "assistant",
                        "content": "ready",
                    },
                }
            ],
        }
        if streaming:
            return httpx2.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text=f"data: {json.dumps(raw)}\n\ndata: [DONE]\n\n",
            )
        return httpx2.Response(200, json=raw)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = openai(
            api="chat_completions",
            api_key=credential,
            http_client=client,
            default_args={"temperature": 0.3, "max_tokens": 17},
            input_modalities=["file"] if admitted else [],
            fetch_document=httpx2.MockTransport(document),
        )
        router = create_router(routes=[Route(provider, "invented")])
        request: Json = {
            "model": "public",
            "temperature": 0.7,
            "input": [
                {
                    "type": "message",
                    "role": "user",
                    "content": [
                        {
                            "type": "input_file",
                            "source": {
                                "type": "url",
                                "url": "https://8.8.8.8/brief.pdf",
                                "mediaType": "application/pdf",
                            },
                        }
                    ],
                }
            ],
        }

        async def deliver() -> None:
            if streaming:
                events = [event async for event in stream_response(router, request)]
                assert events[-1].event.type == "response.completed"
            else:
                assert (await respond(router, request)).responses[0].status == "completed"

        if admitted:
            await deliver()
            assert effects == ["document", "credential", "provider"]
            assert sent[0]["temperature"] == 0.7
            assert sent[0]["max_completion_tokens"] == 17
            assert sent[0]["messages"][0]["content"][0]["file"]["file_data"].startswith(
                "data:application/pdf;base64,"
            )
        else:
            with pytest.raises(FidelityError):
                await deliver()
            assert effects == []


@pytest.mark.parametrize("streaming", [False, True])
async def test_reviewed_chat_host_policy_reaches_encoding_and_both_decoders(
    streaming: bool,
) -> None:
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        message = {
            "role": "assistant",
            "content": [
                {"type": "thinking", "thinking": [{"type": "text", "text": "Consider."}]},
                {"type": "text", "text": "Answer."},
            ],
        }
        raw = {
            "id": "fixture-response",
            "created": 1,
            "model": "fixture-upstream",
            "choices": [
                {
                    "index": 0,
                    "finish_reason": "stop",
                    "delta" if streaming else "message": message,
                }
            ],
        }
        if streaming:
            return httpx2.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text=f"data: {json.dumps(raw)}\n\ndata: [DONE]\n\n",
            )
        return httpx2.Response(200, json=raw)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = openai_compatible(
            base_url="https://api.mistral.ai",
            reviewed_host="mistral",
            api_key="fixture-key",
            http_client=client,
        )
        router = create_router(routes=[Route(provider, "fixture-upstream")])
        request: Json = {
            "model": "fixture-public",
            "instructions": "Be concise.",
            "input": "hello",
            "seed": 7,
        }
        if streaming:
            events = [event async for event in stream_response(router, request)]
            assert events[-1].event.type == "response.completed"
            response = events[-1].event.model_dump(by_alias=True, exclude_unset=True)["response"]
        else:
            response = (
                (await respond(router, request))
                .responses[0]
                .model_dump(by_alias=True, exclude_unset=True)
            )

    assert len(sent) == 1
    assert sent[0]["messages"][0] == {"role": "system", "content": "Be concise."}
    assert sent[0]["random_seed"] == 7
    assert "seed" not in sent[0]
    assert "stream_options" not in sent[0]
    assert [item["type"] for item in response["output"]] == ["reasoning", "message"]
    assert [item["content"][0]["text"] for item in response["output"]] == [
        "Consider.",
        "Answer.",
    ]


@pytest.mark.parametrize("streaming", [False, True])
async def test_reviewed_chat_host_failed_turn_is_a_retryable_upstream_error(
    streaming: bool,
) -> None:
    def upstream(request: httpx2.Request) -> httpx2.Response:
        message = {"role": "assistant", "content": "partial"}
        raw = {
            "id": "fixture-response",
            "created": 1,
            "model": "fixture-upstream",
            "choices": [
                {"index": 0, "finish_reason": "error", "delta" if streaming else "message": message}
            ],
        }
        if streaming:
            return httpx2.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text=f"data: {json.dumps(raw)}\n\ndata: [DONE]\n\n",
            )
        return httpx2.Response(200, json=raw)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = openai_compatible(
            base_url="https://api.mistral.ai",
            reviewed_host="mistral",
            api_key="fixture-key",
            http_client=client,
        )
        router = create_router(routes=[Route(provider, "fixture-upstream")])
        request: Json = {"model": "fixture-public", "input": "hello"}
        with pytest.raises(ServerError) as raised:
            if streaming:
                _ = [event async for event in stream_response(router, request)]
            else:
                await respond(router, request)

    assert raised.value.data.subkind == "ServerError"
    assert raised.value.data.invalid_response is not True
    assert raised.value.data.message.endswith("upstream ended the turn with an error")
