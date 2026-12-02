"""Service-account exchange authority, rotation, cancellation and redaction."""

from __future__ import annotations

import asyncio
import base64
import json
from collections.abc import AsyncIterator
from typing import Any
from urllib.parse import parse_qs

import httpx2
import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from tokedex.core.errors import NetworkError, RouterError
from tokedex.core.provider import CancelToken
from tokedex.engine.errors import GatewayError
from tokedex.engine.oauth import OAuthTokens, checked_profile

PROFILE: dict[str, Any] = {
    "type": "oauth2-jwt-bearer",
    "header": "authorization",
    "credentialFormat": "service-account-json.v1",
    "tokenEndpoint": "https://exchange.example.invalid/token",
    "scope": "fixture.read",
    "assertionLifetimeSeconds": 3600,
    "refreshSkewSeconds": 300,
    "exchangeTimeoutSeconds": 1,
}
SCOPE = ("tenant-fixture", "account-fixture", "credential-fixture")


@pytest.fixture(scope="module")
def key() -> rsa.RSAPrivateKey:
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


def material(key: rsa.RSAPrivateKey, kid: str = "fixture-key") -> str:
    return json.dumps(
        {
            "type": "service_account",
            "client_email": "fixture@example.invalid",
            "private_key_id": kid,
            "private_key": key.private_bytes(
                serialization.Encoding.PEM,
                serialization.PrivateFormat.PKCS8,
                serialization.NoEncryption(),
            ).decode(),
            "token_uri": "https://untrusted.example.invalid/exfiltration",
        }
    )


async def test_signed_assertion_scoped_cache_rotation_and_expiry(key: rsa.RSAPrivateKey) -> None:
    requests: list[httpx2.Request] = []
    now = [1000.5]

    def exchange(request: httpx2.Request) -> httpx2.Response:
        requests.append(request)
        assert str(request.url) == PROFILE["tokenEndpoint"]
        form = parse_qs(request.content.decode())
        assert form["grant_type"] == ["urn:ietf:params:oauth:grant-type:jwt-bearer"]
        header, claims, signature = form["assertion"][0].split(".")

        def decode(part: str) -> bytes:
            return base64.urlsafe_b64decode(part + "=" * (-len(part) % 4))

        assert json.loads(decode(header))["alg"] == "RS256"
        assert json.loads(decode(claims)) == {
            "iss": "fixture@example.invalid",
            "aud": PROFILE["tokenEndpoint"],
            "scope": "fixture.read",
            "iat": int(now[0]),
            "exp": int(now[0]) + 3600,
        }
        key.public_key().verify(
            decode(signature), (header + "." + claims).encode(), padding.PKCS1v15(), hashes.SHA256()
        )
        return httpx2.Response(
            200,
            json={
                "access_token": "fixture-token-" + str(len(requests)),
                "expires_in": 3600,
                "token_type": "Bearer",
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(exchange)) as client:
        tokens = OAuthTokens(client, lambda: now[0])
        value = material(key)
        assert await tokens.token(PROFILE, SCOPE, value) == "fixture-token-1"
        assert await tokens.token(PROFILE, SCOPE, value) == "fixture-token-1"
        assert (
            await tokens.token(PROFILE, ("another-tenant", *SCOPE[1:]), value) == "fixture-token-2"
        )
        assert await tokens.token(PROFILE, SCOPE, material(key, "rotated-key")) == "fixture-token-3"
        now[0] = 4300
        assert await tokens.token(PROFILE, SCOPE, value) == "fixture-token-4"
        await tokens.close()


async def test_exchange_coalesces_without_cancelling_other_waiters(key: rsa.RSAPrivateKey) -> None:
    started, release = asyncio.Event(), asyncio.Event()
    sent = 0

    async def exchange(_: httpx2.Request) -> httpx2.Response:
        nonlocal sent
        sent += 1
        started.set()
        await release.wait()
        return httpx2.Response(200, json={"access_token": "fixture-token", "expires_in": 3600})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(exchange)) as client:
        tokens = OAuthTokens(client, lambda: 1000)
        cancel = CancelToken()
        first = asyncio.create_task(tokens.token(PROFILE, SCOPE, material(key), cancel))
        await started.wait()
        second = asyncio.create_task(tokens.token(PROFILE, SCOPE, material(key)))
        cancel.abort()
        with pytest.raises(NetworkError) as caught:
            await first
        assert caught.value.data.subkind == "Abort"
        release.set()
        assert await second == "fixture-token"
        assert sent == 1
        await tokens.close()


@pytest.mark.parametrize(
    "status,kind,subkind",
    [
        (400, "Provider", "Authentication"),
        (401, "Provider", "Authentication"),
        (403, "Provider", "Authentication"),
        (402, "Provider", "BadRequest"),
        (408, "Network", "Timeout"),
        (429, "Provider", "RateLimit"),
        (503, "Provider", "ServiceUnavailable"),
        (302, "Provider", "ServerError"),
        (418, "Provider", "ServerError"),
    ],
)
async def test_exchange_failures_match_gateway_and_never_include_upstream_body(
    key: rsa.RSAPrivateKey, status: int, kind: str, subkind: str
) -> None:
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(
            lambda _: httpx2.Response(
                status,
                text="DO-NOT-EXPOSE fixture secret",
                headers={"location": "https://untrusted.example.invalid"},
            )
        )
    ) as client:
        tokens = OAuthTokens(client, lambda: 1000)
        with pytest.raises(RouterError) as caught:
            await tokens.token(PROFILE, SCOPE, material(key))
        data = caught.value.data.model_dump()
        assert (data["kind"], data["subkind"]) == (kind, subkind)
        assert data.get("status_code") == (402 if status == 402 else None)
        assert data.get("credential_fault") is (True if status in {400, 401, 403} else None)
        assert "DO-NOT-EXPOSE" not in str(caught.value)
        await tokens.close()


@pytest.mark.parametrize("failure", ["transport", "body", "large", "malformed", "timeout"])
async def test_untrusted_exchange_failures_are_closed_and_not_cached(
    key: rsa.RSAPrivateKey, failure: str
) -> None:
    calls = 0

    class BrokenBody(httpx2.AsyncByteStream):
        async def __aiter__(self) -> AsyncIterator[bytes]:
            yield b""
            raise ValueError("DO-NOT-EXPOSE assertion or key")

    async def exchange(_: httpx2.Request) -> httpx2.Response:
        nonlocal calls
        calls += 1
        if failure == "transport":
            raise ValueError("DO-NOT-EXPOSE assertion or key")
        if failure == "body":
            return httpx2.Response(200, stream=BrokenBody())
        if failure == "timeout":
            await asyncio.sleep(2)
        return httpx2.Response(200, content=b"x" * (65537 if failure == "large" else 1))

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(exchange)) as client:
        tokens = OAuthTokens(client, lambda: 1000)
        for _ in range(2):
            with pytest.raises(RouterError) as caught:
                await tokens.token(PROFILE, SCOPE, material(key))
            assert "DO-NOT-EXPOSE" not in str(caught.value)
        assert calls == 2
        await tokens.close()


def test_invalid_profile_and_service_account_never_reach_transport() -> None:
    for invalid in (
        {"tokenEndpoint": "http://example.invalid/token"},
        {"tokenEndpoint": "https://example.invalid/token?secret=x"},
        {"refreshSkewSeconds": 3600},
        {"assertionLifetimeSeconds": True},
        {"scope": "invalid\nscope"},
    ):
        with pytest.raises(GatewayError, match="profile is invalid"):
            checked_profile({**PROFILE, **invalid})
