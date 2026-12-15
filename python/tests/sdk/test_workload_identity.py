"""An embedded Router mints a workload identity token and sends it upstream as TypeScript does."""

from __future__ import annotations

import json
from collections.abc import Callable, Coroutine
from typing import Any
from urllib.parse import parse_qsl

import httpx2
import pytest

from tokedex import AsyncRouter, RouterCustomModel, RouterIdentitySource
from tokedex.catalogue import load_runtime
from tokedex.core import CancelToken
from tokedex.core.errors import AuthenticationError
from tokedex.engine import GatewayError
from tokedex.engine.workload_identity import workload_identity_of
from tokedex.sdk.batch import BatchCallOptions, BatchClientError, BatchItem

# Every upstream and token-endpoint call is answered here; nothing leaves the process.
TOKEN_ENDPOINT = "https://auth.openai.com/oauth/token"
IDENTITY_TOKEN = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJjaSJ9.synthetic-signature"
PRINCIPAL = json.dumps(
    {"identityProviderId": "idp-fixture", "serviceAccountId": "sa-fixture", "source": "ci"}
)


def sources(read: Callable[[], str], binding: str = "OPENAI_WORKLOAD_IDENTITY") -> Any:
    return {"ci": RouterIdentitySource(binding=binding, read=read)}


async def chat(router: AsyncRouter) -> str | None:
    response = await router.chat.completions.create(
        model="fixture-unlisted", messages=[{"role": "user", "content": "hi"}]
    )
    return response.choices[0].message.content


class Provider:
    """A mock token endpoint and Chat Completions and Responses upstream."""

    def __init__(self, exchange_status: int = 200) -> None:
        self.exchange_status = exchange_status
        self.exchanges: list[Any] = []
        self.upstream: list[str | None] = []
        self.hosts: list[str] = []

    def __call__(self, request: httpx2.Request) -> httpx2.Response:
        if str(request.url) == TOKEN_ENDPOINT:
            self.exchanges.append(json.loads(request.content))
            if self.exchange_status != 200:
                return httpx2.Response(self.exchange_status, json={})
            return httpx2.Response(
                200, json={"access_token": "minted-sdk", "token_type": "Bearer", "expires_in": 3600}
            )
        self.upstream.append(request.headers.get("authorization"))
        self.hosts.append(request.url.host)
        if request.url.path.endswith("/responses"):
            return httpx2.Response(
                200,
                json={
                    "id": f"resp_fixture_{len(self.upstream)}",
                    "object": "response",
                    "created_at": 1,
                    "status": "completed",
                    "model": "fixture-upstream",
                    "output": [
                        {
                            "type": "message",
                            "id": f"msg_fixture_{len(self.upstream)}",
                            "role": "assistant",
                            "status": "completed",
                            "content": [
                                {"type": "output_text", "text": "hosted", "annotations": []}
                            ],
                        }
                    ],
                    "usage": {"input_tokens": 3, "output_tokens": 2, "total_tokens": 5},
                },
            )
        return httpx2.Response(
            200,
            json={
                "id": "chatcmpl_fixture",
                "object": "chat.completion",
                "created": 1,
                "model": "fixture-upstream",
                "choices": [
                    {
                        "index": 0,
                        "finish_reason": "stop",
                        "message": {"role": "assistant", "content": "hosted"},
                    }
                ],
                "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
            },
        )


async def test_a_router_with_an_identity_source_sends_the_minted_bearer_and_without_one_never_does() -> (  # noqa: E501
    None
):
    minting = Provider()
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(minting)) as client,
        AsyncRouter(
            http_client=client,
            providers=["openai"],
            credentials={"OPENAI_WORKLOAD_IDENTITY": PRINCIPAL},
            identity_sources=sources(lambda: IDENTITY_TOKEN),
        ) as router,
    ):
        assert await chat(router) == "hosted"
    assert minting.exchanges == [
        {
            "grant_type": "urn:ietf:params:oauth:grant-type:token-exchange",
            "subject_token": IDENTITY_TOKEN,
            "subject_token_type": "urn:ietf:params:oauth:token-type:jwt",
            "identity_provider_id": "idp-fixture",
            "service_account_id": "sa-fixture",
        }
    ]
    assert minting.upstream == ["Bearer minted-sdk"]

    # Not ready: a host that does not mint, a source bound to another binding.
    plain = Provider()
    refused: tuple[dict[str, Any], ...] = (
        {"credentials": {"OPENAI_WORKLOAD_IDENTITY": PRINCIPAL}},
        {
            "credentials": {"OPENAI_WORKLOAD_IDENTITY": PRINCIPAL},
            "identity_sources": sources(lambda: IDENTITY_TOKEN, "ANTHROPIC_WORKLOAD_IDENTITY"),
        },
    )
    for options in refused:
        async with (
            httpx2.AsyncClient(transport=httpx2.MockTransport(plain)) as client,
            AsyncRouter(http_client=client, providers=["openai"], **options) as router,
        ):
            with pytest.raises(GatewayError, match="no enabled deployment"):
                await chat(router)
    assert (len(plain.exchanges), len(plain.upstream)) == (0, 0)


@pytest.mark.parametrize(
    ("exchange_status", "sent"),
    [(200, ["Bearer minted-sdk"]), (401, [])],
    ids=["a principal that mints", "a principal the token endpoint refuses"],
)
async def test_a_key_beside_a_principal_is_ignored_and_never_sent_even_when_the_principal_fails(
    exchange_status: int, sent: list[str]
) -> None:
    stub = Provider(exchange_status)
    key_reads: list[str] = []

    def credentials(name: str) -> str | None:
        if name == "OPENAI_WORKLOAD_IDENTITY":
            return PRINCIPAL
        if name == "OPENAI_API_KEY":
            key_reads.append(name)
            # A key that is not even valid: it is never read, so it cannot fail the call.
            return "sk-bad\nkey"
        return None

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(stub)) as client,
        AsyncRouter(
            http_client=client,
            providers=["openai"],
            credentials=credentials,
            identity_sources=sources(lambda: IDENTITY_TOKEN),
        ) as router,
    ):
        if sent:
            assert await chat(router) == "hosted"
        else:
            with pytest.raises(AuthenticationError):
                await chat(router)
    assert stub.upstream == sent
    assert len(stub.exchanges) == 1
    assert key_reads == []


async def test_a_stored_response_is_continued_on_its_principal_and_the_key_beside_it_is_never_read() -> (  # noqa: E501
    None
):
    stub = Provider()
    key_reads: list[str] = []

    def credentials(name: str) -> str | None:
        if name == "OPENAI_WORKLOAD_IDENTITY":
            return PRINCIPAL
        if name == "OPENAI_API_KEY":
            key_reads.append(name)
            return "sk-bad\nkey"
        return None

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(stub)) as client,
        AsyncRouter(
            http_client=client,
            providers=["openai"],
            credentials=credentials,
            identity_sources=sources(lambda: IDENTITY_TOKEN),
        ) as router,
    ):
        first = await router.responses.create(model="fixture-unlisted", input="hi", store=True)
        follow = await router.responses.create(
            model="fixture-unlisted", input="again", previous_response_id=first.id
        )
        assert follow.output_text == "hosted"
    assert stub.upstream == ["Bearer minted-sdk", "Bearer minted-sdk"]
    assert key_reads == []


def unreadable() -> str:
    raise OSError("ENOENT")


@pytest.mark.parametrize(
    ("exchange_status", "read"),
    [(200, unreadable), (503, lambda: IDENTITY_TOKEN)],
    ids=["an unreadable source", "a token endpoint answering 503"],
)
async def test_a_source_that_yields_no_token_or_a_failing_token_endpoint_moves_to_the_next_provider(
    exchange_status: int, read: Callable[[], str]
) -> None:
    stub = Provider(exchange_status)
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(stub)) as client,
        AsyncRouter(
            http_client=client,
            providers=["openai", "groq"],
            credentials={"OPENAI_WORKLOAD_IDENTITY": PRINCIPAL, "GROQ_API_KEY": "gsk-fixture"},
            identity_sources=sources(read),
        ) as router,
    ):
        assert await chat(router) == "hosted"
    assert (stub.hosts, stub.upstream) == (["api.groq.com"], ["Bearer gsk-fixture"])


async def test_an_anthropic_principal_reaches_messages_as_the_only_bearer_with_the_oauth_beta() -> (
    None
):
    exchanges: list[Any] = []
    sent: list[httpx2.Headers] = []

    def provider(request: httpx2.Request) -> httpx2.Response:
        if str(request.url) == "https://api.anthropic.com/v1/oauth/token":
            exchanges.append(json.loads(request.content))
            return httpx2.Response(
                200,
                json={
                    "access_token": "sk-ant-oat01-minted-sdk",
                    "token_type": "Bearer",
                    "expires_in": 1200,
                },
            )
        assert str(request.url) == "https://api.anthropic.com/v1/messages"
        sent.append(request.headers)
        return httpx2.Response(
            200,
            json={
                "id": "msg_fixture",
                "type": "message",
                "role": "assistant",
                "model": "fixture-upstream",
                "content": [{"type": "text", "text": "hosted"}],
                "stop_reason": "end_turn",
                "stop_sequence": None,
                "usage": {"input_tokens": 3, "output_tokens": 2},
            },
        )

    principal = json.dumps(
        {"organizationId": "org-fixture", "federationRuleId": "fdrl_fixture", "source": "ci"}
    )
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(provider)) as client,
        AsyncRouter(
            http_client=client,
            providers=["anthropic"],
            credentials={"ANTHROPIC_WORKLOAD_IDENTITY": principal},
            identity_sources=sources(lambda: IDENTITY_TOKEN, "ANTHROPIC_WORKLOAD_IDENTITY"),
        ) as router,
    ):
        assert await chat(router) == "hosted"
        # A Messages request's own betas come first, and the oauth beta is sent once, last.
        await router.messages.create(
            model="fixture-unlisted",
            max_tokens=16,
            messages=[{"role": "user", "content": "hi"}],
            extra_headers={"anthropic-beta": "oauth-2025-04-20,files-api-2025-04-14"},
        )
    assert len(exchanges) == 1
    assert len(sent) == 2
    # A minted token replaces the key, not the Messages version.
    assert [headers.get("anthropic-version") for headers in sent] == ["2023-06-01"] * 2
    for headers in sent:
        assert headers.get_list("authorization") == ["Bearer sk-ant-oat01-minted-sdk"]
        assert "x-api-key" not in headers
    assert sent[0]["anthropic-beta"] == "oauth-2025-04-20"
    assert sent[1]["anthropic-beta"] == "files-api-2025-04-14,oauth-2025-04-20"


async def test_an_azure_principal_mints_one_entra_token_that_responses_and_messages_on_the_foundry_resource_both_send_as_the_only_bearer() -> (  # noqa: E501
    None
):
    exchanges: list[dict[str, Any]] = []
    sent: list[httpx2.Request] = []

    def provider(request: httpx2.Request) -> httpx2.Response:
        if str(request.url).startswith("https://login.microsoftonline.com/"):
            exchanges.append(
                {"url": str(request.url), "body": dict(parse_qsl(request.content.decode()))}
            )
            return httpx2.Response(
                200,
                json={
                    "access_token": "entra-minted-sdk",
                    "token_type": "Bearer",
                    "expires_in": 3600,
                },
            )
        sent.append(request)
        if request.url.path.endswith("/messages"):
            return httpx2.Response(
                200,
                json={
                    "id": "msg_fixture",
                    "type": "message",
                    "role": "assistant",
                    "model": "fixture-upstream",
                    "content": [{"type": "text", "text": "hosted"}],
                    "stop_reason": "end_turn",
                    "stop_sequence": None,
                    "usage": {"input_tokens": 3, "output_tokens": 2},
                },
            )
        return Provider()(request)

    tenant_id = "00000000-0000-4000-8000-00000000aaaa"
    client_id = "00000000-0000-4000-8000-00000000cccc"

    # The key's store is down: beside a principal it is never read.
    def credentials(name: str) -> str | None:
        if name == "AZURE_WORKLOAD_IDENTITY":
            return json.dumps({"tenantId": tenant_id, "clientId": client_id, "source": "ci"})
        if name == "AZURE_RESOURCE_NAME":
            return "fixture-resource"
        if name == "AZURE_API_KEY":
            raise OSError("key store unavailable")
        return None

    # Two deployments on the Foundry resource: one on its OpenAI route, one on its Anthropic route.
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(provider)) as client,
        AsyncRouter(
            http_client=client,
            providers=["azure"],
            credentials=credentials,
            custom_models=[
                RouterCustomModel(
                    "team/azure-responses",
                    provider="azure",
                    upstream_model="fixture-deployment",
                    protocol="openai.responses",
                ),
                RouterCustomModel(
                    "team/azure-messages",
                    provider="azure",
                    upstream_model="fixture-claude",
                    protocol="anthropic.messages",
                    messages={"api_version": "2023-06-01", "max_output_tokens": 1024},
                ),
            ],
            identity_sources=sources(lambda: IDENTITY_TOKEN, "AZURE_WORKLOAD_IDENTITY"),
        ) as router,
    ):
        await router.responses.create(model="team/azure-responses", input="hi")
        await router.messages.create(
            model="team/azure-messages",
            max_tokens=16,
            messages=[{"role": "user", "content": "hi"}],
        )
    assert exchanges == [
        {
            "url": f"https://login.microsoftonline.com/{tenant_id}/oauth2/v2.0/token",
            "body": {
                "client_id": client_id,
                "scope": "https://ai.azure.com/.default",
                "grant_type": "client_credentials",
                "client_assertion_type": "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
                "client_assertion": IDENTITY_TOKEN,
            },
        }
    ]
    assert [request.url.host for request in sent] == ["fixture-resource.services.ai.azure.com"] * 2
    for request in sent:
        assert request.headers.get_list("authorization") == ["Bearer entra-minted-sdk"]
        assert "api-key" not in request.headers
        assert "x-api-key" not in request.headers


def _batch_route() -> tuple[Any, Any]:
    """A listed OpenAI Responses Group and its first-party deployment that runs native Batch."""
    authority = load_runtime()["compiled"]
    deployments = {d["deploymentId"]: d for d in authority["deployments"]}
    return next(
        (g, d)
        for g in authority["deploymentGroups"]
        if g["enabled"] and g["discovery"]["listed"] and g["clientDialectId"] == "openai.responses"
        for d in (deployments[key] for key in g["deploymentIds"])
        if d["enabled"]
        and d["providerId"] == "openai"
        and d.get("nativeBatch", {}).get("status") == "supported"
        and workload_identity_of(d) is not None
    )


@pytest.mark.parametrize("cancellable", [False, True], ids=["plain", "cancel-token"])
async def test_a_batch_bound_to_a_key_refuses_its_next_upstream_request_once_a_principal_is_set(
    cancellable: bool,
) -> None:
    group, deployment = _batch_route()
    credentials: dict[str, str] = {
        deployment["credentialResolverRef"]["reference"]: "obvious-fixture"
    }
    sent: list[tuple[str, str | None]] = []

    def provider(request: httpx2.Request) -> httpx2.Response:
        sent.append((request.url.path, request.headers.get("authorization")))
        if request.url.path.endswith("/files"):
            # The host sets the principal while the job's input file is being uploaded.
            credentials["OPENAI_WORKLOAD_IDENTITY"] = PRINCIPAL
            return httpx2.Response(200, json={"id": "fixture-file"})
        return httpx2.Response(200, json={"id": "fixture-batch", "status": "validating"})

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(provider)) as client,
        AsyncRouter(
            http_client=client,
            credentials=credentials,
            identity_sources=sources(lambda: IDENTITY_TOKEN),
            batch_receipt_secret="obvious-receipt-fixture",
        ) as router,
    ):
        with pytest.raises(BatchClientError) as refused:
            await router.batches.create(
                model=group["publicModelId"],
                operation="responses",
                items=[BatchItem(custom_id="one", body={})],
                # A cancellation token sends each request from its own task.
                options=BatchCallOptions(
                    providers=["openai"], cancel=CancelToken() if cancellable else None
                ),
            )
    assert (refused.value.status, refused.value.code) == (502, "batch_provider_error")
    # The upload used the key the job was bound to; the batch itself was never sent.
    assert sent == [("/v1/files", "Bearer obvious-fixture")]


async def test_a_batch_request_is_authorized_in_the_task_that_sends_it() -> None:
    group, deployment = _batch_route()
    credentials: dict[str, str] = {
        deployment["credentialResolverRef"]["reference"]: "obvious-fixture"
    }
    sent: list[tuple[str, str | None]] = []
    uploaded = False

    class SchedulingGap(CancelToken):
        """Sets the principal after a request's send task is scheduled and before it runs."""

        # A plain method, so the change happens when the race calls it, not when the waiter runs.
        def wait(self) -> Coroutine[Any, Any, None]:  # pyright: ignore[reportIncompatibleMethodOverride]
            if uploaded:
                credentials["OPENAI_WORKLOAD_IDENTITY"] = PRINCIPAL
            return super().wait()

    def provider(request: httpx2.Request) -> httpx2.Response:
        nonlocal uploaded
        sent.append((request.url.path, request.headers.get("authorization")))
        if request.url.path.endswith("/files"):
            uploaded = True
            return httpx2.Response(200, json={"id": "fixture-file"})
        return httpx2.Response(200, json={"id": "fixture-batch", "status": "validating"})

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(provider)) as client,
        AsyncRouter(
            http_client=client,
            credentials=credentials,
            identity_sources=sources(lambda: IDENTITY_TOKEN),
            batch_receipt_secret="obvious-receipt-fixture",
        ) as router,
    ):
        with pytest.raises(BatchClientError):
            await router.batches.create(
                model=group["publicModelId"],
                operation="responses",
                items=[BatchItem(custom_id="one", body={})],
                options=BatchCallOptions(providers=["openai"], cancel=SchedulingGap()),
            )
    assert sent == [("/v1/files", "Bearer obvious-fixture")]
