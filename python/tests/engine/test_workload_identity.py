"""Workload identity federation reproduces the shared minting vector and TypeScript's minter."""

from __future__ import annotations

import asyncio
import base64
import gc
import json
import weakref
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import AsyncExitStack
from dataclasses import replace
from datetime import UTC, datetime
from typing import Any
from urllib.parse import parse_qsl

import httpx2
import pytest

from tokedex.catalogue import load_runtime
from tokedex.conformance import vectors_root
from tokedex.core.errors import NetworkError, ProviderError, RouterError
from tokedex.engine import aws_sigv4, workload_identity
from tokedex.engine.errors import GatewayError
from tokedex.engine.workload_identity import (
    WORKLOAD_IDENTITY_BINDINGS,
    AwsWorkloadIdentityProfile,
    EntraWorkloadIdentityProfile,
    IdentitySource,
    PrincipalRefusal,
    WorkloadIdentityMinter,
    WorkloadIdentityPrincipal,
    authorize,
    parse_workload_identity_principal,
    workload_identity_of,
    workload_identity_profile,
)

VECTOR: dict[str, Any] = json.loads(
    (vectors_root() / "workload-identity" / "minting.json").read_text(encoding="utf-8")
)
# Headers the HTTP client adds on its own; the vector lists only what the exchange sends.
TRANSPORT_HEADERS = {"host", "content-length", "accept-encoding", "connection", "user-agent"}


def sent_headers(request: httpx2.Request) -> dict[str, str]:
    return {name: value for name, value in request.headers.items() if name not in TRANSPORT_HEADERS}


def sent_body(request: httpx2.Request) -> dict[str, Any]:
    """The exchange body: form fields for a form-encoded request, otherwise JSON."""
    if request.headers.get("content-type") == "application/x-www-form-urlencoded":
        return dict(parse_qsl(request.content.decode(), keep_blank_values=True))
    return json.loads(request.content)


# Each vector refusal: its Provider subkind, and whether it is a credential fault.
REFUSALS = {
    "credential-fault": ("Authentication", True),
    "service-unavailable": ("ServiceUnavailable", False),
    "malformed": ("ServerError", False),
    "rate-limit": ("RateLimit", False),
}


def test_the_reviewed_bindings_are_the_vectors() -> None:
    bindings = {name: dict(row) for name, row in WORKLOAD_IDENTITY_BINDINGS.items()}
    assert bindings == VECTOR["bindings"]


def test_a_binding_with_an_unknown_exchange_is_refused() -> None:
    binding = {**VECTOR["bindings"]["openai.direct"], "exchange": "future-exchange"}
    with pytest.raises(ValueError, match="unknown workload identity exchange 'future-exchange'"):
        workload_identity_profile(binding)


def test_only_a_first_party_implementation_of_its_own_provider_at_its_reviewed_origin_mints() -> (
    None
):
    deployments: list[dict[str, Any]] = load_runtime()["compiled"]["deployments"]
    minting = {
        (
            deployment.get("trustedImplementationId"),
            deployment.get("providerId"),
            deployment.get("providerApiOrigin"),
        )
        for deployment in deployments
        if workload_identity_of(deployment) is not None
    }
    reviewed = {
        (implementation, row["providerId"], row.get("globalOrigin", row["origin"]))
        for implementation, row in WORKLOAD_IDENTITY_BINDINGS.items()
        if implementation != "anthropic.vertex"  # Fixture only, no shipped deployment.
    }
    runtime_chat = (
        "amazon-bedrock-runtime.chat-completions",
        "amazon-bedrock",
        "https://bedrock-runtime.{region}.amazonaws.com/openai",
    )
    assert runtime_chat in reviewed
    assert minting == reviewed - {runtime_chat}
    for implementation, row in WORKLOAD_IDENTITY_BINDINGS.items():
        if row["exchange"] == "google-sts":
            for origin in (row["origin"], row["globalOrigin"]):
                deployment = {
                    "trustedImplementationId": implementation,
                    "providerId": "vertex",
                    "providerApiOrigin": origin.replace(".googleapis.com", ".example.invalid"),
                }
                assert workload_identity_of(deployment) is None
    first_party = {
        "trustedImplementationId": "openai.direct",
        "providerId": "openai",
        "providerApiOrigin": "https://api.openai.com",
    }
    assert workload_identity_of(first_party) is not None
    for field, other in (
        ("trustedImplementationId", "openai.compatible"),
        ("providerId", "minimax"),
        ("providerApiOrigin", "https://api.openai.com.example"),
    ):
        assert workload_identity_of({**first_party, field: other}) is None, field


@pytest.mark.parametrize("case", VECTOR["principals"], ids=lambda case: case["name"])
def test_workload_identity_principal(case: dict[str, Any]) -> None:
    parsed = parse_workload_identity_principal(case["exchange"], case["text"])
    expected = case["expected"]
    if "refused" in expected:
        assert parsed == PrincipalRefusal(expected["refused"])
    else:
        assert parsed == WorkloadIdentityPrincipal(
            case["exchange"], expected["source"], expected["ids"]
        )


@pytest.mark.parametrize("script", VECTOR["scripts"], ids=lambda script: script["name"])
async def test_workload_identity_script(script: dict[str, Any]) -> None:
    binding = VECTOR["bindings"][script["binding"]]
    clock = [float(script["startMs"])]
    state: dict[str, Any] = {"token": "", "step": script["steps"][0], "count": 0, "exchanged": None}
    accepted: set[str] = set()

    def issuer(request: httpx2.Request) -> httpx2.Response:
        assert request.method == "POST"
        if "posts" in state["step"]:
            reply = state["step"]["posts"][len(state["posts"])]
            state["posts"].append(
                {
                    "url": str(request.url),
                    "headers": sent_headers(request),
                    "body": sent_body(request),
                }
            )
            return httpx2.Response(reply["issuerStatus"], content=reply["issuerBody"].encode())
        assert str(request.url) == script["tokenUrl"]
        state["count"] += 1
        body = sent_body(request)
        assert state["exchanged"] is None, "one exchange per step"
        state["exchanged"] = {"headers": sent_headers(request), "body": body}
        assertion = str(
            body.get("subject_token", body.get("assertion", body.get("client_assertion")))
        )
        step = state["step"]
        failure = step.get("issuerFailure")
        assert failure in (None, "network"), f"unknown issuerFailure {failure}"
        if failure == "network":
            raise httpx2.ConnectError("connection reset")
        if "issuerStatus" in step:
            return httpx2.Response(
                step["issuerStatus"],
                content=step.get("issuerBody", '{"error":"fixture"}').encode(),
                headers={"content-type": "application/json"},
            )
        if script["singleUse"] and assertion in accepted:
            return httpx2.Response(401, json={"error": "fixture"})
        accepted.add(assertion)
        answer: dict[str, Any] = {
            "access_token": f"{script['tokenPrefix']}{state['count']}",
            "token_type": "Bearer",
            "expires_in": script["expiresIn"],
        }
        if binding["exchange"] == "openai-token-exchange":
            answer["expires_at"] = int(clock[0] // 1000) + script["expiresIn"]
        return httpx2.Response(200, json=answer)

    def read() -> str:
        clock[0] += state["step"].get("readMs", 0)
        return state["token"]

    sources = {"pod": IdentitySource(binding=binding["reference"], read=read)}
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(issuer)) as client:

        def start() -> WorkloadIdentityMinter:
            return WorkloadIdentityMinter(client, sources, lambda: clock[0] / 1000)

        minter = start()
        for index, step in enumerate(script["steps"]):
            state["step"] = step
            clock[0] += step["advanceMs"]
            if "token" in step:
                state["token"] = step["token"]
            if step.get("restart"):
                minter = start()
            state["exchanged"] = None
            state["posts"] = []
            result = vector_headers(script, minter, clock)
            if "refused" not in step:
                assert await result == step["sent"], f"step {index}"
            else:
                with pytest.raises(ProviderError) as fault:
                    await result
                subkind, credential_fault = REFUSALS[step["refused"]]
                assert fault.value.data.subkind == subkind, f"step {index}"
                assert (fault.value.data.credential_fault is True) is credential_fault, (
                    f"step {index}"
                )
                for secret in (script["principal"], script["tokenPrefix"], "eyJ"):
                    assert secret not in str(fault.value)
            await minter.settled()
            assert state["exchanged"] == step["exchange"], f"step {index} exchange"
            assert state["posts"] == [
                {key: post[key] for key in ("url", "headers", "body")}
                for post in step.get("posts", [])
            ], f"step {index} ordered exchanges"


async def vector_headers(
    script: dict[str, Any], minter: WorkloadIdentityMinter, clock: list[float]
) -> dict[str, str] | None:
    profile = workload_identity_profile(VECTOR["bindings"][script["binding"]])
    scope = ("tenant", "default", "KEY")
    if isinstance(profile, AwsWorkloadIdentityProfile):
        region = aws_sigv4.bedrock_region(script["origin"], script["profile"])
        session = await minter.aws(profile, region, scope, "KEY", script["principal"], [])
        signer = aws_sigv4.signer_for_key(
            script["profile"],
            session.access_key_id,
            session.secret_access_key,
            session.session_token,
            [],
            lambda: datetime.fromtimestamp(clock[0] / 1000, UTC),
        )
        return signer("POST", script["origin"] + "/v1/fixture", script["requestHeaders"], b"{}")
    return await authorize(
        script["requestHeaders"],
        static_header=script["profile"]["header"],
        identity=profile,
        principal=script["principal"],
        minter=minter,
        scope=scope,
        candidate_id="KEY",
        sensitive=[],
    )


PROFILE = workload_identity_profile(VECTOR["bindings"]["openai.direct"])
SCOPE = ("tenant", "openai-default", "OPENAI_API_KEY")
START_MS = 1_000_000_000_000.0


def principal_of(service_account_id: str = "sa-fixture", **extra: str) -> str:
    return json.dumps(
        {
            "identityProviderId": "idp-fixture",
            "serviceAccountId": service_account_id,
            "source": "pod",
            **extra,
        }
    )


PRINCIPAL = principal_of()


def jwt(n: int) -> str:
    """A synthetic JWT-shaped identity token."""
    return f"eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJwb2QifQ.sig-{n}"


def hour(n: int, now_ms: float) -> httpx2.Response:
    """A one-hour token, with OpenAI's absolute `expires_at` in seconds."""
    return httpx2.Response(
        200,
        json={
            "access_token": f"minted-{n}",
            "token_type": "Bearer",
            "expires_in": 3600,
            "expires_at": int(now_ms // 1000) + 3600,
        },
    )


class Harness:
    """One minter over one identity source named ``pod``, with a mock token endpoint."""

    def __init__(self, client_of: Callable[[httpx2.MockTransport], httpx2.AsyncClient]) -> None:
        self.clock = START_MS
        self.exchanges: list[dict[str, Any]] = []
        self.reports: list[str] = []
        self.assertion = jwt(1)
        self.principal = PRINCIPAL
        self.bound = PROFILE.reference
        self.mints = True
        self.secrets: list[str] = []
        self.respond: Callable[[int], httpx2.Response] = lambda n: hour(n, self.clock)
        self.read: Callable[[], str | Awaitable[str]] = lambda: self.assertion

        def issuer(request: httpx2.Request) -> httpx2.Response:
            self.exchanges.append(
                {
                    "url": str(request.url),
                    "headers": sent_headers(request),
                    "body": json.loads(request.content),
                }
            )
            return self.respond(len(self.exchanges))

        self._client = client_of(httpx2.MockTransport(issuer))
        self._minter: WorkloadIdentityMinter | None = None

    @property
    def minter(self) -> WorkloadIdentityMinter:
        if self._minter is None:
            sources = {"pod": IdentitySource(binding=self.bound, read=lambda: self.read())}
            self._minter = WorkloadIdentityMinter(
                self._client, sources, lambda: self.clock / 1000, self.reports.append
            )
        return self._minter

    async def headers(self) -> dict[str, str]:
        self.secrets = []
        headers = await authorize(
            {"authorization": "caller", "content-type": "application/json"},
            static_header="authorization",
            identity=PROFILE,
            principal=self.principal,
            minter=self.minter if self.mints else None,
            scope=SCOPE,
            candidate_id="OPENAI_API_KEY",
            sensitive=self.secrets,
        )
        assert headers is not None
        return headers

    async def bearer(self) -> str:
        return (await self.headers())["authorization"]


@pytest.fixture
async def harness() -> AsyncIterator[Callable[[], Harness]]:
    async with AsyncExitStack() as stack:

        def client_of(transport: httpx2.MockTransport) -> httpx2.AsyncClient:
            client = httpx2.AsyncClient(transport=transport)
            stack.push_async_callback(client.aclose)
            return client

        yield lambda: Harness(client_of)


def assert_fails(error: BaseException, kind: type[RouterError], subkind: str) -> None:
    assert isinstance(error, kind)
    data: Any = error.data
    assert data.subkind == subkind
    for secret in ("minted", "eyJ", "idp-fixture"):
        assert secret not in str(error)


async def test_a_principal_is_exchanged_once_and_every_secret_it_touches_is_registered(
    harness: Callable[[], Harness],
) -> None:
    h = harness()
    assert await h.headers() == {
        "content-type": "application/json",
        "authorization": "Bearer minted-1",
    }
    assert [exchange["url"] for exchange in h.exchanges] == [PROFILE.token_endpoint]
    for secret in ("minted-1", PRINCIPAL, jwt(1)):
        assert secret in h.secrets
    await h.headers()
    assert len(h.exchanges) == 1


async def test_a_failed_exchange_is_retried_ten_seconds_after_it_was_sent_however_long_it_took(
    harness: Callable[[], Harness],
) -> None:
    h = harness()

    # The source read takes 12 s and the failed exchange 5 s: it was sent at 12 s.
    def slow() -> str:
        h.clock += 12_000
        return h.assertion

    def unavailable() -> httpx2.Response:
        h.clock += 5_000
        return httpx2.Response(503, json={})

    h.read = slow
    h.respond = lambda n: unavailable() if n == 1 else hour(n, h.clock)
    for _ in range(2):
        with pytest.raises(RouterError) as failed:
            await h.headers()
        assert_fails(failed.value, ProviderError, "ServiceUnavailable")
    assert len(h.exchanges) == 1
    h.clock += 5_000
    assert await h.bearer() == "Bearer minted-2"
    assert h.reports == [
        "workload identity for OPENAI_WORKLOAD_IDENTITY: source pod: "
        "credential exchange failed: http status 503",
        "workload identity for OPENAI_WORKLOAD_IDENTITY: minted",
    ]


async def test_a_cached_exchange_failure_releases_the_requests_sensitive_values(
    harness: Callable[[], Harness],
) -> None:
    class Sensitive(list[str]):
        pass

    h = harness()
    h.respond = lambda _: httpx2.Response(403, json={"detail": "minted-secret"})

    async def refused() -> weakref.ReferenceType[Sensitive]:
        sensitive = Sensitive()
        with pytest.raises(ProviderError) as failed:
            await h.minter.token(PROFILE, SCOPE, "OPENAI_API_KEY", PRINCIPAL, sensitive)
        assert_fails(failed.value, ProviderError, "Authentication")
        assert failed.value.data.credential_fault
        assert h.assertion in sensitive
        return weakref.ref(sensitive)

    # Keep the minter alive across the retry. A cached traceback would pin the exchange
    # frame, including the caller's list of secrets and the issuer response.
    original = await refused()
    with pytest.raises(ProviderError) as retry:
        await h.headers()
    assert_fails(retry.value, ProviderError, "Authentication")
    assert retry.value.data.credential_fault
    assert len(h.exchanges) == 1
    gc.collect()
    assert original() is None


async def test_an_unexpected_parser_failure_is_sanitized_before_reporting_and_retry(
    harness: Callable[[], Harness], monkeypatch: pytest.MonkeyPatch
) -> None:
    h = harness()

    def fail(content: bytes, *_: object) -> None:
        raise ValueError(content.decode())

    monkeypatch.setattr(workload_identity, "_minted", fail)
    for _ in range(2):
        with pytest.raises(ProviderError) as failed:
            await h.headers()
        assert_fails(failed.value, ProviderError, "ServerError")
        assert failed.value.data.invalid_response
    assert len(h.exchanges) == 1
    assert h.reports == [
        "workload identity for OPENAI_WORKLOAD_IDENTITY: source pod: "
        "credential exchange failed: malformed response"
    ]


async def test_one_deadline_bounds_the_source_read_and_the_exchange(
    harness: Callable[[], Harness], monkeypatch: pytest.MonkeyPatch
) -> None:
    h = harness()

    # A source that answers at the deadline on the minter's clock is never exchanged.
    def late() -> str:
        h.clock += 30_000
        return h.assertion

    h.read = late
    with pytest.raises(RouterError) as late_failure:
        await h.headers()
    assert_fails(late_failure.value, NetworkError, "Timeout")

    # A source that never answers is cut off by the same deadline.
    monkeypatch.setattr(workload_identity, "_MINT_TIMEOUT_MS", 50)
    never = asyncio.Event()

    async def stalled() -> str:
        await never.wait()
        return h.assertion

    h.read = stalled
    h.clock += 10_000
    with pytest.raises(RouterError) as stalled_failure:
        await h.headers()
    assert_fails(stalled_failure.value, NetworkError, "Timeout")
    assert h.exchanges == []


async def test_sts_success_finishing_at_the_deadline_is_never_cached() -> None:
    script = next(s for s in VECTOR["scripts"] if s["binding"] == "amazon-bedrock.converse")
    step = script["steps"][0]
    clock = [float(script["startMs"])]
    calls = 0

    class Reply(httpx2.AsyncByteStream):
        async def __aiter__(self) -> AsyncIterator[bytes]:
            yield step["posts"][0]["issuerBody"].encode()
            # The bytes arrive early, but the final read completing the body takes time.
            clock[0] += 30_000 if calls == 1 else 29_999

    def issuer(_: httpx2.Request) -> httpx2.Response:
        nonlocal calls
        calls += 1
        return httpx2.Response(200, stream=Reply())

    sources = {"pod": IdentitySource(binding="AWS_BEDROCK_WORKLOAD_IDENTITY", read=lambda: jwt(1))}
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(issuer)) as client:
        minter = WorkloadIdentityMinter(client, sources, lambda: clock[0] / 1000)
        with pytest.raises(NetworkError) as late:
            await vector_headers(script, minter, clock)
        assert_fails(late.value, NetworkError, "Timeout")
        # The retry interval has already elapsed since sending. Only a fresh session can sign.
        signed = await vector_headers(script, minter, clock)
        assert calls == 2
        assert signed and signed["x-amz-security-token"] == step["sent"]["x-amz-security-token"]


@pytest.mark.parametrize(
    ("expires_in", "expires_at_s", "served_ms"),
    [(7200, 600, 570_000), (600, 7200, 570_000), (7200, 36_000, 3_570_000)],
    ids=["expires_at first", "expires_in first", "the OpenAI hour"],
)
async def test_a_token_lives_until_the_earliest_of_its_expiries_and_an_openai_hour(
    harness: Callable[[], Harness], expires_in: int, expires_at_s: int, served_ms: int
) -> None:
    h = harness()
    h.respond = lambda n: (
        httpx2.Response(
            200,
            json={
                "access_token": f"minted-{n}",
                "token_type": "Bearer",
                "expires_in": expires_in,
                "expires_at": int(h.clock // 1000) + expires_at_s,
            },
        )
        if n == 1
        else httpx2.Response(503, json={})
    )
    await h.headers()
    # Served until 30 s before the earliest expiry, while the refresh behind it fails.
    h.clock += served_ms - 1
    assert await h.bearer() == "Bearer minted-1"
    await h.minter.settled()
    # Then no longer served: the refresh's failure answers until its retry is due.
    h.clock += 1
    with pytest.raises(RouterError) as expired:
        await h.headers()
    assert_fails(expired.value, ProviderError, "ServiceUnavailable")
    assert len(h.exchanges) == 2


async def test_past_the_soft_deadline_concurrent_requests_share_one_exchange_of_the_unchanged_identity_token_and_a_transient_failure_keeps_the_held_token(  # noqa: E501
    harness: Callable[[], Harness],
) -> None:
    h = harness()
    await h.headers()
    h.respond = lambda n: httpx2.Response(503, json={}) if n == 2 else hour(n, h.clock)
    # Past the soft deadline (2370 s): three requests at once, one exchange behind them, and it
    # fails.
    h.clock += 2_500_000
    assert await asyncio.gather(h.bearer(), h.bearer(), h.bearer()) == ["Bearer minted-1"] * 3
    await h.minter.settled()
    assert [exchange["body"]["subject_token"] for exchange in h.exchanges] == [jwt(1), jwt(1)]
    # The held token still answers; ten seconds after the failure the same identity token is
    # exchanged again, and recovers.
    h.clock += 10_000
    assert await h.bearer() == "Bearer minted-1"
    await h.minter.settled()
    assert len(h.exchanges) == 3
    assert await h.bearer() == "Bearer minted-3"


async def test_entra_deployments_share_a_token_only_when_they_ask_for_the_same_scope() -> None:
    exchanges: list[str] = []

    def issuer(request: httpx2.Request) -> httpx2.Response:
        exchanges.append(f"{request.url} {sent_body(request)['scope']}")
        return httpx2.Response(
            200,
            json={
                "access_token": f"entra-{len(exchanges)}",
                "token_type": "Bearer",
                "expires_in": 3600,
            },
        )

    def entra(scope: str) -> EntraWorkloadIdentityProfile:
        return EntraWorkloadIdentityProfile(
            "https://login.fixture.invalid/{tenantId}/oauth2/v2.0/token",
            scope,
            "AZURE_WORKLOAD_IDENTITY",
        )

    principal = json.dumps(
        {
            "tenantId": "00000000-0000-4000-8000-00000000aaaa",
            "clientId": "00000000-0000-4000-8000-00000000cccc",
            "source": "pod",
        }
    )
    scope = ("tenant", "azure-default", "AZURE_API_KEY")
    sources = {"pod": IdentitySource(binding="AZURE_WORKLOAD_IDENTITY", read=lambda: jwt(1))}
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(issuer)) as client:
        minter = WorkloadIdentityMinter(client, sources, lambda: START_MS / 1000)
        tokens = [
            await minter.token(entra(audience), scope, "AZURE_API_KEY", principal, [])
            for audience in (
                "https://ai.azure.com/.default",
                "https://ai.azure.com/.default",
                "https://cognitiveservices.azure.com/.default",
            )
        ]
    assert tokens == ["entra-1", "entra-1", "entra-2"]
    endpoint = (
        "https://login.fixture.invalid/00000000-0000-4000-8000-00000000aaaa/oauth2/v2.0/token"
    )
    assert exchanges == [
        f"{endpoint} https://ai.azure.com/.default",
        f"{endpoint} https://cognitiveservices.azure.com/.default",
    ]


async def test_concurrent_requests_share_one_exchange(harness: Callable[[], Harness]) -> None:
    h = harness()
    bearers = await asyncio.gather(h.bearer(), h.bearer(), h.bearer())
    assert bearers == ["Bearer minted-1"] * 3
    assert len(h.exchanges) == 1


async def test_an_unbound_source_and_a_host_that_does_not_mint_refuse(
    harness: Callable[[], Harness],
) -> None:
    plain = harness()

    async def with_principal(principal: str | None) -> dict[str, str] | None:
        return await authorize(
            {},
            static_header="authorization",
            identity=PROFILE,
            principal=principal,
            minter=plain.minter,
            scope=SCOPE,
            candidate_id="OPENAI_API_KEY",
            sensitive=[],
        )

    # Without a principal the key is used.
    assert await with_principal(None) is None
    assert await with_principal("") is None
    # Whitespace is a principal that is set, refused as invalid: it never makes way for the key.
    with pytest.raises(GatewayError, match="not one JSON object"):
        await with_principal(" ")
    unbound = harness()
    unbound.bound = "ANOTHER_BINDING"
    not_minting = harness()
    not_minting.mints = False
    refusals = [
        (unbound, "workload identity source pod is not bound to OPENAI_WORKLOAD_IDENTITY"),
        (not_minting, "workload-identity is not installed on this host"),
    ]
    for h, message in refusals:
        with pytest.raises(GatewayError, match=message) as refused:
            await h.headers()
        assert refused.value.kind == "Configuration"
        assert h.exchanges == []


async def test_readiness_admits_a_principal_only_when_it_parses_and_names_a_bound_source(
    harness: Callable[[], Harness],
) -> None:
    minter = harness().minter
    assert minter.admits(PROFILE, PRINCIPAL)
    assert not minter.admits(PROFILE, PRINCIPAL.replace('"pod"', '"other"'))
    assert not minter.admits(PROFILE, '{"source":"pod"}')
    assert not minter.admits(
        replace(PROFILE, reference="ANOTHER_BINDING"),
        PRINCIPAL,
    )


async def test_a_principals_client_id_is_sent_as_client_id(
    harness: Callable[[], Harness],
) -> None:
    h = harness()
    h.principal = principal_of(clientId="client-fixture")
    await h.headers()
    assert h.exchanges[0]["body"]["client_id"] == "client-fixture"


async def test_anthropic_spent_identity_tokens_are_kept_until_they_expire_and_fail_closed_past_64(
    harness: Callable[[], Harness],
) -> None:
    anthropic = workload_identity_profile(VECTOR["bindings"]["anthropic.direct"])
    h = harness()
    h.bound = anthropic.reference
    h.respond = lambda n: httpx2.Response(
        200, json={"access_token": f"sk-ant-oat01-minted-{n}", "expires_in": 1200}
    )

    def expiring(n: int) -> str:
        claims = json.dumps({"sub": f"pod-{n}", "exp": int(h.clock // 1000) + 600})
        payload = base64.urlsafe_b64encode(claims.encode()).decode().rstrip("=")
        return f"eyJhbGciOiJSUzI1NiJ9.{payload}.sig-{n}"

    async def send(organization: str) -> None:
        h.principal = json.dumps(
            {"organizationId": organization, "federationRuleId": "fdrl_fixture", "source": "pod"}
        )
        await authorize(
            {"x-api-key": "caller"},
            static_header="x-api-key",
            identity=anthropic,
            principal=h.principal,
            minter=h.minter,
            scope=("tenant", "anthropic-default", "ANTHROPIC_API_KEY"),
            candidate_id="ANTHROPIC_API_KEY",
            sensitive=[],
        )

    # Each principal is its own cache entry, so each exchanges the source's current token.
    for n in range(1, 65):
        h.assertion = expiring(n)
        await send(f"org-{n}")
    h.assertion = expiring(65)
    for _ in range(2):
        with pytest.raises(GatewayError, match="too many unexpired exchanged tokens"):
            await send("org-65")
    assert len(h.exchanges) == 64
    # Once the spent tokens expire, with five minutes for the issuer's clock, they are forgotten.
    h.clock += 900_001
    h.assertion = expiring(66)
    await send("org-66")
    assert len(h.exchanges) == 65


async def test_a_request_holding_a_valid_token_is_answered_with_it_while_its_refresh_runs(
    harness: Callable[[], Harness],
) -> None:
    h = harness()
    assert await h.bearer() == "Bearer minted-1"
    # Past the soft deadline (2370 s), the source has rotated, and its read waits to be released.
    h.clock += 2_400_000
    started, released = asyncio.Event(), asyncio.Event()

    async def rotated() -> str:
        started.set()
        await released.wait()
        return jwt(2)

    h.read = rotated
    request = asyncio.ensure_future(h.bearer())
    await started.wait()
    released.set()
    # A request that waited for the refresh would carry its token, minted-2.
    assert await request == "Bearer minted-1"
    await h.minter.settled()
    assert await h.bearer() == "Bearer minted-2"
