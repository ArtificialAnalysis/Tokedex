"""Invocation-scoped service-account authorization with a bounded host token cache."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import math
import re
import time
from collections.abc import Callable, Mapping
from contextlib import aclosing
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

import httpx2

from tokedex.core._internal.json import is_object
from tokedex.core.errors import (
    NetworkError,
    NetworkErrorData,
    ProviderErrorData,
    RouterError,
    materialize_router_error,
)
from tokedex.core.provider import CancelToken
from tokedex.engine.errors import GatewayError

_MAX_BYTES = 64 * 1024
_MATERIAL_ERROR = "credential exchange failed: invalid service-account material"


def checked_profile(profile: Mapping[str, Any]) -> dict[str, Any]:
    """Check reviewed exchange authority before consulting any credential."""
    endpoint = profile.get("tokenEndpoint")
    try:
        parsed = urlsplit(endpoint) if isinstance(endpoint, str) else None
        canonical = str(httpx2.URL(endpoint)) if isinstance(endpoint, str) else None
    except (ValueError, httpx2.InvalidURL):
        parsed = None
        canonical = None
    scope = profile.get("scope")
    lifetime = profile.get("assertionLifetimeSeconds")
    skew = profile.get("refreshSkewSeconds")
    timeout = profile.get("exchangeTimeoutSeconds")
    if (
        profile.get("type") != "oauth2-jwt-bearer"
        or profile.get("header") != "authorization"
        or profile.get("credentialFormat") != "service-account-json.v1"
        or parsed is None
        or parsed.scheme != "https"
        or not parsed.netloc
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
        or parsed.geturl() != endpoint
        or canonical != endpoint
        or not parsed.path
        or not isinstance(scope, str)
        or len(scope) > 1024
        or not re.fullmatch(r"[\x21-\x7e]+(?: [\x21-\x7e]+)*", scope)
        or type(lifetime) is not int
        or not 60 <= lifetime <= 3600
        or type(skew) is not int
        or not 0 <= skew < lifetime
        or type(timeout) is not int
        or not 1 <= timeout <= 120
    ):
        raise GatewayError("Configuration", "OAuth 2.0 JWT-bearer profile is invalid")
    return {
        key: profile[key]
        for key in (
            "type",
            "header",
            "credentialFormat",
            "tokenEndpoint",
            "scope",
            "assertionLifetimeSeconds",
            "refreshSkewSeconds",
            "exchangeTimeoutSeconds",
        )
    }


def _b64(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")


def _assertion(material: str, profile: Mapping[str, Any], issued: int) -> str:
    # Keep cryptography out of the codec/Worker import graph. PKCS8 parsing and
    # RSA signing belong to the reviewed cryptographic implementation.
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import padding, rsa

    try:
        value: Any = json.loads(material)
        if not is_object(value) or value.get("type") != "service_account":
            raise ValueError
        for field in ("client_email", "private_key_id"):
            part = value.get(field)
            if (
                not isinstance(part, str)
                or not 0 < len(part.encode("utf-16-le", "surrogatepass")) // 2 <= 4096
                or re.search(r"[\x00-\x1f\x7f]", part)
            ):
                raise ValueError
        pem = value.get("private_key")
        if not isinstance(pem, str) or len(pem) > 16 * 1024:
            raise ValueError
        pem = pem.strip()
        begin, end = "-----BEGIN PRIVATE KEY-----", "-----END PRIVATE KEY-----"
        if not pem.startswith(begin) or not pem.endswith(end):
            raise ValueError
        der = base64.b64decode(re.sub(r"\s", "", pem[len(begin) : -len(end)]), validate=True)
        key = serialization.load_der_private_key(der, password=None)
        if not isinstance(key, rsa.RSAPrivateKey):
            raise ValueError
        header = {"alg": "RS256", "typ": "JWT", "kid": value["private_key_id"]}
        claims = {
            "iss": value["client_email"],
            "scope": profile["scope"],
            "aud": profile["tokenEndpoint"],
            "iat": issued,
            "exp": issued + profile["assertionLifetimeSeconds"],
        }
        data = ".".join(
            _b64(json.dumps(part, separators=(",", ":")).encode()) for part in (header, claims)
        )
        signed = key.sign(data.encode("ascii"), padding.PKCS1v15(), hashes.SHA256())
        return data + "." + _b64(signed)
    except Exception:
        raise GatewayError("Configuration", _MATERIAL_ERROR) from None


# What a refused answer's own documented error said, where its exchange reads one:
# `temporarily-unavailable` is an OAuth `error` of `temporarily_unavailable` (RFC 6749 section 5.2).
_CODE_MESSAGES = {"throttled": "throttled", "temporarily-unavailable": "temporarily unavailable"}


class CredentialExchangeError(Exception):
    """A failed exchange with a token endpoint, by a closed reason.

    The reason is one of ``http status <code>``, ``redirect``, ``timeout``, ``network``,
    ``malformed response``, ``identity source unavailable`` and ``identity token already
    exchanged``; the HTTP status and a closed ``code`` for an ``http status`` failure are the
    only upstream values it carries.
    """

    def __init__(self, reason: str, code: str | None = None) -> None:
        known = code if reason.startswith("http status ") and code in _CODE_MESSAGES else None
        suffix = "" if known is None else f" ({_CODE_MESSAGES[known]})"
        super().__init__("credential exchange failed: " + reason + suffix)
        self.reason = reason
        self.code = known

    @property
    def answered(self) -> bool:
        """Whether the token endpoint answered and refused, rather than accepted or went silent."""
        return self.reason == "redirect" or self.reason.startswith("http status ")


def exchange_failure(reason: str, code: str | None = None) -> RouterError:
    """The typed error for a failed credential exchange; it never carries a credential."""
    failure = CredentialExchangeError(reason, code)
    message = str(failure)
    base: dict[str, Any] = {"provider": "request-authorization", "model": "", "message": message}
    status = int(reason.removeprefix("http status ")) if reason.startswith("http status ") else 0
    if reason == "timeout" or status == 408:
        return NetworkError(NetworkErrorData(subkind="Timeout", **base))
    if reason == "network":
        return NetworkError(NetworkErrorData(subkind="Other", **base))
    # A refusal whose own documented error says the issuer is briefly unavailable is transient,
    # whatever its status.
    if failure.code == "throttled":
        data = ProviderErrorData(subkind="RateLimit", **base)
    elif failure.code == "temporarily-unavailable":
        data = ProviderErrorData(subkind="ServiceUnavailable", **base)
    # An identity source that yields no usable token leaves the credential unusable, as a
    # refused one does.
    elif reason in {"identity source unavailable", "identity token already exchanged"} or (
        status in {400, 401, 403}
    ):
        data = ProviderErrorData(subkind="Authentication", credential_fault=True, **base)
    elif status == 402:
        data = ProviderErrorData(subkind="BadRequest", status_code=402, **base)
    elif status == 429:
        data = ProviderErrorData(subkind="RateLimit", **base)
    elif 500 <= status <= 599:
        data = ProviderErrorData(subkind="ServiceUnavailable", **base)
    else:
        data = ProviderErrorData(subkind="ServerError", invalid_response=True, **base)
    return materialize_router_error(data)


@dataclass(frozen=True)
class _Token:
    value: str
    usable_until: float


class OAuthTokens:
    """Coalesce exchanges without letting one caller cancel another caller's token."""

    def __init__(self, client: httpx2.AsyncClient, now: Callable[[], float]) -> None:
        self._client = client
        self._now = now
        self._entries: dict[str, _Token | asyncio.Task[_Token]] = {}
        self._pending: set[asyncio.Task[_Token]] = set()

    async def close(self) -> None:
        """Stop host-owned exchanges and release retained access tokens."""
        pending = tuple(self._pending)
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
        self._entries.clear()

    async def token(
        self,
        raw_profile: Mapping[str, Any],
        scope: tuple[str, ...],
        material: str,
        cancel: CancelToken | None = None,
    ) -> str:
        """Read the current key digest on every request; never retain key material."""
        profile = checked_profile(raw_profile)
        try:
            encoded = material.encode("utf-8")
        except UnicodeError:
            raise GatewayError("Configuration", _MATERIAL_ERROR) from None
        if not material.strip() or len(encoded) > _MAX_BYTES:
            raise GatewayError("Configuration", _MATERIAL_ERROR)
        if cancel is not None and cancel.aborted:
            raise self._cancelled()
        identity = json.dumps([scope, profile, hashlib.sha256(encoded).hexdigest()], sort_keys=True)
        entry = self._entries.get(identity)
        if isinstance(entry, _Token) and self._now() < entry.usable_until:
            return entry.value
        if not isinstance(entry, asyncio.Task):
            entry = asyncio.create_task(self._exchange(profile, material))
            self._pending.add(entry)
            if len(self._entries) >= 256:
                for key, old in tuple(self._entries.items()):
                    if isinstance(old, _Token) and old.usable_until <= self._now():
                        del self._entries[key]
            if len(self._entries) >= 256:
                oldest = next(
                    (
                        key
                        for key, old in self._entries.items()
                        if not isinstance(old, asyncio.Task)
                    ),
                    next(iter(self._entries)),
                )
                del self._entries[oldest]
            self._entries[identity] = entry

            def complete(task: asyncio.Task[_Token]) -> None:
                self._pending.discard(task)
                if task.cancelled():
                    if self._entries.get(identity) is task:
                        del self._entries[identity]
                elif task.exception() is not None:
                    if self._entries.get(identity) is task:
                        del self._entries[identity]
                elif self._entries.get(identity) is task:
                    self._entries[identity] = task.result()

            entry.add_done_callback(complete)
        cancellation = asyncio.create_task(cancel.wait()) if cancel is not None else None
        try:
            if cancellation is not None:
                await asyncio.wait({entry, cancellation}, return_when=asyncio.FIRST_COMPLETED)
                if cancellation.done():
                    raise self._cancelled()
            return (await asyncio.shield(entry)).value
        finally:
            if cancellation is not None:
                cancellation.cancel()
                await asyncio.gather(cancellation, return_exceptions=True)

    @staticmethod
    def _cancelled() -> NetworkError:
        return NetworkError(
            NetworkErrorData(
                subkind="Abort", provider="tokedex", model="", message="request cancelled"
            )
        )

    async def _exchange(self, profile: Mapping[str, Any], material: str) -> _Token:
        issued = math.floor(self._now())
        assertion = _assertion(material, profile, issued)
        timeout = profile["exchangeTimeoutSeconds"]
        try:
            content = await post_token_request(
                self._client,
                profile["tokenEndpoint"],
                headers={
                    "content-type": "application/x-www-form-urlencoded",
                    "accept": "application/json",
                },
                data={
                    "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
                    "assertion": assertion,
                },
                timeout=timeout,
            )
        except CredentialExchangeError as error:
            raise exchange_failure(error.reason) from None
        try:
            body: Any = json.loads(content.decode("utf-8"))
            token, expiry = body["access_token"], body["expires_in"]
            kind = body.get("token_type", "bearer")
            if (
                not isinstance(token, str)
                or len(token) > 8192
                or not re.fullmatch(r"[\x21-\x7e]+", token)
                or type(expiry) is not int
                or not profile["refreshSkewSeconds"] < expiry <= 2**53 - 1
                or not isinstance(kind, str)
                or kind.lower() != "bearer"
            ):
                raise ValueError
            until = (
                issued
                + min(expiry, profile["assertionLifetimeSeconds"])
                - profile["refreshSkewSeconds"]
            )
            if self._now() >= until:
                raise ValueError
            return _Token(token, until)
        except (ValueError, TypeError, KeyError, AttributeError):
            raise exchange_failure("malformed response") from None


# Only this much of a refused answer is read, for its documented error.
_MAX_ERROR_BODY_BYTES = 4 * 1024
_READ_REFUSALS = frozenset({400, 401, 403})

CredentialExchangeErrorReader = Callable[[int, str], str | None]
"""Reads a refused answer's documented error; only a 400, 401 or 403 answer is read."""


def _no_constant(_: str) -> Any:
    raise ValueError


def oauth_error_code(_status: int, body: str) -> str | None:
    """An OAuth error answer's ``temporarily_unavailable`` (RFC 6749 section 5.2); no other
    field or value is read."""
    try:
        value: Any = json.loads(body, parse_constant=_no_constant)
    except ValueError:
        return None
    if is_object(value) and value.get("error") == "temporarily_unavailable":
        return "temporarily-unavailable"
    return None


async def _error_body(response: httpx2.Response, deadline: float) -> str | None:
    """A refused answer's body, or ``None`` when it does not arrive whole, small and UTF-8
    before the deadline."""
    body = bytearray()
    empty = 0
    try:
        async for chunk in response.aiter_bytes():
            if time.monotonic() >= deadline:
                return None
            empty = empty + 1 if not chunk else 0
            if empty > 1024 or len(body) + len(chunk) > _MAX_ERROR_BODY_BYTES:
                return None
            body.extend(chunk)
        if time.monotonic() >= deadline:
            return None
        return body.decode("utf-8")
    except Exception:
        return None


async def post_token_request(
    client: httpx2.AsyncClient,
    url: str,
    *,
    headers: Mapping[str, str],
    timeout: float,
    data: Mapping[str, str] | None = None,
    content: bytes | None = None,
    read_error: CredentialExchangeErrorReader | None = None,
) -> bytes:
    """POST one token request and return its whole body.

    Redirects are never followed and every failure is a :class:`CredentialExchangeError`.
    A failed response's body is read only with ``read_error``, only for a 400, 401 or 403,
    bounded, and only for its closed code.
    """
    deadline = time.monotonic() + timeout
    # A refused answer whose body is being read: past the deadline it is classed by status.
    refused: int | None = None
    try:
        async with asyncio.timeout(timeout):
            # The issuer receives only the reviewed request, never a borrowed
            # client's headers, query parameters, cookies or auth flow.
            request = httpx2.Request(
                "POST",
                url,
                headers=dict(headers),
                data=None if data is None else dict(data),
                content=content,
                extensions={"timeout": httpx2.Timeout(timeout).as_dict()},
            )
            async with aclosing(
                await client.send(request, stream=True, auth=None, follow_redirects=False)
            ) as response:
                if 300 <= response.status_code < 400:
                    raise CredentialExchangeError("redirect")
                if not 200 <= response.status_code < 300:
                    status = f"http status {response.status_code}"
                    if read_error is None or response.status_code not in _READ_REFUSALS:
                        raise CredentialExchangeError(status)
                    refused = response.status_code
                    text = await _error_body(response, deadline)
                    code = None if text is None else read_error(response.status_code, text)
                    raise CredentialExchangeError(status, code)
                body = bytearray()
                empty = 0
                async for chunk in response.aiter_bytes():
                    if time.monotonic() >= deadline:
                        raise CredentialExchangeError("timeout")
                    empty = empty + 1 if not chunk else 0
                    if empty > 1024 or len(body) + len(chunk) > _MAX_BYTES:
                        raise CredentialExchangeError("malformed response")
                    body.extend(chunk)
                return bytes(body)
    except CredentialExchangeError:
        raise
    except (TimeoutError, httpx2.TimeoutException):
        if refused is not None:
            raise CredentialExchangeError(f"http status {refused}") from None
        raise CredentialExchangeError("timeout") from None
    except Exception:
        raise CredentialExchangeError("network") from None
