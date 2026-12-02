"""Shared runner glue: ctx, lifecycle emit, observer fanout, error classify.

Direct port of `internal/runner-shared.ts`. DRY's the chat runner (`run_call`)
and the stream runner (`run_stream_call`): error classification, ctx + lifecycle
construction, request-id minting, the observer-then-sink lifecycle emit, and the
cancel-token-racing backoff sleep.

Two Python-specific notes:

* **ms-precision ISO timestamps** — JS `new Date().toISOString()` emits
  `…SS.mmmZ`. Python's `datetime.isoformat(timespec="milliseconds")` emits
  `…SS.mmm+00:00`; we replace the `+00:00` with `Z` so lifecycle/telemetry
  timestamps are byte-identical to the JS shape (the Rust port's post-audit fix,
  baked in from day one).
* **the backoff abort seam** — TS `defaultSleep` rejects with a DOMException
  `AbortError` on signal abort, which `run-call.ts` catches at the call site and
  converts into a typed `Network{Abort}`. Python has no DOMException; we raise an
  internal `BackoffAborted` sentinel that `run_call` catches and converts. A hard
  `asyncio.CancelledError` (the whole task cancelled) is NEVER swallowed — it
  propagates untouched, distinct from the swallow-able cancel-token abort.
"""

from __future__ import annotations

import asyncio
import copy
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any, NoReturn
from uuid import uuid4

import httpx2

from tokedex._version import __version__
from tokedex.core import observers as obs
from tokedex.core import sinks as sk
from tokedex.core.errors import (
    AllRoutesFailedError,
    AllRoutesFailedErrorData,
    AttemptData,
    AttemptRoute,
    ConfigurationError,
    ConfigurationErrorData,
    NetworkErrorData,
    ProviderErrorData,
    RouterError,
    RouterErrorData,
    materialize_router_error,
)
from tokedex.core.hooks import HookCtx, first_non_none, run_hook_chain
from tokedex.core.observers import LifecycleEvent, fanout_observers
from tokedex.core.provider import CancelToken
from tokedex.core.sinks import Sink, safe_sink_invoke, summarize_request

if TYPE_CHECKING:
    from collections.abc import Sequence

    from tokedex.core.ir import FidelityDecision
    from tokedex.core.router import Route, TokedexRouter
    from tokedex.core.types import ChatRequest, ChatResponse

__all__ = [
    "BackoffAborted",
    "ctx_for",
    "default_sleep",
    "describe_error",
    "emit_lifecycle",
    "emit_request_start",
    "epoch_ms",
    "error_to_data",
    "fanout_observers",
    "generate_request_id",
    "iso_now",
    "lifecycle_base",
    "now_started",
    "project_to_sink",
]

DEFAULT_USER_AGENT = f"tokedex/{__version__}"
USER_AGENT = DEFAULT_USER_AGENT


@dataclass(frozen=True)
class CallAttempt:
    """One selected/prepared attempt shared by buffered and streaming execution."""

    router: TokedexRouter
    route: Route
    ctx: HookCtx
    prepared: ChatRequest
    request_id: str
    tags: Sequence[str] | None
    route_index: int
    number: int
    started_iso: str
    started_ms: float

    def lifecycle(self, *, attempt: int | None = None) -> dict[str, Any]:
        return lifecycle_base(
            route=self.route,
            route_index=self.route_index,
            attempt=self.number if attempt is None else attempt,
            request_id=self.request_id,
            tags=self.tags,
        )

    async def cache(self) -> ChatResponse | None:
        return await first_non_none(
            self.router.hooks.on_cache_lookup,
            lambda hook: hook(self.prepared, self.ctx),
        )

    async def start(self) -> None:
        await emit_request_start(
            self.router,
            request_id=self.request_id,
            route=self.route,
            prepared=self.prepared,
            started_iso=self.started_iso,
        )

    async def complete(self, response: ChatResponse, duration_ms: float) -> ChatResponse:
        final = await run_hook_chain(self.router.hooks.on_completion, response, self.ctx)
        await emit_lifecycle(
            self.router,
            obs.CompletionEvent(**self.lifecycle(), response=final, duration_ms=duration_ms),
            route=self.route,
            request_model=self.prepared.model,
        )
        return final

    async def record_failure(
        self,
        error: RouterErrorData,
        duration_ms: float,
        attempts: list[AttemptData],
    ) -> None:
        attempts.append(
            AttemptData(
                route=AttemptRoute(provider=self.route.provider.name, model=self.prepared.model),
                error=error,
                duration_ms=duration_ms,
                started_at=self.started_iso,
            )
        )
        await emit_lifecycle(
            self.router,
            obs.ErrorEvent(**self.lifecycle(), error=error, duration_ms=duration_ms),
            route=self.route,
            request_model=self.prepared.model,
        )


async def prepare_attempt(
    router: TokedexRouter,
    request: ChatRequest,
    *,
    route_index: int,
    number: int,
    request_id: str,
    cancel: CancelToken,
    tags: Sequence[str] | None,
) -> CallAttempt:
    """Select once, overlay the route model, then run pre-submit hooks once."""
    strategy_route = router.routes[route_index]
    selection_ctx = ctx_for(
        route=strategy_route,
        attempt=number,
        cancel=cancel,
        request_id=request_id,
        tags=tags,
    )
    picked = await first_non_none(
        router.hooks.on_route_select,
        lambda hook: hook(router.routes, request, selection_ctx),
    )
    route = picked if picked is not None else strategy_route
    ctx = ctx_for(route=route, attempt=number, cancel=cancel, request_id=request_id, tags=tags)
    fanout_observers(
        router.observers,
        obs.RouteSelectEvent(
            **lifecycle_base(
                route=route,
                route_index=route_index,
                attempt=number,
                request_id=request_id,
                tags=tags,
            ),
            route=route,
        ),
    )
    started_iso, started_ms = now_started()
    prepared = await run_hook_chain(
        router.hooks.on_pre_submit,
        request.model_copy(update={"model": route.model}),
        ctx,
    )
    current = CallAttempt(
        router,
        route,
        ctx,
        prepared,
        request_id,
        tags,
        route_index,
        number,
        started_iso,
        started_ms,
    )
    fanout_observers(
        router.observers,
        obs.PreSubmitEvent(**current.lifecycle(), request=prepared),
    )
    return current


def raise_route_failure(
    attempts: list[AttemptData],
    distinct_routes: int,
    *,
    streaming: bool = False,
) -> NoReturn:
    """Keep the final error shape based on routes actually attempted."""
    if not attempts:
        runner = "run_stream_call" if streaming else "run_call"
        raise ConfigurationError(
            ConfigurationErrorData(
                subkind="Other",
                message=f"{runner}: exhausted route loop without recording any attempts",
            )
        )
    last_error = attempts[-1].error
    if distinct_routes > 1:
        action = " failed to open a stream" if streaming else " failed"
        raise AllRoutesFailedError(
            AllRoutesFailedErrorData(
                attempts=attempts,
                message=(
                    f"All {distinct_routes} routes{action}; "
                    f"last error: {describe_error(last_error)}"
                ),
            )
        )
    raise materialize_router_error(last_error)


def admitted_error(error: Exception, decision: FidelityDecision | None) -> Exception:
    """Only the executing provider boundary may attach an admission decision."""
    if not isinstance(error, RouterError):
        return error

    def annotate(data: RouterErrorData) -> RouterErrorData:
        if isinstance(data, AllRoutesFailedErrorData) and decision is None:
            return data.model_copy(
                update={
                    "attempts": [
                        attempt.model_copy(update={"error": annotate(attempt.error)})
                        for attempt in data.attempts
                    ]
                }
            )
        if not isinstance(data, ProviderErrorData | NetworkErrorData):
            return data
        value = data.model_dump(by_alias=True, exclude_unset=True)
        value.pop("admittedFidelity", None)
        if decision is not None and not (
            isinstance(data, NetworkErrorData) and data.subkind == "Abort"
        ):
            value["admittedFidelity"] = copy.deepcopy(
                decision.model_dump(by_alias=True, exclude_unset=True)
            )
        return type(data).model_validate(value)

    return materialize_router_error(annotate(error.data))


# ── time helpers (ms-precision ISO + epoch-ms, from one clock) ──────────────
def iso_now() -> str:
    """Current UTC instant as a millisecond-precision ISO-8601 string ending in
    `Z` (JS `Date.toISOString()` shape)."""
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def epoch_ms() -> float:
    """Current wall-clock as epoch milliseconds (the `Date.now()` analog)."""
    return datetime.now(UTC).timestamp() * 1000


def now_started() -> tuple[str, float]:
    """`(iso, epoch_ms)` from a SINGLE instant — the per-attempt start marker
    (the TS `startedAt.toISOString()` + `startedAt.getTime()` pair)."""
    dt = datetime.now(UTC)
    iso = dt.isoformat(timespec="milliseconds").replace("+00:00", "Z")
    return iso, dt.timestamp() * 1000


def generate_request_id() -> str:
    """Mint a request id (`req_<uuid4>`; the `req_${crypto.randomUUID()}` analog)."""
    return f"req_{uuid4()}"


# ── ctx + lifecycle base construction ───────────────────────────────────────
def ctx_for(
    *,
    route: Route,
    attempt: int,
    cancel: CancelToken,
    request_id: str,
    tags: Sequence[str] | None,
) -> HookCtx:
    """Build the per-call `HookCtx` threaded to hooks (port of `ctxFor`). `cancel`
    is the TS `signal`; `route_tags`/`tags` ride along (`None` when absent)."""
    return HookCtx(
        provider=route.provider,
        cancel=cancel,
        attempt=attempt,
        route=route,
        request_id=request_id,
        route_tags=route.tags,
        tags=tags,
    )


def lifecycle_base(
    *,
    route: Route,
    attempt: int,
    request_id: str,
    tags: Sequence[str] | None,
    route_index: int,
) -> dict[str, Any]:
    """The pre-flattened base fields present on every `LifecycleEvent` (port of
    `lifecycleBase`). Returned as a `dict` so each event constructor can splat it
    and add its own discriminated fields. `at` is stamped fresh per call (each
    event carries its own ms-precision timestamp, as TS does)."""
    return {
        "provider_name": route.provider.name,
        "model": route.model,
        "attempt": attempt,
        "route_index": route_index,
        "request_id": request_id,
        "at": iso_now(),
        "route_tags": route.tags,
        "tags": tags,
    }


def describe_error(err: RouterErrorData) -> str:
    """Short human label for an error (`subkind` for Provider, else `kind`)."""
    if err.kind == "Provider":
        return err.subkind
    return err.kind


# ── error classification (port of errorToData) ──────────────────────────────
def error_to_data(e: BaseException, route: Route) -> RouterErrorData:
    """Classify a caught exception into `RouterErrorData` (port of `errorToData`).

    * A `RouterError` carries its own `.data` (the provider already classified).
    * `httpx2.TimeoutException` → `Network{Timeout}`.
    * `httpx2.ConnectError` → `Network{ConnectionRefused}` (or `DnsFailure` when
      the message names a resolution failure).
    * Anything else — an untyped provider throw — is a provider-author bug:
      `Configuration{ProviderAuthorBug}`, which is NON-retryable so user code
      fast-fails (exactly as TS).
    """
    if isinstance(e, RouterError):
        return e.data
    message = str(e)
    if isinstance(e, httpx2.TimeoutException):
        return NetworkErrorData(
            subkind="Timeout",
            provider=route.provider.name,
            model=route.model,
            message=message or "request timed out",
            cause=e,
        )
    if isinstance(e, httpx2.ConnectError):
        lowered = message.lower()
        is_dns = any(
            marker in lowered
            for marker in (
                "name or service not known",
                "nodename nor servname",
                "temporary failure in name resolution",
                "getaddrinfo",
            )
        )
        return NetworkErrorData(
            subkind="DnsFailure" if is_dns else "ConnectionRefused",
            provider=route.provider.name,
            model=route.model,
            message=message or "connection failed",
            cause=e,
        )
    return ConfigurationErrorData(
        subkind="ProviderAuthorBug",
        message=(
            f'Provider "{route.provider.name}" threw an untyped error: {message}. '
            "Providers should throw RouterError or a subclass."
        ),
        cause=e,
    )


# ── sink projection (port of projectToSink) ─────────────────────────────────
SinkInvoke = Callable[[Sink], "Awaitable[None] | None"]


def project_to_sink(
    event: LifecycleEvent,
    *,
    route: Route,
    request_model: str,
) -> SinkInvoke | None:
    """Project a full observer `LifecycleEvent` to its privacy-bounded sink call
    (port of `projectToSink`). Returns `None` for the observer-only stages
    (route-select / pre-submit / stream-start / chunk / stream-end). `request_model`
    is the post-`on_pre_submit` model the provider actually saw (the observer
    event's `model` is the route overlay, which a model-mutating hook can
    diverge from); `route` is the full `Route` the retry sink event needs."""
    if isinstance(event, obs.CompletionEvent):
        response = event.response

        def invoke_completion(sink: Sink) -> Awaitable[None] | None:
            fn = getattr(sink, "on_response", None)
            if fn is None:
                return None
            return fn(
                sk.ResponseEvent(
                    request_id=event.request_id,
                    provider=event.provider_name,
                    model=response.model,
                    duration_ms=event.duration_ms,
                    usage=response.usage,
                    finish_reason=response.finish_reason,
                )
            )

        return invoke_completion

    if isinstance(event, obs.CacheLookupEvent):
        cached = event.response

        def invoke_cache(sink: Sink) -> Awaitable[None] | None:
            fn = getattr(sink, "on_response", None)
            if fn is None:
                return None
            # Cache hit: no provider round-trip → durationMs:0.
            return fn(
                sk.ResponseEvent(
                    request_id=event.request_id,
                    provider=event.provider_name,
                    model=cached.model,
                    duration_ms=0,
                    usage=cached.usage,
                    finish_reason=cached.finish_reason,
                )
            )

        return invoke_cache

    if isinstance(event, obs.ErrorEvent):

        def invoke_error(sink: Sink) -> Awaitable[None] | None:
            fn = getattr(sink, "on_error", None)
            if fn is None:
                return None
            return fn(
                sk.ErrorEvent(
                    request_id=event.request_id,
                    provider=event.provider_name,
                    model=request_model,
                    data=event.error,
                )
            )

        return invoke_error

    if isinstance(event, obs.RetryAttemptEvent):

        def invoke_retry(sink: Sink) -> Awaitable[None] | None:
            fn = getattr(sink, "on_retry_attempt", None)
            if fn is None:
                return None
            return fn(
                sk.RetryAttemptSinkEvent(
                    request_id=event.request_id,
                    route=route,
                    attempt=event.attempt,
                    error=event.error,
                    backoff_ms=event.backoff_ms,
                )
            )

        return invoke_retry

    return None


async def emit_lifecycle(
    router: TokedexRouter,
    event: LifecycleEvent,
    *,
    route: Route,
    request_model: str,
) -> None:
    """Single lifecycle emit point (port of `emitLifecycle`). Fans the full event
    out to observers FIRST (pure observation before any sink emission — the
    documented "observe before sink" ordering), then derives + invokes the
    matching sink call. Both sides swallow third-party errors."""
    fanout_observers(router.observers, event)
    invoke = project_to_sink(event, route=route, request_model=request_model)
    if invoke is not None:
        await safe_sink_invoke(router.sinks, invoke)


async def emit_request_start(
    router: TokedexRouter,
    *,
    request_id: str,
    route: Route,
    prepared: ChatRequest,
    started_iso: str,
) -> None:
    """Fire the `on_request_start` sink event (no observer counterpart — there is
    no request-start lifecycle stage). The summary is the privacy-bounded shape,
    never the prompt content."""
    summary = summarize_request(prepared)

    def invoke(sink: Sink) -> Awaitable[None] | None:
        fn = getattr(sink, "on_request_start", None)
        if fn is None:
            return None
        return fn(
            sk.RequestStartEvent(
                request_id=request_id,
                provider=route.provider.name,
                model=prepared.model,
                started_at=started_iso,
                request_summary=summary,
                route_tags=route.tags,
            )
        )

    await safe_sink_invoke(router.sinks, invoke)


# ── cancel-token-racing backoff sleep ───────────────────────────────────────
class BackoffAborted(Exception):
    """Internal sentinel: the cancel token aborted during a retry backoff sleep.

    `run_call` catches this and converts it into a typed `Network{Abort}` rather
    than letting a raw signal escape the runner (the TS `defaultSleep`
    reject-on-abort path). Distinct from `asyncio.CancelledError`, which is hard
    task cancellation and is never swallowed."""


async def default_sleep(ms: float, cancel: CancelToken) -> None:
    """Sleep `ms` milliseconds, but resolve early — by raising `BackoffAborted` —
    if the cancel token aborts first (port of `defaultSleep`). A `<= 0` duration
    is a no-op (still abort-checked up front)."""
    if cancel.aborted:
        raise BackoffAborted
    if ms <= 0:
        return
    wait_task: asyncio.Task[None] = asyncio.ensure_future(cancel.wait())
    sleep_task: asyncio.Task[None] = asyncio.ensure_future(asyncio.sleep(ms / 1000))
    try:
        done, _pending = await asyncio.wait(
            {wait_task, sleep_task}, return_when=asyncio.FIRST_COMPLETED
        )
    finally:
        for task in (wait_task, sleep_task):
            if not task.done():
                task.cancel()
    # Drain the cancelled task quietly so it doesn't surface a pending-task warning.
    await asyncio.gather(wait_task, sleep_task, return_exceptions=True)
    if wait_task in done:
        raise BackoffAborted
