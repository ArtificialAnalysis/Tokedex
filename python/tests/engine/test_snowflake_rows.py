"""Snowflake Cortex Chat on the reviewed row: its key-pair JWT, and its refusals.

A shipped Chat deployment is rebound to the Snowflake row (the TypeScript
reference is the OpenAI-compatible ``snowflake`` row), on an invented account
and user, signed with the shared disposable fixture key. The provider is a
local stub; nothing leaves the process.
"""

from __future__ import annotations

import base64
import copy
import hashlib
import json
from collections.abc import Callable
from typing import Any

import httpx2
import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from tests.engine.support import ManagedEngine, omit_installed_router_rows

from tokedex.catalogue import content_digest, load_runtime
from tokedex.conformance.vectors import vectors_root
from tokedex.engine import CompiledEngine, snowflake_hosts
from tokedex.engine.runtime import CallOptions, load_provider_facts

Json = dict[str, Any]

ROW = snowflake_hosts.ROW
MODEL = "fixture-snowflake-model"
UPSTREAM = "fixture-upstream-model"
ACCOUNT = "fixture-account"
USER = "fixture_user"
CHAT_URL = f"https://{ACCOUNT}.snowflakecomputing.com/api/v2/cortex/v1/chat/completions"
_DER = (vectors_root().parent / "fixtures" / "snowflake-keypair-jwt" / "test-key.der").read_bytes()
_DASHES = "-" * 5
_BODY = base64.b64encode(_DER).decode()
KEY = (
    f"{_DASHES}BEGIN PRIVATE KEY{_DASHES}\n"
    + "\n".join(_BODY[index : index + 64] for index in range(0, len(_BODY), 64))
    + f"\n{_DASHES}END PRIVATE KEY{_DASHES}\n"
)
ENVIRONMENT = {"SNOWFLAKE_PRIVATE_KEY": KEY, "SNOWFLAKE_USER": USER, "SNOWFLAKE_ACCOUNT": ACCOUNT}
REPLY: Json = {
    "id": "chatcmpl-fixture",
    "object": "chat.completion",
    "created": 1,
    "model": UPSTREAM,
    "choices": [
        {"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": "ready"}}
    ],
    "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
}


def test_the_reviewed_row_equals_the_typescript_row() -> None:
    vector = json.loads((vectors_root() / "snowflake" / "host-row.json").read_text())
    assert {key: value for key, value in vector.items() if key != "note"} == ROW


def _rebind(
    monkeypatch: pytest.MonkeyPatch, change: Callable[[Json, Json], None] | None = None
) -> None:
    runtime = load_runtime()
    compiled = runtime["compiled"]
    deployments = {entry["deploymentId"]: entry for entry in compiled["deployments"]}
    group = next(
        entry
        for entry in compiled["deploymentGroups"]
        if entry["enabled"]
        and entry["clientDialectId"] == "openai.responses"
        and len(entry["deploymentIds"]) == 1
        and deployments[entry["deploymentIds"][0]]["operations"][0]["providerDialectId"]
        == ROW["providerDialectId"]
        and not deployments[entry["deploymentIds"][0]].get("nativeTransport")
    )
    group["publicModelId"] = MODEL
    deployment = deployments[group["deploymentIds"][0]]
    deployment.update(
        {
            "providerId": ROW["providerId"],
            "providerTenantId": ROW["providerTenantId"],
            "trustedImplementationId": ROW["implementationId"],
            "providerApiOrigin": ROW["origin"],
            "slots": copy.deepcopy(ROW["slots"]),
            "slotResolverRefs": copy.deepcopy(ROW["slotResolverRefs"]),
            "upstreamModelId": UPSTREAM,
            "credentialResolverRef": {"kind": "environment", "reference": ROW["credential"]},
        }
    )
    for key in ("wireModelId", "modelPathSegments", "nativeTransport"):
        deployment.pop(key, None)
    for operation in deployment["operations"]:
        operation["authProfileId"] = ROW["authProfileId"]
        operation["authProfile"] = copy.deepcopy(ROW["authProfile"])
    if change is not None:
        change(deployment, compiled)
    compiled["contentDigest"] = content_digest(
        compiled["schemaVersion"] + "/content",
        {key: value for key, value in compiled.items() if key != "contentDigest"},
    )
    facts = copy.deepcopy(load_provider_facts())
    # The provider-facts row follows the deployment, as a delivery would.
    facts["providerBindings"].append(
        {
            "providerId": deployment["providerId"],
            "trustedImplementationId": ROW["implementationId"],
            "origin": deployment["providerApiOrigin"],
            "providerTenantId": deployment["providerTenantId"],
            "credential": deployment["credentialResolverRef"]["reference"],
        }
    )
    monkeypatch.setattr("tokedex.engine.runtime.load_provider_facts", lambda: facts)
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)


async def _run(
    environment: dict[str, str | None],
    reply: Callable[[httpx2.Request], httpx2.Response] | None = None,
) -> tuple[list[httpx2.Request], list[str], Any, BaseException | None]:
    sent: list[httpx2.Request] = []
    reads: list[str] = []

    def upstream(outgoing: httpx2.Request) -> httpx2.Response:
        sent.append(outgoing)
        return reply(outgoing) if reply is not None else httpx2.Response(200, json=REPLY)

    def credential(name: str) -> str | None:
        reads.append(name)
        return environment.get(name)

    result: Any = None
    error: BaseException | None = None
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(credentials=credential, http_client=client) as router:
            try:
                result = await router.create(
                    {"model": MODEL, "maxOutputTokens": 64, "input": "Hi"}, CallOptions()
                )
            except Exception as caught:  # noqa: BLE001 - the error itself is what is checked
                error = caught
    return sent, reads, result, error


def _segment(value: str) -> Json:
    decoded: Json = json.loads(base64.urlsafe_b64decode(value + "=" * (-len(value) % 4)))
    return decoded


def _verified(request: httpx2.Request) -> str:
    assert request.headers["x-snowflake-authorization-token-type"] == "KEYPAIR_JWT"
    scheme, _, token = request.headers["authorization"].partition(" ")
    assert scheme == "Bearer"
    header, claims, signature = token.split(".")
    key = serialization.load_der_private_key(_DER, password=None)
    assert isinstance(key, rsa.RSAPrivateKey)
    spki = key.public_key().public_bytes(
        serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    fingerprint = "SHA256:" + base64.b64encode(hashlib.sha256(spki).digest()).decode()
    assert _segment(header) == {"alg": "RS256", "typ": "JWT"}
    payload = _segment(claims)
    assert payload["iss"] == f"FIXTURE-ACCOUNT.FIXTURE_USER.{fingerprint}"
    assert payload["sub"] == "FIXTURE-ACCOUNT.FIXTURE_USER"
    assert payload["exp"] - payload["iat"] == ROW["authProfile"]["tokenLifetimeSeconds"]
    key.public_key().verify(
        base64.urlsafe_b64decode(signature + "=" * (-len(signature) % 4)),
        f"{header}.{claims}".encode(),
        padding.PKCS1v15(),
        hashes.SHA256(),
    )
    return token


async def test_a_snowflake_chat_request_is_signed_with_its_key_pair_jwt_at_the_chat_url(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _rebind(monkeypatch)
    sent, _, result, error = await _run(dict(ENVIRONMENT))
    assert error is None and result.status == "completed"
    assert len(sent) == 1
    request = sent[0]
    assert str(request.url) == CHAT_URL
    _verified(request)
    body = json.loads(request.content)
    assert body["model"] == UPSTREAM
    assert body["max_completion_tokens"] == 64 and "max_tokens" not in body
    assert "PRIVATE KEY" not in request.content.decode()


async def test_an_uppercase_snowflake_account_reaches_its_lowercase_host_with_uppercase_claims(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The account as Snowflake prints it: hostnames are case-insensitive."""
    _rebind(monkeypatch)
    sent, _, result, error = await _run({**ENVIRONMENT, "SNOWFLAKE_ACCOUNT": ACCOUNT.upper()})
    assert error is None and result.status == "completed"
    assert [str(request.url) for request in sent] == [CHAT_URL]
    _verified(sent[0])


@pytest.mark.parametrize(
    ("label", "environment"),
    [
        ("no user", {**ENVIRONMENT, "SNOWFLAKE_USER": None}),
        ("an invalid user", {**ENVIRONMENT, "SNOWFLAKE_USER": "fixture user"}),
        ("no key", {**ENVIRONMENT, "SNOWFLAKE_PRIVATE_KEY": None}),
        (
            "an encrypted key",
            {
                **ENVIRONMENT,
                "SNOWFLAKE_PRIVATE_KEY": KEY.replace("PRIVATE KEY", "ENCRYPTED PRIVATE KEY"),
            },
        ),
    ],
)
async def test_an_unusable_snowflake_user_or_key_sends_nothing_and_echoes_no_key(
    monkeypatch: pytest.MonkeyPatch, label: str, environment: dict[str, str | None]
) -> None:
    _rebind(monkeypatch)
    sent, _, _, error = await _run(environment)
    assert error is not None and sent == [], label
    text = repr(error) + str(error)
    for secret in ("PRIVATE KEY", _BODY[:32]):
        assert secret not in text, label


@pytest.mark.parametrize("status", [401, 307])
async def test_a_snowflake_error_or_redirect_carries_no_jwt_and_is_not_followed(
    monkeypatch: pytest.MonkeyPatch, status: int
) -> None:
    _rebind(monkeypatch)

    def echo(request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(
            status,
            json={
                "code": "390144",
                "message": f"JWT token is invalid: {request.headers['authorization']}",
            },
            headers={"location": "https://elsewhere.example.invalid/"},
        )

    sent, _, _, error = await _run(dict(ENVIRONMENT), echo)
    assert error is not None and len(sent) == 1
    token = _verified(sent[0])
    text = repr(error) + str(error) + json.dumps(getattr(error, "__dict__", {}), default=str)
    for secret in (token, token.split(".")[2], "PRIVATE KEY"):
        assert secret not in text, status


def _other(compiled: Json, deployment: Json) -> Json:
    """Another installed deployment, of another provider, with a static profile."""
    return next(
        entry
        for entry in compiled["deployments"]
        if entry is not deployment
        and entry["providerId"] != "snowflake"
        and entry.get("slots") is None
        and all(operation.get("authProfile") is None for operation in entry["operations"])
    )


def _operations(target: Json, profile: Json) -> None:
    for operation in target["operations"]:
        operation["authProfile"] = profile


PROFILE = ROW["authProfile"]
OUTSIDE: list[tuple[str, Callable[[Json, Json], None]]] = [
    (
        "a static bearer profile",
        lambda d, _: _operations(d, {"type": "bearer", "header": "authorization"}),
    ),
    (
        "another user companion",
        lambda d, _: _operations(d, {**PROFILE, "userReference": "SNOWFLAKE_FIXTURE_OTHER_USER"}),
    ),
    (
        "another token lifetime",
        lambda d, _: _operations(d, {**PROFILE, "tokenLifetimeSeconds": 600}),
    ),
    (
        "another host",
        lambda d, _: d.update(
            providerApiOrigin=ROW["origin"].replace("snowflakecomputing.com", "fixture.invalid")
        ),
    ),
    ("another slot grammar", lambda d, _: d["slots"]["account"].update(pattern="^[a-z0-9-]+$")),
    (
        "a native transport",
        lambda d, _: d.update(
            nativeTransport={"basePath": "", "requestPath": "/v1/chat/completions"}
        ),
    ),
    ("another ProviderTenant", lambda d, _: d.update(providerTenantId="snowflake-fixture-other")),
    (
        "another credential",
        lambda d, _: d["credentialResolverRef"].update(reference="SNOWFLAKE_FIXTURE_OTHER_KEY"),
    ),
    (
        "another slot reference",
        lambda d, _: d["slotResolverRefs"]["account"].update(
            reference="SNOWFLAKE_FIXTURE_OTHER_ACCOUNT"
        ),
    ),
    (
        "the user as the credential",
        lambda d, _: d["credentialResolverRef"].update(reference="SNOWFLAKE_USER"),
    ),
    (
        "the key as the account slot",
        lambda d, _: d["slotResolverRefs"]["account"].update(reference="SNOWFLAKE_PRIVATE_KEY"),
    ),
]


def _reading(name: str, role: str) -> Callable[[Json, Json], None]:
    """Another installed deployment reading a reserved name in one role."""

    def change(deployment: Json, compiled: Json) -> None:
        other = _other(compiled, deployment)
        if role == "its credential":
            other["credentialResolverRef"].update(reference=name)
        elif role == "a SigV4 companion":
            _operations(
                other, {"type": "aws-sigv4", "service": "bedrock", "accessKeyIdReference": name}
            )
        else:
            other.update(slotResolverRefs={"resource": {"kind": "environment", "reference": name}})

    return change


RESERVED: list[tuple[str, Callable[[Json, Json], None]]] = [
    (f"another deployment reading {name} as {role}", _reading(name, role))
    for name in ("SNOWFLAKE_PRIVATE_KEY", "SNOWFLAKE_USER")
    for role in ("its credential", "a SigV4 companion", "a slot")
]


@pytest.mark.parametrize(
    ("label", "change"), OUTSIDE + RESERVED, ids=[label for label, _ in OUTSIDE + RESERVED]
)
async def test_a_deployment_outside_the_snowflake_row_is_refused_before_any_read(
    monkeypatch: pytest.MonkeyPatch, label: str, change: Callable[[Json, Json], None]
) -> None:
    _rebind(monkeypatch, change)
    reads: list[str] = []
    sent: list[httpx2.Request] = []

    def credential(name: str) -> str | None:
        reads.append(name)
        return None

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(500)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        with pytest.raises(ValueError, match="Snowflake|installed provider binding"):
            CompiledEngine(credentials=credential, http_client=client)
    assert (reads, sent) == ([], []), label


async def test_a_snowflake_errors_code_type_and_request_id_never_echo_the_bare_jwt(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _rebind(monkeypatch)

    def echo(request: httpx2.Request) -> httpx2.Response:
        jwt = request.headers["authorization"].removeprefix("Bearer ")
        return httpx2.Response(
            401,
            json={
                "error": {
                    "message": "JWT token is invalid",
                    "code": f"bad_jwt:{jwt}",
                    "type": f"auth:{jwt}",
                }
            },
            headers={"x-request-id": f"req-{jwt}"},
        )

    sent, _, _, error = await _run(dict(ENVIRONMENT), echo)
    assert error is not None and len(sent) == 1
    token = _verified(sent[0])
    data = getattr(error, "data", None)
    assert data is not None
    # With the delivered Snowflake row, Python's compiled Chat error keeps the
    # upstream body and fills code, type and request id, as TypeScript's does,
    # each scrubbed; none of its fields may carry the JWT.
    assert data.upstream["body"] == json.dumps(
        {
            "error": {
                "message": "JWT token is invalid",
                "code": "bad_jwt:[redacted]",
                "type": "auth:[redacted]",
            }
        },
        separators=(",", ":"),
    )
    assert (data.provider_code, data.provider_type, data.request_id) == (
        "bad_jwt:[redacted]",
        "auth:[redacted]",
        "req-[redacted]",
    )
    text = repr(error) + str(error) + repr(data)
    assert token not in text and token.split(".")[2] not in text


async def test_a_derived_snowflake_profile_id_alone_is_served_as_the_inline_profile(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def derived(deployment: Json, _: Json) -> None:
        for operation in deployment["operations"]:
            operation.pop("authProfile")

    _rebind(monkeypatch, derived)
    sent, _, result, error = await _run(dict(ENVIRONMENT))
    assert error is None and result.status == "completed"
    assert len(sent) == 1 and str(sent[0].url) == CHAT_URL
    _verified(sent[0])


@pytest.mark.parametrize("user", [None, "fixture user"])
async def test_an_unusable_snowflake_user_is_refused_before_the_key_is_read(
    monkeypatch: pytest.MonkeyPatch, user: str | None
) -> None:
    _rebind(monkeypatch)
    sent, reads, _, error = await _run({**ENVIRONMENT, "SNOWFLAKE_USER": user})
    assert error is not None and sent == []
    assert "SNOWFLAKE_USER" in reads and "SNOWFLAKE_PRIVATE_KEY" not in reads, reads


async def test_non_ascii_snowflake_key_material_never_reaches_the_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _rebind(monkeypatch)
    marker = "fixture-marker-\ud800-in-key"
    sent, _, _, error = await _run({**ENVIRONMENT, "SNOWFLAKE_PRIVATE_KEY": KEY + marker})
    assert error is not None and sent == []
    chain: list[BaseException] = []
    current: BaseException | None = error
    while current is not None:
        chain.append(current)
        current = current.__cause__ or current.__context__
    assert not any("fixture-marker" in repr(vars(item)) + repr(item.args) for item in chain)
