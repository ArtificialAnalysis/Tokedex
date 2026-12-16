"""Codec-side wire errors and native protocol error classification.

Two distinct concerns live below the provider transports:

1. :class:`WireParseError` — a wire-parse failure raised by a codec's
   server-direction ``decode_request`` on a malformed inbound body. Codecs depend
   only on :mod:`tokedex.core`, so they cannot raise the gateway's typed errors;
   the gateway catches :class:`WireParseError` at the edge and maps it to its own
   400 envelope (the message string is preserved, so the 400 body is unchanged).
   Port of ``codecs/src/shared/errors.ts``.

2. Native HTTP error classification and retry hints follow the selected wire
   protocol, independently of its provider's display name. OpenAI-wire clients
   share ``classify_http_status``; Messages and Gemini interpret their own
   structured categories before HTTP fallback. The ``Retry-After`` parsing half
   lives in :func:`tokedex.core.retry.parse_retry_after_ms` (a retry-timing
   concern) and is re-exported here so consumers keep a stable import site.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Any, cast

from tokedex.catalogue import canonical_json
from tokedex.core.errors import (
    ProviderError,
    ProviderErrorData,
    ProviderErrorSubkind,
    redact_secret,
)
from tokedex.core.retry import parse_retry_after_milliseconds, parse_retry_after_ms

__all__ = [
    "HttpErrorParts",
    "WireParseError",
    "classify_http_status",
    "classify_protocol_http_status",
    "known_anthropic_error_type",
    "known_google_status",
    "lift_openai_error_fields",
    "google_credential_fault",
    "google_signed_state_rejected",
    "parse_error_message",
    "parse_retry_after_ms",
    "protocol_retry_after_ms",
    "stream_credential_subkind",
    "provider_error_data_from_http",
    "provider_error_from_http",
]


class WireParseError(Exception):
    """A wire-parse failure on a malformed inbound request body.

    The codec is route-blind and core-only, so it raises this rather than the
    gateway's typed ``GatewayError``; the gateway re-maps it to a 400 envelope at
    the edge with the same message string (so the 400 body is unchanged).
    """


# ── Native HTTP error classification ─────────────────────────────────────────

# OpenAI surfaces context-window failures and content-policy blocks as HTTP 400
# with a recognisable message body, so the 400 branch recovers the finer subkind
# from the text. These are verbatim ports of the TS regexes (case-insensitive).
_CONTEXT_WINDOW_RE = re.compile(
    r"context length|maximum context|tokens? exceed|max_tokens? .* (exceed|too)",
    re.IGNORECASE,
)
_CONTENT_RISK_RE = re.compile(r"safety|content policy|content_policy", re.IGNORECASE)


def classify_http_status(status: int, message: str) -> ProviderErrorSubkind:
    """Classify an HTTP status (+ the parsed error message, for the 400
    heuristics) into a :data:`ProviderErrorSubkind`. Direct port of
    ``classifyHttpStatus``."""
    if 300 <= status < 400:
        return "ServerError"
    if status == 401:
        return "Authentication"
    if status == 403:
        return "PermissionDenied"
    if status == 429:
        return "RateLimit"
    if status == 400:
        if _CONTEXT_WINDOW_RE.search(message):
            return "ContextWindowExceeded"
        if _CONTENT_RISK_RE.search(message):
            return "ContentRisk"
        return "BadRequest"
    if status == 503:
        return "ServiceUnavailable"
    if status >= 500:
        return "ServerError"
    return "BadRequest"


_ANTHROPIC_ERROR_TYPES: dict[str, ProviderErrorSubkind] = {
    "authentication_error": "Authentication",
    "permission_error": "PermissionDenied",
    "rate_limit_error": "RateLimit",
    "overloaded_error": "ServiceUnavailable",
    "api_error": "ServerError",
    "timeout_error": "ServerError",
    "conflict_error": "ServerError",
    "invalid_request_error": "BadRequest",
    "not_found_error": "BadRequest",
    "request_too_large": "BadRequest",
    "billing_error": "BadRequest",
}
_GOOGLE_ERROR_STATUSES: dict[str, ProviderErrorSubkind | None] = {
    "UNAUTHENTICATED": "Authentication",
    "PERMISSION_DENIED": "PermissionDenied",
    "RESOURCE_EXHAUSTED": "RateLimit",
    "UNAVAILABLE": "ServiceUnavailable",
    "INTERNAL": "ServerError",
    "UNKNOWN": "ServerError",
    "DEADLINE_EXCEEDED": "ServerError",
    "NOT_FOUND": "BadRequest",
    "FAILED_PRECONDITION": "BadRequest",
    "INVALID_ARGUMENT": None,
    "OK": None,
    "CANCELLED": None,
    "ALREADY_EXISTS": None,
    "ABORTED": None,
    "OUT_OF_RANGE": None,
    "UNIMPLEMENTED": None,
    "DATA_LOSS": None,
}
_ANTHROPIC_CONTEXT_RE = re.compile(
    r"prompt is too long|maximum.*context|input.*exceed|max_tokens", re.IGNORECASE
)
_GOOGLE_CONTEXT_RE = re.compile(
    r"token count|exceeds the maximum|input token count|context length|too long", re.IGNORECASE
)


def known_google_status(value: object) -> str | None:
    return value if isinstance(value, str) and value in _GOOGLE_ERROR_STATUSES else None


def google_credential_fault(details: object) -> bool:
    return isinstance(details, list) and any(
        isinstance(detail, dict)
        and cast("dict[str, Any]", detail).get("reason") in ("API_KEY_INVALID", "API_KEY_EXPIRED")
        for detail in cast("list[Any]", details)
    )


_GOOGLE_RETRY_DELAY_RE = re.compile(r"^(\d+)(?:\.(\d{1,9}))?s$")


def google_retry_delay_ms(details: object) -> int | None:
    """Google sends a 429's wait in the body's `google.rpc.RetryInfo`, not a Retry-After header."""
    if not isinstance(details, list):
        return None
    for detail in cast("list[Any]", details):
        if (
            isinstance(detail, dict)
            and cast("dict[str, Any]", detail).get("@type")
            == "type.googleapis.com/google.rpc.RetryInfo"
        ):
            delay = cast("dict[str, Any]", detail).get("retryDelay")
            match = _GOOGLE_RETRY_DELAY_RE.match(delay) if isinstance(delay, str) else None
            if match is not None:
                nanos = int((match.group(2) or "").ljust(9, "0"))
                return int(match.group(1)) * 1000 + (nanos + 500_000) // 1_000_000
    return None


# Gemini on Google AI Studio and on Vertex each refuse a thought signature the other
# issued, with HTTP 400 INVALID_ARGUMENT: AI Studio says "Corrupted thought signature."
# and Vertex "Invalid thought signature." A signature that is missing altogether
# ("missing a thought_signature") is not another host's, so it is left out: no member
# could serve that request.
_FOREIGN_THOUGHT_SIGNATURE_RE = re.compile(
    r"\b(?:corrupted|invalid) thought signature\b", re.IGNORECASE
)


def google_signed_state_rejected(status: int, native_status: object, message: str) -> bool:
    return (
        status == 400
        and native_status == "INVALID_ARGUMENT"
        and _FOREIGN_THOUGHT_SIGNATURE_RE.search(message) is not None
    )


def known_anthropic_error_type(value: object) -> str | None:
    return value if isinstance(value, str) and value in _ANTHROPIC_ERROR_TYPES else None


# The HTTP status each Messages `error.type` is documented with
# (https://platform.claude.com/docs/en/api/errors).
_ANTHROPIC_ERROR_TYPE_STATUS: dict[str, int] = {
    "invalid_request_error": 400,
    "authentication_error": 401,
    "billing_error": 402,
    "permission_error": 403,
    "not_found_error": 404,
    "request_too_large": 413,
    "rate_limit_error": 429,
    "api_error": 500,
    "conflict_error": 409,
    "timeout_error": 504,
    "overloaded_error": 529,
}


def anthropic_stream_failure(code: object) -> dict[str, Any] | None:
    """A stream error event's documented type as the failure its HTTP status would be."""
    if not isinstance(code, str) or code not in _ANTHROPIC_ERROR_TYPE_STATUS:
        return None
    return {
        "subkind": _ANTHROPIC_ERROR_TYPES[code],
        "status_code": _ANTHROPIC_ERROR_TYPE_STATUS[code],
        "provider_type": code,
    }


def classify_protocol_http_status(
    status: int,
    dialect: str,
    message: str,
    native_type: str | None,
    native_status: str | None,
) -> ProviderErrorSubkind:
    """Interpret categories only in the wire protocol that defines them."""
    if 300 <= status < 400:
        return "ServerError"
    if dialect == "anthropic.messages":
        if native_type == "invalid_request_error":
            return (
                "ContextWindowExceeded" if _ANTHROPIC_CONTEXT_RE.search(message) else "BadRequest"
            )
        if native_type is not None and native_type in _ANTHROPIC_ERROR_TYPES:
            return _ANTHROPIC_ERROR_TYPES[native_type]
        if status in (408, 409):
            return "ServerError"
        if status == 529:
            return "ServiceUnavailable"
        # Only a reviewed error type may refine 400 from prose.
        if status == 400:
            return "BadRequest"
    elif dialect == "google.generate-content":
        if native_status == "INVALID_ARGUMENT":
            return "ContextWindowExceeded" if _GOOGLE_CONTEXT_RE.search(message) else "BadRequest"
        by_status = _GOOGLE_ERROR_STATUSES.get(native_status) if native_status is not None else None
        if by_status is not None:
            return by_status
        if status == 400:
            return "ContextWindowExceeded" if _GOOGLE_CONTEXT_RE.search(message) else "BadRequest"
    elif dialect == "cohere.chat":
        # Cohere's documented statuses: 498 is a deny-listed token, 402 a billing
        # limit, 499 a request the client closed.
        if status in (401, 498):
            return "Authentication"
        if status in (402, 403):
            return "PermissionDenied"
        if status == 429:
            return "RateLimit"
        if status in (400, 422):
            return "ContextWindowExceeded" if _COHERE_CONTEXT_RE.search(message) else "BadRequest"
        if status == 503:
            return "ServiceUnavailable"
        if status >= 499:
            return "ServerError"
        return "BadRequest"
    else:
        return classify_http_status(status, message)
    return classify_http_status(status, "")


_COHERE_CONTEXT_RE = re.compile(
    r"too many tokens|context length|context window|exceeds the maximum|size limit exceeded", re.I
)


def protocol_retry_after_ms(
    dialect: str, retry_after: str | None, retry_after_ms: str | None
) -> int | None:
    """Messages owns the numeric millisecond hint; other wires use Retry-After."""
    if dialect == "anthropic.messages":
        retry = parse_retry_after_milliseconds(retry_after_ms)
        if retry is not None:
            return retry
    return parse_retry_after_ms(retry_after)


def stream_credential_subkind(
    dialect: str, error_type: object, error_code: object
) -> ProviderErrorSubkind | None:
    if dialect == "anthropic.messages":
        known_type = known_anthropic_error_type(error_type)
        category = _ANTHROPIC_ERROR_TYPES.get(known_type) if known_type is not None else None
        return category if category in ("Authentication", "PermissionDenied") else None
    if dialect == "google.generate-content":
        return None
    if error_type == "authentication_error" or error_code in (
        "authentication_error",
        "invalid_api_key",
    ):
        return "Authentication"
    if error_type == "permission_error" or error_code in (
        "permission_error",
        "insufficient_permissions",
    ):
        return "PermissionDenied"
    return None


def parse_error_message(body: Any, raw_text: str) -> str:
    """Extract the human-readable error message from an OpenAI error body.

    Mirrors ``openAiHttpError``: pull ``error.message`` when the body is the
    canonical ``{ error: { message } }`` shape, else fall back to ``raw_text``.
    """
    if isinstance(body, dict):
        error = cast("dict[str, Any]", body).get("error")
        if isinstance(error, dict):
            message = cast("dict[str, Any]", error).get("message")
            if isinstance(message, str):
                return message
    return raw_text


@dataclass(frozen=True)
class HttpErrorParts:
    """Inputs to :func:`provider_error_from_http`, transport-agnostic so both the
    provider HTTP client and the conformance vector tests can build them."""

    status: int
    body_text: str
    retry_after: str | None = None
    request_id: str | None = None


def provider_error_data_from_http(
    parts: HttpErrorParts,
    provider: str,
    model: str,
    api_key: str | None = None,
) -> ProviderErrorData:
    """Build the classified :class:`ProviderErrorData` for a failed OpenAI-wire
    HTTP response. Direct port of ``openAiHttpError`` (provider/model supplied by
    the caller, keeping this route-blind).

    ``api_key`` is the credential we just presented. Passing it lets the error
    scrub the provider's own quoted-back key at CONSTRUCTION (layer 2) from the
    message and from every field lifted from the response (code, type, request id),
    so the raw error object is safe wherever it flows — not only through the
    gateway's client-facing envelope."""
    parsed_body: Any
    try:
        parsed_body = json.loads(parts.body_text) if parts.body_text != "" else None
    except (ValueError, TypeError):
        parsed_body = None
    parsed_message = parse_error_message(parsed_body, parts.body_text)
    provider_code, provider_type = lift_openai_error_fields(parsed_body)
    subkind = classify_http_status(parts.status, parsed_message)
    message = redact_secret(
        parsed_message if parsed_message != "" else f"HTTP {parts.status}", api_key
    )
    return ProviderErrorData(
        subkind=subkind,
        provider=provider,
        model=model,
        message=message,
        status_code=parts.status,
        provider_code=None if provider_code is None else redact_secret(provider_code, api_key),
        provider_type=None if provider_type is None else redact_secret(provider_type, api_key),
        retry_after_ms=parse_retry_after_ms(parts.retry_after),
        request_id=None if parts.request_id is None else redact_secret(parts.request_id, api_key),
    )


def lift_openai_error_fields(body: Any) -> tuple[str | None, str | None]:
    """Lift the upstream's OWN structured ``error.code`` / ``error.type`` from an
    OpenAI-shaped error body — verbatim from JSON, never scraped from the message.
    ``code`` may be a string or a number (stringified); ``type`` is a string."""
    if not isinstance(body, dict):
        return None, None
    error = cast("dict[str, Any]", body).get("error")
    if not isinstance(error, dict):
        return None, None
    error_map = cast("dict[str, Any]", error)
    code_value = error_map.get("code")
    provider_code: str | None = None
    if isinstance(code_value, str):
        provider_code = code_value
    elif isinstance(code_value, int | float) and not isinstance(code_value, bool):
        try:
            provider_code = canonical_json(code_value)
        except (ValueError, OverflowError):
            pass
    type_value = error_map.get("type")
    provider_type = type_value if isinstance(type_value, str) else None
    return provider_code, provider_type


def provider_error_from_http(
    parts: HttpErrorParts,
    provider: str,
    model: str,
    api_key: str | None = None,
) -> ProviderError:
    """Build the raisable :class:`ProviderError` for a failed OpenAI-wire HTTP
    response (the ``new ProviderError(data)`` analog; ``.data`` carries the
    structured form the negative-case vectors assert on)."""
    return ProviderError(provider_error_data_from_http(parts, provider, model, api_key))
