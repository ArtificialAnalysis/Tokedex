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
from tokedex.core.errors import AuthenticationError, ServerError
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
            assert "authorization" not in request.headers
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
        httpx2.AsyncClient(
            transport=httpx2.MockTransport(minting), auth=("fixture-user", "fixture-password")
        ) as client,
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


@pytest.mark.parametrize(
    ("region", "principal"),
    [("us-west-2", True), ("us-gov-west-1", True), ("us-gov-west-1", False)],
)
async def test_bedrock_native_signing_keeps_legacy_regions_only_for_static_credentials(
    region: str, principal: bool
) -> None:
    binding = "AWS_BEDROCK_WORKLOAD_IDENTITY"
    static = {
        "AWS_BEDROCK_ACCESS_KEY_ID": "FIXTURESTATIC",
        "AWS_BEDROCK_SECRET_ACCESS_KEY": "fixture-static",
        "AWS_BEDROCK_SESSION_TOKEN": "fixture-static-token",
        "AWS_BEDROCK_API_KEY": "fixture-static-api",
    }
    reads: list[str] = []
    sent: list[httpx2.Request] = []
    exchanges: list[httpx2.Request] = []

    def credentials(name: str) -> str | None:
        if name == binding and principal:
            return json.dumps({"source": "ci", "roleArn": "arn:aws:iam::000000000000:role/fixture"})
        if name == "AWS_BEDROCK_REGION":
            return region
        if name in static:
            reads.append(name)
        return static.get(name)

    def read() -> str:
        reads.append("source")
        return IDENTITY_TOKEN

    def provider(request: httpx2.Request) -> httpx2.Response:
        if str(request.url) == "https://sts.us-west-2.amazonaws.com/":
            exchanges.append(request)
            return httpx2.Response(
                200,
                content=(
                    b"<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult>"
                    b"<Credentials><AccessKeyId>FIXTURETEMP</AccessKeyId>"
                    b"<SecretAccessKey>fixture-secret</SecretAccessKey>"
                    b"<SessionToken>fixture-session</SessionToken>"
                    b"<Expiration>2099-01-01T01:00:00Z</Expiration></Credentials>"
                    b"</AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>"
                ),
            )
        sent.append(request)
        if request.url.path.endswith("/converse"):
            return httpx2.Response(
                200,
                json={
                    "output": {"message": {"role": "assistant", "content": [{"text": "hosted"}]}},
                    "stopReason": "end_turn",
                    "usage": {"inputTokens": 3, "outputTokens": 2, "totalTokens": 5},
                    "metrics": {"latencyMs": 1},
                },
            )
        if request.url.path.endswith("/invoke"):
            return httpx2.Response(
                200,
                json={
                    "id": "msg_fixture",
                    "type": "message",
                    "role": "assistant",
                    "model": "fixture",
                    "content": [{"type": "text", "text": "hosted"}],
                    "stop_reason": "end_turn",
                    "usage": {"input_tokens": 3, "output_tokens": 2},
                },
            )
        return Provider()(request)

    async with (
        httpx2.AsyncClient(
            transport=httpx2.MockTransport(provider),
            auth=("fixture-user", "fixture-password"),
            headers={"authorization": "Bearer fixture-default", "x-api-key": "fixture-default"},
            cookies={"fixture": "private"},
            params={"key": "fixture-default"},
        ) as client,
        AsyncRouter(
            http_client=client,
            providers=["amazon-bedrock"],
            credentials=credentials,
            custom_models=[
                RouterCustomModel(
                    "team/fixture-chat",
                    provider="amazon-bedrock",
                    upstream_model="fixture",
                    protocol="openai.chat-completions",
                ),
                RouterCustomModel(
                    "team/fixture-invoke",
                    provider="amazon-bedrock",
                    upstream_model="fixture",
                    protocol="anthropic.messages",
                    messages={"api_version": "2023-06-01", "max_output_tokens": 1024},
                ),
                RouterCustomModel(
                    "team/fixture-converse",
                    provider="amazon-bedrock",
                    upstream_model="fixture",
                    protocol="bedrock.converse",
                ),
            ],
            identity_sources=sources(read, binding),
        ) as router,
    ):

        async def chat_request() -> None:
            await router.chat.completions.create(
                model="team/fixture-chat", messages=[{"role": "user", "content": "hi"}]
            )

        if region == "us-gov-west-1" and principal:
            with pytest.raises(GatewayError):
                await chat_request()
            assert not reads and not sent and not exchanges
            return
        await chat_request()
        if not principal:
            assert "Credential=FIXTURESTATIC/" in sent[0].headers["authorization"]
            assert not exchanges and "source" not in reads
            return
        await router.messages.create(
            model="team/fixture-invoke", max_tokens=16, messages=[{"role": "user", "content": "hi"}]
        )
        await router.responses.create(model="team/fixture-converse", input="hi")
        compiled = load_runtime()["compiled"]
        runtime = next(
            d
            for d in compiled["deployments"]
            if d["enabled"] and d["trustedImplementationId"] == "amazon-bedrock-runtime.responses"
        )
        model = next(
            g["publicModelId"]
            for g in compiled["deploymentGroups"]
            if g["enabled"]
            and g["clientDialectId"] == "openai.responses"
            and runtime["deploymentId"] in g["deploymentIds"]
        )
        await router.responses.create(model=model, input="hi")
    assert reads == ["source"]
    assert len(exchanges) == 1 and "authorization" not in exchanges[0].headers
    for request in [*exchanges, *sent]:
        assert not request.url.query
        assert "cookie" not in request.headers and "x-api-key" not in request.headers
    assert dict(parse_qsl(exchanges[0].content.decode()))["WebIdentityToken"] == IDENTITY_TOKEN
    assert [req.url.path for req in sent] == [
        "/v1/chat/completions",
        "/model/fixture/invoke",
        "/model/fixture/converse",
        "/openai/v1/responses",
    ]
    for req in sent:
        service = "bedrock-mantle" if "mantle" in req.url.host else "bedrock"
        assert "Credential=FIXTURETEMP/" in req.headers["authorization"]
        assert f"/us-west-2/{service}/aws4_request" in req.headers["authorization"]
        assert req.headers["x-amz-security-token"] == "fixture-session"


@pytest.mark.parametrize("iam_status", [200, 403, 307])
async def test_vertex_impersonation_never_uses_the_intermediate_bearer_or_key_for_inference(
    iam_status: int,
) -> None:
    denied = iam_status != 200
    requests: list[httpx2.Request] = []
    reads: list[str] = []

    def credentials(name: str) -> str | None:
        reads.append(name)
        assert name != "VERTEX_SERVICE_ACCOUNT_JSON"
        return {
            "VERTEX_PROJECT": "fixture-project",
            "VERTEX_WORKLOAD_IDENTITY": json.dumps(
                {
                    "source": "ci",
                    "projectNumber": "12345",
                    "poolId": "pool",
                    "providerId": "issuer",
                    "serviceAccountEmail": "fixture-project@appspot.gserviceaccount.com",
                }
            ),
        }.get(name)

    def provider(request: httpx2.Request) -> httpx2.Response:
        requests.append(request)
        if str(request.url) == "https://sts.googleapis.com/v1/token":
            return httpx2.Response(
                200,
                json={
                    "access_token": "fixture-intermediate",
                    "token_type": "Bearer",
                    "expires_in": 3600,
                },
            )
        if request.url.host == "iamcredentials.googleapis.com":
            if denied:
                return httpx2.Response(
                    iam_status,
                    headers={"location": "https://redirect.example.invalid/"},
                    json={"error": "fixture-intermediate"},
                )
            return httpx2.Response(
                200, json={"accessToken": "fixture-final", "expireTime": "2026-01-01T01:00:00Z"}
            )
        return httpx2.Response(
            200,
            json={
                "candidates": [
                    {
                        "content": {"role": "model", "parts": [{"text": "ready"}]},
                        "finishReason": "STOP",
                        "index": 0,
                    }
                ],
                "usageMetadata": {
                    "promptTokenCount": 1,
                    "candidatesTokenCount": 1,
                    "totalTokenCount": 2,
                },
            },
        )

    async with (
        httpx2.AsyncClient(
            transport=httpx2.MockTransport(provider),
            auth=("ignored", "ignored"),
            headers={"authorization": "Bearer ignored", "x-api-key": "ignored"},
            cookies={"session": "ignored"},
            params={"key": "ignored"},
            follow_redirects=True,
        ) as client,
        AsyncRouter(
            http_client=client,
            credentials=credentials,
            now=lambda: 1_767_225_600,
            providers=["vertex"],
            identity_sources=sources(lambda: IDENTITY_TOKEN, "VERTEX_WORKLOAD_IDENTITY"),
            custom_models=[
                RouterCustomModel(
                    "team/vertex",
                    provider="vertex",
                    upstream_model="fixture-gemini",
                    protocol="google.generate-content",
                )
            ],
        ) as router,
    ):
        result = router.chat.completions.create(
            model="team/vertex", messages=[{"role": "user", "content": "hi"}]
        )
        if denied:
            with pytest.raises(AuthenticationError if iam_status == 403 else ServerError) as fault:
                await result
            assert "fixture-intermediate" not in repr(fault.value) + str(fault.value)
        else:
            assert (await result).choices[0].message.content == "ready"
    assert "VERTEX_SERVICE_ACCOUNT_JSON" not in reads
    assert [r.url.host for r in requests] == [
        "sts.googleapis.com",
        "iamcredentials.googleapis.com",
    ] + ([] if denied else ["aiplatform.googleapis.com"])
    assert [r.headers.get("authorization") for r in requests] == [
        None,
        "Bearer fixture-intermediate",
    ] + ([] if denied else ["Bearer fixture-final"])
    for request in requests:
        assert "cookie" not in request.headers and "x-api-key" not in request.headers
        assert "key" not in request.url.params
