"""codecs.shared.errors — WireParseError + OpenAI-wire HTTP classification.

Ports ``rust/.../shared/errors.rs`` (the proven reference) and is VECTOR-DRIVEN
against the ``negative[]`` cases in ``conformance/vectors/<provider>/base.json``
for every OpenAI-wire provider (openai + local-llm share the wire).
"""

from __future__ import annotations

import json

import pytest

from tokedex.codecs.shared.errors import (
    HttpErrorParts,
    WireParseError,
    classify_http_status,
    provider_error_from_http,
)
from tokedex.conformance.vectors import BaseVectors, load_typed
from tokedex.core.errors import ProviderError

# Providers riding the OpenAI wire (their base vectors record the same taxonomy).
OPENAI_WIRE_PROVIDERS = ["openai", "local-llm"]


def test_wire_parse_error_carries_its_message() -> None:
    err = WireParseError('"model" is required')
    assert str(err) == '"model" is required'


@pytest.mark.parametrize(
    ("status", "expected"),
    [
        (401, "Authentication"),
        (403, "PermissionDenied"),
        (429, "RateLimit"),
        (503, "ServiceUnavailable"),
        (500, "ServerError"),
        (502, "ServerError"),
        # Unknown / non-error fall through to BadRequest (the TS default arm).
        (418, "BadRequest"),
        (400, "BadRequest"),
    ],
)
def test_classifies_status_codes(status: int, expected: str) -> None:
    assert classify_http_status(status, "") == expected


def test_builds_full_provider_error() -> None:
    parts = HttpErrorParts(
        status=429,
        body_text=json.dumps({"error": {"message": "Rate limit reached"}}),
        retry_after="5",
        request_id="req-123",
    )
    err = provider_error_from_http(parts, "openai", "gpt-4o")
    assert isinstance(err, ProviderError)
    data = err.data
    assert data.kind == "Provider"
    assert data.subkind == "RateLimit"
    assert data.provider == "openai"
    assert data.model == "gpt-4o"
    assert data.status_code == 429
    assert data.message == "Rate limit reached"
    assert data.retry_after_ms == 5000
    assert data.request_id == "req-123"


def test_empty_body_yields_http_status_message() -> None:
    parts = HttpErrorParts(status=500, body_text="")
    err = provider_error_from_http(parts, "openai", "m")
    assert err.data.message == "HTTP 500"
    assert err.data.subkind == "ServerError"


def _header_ci(headers: dict[str, str] | None, name: str) -> str | None:
    if headers is None:
        return None
    for key, value in headers.items():
        if key.lower() == name.lower():
            return value
    return None


@pytest.mark.parametrize("provider", OPENAI_WIRE_PROVIDERS)
def test_classifies_conformance_negative_cases(provider: str) -> None:
    base = load_typed(provider, "base", BaseVectors)
    assert len(base.negative) == 3, "expected the 3 recorded cases"

    for case in base.negative:
        body_text = json.dumps(case.response.body)
        parts = HttpErrorParts(
            status=case.response.status,
            body_text=body_text,
            retry_after=_header_ci(case.response.headers, "retry-after"),
        )
        err = provider_error_from_http(parts, provider, "model-under-test")
        data = err.data

        assert case.expected.kind == "Provider", f"{provider}/{case.case}: kind"
        assert data.kind == "Provider"
        assert data.subkind == case.expected.subkind, f"{provider}/{case.case}: subkind"
        # statusCode / retryAfterMs are asserted only when the vector pins them.
        if case.expected.status_code is not None:
            assert data.status_code == case.expected.status_code, f"{provider}/{case.case}: status"
        if case.expected.retry_after_ms is not None:
            assert data.retry_after_ms == case.expected.retry_after_ms, (
                f"{provider}/{case.case}: retryAfterMs"
            )
