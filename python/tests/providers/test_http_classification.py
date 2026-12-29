"""Protocol-owned HTTP errors through public buffered and streaming factories."""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from typing import Any, NotRequired, TypedDict

import httpx2
import pytest

import tokedex.core
import tokedex.core.ir
import tokedex.providers.openai_compatible
from tokedex.core import CancelToken, ChatRequest, ProviderError, RequestContext, UserMessage
from tokedex.core.provider import Provider
from tokedex.providers.anthropic import anthropic
from tokedex.providers.google import google
from tokedex.providers.openai import openai
from tokedex.providers.openai_compatible import openai_compatible


class ErrorCase(TypedDict):
    id: str
    provider: str
    status: int
    error: dict[str, Any]
    body_text: NotRequired[str]
    headers: NotRequired[dict[str, str]]
    retry_after_ms: NotRequired[int]
    provider_type: NotRequired[str | None]
    provider_code: NotRequired[str | None]
    credential_fault: NotRequired[bool]
    signed_state_rejected: NotRequired[bool]
    expected: str


CASES: list[ErrorCase] = [
    {
        "id": "openai-status-first",
        "provider": "openai",
        "status": 503,
        "error": {
            "type": "invalid_request_error",
            "code": "invalid_request_error",
            "message": "temporarily unavailable",
        },
        "expected": "ServiceUnavailable",
    },
    {
        "id": "openai-foreign-google-status",
        "provider": "openai",
        "status": 503,
        "error": {"status": "INVALID_ARGUMENT", "message": "temporarily unavailable"},
        "expected": "ServiceUnavailable",
    },
    {
        "id": "openai-foreign-anthropic-type",
        "provider": "openai",
        "status": 400,
        "error": {"type": "overloaded_error", "message": "malformed request"},
        "expected": "BadRequest",
    },
    {
        "id": "openai-context-message",
        "provider": "openai",
        "status": 400,
        "error": {"message": "maximum context reached"},
        "expected": "ContextWindowExceeded",
    },
    {
        "id": "openai-safety-message",
        "provider": "openai",
        "status": 400,
        "error": {"message": "content policy refused"},
        "expected": "ContentRisk",
    },
    {
        "id": "compatible-name-google",
        "provider": "compatible-google",
        "status": 503,
        "error": {"status": "INVALID_ARGUMENT", "message": "temporarily unavailable"},
        "expected": "ServiceUnavailable",
    },
    {
        "id": "compatible-name-anthropic",
        "provider": "compatible-anthropic",
        "status": 503,
        "error": {"type": "invalid_request_error", "message": "temporarily unavailable"},
        "expected": "ServiceUnavailable",
    },
    {
        "id": "anthropic-invalid-request-priority",
        "provider": "anthropic",
        "status": 503,
        "error": {"type": "invalid_request_error", "message": "malformed request"},
        "expected": "BadRequest",
    },
    {
        "id": "anthropic-context-type-priority",
        "provider": "anthropic",
        "status": 503,
        "error": {"type": "invalid_request_error", "message": "prompt is too long"},
        "expected": "ContextWindowExceeded",
    },
    {
        "id": "anthropic-auth-type-priority",
        "provider": "anthropic",
        "status": 400,
        "error": {
            "type": "authentication_error",
            "message": "authentication refused",
            "code": "foreign_fixture_code",
        },
        "expected": "Authentication",
        "provider_type": "authentication_error",
        "provider_code": None,
    },
    {
        "id": "anthropic-permission-type-priority",
        "provider": "anthropic",
        "status": 400,
        "error": {"type": "permission_error", "message": "permission refused"},
        "expected": "PermissionDenied",
    },
    {
        "id": "anthropic-api-type-priority",
        "provider": "anthropic",
        "status": 429,
        "error": {"type": "api_error", "message": "provider unavailable"},
        "expected": "ServerError",
    },
    {
        "id": "anthropic-timeout-type-priority",
        "provider": "anthropic",
        "status": 400,
        "error": {"type": "timeout_error", "message": "provider unavailable"},
        "expected": "ServerError",
    },
    {
        "id": "anthropic-conflict-type-priority",
        "provider": "anthropic",
        "status": 400,
        "error": {"type": "conflict_error", "message": "provider unavailable"},
        "expected": "ServerError",
    },
    {
        "id": "anthropic-unknown-type-status",
        "provider": "anthropic",
        "status": 529,
        "error": {"type": "unrecognized_fixture_type", "message": "provider unavailable"},
        "expected": "ServiceUnavailable",
        "provider_type": None,
    },
    {
        "id": "anthropic-foreign-google-status",
        "provider": "anthropic",
        "status": 503,
        "error": {"status": "INVALID_ARGUMENT", "message": "provider unavailable"},
        "expected": "ServiceUnavailable",
    },
    {
        "id": "anthropic-rate-limit-control",
        "provider": "anthropic",
        "status": 400,
        "error": {"type": "rate_limit_error", "message": "rate limited"},
        "expected": "RateLimit",
    },
    {
        "id": "google-unknown-status",
        "provider": "google",
        "status": 400,
        "error": {
            "status": "UNKNOWN",
            "message": "provider unavailable",
            "code": "foreign_fixture_code",
        },
        "expected": "ServerError",
        "provider_type": "UNKNOWN",
        "provider_code": None,
    },
    {
        "id": "google-deadline-status",
        "provider": "google",
        "status": 400,
        "error": {"status": "DEADLINE_EXCEEDED", "message": "provider unavailable"},
        "expected": "ServerError",
    },
    {
        "id": "google-not-found-status",
        "provider": "google",
        "status": 503,
        "error": {"status": "NOT_FOUND", "message": "model not found"},
        "expected": "BadRequest",
    },
    {
        "id": "google-context-status-priority",
        "provider": "google",
        "status": 503,
        "error": {"status": "INVALID_ARGUMENT", "message": "input token count too long"},
        "expected": "ContextWindowExceeded",
    },
    {
        "id": "google-permission-priority",
        "provider": "google",
        "status": 400,
        "error": {"status": "PERMISSION_DENIED", "message": "prompt is too long"},
        "expected": "PermissionDenied",
    },
    {
        "id": "google-foreign-anthropic-type",
        "provider": "google",
        "status": 400,
        "error": {"type": "overloaded_error", "message": "malformed request"},
        "expected": "BadRequest",
    },
    {
        "id": "google-unmapped-status-http-fallback",
        "provider": "google",
        "status": 503,
        "error": {"status": "OUT_OF_RANGE", "message": "provider unavailable"},
        "expected": "ServiceUnavailable",
    },
    {
        "id": "google-unavailable-control",
        "provider": "google",
        "status": 400,
        "error": {"status": "UNAVAILABLE", "message": "provider unavailable"},
        "expected": "ServiceUnavailable",
    },
    {
        "id": "openai-retained-redirect",
        "provider": "openai",
        "status": 399,
        "error": {"type": "authentication_error", "message": "refused"},
        "expected": "ServerError",
    },
    {
        "id": "anthropic-retained-redirect",
        "provider": "anthropic",
        "status": 302,
        "error": {"type": "authentication_error", "message": "refused"},
        "expected": "ServerError",
    },
    {
        "id": "google-retained-redirect",
        "provider": "google",
        "status": 302,
        "error": {"status": "UNAUTHENTICATED", "message": "refused"},
        "expected": "ServerError",
    },
    {
        "id": "openai-malformed-category",
        "provider": "openai",
        "status": 503,
        "error": {"status": ["INVALID_ARGUMENT"], "message": "temporarily unavailable"},
        "expected": "ServiceUnavailable",
    },
    {
        "id": "google-malformed-category",
        "provider": "google",
        "status": 503,
        "error": {"status": ["INVALID_ARGUMENT"], "message": "temporarily unavailable"},
        "expected": "ServiceUnavailable",
    },
    {
        "id": "openai-retry-hint-ownership",
        "provider": "openai",
        "status": 429,
        "error": {"message": "rate limited"},
        "headers": {"retry-after-ms": "7", "retry-after": "9"},
        "retry_after_ms": 9000,
        "expected": "RateLimit",
    },
    {
        "id": "anthropic-retry-hint-ownership",
        "provider": "anthropic",
        "status": 429,
        "error": {"message": "rate limited"},
        "headers": {"retry-after-ms": "7", "retry-after": "9"},
        "retry_after_ms": 7,
        "expected": "RateLimit",
    },
    {
        "id": "google-retry-hint-ownership",
        "provider": "google",
        "status": 429,
        "error": {"message": "rate limited"},
        "headers": {"retry-after-ms": "7", "retry-after": "9"},
        "retry_after_ms": 9000,
        "expected": "RateLimit",
    },
    {
        "id": "google-retry-info-without-header",
        "provider": "google",
        "status": 429,
        "error": {
            "status": "RESOURCE_EXHAUSTED",
            "message": "quota",
            "details": [
                {"@type": "type.googleapis.com/google.rpc.QuotaFailure", "violations": []},
                {"@type": "type.googleapis.com/google.rpc.RetryInfo", "retryDelay": "24.5s"},
            ],
        },
        "headers": {},
        "retry_after_ms": 24500,
        "expected": "RateLimit",
    },
    {
        "id": "openai-context-raw-body",
        "provider": "openai",
        "status": 400,
        "error": {},
        "body_text": "maximum context reached",
        "expected": "ContextWindowExceeded",
    },
    {
        "id": "google-context-raw-body",
        "provider": "google",
        "status": 400,
        "error": {},
        "body_text": "input token count too large",
        "expected": "ContextWindowExceeded",
    },
    {
        "id": "google-credential-api_key_invalid",
        "provider": "google",
        "status": 400,
        "error": {
            "status": "INVALID_ARGUMENT",
            "message": "credential refused",
            "details": [{"reason": "API_KEY_INVALID"}],
        },
        "expected": "BadRequest",
        "credential_fault": True,
    },
    {
        "id": "google-credential-api_key_expired",
        "provider": "google",
        "status": 400,
        "error": {
            "status": "INVALID_ARGUMENT",
            "message": "credential refused",
            "details": [{"reason": "API_KEY_EXPIRED"}],
        },
        "expected": "BadRequest",
        "credential_fault": True,
    },
    {
        "id": "google-credential-redirect",
        "provider": "google",
        "status": 399,
        "error": {
            "status": "INVALID_ARGUMENT",
            "message": "credential refused",
            "details": [{"reason": "API_KEY_INVALID"}],
        },
        "expected": "ServerError",
        "credential_fault": False,
    },
    {
        "id": "google-unrecognized-credential-reason",
        "provider": "google",
        "status": 400,
        "error": {
            "status": "INVALID_ARGUMENT",
            "message": "malformed request",
            "details": [{"reason": "API_KEY_OTHER"}],
        },
        "expected": "BadRequest",
        "credential_fault": False,
    },
    {
        "id": "openai-foreign-google-credential-reason",
        "provider": "openai",
        "status": 400,
        "error": {
            "status": "INVALID_ARGUMENT",
            "message": "malformed request",
            "details": [{"reason": "API_KEY_INVALID"}],
        },
        "expected": "BadRequest",
        "credential_fault": False,
    },
    {
        "id": "google-foreign-signature-ai-studio",
        "provider": "google",
        "status": 400,
        "error": {
            "code": 400,
            "status": "INVALID_ARGUMENT",
            "message": "Corrupted thought signature.",
        },
        "expected": "BadRequest",
        "signed_state_rejected": True,
    },
    {
        "id": "google-foreign-signature-vertex",
        "provider": "google",
        "status": 400,
        "error": {
            "code": 400,
            "status": "INVALID_ARGUMENT",
            "message": "Invalid thought signature.",
        },
        "expected": "BadRequest",
        "signed_state_rejected": True,
    },
    {
        "id": "google-missing-signature",
        "provider": "google",
        "status": 400,
        "error": {
            "code": 400,
            "status": "INVALID_ARGUMENT",
            "message": "Function call is missing a thought_signature in functionCall parts.",
        },
        "expected": "BadRequest",
        "signed_state_rejected": False,
    },
    {
        "id": "google-foreign-signature-other-status",
        "provider": "google",
        "status": 400,
        "error": {"status": "FAILED_PRECONDITION", "message": "Invalid thought signature."},
        "expected": "BadRequest",
        "signed_state_rejected": False,
    },
    {
        "id": "openai-foreign-thought-signature",
        "provider": "openai",
        "status": 400,
        "error": {"status": "INVALID_ARGUMENT", "message": "Invalid thought signature."},
        "expected": "BadRequest",
        "signed_state_rejected": False,
    },
]


@pytest.mark.parametrize("case", CASES, ids=[case["id"] for case in CASES])
@pytest.mark.parametrize("stream", [False, True])
async def test_http_classification_uses_the_wire_protocol(case: ErrorCase, stream: bool) -> None:
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(
            case["status"],
            content=case.get("body_text"),
            json={"error": case["error"]} if "body_text" not in case else None,
            headers=case.get("headers", {"retry-after": "5"}),
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider: Provider
        if case["provider"] == "openai":
            provider = openai(api_key="obvious-fixture-key", http_client=client)
        elif case["provider"] == "anthropic":
            provider = anthropic(api_key="obvious-fixture-key", http_client=client)
        elif case["provider"] == "google":
            provider = google(api_key="obvious-fixture-key", http_client=client)
        else:
            provider = openai_compatible(
                name=case["provider"].removeprefix("compatible-"),
                base_url="https://fixture.invalid",
                api_key="obvious-fixture-key",
                http_client=client,
            )
        request = ChatRequest(
            model="invented-fixture",
            messages=[UserMessage(content="hello")],
            max_output_tokens=1024,
        )
        context = RequestContext(cancel=CancelToken())
        with pytest.raises(ProviderError) as caught:
            if stream:
                async for _ in getattr(provider, "stream")(request, context):
                    pytest.fail("an HTTP refusal must not produce a delta")
            else:
                await provider.chat(request, context)
    assert len(sent) == 1
    assert caught.value.data.subkind == case["expected"]
    assert caught.value.data.status_code == case["status"]
    assert caught.value.data.retry_after_ms == case.get("retry_after_ms", 5000)

    wire = caught.value.data.model_dump(by_alias=True, exclude_unset=True)
    for field in ("provider_type", "provider_code"):
        if field in case:
            key = "providerType" if field == "provider_type" else "providerCode"
            expected = case.get(field)
            if expected is None:
                assert key not in wire
            else:
                assert wire[key] == expected

    if "credential_fault" in case:
        from tokedex.core import is_credential_fault

        assert bool(caught.value.data.credential_fault) is case["credential_fault"]
        assert is_credential_fault(caught.value.data) is case["credential_fault"]

    if "signed_state_rejected" in case:
        assert bool(caught.value.data.signed_state_rejected) is case["signed_state_rejected"]
        assert ("signedStateRejected" in wire) is case["signed_state_rejected"]


@pytest.mark.parametrize("kind", ["openai", "anthropic", "google", "compatible"])
async def test_http_diagnostics_are_bounded_redacted_and_opt_in(kind: str) -> None:

    key, header_secret = "obvious-fixture-key", "obvious-static-header-secret"
    marker = "provider-private-description"
    message = f"{marker} {key} {header_secret} " + "x" * 20000
    error = {
        "type": "invalid_request_error",
        "status": "INVALID_ARGUMENT",
        "code": "fixture-code",
        "message": message,
    }

    def upstream(request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(
            400, json={"error": error}, headers={"x-request-id": "fixture-request"}
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        common: dict[str, Any] = {
            "api_key": key,
            "http_client": client,
            "headers": {"x-fixture-secret": header_secret},
        }
        provider: Provider
        if kind == "openai":
            provider = openai(**common)
        elif kind == "anthropic":
            provider = anthropic(**common)
        elif kind == "google":
            provider = google(**common)
        else:
            provider = openai_compatible(base_url="https://fixture.invalid", **common)
        with pytest.raises(ProviderError) as caught:
            await provider.chat(
                ChatRequest(
                    model="invented-fixture",
                    messages=[UserMessage(content="hello")],
                    max_output_tokens=1024,
                ),
                RequestContext(cancel=CancelToken()),
            )
    data = caught.value.data
    assert data.upstream is not None
    assert len(data.upstream["body"]) <= tokedex.core.UPSTREAM_ERROR_BODY_MAX_CHARS
    assert len(data.upstream["message"]) <= tokedex.core.UPSTREAM_ERROR_MESSAGE_MAX_CHARS
    assert data.upstream["truncated"] is True
    wire = data.model_dump(by_alias=True, exclude_unset=True)
    assert key not in json.dumps(wire) and header_secret not in json.dumps(wire)
    assert data.client_safe_detail == (
        None if kind == "compatible" else "provider returned HTTP 400"
    )
    if kind != "compatible":
        assert "providerCode" not in wire and "requestId" not in wire
    if kind == "openai":
        assert "providerType" not in wire
    safe = tokedex.core.client_safe_error_message(caught.value)
    assert marker not in safe
    if kind != "compatible":
        assert "provider returned HTTP 400" in safe
    opted_in = tokedex.core.client_safe_error_message(
        caught.value, tokedex.core.ClientSafeErrorMessageOptions(upstream_message=True)
    )
    assert marker in opted_in and key not in opted_in and header_secret not in opted_in
    private = tokedex.core.materialize_router_error(
        data.model_copy(update={"credential_fault": True})
    )
    assert marker not in tokedex.core.client_safe_error_message(
        private, tokedex.core.ClientSafeErrorMessageOptions(upstream_message=True)
    )
    restored = tokedex.core.materialize_router_error(
        tokedex.core.ProviderErrorData.model_validate(wire)
    )
    assert restored.data.model_dump(by_alias=True, exclude_unset=True) == wire


async def test_xai_classifies_the_original_404_before_normalizing() -> None:
    class Broken(httpx2.AsyncByteStream):
        async def __aiter__(self) -> AsyncIterator[bytes]:
            yield b""
            raise httpx2.ReadError("read failed")

    cases = [
        (httpx2.Response(404, json={"error": "missing", "model_id": "other"}), "other"),
        (httpx2.Response(404, json={"error": "missing"}), "unspecified"),
        (httpx2.Response(404, json={"error": "missing", "padding": "é" * 32768}), None),
        (httpx2.Response(404, stream=Broken()), None),
    ]
    for response, target in cases:
        async with httpx2.AsyncClient(
            transport=httpx2.MockTransport(lambda request, reply=response: reply)
        ) as client:
            provider = tokedex.providers.openai_compatible.xai(
                api="responses", api_key="obvious-fixture-key", http_client=client
            )
            with pytest.raises(ProviderError) as caught:
                await getattr(provider, "invoke")(
                    tokedex.core.ir.CanonicalResponseRequest(model="fixture", input="hello"),
                    RequestContext(cancel=CancelToken()),
                )
        upstream = caught.value.data.upstream
        if target is None:
            assert upstream is None
        else:
            assert upstream is not None and upstream["notFound"] == target


@pytest.mark.parametrize("reviewed_xai", [True, False])
async def test_xai_flat_error_normalization_is_owned_by_its_responses_binding(
    reviewed_xai: bool,
) -> None:

    team = "00000000-1111-4222-8333-444444444444"
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(
            lambda request: httpx2.Response(
                404,
                json={"code": "not-found", "error": f"The model does not exist for team {team}"},
            )
        )
    ) as client:
        if reviewed_xai:
            provider = tokedex.providers.openai_compatible.xai(
                api="responses", api_key="obvious-fixture-key", http_client=client
            )
            callback = getattr(provider, "invoke")
            request: Any = tokedex.core.ir.CanonicalResponseRequest(
                model="invented-fixture", input="hello"
            )
        else:
            provider = tokedex.providers.openai_compatible.openai_compatible(
                name="xai",
                base_url="https://example.invalid",
                api_key="obvious-fixture-key",
                http_client=client,
            )
            callback = provider.chat
            request = tokedex.core.ChatRequest(
                model="invented-fixture", messages=[tokedex.core.UserMessage(content="hello")]
            )
        with pytest.raises(tokedex.core.ProviderError) as caught:
            await callback(request, tokedex.core.RequestContext(cancel=tokedex.core.CancelToken()))
    data = caught.value.data
    assert data.provider_code == ("not-found" if reviewed_xai else None)
    assert data.client_safe_detail is None
    assert data.upstream is not None
    serialized = data.model_dump_json(exclude_none=True)
    assert (team not in serialized) is reviewed_xai
    if reviewed_xai:
        assert "<id>" in tokedex.core.client_safe_error_message(
            caught.value, tokedex.core.ClientSafeErrorMessageOptions(upstream_message=True)
        )


@pytest.mark.parametrize("code,expected", [(17.0, "17"), (-0.0, "0"), (1e-7, "1e-7")])
async def test_compatible_error_codes_preserve_native_json_number_spelling(
    code: float, expected: str
) -> None:
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(
            lambda request: httpx2.Response(
                400,
                json={"error": {"code": code, "message": "fixture rejection"}},
            )
        )
    ) as client:
        provider = openai_compatible(
            name="fixture",
            base_url="https://example.invalid",
            api_key="obvious-fixture-key",
            http_client=client,
        )
        with pytest.raises(ProviderError) as caught:
            await provider.chat(
                ChatRequest(model="invented-fixture", messages=[UserMessage(content="hello")]),
                RequestContext(cancel=CancelToken()),
            )
    assert caught.value.data.provider_code == expected
