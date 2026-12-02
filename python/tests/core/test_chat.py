"""chat() + the chat runner (run_call): happy path, retry/error, failover.

Ports `chat.test.ts` (which exercises `internal/run-call.ts` through `chat()`)
against an in-module mock `Provider`. The keyword-only Python surface makes the
TS `normalize*Args` error cases impossible by construction, so those are dropped;
the load-bearing INVARIANTS are kept verbatim:

* seed-from-initial regression (a mutating on_pre_submit fires exactly once per
  retry AND per failover — never compounding);
* retry-budget accounting (budget gates retries, NOT route exhaustion);
* the throw shapes (single-route typed error vs multi-route AllRoutesFailed);
* route.model overlay on failover;
* untyped-throw → Configuration{ProviderAuthorBug} fast-fail (no retry, no sleep);
* the cancel-token abort-during-backoff → Network{Abort} conversion.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable

import pytest

from tokedex.core.capabilities import ProviderCapability
from tokedex.core.chat import chat
from tokedex.core.errors import (
    AllRoutesFailedError,
    AuthenticationError,
    ConfigurationError,
    NetworkError,
    ProviderErrorData,
    ProviderErrorSubkind,
    RateLimitError,
    ServerError,
)
from tokedex.core.hooks import HookCtx, Hooks
from tokedex.core.provider import CancelToken, RequestContext
from tokedex.core.retry import RetryPolicy
from tokedex.core.router import Route, create_router
from tokedex.core.types import ChatRequest, ChatResponse, Usage

# ── helpers ─────────────────────────────────────────────────────────────────
Handler = Callable[[ChatRequest, int], Awaitable[ChatResponse]]


class _FakeProvider:
    """In-process chat provider. `attempts` counts calls; the handler receives
    `(request, attempt_index)` so tests can script per-attempt behaviour."""

    def __init__(self, handler: Handler, name: str = "fake") -> None:
        self.name = name
        self.capabilities: frozenset[ProviderCapability] = frozenset()
        self._handler = handler
        self.attempts = 0

    async def chat(self, req: ChatRequest, ctx: RequestContext) -> ChatResponse:
        n = self.attempts
        self.attempts += 1
        return await self._handler(req, n)


def _hello(model: str, text: str = "hello") -> ChatResponse:
    return ChatResponse(
        id="resp_1",
        provider="fake",
        model=model,
        text=text,
        tool_calls=[],
        finish_reason="stop",
        usage=Usage(input_tokens=1, output_tokens=1, total_tokens=2),
    )


def _provider_error(
    subkind: ProviderErrorSubkind, provider: str, model: str, message: str
) -> ProviderErrorData:
    return ProviderErrorData(subkind=subkind, provider=provider, model=model, message=message)


async def _no_sleep(_ms: float, _cancel: CancelToken) -> None:
    return None


# ── happy path ──────────────────────────────────────────────────────────────
# ── retry + error paths ─────────────────────────────────────────────────────
async def test_retries_on_retryable_then_succeeds() -> None:
    async def handler(_req: ChatRequest, n: int) -> ChatResponse:
        if n == 0:
            raise ServerError(_provider_error("ServerError", "fake", "m1", "boom"))
        return _hello("m1")

    provider = _FakeProvider(handler)
    router = create_router(
        routes=[Route(provider=provider, model="m1")],
        retries=RetryPolicy(initial_backoff_ms=0, jitter=0),
    )
    response = await chat(router, "go", sleep=_no_sleep)
    assert response.text == "hello"
    assert provider.attempts == 2


async def test_does_not_retry_non_retryable_auth() -> None:
    async def handler(_req: ChatRequest, _n: int) -> ChatResponse:
        raise AuthenticationError(_provider_error("Authentication", "fake", "m1", "bad key"))

    provider = _FakeProvider(handler)
    router = create_router(routes=[Route(provider=provider, model="m1")])
    with pytest.raises(AuthenticationError):
        await chat(router, "go", sleep=_no_sleep)
    assert provider.attempts == 1


async def test_gives_up_after_max_attempts_throws_last_typed_error() -> None:
    async def handler(_req: ChatRequest, _n: int) -> ChatResponse:
        raise RateLimitError(_provider_error("RateLimit", "fake", "m1", "slow down"))

    provider = _FakeProvider(handler)
    router = create_router(
        routes=[Route(provider=provider, model="m1")],
        retries=RetryPolicy(max_attempts=2, initial_backoff_ms=0, jitter=0),
    )
    with pytest.raises(RateLimitError):
        await chat(router, "go", sleep=_no_sleep)
    assert provider.attempts == 2


async def test_untyped_throw_classified_as_configuration_no_retry_no_sleep() -> None:
    async def handler(_req: ChatRequest, _n: int) -> ChatResponse:
        raise RuntimeError("provider bug — should not retry")

    provider = _FakeProvider(handler)
    router = create_router(
        routes=[Route(provider=provider, model="m1")],
        retries=RetryPolicy(max_attempts=3, initial_backoff_ms=0, jitter=0),
    )
    sleep_calls = 0

    async def counting_sleep(_ms: float, _cancel: CancelToken) -> None:
        nonlocal sleep_calls
        sleep_calls += 1

    with pytest.raises(ConfigurationError) as excinfo:
        await chat(router, "go", sleep=counting_sleep)
    assert excinfo.value.data.subkind == "ProviderAuthorBug"
    assert "untyped error" in excinfo.value.data.message
    assert "fake" in excinfo.value.data.message
    # Configuration is non-retryable — fast-fail, no budget consumed, no backoff.
    assert provider.attempts == 1
    assert sleep_calls == 0


async def test_abort_during_backoff_becomes_network_abort() -> None:
    async def handler(_req: ChatRequest, _n: int) -> ChatResponse:
        raise ServerError(_provider_error("ServerError", "fake", "m1", "boom"))

    provider = _FakeProvider(handler)
    router = create_router(
        routes=[Route(provider=provider, model="m1")],
        retries=RetryPolicy(max_attempts=3, initial_backoff_ms=50, jitter=0),
    )
    cancel = CancelToken()
    cancel.abort()  # abort BEFORE the call so the real default_sleep aborts.
    with pytest.raises(NetworkError) as excinfo:
        await chat(router, "go", cancel=cancel)
    assert excinfo.value.data.subkind == "Abort"
    # One provider attempt fired; the abort interrupted the backoff before the next.
    assert provider.attempts == 1


async def test_mutating_pre_submit_runs_once_per_same_route_retry() -> None:
    seen: list[ChatRequest] = []

    async def handler(req: ChatRequest, n: int) -> ChatResponse:
        seen.append(req)
        if n == 0:
            raise ServerError(_provider_error("ServerError", "fake", "m1", "boom"))
        return _hello("m1")

    async def prepend(req: ChatRequest, _ctx: HookCtx) -> ChatRequest:
        from tokedex.core.types import SystemMessage

        return req.model_copy(
            update={"messages": [SystemMessage(content="INJECTED"), *req.messages]}
        )

    router = create_router(
        routes=[Route(provider=_FakeProvider(handler), model="m1")],
        retries=RetryPolicy(max_attempts=2, initial_backoff_ms=0, jitter=0),
        hooks=Hooks(on_pre_submit=[prepend]),
    )
    await chat(router, "go", sleep=_no_sleep)

    def count_injected(req: ChatRequest) -> int:
        return sum(1 for m in req.messages if m.role == "system" and m.content == "INJECTED")

    assert len(seen) == 2
    assert count_injected(seen[0]) == 1
    # The second attempt must ALSO see exactly one — on_pre_submit must not
    # compound across retries (seed-from-initial regression).
    assert count_injected(seen[1]) == 1


# ── sink robustness ─────────────────────────────────────────────────────────
# ── failover across routes ──────────────────────────────────────────────────
def _route(provider: _FakeProvider, model: str) -> Route:
    return Route(provider=provider, model=model)


async def test_retry_same_route_second_route_never_sees_traffic() -> None:
    async def a_handler(_req: ChatRequest, n: int) -> ChatResponse:
        if n < 2:
            raise RateLimitError(_provider_error("RateLimit", "A", "mA", "slow down"))
        return _hello("mA", "from A")

    async def b_handler(_req: ChatRequest, _n: int) -> ChatResponse:
        return _hello("mB", "from B")

    a = _FakeProvider(a_handler, "A")
    b = _FakeProvider(b_handler, "B")
    router = create_router(
        routes=[_route(a, "mA"), _route(b, "mB")],
        retries=RetryPolicy(max_attempts=3, initial_backoff_ms=0, jitter=0),
    )
    response = await chat(router, "go", sleep=_no_sleep)
    assert response.text == "from A"
    assert a.attempts == 3  # 2 retries + success
    assert b.attempts == 0


async def test_failover_on_non_retryable_second_route_succeeds() -> None:
    async def a_handler(_req: ChatRequest, _n: int) -> ChatResponse:
        raise AuthenticationError(_provider_error("Authentication", "A", "mA", "bad key on A"))

    async def b_handler(_req: ChatRequest, _n: int) -> ChatResponse:
        return _hello("mB", "from B")

    a = _FakeProvider(a_handler, "A")
    b = _FakeProvider(b_handler, "B")
    router = create_router(
        routes=[_route(a, "mA"), _route(b, "mB")],
        retries=RetryPolicy(max_attempts=3, initial_backoff_ms=0, jitter=0),
    )
    response = await chat(router, "go", sleep=_no_sleep)
    assert response.text == "from B"
    assert a.attempts == 1
    assert b.attempts == 1


async def test_all_routes_failed_carries_attempts() -> None:
    async def a_handler(_req: ChatRequest, _n: int) -> ChatResponse:
        raise AuthenticationError(_provider_error("Authentication", "A", "mA", "bad key on A"))

    async def b_handler(_req: ChatRequest, _n: int) -> ChatResponse:
        raise AuthenticationError(_provider_error("Authentication", "B", "mB", "bad key on B"))

    a = _FakeProvider(a_handler, "A")
    b = _FakeProvider(b_handler, "B")
    router = create_router(
        routes=[_route(a, "mA"), _route(b, "mB")],
        retries=RetryPolicy(max_attempts=3, initial_backoff_ms=0, jitter=0),
    )
    with pytest.raises(AllRoutesFailedError) as excinfo:
        await chat(router, "go", sleep=_no_sleep)
    data = excinfo.value.data
    assert data.kind == "AllRoutesFailed"
    assert len(data.attempts) == 2
    assert data.attempts[0].route.provider == "A"
    assert data.attempts[1].route.provider == "B"
    assert a.attempts == 1
    assert b.attempts == 1


async def test_single_route_budget_exhaustion_throws_typed_not_all_routes() -> None:
    async def a_handler(_req: ChatRequest, _n: int) -> ChatResponse:
        raise ServerError(_provider_error("ServerError", "A", "mA", "boom on A"))

    async def ok_handler(_req: ChatRequest, _n: int) -> ChatResponse:
        return _hello("mB")

    a = _FakeProvider(a_handler, "A")
    b = _FakeProvider(ok_handler, "B")
    c = _FakeProvider(ok_handler, "C")
    router = create_router(
        routes=[_route(a, "mA"), _route(b, "mB"), _route(c, "mC")],
        retries=RetryPolicy(max_attempts=3, initial_backoff_ms=0, jitter=0),
    )
    with pytest.raises(ServerError):
        await chat(router, "go", sleep=_no_sleep)
    assert a.attempts == 3  # burns the full budget
    assert b.attempts == 0  # failover gated by budget
    assert c.attempts == 0


async def test_overlays_route_model_on_failover() -> None:
    b_saw_model: str | None = None

    async def a_handler(_req: ChatRequest, _n: int) -> ChatResponse:
        raise AuthenticationError(_provider_error("Authentication", "A", "a-model", "bad key"))

    async def b_handler(req: ChatRequest, _n: int) -> ChatResponse:
        nonlocal b_saw_model
        b_saw_model = req.model
        return _hello(req.model, "from B")

    a = _FakeProvider(a_handler, "A")
    b = _FakeProvider(b_handler, "B")
    router = create_router(routes=[_route(a, "a-model"), _route(b, "b-model")])
    response = await chat(
        router, {"messages": [{"role": "user", "content": "go"}]}, sleep=_no_sleep
    )
    assert response.text == "from B"
    assert b_saw_model == "b-model"


async def test_mutating_pre_submit_runs_once_per_route_over_failover() -> None:
    seen_by_a: list[ChatRequest] = []
    seen_by_b: list[ChatRequest] = []

    async def a_handler(req: ChatRequest, _n: int) -> ChatResponse:
        seen_by_a.append(req)
        raise AuthenticationError(_provider_error("Authentication", "A", "mA", "bad key on A"))

    async def b_handler(req: ChatRequest, _n: int) -> ChatResponse:
        seen_by_b.append(req)
        return _hello(req.model, "from B")

    async def prepend(req: ChatRequest, _ctx: HookCtx) -> ChatRequest:
        from tokedex.core.types import SystemMessage

        return req.model_copy(
            update={"messages": [SystemMessage(content="INJECTED"), *req.messages]}
        )

    a = _FakeProvider(a_handler, "A")
    b = _FakeProvider(b_handler, "B")
    router = create_router(
        routes=[_route(a, "mA"), _route(b, "mB")],
        hooks=Hooks(on_pre_submit=[prepend]),
    )
    await chat(router, "go", sleep=_no_sleep)

    def count_injected(req: ChatRequest) -> int:
        return sum(1 for m in req.messages if m.role == "system" and m.content == "INJECTED")

    assert len(seen_by_a) == 1
    assert len(seen_by_b) == 1
    assert count_injected(seen_by_a[0]) == 1
    # Route B must ALSO see exactly one — no compounding across failover.
    assert count_injected(seen_by_b[0]) == 1
