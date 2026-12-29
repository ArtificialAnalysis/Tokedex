from __future__ import annotations

import json
from typing import Any

import httpx2
import pytest

import tokedex.core
import tokedex.core.ir
import tokedex.providers.openai
import tokedex.providers.openai_compatible
from tokedex.catalogue import load_provider_facts
from tokedex.codecs.canonical import (
    CHAT,
    GOOGLE,
    MESSAGES,
    RESPONSES,
    NativeModelStream,
    NativeStream,
    chat_wire_host,
    decode_invocation,
    decode_response,
    encode_request,
    messages_thinking,
    to_chat,
)
from tokedex.conformance import load_index, vectors_root
from tokedex.core.ir import (
    CanonicalResponseRequest,
    CanonicalStreamAccumulator,
    CanonicalStreamEventSchema,
    CanonicalValidationError,
    FidelityError,
    accumulate_model_invocation_stream,
    output_text,
)
from tokedex.core.types import ChatRequest

Json = dict[str, Any]


@pytest.mark.parametrize(
    "case",
    json.loads(
        (vectors_root() / load_index().google_reasoning_signatures).read_text(encoding="utf-8")
    )["cases"],
    ids=lambda case: case["name"],
)
async def test_google_reasoning_signature_shared_vectors(case: Json) -> None:
    from tokedex.core import Route, create_router, respond
    from tokedex.providers.google import google

    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200,
            json={
                "candidates": [
                    {
                        "content": {"role": "model", "parts": [{"text": "ready"}]},
                        "finishReason": "STOP",
                    }
                ]
            },
        )

    request = CanonicalResponseRequest.model_validate(case["request"])
    expected = case["expected"]
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = google(api_key="obvious-fixture-key", http_client=client)
        router = create_router(routes=[Route(provider=provider, model=request.model)])
        if "error" in expected:
            with pytest.raises(FidelityError) as caught:
                await respond(router, request)
            assert type(caught.value).__name__ == expected["error"]["name"]
            assert [
                issue.model_dump(by_alias=True, exclude_unset=True) for issue in caught.value.issues
            ] == expected["error"]["issues"]
            assert sent == []
        else:
            await respond(router, request)
            assert sent == [expected["body"]]


@pytest.mark.parametrize("dialect", [CHAT, GOOGLE])
def test_multi_candidate_decoding_keeps_coordinates_and_assigns_shared_usage_once(
    dialect: str,
) -> None:
    if dialect == CHAT:
        raw: Json = {
            "id": "upstream",
            "model": "invented",
            "created": 1,
            "choices": [
                {
                    "index": 2,
                    "message": {"role": "assistant", "content": "first"},
                    "finish_reason": "stop",
                },
                {
                    "index": 0,
                    "message": {"role": "assistant", "content": "second"},
                    "finish_reason": "length",
                },
            ],
            "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
        }
        streamed = {
            **raw,
            "choices": [
                {**choice, "delta": {"content": choice["message"]["content"]}}
                for choice in raw["choices"]
            ],
        }
    else:
        raw = {
            "responseId": "upstream",
            "modelVersion": "invented",
            "candidates": [
                {
                    "index": 2,
                    "content": {"role": "model", "parts": [{"text": "first"}]},
                    "finishReason": "STOP",
                },
                {
                    "index": 0,
                    "content": {"role": "model", "parts": [{"text": "second"}]},
                    "finishReason": "MAX_TOKENS",
                },
            ],
            "usageMetadata": {
                "promptTokenCount": 3,
                "candidatesTokenCount": 2,
                "totalTokenCount": 5,
            },
        }
        streamed = raw
    result = decode_invocation(raw, dialect, "fixture", "invented")
    assert [coordinate["candidateIndex"] for coordinate in result.coordinates] == [2, 0]
    assert [coordinate["responseIndex"] for coordinate in result.coordinates] == [0, 1]
    assert len({response.id for response in result.responses}) == 2
    assert result.invocation is not None and result.invocation["usage"]["totalTokens"] == 5
    assert all("usage" not in response.model_fields_set for response in result.responses)
    decoder = NativeModelStream(dialect, "fixture", "invented")
    events = decoder.feed(streamed) + decoder.finish()
    reconstructed = accumulate_model_invocation_stream(events)
    assert [output_text(response) for response in reconstructed.responses] == [
        "first",
        "second",
    ]
    assert (
        reconstructed.invocation is not None
        and reconstructed.invocation["usage"]["totalTokens"] == 5
    )
    assert all("usage" not in response.model_fields_set for response in reconstructed.responses)
    assert all(event.event.type != "invocation.completed" for event in events)
    facts = load_provider_facts()
    deployment: Json = {
        "providerId": "fixture",
        "upstreamModelId": "invented",
        "operation": {"providerDialectId": dialect},
    }
    wire = encode_request({"input": "hello", "candidateCount": 2}, deployment, facts)
    assert (wire["n"] if dialect == CHAT else wire["generationConfig"]["candidateCount"]) == 2
    duplicate = (
        {**raw, "choices": [raw["choices"][0], raw["choices"][0]]}
        if dialect == CHAT
        else {**raw, "candidates": [raw["candidates"][0], raw["candidates"][0]]}
    )
    with pytest.raises(Exception, match="candidate indexes"):
        decode_invocation(duplicate, dialect, "fixture", "invented")


def test_google_prompt_refusal_is_a_metadata_only_canonical_invocation() -> None:
    raw: Json = {"promptFeedback": {"blockReason": "SAFETY"}, "responseId": "blocked-native"}
    result = decode_invocation(raw, GOOGLE, "fixture", "fixture-model")
    assert result.responses == [] and result.coordinates == []
    assert result.extensions == {"google.gemini": {"promptFeedback": {"blockReason": "SAFETY"}}}
    decoder = NativeModelStream(GOOGLE, "fixture", "fixture-model")
    assert decoder.feed(raw) == []
    events = decoder.finish()
    assert len(events) == 1 and events[0].event.type == "invocation.completed"
    reconstructed = accumulate_model_invocation_stream(events)
    assert reconstructed.responses == [] and reconstructed.coordinates == []
    assert reconstructed.extensions == result.extensions


def test_translated_search_keeps_messages_cache_placement() -> None:
    deployment: Json = {
        "providerId": "anthropic",
        "upstreamModelId": "invented",
        "limits": {"maxOutputTokens": 100},
        "operation": {"providerDialectId": MESSAGES},
        "native": {"messagesWire": {"webSearchClient": "cli"}},
    }
    facts = load_provider_facts()
    request: Json = {"input": "Search.", "tools": [{"type": "web_search"}]}
    body = encode_request(request, deployment, facts)
    assert "cc_entrypoint" in body["system"][0]["text"]
    assert "cache_control" not in body["system"][0]
    request["instructions"] = "stable"
    body = encode_request(request, deployment, facts)
    assert body["system"][1]["cache_control"] == {"type": "ephemeral"}
    assert "cache_control" not in body["tools"][0]
    caller = encode_request(request, deployment, facts, prompt_cache_placement="caller")
    assert "cache_control" not in caller["system"][1]
    request["promptCache"] = {"key": "fixture-cache", "ttl": "5m"}
    explicit = encode_request(request, deployment, facts)
    assert "cache_control" not in explicit["system"][1]
    assert explicit["messages"][0]["content"][0]["cache_control"]["ttl"] == "5m"


def test_caller_cache_placement_keeps_explicit_marks_without_automatic_breakpoints() -> None:
    facts = load_provider_facts()
    deployment: Json = {
        "providerId": "anthropic",
        "upstreamModelId": "invented",
        "limits": {"maxOutputTokens": 100},
        "operation": {"providerDialectId": MESSAGES},
    }
    request: Json = {
        "instructions": "system",
        "input": "hello",
        "maxOutputTokens": 100,
        "tools": [{"type": "function", "name": "lookup", "parameters": {"type": "object"}}],
    }
    automatic = encode_request(request, deployment, facts)
    assert automatic["system"][-1]["cache_control"] == {"type": "ephemeral"}
    caller = encode_request(request, deployment, facts, prompt_cache_placement="caller")
    assert "cache_control" not in caller["system"][-1]
    assert "cache_control" not in caller["tools"][-1]
    explicit = {
        **request,
        "input": [
            {
                "type": "message",
                "role": "user",
                "content": [
                    {
                        "type": "input_text",
                        "text": "hello",
                        "promptCacheBreakpoint": {"type": "ephemeral", "ttl": "1h"},
                    }
                ],
            }
        ],
    }
    caller = encode_request(explicit, deployment, facts, prompt_cache_placement="caller")
    assert caller["messages"][0]["content"][0]["cache_control"] == {
        "type": "ephemeral",
        "ttl": "1h",
    }


def test_xai_reasoning_state_has_distinct_custody_and_replays_native_ids() -> None:
    facts = load_provider_facts()
    deployment: Json = {
        "providerId": "xai",
        "upstreamModelId": "invented-upstream",
        "operation": {"providerDialectId": RESPONSES},
    }
    raw: Json = {
        "id": "native-response",
        "model": "invented-upstream",
        "status": "completed",
        "output": [
            {"type": "reasoning", "id": "native-reasoning", "encrypted_content": "opaque-one"},
            {"type": "reasoning", "id": "native-reasoning", "encrypted_content": "opaque-two"},
        ],
    }
    response = decode_response(raw, RESPONSES, "xai", "invented-upstream")
    assert [item["id"] for item in response.output] == [
        "rs_xai_native-reasoning",
        "rs_xai_native-reasoning_seg2",
    ]
    reasoning = response.output[0]
    assert reasoning["type"] == "reasoning"
    assert reasoning.get("providerState") == [
        {"type": "xai.reasoning", "encryptedContent": "opaque-one"}
    ]
    assert "encryptedContent" not in response.output[0]
    request: Json = {"input": response.output, "store": False}
    encoded = encode_request(request, deployment, facts)
    assert encoded["include"] == ["reasoning.encrypted_content"]
    assert encoded["input"][1]["id"] == "native-reasoning"
    assert encoded["input"][1]["encrypted_content"] == "opaque-two"
    with pytest.raises(FidelityError) as caught:
        encode_request(request, {**deployment, "providerId": "openai"}, facts)
    assert caught.value.phase == "request"
    assert [
        issue.model_dump(by_alias=True, exclude_unset=True) for issue in caught.value.issues
    ] == [
        {
            "code": "provider.fidelity.openai.foreign_reasoning_state",
            "path": f"$.input[{index}].providerState",
            "feature": "xAI encrypted reasoning",
            "fidelity": "unsupported",
            "reason": (
                "The item carries xAI encrypted reasoning, which only xAI can read; "
                "OpenAI Responses is never sent it."
            ),
        }
        for index in range(2)
    ]
    assert str(caught.value) == (
        "Canonical mapping is unsupported "
        "($.input[0].providerState: xAI encrypted reasoning, "
        "$.input[1].providerState: xAI encrypted reasoning)"
    )


async def test_public_xai_provider_keeps_reasoning_custody_across_a_tool_turn() -> None:

    requests: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        import json

        requests.append(json.loads(request.content))
        return httpx2.Response(
            200,
            json={
                "id": "native",
                "model": "invented",
                "status": "completed",
                "output": [
                    {
                        "type": "reasoning",
                        "id": "reasoning",
                        "encrypted_content": "opaque-state",
                        "summary": [],
                    },
                    {
                        "type": "function_call",
                        "id": "function_native",
                        "call_id": "call_native",
                        "name": "lookup",
                        "arguments": "{}",
                    },
                ],
                "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2},
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = tokedex.providers.openai_compatible.xai(
            api="responses", api_key="obvious-fixture-key", http_client=client
        )
        router = tokedex.core.create_router(
            routes=[tokedex.core.Route(provider=provider, model="invented")]
        )
        first = await tokedex.core.respond(
            router,
            {"model": "public", "input": "hello", "include": ["reasoning.encrypted_content"]},
        )
        response = first.responses[0]
        assert response.output[0]["id"] == "rs_xai_reasoning"
        await tokedex.core.respond(
            router,
            {
                "model": "public",
                "input": [
                    *response.output,
                    {"type": "function_call_output", "callId": "call_native", "output": "result"},
                ],
            },
        )
        assert requests[1]["input"][0]["id"] == "reasoning"
        assert requests[1]["input"][0]["encrypted_content"] == "opaque-state"
        other = tokedex.core.create_router(
            routes=[
                tokedex.core.Route(
                    provider=tokedex.providers.openai.openai(
                        api_key="obvious-fixture-key", http_client=client
                    ),
                    model="invented",
                )
            ]
        )
        with pytest.raises(tokedex.core.ir.FidelityError):
            await tokedex.core.respond(other, {"model": "public", "input": response.output})
        assert len(requests) == 2


@pytest.mark.parametrize("include_state", [False, True])
@pytest.mark.parametrize("streaming", [False, True])
async def test_public_xai_reasoning_state_requires_explicit_include(
    include_state: bool, streaming: bool
) -> None:
    import json

    reasoning: Json = {
        "type": "reasoning",
        "id": "native-reasoning",
        "encrypted_content": "opaque-private-state",
        "summary": [],
    }
    native: Json = {
        "id": "native",
        "model": "invented",
        "created_at": 1,
        "status": "completed",
        "output": [reasoning],
        "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2},
    }

    def upstream(request: httpx2.Request) -> httpx2.Response:
        if not streaming:
            return httpx2.Response(200, json=native)
        packets: list[Json] = [
            {
                "type": "response.created",
                "response": {**native, "status": "in_progress", "output": []},
            },
            {"type": "response.output_item.added", "output_index": 0, "item": reasoning},
            {"type": "response.output_item.done", "output_index": 0, "item": reasoning},
            {"type": "response.completed", "response": native},
        ]
        return httpx2.Response(
            200,
            text="".join("data: " + json.dumps(packet) + "\n\n" for packet in packets),
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = tokedex.providers.openai_compatible.xai(
            api="responses", api_key="obvious-fixture", http_client=client
        )
        router = tokedex.core.create_router(
            routes=[tokedex.core.Route(provider=provider, model="invented")]
        )
        request: Json = {"model": "public", "input": "hello"}
        if include_state:
            request["include"] = ["reasoning.encrypted_content"]
        if streaming:
            result = [
                event.model_dump(by_alias=True, exclude_unset=True)
                async for event in tokedex.core.stream_response(router, request)
            ]
        else:
            result = (await tokedex.core.respond(router, request)).model_dump(
                by_alias=True, exclude_unset=True
            )
        assert ("opaque-private-state" in json.dumps(result)) is include_state


@pytest.mark.parametrize("streaming", [False, True])
@pytest.mark.parametrize(
    ("field", "value", "sent"),
    [
        ("metadata", {"ticket": "a"}, None),
        ("prompt_cache_retention", "24h", None),
        ("prompt_cache_options", {"mode": "explicit"}, None),
        ("store", True, False),
    ],
)
async def test_raw_fields_xai_is_not_sent_stay_out_of_the_http_body(
    field: str, value: object, sent: object, streaming: bool
) -> None:
    import json

    bodies: list[Json] = []
    native: Json = {
        "id": "native",
        "model": "invented",
        "created_at": 1,
        "status": "completed",
        "output": [],
        "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2},
    }

    def upstream(request: httpx2.Request) -> httpx2.Response:
        bodies.append(json.loads(request.content))
        if not streaming:
            return httpx2.Response(200, json=native)
        packets: list[Json] = [
            {"type": "response.created", "response": {**native, "status": "in_progress"}},
            {"type": "response.completed", "response": native},
        ]
        return httpx2.Response(
            200,
            text="".join("data: " + json.dumps(packet) + "\n\n" for packet in packets),
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = tokedex.providers.openai_compatible.xai(
            api="responses", api_key="obvious-fixture", http_client=client
        )
        router = tokedex.core.create_router(
            routes=[tokedex.core.Route(provider=provider, model="invented")]
        )
        request: Json = {
            "model": "public",
            "input": "hello",
            "fidelity": "best_effort",
            "extensions": {"openai.responses": {field: value}},
        }
        if streaming:
            async for _ in tokedex.core.stream_response(router, request):
                pass
        else:
            await tokedex.core.respond(router, request)
    assert len(bodies) == 1
    assert bodies[0]["stream"] is streaming
    assert bodies[0].get(field) is sent


def test_responses_stream_projects_reasoning_summary_addresses() -> None:
    decoder = NativeStream(RESPONSES, "fixture", "upstream")
    reasoning: Json = {
        "type": "reasoning",
        "id": "rs_native",
        "summary": [],
        "status": "in_progress",
    }
    response: Json = {"id": "native", "model": "upstream", "status": "in_progress", "output": []}
    native: list[Json] = [
        {"type": "response.created", "response": response},
        {"type": "response.output_item.added", "output_index": 0, "item": reasoning},
        {
            "type": "response.reasoning_summary_part.added",
            "item_id": "rs_native",
            "output_index": 0,
            "summary_index": 0,
            "part": {"type": "summary_text", "text": ""},
        },
        {
            "type": "response.reasoning_summary_text.delta",
            "item_id": "rs_native",
            "output_index": 0,
            "summary_index": 0,
            "delta": "thought",
        },
        {
            "type": "response.reasoning_summary_text.done",
            "item_id": "rs_native",
            "output_index": 0,
            "summary_index": 0,
            "text": "thought",
        },
        {
            "type": "response.reasoning_summary_part.done",
            "item_id": "rs_native",
            "output_index": 0,
            "summary_index": 0,
            "part": {"type": "summary_text", "text": "thought"},
        },
        {
            "type": "response.completed",
            "response": {
                **response,
                "status": "completed",
                "output": [
                    {
                        **reasoning,
                        "status": "completed",
                        "summary": [{"type": "summary_text", "text": "thought"}],
                    }
                ],
            },
        },
    ]
    accumulator = CanonicalStreamAccumulator()
    for value in native:
        for event in decoder.feed(value):
            CanonicalStreamEventSchema.parse(event)
            accumulator.apply(event)
    reasoning_item = accumulator.value().output[0]
    assert reasoning_item["type"] == "reasoning"
    assert reasoning_item["summary"][0]["text"] == "thought"


async def test_public_token_counting_uses_native_counter_or_estimates_without_dispatch() -> None:
    from tokedex.core import (
        Route,
        count_input_tokens,
        create_router,
        estimate_canonical_input_tokens,
        response_continuation_target,
    )
    from tokedex.providers.anthropic import anthropic
    from tokedex.providers.openai import openai

    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(200, json={"input_tokens": 17})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        openai_route = Route(
            provider=openai(api_key="fixture", http_client=client), model="upstream"
        )
        request: Json = {"model": "public", "input": "12345678"}
        estimate = await count_input_tokens(create_router(routes=[openai_route]), request)
        assert estimate["estimated"] is True
        assert estimate["inputTokens"] == estimate_canonical_input_tokens(request)
        assert sent == []
        native_route = Route(
            provider=anthropic(api_key="fixture", http_client=client, max_output_tokens=100),
            model="upstream",
        )
        counted = await count_input_tokens(create_router(routes=[native_route]), request)
        assert counted["inputTokens"] == 17 and counted["estimated"] is False
        assert sent[0].url.path == "/v1/messages/count_tokens"
        import json

        body = json.loads(sent[0].content)
        assert body["model"] == "upstream" and "max_tokens" not in body and "stream" not in body
        target = response_continuation_target(native_route)
        assert target["model"] == "upstream" and target["provider"] == "anthropic"


async def test_public_responses_provider_projects_media_and_refuses_request_shadowing() -> None:
    from tokedex.core import Route, create_router, respond
    from tokedex.providers.openai import openai

    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        import json

        sent.append(json.loads(request.content))
        return httpx2.Response(
            200, json={"id": "native", "model": "upstream", "status": "completed", "output": []}
        )

    media: list[Json] = [
        {
            "type": "input_image",
            "source": {"type": "url", "url": "https://example.invalid/image.png"},
        },
        {
            "type": "input_file",
            "source": {"type": "base64", "mediaType": "application/pdf", "data": "Zml4dHVyZQ=="},
        },
        {
            "type": "input_audio",
            "source": {"type": "base64", "mediaType": "audio/wav", "data": "Zml4dHVyZQ=="},
        },
    ]
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = create_router(
            routes=[
                Route(
                    provider=openai(
                        api_key="fixture-key",
                        http_client=client,
                        input_modalities=["image", "file", "audio"],
                    ),
                    model="upstream",
                )
            ]
        )
        result = await respond(
            router,
            {"model": "public", "input": [{"type": "message", "role": "user", "content": media}]},
        )
        assert len(result.responses) == 1
        assert sent[0]["input"][0]["content"] == [
            {"type": "input_image", "image_url": "https://example.invalid/image.png"},
            {
                "type": "input_file",
                "filename": "file",
                "file_data": "data:application/pdf;base64,Zml4dHVyZQ==",
            },
            {"type": "input_audio", "input_audio": {"data": "Zml4dHVyZQ==", "format": "wav"}},
        ]
        with pytest.raises(Exception):
            await respond(
                router,
                {
                    "model": "public",
                    "input": "hi",
                    "providerOptions": {"other": {"openai": {"model": "shadow"}}},
                },
            )
        assert len(sent) == 1


async def test_public_chat_relocates_tool_media_in_order_and_inlines_text_files() -> None:
    import json

    from tokedex.core.provider import CancelToken, RequestContext
    from tokedex.providers.openai import openai

    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200,
            json={
                "id": "native",
                "choices": [
                    {"message": {"role": "assistant", "content": "ready"}, "finish_reason": "stop"}
                ],
            },
        )

    request = ChatRequest.model_validate(
        {
            "model": "fixture-upstream",
            "messages": [
                {
                    "role": "assistant",
                    "content": "",
                    "toolCalls": [{"id": "call_fixture", "name": "inspect", "arguments": {}}],
                },
                {
                    "role": "tool",
                    "toolCallId": "call_fixture",
                    "content": [
                        {
                            "type": "image",
                            "source": {"type": "url", "url": "https://example.invalid/a.png"},
                        },
                        {"type": "text", "text": "after image"},
                    ],
                },
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "file",
                            "filename": "notes<&>.txt",
                            "source": {
                                "type": "base64",
                                "mediaType": "text/plain;charset=utf-8",
                                "data": "aGVsbG8=",
                            },
                        },
                    ],
                },
            ],
        }
    )
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        result = await openai(
            api_key="fixture", http_client=client, input_modalities=["image", "file"]
        ).chat(request, RequestContext(cancel=CancelToken()))
    assert result.text == "ready"
    messages = sent[0]["messages"]
    assert [message["role"] for message in messages] == ["assistant", "tool", "user"]
    assert (
        messages[1]["content"]
        == "[tool returned 2 content part(s); see the following user message]"
    )
    parts = messages[2]["content"]
    assert parts[:4] == [
        {"type": "text", "text": "Content returned by tool call call_fixture, in order:"},
        {"type": "image_url", "image_url": {"url": "https://example.invalid/a.png"}},
        {"type": "text", "text": "after image"},
        {"type": "text", "text": "End of content returned by tool call call_fixture."},
    ]
    assert "hello" in parts[4]["text"] and "notes&lt;&amp;&gt;.txt" in parts[4]["text"]


async def test_public_responses_controls_use_native_fields_and_refuse_unsupported_controls() -> (
    None
):
    import json

    from tokedex.core import Route, create_router, respond
    from tokedex.core.ir import FidelityError
    from tokedex.providers.openai import openai

    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(200, json={"id": "native", "status": "completed", "output": []})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = create_router(
            routes=[
                Route(
                    provider=openai(api_key="fixture", http_client=client), model="fixture-upstream"
                )
            ]
        )
        await respond(
            router,
            {
                "model": "public",
                "input": "hello",
                "candidateCount": 1,
                "logprobs": {"enabled": True, "topLogprobs": 2},
                "streamOptions": {"includeObfuscation": False},
                "extensions": {RESPONSES: {"native_fixture": {"opaque_key": None}}},
            },
        )
        for controls in ({"seed": 1}, {"extensions": {RESPONSES: {"model": "shadow"}}}):
            with pytest.raises(FidelityError):
                await respond(router, {"model": "public", "input": "hello", **controls})
    assert len(sent) == 1
    assert sent[0]["include"] == ["message.output_text.logprobs"]
    assert sent[0]["top_logprobs"] == 2
    assert sent[0]["stream_options"] == {"include_obfuscation": False}
    assert sent[0]["native_fixture"] == {"opaque_key": None}
    assert not {"logprobs", "candidateCount", "streamOptions"}.intersection(sent[0])


def test_usage_counters_never_reuse_a_previous_response() -> None:
    # Only the installed semantics are shared. The provider counts and the
    # caller's copy of the catalogue must never modify later replies.
    facts = load_provider_facts()
    facts["protocolProfiles"][CHAT]["usage"]["inputTokens"] = "invalid"
    for n in (3, 7, 0):
        raw = {
            "id": "native",
            "model": "upstream",
            "choices": [
                {"message": {"role": "assistant", "content": "ready"}, "finish_reason": "stop"}
            ],
            "usage": {"prompt_tokens": n, "completion_tokens": 1, "total_tokens": n + 1},
        }
        response = decode_response(raw, CHAT, "fixture", "public")
        assert response.usage == {"inputTokens": n, "outputTokens": 1, "totalTokens": n + 1}


def test_chat_native_optional_nulls_and_reviewed_prediction_semantics(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import tokedex.codecs.canonical as codec

    facts = load_provider_facts()
    facts["openAiCompatibleHosts"] = [
        {"providerId": "fixture", "predictionTokensNotPredictedOutputs": True}
    ]
    monkeypatch.setattr(codec, "_usage_facts", lambda: facts)
    raw: Json = {
        "id": "native",
        "model": "upstream",
        "choices": [
            {
                "message": {"role": "assistant", "content": "ready", "tool_calls": None},
                "finish_reason": "stop",
            }
        ],
        "usage": {
            "prompt_tokens": 1,
            "completion_tokens": 1,
            "total_tokens": 2,
            "completion_tokens_details": {
                "accepted_prediction_tokens": 9,
                "rejected_prediction_tokens": 9,
            },
        },
    }
    response = decode_response(raw, CHAT, "fixture", "public")
    assert response.usage == {"inputTokens": 1, "outputTokens": 1, "totalTokens": 2}
    facts["openAiCompatibleHosts"] = []
    with pytest.raises(CanonicalValidationError):
        decode_response(raw, CHAT, "fixture", "public")
    stream = NativeStream(CHAT, "fixture", "upstream")
    events = stream.feed(
        {"id": "native", "choices": [{"delta": {"content": "ready", "tool_calls": None}}]}
    )
    events += stream.feed({"id": "native", "choices": [{"delta": None, "finish_reason": "stop"}]})
    events += stream.finish()
    assert events[-1]["type"] == "response.completed"


def test_provider_response_preserves_usage_details_metadata_and_absent_fields() -> None:
    google = decode_response(
        {
            "responseId": "native",
            "modelVersion": "upstream",
            "candidates": [
                {
                    "content": {"parts": [{"text": "ready"}]},
                    "finishReason": "STOP",
                    "citationMetadata": {"citations": []},
                }
            ],
            "usageMetadata": {
                "promptTokenCount": 3,
                "toolUsePromptTokenCount": 1,
                "candidatesTokenCount": 2,
                "thoughtsTokenCount": 4,
                "totalTokenCount": 10,
            },
        },
        GOOGLE,
        "fixture",
        "public",
    )
    data = google.model_dump(by_alias=True, exclude_unset=True)
    assert data["model"] == "upstream" and "completedAt" in data
    assert "error" not in data and "incompleteDetails" not in data
    assert data["extensions"]["google.gemini"]["citationMetadata"] == {"citations": []}
    assert data["usage"] == {
        "inputTokens": 4,
        "outputTokens": 6,
        "totalTokens": 10,
        "inputTokensDetails": {"toolUseTokens": 1},
        "outputTokensDetails": {"reasoningTokens": 4, "answerTokens": 2},
    }
    anthropic = decode_response(
        {
            "id": "native",
            "model": "upstream",
            "content": [{"type": "text", "text": "ready"}],
            "stop_reason": "end_turn",
            "usage": {
                "input_tokens": 2,
                "cache_read_input_tokens": 3,
                "cache_creation_input_tokens": 4,
                "output_tokens": 1,
            },
        },
        MESSAGES,
        "fixture",
        "public",
    )
    assert anthropic.usage is not None and anthropic.usage["inputTokens"] == 9
    assert to_chat(anthropic).usage.cache_creation_input_tokens == 4
    responses = decode_response(
        {
            "id": "native",
            "model": "upstream",
            "status": "completed",
            "output": [
                {
                    "id": "rs_native",
                    "type": "reasoning",
                    "summary": [],
                    "encrypted_content": "opaque",
                }
            ],
            "usage": None,
        },
        RESPONSES,
        "fixture",
        "public",
    )
    reasoning = responses.output[0]
    assert reasoning["type"] == "reasoning"
    assert reasoning.get("encryptedContent") == "opaque"
    assert "providerState" not in responses.output[0]
    assert "usage" not in responses.model_dump(by_alias=True, exclude_unset=True)


@pytest.mark.parametrize(
    "part", [{"content": "ready"}, {"reasoning_content": "thought"}, {"refusal": "declined"}]
)
def test_native_stream_lifecycle_accumulates_text_reasoning_and_refusals(part: Json) -> None:
    decoder = NativeStream(CHAT, "fixture", "upstream")
    events = decoder.feed(
        {
            "id": "native",
            "model": "upstream",
            "choices": [{"index": 0, "delta": part, "finish_reason": None}],
        }
    )
    events += decoder.feed(
        {
            "id": "native",
            "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
        }
    )
    events += decoder.finish()
    accumulator = CanonicalStreamAccumulator()
    for event in events:
        CanonicalStreamEventSchema.parse(event)
        accumulator.apply(event)
    final = accumulator.value()
    assert decoder.response is not None
    assert final.output == decoder.response.output
    assert final.usage == decoder.response.usage
    assert any(event["type"] == "response.content_part.done" for event in events)
    assert events[-1]["type"] == "response.completed"


@pytest.mark.parametrize(
    ("provider", "state", "thinking"),
    [
        # Anthropic opens a thinking block with an empty signature, MiniMax with none.
        ("fixture", "anthropic.thinking", {"type": "thinking", "thinking": "", "signature": ""}),
        ("minimax", "minimax.thinking", {"type": "thinking", "thinking": ""}),
    ],
)
def test_messages_stream_projects_each_block_event_and_closes_blocks_at_their_stop(
    provider: str, state: str, thinking: Json
) -> None:
    decoder = NativeStream(MESSAGES, provider, "upstream")
    native: list[Json] = [
        {
            "type": "message_start",
            "message": {
                "id": "msg_fixture",
                "type": "message",
                "role": "assistant",
                "model": "upstream",
                "content": [],
                "stop_reason": None,
                "usage": {"input_tokens": 3, "output_tokens": 1},
            },
        },
        {"type": "content_block_start", "index": 0, "content_block": thinking},
        {
            "type": "content_block_delta",
            "index": 0,
            "delta": {"type": "thinking_delta", "thinking": ""},
        },
        {
            "type": "content_block_delta",
            "index": 0,
            "delta": {"type": "signature_delta", "signature": "fixture-signature"},
        },
        {"type": "content_block_stop", "index": 0},
        {
            "type": "content_block_start",
            "index": 1,
            "content_block": {"type": "tool_use", "id": "toolu_fixture", "name": "fixture_tool"},
        },
        {
            "type": "content_block_delta",
            "index": 1,
            "delta": {"type": "input_json_delta", "partial_json": ""},
        },
        {
            "type": "content_block_delta",
            "index": 1,
            "delta": {"type": "input_json_delta", "partial_json": '{"key":"value"}'},
        },
        {"type": "content_block_stop", "index": 1},
        {"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {}},
        {"type": "message_stop"},
    ]
    events = [event for value in native for event in decoder.feed(value)]
    events += decoder.finish()
    # Every native delta is one canonical delta, empty ones included, and each block's
    # item closes at its own stop, its signature first as replay state.
    assert [(event["type"], event.get("outputIndex"), event.get("delta")) for event in events] == [
        ("response.created", None, None),
        ("response.output_item.added", 0, None),
        ("response.content_part.added", 0, None),
        ("response.reasoning_text.delta", 0, ""),
        ("response.provider_replay_state.added", 0, None),
        ("response.content_part.done", 0, None),
        ("response.output_item.done", 0, None),
        ("response.output_item.added", 1, None),
        ("response.function_call_arguments.delta", 1, ""),
        ("response.function_call_arguments.delta", 1, '{"key":"value"}'),
        ("response.function_call_arguments.done", 1, None),
        ("response.output_item.done", 1, None),
        ("response.completed", None, None),
    ]
    assert "providerState" not in events[1]["item"]
    assert events[4]["state"] == {"type": state, "signature": "fixture-signature"}
    accumulator = CanonicalStreamAccumulator()
    for event in events:
        accumulator.apply(event)
    assert decoder.response is not None
    assert accumulator.value().output == decoder.response.output


@pytest.mark.parametrize("dialect", [CHAT, RESPONSES, MESSAGES, GOOGLE])
def test_nullable_control_objects_are_encoded_as_absent_native_controls(dialect: str) -> None:
    request: Json = {
        "model": "fixture",
        "input": "hello",
        "reasoning": None,
        "text": None,
        "streamOptions": None,
        "logprobs": None,
        "tools": None,
    }
    CanonicalResponseRequest.model_validate(request)
    body = encode_request(
        request,
        {
            "providerId": "fixture",
            "upstreamModelId": "fixture",
            "limits": {"maxOutputTokens": 100},
            "operation": {"providerDialectId": dialect},
        },
        load_provider_facts(),
    )
    assert not {
        "reasoning",
        "text",
        "streamOptions",
        "stream_options",
        "logprobs",
        "tools",
    }.intersection(body)


def test_public_encode_meta_retains_optional_projection_hints() -> None:
    from dataclasses import asdict

    from tokedex.core import EncodeMeta

    meta = EncodeMeta(
        id="fixture",
        model="public-alias",
        created=1,
        include_reasoning_signature=False,
        include_reasoning_summary=True,
    )
    assert asdict(meta) == {
        "id": "fixture",
        "model": "public-alias",
        "created": 1,
        "include_reasoning_signature": False,
        "include_reasoning_summary": True,
    }
    assert (
        EncodeMeta(id="fixture", model="public-alias", created=1).include_reasoning_summary is None
    )


# Mistral's Chat Completions sends reasoning as `thinking` chunks in the
# assistant content and refuses fields its schema does not name.
MISTRAL_DEPLOYMENT: Json = {
    "providerId": "mistral",
    "upstreamModelId": "host-model",
    "operation": {"providerDialectId": CHAT},
}
MISTRAL_HOST = chat_wire_host(load_provider_facts(), "mistral")


def _think(*texts: str) -> Json:
    return {"type": "thinking", "thinking": [{"type": "text", "text": text} for text in texts]}


def _text(value: str) -> Json:
    return {"type": "text", "text": value}


def _call(arguments: Any) -> Json:
    return {
        "id": "call_1",
        "type": "function",
        "function": {"name": "lookup", "arguments": arguments},
    }


def _mistral_completion(message: Json, mistral: bool = True, **choice: Any) -> Any:
    raw: Json = {
        "id": "cmpl-1",
        "model": "host-model",
        "choices": [
            {
                "index": 0,
                "message": {"role": "assistant", **message},
                "finish_reason": "stop",
                **choice,
            }
        ],
        "usage": {"prompt_tokens": 2, "completion_tokens": 3, "total_tokens": 5},
    }
    return decode_response(
        raw, CHAT, "mistral", "public", chat_host=MISTRAL_HOST if mistral else None
    )


def _lanes(output: list[Json]) -> list[list[str]]:
    return [
        [item["type"], *(part["text"] for part in item["content"])]
        if item["type"] in {"reasoning", "message"}
        else [item["type"]]
        for item in output
    ]


def _mistral_stream(deltas: list[Json], finish: str = "stop") -> list[Json]:
    stream = NativeStream(CHAT, "mistral", "host-model", chat_host=MISTRAL_HOST)
    events: list[Json] = []
    for index, delta in enumerate(deltas):
        events += stream.feed(
            {
                "id": "cmpl-1",
                "choices": [
                    {
                        "index": 0,
                        "delta": delta,
                        "finish_reason": finish if index == len(deltas) - 1 else None,
                    }
                ],
            }
        )
    return events + stream.finish()


def _mistral_body(request: Json, **options: Any) -> Json:
    return encode_request(
        {"model": "public", "input": "Hi", **request},
        MISTRAL_DEPLOYMENT,
        load_provider_facts(),
        chat_host=MISTRAL_HOST,
        **options,
    )


def test_mistral_stream_splits_reasoning_from_text_across_the_list_to_string_switch() -> None:
    events = _mistral_stream(
        [
            {"role": "assistant", "content": [{**_think("Weigh "), "closed": False}]},
            {"content": [_think("bo", "th.")]},
            {"content": [{"type": "thinking", "thinking": [], "closed": True}, _text("Ans")]},
            {"content": "wer."},
            {"content": ""},
        ]
    )
    trace = [
        f"+{event['item']['type']}"
        if event["type"] == "response.output_item.added"
        else f"r:{event['delta']}"
        if event["type"] == "response.reasoning_text.delta"
        else f"t:{event['delta']}"
        for event in events
        if event["type"]
        in {
            "response.output_item.added",
            "response.reasoning_text.delta",
            "response.output_text.delta",
        }
    ]
    # This stream projects one delta per native chunk, and closes every item at the end.
    assert trace == ["+reasoning", "r:Weigh ", "r:both.", "+message", "t:Ans", "t:wer."]
    assert _lanes(events[-1]["response"]["output"]) == [
        ["reasoning", "Weigh both."],
        ["message", "Answer."],
    ]


@pytest.mark.parametrize(
    ("content", "expected"),
    [
        (None, [["function_call"]]),
        ([], [["function_call"]]),
        ([_think("Need lookup")], [["reasoning", "Need lookup"], ["function_call"]]),
    ],
)
def test_mistral_tool_turn_keeps_its_content_and_reads_object_arguments_as_json(
    content: Any, expected: list[list[str]]
) -> None:
    for message in ({"content": content}, {} if content is None else {"content": content}):
        response = _mistral_completion(
            {**message, "tool_calls": [_call({"key": "value", "n": 2})]}, finish_reason="tool_calls"
        )
        assert _lanes(response.output) == expected
        assert response.output[-1]["arguments"] == '{"key":"value","n":2}'
    as_string = _mistral_completion({"content": None, "tool_calls": [_call('{"key":"value"}')]})
    assert as_string.output[0]["arguments"] == '{"key":"value"}'
    completed = _mistral_stream(
        [
            {"role": "assistant", "content": [_think("Need lookup")]},
            {"content": None, "tool_calls": [{"index": 0, **_call({"key": "value"})}]},
        ]
    )[-1]
    assert [
        item["arguments"] if item["type"] == "function_call" else item["type"]
        for item in completed["response"]["output"]
    ] == ["reasoning", '{"key":"value"}']


@pytest.mark.parametrize(
    ("content", "pattern"),
    [
        ([{"type": "image_url", "image_url": "https://example.test/a.png"}], r'chunk "image_url"'),
        ([{"type": "future_chunk", "text": "lost"}], r'chunk "future_chunk"'),
        ([{"text": "untyped"}], r"content chunk undefined"),
        (["bare string"], r"expected object"),
        ([{"type": "text"}], r"\.text: expected string"),
        ([{"type": "text", "text": 7}], r"\.text: expected string"),
        ([{"type": "thinking", "thinking": "flat"}], r"\.thinking: expected a chunk list"),
        ([{"type": "thinking"}], r"\.thinking: expected a chunk list"),
        (
            [{"type": "thinking", "thinking": list[Any](), "closed": "yes"}],
            r"\.closed: expected a boolean",
        ),
        (
            [
                _think("ok"),
                {"type": "thinking", "thinking": [{"type": "reference", "reference_ids": [1]}]},
            ],
            r"\[1\]\.thinking\[0\]\.type: a reference chunk comes from a Mistral built-in tool",
        ),
        (
            [{"type": "thinking", "thinking": [{"type": "tool_reference", "tool": "web_search"}]}],
            r"a tool_reference chunk comes from a Mistral built-in tool",
        ),
        (
            [{"type": "thinking", "thinking": [{"type": "image_url"}]}],
            r'unsupported Mistral thinking chunk "image_url"',
        ),
        (
            [{**_think("t"), "signature": "sig-abc"}, _text("a")],
            r"\[0\]\.signature: a signed Mistral thinking chunk cannot be replayed",
        ),
    ],
)
def test_mistral_refuses_unknown_malformed_built_in_tool_and_signed_chunks(
    content: list[Any], pattern: str
) -> None:
    with pytest.raises(ValueError, match=pattern):
        _mistral_completion({"content": content})
    with pytest.raises(ValueError, match=pattern):
        _mistral_stream([{"content": content}])


@pytest.mark.parametrize(
    ("chunk", "path"),
    [
        ({"type": "text", "text": "ok", "extra": True}, "extra"),
        ({"type": "thinking", "thinking": list[Any](), "extra": 1}, "extra"),
        (
            {"type": "thinking", "thinking": [{"type": "text", "text": "a", "extra": 1}]},
            "thinking[*].extra",
        ),
    ],
)
def test_mistral_notes_a_chunk_member_nobody_has_named(chunk: Json, path: str) -> None:
    buffered = _mistral_completion({"content": [chunk]}).extensions
    streamed = _mistral_stream([{"content": [chunk]}])[-1]["response"]["extensions"]
    for extensions in (buffered, streamed):
        assert extensions is not None
        assert extensions["tokedex.answer"] == {
            "unknown_members": [f"$.choices[*].message.content[*].{path}"]
        }


def _open(*texts: str) -> Json:
    return {**_think(*texts), "closed": False}


_CLOSING: Json = {"type": "thinking", "thinking": [], "closed": True}


def _statuses(output: list[Json]) -> list[tuple[str, str]]:
    return [(item["type"], item["status"]) for item in output]


def test_mistral_stream_closes_open_thinking_at_the_switch_and_leaves_it_open_at_the_end() -> None:
    switched = _mistral_stream(
        [
            {"content": [_open("a")]},
            {"content": [_open("b")]},
            {"content": [_CLOSING, _text("c")]},
            {"content": "d"},
        ]
    )[-1]
    assert _statuses(switched["response"]["output"]) == [
        ("reasoning", "completed"),
        ("message", "completed"),
    ]
    ended = _mistral_stream([{"content": [_open("a")]}, {"content": [_open("b")]}])
    assert _statuses(ended[-1]["response"]["output"]) == [("reasoning", "incomplete")]
    assert [
        event["item"]["status"] for event in ended if event["type"] == "response.output_item.done"
    ] == ["incomplete"]


def test_mistral_replays_no_thinking_chunk_for_empty_reasoning() -> None:
    messages = _mistral_body(
        {
            "input": [
                {"type": "message", "role": "user", "content": "Hi"},
                {
                    "type": "reasoning",
                    "assistantMessageId": "a1",
                    "content": [{"type": "reasoning_text", "text": " \n"}],
                    "summary": [],
                },
                {
                    "type": "message",
                    "role": "assistant",
                    "assistantMessageId": "a1",
                    "content": [{"type": "output_text", "text": "Hello.", "annotations": []}],
                },
                {"type": "reasoning", "assistantMessageId": "a2", "content": [], "summary": []},
                {
                    "type": "function_call",
                    "assistantMessageId": "a2",
                    "callId": "call_1",
                    "callIdSource": "provider",
                    "name": "lookup",
                    "arguments": "{}",
                },
            ]
        }
    )["messages"]
    assert messages == [
        {"role": "user", "content": "Hi"},
        {"role": "assistant", "content": "Hello."},
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {
                    "id": "call_1",
                    "type": "function",
                    "function": {"name": "lookup", "arguments": "{}"},
                }
            ],
        },
    ]


def test_mistral_reads_a_null_or_empty_signature_as_none() -> None:
    for signature in (None, ""):
        content = [{**_think("t"), "signature": signature, "closed": True}, _text("a")]
        assert _lanes(_mistral_completion({"content": content}).output) == [
            ["reasoning", "t"],
            ["message", "a"],
        ]


def test_mistral_refuses_logprobs_and_refusal_beside_a_chunk_list() -> None:
    logprobs = {"content": [{"token": "a", "logprob": -0.1, "bytes": [97]}]}
    with pytest.raises(ValueError, match="logprobs beside Mistral content chunks"):
        _mistral_completion({"content": [_think("t"), _text("a")]}, logprobs=logprobs)
    with pytest.raises(ValueError, match="Mistral content chunks carry no refusal"):
        _mistral_completion({"content": [_text("a")], "refusal": "no"})
    with pytest.raises(
        ValueError, match=r"delta\.refusal: Mistral content chunks carry no refusal"
    ):
        _mistral_stream([{"content": [_think("t"), _text("a")], "refusal": "no"}])
    for deltas in (
        [{"content": [_think("t"), _text("a")]}, {"refusal": "no"}],
        [{"refusal": "no"}, {"content": [_think("t"), _text("a")]}],
    ):
        with pytest.raises(
            ValueError, match=r"delta\.refusal: Mistral content chunks carry no refusal"
        ):
            _mistral_stream(deltas)
    assert _mistral_stream([{"refusal": "no"}, {"content": "a"}])[-1]["type"] == (
        "response.completed"
    )
    completed = _mistral_stream([{"content": [_think("t"), _text("a")], "refusal": None}])[-1]
    assert completed["type"] == "response.completed"
    assert len(_mistral_completion({"content": "a"}, logprobs=logprobs).output) == 1


@pytest.mark.parametrize("arguments", [["a"], 3, True, None])
def test_mistral_refuses_arguments_that_are_neither_string_nor_object(arguments: Any) -> None:
    with pytest.raises(ValueError, match=r"function\.arguments: expected a string or an object"):
        _mistral_completion({"content": None, "tool_calls": [_call(arguments)]})
    with pytest.raises(ValueError, match=r"function\.arguments: expected a string or an object"):
        _mistral_stream([{"content": None, "tool_calls": [{"index": 0, **_call(arguments)}]}])


def test_mistral_keeps_list_content_unread_on_other_hosts() -> None:
    # Only a client on Mistral's reviewed host sets the flag; a provider merely
    # named mistral reads and writes the generic wire.
    response = _mistral_completion(
        {"content": None, "tool_calls": [_call('{"key":"value"}')]}, False
    )
    assert response.output[0]["arguments"] == '{"key":"value"}'
    with pytest.raises((TypeError, ValueError)):
        _mistral_completion({"content": [_think("t"), _text("a")]}, False)
    for provider in ("siliconflow", "mistral"):
        body = encode_request(
            {"model": "public", "instructions": "Be brief.", "input": "Hi", "seed": 7},
            {**MISTRAL_DEPLOYMENT, "providerId": provider},
            load_provider_facts(),
            stream=True,
        )
        assert body["messages"][0]["role"] == "developer"
        assert body["seed"] == 7
        assert body["stream_options"] == {"include_usage": True}


def test_mistral_replays_reasoning_as_a_thinking_chunk_ahead_of_the_text() -> None:
    messages = _mistral_body(
        {
            "input": [
                {"type": "message", "role": "user", "content": "Look up the value"},
                {
                    "type": "reasoning",
                    "assistantMessageId": "a1",
                    "content": [
                        {"type": "reasoning_text", "text": "Need "},
                        {"type": "reasoning_text", "text": "lookup"},
                    ],
                    "summary": [],
                },
                {
                    "type": "function_call",
                    "assistantMessageId": "a1",
                    "callId": "call_1",
                    "callIdSource": "provider",
                    "name": "lookup",
                    "arguments": '{"key":"value"}',
                },
                {"type": "function_call_output", "callId": "call_1", "output": "found"},
                {
                    "type": "reasoning",
                    "assistantMessageId": "a2",
                    "content": [{"type": "reasoning_text", "text": "Got it"}],
                    "summary": [],
                },
                {
                    "type": "message",
                    "role": "assistant",
                    "assistantMessageId": "a2",
                    "content": [
                        {"type": "output_text", "text": "It is ", "annotations": []},
                        {"type": "output_text", "text": "found.", "annotations": []},
                    ],
                },
                {
                    "type": "message",
                    "role": "assistant",
                    "assistantMessageId": "a3",
                    "content": [{"type": "output_text", "text": "Plain turn.", "annotations": []}],
                },
                {"type": "message", "role": "user", "content": "Again"},
            ]
        }
    )["messages"]
    assert messages == [
        {"role": "user", "content": "Look up the value"},
        {
            "role": "assistant",
            "content": [
                {"type": "thinking", "thinking": [{"type": "text", "text": "Need lookup"}]}
            ],
            "tool_calls": [
                {
                    "id": "call_1",
                    "type": "function",
                    "function": {"name": "lookup", "arguments": '{"key":"value"}'},
                }
            ],
        },
        {"role": "tool", "tool_call_id": "call_1", "content": "found"},
        {
            "role": "assistant",
            "content": [
                {"type": "thinking", "thinking": [{"type": "text", "text": "Got it"}]},
                {"type": "text", "text": "It is found."},
            ],
        },
        {"role": "assistant", "content": "Plain turn."},
        {"role": "user", "content": "Again"},
    ]
    assert "reasoning" not in json.dumps(messages)


@pytest.mark.parametrize(
    ("request_fields", "issue"),
    [
        ({"user": "end-user-1"}, ("$.user", "end-user identifier")),
        ({"logitBias": {"42": 5}}, ("$.logitBias", "logit bias")),
        (
            {"providerOptions": {"other": {"openai": {"safe_prompt": True, "store_hint": 1}}}},
            ("$.providerOptions.other.openai.store_hint", "request field store_hint"),
        ),
        (
            {
                "input": [
                    {
                        "type": "message",
                        "role": "assistant",
                        "assistantMessageId": "a1",
                        "content": [{"type": "refusal", "refusal": "No."}],
                    }
                ]
            },
            ("$.input[0].content", "assistant refusal"),
        ),
        (
            {
                "input": [
                    {
                        "type": "function_call",
                        "assistantMessageId": "a1",
                        "callId": "call_1",
                        "callIdSource": "provider",
                        "name": "lookup",
                        "arguments": "{}",
                        "providerState": [
                            {
                                "type": "google.thought_signature",
                                "signature": "c2ln",
                                "encoding": "base64",
                            }
                        ],
                    }
                ]
            },
            ("$.input[0]", "function call metadata/replay state"),
        ),
    ],
)
def test_mistral_refuses_what_its_request_schema_has_no_field_for(
    request_fields: Json, issue: tuple[str, str]
) -> None:
    with pytest.raises(FidelityError) as raised:
        _mistral_body(request_fields)
    assert [(found.path, found.feature) for found in raised.value.issues] == [issue]


def test_mistral_refuses_inline_pdfs_and_sends_its_own_fields() -> None:
    pdf: Json = {
        "type": "input_file",
        "filename": "a.pdf",
        "source": {"type": "base64", "mediaType": "application/pdf", "data": "JVBERi0="},
    }
    with pytest.raises(FidelityError, match="inline PDF"):
        _mistral_body({"input": [{"type": "message", "role": "user", "content": [pdf]}]})
    body = _mistral_body({"providerOptions": {"other": {"openai": {"safe_prompt": True}}}})
    assert body["safe_prompt"] is True
    with pytest.raises(FidelityError, match="request field verbosity"):
        _mistral_body({"providerOptions": {"openai": {"verbosity": "low"}}})


def _host_behaviours(host: Json) -> Json:
    """Each Mistral behaviour on a host row, or the refusal it raises."""

    def outcome(run: Any) -> Any:
        try:
            return run()
        except (FidelityError, TypeError, ValueError) as error:
            return f"refused: {type(error).__name__}"

    def body(request: Json, stream: bool = False) -> Json:
        return encode_request(
            {"model": "public", "input": "Hi", **request},
            {**MISTRAL_DEPLOYMENT, "providerId": "fixture-host"},
            load_provider_facts(),
            stream=stream,
            chat_host=host,
        )

    def decoded(message: Json, finish: str = "stop") -> Any:
        raw: Json = {
            "id": "cmpl-1",
            "choices": [
                {
                    "index": 0,
                    "message": {"role": "assistant", **message},
                    "finish_reason": finish,
                }
            ],
        }
        return decode_response(raw, CHAT, "fixture-host", "public", chat_host=host)

    def streamed(delta: Json, finish: str = "stop") -> Json:
        stream = NativeStream(CHAT, "fixture-host", "public", chat_host=host)
        chunk: Json = {
            "id": "cmpl-1",
            "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
        }
        return [*stream.feed(chunk), *stream.finish()][-1]["response"]

    call: Json = {"content": None, "tool_calls": [_call({"key": "value"})]}
    streamed_call: Json = {"content": None, "tool_calls": [{"index": 0, **_call({"key": "value"})}]}
    replay: list[Json] = [
        {"type": "message", "role": "user", "content": "Hi"},
        {
            "type": "reasoning",
            "assistantMessageId": "a1",
            "content": [{"type": "reasoning_text", "text": "thought"}],
            "summary": [],
        },
        {"type": "message", "role": "assistant", "assistantMessageId": "a1", "content": "answer"},
    ]

    def refusal_reasons(request: Json | None = None) -> Any:
        try:
            body(request or {"user": "end-user-1"})
        except FidelityError as error:
            return [issue.reason for issue in error.issues]
        return []

    def message(*parts: Json) -> Json:
        return {"input": [{"type": "message", "role": "user", "content": list(parts)}]}

    return {
        "reasoningReplayField": outcome(lambda: body({"input": replay})["messages"][1]),
        "instructionsRole": outcome(
            lambda: body({"instructions": "Be brief."})["messages"][0]["role"]
        ),
        "seedField": outcome(lambda: [key for key in body({"seed": 7}) if key.endswith("seed")]),
        "omitStreamOptions": outcome(
            lambda: body({"streamOptions": {"includeUsage": True}}, stream=True).get(
                "stream_options"
            )
        ),
        "stringMessageContent": [
            outcome(
                lambda: body(
                    message(
                        {"type": "input_text", "text": "a"}, {"type": "input_text", "text": "b"}
                    )
                )["messages"][0]["content"]
            ),
            refusal_reasons(
                message(
                    {
                        "type": "input_image",
                        "source": {"type": "url", "url": "https://host.test/a.png"},
                    }
                )
            ),
        ],
        # The decode capabilities are probed buffered and streamed: [buffered, streamed].
        "thinkingChunks": [
            outcome(
                lambda: [
                    item["type"] for item in decoded({"content": [_think("t"), _text("a")]}).output
                ]
            ),
            outcome(
                lambda: [
                    item["type"]
                    for item in streamed({"content": [_think("t"), _text("a")]})["output"]
                ]
            ),
        ],
        "nativeFinishReasons": [
            outcome(lambda: decoded({"content": "cut"}, "model_length").termination),
            outcome(lambda: streamed({"content": "cut"}, "model_length")["termination"]),
        ],
        "objectCallArguments": [
            outcome(lambda: [item.get("arguments") for item in decoded(call, "tool_calls").output]),
            outcome(
                lambda: [
                    item.get("arguments")
                    for item in streamed(streamed_call, "tool_calls")["output"]
                ]
            ),
        ],
        "requestFields": outcome(refusal_reasons),
        "kimiToolCallIds": outcome(lambda: _sent_call_ids(body({"input": _KIMI_CODE_HISTORY}))),
    }


# Kimi Code sends the model's own `functions.Write:0` back as `functions_Write_0`.
_KIMI_CODE_HISTORY: list[Json] = [
    {"type": "message", "role": "user", "content": "Write it, then run it."},
    {
        "type": "function_call",
        "assistantMessageId": "a1",
        "callId": "functions_Write_0",
        "callIdSource": "provider",
        "name": "Write",
        "arguments": "{}",
    },
    {
        "type": "function_call",
        "assistantMessageId": "a1",
        "callId": "functions_Bash_1",
        "callIdSource": "provider",
        "name": "Bash",
        "arguments": "{}",
    },
    {"type": "function_call_output", "callId": "functions_Bash_1", "output": "ran"},
    {"type": "function_call_output", "callId": "functions_Write_0", "output": "written"},
    {"type": "function_call_output", "callId": "toolu_unmatched", "output": "late"},
]


def _sent_call_ids(body: Json) -> list[str]:
    ids: list[str] = []
    for message in body["messages"]:
        if message["role"] == "tool":
            ids.append(f"tool {message['tool_call_id']}")
        ids.extend(f"call {call['id']}" for call in message.get("tool_calls", []))
    return ids


# Each capability is a row field of its own: alone, it takes effect and every
# other behaviour stays as on a host without it.
@pytest.mark.parametrize(
    ("capability", "value", "expected"),
    [
        (
            "reasoningReplayField",
            "thinking-chunk",
            {"role": "assistant", "content": [_think("thought"), _text("answer")]},
        ),
        ("instructionsRole", "system", "system"),
        ("seedField", "random_seed", ["random_seed"]),
        ("omitStreamOptions", True, None),
        (
            "stringMessageContent",
            True,
            ["ab", ["this host takes message content as a string only"]],
        ),
        ("thinkingChunks", True, [["reasoning", "message"]] * 2),
        (
            "nativeFinishReasons",
            {"model_length": "length"},
            [{"reason": "length", "nativeReason": "model_length"}] * 2,
        ),
        ("objectCallArguments", True, [['{"key":"value"}']] * 2),
        (
            "requestFields",
            ["model", "messages", "stream", "stream_options", "seed"],
            ["Fixture Host's Chat Completions has no field for this and refuses unknown ones"],
        ),
        (
            "kimiToolCallIds",
            True,
            [
                "call functions.Write:0",
                "call functions.Bash:1",
                "tool functions.Bash:1",
                "tool functions.Write:0",
                "tool toolu_unmatched",
            ],
        ),
    ],
)
def test_each_capability_applies_alone_on_a_synthetic_host(
    capability: str, value: Any, expected: Any
) -> None:
    plain: Json = {"providerId": "fixture-host", "displayName": "Fixture Host"}
    generic = _host_behaviours(plain)
    assert list(generic) == [
        "reasoningReplayField",
        "instructionsRole",
        "seedField",
        "omitStreamOptions",
        "stringMessageContent",
        "thinkingChunks",
        "nativeFinishReasons",
        "objectCallArguments",
        "requestFields",
        "kimiToolCallIds",
    ]
    assert generic[capability] != expected
    if capability in {"thinkingChunks", "nativeFinishReasons", "objectCallArguments"}:
        assert all(left != right for left, right in zip(generic[capability], expected, strict=True))
    assert _host_behaviours({**plain, capability: value}) == {**generic, capability: expected}


def test_kimi_tool_call_ids_follow_the_deployment_binding() -> None:
    def sent(bindings: list[Json]) -> list[str]:
        deployment: Json = {
            "providerId": "coreweave",
            "upstreamModelId": "invented",
            "operation": {"providerDialectId": CHAT, "effectiveBehaviorBindings": bindings},
        }
        body = encode_request(
            {"model": "public", "input": _KIMI_CODE_HISTORY}, deployment, load_provider_facts()
        )
        return _sent_call_ids(body)

    bound: list[Json] = [
        {"behaviorContractId": "behavior.chat.kimi-tool-call-ids.v1", "parameterBindings": []}
    ]
    assert sent(bound)[:2] == ["call functions.Write:0", "call functions.Bash:1"]
    assert sent([])[:2] == ["call functions_Write_0", "call functions_Bash_1"]


def test_tool_call_format_instruction_follows_the_deployment_binding() -> None:
    def system(bindings: list[Json]) -> str:
        deployment: Json = {
            "providerId": "parasail",
            "upstreamModelId": "invented",
            "operation": {"providerDialectId": CHAT, "effectiveBehaviorBindings": bindings},
        }
        request: Json = {
            "model": "public",
            "instructions": "Be brief.",
            "input": [{"type": "message", "role": "user", "content": "Write it"}],
            "tools": [{"type": "function", "name": "Write", "parameters": {"type": "object"}}],
        }
        return encode_request(request, deployment, load_provider_facts())["messages"][0]["content"]

    bound: list[Json] = [
        {
            "behaviorContractId": "behavior.chat.tool-call-format-instruction.v1",
            "parameterBindings": [],
        }
    ]
    assert system(bound).startswith("Be brief.\n\nTo call a function, ")
    assert "Markdown code fences" not in system(bound)
    unfenced: Json = {
        "behaviorContractId": "behavior.chat.unfenced-tool-calls.v1",
        "parameterBindings": [],
    }
    assert "Markdown code fences" in system([*bound, unfenced])
    assert system([]) == "Be brief."


def _bound_deployment(contract: str | None) -> Json:
    bindings: list[Json] = (
        [] if contract is None else [{"behaviorContractId": contract, "parameterBindings": []}]
    )
    return {
        "providerId": "coreweave",
        "upstreamModelId": "invented",
        "operation": {"providerDialectId": CHAT, "effectiveBehaviorBindings": bindings},
    }


def test_tool_only_assistant_content_follows_the_deployment_binding() -> None:
    call: Json = {
        "type": "function_call",
        "assistantMessageId": "reply",
        "callId": "one",
        "callIdSource": "provider",
        "name": "lookup",
        "arguments": "{}",
    }
    request: Json = {"model": "public", "input": [call]}

    def assistant(contract: str | None) -> Json:
        return encode_request(request, _bound_deployment(contract), load_provider_facts())[
            "messages"
        ][0]

    ordinary = assistant(None)
    assert ordinary["content"] is None
    bound = "behavior.chat.tool-message-text.v1"
    assert assistant(bound) == {**ordinary, "content": ""}
    request["input"].insert(
        0,
        {
            "type": "message",
            "role": "assistant",
            "assistantMessageId": "reply",
            "content": [{"type": "output_text", "text": "Looking.", "annotations": []}],
        },
    )
    assert assistant(bound)["content"] == "Looking."


def test_multipart_tool_prompt_follows_the_deployment_binding() -> None:
    deployment = _bound_deployment("behavior.chat.tool-message-text.v1")
    parts = [{"type": "input_text", "text": word} for word in ("First.", "Second.")]
    request: Json = {
        "model": "public",
        "input": [{"type": "message", "role": "user", "content": parts}],
    }
    wire = [{"type": "text", "text": word} for word in ("First.", "Second.")]
    assert (
        encode_request(request, deployment, load_provider_facts())["messages"][0]["content"] == wire
    )
    request["tools"] = [{"type": "function", "name": "lookup", "parameters": {"type": "object"}}]
    assert (
        encode_request(request, deployment, load_provider_facts())["messages"][0]["content"]
        == "First.\n\nSecond."
    )


def test_the_json_tool_call_format_follows_the_deployment_binding() -> None:
    contract = "behavior.chat.json-tool-call-format-instruction.v1"
    sentence = (
        'To call a function, respond with only the function call in the format {"name": function '
        'name, "parameters": dictionary of argument name and its value} and no other text. After '
        "you get the results, call more functions or answer the user."
    )

    def sent(content: Any, bound: str | None = contract, **overrides: Any) -> list[Any]:
        request: Json = {
            "model": "public",
            "instructions": "Be brief.",
            "input": [
                {"type": "message", "role": "user", "content": content},
                {"type": "message", "role": "user", "content": "Now"},
            ],
            "tools": [{"type": "function", "name": "Write", "parameters": {"type": "object"}}],
            **overrides,
        }
        body = encode_request(request, _bound_deployment(bound), load_provider_facts())
        return [message["content"] for message in body["messages"]]

    unchanged = ["Be brief.", "Write it", "Now"]
    assert sent("Write it") == ["Be brief.", f"{sentence}\n\nWrite it", "Now"]
    text: Json = {"type": "text", "text": "Write it"}
    assert sent([{"type": "input_text", "text": "Write it"}])[1] == [
        {"type": "text", "text": sentence},
        text,
    ]
    assert sent("Write it", tools=[]) == unchanged
    assert sent("Write it", toolChoice="none") == unchanged
    assert sent("Write it", bound=None) == unchanged


def test_one_leading_system_message_follows_the_deployment_binding() -> None:
    def sent(contract: str | None) -> list[tuple[str, str]]:
        request: Json = {
            "model": "public",
            "instructions": "Be brief.",
            "input": [
                {"type": "message", "role": "user", "content": "Hi"},
                {"type": "message", "role": "system", "content": "Use the tools."},
            ],
        }
        body = encode_request(
            request, _bound_deployment(contract), load_provider_facts(), fidelity="best_effort"
        )
        return [(message["role"], message["content"]) for message in body["messages"]]

    assert sent("behavior.chat.leading-system-message.v1") == [
        ("system", "Be brief."),
        ("user", "Hi\n\nUse the tools."),
    ]
    assert sent(None) == [
        ("developer", "Be brief."),
        ("user", "Hi"),
        ("system", "Use the tools."),
    ]


def test_single_call_turns_follow_the_deployment_binding() -> None:
    def call(call_id: str) -> Json:
        return {
            "type": "function_call",
            "assistantMessageId": "a1",
            "callId": call_id,
            "callIdSource": "provider",
            "name": "lookup",
            "arguments": "{}",
        }

    def output(call_id: str) -> Json:
        return {"type": "function_call_output", "callId": call_id, "output": call_id}

    def sent(bindings: list[Json]) -> list[Json]:
        deployment: Json = {
            "providerId": "coreweave",
            "upstreamModelId": "invented",
            "operation": {"providerDialectId": CHAT, "effectiveBehaviorBindings": bindings},
        }
        looking: Json = {"type": "output_text", "text": "Looking.", "annotations": []}
        request: Json = {
            "model": "public",
            "input": [
                {"type": "message", "role": "user", "content": "Hi"},
                {
                    "type": "message",
                    "role": "assistant",
                    "assistantMessageId": "a1",
                    "content": [looking],
                },
                call("one"),
                call("two"),
                output("two"),
                output("one"),
                {"type": "message", "role": "user", "content": "Thanks"},
            ],
        }
        return encode_request(request, deployment, load_provider_facts())["messages"]

    def wire_call(call_id: str) -> Json:
        return {
            "id": call_id,
            "type": "function",
            "function": {"name": "lookup", "arguments": "{}"},
        }

    def result(call_id: str) -> Json:
        return {"role": "tool", "tool_call_id": call_id, "content": call_id}

    hi: Json = {"role": "user", "content": "Hi"}
    thanks: Json = {"role": "user", "content": "Thanks"}
    one, two = wire_call("one"), wire_call("two")
    bound: list[Json] = [
        {"behaviorContractId": "behavior.chat.single-call-turns.v1", "parameterBindings": []}
    ]
    assert sent(bound) == [
        hi,
        {"role": "assistant", "content": "Looking.", "tool_calls": [one]},
        result("one"),
        {"role": "assistant", "content": None, "tool_calls": [two]},
        result("two"),
        thanks,
    ]
    assert sent([]) == [
        hi,
        {"role": "assistant", "content": "Looking.", "tool_calls": [one, two]},
        result("two"),
        result("one"),
        thanks,
    ]


def test_disabled_reasoning_uses_the_switch_only_on_bound_deployments() -> None:
    binding: Json = {
        "behaviorContractId": "behavior.chat.disable-thinking-switch.v1",
        "parameterBindings": [],
    }
    deployment: Json = {
        "providerId": "fixture",
        "upstreamModelId": "invented",
        "operation": {"providerDialectId": CHAT, "effectiveBehaviorBindings": [binding]},
    }
    off: Json = {"input": "hello", "reasoning": {"effort": "none"}}
    facts = load_provider_facts()
    wire = encode_request(off, deployment, facts)
    assert wire["enable_thinking"] is False and "reasoning_effort" not in wire
    assert "enable_thinking" not in encode_request({"input": "hello"}, deployment, facts)
    deployment["operation"]["effectiveBehaviorBindings"] = []
    wire = encode_request(off, deployment, facts)
    assert wire["reasoning_effort"] == "none" and "enable_thinking" not in wire


@pytest.mark.parametrize("field", ["separate_reasoning", "reasoning_split"])
def test_chat_host_separate_reasoning_field_is_sent_true(field: str) -> None:
    facts = load_provider_facts()
    facts["openAiCompatibleHosts"] = [{"providerId": "fixture", "separateReasoningField": field}]
    deployment: Json = {
        "providerId": "fixture",
        "upstreamModelId": "invented",
        "operation": {"providerDialectId": CHAT},
    }
    wire = encode_request({"input": "hello"}, deployment, facts)
    assert wire[field] is True
    assert not ({"separate_reasoning", "reasoning_split"} - {field}) & set(wire)
    facts["openAiCompatibleHosts"] = [{"providerId": "fixture"}]
    control = encode_request({"input": "hello"}, deployment, facts)
    assert field not in control


def test_gemini_answer_cut_off_at_the_output_limit_drops_its_continuation_token() -> None:
    # Thinking spent a 64-token budget: one empty text part and an opaque resume token.
    def cut_off(token: object) -> dict[str, Any]:
        return {
            "responseId": "native-cut-off-response",
            "modelVersion": "upstream",
            "candidates": [
                {
                    "index": 0,
                    "content": {"role": "model", "parts": [{"text": ""}]},
                    "finishReason": "MAX_TOKENS",
                    "continuationToken": token,
                }
            ],
        }

    response = decode_response(cut_off("b3BhcXVl"), GOOGLE, "fixture", "public")
    assert response.status == "incomplete"
    assert "b3BhcXVl" not in response.model_dump_json()
    with pytest.raises(Exception, match="continuationToken"):
        decode_response(cut_off(7), GOOGLE, "fixture", "public")


@pytest.mark.parametrize("effort,maximum,budget", [("max", 4096, 1024), ("xhigh", 32768, 16384)])
def test_adaptive_thinking_above_the_manual_ladder_preserves_output_effort(
    effort: str, maximum: int, budget: int
) -> None:
    wire = {"adaptiveThinking": "absent", "outputEffort": "accepted", "thinkingBlock": "accepted"}
    deployment = {"native": {"messagesWire": wire}}
    request = {"maxOutputTokens": maximum, "reasoning": {"mode": "adaptive", "effort": effort}}
    facts = load_provider_facts()
    assert messages_thinking(request, deployment, facts) == {
        "max_tokens": maximum,
        "thinking": {"type": "enabled", "budget_tokens": budget},
        "output_config": {"effort": effort},
    }
    for support in ("absent", "unknown", None):
        if support is None:
            del wire["outputEffort"]
        else:
            wire["outputEffort"] = support
        with pytest.raises(FidelityError, match="manual-thinking domain"):
            messages_thinking(request, deployment, facts)
