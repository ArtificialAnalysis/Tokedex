"""Reviewed media conventions and provider file custody through public imports."""

from __future__ import annotations

import json
from typing import Any, cast

import httpx2
import pytest

from tokedex.catalogue import load_provider_facts, load_runtime
from tokedex.core import ResponseCallOptions, Route, create_router, respond
from tokedex.core.ir import FidelityError
from tokedex.providers.anthropic import anthropic
from tokedex.providers.openai_compatible import openai_compatible

Json = dict[str, Any]


def _media_inventory() -> list[tuple[Json, str, str]]:
    compiled = load_runtime()["compiled"]
    hosts = {host["providerId"]: host for host in load_provider_facts()["openAiCompatibleHosts"]}
    capabilities = {
        row["behaviorContractId"]: row["capabilityId"]
        for row in compiled["behaviorContractDefinitions"]
    }
    cases: list[tuple[Json, str, str]] = []
    for deployment in compiled["deployments"]:
        host = hosts.get(deployment["providerId"], {})
        for operation in deployment["operations"]:
            if operation["providerDialectId"] != "openai.chat-completions":
                continue
            granted = {
                capabilities[binding["behaviorContractId"]]
                for binding in operation["effectiveBehaviorBindings"]
            }
            cases.extend(
                (deployment, medium, shape)
                for medium, shape in host.get("mediaInput", {}).items()
                if "input." + medium in granted
            )
    assert cases
    return cases


MEDIA = _media_inventory()


@pytest.mark.parametrize(
    "deployment,medium,shape", MEDIA, ids=[d["deploymentId"] + "/" + kind for d, kind, _ in MEDIA]
)
@pytest.mark.parametrize("file_carrier", [False, True])
async def test_every_reviewed_host_media_convention_uses_its_exact_native_carrier(
    deployment: Json, medium: str, shape: str, file_carrier: bool
) -> None:
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200, json={"choices": [{"message": {"content": "ready"}, "finish_reason": "stop"}]}
        )

    mime = "audio/wav" if medium == "audio" else "video/mp4"
    part: Json = {
        "type": "input_file" if file_carrier else "input_" + medium,
        "source": {"type": "base64", "mediaType": mime, "data": "AQID"},
    }
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = openai_compatible(
            reviewed_host=deployment["providerId"],
            base_url=deployment["providerApiOrigin"],
            api_key="fixture",
            http_client=client,
        )
        router = create_router(
            routes=[Route(provider=provider, model=deployment["upstreamModelId"])]
        )
        await respond(
            router,
            {"model": "caller", "input": [{"type": "message", "role": "user", "content": [part]}]},
            ResponseCallOptions(fidelity="strict"),
        )
    assert len(sent) == 1
    native = sent[0]["messages"][0]["content"][0]
    url = "data:" + mime + ";base64,AQID"
    expected = {
        "input-audio": {"type": "input_audio", "input_audio": {"data": "AQID", "format": "wav"}},
        "input-audio-data-url": {"type": "input_audio", "input_audio": {"data": url}},
        "audio-url": {"type": "audio_url", "audio_url": {"url": url}},
        "video-url": {"type": "video_url", "video_url": {"url": url}},
    }[shape]
    assert native == expected


@pytest.mark.parametrize("foreign", [False, True])
@pytest.mark.parametrize("kind", ["input_image", "input_file"])
async def test_anthropic_file_ids_keep_owner_and_require_the_files_api_beta(
    foreign: bool, kind: str
) -> None:
    deployment = next(
        d for d in load_runtime()["compiled"]["deployments"] if d["providerId"] == "anthropic"
    )
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(
            200,
            json={
                "id": "fixture",
                "type": "message",
                "role": "assistant",
                "model": deployment["upstreamModelId"],
                "content": [{"type": "text", "text": "ready"}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 1, "output_tokens": 1},
            },
        )

    request: Json = {
        "model": "caller",
        "maxOutputTokens": 32,
        "input": [
            {
                "type": "message",
                "role": "user",
                "content": [
                    {
                        "type": kind,
                        "source": {
                            "type": "file_id",
                            "fileId": "file_fixture",
                            "provider": "openai" if foreign else "anthropic",
                            "mediaType": "image/png"
                            if kind == "input_image"
                            else "application/pdf",
                        },
                    }
                ],
            }
        ],
    }
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        headers = {
            "AnThRoPiC-BeTa": "raw-fixture-beta",
            "AnThRoPiC-VeRsIoN": "raw-fixture-version",
            "X-Api-Key": "raw-fixture-key",
            "AuThOrIzAtIoN": "raw-fixture-auth",
            "CoNtEnT-TyPe": "text/plain",
            "X-Fixture": " \toriginal\t ",
            "x-fixture": "second",
        }
        provider = anthropic(
            api_key="fixture",
            headers=headers,
            anthropic_beta=["configured-fixture-beta"],
            http_client=client,
        )
        headers["X-Fixture"] = "mutated"
        router = create_router(
            routes=[Route(provider=provider, model=deployment["upstreamModelId"])]
        )
        if foreign:
            with pytest.raises(FidelityError) as caught:
                await respond(router, request)
            assert any(
                issue.code == "provider.file_reference.foreign_owner"
                for issue in caught.value.issues
            )
        else:
            await respond(router, request)
    assert len(sent) == (0 if foreign else 1)
    if sent:
        assert sent[0].headers["anthropic-beta"].split(",") == [
            "configured-fixture-beta",
            "files-api-2025-04-14",
        ]
        assert sent[0].headers["anthropic-version"] == "2023-06-01"
        assert sent[0].headers["x-api-key"] == "fixture"
        assert "authorization" not in sent[0].headers
        assert sent[0].headers["content-type"] == "application/json"
        assert sent[0].headers["x-fixture"] == "original, second"
        assert json.loads(sent[0].content)["messages"][0]["content"][0]["source"] == {
            "type": "file",
            "file_id": "file_fixture",
        }


@pytest.mark.parametrize("factory", ["openai", "anthropic", "google", "compatible", "xai"])
@pytest.mark.parametrize("headers", [{"bad name": "fixture"}, {"x-fixture": "bad\r\nvalue"}])
async def test_provider_factories_refuse_invalid_static_headers_before_dispatch(
    factory: str, headers: dict[str, str]
) -> None:
    from tokedex.core import ConfigurationError
    from tokedex.providers.google import google
    from tokedex.providers.openai import openai
    from tokedex.providers.openai_compatible import xai

    calls: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        calls.append(request)
        raise AssertionError("invalid static headers must fail during provider construction")

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        with pytest.raises(ConfigurationError) as caught:
            if factory == "compatible":
                openai_compatible(
                    base_url="https://fixture.invalid", headers=headers, http_client=client
                )
            elif factory == "xai":
                xai(api_key="fixture", api="responses", headers=headers, http_client=client)
            else:
                {"openai": openai, "anthropic": anthropic, "google": google}[factory](
                    api_key="fixture", headers=headers, http_client=client
                )
        assert caught.value.data.subkind == "InvalidConfig"
        assert caught.value.data.message.endswith("headers must be valid HTTP headers")
    assert calls == []


@pytest.mark.parametrize(
    "options",
    [{"anthropic_version": " "}, {"anthropic_beta": ["invalid,token"]}],
)
async def test_anthropic_dedicated_headers_reject_invalid_configuration(options: Json) -> None:
    from tokedex.core import ConfigurationError

    async with httpx2.AsyncClient() as client:
        with pytest.raises(ConfigurationError) as caught:
            anthropic(api_key="fixture", http_client=client, **options)
    assert caught.value.data.subkind == "InvalidConfig"


@pytest.mark.parametrize("stream", [False, True])
async def test_provider_errors_scrub_the_static_header_snapshot(stream: bool) -> None:
    from tokedex.core import ProviderError, stream_response

    deployment = next(
        d for d in load_runtime()["compiled"]["deployments"] if d["providerId"] == "anthropic"
    )
    configured = {"version": "fixture-private-version", "beta": "fixture-private-beta"}
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(
            400,
            json={
                "error": {
                    "type": "invalid_request_error",
                    "message": "fixture error echoes " + " and ".join(configured.values()),
                }
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = anthropic(
            api_key="fixture-key",
            anthropic_version=configured["version"],
            anthropic_beta=[configured["beta"]],
            http_client=client,
        )
        router = create_router(
            routes=[Route(provider=provider, model=deployment["upstreamModelId"])]
        )
        request: Json = {"model": "caller", "input": "hello", "maxOutputTokens": 32}
        with pytest.raises(ProviderError) as caught:
            if stream:
                _ = [event async for event in stream_response(router, request)]
            else:
                await respond(router, request)
    assert len(sent) == 1
    assert sent[0].headers["anthropic-version"] == configured["version"]
    assert sent[0].headers["anthropic-beta"] == configured["beta"]
    assert all(value not in str(caught.value.data) for value in configured.values())


@pytest.mark.parametrize("is_error", [None, False, True])
async def test_anthropic_tool_result_preserves_explicit_error_state(is_error: bool | None) -> None:
    deployment = next(
        d for d in load_runtime()["compiled"]["deployments"] if d["providerId"] == "anthropic"
    )
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200,
            json={
                "id": "fixture",
                "type": "message",
                "role": "assistant",
                "content": [{"type": "text", "text": "ready"}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 1, "output_tokens": 1},
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        router = create_router(
            routes=[
                Route(
                    provider=anthropic(api_key="fixture", http_client=client),
                    model=deployment["upstreamModelId"],
                )
            ]
        )
        await respond(
            router,
            {
                "model": "caller",
                "maxOutputTokens": 32,
                "input": [
                    {
                        "type": "function_call",
                        "callId": "fixture-call",
                        "callIdSource": "provider",
                        "assistantMessageId": "fixture-turn",
                        "name": "lookup",
                        "arguments": "{}",
                    },
                    {
                        "type": "function_call_output",
                        "callId": "fixture-call",
                        "output": "ready",
                        "isError": is_error,
                    },
                ],
            },
        )
    result = sent[0]["messages"][-1]["content"][0]
    assert len(sent) == 1 and result["type"] == "tool_result"
    if is_error is None:
        assert "is_error" not in result
    else:
        assert result["is_error"] is is_error


@pytest.mark.parametrize("target", ["reviewed", "reviewed-alias", "unreviewed-alias", "foreign"])
@pytest.mark.parametrize("listed", [True, False])
async def test_reviewed_provider_file_url_cannot_escape_its_owner(
    target: str, listed: bool
) -> None:
    from tokedex.providers.openai import openai

    facts = load_provider_facts()
    scheme, owner = next(iter(facts["providerFileUrlSchemes"].items()))
    host = next(row for row in facts["openAiCompatibleHosts"] if row["providerId"] == owner)
    compiled = load_runtime()["compiled"]

    # Only a deployment that admits image input can carry the image part.
    def admits_image(row: Json) -> bool:
        capabilities = {
            definition["behaviorContractId"]: definition["capabilityId"]
            for definition in compiled["behaviorContractDefinitions"]
        }
        return any(
            capabilities[binding["behaviorContractId"]] == "input.image"
            for operation in row["operations"]
            for binding in operation.get("effectiveBehaviorBindings", [])
        )

    deployment = next(
        row
        for row in compiled["deployments"]
        if row["providerId"] == host["providerId"] and admits_image(row)
    )
    dispatched: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        dispatched.append(json.loads(request.content))
        return httpx2.Response(
            200, json={"choices": [{"message": {"content": "ready"}, "finish_reason": "stop"}]}
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = (
            openai(
                api_key="fixture",
                api="chat_completions",
                input_modalities=["image"],
                http_client=client,
            )
            if target == "foreign"
            else openai_compatible(
                base_url="https://fixture.invalid",
                name=owner,
                input_modalities=["image"],
                api_key="fixture",
                http_client=client,
            )
            if target == "unreviewed-alias"
            else openai_compatible(
                base_url=host["origin"],
                reviewed_host=host["providerId"],
                name="fixture-alias" if target == "reviewed-alias" else None,
                input_modalities=["image"],
                api_key="fixture",
                http_client=client,
            )
        )
        router = create_router(
            routes=[
                Route(
                    provider=provider,
                    model=deployment["upstreamModelId"] if listed else "fixture-unlisted",
                )
            ]
        )
        request: Json = {
            "model": "fixture",
            "input": [
                {
                    "type": "message",
                    "role": "user",
                    "content": [
                        {
                            "type": "input_image",
                            "source": {"type": "url", "url": f"{scheme}://fixture-owned-file"},
                        }
                    ],
                }
            ],
        }
        foreign = target in {"foreign", "unreviewed-alias"}
        if foreign:
            with pytest.raises(FidelityError) as caught:
                await respond(router, request)
            assert caught.value.issues[0].code == "provider.file_reference.foreign_owner"
        else:
            await respond(router, request)
    assert len(dispatched) == (0 if foreign else 1)
    if dispatched:
        assert (
            dispatched[0]["messages"][0]["content"][0]["image_url"]["url"]
            == f"{scheme}://fixture-owned-file"
        )


@pytest.mark.parametrize("family", ["anthropic", "google"])
async def test_canonical_data_urls_are_inline_across_native_protocols(family: str) -> None:
    from tokedex.providers.google import google

    deployment = next(
        row for row in load_runtime()["compiled"]["deployments"] if row["providerId"] == family
    )
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        raw: Json = (
            {
                "id": "fixture",
                "type": "message",
                "role": "assistant",
                "model": deployment["upstreamModelId"],
                "content": [{"type": "text", "text": "ready"}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 1, "output_tokens": 1},
            }
            if family == "anthropic"
            else {
                "responseId": "fixture",
                "modelVersion": deployment["upstreamModelId"],
                "candidates": [
                    {
                        "content": {"role": "model", "parts": [{"text": "ready"}]},
                        "finishReason": "STOP",
                    }
                ],
            }
        )
        return httpx2.Response(200, json=raw)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = (anthropic if family == "anthropic" else google)(
            api_key="fixture", http_client=client
        )
        router = create_router(
            routes=[Route(provider=provider, model=deployment["upstreamModelId"])]
        )
        await respond(
            router,
            {
                "model": "fixture",
                "input": [
                    {
                        "type": "message",
                        "role": "user",
                        "content": [
                            {
                                "type": "input_image",
                                "source": {
                                    "type": "url",
                                    "url": "data:image/png;charset=UTF-8;base64,AQID",
                                },
                            }
                        ],
                    }
                ],
            },
        )
    assert len(sent) == 1
    part = (
        sent[0]["messages"][0]["content"][0]
        if family == "anthropic"
        else sent[0]["contents"][0]["parts"][0]
    )
    assert part == (
        {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "AQID"}}
        if family == "anthropic"
        else {"inlineData": {"mimeType": "image/png", "data": "AQID"}}
    )


@pytest.mark.parametrize("carrier", ["system", "tool", "text", "image", "file", "definition"])
async def test_flat_cache_markers_reach_native_messages_without_mutating_inputs(
    carrier: str,
) -> None:
    from dataclasses import replace

    from pydantic import BaseModel

    from tokedex.core import CancelToken, ChatRequest, RequestContext, tool

    class Arguments(BaseModel):
        pass

    marker: Json = {
        "type": "prompt_cache_breakpoint",
        "ttl": "1h",
        "extensions": {
            "anthropic.messages": {"fixture_hint": "retained"},
            "fixture.cache": {"label": "not forwarded"},
        },
    }
    messages: list[Json] = [{"role": "user", "content": "hello"}]
    definitions = [tool("lookup", "Lookup", parameters=Arguments)]
    if carrier == "system":
        messages.insert(0, {"role": "system", "content": "cached", "promptCacheBreakpoint": marker})
    elif carrier == "tool":
        messages = [
            {
                "role": "assistant",
                "content": "",
                "toolCalls": [{"id": "fixture-call", "name": "lookup", "arguments": {}}],
            },
            {
                "role": "tool",
                "toolCallId": "fixture-call",
                "content": "cached",
                "promptCacheBreakpoint": marker,
            },
            *messages,
        ]
    elif carrier == "definition":
        from tokedex.core.ir import PromptCacheBreakpoint

        definitions = [
            replace(
                definitions[0], prompt_cache_breakpoint=PromptCacheBreakpoint.model_validate(marker)
            )
        ]
    else:
        part: Json = {"type": carrier, "promptCacheBreakpoint": marker}
        if carrier == "text":
            part["text"] = "cached"
        else:
            part["source"] = {"type": "base64", "mediaType": "image/png", "data": "AQID"}
        messages[0]["content"] = [part]
    deployment = next(
        d for d in load_runtime()["compiled"]["deployments"] if d["providerId"] == "anthropic"
    )
    request = ChatRequest.model_validate(
        {
            "model": deployment["upstreamModelId"],
            "messages": messages,
            "tools": definitions,
            "maxOutputTokens": 32,
        }
    )
    before = request.model_dump(by_alias=True, exclude_none=True)
    sent: list[Json] = []

    def upstream(value: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(value.content))
        return httpx2.Response(
            200,
            json={
                "id": "fixture",
                "type": "message",
                "role": "assistant",
                "content": [{"type": "text", "text": "ready"}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 1, "output_tokens": 1},
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = anthropic(api_key="fixture", http_client=client)
        response = await provider.chat(request, RequestContext(cancel=CancelToken()))
    assert response.text == "ready" and len(sent) == 1
    assert request.model_dump(by_alias=True, exclude_none=True) == before

    def controls(value: Any) -> list[Json]:
        if isinstance(value, list):
            return [control for child in cast(list[Any], value) for control in controls(child)]
        if isinstance(value, dict):
            return (
                [value["cache_control"]]
                if "cache_control" in value
                else [
                    control for child in cast(Json, value).values() for control in controls(child)
                ]
            )
        return []

    assert controls(sent[0]) == [{"type": "ephemeral", "ttl": "1h", "fixture_hint": "retained"}]


@pytest.mark.parametrize("flat", [False, True])
@pytest.mark.parametrize(
    "shape", ["carried", "collision", "no_mode", "adaptive_budget", "missing_budget", "effort_none"]
)
async def test_anthropic_reasoning_extensions_reach_the_provider_admission_boundary(
    flat: bool, shape: str
) -> None:
    from tokedex.core import (
        CancelToken,
        ChatRequest,
        ConfigurationError,
        ReasoningConfig,
        RequestContext,
        UserMessage,
    )

    deployment = next(
        d for d in load_runtime()["compiled"]["deployments"] if d["providerId"] == "anthropic"
    )
    sent: list[Json] = []

    def upstream(value: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(value.content))
        return httpx2.Response(
            200,
            json={
                "id": "fixture",
                "type": "message",
                "role": "assistant",
                "content": [{"type": "text", "text": "ready"}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 1, "output_tokens": 1},
            },
        )

    reasoning: Json = {
        "budgetTokens": 1024,
        "display": "omitted",
        "extensions": {"anthropic.messages": {"fixture_hint": "retained"}},
    }
    if shape == "collision":
        reasoning["extensions"]["anthropic.messages"]["budget_tokens"] = 2048
    elif shape == "no_mode":
        reasoning.pop("budgetTokens")
        reasoning.pop("display")
    elif shape == "adaptive_budget":
        reasoning["mode"] = "adaptive"
    elif shape == "missing_budget":
        reasoning.pop("budgetTokens")
        reasoning["mode"] = "manual"
    elif shape == "effort_none":
        reasoning["effort"] = "none"
    request = ChatRequest(
        model=deployment["upstreamModelId"],
        messages=[UserMessage(content="hello")],
        max_output_tokens=4096,
        reasoning=ReasoningConfig.model_validate(reasoning),
    )
    before = request.model_dump(by_alias=True, exclude_none=True)
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = anthropic(api_key="fixture", http_client=client)
        if flat:
            operation = provider.chat(
                request, RequestContext(cancel=CancelToken(), fidelity="strict")
            )
        else:
            operation = respond(
                create_router(
                    routes=[Route(provider=provider, model=deployment["upstreamModelId"])]
                ),
                {
                    "model": "caller",
                    "input": "hello",
                    "maxOutputTokens": 4096,
                    "reasoning": reasoning,
                },
            )
        if shape == "carried":
            await operation
        else:
            with pytest.raises(ConfigurationError if flat else FidelityError) as caught:
                await operation
            cause = caught.value.__cause__ if flat else caught.value
            assert isinstance(cause, FidelityError)
            assert cause.phase == "request"
            expected = {
                "collision": "$.reasoning.extensions.anthropic.messages.budget_tokens",
                "no_mode": "$.reasoning.extensions.anthropic.messages",
                "adaptive_budget": "$.reasoning",
                "missing_budget": "$.reasoning.budgetTokens",
                "effort_none": "$.reasoning.budgetTokens",
            }[shape]
            assert any(issue.path == expected for issue in cause.issues)
    assert len(sent) == (1 if shape == "carried" else 0)
    if sent:
        assert sent[0]["thinking"] == {
            "type": "enabled",
            "budget_tokens": 1024,
            "display": "omitted",
            "fixture_hint": "retained",
        }
    assert request.model_dump(by_alias=True, exclude_none=True) == before


@pytest.mark.parametrize("model,wire", load_provider_facts()["anthropic"]["messagesWire"])
async def test_reviewed_anthropic_paired_adaptive_budget_uses_its_native_thinking_mode(
    model: str, wire: Json
) -> None:
    sent: list[Json] = []

    def upstream(value: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(value.content))
        return httpx2.Response(
            200,
            json={
                "id": "fixture",
                "type": "message",
                "role": "assistant",
                "content": [{"type": "text", "text": "ready"}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 1, "output_tokens": 1},
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = anthropic(api_key="fixture", http_client=client)
        await respond(
            create_router(routes=[Route(provider=provider, model=model)]),
            {
                "model": "caller",
                "input": "hello",
                "maxOutputTokens": 4096,
                "reasoning": {
                    "mode": "adaptive",
                    "extensions": {
                        "anthropic.messages": {"budget_tokens": 1024, "fixture_hint": "retained"}
                    },
                },
            },
        )
    assert len(sent) == 1
    assert sent[0]["thinking"] == {
        **(
            {"type": "adaptive"}
            if wire["adaptiveThinking"] == "accepted"
            else {"type": "enabled", "budget_tokens": 1024}
        ),
        "fixture_hint": "retained",
    }


@pytest.mark.parametrize("strict", ["omitted", None, False, True])
async def test_flat_response_schema_preserves_nullable_strict_and_description(strict: Any) -> None:
    from tokedex.core import CancelToken, ChatRequest, RequestContext
    from tokedex.providers.openai import openai

    sent: list[Json] = []

    def upstream(value: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(value.content))
        return httpx2.Response(
            200,
            json={"choices": [{"message": {"content": "ready"}, "finish_reason": "stop"}]},
        )

    schema: Json = {"type": "object", "properties": {}}
    fmt: Json = {"jsonSchema": schema, "description": "fixture schema"}
    if strict != "omitted":
        fmt["strict"] = strict
    request = ChatRequest.model_validate(
        {
            "model": "fixture",
            "messages": [{"role": "user", "content": "hello"}],
            "responseFormat": fmt,
        }
    )
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        await openai(api_key="fixture", http_client=client).chat(
            request, RequestContext(cancel=CancelToken())
        )
    assert len(sent) == 1
    native = sent[0]["response_format"]["json_schema"]
    assert ("strict" in native) == (strict != "omitted")
    if strict != "omitted":
        assert native["strict"] is strict
    assert native == {
        "name": "response",
        "schema": schema,
        "description": "fixture schema",
        **({"strict": strict} if strict != "omitted" else {}),
    }


@pytest.mark.parametrize("display", ["absent", None, "omitted", "summarized"])
async def test_flat_reasoning_display_preserves_null_and_omission(display: Any) -> None:
    from tokedex.core import (
        CancelToken,
        ChatRequest,
        ReasoningConfig,
        RequestContext,
        UserMessage,
    )

    model = load_provider_facts()["anthropic"]["messagesWire"][0][0]
    sent: list[Json] = []

    def upstream(value: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(value.content))
        return httpx2.Response(
            200,
            json={
                "id": "fixture",
                "type": "message",
                "role": "assistant",
                "content": [{"type": "text", "text": "ready"}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 1, "output_tokens": 1},
            },
        )

    reasoning: Json = {"budgetTokens": 1024}
    if display != "absent":
        reasoning["display"] = display
    request = ChatRequest(
        model=model,
        messages=[UserMessage(content="hello")],
        max_output_tokens=4096,
        reasoning=ReasoningConfig.model_validate(reasoning),
    )
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        await anthropic(api_key="fixture", http_client=client).chat(
            request, RequestContext(cancel=CancelToken())
        )
    assert len(sent) == 1
    assert sent[0]["thinking"] == {
        "type": "enabled",
        "budget_tokens": 1024,
        **({"display": display} if display != "absent" else {}),
    }


@pytest.mark.parametrize("cached", ["omitted", None, "object"])
@pytest.mark.parametrize("strict", [None, False, True])
async def test_caller_authored_tool_preserves_cached_schema_and_strict_presence(
    cached: str | None, strict: bool | None
) -> None:
    from pydantic import BaseModel

    from tokedex.core import (
        CancelToken,
        ChatRequest,
        ConfigurationError,
        RequestContext,
        ToolDef,
        UserMessage,
    )
    from tokedex.providers.openai import openai

    class Arguments(BaseModel):
        value: str

    schema: Json = {"type": "object", "properties": {"value": {"type": "string"}}}
    options: Json = {}
    if cached != "omitted":
        options["json_schema"] = schema if cached == "object" else None
    if strict is not None:
        options["strict_compatible"] = strict
    definition = ToolDef(name="lookup", description="Lookup", parameters=Arguments, **options)
    request = ChatRequest(
        model="fixture", messages=[UserMessage(content="hello")], tools=[definition]
    )
    sent: list[Json] = []

    def upstream(value: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(value.content))
        return httpx2.Response(
            200,
            json={"choices": [{"message": {"content": "ready"}, "finish_reason": "stop"}]},
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        operation = openai(api_key="fixture", http_client=client).chat(
            request, RequestContext(cancel=CancelToken())
        )
        if cached is None:
            with pytest.raises(ConfigurationError) as caught:
                await operation
            cause = caught.value.__cause__
            assert isinstance(cause, FidelityError)
            assert any(
                issue.code == "provider.tool_schema.input_schema_non_null_required"
                for issue in cause.issues
            )
        else:
            await operation
    assert len(sent) == (0 if cached is None else 1)
    if sent:
        assert sent[0]["tools"] == [
            {
                "type": "function",
                "function": {
                    "name": "lookup",
                    "description": "Lookup",
                    **({"parameters": schema} if cached == "object" else {}),
                    **({"strict": strict} if strict is not None else {}),
                },
            }
        ]


def test_file_scheme_match_is_anchored_and_ascii_case_insensitive() -> None:
    from tokedex.codecs.input_sources import provider_file_url_owner

    for scheme, owner in load_provider_facts()["providerFileUrlSchemes"].items():
        assert provider_file_url_owner(f"{scheme.upper()}://fixture") == owner
        for url in (
            f"{scheme}x://fixture",
            f"{scheme}:/fixture",
            f"https://host/{scheme}://fixture",
            f" {scheme}://fixture",
        ):
            assert provider_file_url_owner(url) is None


def test_file_origin_match_covers_every_path_and_no_lookalike() -> None:
    from tokedex.codecs.input_sources import carries_file_references, provider_file_url_owner

    origins = load_provider_facts()["providerFileUrlOrigins"]
    assert origins
    for origin, owner in origins.items():
        host = origin.removeprefix("https://")
        for url in (
            f"{origin}/v1beta/files/fixture",
            f"{origin}/v1/files/fixture",
            f"https://{host.upper()}/anything",
            f"https://user@{host}/v1beta/files/fixture",
            f"https://{host}:443/v1beta/files/fixture",
        ):
            assert provider_file_url_owner(url) == owner, url
        for url in (
            f"http://{host}/v1beta/files/fixture",
            f"https://{host}.lookalike.test/v1beta/files/fixture",
            f"https://{host}:8443/v1beta/files/fixture",
            f"https://{host}@lookalike.test/fixture",
            f"https://lookalike.test/{host}/fixture",
        ):
            assert provider_file_url_owner(url) is None, url
        reference = {"part": "input_video", "kind": "video", "carrier": "url", "provider": owner}
        assert carries_file_references(owner, "google.generate-content", [reference])
        assert not carries_file_references(owner, "openai.responses", [reference])
        assert not carries_file_references("fixture-host", "google.generate-content", [reference])
