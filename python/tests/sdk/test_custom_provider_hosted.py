"""A custom model on a catalogue provider: its API, key and provider id, as TypeScript serves it."""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from dataclasses import replace
from typing import Any

import httpx2
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

from tokedex import AsyncRouter, ProviderNotServedError, Router, RouterCustomModel, Served
from tokedex.catalogue import content_digest, load_runtime
from tokedex.core.errors import NetworkError, ProviderError
from tokedex.core.ir import FidelityDecision, FidelityError, FidelityPolicy
from tokedex.engine import GatewayError
from tokedex.engine.custom import CustomModelPrice
from tokedex.providers import bedrock_converse
from tokedex.sdk._native_request_types import (
    ChatCompletionRequestMessages,
    GeminiRequestTools,
    InputGeminiContent,
)

UPSTREAM = "unlisted-upstream-model"


def completion(model: str) -> dict[str, Any]:
    return {
        "id": "chatcmpl-hosted",
        "object": "chat.completion",
        "created": 1,
        "model": model,
        "choices": [
            {
                "index": 0,
                "finish_reason": "stop",
                "message": {"role": "assistant", "content": "hosted"},
            }
        ],
        "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
    }


def approved_by_every_chat_operation(
    deployments: list[dict[str, Any]], provider: str, approvals: tuple[tuple[str, str], ...]
) -> bool:
    """Each (client API, loss) is approved for every model on the provider's Chat API."""
    operations = [
        operation
        for deployment in deployments
        if deployment["providerId"] == provider
        for operation in deployment["operations"]
        if operation["providerDialectId"] == "openai.chat-completions"
    ]
    return bool(operations) and all(
        set(approvals)
        <= {
            (decision["clientDialectId"], decision["degradationId"])
            for decision in operation["fidelityAdmission"]["degradationDecisions"]
        }
        for operation in operations
    )


def chat_efforts(runtime: dict[str, Any], template: dict[str, Any]) -> set[str]:
    """The selected Chat adapter's reviewed ceiling for this test's provider."""
    registries = runtime["registries"]
    reference = template["adapterManifestRef"]
    adapter = next(
        row
        for row in registries["adapter"]["manifests"]
        if all(row[field] == value for field, value in reference.items())
    )
    operation = next(
        row
        for row in adapter["operations"]
        if row["providerDialectId"] == "openai.chat-completions"
    )
    domain_ids = {
        parameter["parameterDomainId"]
        for binding in operation["behaviorCeiling"]
        for parameter in binding["parameterBindings"]
        if parameter["parameterId"] == "reasoning.effort"
    }
    return {
        effort
        for domain in registries["behaviorContract"]["parameterDomains"]
        if domain["parameterDomainId"] in domain_ids and domain["domain"]["kind"] == "enum"
        for effort in domain["domain"]["values"]
    }


def hosting_provider(
    *approvals: tuple[str, str],
    carrying: str | None = None,
    domain: set[str] | None = None,
    exclude: frozenset[str] = frozenset(),
) -> tuple[str, str, str]:
    """A provider whose reviewed Chat API can host a custom model, its key name and origin.

    With ``approvals``, one whose every Chat model is approved for each of those losses, so a
    custom model on it shares them.
    """
    runtime = load_runtime()
    deployments = runtime["compiled"]["deployments"]
    for provider in sorted({deployment["providerId"] for deployment in deployments}):
        if provider in exclude:
            continue
        if approvals and not approved_by_every_chat_operation(deployments, provider, approvals):
            continue
        model = RouterCustomModel(
            "team/hosted",
            provider=provider,
            upstream_model=UPSTREAM,
            protocol="openai.chat-completions",
        )
        try:
            AsyncRouter(credentials={}, custom_models=[model])
        except ValueError:
            continue
        template = next(
            (
                deployment
                for deployment in deployments
                if deployment["providerId"] == provider
                and "slots" not in deployment
                and any(
                    operation["providerDialectId"] == "openai.chat-completions"
                    for operation in deployment["operations"]
                )
            ),
            None,
        )
        if template is None:
            continue
        if carrying is not None or domain is not None:
            efforts = chat_efforts(runtime, template)
            if (carrying is not None and carrying not in efforts) or (
                domain is not None and domain != efforts
            ):
                continue
        return (
            provider,
            template["credentialResolverRef"]["reference"],
            template["providerApiOrigin"],
        )
    raise AssertionError("no installed provider can host a custom model on Chat Completions")


@pytest.mark.parametrize(
    ("first_price", "second_price", "winner"),
    [
        ({"input": "0.2", "output": "0.3"}, {"input": "0.1", "output": "0.6"}, 0),
        ({"input": "1", "output": "9"}, {"input": "2", "output": "4"}, 1),
        ({"input": "9999999.999999", "output": "0"}, {"input": "9999999.999998", "output": "0"}, 1),
        (None, {"free": True}, 1),
        ({"input": "0.000001", "output": "0"}, {"free": True}, 1),
        (None, None, 0),
    ],
)
async def test_shared_hosted_alias_orders_exact_prices_per_client_api(
    first_price: CustomModelPrice | None, second_price: CustomModelPrice | None, winner: int
) -> None:
    first, first_key, _ = hosting_provider()
    second, second_key, _ = hosting_provider(exclude=frozenset({first}))
    hosted = [
        RouterCustomModel(
            "team/shared",
            provider=provider,
            upstream_model=f"fixture-member-{index}",
            protocol="openai.chat-completions",
            price=price,
        )
        for index, (provider, price) in enumerate(((first, first_price), (second, second_price)))
    ]
    sent: list[tuple[str, str | None]] = []
    served: list[Served] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        model = json.loads(request.content)["model"]
        sent.append((model, request.headers.get("authorization")))
        return httpx2.Response(200, json=completion(model))

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        AsyncRouter(
            credentials={first_key: "first", second_key: "second"},
            custom_models=list(reversed(hosted)),
            http_client=client,
        ) as router,
    ):
        await router.responses.create(
            model="team/shared", input="hi", store=False, on_served=served.append
        )
        assert served[-1].provider == (first, second)[winner]
        assert sent[-1] == (f"fixture-member-{winner}", f"Bearer {('first', 'second')[winner]}")
        await router.responses.create(
            model="team/shared",
            input="hi",
            store=False,
            provider_order=[(first, second)[1 - winner]],
            on_served=served.append,
        )
        assert served[-1].provider == (first, second)[1 - winner]
        await router.responses.create(
            model="team/shared",
            input="hi",
            store=False,
            provider_order=[(first, second)[1 - winner]],
            providers=[(first, second)[winner]],
            on_served=served.append,
        )
        assert served[-1].provider == (first, second)[winner]
        assert len(sent) == 3
        rows = [row for row in await router.models.list() if row.id == "team/shared"]
        assert sorted(row.client_dialect_id for row in rows) == [
            "anthropic.messages",
            "openai.chat-completions",
            "openai.responses",
        ]
        assert {row.trust for row in rows} == {"unreviewed"}


@pytest.mark.parametrize(
    "price",
    [
        {"input": "0", "output": "0"},
        {"input": "00.1", "output": "1"},
        {"input": "0.0000001", "output": "1"},
        {"input": "1e-6", "output": "1"},
        {"input": "10000000", "output": "1"},
        {"input": 0.1, "output": "1"},
        {"free": False},
        {"free": True, "input": "1", "output": "1"},
        {"input": "1"},
    ],
)
def test_invalid_hosted_prices_are_rejected(price: Any) -> None:
    with pytest.raises(ValueError, match="price|explicit free"):
        RouterCustomModel("team/shared", provider="provider", upstream_model=UPSTREAM, price=price)


def test_shared_hosted_alias_refuses_duplicate_provider_server_overlap_and_listed_conflict() -> (
    None
):
    hosted = RouterCustomModel("team/shared", provider="first", upstream_model=UPSTREAM)
    for conflict in (
        hosted,
        RouterCustomModel("team/shared", "https://fixture.invalid"),
        replace(hosted, provider="second", listed=False),
    ):
        with pytest.raises(ValueError, match="distinct hosted providers and matching listed"):
            AsyncRouter(credentials={}, custom_models=[hosted, conflict])
    with pytest.raises(ValueError, match="only a provider-hosted custom model"):
        RouterCustomModel("team/server", "https://fixture.invalid", price={"free": True})


async def test_a_provider_hosted_model_is_served_by_its_provider_with_the_catalogue_key() -> None:
    provider, key, origin = hosting_provider()
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(200, json=completion(UPSTREAM))

    model = RouterCustomModel(
        "team/hosted",
        provider=provider,
        upstream_model=UPSTREAM,
        protocol="openai.chat-completions",
    )
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        AsyncRouter(
            credentials={key: "provider-key"}, custom_models=[model], http_client=client
        ) as router,
    ):
        response = await router.chat.completions.create(
            model="team/hosted", messages=[{"role": "user", "content": "hi"}], providers=[provider]
        )
        assert response.choices[0].message.content == "hosted"
        with pytest.raises(ProviderNotServedError) as refused:
            await router.chat.completions.create(
                model="team/hosted",
                messages=[{"role": "user", "content": "hi"}],
                providers=["another-provider"],
            )
        assert list(refused.value.providers) == [provider]
    assert len(sent) == 1
    assert str(sent[0].url).startswith(origin)
    assert sent[0].headers["authorization"] == "Bearer provider-key"
    assert json.loads(sent[0].content)["model"] == UPSTREAM


@pytest.mark.parametrize("exchange", [False, True])
@pytest.mark.parametrize("grouped", [False, True])
async def test_provider_hosted_gemini_uses_the_reviewed_model_path_and_auth(
    exchange: bool, grouped: bool
) -> None:
    deployment, operation = next(
        (candidate, operation)
        for candidate in load_runtime()["compiled"]["deployments"]
        if candidate["enabled"]
        for operation in candidate["operations"]
        if operation["providerDialectId"] == "google.generate-content"
        and bool(operation.get("authProfile", {}).get("type") == "oauth2-jwt-bearer") == exchange
    )
    key = deployment["credentialResolverRef"]["reference"]
    credentials = {key: "fixture-google-key"}
    token_url = operation.get("authProfile", {}).get("tokenEndpoint")
    if exchange:
        project = deployment["slotResolverRefs"]["project"]["reference"]
        credentials[project] = "fixture-project"
        private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        credentials[key] = json.dumps(
            {
                "type": "service_account",
                "private_key_id": "fixture-key-id",
                "client_email": "fixture-robot@fixture-project.iam.gserviceaccount.example",
                "private_key": private_key.private_bytes(
                    serialization.Encoding.PEM,
                    serialization.PrivateFormat.PKCS8,
                    serialization.NoEncryption(),
                ).decode(),
            }
        )

    sent: list[httpx2.Request] = []
    signature = "c2lnbmVk"

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        if str(request.url) == token_url:
            assert b"assertion=" in request.content
            return httpx2.Response(200, json={"access_token": "fixture-token", "expires_in": 3600})
        parts: list[dict[str, Any]]
        if len(json.loads(request.content)["contents"]) == 1:
            parts = [
                {
                    "functionCall": {"id": "call_fixture", "name": "lookup", "args": {}},
                    "thoughtSignature": signature,
                }
            ]
        else:
            assert signature.encode() in request.content
            parts = [{"text": "hosted"}]
        return httpx2.Response(
            200,
            json={
                "candidates": [
                    {
                        "content": {"role": "model", "parts": parts},
                        "finishReason": "STOP",
                    }
                ],
                "usageMetadata": {
                    "promptTokenCount": 3,
                    "candidatesTokenCount": 2,
                    "totalTokenCount": 5,
                },
            },
        )

    model = RouterCustomModel(
        "team/hosted-gemini",
        provider=deployment["providerId"],
        upstream_model="unlisted/model:id",
        protocol="google.generate-content",
    )
    models = [model]
    if grouped:
        chat, chat_key, _ = hosting_provider(exclude=frozenset({deployment["providerId"]}))
        credentials[chat_key] = "fixture-cheaper-chat"
        models.append(
            RouterCustomModel(
                model.model,
                provider=chat,
                upstream_model="fixture-chat-backup",
                protocol="openai.chat-completions",
                price={"free": True},
            )
        )
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        AsyncRouter(credentials=credentials, custom_models=models, http_client=client) as router,
    ):
        user: InputGeminiContent = {"role": "user", "parts": [{"text": "Look it up."}]}
        tools: GeminiRequestTools = [{"functionDeclarations": [{"name": "lookup"}]}]
        called = await router.generate_content.create(
            model=model.model, contents=[user], tools=tools
        )
        call = called.model_dump(by_alias=True, exclude_none=True)["candidates"][0]["content"]
        assert call["parts"][0]["thoughtSignature"] == signature
        generated = await router.generate_content.create(
            model=model.model,
            tools=tools,
            contents=[
                user,
                call,
                {
                    "role": "user",
                    "parts": [
                        {
                            "functionResponse": {
                                "id": "call_fixture",
                                "name": "lookup",
                                "response": {"result": "found"},
                            }
                        }
                    ],
                },
            ],
        )
        assert "hosted" in generated.model_dump_json()
    assert len(sent) == (3 if exchange else 2)
    if exchange:
        assert str(sent[0].url) == token_url
        assert "/projects/fixture-project/locations/global/publishers/google/models/" in str(
            sent[-1].url
        )
        assert sent[-1].headers["authorization"] == "Bearer fixture-token"
        assert "x-goog-api-key" not in sent[-1].headers
    else:
        assert sent[-1].headers["x-goog-api-key"] == "fixture-google-key"
        assert "authorization" not in sent[-1].headers
    assert str(sent[-1].url).endswith("/models/unlisted%2Fmodel%3Aid:generateContent")
    assert "model" not in json.loads(sent[-1].content)


async def test_provider_hosted_gemini_forwards_budget_and_include_thoughts() -> None:
    deployment = next(
        deployment
        for deployment in load_runtime()["compiled"]["deployments"]
        if deployment["enabled"]
        and "slots" not in deployment
        and any(
            operation["requestContractId"] == "google.generate-content.request.v2"
            for operation in deployment["operations"]
        )
    )
    key = deployment["credentialResolverRef"]["reference"]
    sent: list[dict[str, Any]] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200,
            json={
                "candidates": [
                    {
                        "content": {"role": "model", "parts": [{"text": "hosted"}]},
                        "finishReason": "STOP",
                    }
                ]
            },
        )

    model = RouterCustomModel(
        "team/hosted-gemini",
        provider=deployment["providerId"],
        upstream_model=UPSTREAM,
        protocol="google.generate-content",
    )
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        AsyncRouter(
            credentials={key: "provider-key"}, custom_models=[model], http_client=client
        ) as router,
    ):
        await router.generate_content.create(
            model=model.model,
            contents=[{"role": "user", "parts": [{"text": "Hi"}]}],
            generation_config={"thinkingConfig": {"thinkingBudget": 512, "includeThoughts": False}},
            fidelity="strict",
        )
    (body,) = sent
    assert body["generationConfig"]["thinkingConfig"] == {
        "thinkingBudget": 512,
        "includeThoughts": False,
    }


async def test_provider_hosted_converse_uses_the_bedrock_account_and_responses_projection() -> None:
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(
            200,
            json={
                "output": {"message": {"role": "assistant", "content": [{"text": "hosted"}]}},
                "stopReason": "end_turn",
                "usage": {"inputTokens": 3, "outputTokens": 2, "totalTokens": 5},
                "metrics": {"latencyMs": 1},
            },
        )

    model = RouterCustomModel(
        "team/hosted-converse",
        provider=bedrock_converse.HOST["providerId"],
        upstream_model="unlisted/model:id",
        protocol="bedrock.converse",
    )
    credentials = {
        bedrock_converse.PROFILE["bearerTokenReference"]: "fixture-bedrock-key",
        bedrock_converse.HOST["slotResolverRefs"]["region"]["reference"]: "us-west-2",
    }
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        AsyncRouter(credentials=credentials, custom_models=[model], http_client=client) as router,
    ):
        response = await router.responses.create(model=model.model, input="hi")
        assert "hosted" in response.model_dump_json()
        with pytest.raises(GatewayError):
            await router.chat.completions.create(
                model=model.model, messages=[{"role": "user", "content": "hi"}]
            )
    assert len(sent) == 1
    assert (
        str(sent[0].url)
        == "https://bedrock-runtime.us-west-2.amazonaws.com/model/unlisted%2Fmodel%3Aid/converse"
    )
    assert sent[0].headers["authorization"] == "Bearer fixture-bedrock-key"
    assert "model" not in json.loads(sent[0].content)


def claude_code_turn(
    router: AsyncRouter, fidelity: FidelityPolicy, observed: list[FidelityDecision]
) -> Any:
    """A Messages turn as Claude Code sends one: request metadata and a cached system prompt."""
    return router.messages.create(
        model="team/hosted",
        max_tokens=64,
        system=[{"type": "text", "text": "Be brief.", "cache_control": {"type": "ephemeral"}}],
        metadata={"user_id": "fixture-user"},
        messages=[{"role": "user", "content": "hi"}],
        fidelity=fidelity,
        on_fidelity_decision=observed.append,
    )


@pytest.mark.parametrize("binds_effort", [True, False])
async def test_a_hosted_chat_model_answers_messages_and_responses_through_its_chat_api(
    binds_effort: bool,
) -> None:
    provider, key, origin = hosting_provider(
        ("anthropic.messages", "drop-request-metadata"),
        ("anthropic.messages", "drop-cross-dialect-cache-control"),
        ("openai.responses", "drop-unbound-reasoning-effort"),
        carrying="low" if binds_effort else None,
        domain=None if binds_effort else set(),
    )
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(200, json=completion(UPSTREAM))

    model = RouterCustomModel(
        "team/hosted",
        provider=provider,
        upstream_model=UPSTREAM,
        protocol="openai.chat-completions",
    )
    observed: list[FidelityDecision] = []
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        AsyncRouter(
            credentials={key: "provider-key"}, custom_models=[model], http_client=client
        ) as router,
    ):
        reply = await claude_code_turn(router, "best_effort", observed)
        assert reply.content[0].text == "hosted"
        # Strict refuses the same losses before the provider is called.
        with pytest.raises(FidelityError):
            await claude_code_turn(router, "strict", [])
        assert len(sent) == 1
        answer = await router.responses.create(
            model="team/hosted",
            input="hi",
            reasoning={"effort": "low"},
            on_fidelity_decision=observed.append,
        )
        assert answer.output_text == "hosted"
        if binds_effort:
            await router.responses.create(
                model="team/hosted", input="hi", reasoning={"effort": "low"}, fidelity="strict"
            )
        else:
            with pytest.raises(FidelityError):
                await router.responses.create(
                    model="team/hosted", input="hi", reasoning={"effort": "low"}, fidelity="strict"
                )
    assert len(sent) == (3 if binds_effort else 2)
    for request in sent:
        assert str(request.url).startswith(origin)
        assert request.url.path.endswith("/chat/completions")
        body = json.loads(request.content)
        assert body["model"] == UPSTREAM
        assert not {"metadata", "store"} & body.keys()
        assert b"cache_control" not in request.content
    assert [json.loads(request.content).get("reasoning_effort") for request in sent] == (
        [None, "low", "low"] if binds_effort else [None, None]
    )
    assert [decision.policy for decision in observed] == ["best_effort", "best_effort"]
    assert {loss.path for loss in observed[0].degradations} == {
        "$.metadata",
        "$.promptCacheBreakpoint",
    }
    assert [loss.path for loss in observed[1].degradations] == (
        [] if binds_effort else ["$.reasoning.effort"]
    )


@pytest.mark.parametrize("fidelity", ["strict", "best_effort"])
async def test_a_hosted_chat_model_refuses_effort_outside_the_adapter_domain(
    fidelity: FidelityPolicy,
) -> None:
    provider, key, _ = hosting_provider(domain={"low", "medium", "high"})

    def upstream(_: httpx2.Request) -> httpx2.Response:
        raise AssertionError("effort outside the route's domain must not reach the provider")

    model = RouterCustomModel(
        "team/hosted",
        provider=provider,
        upstream_model=UPSTREAM,
        protocol="openai.chat-completions",
    )
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        AsyncRouter(
            credentials={key: "provider-key"}, custom_models=[model], http_client=client
        ) as router,
    ):
        for effort in ("none", "max"):
            with pytest.raises(FidelityError, match='"low", "medium", "high"') as refused:
                await router.responses.create(
                    model="team/hosted", input="hi", reasoning={"effort": effort}, fidelity=fidelity
                )
            (issue,) = refused.value.issues
            assert issue.path == "$.reasoning.effort"
            assert issue.code == "reasoning-effort-value-unadmitted"


def test_a_provider_hosted_model_takes_no_server_address_key_or_unknown_provider() -> None:
    with pytest.raises(ValueError, match="exactly one of base_url and provider"):
        RouterCustomModel(
            "team/hosted", "https://fixture.invalid", provider="any", upstream_model=UPSTREAM
        )
    with pytest.raises(ValueError, match="omit api_key"):
        RouterCustomModel("team/hosted", provider="any", upstream_model=UPSTREAM, api_key="inline")
    with pytest.raises(ValueError, match="upstream_model"):
        RouterCustomModel("team/hosted", provider="any")
    with pytest.raises(ValueError, match="no API that can serve a custom model"):
        AsyncRouter(
            credentials={},
            custom_models=[
                RouterCustomModel(
                    "team/hosted", provider="no-such-provider", upstream_model=UPSTREAM
                )
            ],
        )


def messages_hosting_provider() -> tuple[str, str]:
    """A provider whose reviewed Messages API can host a custom model, and its key name."""
    deployments = load_runtime()["compiled"]["deployments"]
    for provider in sorted({deployment["providerId"] for deployment in deployments}):
        if not any(
            deployment["providerId"] == provider
            and "slots" not in deployment
            and any(
                operation["providerDialectId"] == "anthropic.messages"
                for operation in deployment["operations"]
            )
            for deployment in deployments
        ):
            continue
        model = RouterCustomModel(
            "team/hosted",
            provider=provider,
            upstream_model=UPSTREAM,
            protocol="anthropic.messages",
            messages={"api_version": "2023-06-01", "max_output_tokens": 64},
        )
        try:
            router = AsyncRouter(credentials={}, custom_models=[model])
        except ValueError:
            continue
        reference = router._engine._deployments["operator:team/hosted"]["credentialResolverRef"]  # pyright: ignore[reportPrivateUsage, reportAttributeAccessIssue, reportUnknownMemberType, reportUnknownVariableType]
        return provider, str(reference["reference"])  # pyright: ignore[reportUnknownArgumentType]
    raise AssertionError("no installed provider can host a custom model on Messages")


async def test_shared_hosted_alias_prepares_fallbacks_with_their_own_reviewed_losses() -> None:
    chat, chat_key, _ = hosting_provider(("anthropic.messages", "drop-request-metadata"))
    messages, messages_key = messages_hosting_provider()
    assert chat != messages
    declarations = [
        RouterCustomModel(
            "team/mixed",
            provider=chat,
            upstream_model="fixture-chat-member",
            protocol="openai.chat-completions",
            price={"free": True},
        ),
        RouterCustomModel(
            "team/mixed",
            provider=messages,
            upstream_model="fixture-messages-member",
            protocol="anthropic.messages",
            messages={"api_version": "2023-06-01", "max_output_tokens": 64},
        ),
    ]
    sent: list[dict[str, Any]] = []
    observed: list[FidelityDecision] = []
    served: list[Served] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        body = json.loads(request.content)
        sent.append(body)
        if body["model"] == "fixture-chat-member":
            return httpx2.Response(429, json={"error": {"message": "fixture rate limit"}})
        return httpx2.Response(
            200,
            json={
                "id": "msg_hosted",
                "type": "message",
                "role": "assistant",
                "model": body["model"],
                "content": [{"type": "text", "text": "hosted"}],
                "stop_reason": "end_turn",
                "stop_sequence": None,
                "usage": {"input_tokens": 3, "output_tokens": 2},
            },
        )

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        AsyncRouter(
            credentials={chat_key: "chat-key", messages_key: "messages-key"},
            custom_models=declarations,
            provider_order={"team/mixed": [messages]},
            http_client=client,
        ) as router,
    ):

        def clear() -> None:
            sent.clear()
            observed.clear()
            served.clear()

        await router.messages.create(
            model="team/mixed", max_tokens=16, messages=[{"role": "user", "content": "hi"}]
        )
        assert [body["model"] for body in sent] == ["fixture-messages-member"]
        clear()
        await router.messages.create(
            model="team/mixed",
            max_tokens=16,
            messages=[{"role": "user", "content": "hi"}],
            metadata={"user_id": "fixture-user"},
            provider_order=[chat],
            on_fidelity_decision=observed.append,
            on_served=served.append,
        )
        assert [body["model"] for body in sent] == [
            "fixture-chat-member",
            "fixture-messages-member",
        ]
        assert "metadata" not in sent[0]
        assert sent[1]["metadata"] == {"user_id": "fixture-user"}
        assert [[loss.path for loss in report.degradations] for report in observed] == [
            ["$.metadata"],
            [],
        ]
        assert [receipt.provider for receipt in served] == [messages]
        clear()
        await router.messages.create(
            model="team/mixed",
            max_tokens=16,
            messages=[{"role": "user", "content": "hi"}],
            metadata={"user_id": "fixture-user"},
            provider_order=[chat],
            fidelity="strict",
        )
        assert [body["model"] for body in sent] == ["fixture-messages-member"]


async def test_shared_hosted_stored_response_keeps_its_winning_provider() -> None:
    first, first_key, _ = hosting_provider()
    second, second_key, _ = hosting_provider(exclude=frozenset({first}))
    models = [
        RouterCustomModel(
            "team/shared",
            provider=provider,
            upstream_model=f"fixture-member-{index}",
            protocol="openai.chat-completions",
        )
        for index, provider in enumerate((first, second))
    ]
    bodies: list[dict[str, Any]] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        body = json.loads(request.content)
        bodies.append(body)
        if body["model"] == "fixture-member-0":
            return httpx2.Response(503, json={"error": {"message": "fixture unavailable"}})
        return httpx2.Response(200, json=completion(body["model"]))

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        AsyncRouter(
            credentials={first_key: "first", second_key: "second"},
            custom_models=models,
            http_client=client,
        ) as router,
    ):
        initial = await router.responses.create(model="team/shared", input="first turn", store=True)
        assert [body["model"] for body in bodies] == ["fixture-member-0", "fixture-member-1"]
        with pytest.raises(ProviderNotServedError):
            await router.responses.create(
                model="team/shared",
                input="second turn",
                previous_response_id=initial.id,
                providers=[first],
            )
        assert len(bodies) == 2
        resumed = await router.responses.create(
            model="team/shared",
            input="second turn",
            previous_response_id=initial.id,
            provider_order=[first],
        )
        assert resumed.output_text == "hosted"
        assert len(bodies) == 3
        assert bodies[2]["model"] == "fixture-member-1"
        assert "first turn" in json.dumps(bodies[2]["messages"])


@pytest.mark.parametrize("committed", [False, True])
async def test_shared_hosted_stream_only_falls_back_before_visible_output(committed: bool) -> None:
    first, first_key, _ = hosting_provider()
    second, second_key, _ = hosting_provider(exclude=frozenset({first}))
    models = [
        RouterCustomModel(
            "team/shared",
            provider=provider,
            upstream_model=f"fixture-member-{index}",
            protocol="openai.chat-completions",
        )
        for index, provider in enumerate((first, second))
    ]
    sent: list[str] = []
    served: list[Served] = []

    class Stream(httpx2.AsyncByteStream):
        def __init__(self, model: str) -> None:
            self.model = model

        async def __aiter__(self) -> AsyncIterator[bytes]:
            if self.model == "fixture-member-0":
                if committed:
                    yield (
                        "data: "
                        + json.dumps(
                            {
                                "id": "first",
                                "choices": [{"index": 0, "delta": {"content": "partial"}}],
                            }
                        )
                        + "\n\n"
                    ).encode()
                raise httpx2.ReadError("fixture disconnect")
            packets: list[dict[str, Any]] = [
                {"id": "second", "choices": [{"index": 0, "delta": {"content": "finished"}}]},
                {"id": "second", "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]},
            ]
            for packet in packets:
                yield ("data: " + json.dumps(packet) + "\n\n").encode()
            yield b"data: [DONE]\n\n"

    def upstream(request: httpx2.Request) -> httpx2.Response:
        model = json.loads(request.content)["model"]
        sent.append(model)
        return httpx2.Response(
            200, stream=Stream(model), headers={"content-type": "text/event-stream"}
        )

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        AsyncRouter(
            credentials={first_key: "first", second_key: "second"},
            custom_models=models,
            http_client=client,
        ) as router,
    ):
        stream = router.chat.completions.stream(
            model="team/shared",
            messages=[{"role": "user", "content": "hello"}],
            on_served=served.append,
        )
        if committed:
            with pytest.raises(NetworkError):
                _ = [chunk async for chunk in stream]
            assert sent == ["fixture-member-0"]
            assert [receipt.provider for receipt in served] == [first]
        else:
            chunks = [chunk async for chunk in stream]
            assert any(
                chunk.choices and chunk.choices[0].delta.content == "finished" for chunk in chunks
            )
            assert sent == ["fixture-member-0", "fixture-member-1"]
            assert [receipt.provider for receipt in served] == [second]


IMAGE = {
    "type": "image",
    "source": {"type": "base64", "media_type": "image/png", "data": "iVBORw0KGgo="},
}


@pytest.mark.parametrize("declared", [True, False])
async def test_a_provider_hosted_messages_model_takes_only_the_media_it_declares(
    declared: bool,
) -> None:
    provider, key = messages_hosting_provider()
    sent: list[dict[str, Any]] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        body = json.loads(request.content)
        sent.append(body)
        return httpx2.Response(
            200,
            json={
                "id": "msg_hosted",
                "type": "message",
                "role": "assistant",
                "model": body["model"],
                "content": [{"type": "text", "text": "seen"}],
                "stop_reason": "end_turn",
                "stop_sequence": None,
                "usage": {"input_tokens": 3, "output_tokens": 1},
            },
        )

    model = RouterCustomModel(
        "team/hosted",
        provider=provider,
        upstream_model=UPSTREAM,
        protocol="anthropic.messages",
        messages={"api_version": "2023-06-01", "max_output_tokens": 64},
        inputs=("image",) if declared else (),
    )
    messages: Any = [{"role": "user", "content": [IMAGE, {"type": "text", "text": "describe"}]}]
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        AsyncRouter(
            credentials={key: "provider-key"}, custom_models=[model], http_client=client
        ) as router,
    ):
        if declared:
            await router.messages.create(model="team/hosted", max_tokens=32, messages=messages)
            assert sent[0]["messages"][0]["content"][0]["type"] == "image"
        else:
            with pytest.raises(Exception):  # noqa: B017 - refused before dispatch, whatever its kind
                await router.messages.create(model="team/hosted", max_tokens=32, messages=messages)
            assert sent == []


async def test_a_hosted_messages_model_answers_chat_on_messages_with_its_output_maximum() -> None:
    provider, key = messages_hosting_provider()
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(
            200,
            json={
                "id": "msg_hosted",
                "type": "message",
                "role": "assistant",
                "model": json.loads(request.content)["model"],
                "content": [{"type": "text", "text": "hosted"}],
                "stop_reason": "end_turn",
                "stop_sequence": None,
                "usage": {"input_tokens": 3, "output_tokens": 1},
            },
        )

    model = RouterCustomModel(
        "team/hosted",
        provider=provider,
        upstream_model=UPSTREAM,
        protocol="anthropic.messages",
        messages={"api_version": "2023-06-01", "max_output_tokens": 77},
    )
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        AsyncRouter(
            credentials={key: "provider-key"}, custom_models=[model], http_client=client
        ) as router,
    ):
        completed = await router.chat.completions.create(
            model="team/hosted", messages=[{"role": "user", "content": "hi"}]
        )
        assert completed.choices[0].message.content == "hosted"
        answer = await router.responses.create(
            model="team/hosted", input="hi", reasoning={"effort": "high"}, fidelity="strict"
        )
        assert answer.output_text == "hosted"
        await router.messages.create(
            model="team/hosted",
            messages=[{"role": "user", "content": "hi"}],
            thinking={"type": "adaptive"},
            output_config={"effort": "high"},
            fidelity="strict",
        )
        await router.chat.completions.create(
            model="team/hosted",
            messages=[{"role": "user", "content": "hi"}],
            reasoning_effort="none",
            fidelity="strict",
        )
    assert len(sent) == 4
    for request in sent:
        assert request.url.path.endswith("/messages")
        assert request.headers["x-api-key"] == "provider-key"
        body = json.loads(request.content)
        assert body["model"] == UPSTREAM
        assert body["max_tokens"] == 77
    bodies = [json.loads(request.content) for request in sent]
    assert {"output_config", "thinking"}.isdisjoint(bodies[0])
    assert bodies[1]["output_config"] == {"effort": "high"}
    assert bodies[2]["output_config"] == {"effort": "high"}
    assert bodies[2]["thinking"] == {"type": "adaptive"}
    assert bodies[3]["thinking"] == {"type": "disabled"}


async def test_a_hosted_messages_model_forwards_standalone_adaptive_and_manual_thinking() -> None:
    provider, key = messages_hosting_provider()
    sent: list[dict[str, Any]] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200,
            json={
                "id": "msg_hosted",
                "type": "message",
                "role": "assistant",
                "model": UPSTREAM,
                "content": [{"type": "text", "text": "hosted"}],
                "stop_reason": "end_turn",
                "stop_sequence": None,
                "usage": {"input_tokens": 3, "output_tokens": 1},
            },
        )

    model = RouterCustomModel(
        "team/hosted",
        provider=provider,
        upstream_model=UPSTREAM,
        protocol="anthropic.messages",
        messages={"api_version": "2023-06-01", "max_output_tokens": 2048},
    )
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        AsyncRouter(
            credentials={key: "provider-key"}, custom_models=[model], http_client=client
        ) as router,
    ):
        await router.messages.create(
            model=model.model,
            messages=[{"role": "user", "content": "hi"}],
            thinking={"type": "adaptive"},
            fidelity="strict",
        )
        await router.responses.create(
            model=model.model,
            input="hi",
            reasoning={"mode": "manual", "budget_tokens": 1024},
            fidelity="strict",
        )
        with pytest.raises(FidelityError):
            await router.messages.create(
                model=model.model,
                messages=[{"role": "user", "content": "hi"}],
                max_tokens=1024,
                thinking={"type": "enabled", "budget_tokens": 1024},
            )
    assert [body["thinking"] for body in sent] == [
        {"type": "adaptive"},
        {"type": "enabled", "budget_tokens": 1024},
    ]
    assert all("output_config" not in body for body in sent)


async def test_a_hosted_responses_model_forwards_reviewed_summary_and_context() -> None:
    runtime = load_runtime()
    manifests = {
        (manifest["adapterId"], manifest["adapterVersion"])
        for manifest in runtime["registries"]["adapter"]["manifests"]
        for operation in manifest["operations"]
        if operation["providerDialectId"] == "openai.responses"
        and {"reasoning.summary", "reasoning.context"}
        <= {
            ref["parameterId"]
            for binding in operation["behaviorCeiling"]
            for ref in binding["parameterBindings"]
        }
    }
    deployment = next(
        deployment
        for deployment in runtime["compiled"]["deployments"]
        if deployment["enabled"]
        and "slots" not in deployment
        and (
            deployment["adapterManifestRef"]["adapterId"],
            deployment["adapterManifestRef"]["adapterVersion"],
        )
        in manifests
    )
    key = deployment["credentialResolverRef"]["reference"]
    sent: list[dict[str, Any]] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200,
            json={
                "id": "resp_hosted",
                "object": "response",
                "status": "completed",
                "created_at": 1,
                "model": UPSTREAM,
                "output": [],
                "usage": {"input_tokens": 3, "output_tokens": 0, "total_tokens": 3},
            },
        )

    model = RouterCustomModel(
        "team/hosted",
        provider=deployment["providerId"],
        upstream_model=UPSTREAM,
        protocol="openai.responses",
    )
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        AsyncRouter(
            credentials={key: "provider-key"}, custom_models=[model], http_client=client
        ) as router,
    ):
        await router.responses.create(
            model=model.model,
            input="hi",
            store=False,
            fidelity="strict",
            reasoning={"summary": "concise", "context": "all_turns"},
        )
    (body,) = sent
    assert body["reasoning"] == {"summary": "concise", "context": "all_turns"}


async def test_a_hosted_model_is_listed_on_every_api_and_a_server_model_only_on_its_own() -> None:
    provider, key, _ = hosting_provider()
    hosted = RouterCustomModel(
        "team/hosted",
        provider=provider,
        upstream_model=UPSTREAM,
        protocol="openai.chat-completions",
    )
    server = RouterCustomModel("team/server", "http://127.0.0.1:9", upstream_model=UPSTREAM)

    def upstream(request: httpx2.Request) -> httpx2.Response:
        raise AssertionError("a model refused on its API is never dispatched")

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        AsyncRouter(
            credentials={key: "provider-key"}, custom_models=[hosted, server], http_client=client
        ) as router,
    ):
        rows = [row for row in await router.models.list() if row.id.startswith("team/")]
        assert sorted((row.id, row.client_dialect_id) for row in rows) == [
            ("team/hosted", "anthropic.messages"),
            ("team/hosted", "openai.chat-completions"),
            ("team/hosted", "openai.responses"),
            ("team/server", "openai.chat-completions"),
        ]
        assert {row.trust for row in rows} == {"unreviewed"}
        # A custom model's own row reads, with no catalogue routing to report.
        for model in ("team/hosted", "team/server"):
            assert (await router.models.retrieve(model)).id == model
        with pytest.raises(GatewayError) as refused:
            await router.messages.create(
                model="team/server", max_tokens=32, messages=[{"role": "user", "content": "hi"}]
            )
        assert refused.value.kind == "NotFound"
        with pytest.raises(GatewayError) as refused:
            await router.responses.create(model="team/server", input="hi")
        assert refused.value.kind == "NotFound"


def test_a_provider_hosted_model_defaults_to_its_providers_only_api() -> None:
    deployments = load_runtime()["compiled"]["deployments"]
    defaulted: list[str] = []
    asked: list[str] = []
    for provider in sorted({deployment["providerId"] for deployment in deployments}):
        model = RouterCustomModel("team/hosted", provider=provider, upstream_model=UPSTREAM)
        try:
            router = AsyncRouter(credentials={}, custom_models=[model])
        except ValueError as error:
            if "choose the protocol" in str(error):
                asked.append(provider)
            continue
        served = router._engine._deployments["operator:team/hosted"]  # pyright: ignore[reportPrivateUsage, reportAttributeAccessIssue, reportUnknownMemberType, reportUnknownVariableType]
        dialects = {operation["providerDialectId"] for operation in served["operations"]}  # pyright: ignore[reportUnknownVariableType]
        assert len(dialects) == 1  # pyright: ignore[reportUnknownArgumentType]
        defaulted.append(provider)
    # The catalogue has providers of both kinds: one API, which a declaration need not
    # name, and several, which it must.
    assert defaulted
    assert asked


async def test_passthrough_routes_the_verbatim_upstream_id_without_listing_it() -> None:
    model = "external/team/model@preview"
    sent: list[httpx2.Request] = []
    decisions: list[FidelityDecision] = []
    served: list[Served] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(200, json=completion(model))

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as http,
        AsyncRouter(
            credentials={"FIREWORKS_API_KEY": "fixture-key"},
            providers=["fireworks"],
            http_client=http,
        ) as router,
    ):
        chat = await router.chat.completions.create(
            model=model,
            messages=[{"role": "user", "content": "hi"}],
            providers=["fireworks"],
            on_served=served.append,
        )
        assert chat.model == model and chat.choices[0].message.content == "hosted"
        projected = await router.messages.create(
            model=model,
            messages=[{"role": "user", "content": "hi"}],
            max_tokens=32,
            metadata={"user_id": "fixture-user"},
            on_fidelity_decision=decisions.append,
            on_served=served.append,
        )
        assert projected.model == model
        assert "$.metadata" in {loss.path for loss in decisions[0].degradations}
        with pytest.raises(FidelityError):
            await router.messages.create(
                model=model,
                messages=[{"role": "user", "content": "hi"}],
                max_tokens=32,
                metadata={"user_id": "fixture-user"},
                fidelity="strict",
            )
        with pytest.raises(ValueError, match="name no provider in common"):
            await router.chat.completions.create(
                model=model,
                messages=[{"role": "user", "content": "hi"}],
                extra_headers={"x-tokedex-provider": "groq"},
            )
        assert model not in {row.id for row in await router.models.list()}
        with pytest.raises(GatewayError, match="unavailable"):
            await router.models.retrieve(model)

    assert len(sent) == 2
    assert [(choice.provider, choice.upstream_model) for choice in served] == [
        ("fireworks", model),
        ("fireworks", model),
    ]
    assert served[0].deployment == served[1].deployment
    for request in sent:
        assert str(request.url) == "https://api.fireworks.ai/inference/v1/chat/completions"
        assert request.headers["authorization"] == "Bearer fixture-key"
        body = json.loads(request.content)
        assert body["model"] == model
        assert "metadata" not in body


def test_sync_passthrough_messages_default_is_not_an_explicit_output_ceiling() -> None:
    model = UPSTREAM
    sent: list[dict[str, Any]] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        assert str(request.url) == "https://api.anthropic.com/v1/messages"
        assert request.headers["x-api-key"] == "fixture-key"
        body = json.loads(request.content)
        assert body["model"] == UPSTREAM
        sent.append(body)
        return httpx2.Response(
            200,
            json={
                "id": "msg_hosted",
                "type": "message",
                "role": "assistant",
                "model": UPSTREAM,
                "content": [{"type": "text", "text": "hosted"}],
                "stop_reason": "end_turn",
                "stop_sequence": None,
                "usage": {"input_tokens": 3, "output_tokens": 1},
            },
        )

    with (
        httpx2.Client(transport=httpx2.MockTransport(upstream)) as http,
        Router(
            credentials={"ANTHROPIC_API_KEY": "fixture-key"},
            providers=["anthropic"],
            http_client=http,
        ) as router,
    ):
        chat = router.chat.completions.create(
            model=model, messages=[{"role": "user", "content": "hi"}]
        )
        assert chat.choices[0].message.content == "hosted"
        assert router.responses.create(model=model, input="hi").output_text == "hosted"
        for max_tokens in (32, 8192):
            assert (
                router.messages.create(
                    model=model, messages=[{"role": "user", "content": "hi"}], max_tokens=max_tokens
                ).model
                == model
            )
        assert (
            router.messages.create(model=model, messages=[{"role": "user", "content": "hi"}]).model
            == model
        )

    assert [request["max_tokens"] for request in sent] == [4096, 4096, 32, 8192, 4096]


async def test_passthrough_refuses_invalid_and_unavailable_routes_before_dispatch(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from tokedex.engine.runtime import CompiledEngine

    def upstream(_request: httpx2.Request) -> httpx2.Response:
        raise AssertionError("refused routes must never dispatch")

    routes = (
        ("model\x85fragment", "fireworks", "control characters"),
        ("model ", "fireworks", "surrounding whitespace"),
        ("🚀" * 257, "fireworks", "512 UTF-16 code units"),
        ("🚀" * 256, "fireworks", "required credentials"),
        (UPSTREAM, "google", "eligible passthrough API"),
        (UPSTREAM, "amazon-bedrock", "eligible passthrough API"),
        (UPSTREAM, "no-such-provider", "is not a provider here"),
        (f"fireworks/{UPSTREAM}", None, "not served by this Router"),
        (f"passthrough/fireworks/{UPSTREAM}", None, "not served by this Router"),
        (UPSTREAM, "fireworks", "required credentials"),
    )
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as http,
        AsyncRouter(credentials={}, http_client=http) as router,
    ):
        for model, provider, message in routes:
            with pytest.raises(GatewayError, match=message):
                await router.chat.completions.create(
                    model=model,
                    messages=[{"role": "user", "content": "hi"}],
                    providers=[provider] if provider is not None else None,
                )
        # Exercise an ambiguous provider with two reviewed API templates even when each
        # installed provider has only one eligible passthrough API.
        templates = CompiledEngine._provider_hosted_templates  # pyright: ignore[reportPrivateUsage]

        def two_apis(
            engine: CompiledEngine, provider: str, *, passthrough: bool = False
        ) -> dict[str, list[tuple[dict[str, Any], dict[str, Any]]]]:
            return {
                **templates(engine, "fireworks", passthrough=passthrough),
                **templates(engine, "anthropic", passthrough=passthrough),
            }

        monkeypatch.setattr(CompiledEngine, "_provider_hosted_templates", two_apis)
        with pytest.raises(GatewayError, match="can translate through several upstream APIs"):
            await router.responses.create(model=UPSTREAM, input="hi", providers=["minimax"])


async def test_passthrough_keeps_unknown_router_addresses_out_of_provider_dispatch() -> None:
    model = f"aa/{UPSTREAM}"

    def upstream(request: httpx2.Request) -> httpx2.Response:
        pytest.fail(f"Reserved router address was sent to {request.url}")

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as http,
        AsyncRouter(
            credentials={"FIREWORKS_API_KEY": "fixture-key"},
            providers=["fireworks"],
            http_client=http,
        ) as router,
    ):
        with pytest.raises(GatewayError, match="not served by this Router") as refused:
            await router.chat.completions.create(
                model=model, messages=[{"role": "user", "content": "hi"}]
            )

    assert refused.value.kind == "NotFound"


async def test_former_passthrough_prefix_is_an_exact_ordinary_model_id() -> None:
    model = f"passthrough/fireworks/{UPSTREAM}"
    sent: list[tuple[str, str]] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append((request.url.host, json.loads(request.content)["model"]))
        return httpx2.Response(200, json=completion(model))

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as http,
        AsyncRouter(
            custom_models=[RouterCustomModel(model, "https://fixture.invalid")],
            credentials={"FIREWORKS_API_KEY": "fixture-key"},
            http_client=http,
        ) as router,
    ):
        with pytest.raises(ProviderNotServedError):
            await router.chat.completions.create(
                model=model, messages=[{"role": "user", "content": "hi"}], providers=["fireworks"]
            )
        await router.chat.completions.create(
            model=model, messages=[{"role": "user", "content": "hi"}]
        )
    assert sent == [("fixture.invalid", model)]


async def test_passthrough_honors_narrowed_authority_and_keeps_installed_models_reserved() -> None:
    authority = load_runtime()["compiled"]
    fireworks = {
        deployment["deploymentId"]: deployment
        for deployment in authority["deployments"]
        if deployment["providerId"] == "fireworks"
    }
    chat_groups = [
        group
        for group in authority["deploymentGroups"]
        if group["enabled"]
        and group["clientDialectId"] == "openai.chat-completions"
        and fireworks.keys() & set(group["deploymentIds"])
    ]
    retained = next(
        group
        for group in chat_groups
        if all(
            d["providerId"] != "openai"
            for d in authority["deployments"]
            if d["deploymentId"] in group["deploymentIds"]
        )
    ).copy()
    retained["routing"] = {
        **{
            k: v
            for k, v in retained["routing"].items()
            if k not in ("whenUnavailableGroupId", "capabilityRoutes")
        },
        "fallbackRules": [],
    }
    omitted = next(
        group for group in chat_groups if group["canonicalModelId"] != retained["canonicalModelId"]
    )
    omitted_member = next(fireworks[key] for key in omitted["deploymentIds"] if key in fireworks)
    dormant = {**retained, "groupId": "dormant", "publicModelId": "dormant/model", "enabled": False}
    only_chat = {**retained, "publicModelId": "only-chat/model"}
    authority.update(
        deployments=[
            d for d in authority["deployments"] if d["deploymentId"] in retained["deploymentIds"]
        ],
        deploymentGroups=[dormant, only_chat],
        modelGroups=[],
    )
    authority.pop("contentDigest")
    authority["contentDigest"] = content_digest(authority["schemaVersion"] + "/content", authority)

    def upstream(_request: httpx2.Request) -> httpx2.Response:
        raise AssertionError("refused routes must never dispatch")

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as http,
        AsyncRouter(
            authority=authority,
            credentials={"FIREWORKS_API_KEY": "fixture-key", "OPENAI_API_KEY": "fixture-key"},
            http_client=http,
        ) as router,
    ):
        with pytest.raises(GatewayError, match="is not a provider here"):
            await router.chat.completions.create(
                model=UPSTREAM,
                messages=[{"role": "user", "content": "hi"}],
                providers=["openai"],
            )
        with pytest.raises(GatewayError, match="use its catalogue model id"):
            await router.chat.completions.create(
                model=omitted_member["upstreamModelId"],
                messages=[{"role": "user", "content": "hi"}],
                providers=["fireworks"],
            )
        for model in (omitted["publicModelId"], "dormant/model"):
            with pytest.raises(GatewayError, match="not served by this Router"):
                await router.chat.completions.create(
                    model=model,
                    messages=[{"role": "user", "content": "hi"}],
                    providers=["fireworks"],
                )
        with pytest.raises(GatewayError, match="not served by this Router"):
            await router.messages.create(
                model="only-chat/model",
                messages=[{"role": "user", "content": "hi"}],
                max_tokens=32,
                providers=["fireworks"],
            )


async def test_passthrough_reconstructs_the_route_for_a_stored_response() -> None:
    model = UPSTREAM
    sent: list[dict[str, Any]] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        assert request.url.host == "api.fireworks.ai"
        sent.append(json.loads(request.content))
        return httpx2.Response(200, json=completion(UPSTREAM))

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as http,
        AsyncRouter(
            credentials={"FIREWORKS_API_KEY": "fixture-key", "GROQ_API_KEY": "fixture-key"},
            providers=["fireworks", "groq"],
            http_client=http,
        ) as router,
    ):
        previous = await router.responses.create(model=model, input="first turn", store=True)
        resumed = await router.responses.create(
            model=model,
            input="second turn",
            previous_response_id=previous.id,
            providers=["groq", "fireworks"],
        )
        assert resumed.model == model and resumed.output_text == "hosted"
        with pytest.raises(GatewayError, match="stored response deployment is no longer installed"):
            await router.responses.create(
                model=model,
                input="third turn",
                previous_response_id=resumed.id,
                providers=["groq"],
            )

    assert [row["model"] for row in sent] == [UPSTREAM, UPSTREAM]
    assert [message["role"] for message in sent[1]["messages"]] == ["user", "assistant", "user"]


async def test_passthrough_provider_lists_confine_and_rank_with_header_and_call_overrides() -> None:
    sent: list[str] = []
    headers = {"x-tokedex-provider": "groq"}
    credentials = {"FIREWORKS_API_KEY": "fixture-key", "GROQ_API_KEY": "fixture-key"}
    messages: ChatCompletionRequestMessages = [{"role": "user", "content": "hi"}]

    def upstream(request: httpx2.Request) -> httpx2.Response:
        assert json.loads(request.content)["model"] == UPSTREAM
        sent.append(request.url.host)
        return httpx2.Response(200, json=completion(UPSTREAM))

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as http,
        AsyncRouter(
            credentials=credentials, providers=["fireworks", "groq"], http_client=http
        ) as router,
        AsyncRouter(
            credentials=credentials, providers=["groq"], http_client=http
        ) as single_provider,
        AsyncRouter(credentials=credentials, http_client=http) as no_default,
    ):
        await router.chat.completions.create(model=UPSTREAM, messages=messages)
        await router.chat.completions.create(
            model=UPSTREAM, messages=messages, provider_order=["groq"]
        )
        await single_provider.chat.completions.create(
            model=UPSTREAM, messages=messages, providers=["fireworks"]
        )
        await router.chat.completions.create(
            model=UPSTREAM, messages=messages, extra_headers=headers
        )
        await no_default.chat.completions.create(
            model=UPSTREAM, messages=messages, extra_headers=headers
        )

    assert sent == [
        "api.fireworks.ai",
        "api.groq.com",
        "api.fireworks.ai",
        "api.groq.com",
        "api.groq.com",
    ]


@pytest.mark.parametrize(
    ("statuses", "expected_hosts"),
    [
        ([503, 200], ["api.fireworks.ai", "api.groq.com"]),
        ([503, 429, 200], ["api.fireworks.ai", "api.groq.com"]),
        ([404, 200], ["api.fireworks.ai"]),
    ],
)
async def test_passthrough_failover_is_ordered_bounded_and_stops_for_404(
    statuses: list[int], expected_hosts: list[str]
) -> None:
    sent: list[str] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        assert json.loads(request.content)["model"] == UPSTREAM
        status = statuses[len(sent)]
        sent.append(request.url.host)
        if status == 200:
            return httpx2.Response(200, json=completion(UPSTREAM))
        return httpx2.Response(status, json={"error": {"message": "fixture refusal"}})

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as http,
        AsyncRouter(
            credentials={
                "FIREWORKS_API_KEY": "fixture-key",
                "GROQ_API_KEY": "fixture-key",
                "DEEPINFRA_API_KEY": "fixture-key",
            },
            providers=["fireworks", "groq", "deepinfra"],
            http_client=http,
        ) as router,
    ):

        async def call():
            return await router.chat.completions.create(
                model=UPSTREAM, messages=[{"role": "user", "content": "hi"}]
            )

        terminal_status = statuses[len(expected_hosts) - 1]
        if terminal_status == 200:
            assert (await call()).choices[0].message.content == "hosted"
        else:
            with pytest.raises(ProviderError) as rejected:
                await call()
            assert rejected.value.data.status_code == terminal_status
    assert sent == expected_hosts
