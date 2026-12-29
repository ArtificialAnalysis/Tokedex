"""Public provider admission reports reviewed losses before HTTP dispatch."""

from __future__ import annotations

import hashlib
import json
from typing import Literal

import httpx2
import pytest

from tokedex.core import ResponseCallOptions, Route, create_router, respond, stream_response
from tokedex.core.ir import FidelityError
from tokedex.core.provider import CancelToken, Provider, RequestContext
from tokedex.core.types import ChatRequest, ReasoningConfig, UserMessage
from tokedex.providers.openai import openai
from tokedex.providers.openai_compatible import openai_compatible


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
async def test_every_chat_lane_discloses_only_the_exact_encrypted_reasoning_include(
    policy: Literal["strict", "best_effort"],
) -> None:
    from tokedex.catalogue import load_provider_facts

    sent: list[dict[str, object]] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200, json={"choices": [{"message": {"content": "ready"}, "finish_reason": "stop"}]}
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        providers = [
            openai(api_key="fixture", api="chat_completions", http_client=client),
            openai_compatible(
                base_url="https://fixture.invalid/v1", api_key="fixture", http_client=client
            ),
            *[
                openai_compatible(
                    base_url=host["origin"],
                    reviewed_host=host["providerId"],
                    api_key="fixture",
                    http_client=client,
                )
                for host in load_provider_facts()["openAiCompatibleHosts"]
            ],
        ]
        for provider in providers:
            router = create_router(routes=[Route(provider=provider, model="fixture-upstream")])
            options = ResponseCallOptions(fidelity=policy)
            for include in [None, ["reasoning.encrypted_content"]]:
                result = await respond(
                    router,
                    {
                        "model": "fixture-public",
                        "input": "hi",
                        **({"include": include} if include is not None else {}),
                    },
                    options,
                )
                assert result.fidelity is not None
                assert result.fidelity.fidelity == "native"
                notices = [
                    issue
                    for issue in result.fidelity.issues or []
                    if issue.code == "provider.openai_compatible.reasoning_not_encrypted"
                ]
                assert len(notices) == (0 if include is None else 1)
                if notices:
                    assert notices[0].path == "$.include"
                    assert notices[0].fidelity == "native"
                    assert notices[0].reason == "This route returns no encrypted reasoning item."
                assert "include" not in sent[-1]
            before = len(sent)
            for include in [
                [],
                ["unknown"],
                ["reasoning.encrypted_content"] * 2,
                ["reasoning.encrypted_content", "unknown"],
            ]:
                with pytest.raises(FidelityError):
                    await respond(
                        router,
                        {"model": "fixture-public", "input": "hi", "include": include},
                        options,
                    )
            with pytest.raises(FidelityError):
                await respond(
                    router,
                    {
                        "model": "fixture-public",
                        "include": ["reasoning.encrypted_content"],
                        "input": [
                            {
                                "type": "reasoning",
                                "assistantMessageId": "assistant",
                                "content": [],
                                "summary": [],
                                "encryptedContent": "opaque-fixture",
                            }
                        ],
                    },
                    options,
                )
            assert len(sent) == before


async def test_google_unsigned_tool_history_requires_disclosed_best_effort_replay() -> None:
    import base64

    from tokedex.providers.google import google

    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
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

    request = {
        "model": "fixture-public",
        "input": [
            {"type": "message", "role": "user", "content": "inspect"},
            {
                "type": "function_call",
                "assistantMessageId": "turn",
                "callId": "call_fixture",
                "callIdSource": "provider",
                "name": "inspect",
                "arguments": "{}",
            },
            {"type": "function_call_output", "callId": "call_fixture", "output": "ready"},
        ],
    }
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = create_router(
            routes=[
                Route(
                    provider=google(api_key="fixture", http_client=client), model="fixture-upstream"
                )
            ]
        )
        with pytest.raises(FidelityError):
            await respond(router, request, ResponseCallOptions(fidelity="strict"))
        assert not sent
        result = await respond(router, request, ResponseCallOptions(fidelity="best_effort"))
    assert result.fidelity is not None
    assert any(
        item.code == "provider.degradation.google.thought_signature_substituted"
        for item in result.fidelity.degradations
    )
    body = json.loads(sent[0].content)
    assert (
        base64.b64decode(body["contents"][1]["parts"][0]["thoughtSignature"])
        == b"skip_thought_signature_validator"
    )


async def test_compatible_cache_loss_requires_reviewed_best_effort_admission() -> None:
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(
            200,
            json={
                "id": "fixture-native",
                "choices": [{"message": {"content": "ready"}, "finish_reason": "stop"}],
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = openai_compatible(
            base_url="https://fixture.invalid/v1", api_key="fixture", http_client=client
        )
        router = create_router(routes=[Route(provider=provider, model="fixture-upstream")])
        request = {
            "model": "fixture-public",
            "input": "hello",
            "promptCache": {"key": "fixture-key", "retention": "24h"},
        }
        with pytest.raises(FidelityError) as caught:
            await respond(router, request, ResponseCallOptions(fidelity="strict"))
        assert not sent
        assert caught.value.issues[0].code == (
            "provider.degradation.openai.prompt_cache_hint_omitted"
        )
        result = await respond(router, request, ResponseCallOptions(fidelity="best_effort"))
    assert result.fidelity is not None and result.fidelity.fidelity == "lossy_transform"
    assert [entry.code for entry in result.fidelity.degradations] == [
        "provider.degradation.openai.prompt_cache_hint_omitted"
    ]
    body = json.loads(sent[0].content)
    assert "prompt_cache_key" not in body and "prompt_cache_retention" not in body


async def test_responses_string_input_preserves_supported_cache_options() -> None:
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(
            200,
            json={"id": "fixture-native", "status": "completed", "output": []},
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = openai(api_key="fixture", http_client=client)
        router = create_router(routes=[Route(provider=provider, model="fixture-upstream")])
        result = await respond(
            router,
            {
                "model": "fixture-public",
                "input": "hello",
                "promptCache": {"key": "fixture-key", "retention": "24h"},
            },
            ResponseCallOptions(prompt_cache_scope="fixture-caller"),
        )
    assert result.fidelity is not None and result.fidelity.fidelity == "native"
    body = json.loads(sent[0].content)
    assert body["input"] == "hello"
    parts = (
        "prompt-cache-affinity.v1",
        "openai",
        "fixture-upstream",
        "fixture-caller",
        "fixture-key",
    )
    framed = bytearray()
    for part in parts:
        encoded = part.encode("utf-16-be")
        framed.extend((len(encoded) // 2).to_bytes(4, "big"))
        framed.extend(encoded)
    assert body["prompt_cache_key"] == hashlib.sha256(framed).hexdigest()
    assert body["prompt_cache_retention"] == "24h"


async def test_chat_admission_discloses_foreign_controls_and_canonical_refuses_them() -> None:
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(
            200, json={"choices": [{"message": {"content": "ready"}, "finish_reason": "stop"}]}
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = openai(api_key="fixture", api="chat_completions", http_client=client)
        response = await provider.chat(
            ChatRequest(
                model="fixture-upstream",
                messages=[UserMessage(content="hello")],
                reasoning=ReasoningConfig(mode="manual", budget_tokens=2048),
            ),
            RequestContext(cancel=CancelToken()),
        )
        assert response.fidelity is not None and response.fidelity.fidelity == "native"
        assert {issue.path for issue in response.fidelity.issues or []} == {
            "$.reasoning.mode",
            "$.reasoning.budgetTokens",
        }
        assert all(
            issue.code == "request.addressed_elsewhere" for issue in response.fidelity.issues or []
        )
        router = create_router(routes=[Route(provider=provider, model="fixture-upstream")])
        with pytest.raises(FidelityError) as caught:
            await respond(
                router,
                {
                    "model": "fixture-public",
                    "input": "hello",
                    "reasoning": {"mode": "manual", "budgetTokens": 2048},
                },
            )
    assert len(sent) == 1
    assert "reasoning" not in json.loads(sent[0].content)
    assert {issue.path for issue in caught.value.issues} == {
        "$.reasoning.mode",
        "$.reasoning.budgetTokens",
    }


@pytest.mark.parametrize("vision", [True, False])
async def test_named_generic_host_uses_declared_vision_for_unreviewed_models(vision: bool) -> None:
    dispatched: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        dispatched.append(request)
        return httpx2.Response(
            200,
            json={"choices": [{"message": {"content": "ready"}, "finish_reason": "stop"}]},
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = openai_compatible(
            name="fixture-local",
            base_url="https://fixture.invalid/v1",
            capabilities=["vision"] if vision else [],
            http_client=client,
        )
        router = create_router(routes=[Route(provider=provider, model="fixture-unreviewed")])
        request = {
            "model": "fixture-public",
            "input": [
                {
                    "type": "message",
                    "role": "user",
                    "content": [
                        {
                            "type": "input_image",
                            "source": {
                                "type": "base64",
                                "mediaType": "image/png",
                                "data": "AQID",
                            },
                        }
                    ],
                }
            ],
        }
        if vision:
            await respond(router, request)
        else:
            with pytest.raises(FidelityError) as caught:
                await respond(router, request)
            assert any(issue.feature == "multimodal content" for issue in caught.value.issues)
    assert len(dispatched) == int(vision)


async def test_mistral_refuses_leaving_usage_out_of_the_stream_before_dispatch() -> None:
    from tokedex.catalogue import load_provider_facts

    host = next(
        row
        for row in load_provider_facts()["openAiCompatibleHosts"]
        if row.get("omitStreamOptions")
    )
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        raise AssertionError("the refusal must precede dispatch")

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = openai_compatible(
            base_url=host["origin"],
            reviewed_host=host["providerId"],
            api_key="[REDACTED:api-key]",
            http_client=client,
        )
        router = create_router(routes=[Route(provider=provider, model="fixture-upstream")])
        with pytest.raises(FidelityError) as caught:
            await respond(
                router,
                {
                    "model": "fixture-public",
                    "input": "hi",
                    "streamOptions": {"includeUsage": False},
                },
            )
    assert ("$.streamOptions.includeUsage", "usage left out of the stream") in [
        (issue.path, issue.feature) for issue in caught.value.issues
    ]
    assert [
        issue.reason
        for issue in caught.value.issues
        if issue.feature == "usage left out of the stream"
    ] == ["usage on the stream without stream_options is unverified"]
    assert sent == []


@pytest.mark.parametrize("streamed", [False, True])
@pytest.mark.parametrize(
    "defaults",
    [
        {"seed": 7},
        {"max_completion_tokens": 9},
        {"stream_options": {"include_usage": True}},
        {"user": "fixture-user"},
        {"logit_bias": {"1": 1}},
        {"fixture_unknown": True},
    ],
)
async def test_mistral_refuses_native_defaults_its_schema_has_no_field_for_before_dispatch(
    defaults: dict[str, object], streamed: bool
) -> None:
    from tokedex.core import stream_response

    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        raise AssertionError("the refusal must precede dispatch")

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = openai_compatible(
            base_url="https://api.mistral.ai",
            reviewed_host="mistral",
            api_key="fixture-key",
            http_client=client,
            default_args=defaults,
        )
        router = create_router(routes=[Route(provider=provider, model="fixture-upstream")])
        request = {"model": "fixture-public", "input": "hi"}
        with pytest.raises(FidelityError) as caught:
            if streamed:
                async for _ in stream_response(router, request):
                    pass
            else:
                await respond(router, request)
    (key,) = defaults
    assert (f"$.providerOptions.other.mistral.{key}", f"request field {key}") in [
        (issue.path, issue.feature) for issue in caught.value.issues
    ]
    assert sent == []


@pytest.mark.parametrize("streamed", [False, True])
async def test_mistral_sends_a_random_seed_default_once(streamed: bool) -> None:
    from tokedex.core import stream_response

    bodies: list[dict[str, object]] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        bodies.append(json.loads(request.content))
        choice = {"index": 0, "finish_reason": "stop"}
        message = {"role": "assistant", "content": "ok"}
        raw = {"id": "fixture", "created": 1, "model": "fixture-upstream"}
        if streamed:
            chunk = {**raw, "choices": [{**choice, "delta": message}]}
            return httpx2.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text=f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n",
            )
        return httpx2.Response(200, json={**raw, "choices": [{**choice, "message": message}]})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = openai_compatible(
            base_url="https://api.mistral.ai",
            reviewed_host="mistral",
            api_key="fixture-key",
            http_client=client,
            default_args={"random_seed": 7},
        )
        router = create_router(routes=[Route(provider=provider, model="fixture-upstream")])
        request = {"model": "fixture-public", "input": "hi"}
        if streamed:
            async for _ in stream_response(router, request):
                pass
        else:
            await respond(router, request)
    assert len(bodies) == 1
    assert bodies[0]["random_seed"] == 7
    assert [key for key in bodies[0] if key.endswith("seed")] == ["random_seed"]
    assert "stream_options" not in bodies[0]


async def test_a_generic_client_merely_named_mistral_gets_the_generic_wire() -> None:
    async def send(name: str, content: object) -> tuple[dict[str, object], str]:
        bodies: list[dict[str, object]] = []

        def upstream(request: httpx2.Request) -> httpx2.Response:
            bodies.append(json.loads(request.content))
            message = {"role": "assistant", "content": content}
            choice = {"index": 0, "finish_reason": "stop", "message": message}
            return httpx2.Response(
                200, json={"id": "c", "created": 1, "model": "m", "choices": [choice]}
            )

        async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
            provider = openai_compatible(
                name=name,
                base_url="https://compatible.test/v1",
                api_key="test-key",
                http_client=client,
            )
            router = create_router(routes=[Route(provider=provider, model="fixture-upstream")])
            try:
                await respond(
                    router,
                    {
                        "model": "fixture-public",
                        "instructions": "Be brief.",
                        "input": "hi",
                        "seed": 1,
                    },
                )
                outcome = "decoded"
            except Exception as error:  # noqa: BLE001 - the outcome is compared, not raised
                outcome = type(error).__name__
        return bodies[0], outcome

    named, named_outcome = await send("mistral", "ok")
    other, _ = await send("compatible-fixture", "ok")
    assert named == other
    assert named["seed"] == 1 and "random_seed" not in named
    assert named["messages"][0]["role"] == "developer"  # type: ignore[index]
    assert named_outcome == "decoded"
    chunks = [
        {"type": "thinking", "thinking": [{"type": "text", "text": "t"}]},
        {"type": "text", "text": "a"},
    ]
    assert (await send("mistral", chunks))[1] != "decoded"


async def test_max_tokens_passthrough_is_refused_where_it_does_not_bound_reasoning() -> None:
    from tokedex.catalogue import load_provider_facts
    from tokedex.codecs.canonical import chat_wire_host, encode_request
    from tokedex.core.chat import chat
    from tokedex.core.errors import ConfigurationError
    from tokedex.core.stream import stream as stream_chat

    sent: list[dict[str, object]] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200, json={"choices": [{"message": {"content": "ready"}, "finish_reason": "stop"}]}
        )

    hosts = load_provider_facts()["openAiCompatibleHosts"]
    ruled = [host for host in hosts if host.get("maxTokensDoesNotBoundReasoning") is True]
    assert ruled
    plain = next(host for host in hosts if "maxTokensDoesNotBoundReasoning" not in host)
    code = "provider.constraint.openai_compatible.max_tokens_does_not_bound_reasoning"
    for host in ruled:
        deployment = {
            "providerId": host["providerId"],
            "upstreamModelId": "fixture-upstream",
            "operation": {"providerDialectId": "openai.chat-completions"},
        }
        for stream in [False, True]:
            # The engine passes a host with its own Chat wire as chat_host.
            own_wire = chat_wire_host(load_provider_facts(), host["providerId"])
            wire = encode_request(
                {"input": "hi", "maxOutputTokens": 16},
                deployment,
                load_provider_facts(),
                stream=stream,
                chat_host=own_wire,
            )
            assert wire["max_completion_tokens"] == 16
            assert "max_tokens" not in wire
            assert "reasoning_effort" not in wire
            for passthrough_wins in [False, True]:
                with pytest.raises(FidelityError) as raised:
                    encode_request(
                        {
                            "input": "hi",
                            "maxOutputTokens": 16,
                            "providerOptions": {"other": {host["providerId"]: {"max_tokens": 16}}},
                        },
                        deployment,
                        load_provider_facts(),
                        stream=stream,
                        passthrough_wins=passthrough_wins,
                        chat_host=own_wire,
                    )
                assert raised.value.issues[0].code == code

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:

        def provider_for(host: dict[str, object]) -> Provider:
            return openai_compatible(
                base_url=str(host["origin"]),
                reviewed_host=str(host["providerId"]),
                api_key="[REDACTED:api-key]",
                http_client=client,
            )

        for host in ruled:
            provider = provider_for(host)
            router = create_router(routes=[Route(provider=provider, model="fixture-upstream")])
            await respond(router, {"model": "fixture-public", "input": "hi", "maxOutputTokens": 16})
            assert sent[-1]["max_completion_tokens"] == 16
            assert "max_tokens" not in sent[-1]
            assert "reasoning_effort" not in sent[-1]
            count = len(sent)
            for namespace in [str(host["providerId"]), "openai"]:
                for cap in [{}, {"maxOutputTokens": 16}]:
                    with pytest.raises(FidelityError) as raised:
                        await respond(
                            router,
                            {
                                "model": "fixture-public",
                                "input": "hi",
                                **cap,
                                "providerOptions": {"other": {namespace: {"max_tokens": 16}}},
                            },
                        )
                    issue = raised.value.issues[0]
                    assert issue.code == code
                    assert issue.path == f"$.providerOptions.other.{namespace}.max_tokens"
                    assert "max_completion_tokens" in (issue.reason or "")
            with pytest.raises(ConfigurationError) as refused:
                await provider.chat(
                    ChatRequest(
                        model="fixture-upstream",
                        messages=[UserMessage(content="hi")],
                        provider_options={str(host["providerId"]): {"max_tokens": 16}},
                    ),
                    RequestContext(cancel=CancelToken()),
                )
            cause = refused.value.data.cause
            assert isinstance(cause, FidelityError) and cause.issues[0].code == code
            defaulted = openai_compatible(
                base_url=str(host["origin"]),
                reviewed_host=str(host["providerId"]),
                api_key="[REDACTED:api-key]",
                http_client=client,
                default_args={"max_tokens": 16},
            )
            defaulted_router = create_router(
                routes=[Route(provider=defaulted, model="fixture-upstream")]
            )
            expected = (code, f"$.providerOptions.other.{host['providerId']}.max_tokens")
            for cap in [{}, {"maxOutputTokens": 32}]:
                for stream in [False, True]:
                    canonical: dict[str, object] = {"model": "fixture-public", "input": "hi", **cap}
                    with pytest.raises(FidelityError) as raised:
                        if stream:
                            async for _ in stream_response(defaulted_router, canonical):
                                pass
                        else:
                            await respond(defaulted_router, canonical)
                    issue = raised.value.issues[0]
                    assert (issue.code, issue.path) == expected
                    assert issue.related_paths == ["$.maxOutputTokens"]
            for cap in [None, 64]:
                for stream in [False, True]:
                    chat_request = ChatRequest(
                        model="fixture-upstream",
                        messages=[UserMessage(content="hi")],
                        max_output_tokens=cap,
                    )
                    with pytest.raises(ConfigurationError) as refused:
                        if stream:
                            async for _ in stream_chat(defaulted_router, chat_request):
                                pass
                        else:
                            await chat(defaulted_router, chat_request)
                    cause = refused.value.data.cause
                    assert isinstance(cause, FidelityError)
                    assert (cause.issues[0].code, cause.issues[0].path) == expected
            assert len(sent) == count
        await provider_for(plain).chat(
            ChatRequest(
                model="fixture-upstream",
                messages=[UserMessage(content="hi")],
                provider_options={str(plain["providerId"]): {"max_tokens": 16}},
            ),
            RequestContext(cancel=CancelToken()),
        )
        # A host without the rule keeps the Chat lane's own lift into the canonical cap.
        assert sent[-1]["max_completion_tokens"] == 16
        assert "max_tokens" not in sent[-1]
        plain_defaulted = openai_compatible(
            base_url=str(plain["origin"]),
            reviewed_host=str(plain["providerId"]),
            api_key="[REDACTED:api-key]",
            http_client=client,
            default_args={"max_tokens": 16},
        )
        await respond(
            create_router(routes=[Route(provider=plain_defaulted, model="fixture-upstream")]),
            {"model": "fixture-public", "input": "hi"},
        )
        assert sent[-1]["max_tokens"] == 16


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
async def test_a_host_that_refuses_stop_or_a_none_tool_choice_is_refused_before_dispatch(
    policy: Literal["strict", "best_effort"],
) -> None:
    from tokedex.catalogue import load_provider_facts

    sent: list[dict[str, object]] = []

    def upstream(call: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(call.content))
        return httpx2.Response(
            200,
            json={"choices": [{"message": {"content": "OK"}, "finish_reason": "stop"}]},
        )

    hosts = load_provider_facts()["openAiCompatibleHosts"]
    ruled = [
        host
        for host in hosts
        if host.get("stopRefused") is True and host.get("noneToolChoiceRefused") is True
    ]
    assert ruled
    tools: list[dict[str, object]] = [
        {
            "type": "function",
            "name": "fixture_a",
            "parameters": {"type": "object", "properties": {}},
        }
    ]
    refused: list[tuple[dict[str, object], str, str]] = [
        ({"stop": ["SYNTHETIC_MARKER"]}, "stop_refused", "$.stop"),
        ({"tools": tools, "toolChoice": "none"}, "none_tool_choice_refused", "$.toolChoice"),
    ]
    # The host's own provider options, and the OpenAI bag the encoder falls back to.
    for namespace in ("{host}", "openai"):
        options_cases: list[tuple[dict[str, object], str, str]] = [
            (
                {"providerOptions": {"other": {namespace: {"stop": ["SYNTHETIC_MARKER"]}}}},
                "stop_refused",
                f"$.providerOptions.other.{namespace}.stop",
            ),
            (
                {
                    "tools": tools,
                    "providerOptions": {"other": {namespace: {"tool_choice": "none"}}},
                },
                "none_tool_choice_refused",
                f"$.providerOptions.other.{namespace}.tool_choice",
            ),
        ]
        refused += options_cases
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        for host in ruled:
            provider = openai_compatible(
                base_url=str(host["origin"]),
                reviewed_host=str(host["providerId"]),
                api_key="[REDACTED:api-key]",
                http_client=client,
            )
            router = create_router(routes=[Route(provider=provider, model="fixture-upstream")])
            options = ResponseCallOptions(fidelity=policy)
            for extra, code, path in refused:
                named = json.loads(json.dumps(extra).replace("{host}", str(host["providerId"])))
                request = {"model": "fixture-public", "input": "hi", **named}
                with pytest.raises(FidelityError) as raised:
                    await respond(router, request, options)
                issue = raised.value.issues[0]
                assert (issue.code, issue.path) == (
                    f"provider.constraint.openai_compatible.{code}",
                    path.replace("{host}", str(host["providerId"])),
                )
            assert sent == []
            # Without the refused field the same request is sent.
            await respond(
                router,
                {"model": "fixture-public", "input": "hi", "tools": tools, "toolChoice": "auto"},
                options,
            )
            assert sent[-1]["tool_choice"] == "auto"
            assert "stop" not in sent[-1]


async def test_forced_tool_choice_while_thinking_is_refused_before_dispatch() -> None:
    from tokedex.catalogue import load_provider_facts
    from tokedex.core.router import TokedexRouter

    sent: list[dict[str, object]] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        body = json.loads(request.content)
        sent.append(body)
        if body.get("tool_choice") in (None, "auto", "none"):
            message: dict[str, object] = {"content": "ready"}
            reason = "stop"
        else:
            message = {
                "content": None,
                "tool_calls": [
                    {
                        "id": "call_fixture",
                        "type": "function",
                        "function": {"name": "fixture_b", "arguments": "{}"},
                    }
                ],
            }
            reason = "tool_calls"
        return httpx2.Response(
            200, json={"choices": [{"message": message, "finish_reason": reason}]}
        )

    hosts = load_provider_facts()["openAiCompatibleHosts"]
    ruled = [host for host in hosts if host.get("requiredToolChoiceRequiresReasoningOff") is True]
    assert ruled
    plain = next(
        host
        for host in hosts
        if "requiredToolChoiceRequiresReasoningOff" not in host
        and "namedToolChoiceAsRequired" not in host
    )
    tools: list[dict[str, object]] = [
        {"type": "function", "name": name, "parameters": {"type": "object", "properties": {}}}
        for name in ("fixture_a", "fixture_b")
    ]
    named = {"type": "function", "name": "fixture_b"}

    def request(choice: object, effort: str | None) -> dict[str, object]:
        reasoning = {} if effort is None else {"reasoning": {"effort": effort}}
        return {
            "model": "fixture-public",
            "input": "hi",
            "tools": tools,
            "toolChoice": choice,
            **reasoning,
        }

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:

        def router_for(host: dict[str, object]) -> TokedexRouter:
            provider = openai_compatible(
                base_url=str(host["origin"]),
                reviewed_host=str(host["providerId"]),
                api_key="[REDACTED:api-key]",
                http_client=client,
            )
            return create_router(routes=[Route(provider=provider, model="fixture-upstream")])

        for host in ruled:
            sent.clear()
            router = router_for(host)
            for effort in [None, "low", "xhigh"]:
                with pytest.raises(FidelityError) as raised:
                    await respond(router, request("required", effort))
                issue = raised.value.issues[0]
                assert issue.code == (
                    "provider.constraint.openai_compatible.required_tool_choice_while_thinking"
                )
                assert issue.path == "$.toolChoice"
                assert 'reasoning effort "none"' in (issue.reason or "")
            assert sent == []
            # The host honours a named choice while it thinks, so it is sent as asked.
            for effort in [None, "xhigh"]:
                await respond(router, request(named, effort))
                assert sent[-1]["tool_choice"] == {
                    "type": "function",
                    "function": {"name": "fixture_b"},
                }
            for choice, wire in [
                ("required", "required"),
                (named, {"type": "function", "function": {"name": "fixture_b"}}),
            ]:
                await respond(router, request(choice, "none"))
                assert sent[-1]["tool_choice"] == wire
                assert sent[-1]["reasoning_effort"] == "none"
                assert json.dumps(sent[-1]["tools"]).count('"name": "fixture_') == 2
            for choice in ["auto", "none"]:
                await respond(router, request(choice, "xhigh"))
                assert sent[-1]["tool_choice"] == choice
                assert sent[-1]["reasoning_effort"] == "xhigh"
        await respond(router_for(plain), request("required", None))
        assert sent[-1]["tool_choice"] == "required"
        assert "reasoning_effort" not in sent[-1]
        for host in (host for host in hosts if host.get("namedToolChoiceAsRequired")):
            result = await respond(router_for(host), request(named, None))
            assert sent[-1]["tool_choice"] == "required"
            assert sent[-1]["tools"] == [
                {
                    "type": "function",
                    "function": {
                        "name": "fixture_b",
                        "parameters": {"type": "object", "properties": {}},
                    },
                }
            ]
            # The rewrite keeps the call's meaning, and the report says so.
            assert result.fidelity is not None
            assert result.fidelity.fidelity == "lossless_transform"
            assert [
                (issue.code, issue.path, issue.fidelity) for issue in result.fidelity.issues or []
            ] == [
                (
                    "provider.openai_compatible.named_tool_choice_as_required",
                    "$.toolChoice",
                    "lossless_transform",
                )
            ]
