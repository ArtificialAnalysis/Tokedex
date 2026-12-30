"""Provider protocol + CancelToken + RequestContext + define_provider backstop.

Ports `router.test.ts`'s validate-provider behaviours (the create_router backstop
exercised here directly against the provider layer) + the `defineProvider`
eager-check ergonomics, plus the CancelToken (AbortSignal analog) contract.
"""

from __future__ import annotations

import asyncio
from typing import Any

import pytest
from tests.hang_limit import HANG_LIMIT_SECONDS

from tokedex.core.capabilities import ProviderCapability
from tokedex.core.errors import ConfigurationError
from tokedex.core.provider import (
    CancelToken,
    RequestContext,
    define_provider,
    validate_provider_capabilities,
)
from tokedex.core.types import ChatRequest, ChatResponse, Usage


# ── helpers ─────────────────────────────────────────────────────────────────
def _ok_response() -> ChatResponse:
    return ChatResponse(
        id="r",
        provider="fake",
        model="m",
        text="hi",
        tool_calls=[],
        finish_reason="stop",
        usage=Usage(input_tokens=1, output_tokens=1, total_tokens=2),
    )


async def _chat(_req: ChatRequest, _ctx: RequestContext) -> ChatResponse:
    return _ok_response()


# ── CancelToken (the AbortSignal analog) ────────────────────────────────────
def test_cancel_token_starts_unaborted_then_aborts() -> None:
    token = CancelToken()
    assert token.aborted is False
    token.abort()
    assert token.aborted is True


def test_cancel_token_abort_is_idempotent() -> None:
    token = CancelToken()
    token.abort()
    token.abort()
    assert token.aborted is True


async def test_cancel_token_wait_returns_immediately_when_already_aborted() -> None:
    token = CancelToken()
    token.abort()
    # Should resolve without hanging.
    await asyncio.wait_for(token.wait(), timeout=HANG_LIMIT_SECONDS)


async def test_cancel_token_wait_blocks_until_aborted() -> None:
    token = CancelToken()
    waiter = asyncio.ensure_future(token.wait())
    await asyncio.sleep(0)
    assert not waiter.done()
    token.abort()
    await asyncio.wait_for(waiter, timeout=HANG_LIMIT_SECONDS)
    assert waiter.done()


# ── RequestContext ──────────────────────────────────────────────────────────
def test_request_context_carries_timeout() -> None:
    ctx = RequestContext(cancel=CancelToken(), timeout_ms=1234)
    assert ctx.timeout_ms == 1234


# ── define_provider: eager capability backstop ──────────────────────────────
def test_define_provider_rejects_declared_cap_missing_method() -> None:
    with pytest.raises(ConfigurationError) as excinfo:
        define_provider(name="broken", capabilities=["streaming"], chat=_chat)
    assert excinfo.value.data.subkind == "InvalidConfig"


# ── define_provider: eager profile validation ───────────────────────────────
def _profile(**overrides: object) -> dict[str, Any]:
    return {"id": "fixture:profile", "capabilities": {}, **overrides}


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        pytest.param({"continuationDomain": "   "}, "continuationDomain", id="continuation-domain"),
        pytest.param(
            {"capabilities": {"function_tools": "native"}},
            "input-schema semantics",
            id="function-tools-without-schema",
        ),
        pytest.param(
            {"constraints": [{"fidelity": "lossy"}]},
            "must be unsupported",
            id="constraint-fidelity",
        ),
        pytest.param(
            {"degradations": [{"when": {"any": ["fixture.feature"]}, "code": "fixture.code"}]},
            "code must be valid",
            id="degradation-code",
        ),
    ],
)
def test_define_provider_rejects_an_invalid_profile(
    overrides: dict[str, object], message: str
) -> None:
    with pytest.raises(TypeError, match=message):
        define_provider(
            name="bad-profile", capabilities=[], chat=_chat, profile=_profile(**overrides)
        )


# ── validate_provider_capabilities (the standalone backstop) ────────────────
class _HandRolledBroken:
    """A provider NOT built through define_provider that lies about its caps —
    the wide structural Provider type permits the omission, so the runtime
    backstop must catch it."""

    name: str = "broken"
    capabilities: frozenset[ProviderCapability] = frozenset({"streaming"})

    async def chat(self, req: ChatRequest, ctx: RequestContext) -> ChatResponse:
        raise AssertionError("unused")


def test_validate_rejects_declared_cap_missing_method_with_descriptive_message() -> None:
    with pytest.raises(ConfigurationError) as excinfo:
        validate_provider_capabilities(_HandRolledBroken())
    data = excinfo.value.data
    assert data.subkind == "InvalidConfig"
    assert "broken" in data.message
    assert "streaming" in data.message
    assert "stream" in data.message


def test_validate_treats_non_callable_attribute_as_missing() -> None:
    class _NonCallableStream:
        name: str = "p"
        capabilities: frozenset[ProviderCapability] = frozenset({"streaming"})
        stream: str = "not a function"

        async def chat(self, req: ChatRequest, ctx: RequestContext) -> ChatResponse:
            raise AssertionError("unused")

    with pytest.raises(ConfigurationError):
        validate_provider_capabilities(_NonCallableStream())
