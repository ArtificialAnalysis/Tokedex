"""Unserializable invocation permits for admitted native request preservation."""

from __future__ import annotations

import copy
import weakref
from dataclasses import dataclass
from typing import Any, cast
from urllib.parse import urlsplit

from tokedex.core._ir_validation import SensitiveValueError


@dataclass(frozen=True, eq=False)
class _Token:
    pass


_MARKERS: weakref.WeakKeyDictionary[_Token, dict[str, Any]] = weakref.WeakKeyDictionary()
_PERMITS: weakref.WeakKeyDictionary[_Token, dict[str, Any]] = weakref.WeakKeyDictionary()


def issue_native_request_preservation_marker(request: Any, marker: dict[str, Any]) -> object:
    token = _Token()
    _MARKERS[token] = copy.deepcopy(marker)
    setattr(request, "_native_preservation", token)
    return token


def native_request_preservation_capability(request: Any) -> object | None:
    capability = getattr(request, "_native_preservation", None)
    return capability if isinstance(capability, _Token) and capability in _MARKERS else None


def native_request_preservation(request: Any) -> dict[str, Any] | None:
    capability = native_request_preservation_capability(request)
    return copy.deepcopy(_MARKERS[capability]) if isinstance(capability, _Token) else None


def assert_native_request_preservation(
    request: Any, association: dict[str, str], public_model: str | None = None
) -> None:
    marker = native_request_preservation(request)
    if (
        marker is None
        or marker["association"] != association
        or (public_model is not None and marker["publicModel"] != public_model)
    ):
        raise ValueError(
            "native request preservation capability is not admitted for this compiled operation"
        )


def issue_native_request_preservation_permit(request: Any, association: dict[str, str]) -> object:
    assert_native_request_preservation(request, association)
    permit = _Token()
    _PERMITS[permit] = {
        "capability": native_request_preservation_capability(request),
        "association": copy.deepcopy(association),
        "request": request,
        "upstreamModel": request.model,
    }
    return permit


def revoke_native_request_preservation_permit(permit: object) -> None:
    if isinstance(permit, _Token):
        _PERMITS.pop(permit, None)


def assert_native_request_preservation_permit(
    request: Any, permit: object | None, association: dict[str, str]
) -> None:
    granted = _PERMITS.get(permit) if isinstance(permit, _Token) else None
    capability = native_request_preservation_capability(request)
    if (
        capability is None
        or granted is None
        or granted["capability"] is not capability
        or granted["request"] is not request
        or granted["upstreamModel"] != request.model
        or granted["association"] != association
    ):
        raise ValueError("native request preservation requires an admitted compiled permit")


class _UnavailableResolver:
    def resolve(self, reference: Any) -> str:
        raise SensitiveValueError("$", "this request has no sensitive-value registry")


def provider_egress_context(
    profile: dict[str, Any],
    target_url: str,
    sensitive_values: Any,
    fidelity: Any,
    max_output_tokens: int | float | None = None,
) -> dict[str, Any]:
    url = urlsplit(target_url)
    if url.scheme not in {"http", "https"} or url.hostname is None:
        raise TypeError("provider target must use HTTP(S)")
    if url.username or url.password:
        raise TypeError("provider target must not contain credentials")
    decision = (
        cast(dict[str, Any], fidelity)
        if isinstance(fidelity, dict)
        else fidelity.model_dump(by_alias=True, exclude_unset=True)
    )
    if decision["providerProfileId"] != profile["id"]:
        raise TypeError("fidelity decision belongs to another provider profile")
    host = url.hostname.encode("idna").decode("ascii")
    if ":" in host:
        host = "[" + host + "]"
    port = url.port
    if port is not None and (url.scheme, port) not in {("https", 443), ("http", 80)}:
        host += ":" + str(port)
    return {
        "profile": profile,
        "target": {
            "profileId": profile["id"],
            "origin": url.scheme + "://" + host,
            "endpoint": (url.path or "/") + ("?" + url.query if url.query else ""),
        },
        "sensitiveValues": sensitive_values
        if sensitive_values is not None
        else _UnavailableResolver(),
        "fidelity": fidelity,
        **({"maxOutputTokens": max_output_tokens} if max_output_tokens is not None else {}),
    }
