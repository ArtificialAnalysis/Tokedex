"""Error taxonomy and conformance negative-case vectors."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, cast

import pytest
from pydantic import TypeAdapter, ValidationError

from tokedex.core.errors import (
    AllRoutesFailedError,
    AllRoutesFailedErrorData,
    AttemptData,
    AttemptRoute,
    AuthenticationError,
    BadRequestError,
    ConfigurationError,
    ConfigurationErrorData,
    ContextWindowExceededError,
    NetworkError,
    NetworkErrorData,
    ProviderError,
    ProviderErrorData,
    RateLimitError,
    RouterError,
    RouterErrorData,
    ServerError,
    ToolExecutionError,
    ToolExecutionErrorData,
    materialize_router_error,
)

VECTORS = Path(__file__).resolve().parents[3] / "conformance" / "vectors"

_ROUTER_ERROR_DATA: TypeAdapter[RouterErrorData] = TypeAdapter(RouterErrorData)


def _load(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text())


def _provider(subkind: str, **extra: Any) -> ProviderErrorData:
    return ProviderErrorData.model_validate(
        {
            "kind": "Provider",
            "subkind": subkind,
            "provider": "p",
            "model": "m",
            "message": subkind,
            **extra,
        }
    )


# ── materialize: Provider subkind -> class table (byte-faithful) ────────────
@pytest.mark.parametrize(
    "subkind,ctor",
    [
        ("Authentication", AuthenticationError),
        ("PermissionDenied", AuthenticationError),
        ("RateLimit", RateLimitError),
        ("ContextWindowExceeded", ContextWindowExceededError),
        ("ServerError", ServerError),
        ("ServiceUnavailable", ServerError),
        ("BadRequest", BadRequestError),
        ("ContentRisk", BadRequestError),
        ("SafetyBlocked", BadRequestError),
    ],
)
def test_materialize_provider_subkinds(subkind: str, ctor: type[RouterError]) -> None:
    err = materialize_router_error(_provider(subkind))
    assert isinstance(err, ctor), f"expected {ctor.__name__} for {subkind}"
    assert isinstance(err, ProviderError)
    assert isinstance(err, RouterError)


def test_materialize_network_configuration_allroutes_toolexec() -> None:
    assert isinstance(
        materialize_router_error(
            NetworkErrorData(subkind="Other", provider="p", model="m", message="transport")
        ),
        NetworkError,
    )
    assert isinstance(
        materialize_router_error(
            ConfigurationErrorData(subkind="InvalidConfig", message="missing key")
        ),
        ConfigurationError,
    )
    assert isinstance(
        materialize_router_error(AllRoutesFailedErrorData(attempts=[], message="all failed")),
        AllRoutesFailedError,
    )
    assert isinstance(
        materialize_router_error(
            ToolExecutionErrorData(
                subkind="ToolNotFound", tool_name="t", tool_call_id="c1", message="nope"
            )
        ),
        ToolExecutionError,
    )


# ── structured `.data` access (the preferred match path) ────────────────────
def test_router_error_exposes_structured_data() -> None:
    err = materialize_router_error(
        _provider("RateLimit", statusCode=429, retryAfterMs=1234, requestId="req_1")
    )
    assert isinstance(err, RateLimitError)
    assert err.data.kind == "Provider"
    assert err.data.subkind == "RateLimit"
    assert err.data.status_code == 429
    assert err.data.retry_after_ms == 1234
    assert err.data.request_id == "req_1"


def test_router_error_message_and_cause() -> None:
    data = _provider("Authentication")
    err = materialize_router_error(data)
    assert str(err) == data.message
    root = ValueError("boom")
    try:
        raise err from root
    except RouterError as caught:
        assert caught.__cause__ is root


# ── data layer: discriminated union on `kind` + camelCase wire ──────────────
@pytest.mark.parametrize(
    "payload,cls",
    [
        (
            {
                "kind": "Provider",
                "subkind": "RateLimit",
                "provider": "p",
                "model": "m",
                "message": "x",
            },
            ProviderErrorData,
        ),
        (
            {
                "kind": "Network",
                "subkind": "Timeout",
                "provider": "p",
                "model": "m",
                "message": "x",
            },
            NetworkErrorData,
        ),
        ({"kind": "Configuration", "subkind": "Other", "message": "x"}, ConfigurationErrorData),
        ({"kind": "AllRoutesFailed", "attempts": [], "message": "x"}, AllRoutesFailedErrorData),
        (
            {
                "kind": "ToolExecution",
                "subkind": "ExecuteFailed",
                "toolName": "t",
                "toolCallId": "c",
                "message": "x",
            },
            ToolExecutionErrorData,
        ),
    ],
)
def test_router_error_data_union_resolves_on_kind(payload: dict[str, Any], cls: type[Any]) -> None:
    parsed = _ROUTER_ERROR_DATA.validate_python(payload)
    assert isinstance(parsed, cls)


def test_provider_error_data_camel_wire() -> None:
    data = _provider("RateLimit", statusCode=429, retryAfterMs=5000, requestId="req_9")
    wire = data.model_dump(by_alias=True, exclude_none=True)
    assert wire == {
        "kind": "Provider",
        "subkind": "RateLimit",
        "provider": "p",
        "model": "m",
        "message": "RateLimit",
        "statusCode": 429,
        "retryAfterMs": 5000,
        "requestId": "req_9",
    }


def test_attempt_data_camel_wire_and_recursion() -> None:
    data = AllRoutesFailedErrorData(
        attempts=[
            AttemptData(
                route=AttemptRoute(provider="openai", model="gpt-4o"),
                error=_provider("ServerError", statusCode=500),
                duration_ms=12.5,
                started_at="2026-06-19T00:00:00.000Z",
            )
        ],
        message="all failed",
    )
    wire = data.model_dump(by_alias=True, exclude_none=True)
    attempt = wire["attempts"][0]
    assert attempt["durationMs"] == 12.5
    assert attempt["startedAt"] == "2026-06-19T00:00:00.000Z"
    assert attempt["route"] == {"provider": "openai", "model": "gpt-4o"}
    assert attempt["error"]["kind"] == "Provider"
    assert attempt["error"]["statusCode"] == 500


def test_configuration_data_has_no_provider_model() -> None:
    with pytest.raises(ValidationError):
        ConfigurationErrorData.model_validate(
            {"kind": "Configuration", "subkind": "Other", "message": "x", "provider": "p"}
        )


# ── negative-case vectors drive the error-data shape + materialize table ────
def _all_negative_cases() -> list[tuple[str, dict[str, Any]]]:
    out: list[tuple[str, dict[str, Any]]] = []
    for f in sorted(VECTORS.glob("*/*.json")):
        if f.name == "index.json":
            continue
        negatives = _load(f).get("negative")
        if not isinstance(negatives, list):
            continue
        for case in cast("list[dict[str, Any]]", negatives):
            out.append((f"{f.parent.name}/{f.name}:{case.get('case')}", case["expected"]))
    return out


_NEG_CTOR = {
    "Authentication": AuthenticationError,
    "PermissionDenied": AuthenticationError,
    "RateLimit": RateLimitError,
    "ContextWindowExceeded": ContextWindowExceededError,
    "ServerError": ServerError,
    "ServiceUnavailable": ServerError,
    "BadRequest": BadRequestError,
    "ContentRisk": BadRequestError,
    "SafetyBlocked": BadRequestError,
}


def test_negative_cases_present() -> None:
    assert len(_all_negative_cases()) >= 3


@pytest.mark.parametrize(
    "name,expected", _all_negative_cases(), ids=lambda v: v if isinstance(v, str) else ""
)
def test_negative_case_expected_shape_and_materialize(name: str, expected: dict[str, Any]) -> None:
    assert expected["kind"] == "Provider", f"{name}: only Provider negatives expected"
    data = _provider(
        expected["subkind"],
        **{k: v for k, v in expected.items() if k in ("statusCode", "retryAfterMs")},
    )
    wire = data.model_dump(by_alias=True, exclude_none=True)
    # every pinned key in the vector's `expected` is reproduced by the data dump
    for key, val in expected.items():
        assert wire[key] == val, f"{name}: {key} {wire.get(key)!r} != {val!r}"
    # and the subkind routes to the documented thrown class
    assert isinstance(materialize_router_error(data), _NEG_CTOR[expected["subkind"]])
