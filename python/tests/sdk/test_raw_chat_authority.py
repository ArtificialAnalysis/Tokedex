"""Admission and encoding judge the same effective native Chat conversation."""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any, cast

import httpx2
import pytest

from tokedex.core import ChatRequest
from tokedex.core.errors import ConfigurationError
from tokedex.core.ir import CanonicalResponseRequest, FidelityError
from tokedex.core.provider import CancelToken, RequestContext, RespondFn, StreamFn
from tokedex.providers.google import google
from tokedex.providers.openai import openai

Json = dict[str, Any]


def upstream(sent: list[Json], family: str) -> Callable[[httpx2.Request], httpx2.Response]:
    def handle(request: httpx2.Request) -> httpx2.Response:
        body: Json = json.loads(request.content)
        sent.append(body)
        if family == "google":
            raw: Json = {
                "responseId": "native",
                "modelVersion": "fixture",
                "candidates": [
                    {
                        "index": 0,
                        "content": {"role": "model", "parts": [{"text": "ready"}]},
                        "finishReason": "STOP",
                    }
                ],
            }
        else:
            raw = {
                "id": "native",
                "model": "fixture",
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": "ready"},
                        "finish_reason": "stop",
                    }
                ],
            }
        if body.get("stream"):
            raw["choices"][0]["delta"] = raw["choices"][0].pop("message")
            return httpx2.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text=f"data: {json.dumps(raw)}\n\ndata: [DONE]\n\n",
            )
        return httpx2.Response(200, json=raw)

    return handle


@pytest.mark.parametrize("streaming", [False, True])
async def test_raw_chat_replacement_is_admitted_before_replaced_documents_are_fetched(
    streaming: bool,
) -> None:
    sent: list[Json] = []
    fetched: list[str] = []

    def document(request: httpx2.Request) -> httpx2.Response:
        fetched.append(str(request.url))
        return httpx2.Response(
            200, content=b"%PDF-fixture", headers={"content-type": "application/pdf"}
        )

    replacement = [{"role": "user", "content": "plain text"}]
    documents = httpx2.MockTransport(document)
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(upstream(sent, "openai"))
    ) as client:
        provider = openai(
            api_key="fixture",
            http_client=client,
            fetch_document=documents,
            default_args={
                "messages": [
                    {
                        "role": "user",
                        "content": [
                            {
                                "type": "input_audio",
                                "input_audio": {"data": "AQID", "format": "wav"},
                            }
                        ],
                    }
                ]
            },
        )
        request = ChatRequest.model_validate(
            {
                "model": "fixture-unreviewed",
                "messages": [
                    {
                        "role": "user",
                        "content": [
                            {
                                "type": "file",
                                "filename": "brief.pdf",
                                "source": {
                                    "type": "url",
                                    "url": "https://files.example/brief.pdf",
                                    "mediaType": "application/pdf",
                                },
                            },
                            {
                                "type": "audio",
                                "source": {
                                    "type": "base64",
                                    "mediaType": "audio/wav",
                                    "data": "AQID",
                                },
                            },
                        ],
                    }
                ],
                "providerOptions": {"openai": {"messages": replacement}},
            }
        )
        context = RequestContext(cancel=CancelToken(), fidelity="strict")
        if streaming:
            stream = cast(StreamFn, getattr(provider, "stream"))
            deltas = [delta async for delta in stream(request, context)]
            assert "".join(delta.text or "" for delta in deltas) == "ready"
        else:
            assert (await provider.chat(request, context)).text == "ready"
    assert fetched == []
    assert len(sent) == 1
    assert sent[0]["messages"] == replacement


async def test_google_only_admits_winning_contents_and_preserves_system_carriers() -> None:
    sent: list[Json] = []
    text = [{"role": "user", "parts": [{"text": "replacement"}]}]
    audio = [{"role": "user", "parts": [{"inlineData": {"mimeType": "audio/wav", "data": "AQID"}}]}]
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(upstream(sent, "google"))
    ) as client:
        provider = google(
            api_key="fixture",
            http_client=client,
            input_modalities=[],
            default_args={"contents": audio},
        )
        context = RequestContext(cancel=CancelToken(), fidelity="strict")
        request: Json = {
            "model": "fixture-unreviewed",
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "image",
                            "detail": "original",
                            "source": {"type": "base64", "mediaType": "image/png", "data": "AQID"},
                        }
                    ],
                }
            ],
            "providerOptions": {"google": {"contents": text}},
        }
        assert (await provider.chat(ChatRequest.model_validate(request), context)).text == "ready"
        assert sent[0]["contents"] == text
        request["providerOptions"]["google"]["systemInstruction"] = {"parts": audio[0]["parts"]}
        with pytest.raises(ConfigurationError, match="audio"):
            await provider.chat(ChatRequest.model_validate(request), context)
        assert len(sent) == 1


@pytest.mark.parametrize(
    "image_url",
    [
        "data:application/pdf;base64,AQID",
        " DATA:Application/PDF;invalid",
        {"url": "data:application/pdf;base64,AQID"},
    ],
)
async def test_openai_raw_image_url_cannot_carry_a_document_even_with_file_authority(
    image_url: Any,
) -> None:
    sent: list[Json] = []
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(upstream(sent, "openai"))
    ) as client:
        provider = openai(api_key="fixture", http_client=client, input_modalities=["image", "file"])
        context = RequestContext(cancel=CancelToken(), fidelity="strict")
        request = ChatRequest.model_validate(
            {
                "model": "fixture-unreviewed",
                "messages": [{"role": "user", "content": "read"}],
                "providerOptions": {
                    "openai": {
                        "messages": [
                            {
                                "role": "user",
                                "content": [{"type": "image_url", "image_url": image_url}],
                            }
                        ]
                    }
                },
            }
        )
        with pytest.raises(ConfigurationError, match="file part") as refused:
            await provider.chat(request, context)
        cause = refused.value.data.cause
        assert isinstance(cause, FidelityError)
        assert cause.issues[0].code == "provider.document_input.in_image_url"
        assert cause.issues[0].path == (
            '$.providerOptions.other["openai"]["messages"][0].content[0].image_url'
        )
        valid = request.model_copy(
            update={
                "provider_options": {
                    "openai": {
                        "messages": [
                            {
                                "role": "user",
                                "content": [
                                    {
                                        "type": "file",
                                        "file": {
                                            "filename": "fixture.pdf",
                                            "file_data": "data:application/pdf;base64,AQID",
                                        },
                                    },
                                    {
                                        "type": "image_url",
                                        "image_url": {"url": "data:image/png;base64,AQID"},
                                    },
                                ],
                            }
                        ]
                    }
                }
            }
        )
        assert (await provider.chat(valid, context)).text == "ready"
    assert len(sent) == 1


@pytest.mark.parametrize("family", ["openai", "google"])
async def test_direct_canonical_calls_refuse_conversation_overrides_before_dispatch(
    family: str,
) -> None:
    sent: list[Json] = []
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream(sent, family))) as client:
        provider = (
            openai(api_key="fixture", http_client=client, api="chat_completions")
            if family == "openai"
            else google(api_key="fixture", http_client=client)
        )
        key = "messages" if family == "openai" else "contents"
        request = CanonicalResponseRequest.model_validate(
            {
                "model": "fixture-unreviewed",
                "input": "typed",
                "providerOptions": {"other": {family: {key: []}}},
            }
        )
        invoke = cast(RespondFn, getattr(provider, "invoke"))
        with pytest.raises(FidelityError):
            await invoke(request, RequestContext(cancel=CancelToken()))
    assert sent == []


async def test_raw_chat_model_uses_the_authority_of_the_model_sent_on_the_wire(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from tests.engine.support import GENERIC_AUTHORITY

    from tokedex.catalogue import load_runtime

    # An invented OpenAI Chat deployment that reads images is the reviewed model.
    runtime = load_runtime()
    runtime["compiled"] = compiled = json.loads(GENERIC_AUTHORITY.read_text())
    monkeypatch.setattr("tokedex.providers.request_analysis.load_runtime", lambda: runtime)
    behavior = {
        entry["behaviorContractId"]: entry["capabilityId"]
        for entry in compiled["behaviorContractDefinitions"]
    }
    reviewed_model = next(
        deployment["upstreamModelId"]
        for deployment in compiled["deployments"]
        if deployment["providerId"] == "openai"
        for operation in deployment["operations"]
        if operation["providerDialectId"] == "openai.chat-completions"
        and any(
            behavior[binding["behaviorContractId"]] == "input.image"
            for binding in operation["effectiveBehaviorBindings"]
        )
    )
    sent: list[Json] = []
    image = [
        {
            "role": "user",
            "content": [{"type": "image_url", "image_url": {"url": "data:image/png;base64,AQID"}}],
        }
    ]
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(upstream(sent, "openai"))
    ) as client:
        provider = openai(api_key="fixture", http_client=client)
        context = RequestContext(cancel=CancelToken(), fidelity="strict")
        request = ChatRequest.model_validate(
            {
                "model": "fixture-unreviewed",
                "messages": [{"role": "user", "content": "read"}],
                "providerOptions": {"openai": {"model": reviewed_model, "messages": image}},
            }
        )
        assert (await provider.chat(request, context)).text == "ready"
        assert sent[0]["model"] == reviewed_model
        request = request.model_copy(
            update={
                "model": reviewed_model,
                "provider_options": {"openai": {"model": "fixture-unreviewed", "messages": image}},
            }
        )
        with pytest.raises(ConfigurationError, match="image"):
            await provider.chat(request, context)
        assert len(sent) == 1


async def test_an_explicit_empty_host_bag_masks_openai_options_as_one_bag() -> None:
    from tokedex.providers.openai_compatible import openai_compatible

    sent: list[Json] = []
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(upstream(sent, "openai"))
    ) as client:
        provider = openai_compatible(
            name="fixture-host",
            base_url="https://host.example",
            api_key="fixture",
            http_client=client,
            input_modalities=[],
            default_args={"temperature": 0.25},
        )
        request = ChatRequest.model_validate(
            {
                "model": "fixture-unreviewed",
                "messages": [{"role": "user", "content": "typed text"}],
                "providerOptions": {
                    "fixture-host": {},
                    "openai": {
                        "temperature": 1,
                        "messages": [
                            {
                                "role": "user",
                                "content": [
                                    {
                                        "type": "input_audio",
                                        "input_audio": {"data": "AQID", "format": "wav"},
                                    }
                                ],
                            }
                        ],
                    },
                },
            }
        )
        assert (
            await provider.chat(request, RequestContext(cancel=CancelToken(), fidelity="strict"))
        ).text == "ready"
    assert len(sent) == 1
    assert sent[0]["messages"] == [{"role": "user", "content": "typed text"}]
    assert sent[0]["temperature"] == 0.25
