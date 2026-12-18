"""AWS Signature Version 4 for provider requests, the port of TypeScript's
``core/src/provider-utils/aws-sigv4.ts`` and ``aws-sigv4-auth.ts``.

It covers what a JSON API call needs: header signing of a buffered body.
Every SDK reproduces ``conformance/vectors/aws-sigv4/aws-suite.json``.
"""

from __future__ import annotations

import hashlib
import hmac
import re
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from typing import Any
from urllib.parse import quote, unquote, urlsplit

from tokedex.engine.errors import GatewayError

ALGORITHM = "AWS4-HMAC-SHA256"

# The names AWS SDKs and a host's KMS custody read. A provider's signer never
# reads them, so a host's own AWS identity is never a provider credential.
AMBIENT_AWS_CREDENTIAL_NAMES = ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN")

# Headers a transport may add, drop or rewrite after signing: sent, never signed.
_UNSIGNED = frozenset(
    {
        "authorization",
        "connection",
        "content-length",
        "expect",
        "keep-alive",
        "proxy-authorization",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
        "user-agent",
        "x-amzn-trace-id",
    }
)
_OWNED = frozenset({"host", "x-amz-date", "x-amz-security-token", "authorization"})
_REFERENCE = re.compile(r"[A-Z][A-Z0-9_]{2,127}")
_SERVICE = re.compile(r"[a-z][a-z0-9-]{0,62}")
_REGION = re.compile(r"[a-z]{2}(?:-[a-z]+){1,2}-\d{1,2}")
_ACCESS_KEY_ID = re.compile(r"[A-Z0-9]{4,128}")
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")
_SPACE = re.compile(r"\s+")


def _encode(value: str) -> str:
    """RFC 3986: unreserved characters stay, everything else is percent-encoded."""
    return quote(value, safe="-_.~")


def _canonical_uri(path: str) -> str:
    # Every service but S3 normalizes the path and encodes each segment of the
    # path as sent once more, so an encoded `%3A` is signed as `%253A`.
    segments: list[str] = []
    for segment in path.split("/"):
        if segment in ("", "."):
            continue
        if segment == "..":
            if segments:
                segments.pop()
        else:
            segments.append(segment)
    trailing = "/" if segments and path.endswith("/") else ""
    return "/" + "/".join(_encode(segment) for segment in segments) + trailing


def _canonical_query(query: str) -> str:
    pairs: list[tuple[str, str]] = []
    for pair in query.split("&"):
        if pair == "":
            continue
        name, _, value = pair.partition("=")
        pairs.append((_encode(unquote(name)), _encode(unquote(value))))
    pairs.sort()
    return "&".join(f"{name}={value}" for name, value in pairs)


def _hmac(key: bytes, message: str) -> bytes:
    return hmac.new(key, message.encode(), hashlib.sha256).digest()


def sign_aws_request(
    *,
    access_key_id: str,
    secret_access_key: str,
    session_token: str | None,
    region: str,
    service: str,
    method: str,
    url: str,
    headers: Mapping[str, str],
    body: bytes,
    now: datetime | None = None,
) -> tuple[dict[str, str], str]:
    """Signs a request; returns the headers to send (without ``host``) and the signature."""
    amz_date = (now or datetime.now(UTC)).astimezone(UTC).strftime("%Y%m%dT%H%M%SZ")
    date_stamp = amz_date[:8]
    parts = urlsplit(url)
    host = parts.hostname or ""
    if parts.port is not None:
        host = f"{host}:{parts.port}"
    sent = {name.lower(): value for name, value in headers.items() if name.lower() not in _OWNED}
    sent["x-amz-date"] = amz_date
    if session_token is not None:
        sent["x-amz-security-token"] = session_token
    signed = {
        "host": host,
        **{name: value for name, value in sent.items() if name not in _UNSIGNED},
    }
    names = sorted(signed)
    canonical_headers = "".join(
        f"{name}:{_SPACE.sub(' ', signed[name].strip())}\n" for name in names
    )
    signed_headers = ";".join(names)
    canonical_request = "\n".join(
        [
            method.upper(),
            _canonical_uri(parts.path or "/"),
            _canonical_query(parts.query),
            canonical_headers,
            signed_headers,
            hashlib.sha256(body).hexdigest(),
        ]
    )
    scope = f"{date_stamp}/{region}/{service}/aws4_request"
    string_to_sign = "\n".join(
        [ALGORITHM, amz_date, scope, hashlib.sha256(canonical_request.encode()).hexdigest()]
    )
    key = _hmac(f"AWS4{secret_access_key}".encode(), date_stamp)
    for part in (region, service, "aws4_request"):
        key = _hmac(key, part)
    signature = hmac.new(key, string_to_sign.encode(), hashlib.sha256).hexdigest()
    sent["authorization"] = (
        f"{ALGORITHM} Credential={access_key_id}/{scope}, "
        f"SignedHeaders={signed_headers}, Signature={signature}"
    )
    return sent, signature


def _configuration(message: str) -> GatewayError:
    return GatewayError("Configuration", message)


def _reference(value: object) -> bool:
    return (
        isinstance(value, str)
        and _REFERENCE.fullmatch(value) is not None
        and not value.startswith(("AA_ROUTER_", "TOKEDEX_"))
        and value not in AMBIENT_AWS_CREDENTIAL_NAMES
        # The name AWS SDKs read a Bedrock API key from: a profile names its own.
        and value != "AWS_BEARER_TOKEN_BEDROCK"
    )


def checked_profile(profile: Mapping[str, Any]) -> Mapping[str, Any]:
    """The profile as installed, or a configuration error before any credential is read."""
    token = profile.get("sessionTokenReference")
    bearer = profile.get("bearerTokenReference")
    if (
        profile.get("type") != "aws-sigv4"
        or not isinstance(profile.get("service"), str)
        or _SERVICE.fullmatch(profile["service"]) is None
        or not _reference(profile.get("accessKeyIdReference"))
        or (
            token is not None
            and (not _reference(token) or token == profile["accessKeyIdReference"])
        )
        or (
            bearer is not None
            and (not _reference(bearer) or bearer in {profile["accessKeyIdReference"], token})
        )
        or set(profile)
        - {
            "type",
            "service",
            "accessKeyIdReference",
            "sessionTokenReference",
            "bearerTokenReference",
        }
    ):
        raise _configuration("AWS SigV4 profile is invalid")
    return profile


def companion_references(profile: Mapping[str, Any]) -> tuple[list[str], list[str]]:
    """The companion names a profile reads beside its credential: required, then optional."""
    if profile.get("type") != "aws-sigv4":
        return [], []
    optional = [profile.get("sessionTokenReference"), profile.get("bearerTokenReference")]
    return [profile["accessKeyIdReference"]], [name for name in optional if name is not None]


def bearer_reference(profile: Mapping[str, Any]) -> str | None:
    """The Bedrock API key a SigV4 profile accepts instead of its key pair, if it names one."""
    if profile.get("type") != "aws-sigv4":
        return None
    name = profile.get("bearerTokenReference")
    return name if isinstance(name, str) else None


def authorization_ready(
    profile: Mapping[str, Any], credential_set: bool, companion_set: Callable[[str], bool]
) -> bool:
    """Ready with the credential and every required companion, or with a Bedrock API key alone."""
    required, _ = companion_references(profile)
    bearer = bearer_reference(profile)
    return (credential_set and all(companion_set(name) for name in required)) or (
        bearer is not None and companion_set(bearer)
    )


def signing_secret(
    profile: Mapping[str, Any], reference: str, read: Callable[[str], str | None]
) -> str | None:
    """The secret of a profile with a Bedrock API key, read only once its key id is set.

    Unset values are None; a read that fails raises, so a custody fault never
    falls back to the API key, and an unused secret is never consulted.
    """
    return read(reference) if _present(read(profile["accessKeyIdReference"])) else None


def _present(value: object) -> bool:
    """Set at all: a blank value counts as unset."""
    return isinstance(value, str) and value.strip() != ""


def _usable(value: object) -> bool:
    return (
        isinstance(value, str)
        and value.strip() != ""
        and len(value) <= 4096
        and _CONTROL.search(value) is None
    )


def region_of(url: str) -> str:
    """The region is the second DNS label of every reviewed AWS endpoint."""
    labels = (urlsplit(url).hostname or "").split(".")
    if len(labels) < 2 or _REGION.fullmatch(labels[1]) is None:
        raise _configuration("Request authorization is unavailable")
    return labels[1]


Signer = Callable[[str, str, Mapping[str, str], bytes], dict[str, str]]


def precheck(profile: Mapping[str, Any], origin: str, reference: str) -> None:
    """Every refusal that needs no credential: run before any read."""
    checked_profile(profile)
    region_of(origin)
    if (
        not _reference(reference)
        or reference == profile["accessKeyIdReference"]
        or reference == profile.get("sessionTokenReference")
        or reference == profile.get("bearerTokenReference")
    ):
        raise _configuration("AWS SigV4 credential reference is invalid")


def aws_sigv4_signer(
    profile: Mapping[str, Any],
    origin: str,
    reference: str,
    secret_access_key: str,
    read_companion: Callable[[str], str | None],
    sensitive: list[str],
    now: Callable[[], datetime] | None = None,
) -> Signer:
    """Reads the key now and returns a signer of final requests; every refusal precedes signing.

    Without the key pair, a profile's Bedrock API key is sent as a bearer token instead.
    """
    precheck(profile, origin, reference)
    access_key_id = read_companion(profile["accessKeyIdReference"])
    bearer = bearer_reference(profile)
    # Both halves set: the key pair signs. One simply not set: the Bedrock API key
    # is sent instead. A read that fails raises here or in the caller, which reads
    # the secret only once the key id is set, so a custody fault never switches.
    if bearer is not None and (not _present(access_key_id) or not _present(secret_access_key)):
        return _bearer_signer(read_companion(bearer), sensitive)
    token_name = profile.get("sessionTokenReference")
    session_token = None if token_name is None else read_companion(token_name)
    if session_token == "":
        session_token = None
    if (
        not _usable(secret_access_key)
        or not _usable(access_key_id)
        or _ACCESS_KEY_ID.fullmatch(str(access_key_id)) is None
        or (session_token is not None and not _usable(session_token))
    ):
        raise _configuration("Request authorization is unavailable")
    sensitive.append(secret_access_key)
    if session_token is not None:
        sensitive.append(session_token)
    return signer_for_key(
        profile, str(access_key_id), secret_access_key, session_token, sensitive, now
    )


def bedrock_region(origin: str, profile: Mapping[str, Any]) -> str:
    region = region_of(origin)
    expected = {
        "bedrock": {
            f"https://bedrock-runtime.{region}.amazonaws.com",
            f"https://bedrock-runtime.{region}.amazonaws.com/openai",
        },
        "bedrock-mantle": {f"https://bedrock-mantle.{region}.api.aws"},
    }
    if origin not in expected.get(profile["service"], set()):
        raise _configuration("invalid Bedrock endpoint")
    return region


def signer_for_key(
    profile: Mapping[str, Any],
    key_id: str,
    secret_access_key: str,
    session_token: str | None,
    sensitive: list[str],
    now: Callable[[], datetime] | None = None,
) -> Signer:

    def sign(method: str, url: str, headers: Mapping[str, str], body: bytes) -> dict[str, str]:
        signed, signature = sign_aws_request(
            access_key_id=key_id,
            secret_access_key=secret_access_key,
            session_token=session_token,
            region=region_of(url),
            service=profile["service"],
            method=method,
            url=url,
            headers=headers,
            body=body,
            now=None if now is None else now(),
        )
        sensitive.append(signature)
        return signed

    return sign


def _bearer_signer(token: str | None, sensitive: list[str]) -> Signer:
    """A Bedrock API key replaces the signature: no X-Amz-* header is sent with it."""
    # A JSON document (a principal or a key file) is never sent as an API key.
    if (
        not _usable(token)
        or re.search(r"\s", str(token)) is not None
        or str(token).startswith(("{", "\ufeff"))
    ):
        raise _configuration("Request authorization is unavailable")
    value = str(token)
    sensitive.append(value)

    def sign(method: str, url: str, headers: Mapping[str, str], body: bytes) -> dict[str, str]:
        del method, url, body
        sent = {
            name: header
            for name, header in headers.items()
            if name.lower() != "authorization" and not name.lower().startswith("x-amz-")
        }
        sent["authorization"] = f"Bearer {value}"
        return sent

    return sign
