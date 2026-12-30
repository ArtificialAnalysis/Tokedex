"""The native resources retain HTTP protocol shapes and the client's lifecycle."""

from __future__ import annotations

import json
from collections import UserList
from pathlib import Path
from typing import Any, cast

import httpx2
import pytest

from tokedex import AsyncRouter, Router, RouterCustomModel, RouterMessagesConfig
from tokedex.sdk._native_request_types import InputReasoning
from tokedex.sdk.wire import (
    ChatCompletion,
    ChatCompletionChunk,
    Message,
    MessageStreamEvent,
    Response,
    ResponseStreamEvent,
)

Json = dict[str, Any]
_FIXTURES: Json = json.loads(
    (Path(__file__).parents[3] / "conformance/sdk-runtime/custom-endpoints.v1.json").read_text()
)["responses"]


def test_integral_responses_and_messages_controls_have_integer_wire_spelling() -> None:
    from tokedex.codecs.public import messages_request, native_messages_snapshot, responses_request

    received = responses_request(
        {
            "model": "fixture",
            "input": "hi",
            "seed": 17.0,
            "top_logprobs": 3.0,
            "max_output_tokens": 32.0,
            "max_tool_calls": 1.0,
            "reasoning": {"budget_tokens": 15.0},
            "extension": {"seed": 17.0},
        }
    )
    for key in ("seed", "maxOutputTokens", "maxToolCalls"):
        assert type(received[key]) is int
    assert type(received["logprobs"]["topLogprobs"]) is int
    assert type(received["reasoning"]["budgetTokens"]) is int
    assert type(received["extensions"]["openai.responses"]["extension"]["seed"]) is float

    message = messages_request(
        {
            "model": "fixture",
            "messages": [{"role": "user", "content": "hi"}],
            "max_tokens": 2048.0,
            "top_k": 2.0,
            "thinking": {"type": "enabled", "budget_tokens": 1024.0},
        }
    )
    snapshot = native_messages_snapshot(message)
    assert snapshot is not None
    assert type(snapshot["max_tokens"]) is int and type(snapshot["top_k"]) is int
    assert type(snapshot["thinking"]["budget_tokens"]) is int


def test_messages_carries_output_effort_beside_a_manual_budget_as_an_anthropic_option() -> None:
    from tokedex.codecs.public import messages_request
    from tokedex.core.ir import request_dict

    decoded = request_dict(
        messages_request(
            {
                "model": "fixture",
                "messages": [{"role": "user", "content": "hi"}],
                "max_tokens": 64000,
                "thinking": {"type": "enabled", "budget_tokens": 63999},
                "output_config": {"effort": "medium"},
            }
        )
    )
    assert decoded["reasoning"] == {"mode": "manual", "budgetTokens": 63999}
    assert decoded["providerOptions"]["anthropic"]["outputConfig"] == {"effort": "medium"}


@pytest.mark.parametrize(
    "protocol", ["openai.responses", "anthropic.messages", "openai.chat-completions"]
)
@pytest.mark.parametrize("stream", [None, 0, 1, "false", [], {}])
async def test_native_delivery_modes_follow_dialect_admission(protocol: str, stream: Any) -> None:
    sent: list[Json] = []
    body: Json = {"model": "native-test", "stream": stream}
    body.update(
        {"input": "hello"}
        if protocol == "openai.responses"
        else {"messages": [{"role": "user", "content": "hello"}]}
    )
    with httpx2.Client(transport=_transport(protocol, sent)) as client:
        with Router(credentials={}, custom_models=[_model(protocol)], http_client=client) as router:
            api: Any = (
                router.responses
                if protocol == "openai.responses"
                else router.messages
                if protocol == "anthropic.messages"
                else router.chat.completions
            )
            if protocol == "anthropic.messages":
                with pytest.raises(TypeError, match="stream must be a bool"):
                    api.create(**body)
            else:
                assert isinstance(api.create(**body), Response | ChatCompletion)
    async with httpx2.AsyncClient(transport=_transport(protocol, sent)) as client:
        async with AsyncRouter(
            credentials={}, custom_models=[_model(protocol)], http_client=client
        ) as async_router:
            api = (
                async_router.responses
                if protocol == "openai.responses"
                else async_router.messages
                if protocol == "anthropic.messages"
                else async_router.chat.completions
            )
            if protocol == "anthropic.messages":
                with pytest.raises(TypeError, match="stream must be a bool"):
                    await api.create(**body)
            else:
                assert isinstance(await api.create(**body), Response | ChatCompletion)
    assert len(sent) == (0 if protocol == "anthropic.messages" else 2)
    assert all(request.get("stream") is not True for request in sent)


@pytest.mark.parametrize("delivery", [{}, {"stream": False}])
async def test_messages_preserves_explicit_buffered_delivery(delivery: Json) -> None:
    sent: list[Json] = []
    body: Json = {
        "model": "native-test",
        "messages": [{"role": "user", "content": "hello"}],
        **delivery,
    }
    with httpx2.Client(transport=_transport("anthropic.messages", sent)) as client:
        with Router(
            credentials={}, custom_models=[_model("anthropic.messages")], http_client=client
        ) as router:
            assert isinstance(router.messages.create(**body), Message)
    async with httpx2.AsyncClient(transport=_transport("anthropic.messages", sent)) as client:
        async with AsyncRouter(
            credentials={}, custom_models=[_model("anthropic.messages")], http_client=client
        ) as async_router:
            assert isinstance(await async_router.messages.create(**body), Message)
    assert len(sent) == 2
    assert all(("stream" in request) == ("stream" in delivery) for request in sent)
    assert all(request.get("stream") in (None, False) for request in sent)


@pytest.mark.parametrize("streaming", [False, True])
@pytest.mark.parametrize(
    "content",
    [
        {},
        {"content": None},
        {"content": []},
        {"content": False},
        {"content": 1},
        {"content": {"text": "ignored"}},
    ],
)
async def test_responses_empty_message_content_matches_gateway(
    content: Json, streaming: bool
) -> None:
    sent: list[Json] = []
    item = {"type": "message", "role": "user", **content}
    original = dict(item)
    body: Json = {"model": "native-test", "input": [item], "store": False}
    async with httpx2.AsyncClient(transport=_transport("openai.responses", sent)) as client:
        async with AsyncRouter(
            credentials={}, custom_models=[_model("openai.responses")], http_client=client
        ) as router:
            if streaming:
                async with router.responses.stream(**body) as source:
                    assert [event async for event in source]
            else:
                response = await cast(Any, router.responses.create)(**body)
                assert isinstance(response, Response)
                assert response.output_text
    assert sent[0]["input"] == [{"type": "message", "role": "user", "content": []}]
    assert item == original


@pytest.mark.parametrize("content", [{}, {"content": None}, {"content": False}])
def test_responses_instruction_items_use_the_same_empty_content_default(content: Json) -> None:
    from tokedex.codecs.public import responses_request

    item = {"type": "message", "role": "developer", **content}
    original = dict(item)
    decoded = responses_request({"model": "fixture", "instructions": [item]})
    assert decoded["instructions"] == [{"type": "message", "role": "developer", "content": []}]
    assert item == original


@pytest.mark.parametrize(
    "field", ["temperature", "top_p", "max_tokens", "max_completion_tokens", "seed", "top_logprobs"]
)
@pytest.mark.parametrize("value", [None, "0.5", False, {}])
def test_chat_ignores_nonnumeric_generation_controls(field: str, value: Any) -> None:
    from tokedex.codecs.public import chat_completions_request

    plain: Json = {"model": "fixture", "messages": [{"role": "user", "content": "hello"}]}
    assert chat_completions_request({**plain, field: value}) == chat_completions_request(plain)


@pytest.mark.parametrize("field", ["logprobs", "parallel_tool_calls"])
@pytest.mark.parametrize("value", [None, "false", 0, {}])
def test_chat_ignores_nonboolean_generation_controls(field: str, value: Any) -> None:
    from tokedex.codecs.public import chat_completions_request

    plain: Json = {"model": "fixture", "messages": [{"role": "user", "content": "hello"}]}
    assert chat_completions_request({**plain, field: value}) == chat_completions_request(plain)


@pytest.mark.parametrize("preferred", [None, "invalid", 32])
def test_chat_maximum_precedence_is_decided_before_ignored_values(preferred: Any) -> None:
    from tokedex.codecs.public import chat_completions_request

    decoded = chat_completions_request(
        {
            "model": "fixture",
            "messages": [{"role": "user", "content": "hello"}],
            "max_tokens": 64,
            "max_completion_tokens": preferred,
        }
    )
    assert decoded.get("maxOutputTokens") == (
        64 if preferred is None else None if preferred == "invalid" else 32
    )


@pytest.mark.parametrize("streaming", [False, True])
@pytest.mark.parametrize(
    "field",
    [
        "max_tokens",
        "temperature",
        "top_p",
        "tools",
        "thinking",
        "tool_choice",
        "output_config",
        "stop_sequences",
    ],
)
async def test_present_null_messages_controls_refuse_before_dispatch(
    field: str, streaming: bool
) -> None:
    sent: list[Json] = []
    async with httpx2.AsyncClient(transport=_transport("anthropic.messages", sent)) as client:
        async with AsyncRouter(
            credentials={}, custom_models=[_model("anthropic.messages")], http_client=client
        ) as router:
            body: Json = {
                "model": "native-test",
                "messages": [{"role": "user", "content": "hello"}],
                "max_tokens": 64,
                field: None,
            }
            with pytest.raises(ValueError, match="violates native"):
                if streaming:
                    async with router.messages.stream(**body) as source:
                        await anext(source)
                else:
                    await router.messages.create(**body)
    assert sent == []


@pytest.mark.parametrize(
    "protocol", ["openai.responses", "anthropic.messages", "openai.chat-completions"]
)
@pytest.mark.parametrize("task", ["general", "unsupported", None, 1])
async def test_router_metadata_consumed_consistently(protocol: str, task: Any) -> None:
    sent: list[Json] = []
    async with httpx2.AsyncClient(transport=_transport(protocol, sent)) as client:
        async with AsyncRouter(
            credentials={}, custom_models=[_model(protocol)], http_client=client
        ) as router:
            api: Any = (
                router.responses
                if protocol == "openai.responses"
                else router.messages
                if protocol == "anthropic.messages"
                else router.chat.completions
            )
            body: Json = {"model": "native-test", "task_type": task}
            body.update(
                {"input": "hello"}
                if protocol == "openai.responses"
                else {"messages": [{"role": "user", "content": "hello"}]}
            )
            if task == "general":
                await api.create(**body)
                assert "task_type" not in sent[0]
            else:
                with pytest.raises(ValueError, match="task_type"):
                    await api.create(**body)
                assert not sent


async def test_native_messages_accepts_general_sequences_and_omitted_default() -> None:
    from tokedex.sdk.wire import MessageParam

    sent: list[Json] = []
    messages = UserList[MessageParam]([{"role": "user", "content": "hello"}])
    async with httpx2.AsyncClient(transport=_transport("anthropic.messages", sent)) as client:
        async with AsyncRouter(
            credentials={}, custom_models=[_model("anthropic.messages")], http_client=client
        ) as router:
            result = await router.messages.create(
                model="native-test", messages=messages, system=None, metadata=None
            )
            assert result.type == "message"
    assert len(sent) == 1
    assert sent[0]["max_tokens"] == 1024
    assert sent[0]["messages"] == [{"role": "user", "content": "hello"}]


@pytest.mark.parametrize(
    ("reasoning", "asked"),
    [
        ({"effort": None}, {}),
        ({"summary": None}, {}),
        ({"effort": "low", "summary": None}, {"reasoning": {"effort": "low"}}),
        ({"effort": "low", "context": None}, {"reasoning": {"effort": "low"}}),
    ],
)
@pytest.mark.parametrize("streaming", [False, True])
async def test_a_null_reasoning_member_asks_nothing_of_a_custom_server(
    reasoning: InputReasoning, asked: Json, streaming: bool
) -> None:
    sent: list[Json] = []
    protocol = "openai.responses"
    async with (
        httpx2.AsyncClient(transport=_transport(protocol, sent)) as client,
        AsyncRouter(credentials={}, custom_models=[_model(protocol)], http_client=client) as router,
    ):
        if streaming:
            events = await router.responses.create(
                model="native-test", input="hello", reasoning=reasoning, stream=True
            )
            async for _ in events:
                pass
        else:
            await router.responses.create(model="native-test", input="hello", reasoning=reasoning)
    assert [{key: body[key] for key in body.keys() & {"reasoning"}} for body in sent] == [asked]


@pytest.mark.parametrize(
    ("protocol", "controls"),
    [
        ("openai.chat-completions", {"reasoning_effort": "minimal"}),
        (
            "openai.responses",
            {"reasoning": {"effort": "low", "summary": "concise", "context": "current_turn"}},
        ),
        ("anthropic.messages", {"thinking": {"type": "enabled", "budget_tokens": 1024}}),
        ("anthropic.messages", {"thinking": {"type": "adaptive", "display": "omitted"}}),
        (
            "anthropic.messages",
            {"thinking": {"type": "disabled"}, "output_config": {"effort": "low"}},
        ),
    ],
)
@pytest.mark.parametrize("streaming", [False, True])
async def test_native_server_forwards_typed_reasoning_controls(
    protocol: str, controls: Json, streaming: bool
) -> None:
    sent: list[Json] = []
    body: Json = {"model": "native-test", "stream": streaming, **controls}
    async with (
        httpx2.AsyncClient(transport=_transport(protocol, sent)) as client,
        AsyncRouter(
            credentials={},
            custom_models=[_model(protocol, max_output_tokens=2048)],
            http_client=client,
        ) as router,
    ):
        if protocol == "openai.responses":
            api = router.responses
            body["input"] = "hello"
        else:
            api = router.messages if protocol == "anthropic.messages" else router.chat.completions
            body["messages"] = [{"role": "user", "content": "hello"}]
        create = cast(Any, api.create)
        result = await create(**body)
        if streaming:
            assert [chunk async for chunk in result]
    (outbound,) = sent
    assert {key: outbound[key] for key in controls} == controls


def _model(protocol: str, *, max_output_tokens: int = 1024) -> RouterCustomModel:
    return RouterCustomModel(
        "native-test",
        "https://example.invalid/v1",
        upstream_model="upstream-test",
        protocol=protocol,  # type: ignore[arg-type]
        messages=RouterMessagesConfig(api_version="2023-06-01", max_output_tokens=max_output_tokens)
        if protocol == "anthropic.messages"
        else None,
    )


def _transport(protocol: str, sent: list[Json]) -> httpx2.MockTransport:
    def respond(request: httpx2.Request) -> httpx2.Response:
        body: Json = json.loads(request.content)
        sent.append(body)
        fixture = _FIXTURES[protocol]["streamed" if body.get("stream") else "buffered"]
        return (
            httpx2.Response(
                200, text=fixture["text"], headers={"content-type": "text/event-stream"}
            )
            if "text" in fixture
            else httpx2.Response(200, json=fixture["json"])
        )

    return httpx2.MockTransport(respond)


@pytest.mark.parametrize("streaming", [False, True])
async def test_embedded_search_without_a_carrier_stops_before_transport(streaming: bool) -> None:
    sent: list[Json] = []
    protocol = "openai.responses"
    async with (
        httpx2.AsyncClient(transport=_transport(protocol, sent)) as client,
        AsyncRouter(credentials={}, custom_models=[_model(protocol)], http_client=client) as router,
    ):
        messages = [{"role": "user", "content": "hi"}]
        cases: tuple[tuple[Any, Json], ...] = (
            (
                router.chat.completions,
                {"messages": messages, "extra_body": {"web_search_options": {}}},
            ),
            (
                router.messages,
                {
                    "messages": messages,
                    "max_tokens": 128,
                    "tools": [{"type": "web_search_20250305", "name": "web_search"}],
                },
            ),
            (
                router.messages,
                {
                    "messages": [
                        {
                            "role": "assistant",
                            "content": [
                                {
                                    "type": "server_tool_use",
                                    "name": "web_search",
                                    "id": "s",
                                    "input": {},
                                }
                            ],
                        }
                    ],
                    "max_tokens": 128,
                },
            ),
            (
                router.responses,
                {
                    "input": "hi",
                    "tool_choice": "none",
                    "tools": [{"type": "web_search", "external_web_access": False}],
                },
            ),
        )
        for api, params in cases:
            with pytest.raises(ValueError, match="Choose a compatible model"):
                if streaming:
                    async with api.stream(model="native-test", **params) as result:
                        await anext(result)
                else:
                    await api.create(model="native-test", **params)
    assert not sent


@pytest.mark.parametrize(
    "protocol", ["openai.responses", "anthropic.messages", "openai.chat-completions"]
)
@pytest.mark.parametrize("streaming", [False, True])
async def test_native_sync_async_results_and_events(protocol: str, streaming: bool) -> None:
    for asynchronous in (False, True):
        api: Any
        value: Any
        sent: list[Json] = []
        common: Json = {"model": "native-test"}
        if protocol == "openai.responses":
            common["input"] = "Hello"
        else:
            common["messages"] = [{"role": "user", "content": "Hello"}]
            if protocol == "anthropic.messages":
                common["max_tokens"] = 128
        if asynchronous:
            async with httpx2.AsyncClient(transport=_transport(protocol, sent)) as client:
                async with AsyncRouter(
                    credentials={}, custom_models=[_model(protocol)], http_client=client
                ) as router:
                    api = (
                        router.responses
                        if protocol == "openai.responses"
                        else (
                            router.messages
                            if protocol == "anthropic.messages"
                            else router.chat.completions
                        )
                    )
                    if streaming:
                        async with await api.create(**common, stream=True) as source:
                            value = [event async for event in source]
                    else:
                        value = await api.create(**common)
        else:
            with httpx2.Client(transport=_transport(protocol, sent)) as client:
                with Router(
                    credentials={}, custom_models=[_model(protocol)], http_client=client
                ) as router:
                    api = (
                        router.responses
                        if protocol == "openai.responses"
                        else (
                            router.messages
                            if protocol == "anthropic.messages"
                            else router.chat.completions
                        )
                    )
                    if streaming:
                        with api.stream(**common) as source:
                            value = list(source)
                    else:
                        value = api.create(**common)
        assert len(sent) == 1
        assert sent[0]["model"] == "upstream-test"
        if streaming:
            expected = (
                ResponseStreamEvent
                if protocol == "openai.responses"
                else (
                    MessageStreamEvent if protocol == "anthropic.messages" else ChatCompletionChunk
                )
            )
            assert value and all(isinstance(event, expected) for event in value)
            if protocol == "openai.responses":
                assert value[-1].type == "response.completed"
                assert any(
                    event.type == "response.output_text.delta" and event.delta for event in value
                )
            elif protocol == "anthropic.messages":
                assert value[0].type == "message_start"
                assert value[-1].type == "message_stop"
                assert any(event.delta and event.delta.text for event in value)
            else:
                assert value[0].choices[0].delta.role == "assistant"
                assert any(choice.delta.content for event in value for choice in event.choices)
        elif protocol == "openai.responses":
            assert isinstance(value, Response) and value.output_text
        elif protocol == "anthropic.messages":
            assert isinstance(value, Message) and value.content[0].type == "text"
        else:
            assert isinstance(value, ChatCompletion) and value.choices[0].message.content


async def test_native_resources_refuse_a_model_without_the_selected_dialect() -> None:
    sent: list[Json] = []
    async with httpx2.AsyncClient(transport=_transport("anthropic.messages", sent)) as client:
        async with AsyncRouter(
            credentials={}, custom_models=[_model("anthropic.messages")], http_client=client
        ) as router:
            with pytest.raises(Exception, match="dialect|model|route|installed"):
                await router.responses.create(model="native-test", input="hello")
    assert sent == []


async def test_chat_stream_accepts_native_usage_options_and_rejects_unknown_options() -> None:
    sent: list[Json] = []
    protocol = "openai.chat-completions"
    async with httpx2.AsyncClient(transport=_transport(protocol, sent)) as client:
        async with AsyncRouter(
            credentials={}, custom_models=[_model(protocol)], http_client=client
        ) as router:
            async with router.chat.completions.stream(
                model="native-test",
                messages=[{"role": "user", "content": "hello"}],
                stream_options={"include_usage": True},
            ) as stream:
                events = [event async for event in stream]
            assert events[-1].usage is not None
            assert events[-1].usage.total_tokens == 5
            with pytest.raises(ValueError, match="stream_options"):
                await anext(
                    router.chat.completions.stream(
                        model="native-test",
                        messages=[{"role": "user", "content": "hello"}],
                        stream_options={"uninstalled": True},  # pyright: ignore[reportArgumentType]
                    )
                )
    assert len(sent) == 1
    assert sent[0]["stream_options"] == {"include_usage": True}


def test_native_messages_projects_empty_openai_logprobs_and_separate_cache_usage() -> None:
    from tokedex.codecs.canonical import decode_response
    from tokedex.codecs.public import messages_response, responses_response

    canonical = decode_response(
        {
            "id": "invented-response",
            "object": "response",
            "created_at": 1,
            "status": "completed",
            "output": [
                {
                    "id": "invented-message",
                    "type": "message",
                    "role": "assistant",
                    "status": "completed",
                    "content": [
                        {
                            "type": "output_text",
                            "text": "ready",
                            "annotations": [],
                            "logprobs": [],
                        }
                    ],
                }
            ],
            "usage": {
                "input_tokens": 20,
                "output_tokens": 4,
                "total_tokens": 24,
                "input_tokens_details": {"cached_tokens": 5},
            },
        },
        "openai.responses",
        "openai",
        "upstream-test",
    )
    message = messages_response(canonical, "public-test")
    assert message["content"] == [{"type": "text", "text": "ready"}]
    assert message["usage"] == {
        "input_tokens": 15,
        "output_tokens": 4,
        "cache_read_input_tokens": 5,
    }
    response = responses_response(canonical, "public-test")
    assert response["usage"]["input_tokens_details"] == {
        "cached_tokens": 5,
        "cache_write_tokens": 0,
    }
    assert response["usage"]["output_tokens_details"] == {"reasoning_tokens": 0}
    assert "provider" not in response and "provider_response_id" not in response


async def test_native_messages_preserves_validated_wire_syntax() -> None:
    sent: list[Json] = []
    protocol = "anthropic.messages"
    async with httpx2.AsyncClient(transport=_transport(protocol, sent)) as client:
        async with AsyncRouter(
            credentials={}, custom_models=[_model(protocol)], http_client=client
        ) as router:
            await router.messages.create(
                model="native-test", max_tokens=64, messages=[{"role": "user", "content": "hello"}]
            )
    assert sent == [
        {
            "model": "upstream-test",
            "max_tokens": 64,
            "messages": [{"role": "user", "content": "hello"}],
        }
    ]


@pytest.mark.parametrize(
    "change",
    [
        {"messages": [{"role": "user", "content": "hello", "uninstalled": True}]},
        {
            "messages": [
                {
                    "role": "user",
                    "content": [{"type": "text", "text": "hello", "uninstalled": True}],
                }
            ]
        },
        {"tools": [{"name": "echo", "input_schema": {"type": "object"}, "uninstalled": True}]},
        {"tool_choice": {"type": "auto", "uninstalled": True}},
        {"output_config": {"uninstalled": True}},
        {"output_config": {"format": {"type": "json_schema", "schema": {"type": "object"}}}},
        {"thinking": {"type": "disabled", "budget_tokens": 100}},
        {"metadata": {"user_id": 123}},
        {
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "hello", "cache_control": {"type": "persistent"}}
                    ],
                }
            ]
        },
    ],
)
async def test_native_messages_never_preserves_unvalidated_fields(change: Json) -> None:
    sent: list[Json] = []
    async with httpx2.AsyncClient(transport=_transport("anthropic.messages", sent)) as client:
        async with AsyncRouter(
            credentials={}, custom_models=[_model("anthropic.messages")], http_client=client
        ) as router:
            arguments: Json = {
                "model": "native-test",
                "messages": [{"role": "user", "content": "hello"}],
                "max_tokens": 64,
                **change,
            }
            with pytest.raises((ValueError, TypeError)):
                await router.messages.create(**arguments)
    assert sent == []


@pytest.mark.parametrize(
    "headers",
    [
        {"anthropic-version": "future"},
        {"anthropic-beta": "invalid beta"},
        {"anthropic-beta": "fixture-beta"},
    ],
)
async def test_native_messages_header_refusal_happens_before_dispatch(
    headers: dict[str, str],
) -> None:
    sent: list[Json] = []
    async with httpx2.AsyncClient(transport=_transport("anthropic.messages", sent)) as client:
        async with AsyncRouter(
            credentials={}, custom_models=[_model("anthropic.messages")], http_client=client
        ) as router:
            with pytest.raises(Exception, match="version|beta"):
                await router.messages.create(
                    model="native-test",
                    max_tokens=64,
                    messages=[{"role": "user", "content": "hello"}],
                    extra_headers=headers,
                )
    assert sent == []


def test_responses_history_grouping_and_application_json_are_not_renamed() -> None:
    from tokedex.codecs.public import responses_request
    from tokedex.core.ir import CanonicalResponseRequest

    schema = {"type": "object", "properties": {"snake_key": {"type": "string"}}}
    request = responses_request(
        {
            "model": "native-test",
            "input": [
                {"role": "assistant", "content": [{"type": "output_text", "text": "first"}]},
                {
                    "type": "function_call",
                    "call_id": "call-first",
                    "name": "echo",
                    "arguments": "{}",
                },
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "input_text",
                            "text": "next",
                            "application_field": {"snake_key": 1},
                        }
                    ],
                },
                {"role": "assistant", "content": "second"},
            ],
            "tools": [{"type": "function", "name": "echo", "parameters": schema}],
            "metadata": {"snake_key": "unchanged"},
            "application_field": {"snake_key": 1},
        }
    )
    CanonicalResponseRequest.model_validate(request)
    first, call, user, last = request["input"]
    assert first["assistantMessageId"] == call["assistantMessageId"]
    assert last["assistantMessageId"] != first["assistantMessageId"]
    assert request["tools"][0]["parameters"] == schema
    assert request["metadata"] == {"snake_key": "unchanged"}
    assert request["extensions"]["openai.responses"] == {"application_field": {"snake_key": 1}}
    assert user["content"][0]["extensions"]["openai.responses"] == {
        "application_field": {"snake_key": 1}
    }


def test_chat_stream_starts_each_parallel_call_with_appendable_arguments() -> None:
    def chunk(*calls: Json) -> str:
        choice = {
            "index": 0,
            "delta": {"tool_calls": calls} if calls else {},
            "finish_reason": None if calls else "tool_calls",
        }
        return "data: " + json.dumps({"id": "fixture", "choices": [choice]}) + "\n\n"

    def opening(index: int, arguments: str) -> Json:
        return {
            "index": index,
            "id": f"call_{index}",
            "type": "function",
            "function": {"name": "weather", "arguments": arguments},
        }

    def respond(request: httpx2.Request) -> httpx2.Response:
        assert json.loads(request.content)["stream"] is True
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text=(
                chunk(opening(0, ""), opening(1, '{"city":'))
                + chunk({"index": 0, "function": {"arguments": '{"city":'}})
                + chunk({"index": 1, "function": {"arguments": '"Rome"}'}})
                + chunk({"index": 0, "function": {"arguments": '"Paris"}'}})
                + chunk()
                + "data: [DONE]\n\n"
            ),
        )

    with (
        httpx2.Client(transport=httpx2.MockTransport(respond)) as client,
        Router(
            credentials={}, custom_models=[_model("openai.chat-completions")], http_client=client
        ) as router,
        router.chat.completions.stream(
            model="native-test",
            messages=[{"role": "user", "content": "Weather in Paris and Rome?"}],
            tools=[{"type": "function", "function": {"name": "weather"}}],
        ) as stream,
    ):
        calls = [
            call
            for chunk_event in stream
            for choice in chunk_event.choices
            for call in choice.delta.tool_calls or []
        ]
    assert calls[0].model_dump(exclude_unset=True) == opening(0, "")
    assembled: dict[int, str] = {}
    for call in calls:
        assert call.function is not None and call.function.arguments is not None
        if call.id is not None:
            assembled[call.index] = call.function.arguments
        else:
            assembled[call.index] += call.function.arguments
    assert {i: json.loads(s) for i, s in assembled.items()} == {
        0: {"city": "Paris"},
        1: {"city": "Rome"},
    }


def test_chat_native_stream_function_arguments_refusal_and_custom_calls() -> None:
    from tokedex.codecs.public import ChatCompletionsProjector
    from tokedex.core.ir import CanonicalStreamEvent

    projector = ChatCompletionsProjector("public-test")

    def event(kind: str, **fields: Any) -> Any:
        return CanonicalStreamEvent.model_validate(
            {"type": kind, "sequenceNumber": 0, "responseId": "response-fixture", **fields}
        )

    first = projector(
        event(
            "response.output_item.added",
            outputIndex=0,
            item={
                "type": "function_call",
                "id": "item-function",
                "callId": "call-function",
                "callIdSource": "provider",
                "assistantMessageId": "assistant-fixture",
                "name": "echo",
                "arguments": "",
            },
        )
    )
    assert first[0]["choices"][0]["delta"]["tool_calls"][0]["function"] == {
        "name": "echo",
        "arguments": "",
    }
    delta = projector(
        event(
            "response.function_call_arguments.delta",
            outputIndex=0,
            itemId="item-function",
            delta='{"snake_key":"value"}',
        )
    )
    assert delta[0]["choices"][0]["delta"]["tool_calls"][0]["function"] == {
        "arguments": '{"snake_key":"value"}'
    }
    refusal = projector(
        event(
            "response.refusal.delta",
            outputIndex=1,
            contentIndex=0,
            itemId="item-refusal",
            delta="declined",
        )
    )
    assert refusal[0]["choices"][0]["delta"] == {"refusal": "declined"}
    custom = projector(
        event(
            "response.output_item.added",
            outputIndex=2,
            item={
                "type": "custom_tool_call",
                "id": "item-custom",
                "callId": "call-custom",
                "callIdSource": "provider",
                "assistantMessageId": "assistant-fixture",
                "name": "raw",
                "input": "",
            },
        )
    )
    assert custom[0]["choices"][0]["delta"]["tool_calls"][0] == {
        "index": 1,
        "id": "call-custom",
        "type": "custom",
        "custom": {"name": "raw", "input": ""},
    }
    custom_delta = projector(
        event(
            "response.custom_tool_call_input.delta",
            outputIndex=2,
            itemId="item-custom",
            delta="unstructured text",
        )
    )
    assert custom_delta[0]["choices"][0]["delta"]["tool_calls"][0]["custom"] == {
        "input": "unstructured text"
    }


def test_messages_native_only_controls_require_same_dialect_and_reviewed_target() -> None:
    from tokedex.codecs.public import (
        admit_native_messages,
        messages_request,
        native_messages_betas,
        native_messages_body,
    )
    from tokedex.core.ir import FidelityError, request_dict

    body: Json = {
        "model": "public-model",
        "messages": [{"role": "user", "content": "hello"}],
        "max_tokens": 64,
        "top_k": 3,
        "tools": [
            {"name": "echo", "input_schema": {"type": "object"}, "eager_input_streaming": True}
        ],
    }
    request = messages_request(
        body,
        {
            "anthropic-version": "2023-06-01",
            "anthropic-beta": "fixture-beta",
            "Authorization": "must-not-be-forwarded",
        },
    )
    native: Json = {
        "upstreamModelId": "native-model",
        "operation": {"providerDialectId": "anthropic.messages"},
    }
    admit_native_messages(request, native)
    assert native_messages_body(request, request_dict(request), native, body, stream=False) == {
        **body,
        "model": "native-model",
    }
    assert native_messages_betas(request) == ["fixture-beta"]
    with pytest.raises(FidelityError, match="cross-dialect"):
        admit_native_messages(
            request, {**native, "operation": {"providerDialectId": "openai.responses"}}
        )
    with pytest.raises(FidelityError, match="beta"):
        admit_native_messages(request, {**native, "_custom": True})
    without_headers = messages_request(body)
    with pytest.raises(ValueError, match="top_k"):
        admit_native_messages(without_headers, {**native, "_custom": True})


def test_messages_thinking_origin_envelopes_unwrap_only_at_provider_dispatch() -> None:
    from tokedex.codecs.public import messages_request, native_messages_body
    from tokedex.core.ir import request_dict

    signature = 'tokedex.minimax-thinking.v1:"signed-value"'
    body: Json = {
        "model": "public-model",
        "max_tokens": 64,
        "messages": [
            {
                "role": "assistant",
                "content": [{"type": "thinking", "thinking": "plan", "signature": signature}],
            },
            {"role": "user", "content": "continue"},
        ],
    }
    request = messages_request(body)
    canonical = request_dict(request)
    assert canonical["input"][0]["providerState"] == [
        {"type": "minimax.thinking", "signature": "signed-value"}
    ]
    upstream = native_messages_body(
        request,
        canonical,
        {
            "upstreamModelId": "native-model",
            "operation": {"providerDialectId": "anthropic.messages"},
        },
        body,
        stream=False,
    )
    assert upstream is not None
    assert upstream["messages"][0]["content"][0]["signature"] == "signed-value"
    assert body["messages"][0]["content"][0]["signature"] == signature


def test_responses_hosted_tool_history_shares_its_assistant_turn() -> None:
    from tokedex.codecs.public import responses_request
    from tokedex.core.ir import CanonicalResponseRequest

    request = responses_request(
        {
            "model": "public-test",
            "input": [
                {
                    "type": "web_search_call",
                    "id": "search-fixture",
                    "status": "completed",
                    "action": {"type": "search", "query": "fixture"},
                },
                {"role": "assistant", "content": "found it"},
                {"role": "user", "content": "next"},
                {"role": "assistant", "content": "new turn"},
            ],
        }
    )
    CanonicalResponseRequest.model_validate(request)
    hosted, answer, _, next_turn = request["input"]
    assert hosted["assistantMessageId"] == answer["assistantMessageId"]
    assert hosted["assistantMessageId"] != next_turn["assistantMessageId"]


@pytest.mark.parametrize("streaming", [False, True])
async def test_native_extra_body_cannot_override_delivery_mode(streaming: bool) -> None:
    sent: list[Json] = []
    async with httpx2.AsyncClient(transport=_transport("anthropic.messages", sent)) as client:
        async with AsyncRouter(
            credentials={}, custom_models=[_model("anthropic.messages")], http_client=client
        ) as router:
            with pytest.raises(TypeError, match="extra_body overrides explicit fields: stream"):
                if streaming:
                    router.messages.stream(
                        model="native-test",
                        max_tokens=64,
                        messages=[{"role": "user", "content": "hello"}],
                        extra_body={"stream": False},
                    )
                else:
                    await router.messages.create(
                        model="native-test",
                        max_tokens=64,
                        messages=[{"role": "user", "content": "hello"}],
                        extra_body={"stream": True},
                    )
    assert sent == []


@pytest.mark.parametrize("failed", [False, True])
async def test_gateway_messages_search_blocks_round_trip(failed: bool) -> None:
    url = "https://example.org/rfc"
    result = (
        {"type": "web_search_tool_result_error", "error_code": "unavailable"}
        if failed
        else [{"type": "web_search_result", "url": url, "title": "RFC", "encrypted_content": ""}]
    )
    blocks = [
        {"type": "server_tool_use", "id": "s", "name": "web_search", "input": {"query": "RFC"}},
        {"type": "web_search_tool_result", "tool_use_id": "s", "content": result},
        {"type": "text", "text": "Answer"},
    ]

    def gateway(request: httpx2.Request) -> httpx2.Response:
        assert json.loads(request.content)["tools"] == [
            {"type": "web_search_20250305", "name": "web_search"}
        ]
        return httpx2.Response(
            200,
            json={
                "id": "msg",
                "type": "message",
                "model": "fixture",
                "role": "assistant",
                "content": blocks,
                "stop_reason": "end_turn",
                "stop_sequence": None,
                "usage": {"input_tokens": 1, "output_tokens": 2},
            },
        )

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(gateway)) as http,
        AsyncRouter(
            base_url="https://gateway.example", api_key="fixture", http_client=http
        ) as router,
    ):
        response = await router.messages.create(
            model="fixture",
            messages=[{"role": "user", "content": "Search"}],
            tools=[{"type": "web_search_20250305", "name": "web_search"}],
        )
        assert response.model_dump(by_alias=True, exclude_unset=True)["content"] == blocks
