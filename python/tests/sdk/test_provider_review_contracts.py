"""Provider transport controls and signed replay survive public execution."""

from __future__ import annotations

import json
from typing import Any, cast

import httpx2
import pytest

from tokedex.core import Route, create_router, respond, stream_response
from tokedex.core.errors import ConfigurationError
from tokedex.core.ir import CanonicalResponse, CanonicalResponseRequest, FidelityError
from tokedex.core.provider import CancelToken, RequestContext
from tokedex.core.types import ChatRequest, UserMessage
from tokedex.providers.anthropic import anthropic
from tokedex.providers.google import google
from tokedex.providers.openai import OpenAiOptions, openai
from tokedex.providers.openai_compatible import (
    OpenAiCompatibleDocumentInput,
    OpenAiCompatibleOptions,
    openai_compatible,
)

Json = dict[str, Any]


def _messages_reply(request: httpx2.Request) -> httpx2.Response:
    if request.url.path.endswith("/count_tokens"):
        return httpx2.Response(200, json={"input_tokens": 3})
    body = json.loads(request.content)
    message = {
        "id": "native",
        "type": "message",
        "role": "assistant",
        "content": [{"type": "text", "text": "ready"}],
        "stop_reason": "end_turn",
        "usage": {"input_tokens": 3, "output_tokens": 1},
    }
    if not body.get("stream"):
        return httpx2.Response(200, json=message)
    packets = [
        {"type": "message_start", "message": {**message, "content": [], "stop_reason": None}},
        {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
        {
            "type": "content_block_delta",
            "index": 0,
            "delta": {"type": "text_delta", "text": "ready"},
        },
        {"type": "content_block_stop", "index": 0},
        {
            "type": "message_delta",
            "delta": {"stop_reason": "end_turn"},
            "usage": {"output_tokens": 1},
        },
        {"type": "message_stop"},
    ]
    return httpx2.Response(
        200,
        headers={"content-type": "text/event-stream"},
        text="".join(
            f"event: {packet['type']}\ndata: {json.dumps(packet)}\n\n" for packet in packets
        ),
    )


@pytest.mark.parametrize("canonical", [False, True])
async def test_anthropic_json_object_refuses_cleanly_before_dispatch(canonical: bool) -> None:
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return _messages_reply(request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = anthropic(api_key="fixture", http_client=client, max_output_tokens=32)
        if canonical:
            router = create_router(routes=[Route(provider, "invented")])
            with pytest.raises(FidelityError) as failure:
                await respond(
                    router,
                    {
                        "model": "public",
                        "input": "hello",
                        "text": {"format": {"type": "json_object"}},
                    },
                )
            assert failure.value.issues[0].path == "$.text.format"
        else:
            with pytest.raises(ConfigurationError) as chat_failure:
                await provider.chat(
                    ChatRequest(
                        model="invented",
                        messages=[UserMessage(content="hello")],
                        response_format="json",
                    ),
                    RequestContext(cancel=CancelToken()),
                )
            assert chat_failure.value.data.subkind == "UnsupportedRequest"
        assert sent == []


@pytest.mark.parametrize("operation", ["buffered", "stream", "count"])
async def test_request_betas_merge_into_headers_without_entering_messages_body(
    operation: str,
) -> None:
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return _messages_reply(request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = anthropic(
            api_key="fixture",
            http_client=client,
            max_output_tokens=32,
            anthropic_beta=["factory-beta", "shared-beta"],
        )
        request = CanonicalResponseRequest.model_validate(
            {
                "model": "invented",
                "input": "hello",
                "providerOptions": {"anthropic": {"betas": ["shared-beta", "request-beta"]}},
            }
        )
        router = create_router(routes=[Route(provider, "invented")])
        if operation == "stream":
            events = [event async for event in stream_response(router, request)]
            assert events[-1].event.type == "response.completed"
        elif operation == "count":
            count = await getattr(provider, "count_input_tokens")(
                request, RequestContext(cancel=CancelToken())
            )
            assert count == 3
        else:
            result = await respond(router, request)
            assert result.responses[0].status == "completed"
        assert len(sent) == 1
        assert sent[0].headers["anthropic-beta"] == "factory-beta,shared-beta,request-beta"
        assert "betas" not in json.loads(sent[0].content)


@pytest.mark.parametrize("chat", [False, True])
async def test_google_signed_output_text_replays_unchanged(chat: bool) -> None:
    sent: list[Json] = []
    signature = "c2lnbmVkLXRleHQ="

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200,
            json={
                "responseId": "native",
                "candidates": [
                    {
                        "index": 0,
                        "content": {
                            "role": "model",
                            "parts": [{"text": "ready", "thoughtSignature": signature}],
                        },
                        "finishReason": "STOP",
                    }
                ],
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = google(api_key="fixture", http_client=client)
        if chat:
            initial = ChatRequest(model="invented", messages=[UserMessage(content="hello")])
            response = await provider.chat(initial, RequestContext(cancel=CancelToken()))
            assert response.assistant is not None
            await provider.chat(
                initial.model_copy(
                    update={
                        "messages": [
                            *initial.messages,
                            response.assistant,
                            UserMessage(content="continue"),
                        ]
                    }
                ),
                RequestContext(cancel=CancelToken()),
            )
        else:
            router = create_router(routes=[Route(provider, "invented")])
            result = await respond(router, {"model": "public", "input": "hello"})
            await respond(
                router,
                {
                    "model": "public",
                    "input": [
                        {"type": "message", "role": "user", "content": "hello"},
                        *result.responses[0].output,
                        {"type": "message", "role": "user", "content": "continue"},
                    ],
                },
            )
        assert len(sent) == 2
        assert sent[1]["contents"][1] == {
            "role": "model",
            "parts": [{"text": "ready", "thoughtSignature": signature}],
        }


@pytest.mark.parametrize("streaming", [False, True])
async def test_google_signed_carriers_replay_exact_native_parts(streaming: bool) -> None:
    from tokedex.codecs.gemini import encode_response

    native = [
        {"text": "signed", "thoughtSignature": "c2ln"},
        {"text": "visible"},
        {"text": "", "thoughtSignature": "c2lnMg=="},
        {"text": " thought", "thought": True, "thoughtSignature": "c2lnMw=="},
        {"text": " more", "thought": True},
    ]
    wire = {
        "responseId": "example",
        "candidates": [
            {
                "index": 0,
                "content": {"role": "model", "parts": native},
                "finishReason": "STOP",
            }
        ],
    }
    requests: list[Json] = []

    def provider(request: httpx2.Request) -> httpx2.Response:
        requests.append(json.loads(request.content))
        if request.url.path.endswith("streamGenerateContent"):
            return httpx2.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text=f"data: {json.dumps(wire)}\n\n",
            )
        return httpx2.Response(200, json=wire)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(provider)) as client:
        router = create_router(
            routes=[Route(google(api_key="fixture", http_client=client), "invented")]
        )
        initial = {"model": "public", "input": "hello"}
        if streaming:
            events = [event async for event in stream_response(router, initial)]
            terminal = events[-1].event
            assert terminal.type == "response.completed"
            response = CanonicalResponse.model_validate(terminal.response)
        else:
            response = (await respond(router, initial)).responses[0]
        assert encode_response(response, "public")["candidates"][0]["content"]["parts"] == [
            part for part in native if part["text"]
        ]
        await respond(
            router,
            {
                "model": "public",
                "input": [
                    {"type": "message", "role": "user", "content": "hello"},
                    *response.output,
                    {"type": "message", "role": "user", "content": "continue"},
                ],
            },
        )
        assert requests[-1]["contents"][1]["parts"] == native


@pytest.mark.parametrize("factory", ["openai", "compatible", "compatible_document"])
@pytest.mark.parametrize("streaming", [False, True])
async def test_factories_accept_borrowed_document_transports_without_provider_clients(
    factory: str,
    streaming: bool,
) -> None:
    sent: list[Json] = []
    fetched: list[httpx2.Request] = []

    def document(request: httpx2.Request) -> httpx2.Response:
        fetched.append(request)
        return httpx2.Response(200, content=b"%PDF-fixture")

    def upstream(request: httpx2.Request) -> httpx2.Response:
        body = json.loads(request.content)
        sent.append(body)
        choice = {
            "index": 0,
            "finish_reason": "stop",
            "delta" if streaming else "message": {"role": "assistant", "content": "ready"},
        }
        raw = {"id": "native", "model": "invented", "choices": [choice]}
        if streaming:
            return httpx2.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text=f"data: {json.dumps(raw)}\n\ndata: [DONE]\n\n",
            )
        return httpx2.Response(200, json=raw)

    document_transport = httpx2.MockTransport(document)
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        if factory == "openai":
            provider = openai(
                OpenAiOptions(
                    api_key="fixture",
                    http_client=client,
                    api="chat_completions",
                    input_modalities=["file"],
                    fetch_document=document_transport,
                )
            )
        else:
            options: Json = {
                "base_url": "https://fixture.invalid",
                "http_client": client,
                "input_modalities": ["file"],
            }
            if factory == "compatible_document":
                options["document_input"] = OpenAiCompatibleDocumentInput(
                    fetch_document=document_transport
                )
            else:
                options["fetch_document"] = document_transport
            provider = openai_compatible(OpenAiCompatibleOptions(**options))
        router = create_router(routes=[Route(provider, "invented")])
        # Numeric public address keeps this an entirely offline MockTransport check.
        request = {
            "model": "public",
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
        if streaming:
            events = [event async for event in stream_response(router, request)]
            assert events[-1].event.type == "response.completed"
        else:
            result = await respond(router, request)
            assert result.responses[0].status == "completed"
        assert len(sent) == 1 and len(fetched) == 1
        assert sent[0]["messages"][0]["content"][0]["file"]["file_data"].startswith(
            "data:application/pdf;base64,"
        )
        assert set(fetched[0].headers) == {"host", "accept"}


@pytest.mark.parametrize("factory", ["openai", "compatible"])
async def test_factories_reject_provider_clients_as_document_transports(factory: str) -> None:
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(lambda _: httpx2.Response(200))
    ) as client:
        invalid = cast(httpx2.AsyncBaseTransport, cast(object, client))
        with pytest.raises(TypeError, match="document transport"):
            if factory == "openai":
                openai(api_key="fixture", http_client=client, fetch_document=invalid)
            else:
                openai_compatible(
                    base_url="https://fixture.invalid", http_client=client, fetch_document=invalid
                )


async def test_invalid_request_beta_is_refused_before_http_headers_are_built() -> None:
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return _messages_reply(request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = create_router(
            routes=[
                Route(
                    anthropic(api_key="fixture", http_client=client, max_output_tokens=32),
                    "invented",
                )
            ]
        )
        with pytest.raises(FidelityError) as failure:
            await respond(
                router,
                {
                    "model": "public",
                    "input": "hello",
                    "providerOptions": {"anthropic": {"betas": ["invalid beta\r\nprivate"]}},
                },
            )
        assert failure.value.issues[0].path == "$.providerOptions.anthropic.betas[0]"
        assert "private" not in str(failure.value)
        assert sent == []
