"""Auth profile kinds this port does not install are refused, never sent."""

# pyright: reportPrivateUsage=false

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

import httpx2
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from tests.engine.support import omit_installed_router_rows

from tokedex.catalogue import load_runtime
from tokedex.core.ir import FidelityDecision
from tokedex.engine import CompiledEngine, GatewayError
from tokedex.engine.runtime import _PreparedAttempt

Json = dict[str, Any]

TOKEN_EXCHANGE = {
    "type": "oauth2-jwt-bearer",
    "header": "authorization",
    "credentialFormat": "service-account-json.v1",
    "tokenEndpoint": "https://oauth2.fixture.invalid/token",
    "scope": "https://scope.fixture.invalid/auth/fixture",
    "assertionLifetimeSeconds": 3600,
    "refreshSkewSeconds": 300,
    "exchangeTimeoutSeconds": 30,
}


@pytest.fixture
def authority(monkeypatch: pytest.MonkeyPatch) -> Json:
    document = json.loads(
        (
            Path(__file__).parents[3] / "conformance/sdk-runtime/generic-authority.v1.json"
        ).read_text()
    )
    runtime = load_runtime()
    runtime["compiled"] = document
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)
    return runtime["compiled"]


def ready_deployments(engine: CompiledEngine) -> set[str]:
    return {
        key
        for key, deployment in engine._deployments.items()
        if engine.deployment_ready(deployment)
    }


@pytest.mark.parametrize(
    "profile",
    [
        {"type": "request-signing"},
        {"header": "authorization"},
        {"type": 7, "header": "authorization"},
        {"type": ["bearer"], "header": "authorization"},
    ],
)
async def test_an_uninstalled_auth_kind_is_not_ready_and_refused_before_any_read(
    authority: Json, profile: Json
) -> None:
    deployment = authority["deployments"][0]
    for operation in deployment["operations"]:
        operation["authProfileId"] = "fixture.uninstalled"
        operation["authProfile"] = profile
    for other in authority["deployments"][1:]:
        other["enabled"] = False
    reads: list[str] = []
    sent: list[httpx2.Request] = []

    def credential(name: str) -> str:
        reads.append(name)
        return '{"type": "service_account"}'

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(500)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials=credential, http_client=client)
        assert deployment["deploymentId"] not in ready_deployments(engine)
        assert engine.models() == []
        assert reads == []
        attempt = _PreparedAttempt(
            deployment={
                **engine._deployments[deployment["deploymentId"]],
                "operation": deployment["operations"][0],
            },
            admitted={},
            decision=FidelityDecision(
                policy="strict", provider_profile_id="fixture", fidelity="native", degradations=[]
            ),
            body={},
            sensitive_values=[],
            request_betas=[],
            cache_headers={},
            preservation=None,
            lease_ttl=60,
        )
        with pytest.raises(GatewayError) as refused:
            await engine._headers(attempt, {})
        assert refused.value.kind == "Configuration"
        assert "not installed" in str(refused.value)
        with pytest.raises(GatewayError):
            await engine.create({"model": "fixture-alpha", "input": "hi"})
    assert reads == []
    assert sent == []


async def test_oauth_deployment_uses_exchanged_header_and_reviewed_native_path(
    authority: Json,
) -> None:
    deployment = authority["deployments"][0]
    for operation in deployment["operations"]:
        operation["authProfileId"] = "fixture.exchange"
        operation["authProfile"] = TOKEN_EXCHANGE
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    material = json.dumps(
        {
            "type": "service_account",
            "client_email": "fixture@example.invalid",
            "private_key_id": "fixture",
            "private_key": key.private_bytes(
                serialization.Encoding.PEM,
                serialization.PrivateFormat.PKCS8,
                serialization.NoEncryption(),
            ).decode(),
            "token_uri": "https://untrusted.example.invalid/token",
        },
        indent=2,
    )
    sent: list[httpx2.Request] = []

    def exchange(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(
            200, json={"access_token": "fixture-access-token", "expires_in": 3600}
        )

    reference = deployment["credentialResolverRef"]["reference"]
    reads: list[str] = []

    def credential(name: str) -> str | None:
        reads.append(name)
        return material if name == reference else None

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(exchange)) as client:
        engine = CompiledEngine(credentials=credential, http_client=client)
        attempt = _PreparedAttempt(
            deployment={
                **engine._deployments[deployment["deploymentId"]],
                "operation": deployment["operations"][0],
                "nativeTransport": {
                    "basePath": "/v1",
                    "requestPath": "/projects/fixture/models/{model}:generateContent",
                    "streamPath": "/projects/fixture/models/{model}:streamGenerateContent",
                },
                "modelPathSegments": ["publisher", "native/model"],
            },
            admitted={},
            decision=FidelityDecision(
                policy="strict", provider_profile_id="fixture", fidelity="native", degradations=[]
            ),
            body={},
            sensitive_values=[],
            request_betas=[],
            cache_headers={},
            preservation=None,
            lease_ttl=60,
        )
        headers = await engine._headers(attempt, {})
        assert reads == ["OPENAI_WORKLOAD_IDENTITY", reference]
        assert headers["authorization"] == "Bearer fixture-access-token"
        assert attempt.sensitive_values == ["fixture-access-token"]
        assert engine._url(attempt, False).endswith(
            "/v1/projects/fixture/models/publisher/native%2Fmodel:generateContent"
        )
        assert engine._url(attempt, True).endswith(
            "/v1/projects/fixture/models/publisher/native%2Fmodel:streamGenerateContent"
        )
        await engine.close()
    assert len(sent) == 1 and str(sent[0].url) == TOKEN_EXCHANGE["tokenEndpoint"]


async def test_oauth_readiness_hides_credential_backend_failures(authority: Json) -> None:
    for operation in authority["deployments"][0]["operations"]:
        operation["authProfileId"] = "fixture.exchange"
        operation["authProfile"] = TOKEN_EXCHANGE
    for deployment in authority["deployments"][1:]:
        deployment["enabled"] = False
    sent: list[httpx2.Request] = []

    def read(_: str) -> str:
        raise ValueError("fixture-private-credential-backend-detail")

    def transport(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(500)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(transport)) as client:
        engine = CompiledEngine(credentials=read, http_client=client)
        assert engine.models() == []
        with pytest.raises(GatewayError) as caught:
            await engine.create({"model": "fixture-alpha", "input": "hello"})
        assert "fixture-private" not in str(caught.value)
        assert sent == []
        await engine.close()


def test_static_rows_of_the_committed_catalogue_keep_their_readiness(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = CompiledEngine(credentials=lambda _name: "fixture-credential")
    ready = ready_deployments(engine)
    assert ready

    def installs_every_kind(_self: CompiledEngine, _deployment: Json) -> bool:
        return True

    monkeypatch.setattr(CompiledEngine, "_installs_auth", installs_every_kind)
    assert ready_deployments(engine) == ready


@pytest.mark.parametrize("cached", [False, True])
async def test_static_operation_never_uses_multiline_oauth_material(
    authority: Json, cached: bool
) -> None:
    from tokedex.engine.accounts import AccountCache

    material = '{\n"type": "service_account"\n}'
    sent: list[httpx2.Request] = []

    def transport(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(500)

    key = authority["deployments"][0]["credentialResolverRef"]["reference"]
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(transport)) as client:
        # Only the key is set: a principal in its own binding is a workload identity.
        engine = CompiledEngine(
            credentials=lambda name: material if name == key else None, http_client=client
        )
        deployment = engine._deployments[authority["deployments"][0]["deploymentId"]]
        static = {
            **deployment["operations"][0],
            "authProfile": {"type": "bearer", "header": "authorization"},
        }
        oauth = {**static, "authProfile": TOKEN_EXCHANGE}
        attempt = _PreparedAttempt(
            deployment={**deployment, "operation": static, "operations": [static, oauth]},
            admitted={},
            decision=FidelityDecision(
                policy="strict", provider_profile_id="fixture", fidelity="native", degradations=[]
            ),
            body={},
            sensitive_values=[],
            request_betas=[],
            cache_headers={},
            preservation=None,
            lease_ttl=60,
        )
        accounts: AccountCache = (
            {deployment["deploymentId"]: (material, "fixture-digest")} if cached else {}
        )
        with pytest.raises(GatewayError, match="did not return a valid string") as caught:
            await engine._headers(attempt, accounts)
        assert "service_account" not in str(caught.value)
        assert sent == []
        await engine.close()


@pytest.mark.parametrize(
    "material",
    [
        '{"identityProviderId":"x"}',
        ' \t{"identityProviderId":"x"}',
        '\ufeff{"identityProviderId":"x"}',
        '\u00a0\ufeff\u2003{"identityProviderId":"x"}',
    ],
)
@pytest.mark.parametrize(
    "profile",
    [{"type": "bearer", "header": "authorization"}, {"type": "api-key", "header": "x-api-key"}],
)
async def test_static_operation_never_sends_a_json_credential(
    authority: Json, material: str, profile: Json
) -> None:
    sent: list[httpx2.Request] = []

    def transport(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(500)

    key = authority["deployments"][0]["credentialResolverRef"]["reference"]
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(transport)) as client:
        # Only the key is set: a principal in its own binding is a workload identity.
        engine = CompiledEngine(
            credentials=lambda name: material if name == key else None, http_client=client
        )
        deployment = engine._deployments[authority["deployments"][0]["deploymentId"]]
        static = {**deployment["operations"][0], "authProfile": profile}
        attempt = _PreparedAttempt(
            deployment={**deployment, "operation": static, "operations": [static]},
            admitted={},
            decision=FidelityDecision(
                policy="strict", provider_profile_id="fixture", fidelity="native", degradations=[]
            ),
            body={},
            sensitive_values=[],
            request_betas=[],
            cache_headers={},
            preservation=None,
            lease_ttl=60,
        )
        with pytest.raises(GatewayError, match="did not return a valid string") as caught:
            await engine._headers(attempt, {})
        assert "identityProviderId" not in str(caught.value)
        assert sent == []
        await engine.close()


SIGV4 = {
    "type": "aws-sigv4",
    "service": "bedrock-mantle",
    "accessKeyIdReference": "FIXTURE_AWS_KEY_ID",
    "sessionTokenReference": "FIXTURE_AWS_TOKEN",
}
SIGV4_ENV = {
    "FIXTURE_AWS_SECRET": "fixture-secret-value",
    "FIXTURE_AWS_KEY_ID": "AKIDEXAMPLE",
    "FIXTURE_AWS_TOKEN": "fixture-session-token",
}


def _signing(
    authority: Json, monkeypatch: pytest.MonkeyPatch, reference: str = "FIXTURE_AWS_SECRET"
) -> Json:
    from tokedex.engine.runtime import load_provider_facts

    deployment = authority["deployments"][0]
    facts = copy.deepcopy(load_provider_facts())
    facts["providerBindings"].append(
        {
            "providerId": deployment["providerId"],
            "trustedImplementationId": deployment["trustedImplementationId"],
            "origin": "https://bedrock-mantle.us-west-2.api.aws",
            "providerTenantId": deployment["providerTenantId"],
            "credential": reference,
        }
    )
    monkeypatch.setattr("tokedex.engine.runtime.load_provider_facts", lambda: facts)
    deployment["providerApiOrigin"] = "https://bedrock-mantle.us-west-2.api.aws"
    deployment["credentialResolverRef"] = {"kind": "environment", "reference": reference}
    for operation in deployment["operations"]:
        operation["authProfileId"] = "fixture.sigv4"
        operation["authProfile"] = SIGV4
    for other in authority["deployments"][1:]:
        other["enabled"] = False
    return deployment


async def test_aws_sigv4_signs_the_exact_request_with_companion_credentials(
    authority: Json, monkeypatch: pytest.MonkeyPatch
) -> None:
    deployment = _signing(authority, monkeypatch)
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(
            200,
            json={
                "id": "chatcmpl-fixture",
                "object": "chat.completion",
                "created": 1,
                "model": deployment["upstreamModelId"],
                "choices": [
                    {
                        "index": 0,
                        "finish_reason": "stop",
                        "message": {"role": "assistant", "content": "Hello!"},
                    }
                ],
                "usage": {"prompt_tokens": 2, "completion_tokens": 3, "total_tokens": 5},
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials=SIGV4_ENV.get, http_client=client)
        assert deployment["deploymentId"] in ready_deployments(engine)
        await engine.create({"model": "fixture-alpha", "input": "hi"})
        await engine.close()
    assert len(sent) == 1
    request = sent[0]
    assert str(request.url).startswith("https://bedrock-mantle.us-west-2.api.aws/")
    authorization = request.headers["authorization"]
    assert (
        authorization.startswith("AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/")
        and "/us-west-2/bedrock-mantle/aws4_request, SignedHeaders=" in authorization
    )
    assert request.headers["x-amz-security-token"] == "fixture-session-token"
    assert "fixture-secret-value" not in str(request.headers)
    # The signature covers these exact bytes: re-signing them reproduces it.
    from datetime import datetime

    from tokedex.engine.aws_sigv4 import sign_aws_request

    resigned, _ = sign_aws_request(
        access_key_id="AKIDEXAMPLE",
        secret_access_key="fixture-secret-value",
        session_token="fixture-session-token",
        region="us-west-2",
        service="bedrock-mantle",
        method=request.method,
        url=str(request.url),
        headers={
            name: value
            for name, value in request.headers.items()
            if name not in {"authorization", "host", "x-amz-date", "x-amz-security-token"}
        },
        body=request.content,
        now=datetime.strptime(request.headers["x-amz-date"], "%Y%m%dT%H%M%S%z"),
    )
    assert resigned["authorization"] == authorization


async def test_aws_sigv4_signs_the_built_request_over_client_defaults_and_client_auth(
    authority: Json, monkeypatch: pytest.MonkeyPatch
) -> None:
    _signing(authority, monkeypatch)
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(500)

    # No reviewed session token: a client default one must not ship, nor may
    # client-level BasicAuth replace the signature.
    env = {name: value for name, value in SIGV4_ENV.items() if name != "FIXTURE_AWS_TOKEN"}
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(upstream),
        headers={"x-amz-security-token": "stale-default", "x-fixture-default": "kept"},
        auth=("fixture-user", "fixture-password"),
    ) as client:
        engine = CompiledEngine(credentials=env.get, http_client=client)
        with pytest.raises(Exception):  # noqa: B017, PT011 - the 500 is not under test
            await engine.create({"model": "fixture-alpha", "input": "hi"})
        await engine.close()
    assert len(sent) == 1
    request = sent[0]
    assert "x-amz-security-token" not in request.headers
    assert request.headers["authorization"].startswith("AWS4-HMAC-SHA256 ")
    assert "x-fixture-default" in request.headers["authorization"].split("SignedHeaders=")[1]
    assert request.headers["host"] == "bedrock-mantle.us-west-2.api.aws"


@pytest.mark.parametrize(
    ("reference", "env"),
    [
        ("AWS_SECRET_ACCESS_KEY", {**SIGV4_ENV, "AWS_SECRET_ACCESS_KEY": "kms-secret"}),
        ("FIXTURE_AWS_SECRET", {**SIGV4_ENV, "FIXTURE_AWS_KEY_ID": ""}),
    ],
    ids=["ambient-secret", "missing-key-id"],
)
async def test_aws_sigv4_is_unready_for_an_ambient_secret_or_a_missing_key_id(
    authority: Json, monkeypatch: pytest.MonkeyPatch, reference: str, env: dict[str, str]
) -> None:
    deployment = _signing(authority, monkeypatch, reference)
    sent: list[httpx2.Request] = []
    reads: list[str] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(500)

    def read(name: str) -> str | None:
        reads.append(name)
        return env.get(name)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials=read, http_client=client)
        assert deployment["deploymentId"] not in ready_deployments(engine)
        with pytest.raises(GatewayError):
            await engine.create({"model": "fixture-alpha", "input": "hi"})
        await engine.close()
    assert sent == []
    # An ambient AWS name is refused before it is ever read.
    assert "AWS_SECRET_ACCESS_KEY" not in reads


async def test_a_signing_profile_id_without_delivered_metadata_is_never_bearer(
    authority: Json, monkeypatch: pytest.MonkeyPatch
) -> None:
    deployment = _signing(authority, monkeypatch)
    for operation in deployment["operations"]:
        operation.pop("authProfile")
        operation["authProfileId"] = "fixture-undelivered.aws-sigv4"
    reads: list[str] = []

    def read(name: str) -> str | None:
        reads.append(name)
        return SIGV4_ENV.get(name)

    engine = CompiledEngine(credentials=read)
    assert deployment["deploymentId"] not in ready_deployments(engine)
    await engine.close()
    assert "FIXTURE_AWS_SECRET" not in reads


@pytest.mark.parametrize(
    "operation",
    [
        {
            "authProfileId": "fixture.bearer",
            "authProfile": {"type": "bearer", "header": "authorization"},
        },
        {"authProfileId": "fixture-signing.bearer"},
    ],
    ids=["explicit-bearer", "derived-bearer-id"],
)
async def test_a_signing_host_row_is_served_only_with_its_own_profile(
    authority: Json, monkeypatch: pytest.MonkeyPatch, operation: Json
) -> None:
    import tokedex.engine.runtime as runtime_module

    deployment = _signing(authority, monkeypatch)
    deployment["providerId"] = "fixture-signing"
    facts = runtime_module.load_provider_facts()  # the fixture's patched facts
    for binding in facts["providerBindings"]:
        if binding["origin"] == deployment["providerApiOrigin"]:
            binding["providerId"] = "fixture-signing"
    facts["openAiCompatibleHosts"] = [
        *facts["openAiCompatibleHosts"],
        # A signing row pins only deployments on its own origin, so it sits on this one's.
        {
            "providerId": "fixture-signing",
            "origin": deployment["providerApiOrigin"],
            "pathPrefix": "/v1",
            "authProfile": SIGV4,
        },
    ]
    for entry in deployment["operations"]:
        entry.pop("authProfile", None)
        entry.update(operation)
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(500)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        engine = CompiledEngine(credentials=SIGV4_ENV.get, http_client=client)
        assert deployment["deploymentId"] not in ready_deployments(engine)
        await engine.close()
    assert sent == []
    # The row's own profile id is installed.
    for entry in deployment["operations"]:
        entry.pop("authProfile", None)
        entry["authProfileId"] = "fixture-signing.aws-sigv4"
    engine = CompiledEngine(credentials=SIGV4_ENV.get)
    assert deployment["deploymentId"] in ready_deployments(engine)
    await engine.close()
