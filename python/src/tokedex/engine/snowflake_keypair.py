"""Snowflake key-pair JWT authorization: Python's port of core's ``snowflake-keypair-jwt``.

The client signs its own JWT with the user's RSA key: nothing is exchanged.
Held to ``conformance/vectors/snowflake-keypair-jwt/claims.json`` with
TypeScript and Rust. The request is checked before anything is read, the user
before the key, and the key before anything is signed.
"""

from __future__ import annotations

import base64
import hashlib
import json
import math
import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any

from tokedex.engine.errors import GatewayError

KIND = "snowflake-keypair-jwt"
TOKEN_TYPE = "KEYPAIR_JWT"
TOKEN_TYPE_HEADER = "x-snowflake-authorization-token-type"

MESSAGES = {
    "profile": "Snowflake key-pair profile is invalid",
    "request": (
        "Snowflake key-pair JWT is signed only for a POST"
        " to a Snowflake Cortex Chat Completions URL"
    ),
    "keyUnavailable": "Snowflake private key is unavailable",
    "keyEncrypted": "Snowflake private key is encrypted: provide an unencrypted PKCS#8 PEM key",
    "keyFormat": "Snowflake private key must be an unencrypted PKCS#8 PEM RSA key",
    "keySize": "Snowflake private key must be a 2048-, 3072- or 4096-bit RSA key",
    "keyExponent": "Snowflake private key must use the RSA public exponent 65537",
    "user": "Snowflake user is unavailable or invalid",
    "clock": "Snowflake key-pair signing clock is invalid",
}

_HOST_SUFFIX = ".snowflakecomputing.com"
_CHAT_PATH = "/api/v2/cortex/v1/chat/completions"
# Org-account identifiers only: a legacy locator's region labels are refused.
_ACCOUNT = r"[a-z][a-z0-9]*-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?"
_CHAT_URL = re.compile(rf"https://({_ACCOUNT}){re.escape(_HOST_SUFFIX)}{re.escape(_CHAT_PATH)}")
_USER = re.compile(r"[A-Za-z0-9_.@-]{1,255}")
_REFERENCE = re.compile(r"[A-Z][A-Z0-9_]{2,127}")
_MAX_KEY_LENGTH = 16 * 1024
# The v1 key contract, the same in every SDK: what Snowflake's key-pair setup generates.
# The standard RSA sizes, each with two balanced primes as every generator makes them.
_MODULUS_BITS = frozenset({2048, 3072, 4096})
_PUBLIC_EXPONENT = 65537
_MAX_CLOCK_SECONDS = 253_402_300_799  # 9999-12-31T23:59:59Z
_CACHE_SIZE = 256
# Armor lines are built from their labels, so no literal key block appears in source.
_DASHES = "-" * 5
_BEGIN = f"{_DASHES}BEGIN PRIVATE KEY{_DASHES}"
_END = f"{_DASHES}END PRIVATE KEY{_DASHES}"
_ENCRYPTED = f"{_DASHES}BEGIN ENCRYPTED PRIVATE KEY{_DASHES}"


def _configuration(key: str) -> GatewayError:
    return GatewayError("Configuration", MESSAGES[key])


def checked_profile(profile: Mapping[str, Any]) -> dict[str, Any]:
    """The reviewed profile, exactly, before any credential is consulted."""
    lifetime = profile.get("tokenLifetimeSeconds")
    skew = profile.get("refreshSkewSeconds")
    user = profile.get("userReference")
    if (
        set(profile)
        != {
            "type",
            "header",
            "credentialFormat",
            "userReference",
            "tokenLifetimeSeconds",
            "refreshSkewSeconds",
        }
        or profile.get("type") != KIND
        or profile.get("header") != "authorization"
        or profile.get("credentialFormat") != "pkcs8-pem.v1"
        or not isinstance(user, str)
        or _REFERENCE.fullmatch(user) is None
        or user.startswith(("AA_ROUTER_", "TOKEDEX_"))
        or type(lifetime) is not int
        or not 60 <= lifetime <= 3600
        or type(skew) is not int
        or not 0 <= skew < lifetime
    ):
        raise _configuration("profile")
    return dict(profile)


def companion_references(profile: Mapping[str, Any]) -> list[str]:
    """The user is a required companion of the key."""
    return [profile["userReference"]] if profile.get("type") == KIND else []


def chat_account(method: str, url: object) -> str:
    """The uppercased account of the one URL this kind signs for; others are refused unread."""
    match = _CHAT_URL.fullmatch(url) if isinstance(url, str) else None
    if method != "POST" or match is None or len(match.group(1)) > 63:
        raise _configuration("request")
    return match.group(1).upper()


def checked_user(value: object) -> str:
    if not isinstance(value, str) or _USER.fullmatch(value) is None:
        raise _configuration("user")
    return value.upper()


def _b64(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")


@dataclass(frozen=True)
class _Identity:
    key: Any = field(repr=False)
    fingerprint: str


def _pkcs8_container(der: bytes) -> bool:
    """An outer SEQUENCE whose first two elements are version 0 and an AlgorithmIdentifier."""
    if len(der) < 2 or der[0] != 0x30:
        return False
    first = der[1]
    offset = 2 + (first & 0x7F if first & 0x80 else 0)
    # PKCS#8: INTEGER 0, then SEQUENCE { algorithm }. PKCS#1 follows the version with an INTEGER.
    return der[offset : offset + 4] == b"\x02\x01\x00\x30"


def signing_identity(material: object) -> _Identity:
    """An unencrypted PKCS#8 RSA key (2048, 3072 or 4096 bits, e 65537) and its fingerprint."""
    # Keep cryptography out of the codec/Worker import graph.
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa

    if not isinstance(material, str) or not material.strip():
        raise _configuration("keyUnavailable")
    if len(material) > _MAX_KEY_LENGTH:
        raise _configuration("keyFormat")
    armored = material.strip()
    if armored.startswith(_ENCRYPTED):
        raise _configuration("keyEncrypted")
    if not armored.startswith(_BEGIN) or not armored.endswith(_END):
        raise _configuration("keyFormat")
    try:
        der = base64.b64decode(re.sub(r"\s", "", armored[len(_BEGIN) : -len(_END)]), validate=True)
        # A PKCS#8 container, not PKCS#1 under PKCS#8 armor: cryptography would load either.
        if not _pkcs8_container(der):
            raise ValueError
        # cryptography refuses a DER with trailing bytes, as TypeScript and Rust do.
        key = serialization.load_der_private_key(der, password=None)
    except Exception:
        raise _configuration("keyFormat") from None
    if not isinstance(key, rsa.RSAPrivateKey):
        raise _configuration("keyFormat")
    if key.key_size not in _MODULUS_BITS:
        raise _configuration("keySize")
    if key.public_key().public_numbers().e != _PUBLIC_EXPONENT:
        raise _configuration("keyExponent")
    spki = key.public_key().public_bytes(
        serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    return _Identity(key, "SHA256:" + base64.b64encode(hashlib.sha256(spki).digest()).decode())


@dataclass(frozen=True)
class _Jwt:
    value: str
    usable_until: float


Signer = Callable[[str, str, Mapping[str, str], bytes], dict[str, str]]


class SnowflakeJwts:
    """A bounded cache of signed JWTs; it keeps neither the PEM nor the parsed key."""

    def __init__(self, now: Callable[[], object]) -> None:
        self._now = now
        self._entries: dict[str, _Jwt] = {}

    def _clock(self) -> float:
        # Every read of the clock is checked, on a cache hit as well as before signing.
        value = self._now()
        if (
            not isinstance(value, (int, float))
            or isinstance(value, bool)
            or not math.isfinite(value)
            or not 0 <= value <= _MAX_CLOCK_SECONDS
        ):
            raise _configuration("clock")
        return float(value)

    def jwt(
        self,
        profile: Mapping[str, Any],
        scope: tuple[str, ...],
        account: str,
        user: str,
        material: object,
    ) -> str:
        if not isinstance(material, str) or not material.strip():
            raise _configuration("keyUnavailable")
        # Bounded before it is hashed or parsed, and ASCII as PEM is: a surrogate or other
        # non-ASCII text is refused here, so no encoding error carries the material.
        if len(material) > _MAX_KEY_LENGTH or not material.isascii():
            raise _configuration("keyFormat")
        identity_key = json.dumps(
            [
                list(scope),
                dict(sorted(profile.items())),
                account,
                user,
                hashlib.sha256(material.encode()).hexdigest(),
            ]
        )
        at = self._clock()
        cached = self._entries.get(identity_key)
        if cached is not None and at < cached.usable_until:
            return cached.value
        identity = signing_identity(material)
        issued = math.floor(at)
        header = {"alg": "RS256", "typ": "JWT"}
        principal = f"{account}.{user}"
        claims = {
            "iss": f"{principal}.{identity.fingerprint}",
            "sub": principal,
            "iat": issued,
            "exp": issued + profile["tokenLifetimeSeconds"],
        }
        from cryptography.hazmat.primitives import hashes
        from cryptography.hazmat.primitives.asymmetric import padding

        data = ".".join(
            _b64(json.dumps(part, separators=(",", ":")).encode()) for part in (header, claims)
        )
        value = (
            data
            + "."
            + _b64(identity.key.sign(data.encode("ascii"), padding.PKCS1v15(), hashes.SHA256()))
        )
        self._entries.pop(identity_key, None)
        if len(self._entries) >= _CACHE_SIZE:
            del self._entries[next(iter(self._entries))]
        usable_until = issued + profile["tokenLifetimeSeconds"] - profile["refreshSkewSeconds"]
        self._entries[identity_key] = _Jwt(value, usable_until)
        return value

    def signer(
        self,
        profile: Mapping[str, Any],
        scope: tuple[str, ...],
        user: str,
        material: str,
    ) -> Signer:
        """A signer of final requests, each checked against the one Chat URL before signing.

        The caller registers the returned authorization as sensitive.
        """
        checked = checked_profile(profile)

        def sign(method: str, url: str, headers: Mapping[str, str], body: bytes) -> dict[str, str]:
            account = chat_account(method, url)
            token = self.jwt(checked, scope, account, user, material)
            unsigned = {
                name: value
                for name, value in headers.items()
                if name.lower() not in {"authorization", TOKEN_TYPE_HEADER}
            }
            return {**unsigned, "authorization": f"Bearer {token}", TOKEN_TYPE_HEADER: TOKEN_TYPE}

        return sign
