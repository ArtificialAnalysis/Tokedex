"""Bedrock's regional STS session, from the bounded Query API response."""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime
from xml.parsers import expat

from tokedex.engine.oauth import CredentialExchangeError

_NAMESPACE = "https://sts.amazonaws.com/doc/2011-06-15/"
_RESULT = ("AssumeRoleWithWebIdentityResponse", "AssumeRoleWithWebIdentityResult", "Credentials")
_THROTTLED = {
    "Throttling",
    "ThrottlingException",
    "ThrottledException",
    "RequestThrottledException",
    "RequestThrottled",
    "TooManyRequestsException",
    "RequestLimitExceeded",
    "SlowDown",
    "ProvisionedThroughputExceededException",
    "BandwidthLimitExceeded",
    "LimitExceededException",
    "PriorRequestNotComplete",
    "EC2ThrottledException",
}


@dataclass(frozen=True, repr=False)
class Session:
    access_key_id: str
    secret_access_key: str
    session_token: str
    expiry_ms: int


def _fields(xml: str, parent: tuple[str, ...], names: set[str]) -> dict[str, str]:
    # post_token_request bounds the body. Reject DTDs before any entity declaration.
    path: list[str] = []
    seen: set[int] = set()
    values: dict[str, str] = {}
    field: str | None = None

    def start(tag: str, _attrs: dict[str, str]) -> None:
        nonlocal field
        uri, _, local = tag.rpartition(" ")
        if uri not in ("", _NAMESPACE) or len(path) >= 16 or field is not None:
            raise ValueError
        if tuple(path) == parent and local in names:
            if local in values:
                raise ValueError
            field = local
            values[field] = ""
        path.append(local)
        if tuple(path) == parent[: len(path)]:
            if len(path) in seen:
                raise ValueError
            seen.add(len(path))

    def end(_tag: str) -> None:
        nonlocal field
        path.pop()
        field = None

    def text(value: str) -> None:
        if field is not None:
            values[field] += value

    def reject(*_args: object) -> None:
        raise ValueError

    parser = expat.ParserCreate(namespace_separator=" ")
    parser.StartDoctypeDeclHandler = reject
    parser.StartElementHandler = start
    parser.EndElementHandler = end
    parser.CharacterDataHandler = text
    parser.Parse(xml, True)
    if values.keys() != names:
        raise ValueError
    return values


def credentials(content: bytes) -> Session:
    try:
        fields = _fields(
            content.decode(),
            _RESULT,
            {"AccessKeyId", "SecretAccessKey", "SessionToken", "Expiration"},
        )
        expiration = fields["Expiration"]
        if not (
            re.fullmatch(r"[A-Z0-9]{4,128}", fields["AccessKeyId"])
            and re.fullmatch(r"[\x21-\x7e]{1,4096}", fields["SecretAccessKey"])
            and re.fullmatch(r"[\x21-\x7e]{1,8192}", fields["SessionToken"])
            and re.fullmatch(
                r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?Z",
                expiration,
            )
        ):
            raise ValueError
        expires = datetime.fromisoformat(expiration)
        return Session(
            fields["AccessKeyId"],
            fields["SecretAccessKey"],
            fields["SessionToken"],
            int(expires.timestamp()) * 1000 + expires.microsecond // 1000,
        )
    except (ValueError, expat.ExpatError, OverflowError):
        raise CredentialExchangeError("malformed response") from None


def error_code(_status: int, xml: str) -> str | None:
    try:
        code = _fields(xml, ("ErrorResponse", "Error"), {"Code"})["Code"]
    except (ValueError, expat.ExpatError):
        return None
    if code in _THROTTLED:
        return "throttled"
    if code in ("IDPCommunicationError", "InvalidIdentityToken"):
        return "temporarily-unavailable"
    return None


def public_region(region: str) -> bool:
    return (
        re.fullmatch(
            r"(?:af|ap|ca|eu|il|me|mx|sa|us)-(?:central|east|north|northeast|northwest|south|southeast|southwest|west)-[0-9]{1,2}",
            region,
        )
        is not None
    )
