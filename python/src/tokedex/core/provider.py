"""Provider protocol + RequestContext + CancelToken + define_provider.

Port of `provider.ts` + the runtime half of `internal/validate-provider.ts`.

TS links a declared capability to its required strategy method *at the type
level* (`RequirementsFor<Caps>`). Python's structural Protocols can't express
"this method is required *iff* this string is in the capability set", so — like
the Rust port — the invariant moves to a **runtime backstop**:

* `Provider` is a `typing.Protocol` declaring only the always-present surface
  (`name`, `capabilities`, `chat`). Method-bearing capabilities map to OPTIONAL
  methods discovered at runtime via `getattr` (mirroring TS `provider.stream ===
  undefined`); they are deliberately NOT on the Protocol.
* `validate_provider_capabilities(provider)` is the direct port of
  `validateProviderCapabilities`: it walks the declared caps against the
  `METHOD_CHECKS` table and raises `ConfigurationError(InvalidConfig)` on a
  declared-but-missing method.
* `define_provider(...)` is the `defineProvider` analog: it runs that backstop
  **eagerly at construction** so authoring bugs fail fast (at runtime, the
  closest Python gets to TS's compile-time linkage). It also validates a supplied
  `profile`, which TS checks at runtime in `defineProvider` as well.

`CancelToken` is the `AbortSignal` analog — a thread-safe signal with
`aborted` / `abort()` / `wait()`. It gives the runner a swallow-able abort signal
distinct from hard `asyncio.CancelledError` (which always propagates).
"""

from __future__ import annotations

import asyncio
import inspect
import threading
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Protocol, cast, runtime_checkable

from tokedex.core.capabilities import METHOD_CHECKS, ProviderCapability
from tokedex.core.errors import ConfigurationError, ConfigurationErrorData
from tokedex.core.ir import (
    CanonicalResponseRequest,
    FidelityDecision,
    FidelityPolicy,
    ModelInvocationResult,
    ModelStreamEvent,
    SensitiveValueResolver,
    validate_provider_profile,
)
from tokedex.core.types import (
    ChatDelta,
    ChatRequest,
    ChatResponse,
    Message,
    ReasoningEffort,
)

if TYPE_CHECKING:
    from collections.abc import AsyncIterator

    from tokedex.core.errors import RouterErrorData

__all__ = [
    "FidelityAdmissionVeto",
    "CancelToken",
    "Provider",
    "RequestContext",
    "aclose_provider",
    "define_provider",
    "validate_provider_capabilities",
]


class FidelityAdmissionVeto(Exception):
    """Wraps an exception raised by the caller's fidelity admission callback, or by validating the
    decision it returned; `vetoed` holds that exception, which the runners re-raise in place of
    this wrapper.
    """

    def __init__(self, vetoed: Any):
        self.vetoed = vetoed
        super().__init__("the caller refused the fidelity decision")


# ── CancelToken — the AbortSignal analog ────────────────────────────────────
class CancelToken:
    """A thread-safe cancellation signal: `aborted` / `abort()` / `wait()`.

    The runner converts an abort-during-backoff into a typed `Network{Abort}`
    rather than letting it propagate, so a clean, swallow-able signal — distinct
    from a hard `asyncio.CancelledError` — is needed. This is that signal.
    """

    __slots__ = ("_aborted", "_lock", "_waiters")

    def __init__(self) -> None:
        self._aborted = False
        self._lock = threading.Lock()
        self._waiters: dict[asyncio.Future[None], asyncio.AbstractEventLoop] = {}

    @property
    def aborted(self) -> bool:
        """True once `abort()` has been called."""
        with self._lock:
            return self._aborted

    def abort(self) -> None:
        """Signal cancellation from any thread. Idempotent."""
        with self._lock:
            if self._aborted:
                return
            self._aborted = True
            waiters = tuple(self._waiters.items())
        try:
            current_loop = asyncio.get_running_loop()
        except RuntimeError:
            current_loop = None
        for future, loop in waiters:
            if loop is current_loop:
                self._wake(future)
                continue
            try:
                loop.call_soon_threadsafe(self._wake, future)
            except RuntimeError:
                # A loop that has already shut down cannot have an active waiter.
                pass

    @staticmethod
    def _wake(future: asyncio.Future[None]) -> None:
        if not future.done():
            future.set_result(None)

    async def wait(self) -> None:
        """Resolve as soon as the token is aborted (immediately if already)."""
        loop = asyncio.get_running_loop()
        with self._lock:
            if self._aborted:
                return
            future: asyncio.Future[None] = loop.create_future()
            self._waiters[future] = loop
        try:
            await future
        finally:
            with self._lock:
                self._waiters.pop(future, None)


# ── RequestContext — the per-call ctx the runner threads to a provider ──────
@dataclass(frozen=True)
class RequestContext:
    """`{ cancel, timeout_ms }` — matching the TS `{ signal, timeoutMs }`.

    The injected HTTP client lives on the PROVIDER, not on the per-call context,
    in all three languages. TypeScript used to declare a per-request `fetch`
    here; no provider ever read it, so injecting there silently fell through to
    live network egress, so it was removed. Python and Rust never had it —
    this docstring's earlier "minus `fetch`" note described a divergence that no
    longer exists."""

    cancel: CancelToken
    timeout_ms: int | None = None
    secrets: SensitiveValueResolver | None = None
    capture_raw: Callable[[Any], None] | None = None
    capture_raw_event: Callable[[Any], None] | None = None
    fidelity: FidelityDecision | FidelityPolicy | None = None
    admit_fidelity: Callable[[FidelityDecision], Any] | None = None
    prompt_cache_placement: str | None = None
    prompt_cache_scope: str | None = None
    native_request_preservation_permit: object | None = None


# ── method-signature aliases (the optional, capability-gated strategy methods) ─
ChatFn = Callable[[ChatRequest, RequestContext], Awaitable[ChatResponse]]
StreamFn = Callable[[ChatRequest, RequestContext], "AsyncIterator[ChatDelta]"]
ApplyCacheBreakpointsFn = Callable[[ChatRequest], ChatRequest]
RecoverFromContextOverflowFn = Callable[
    ["RouterErrorData", ChatRequest], Awaitable[ChatRequest | None]
]
EstimateInputTokensFn = Callable[[list[Message]], int]
PatchEmptyContentFn = Callable[[list[Message]], list[Message]]
MapReasoningEffortFn = Callable[[ReasoningEffort], Any]
CloseFn = Callable[[], Awaitable[None]]
RespondFn = Callable[[CanonicalResponseRequest, RequestContext], Awaitable[ModelInvocationResult]]
ResponseStreamFn = Callable[
    [CanonicalResponseRequest, RequestContext], "AsyncIterator[ModelStreamEvent]"
]


# ── Provider protocol (structural — third-party providers subclass nothing) ──
@runtime_checkable
class Provider(Protocol):
    """The always-present provider surface. Method-bearing capabilities are
    OPTIONAL and discovered via `getattr` — they are intentionally absent here
    (Python Protocols express required surface only):

        async def stream(self, req, ctx) -> AsyncIterator[ChatDelta]
        def apply_cache_breakpoints(self, req) -> ChatRequest
        async def recover_from_context_overflow(self, err, req) -> ChatRequest | None
        def estimate_input_tokens(self, messages) -> int
        def patch_empty_content(self, messages) -> list[Message]
        def map_reasoning_effort(self, effort) -> Any
        async def close(self) -> None
    """

    name: str
    capabilities: frozenset[ProviderCapability]

    async def chat(self, req: ChatRequest, ctx: RequestContext) -> ChatResponse:
        """Run a unary chat request against this provider and return the complete response."""
        ...


async def aclose_provider(provider: Provider) -> None:
    """Release resources owned by ``provider`` when it exposes ``close``.

    Third-party providers are not required to own resources, so an absent or
    non-callable ``close`` attribute is a no-op. Cleanup errors propagate to the
    caller instead of being hidden.
    """
    close = getattr(provider, "close", None)
    if not callable(close):
        return
    result = cast("Callable[[], object]", close)()
    if inspect.isawaitable(result):
        await result


# ── the runtime backstop (port of validate-provider.ts) ─────────────────────
def validate_provider_capabilities(provider: Provider) -> None:
    """Raise `ConfigurationError(InvalidConfig)` if a declared capability is
    missing its required method.

    Iterates the provider's declared caps against `METHOD_CHECKS`; a
    declarative-only cap (`.get(cap)` miss) is skipped, mirroring the TS
    `Partial<Record<…>>` table. A method counts as present iff
    `callable(getattr(provider, method, None))` (the `typeof === 'function'`
    analog).
    """
    for cap in provider.capabilities:
        method = METHOD_CHECKS.get(cap)
        if method is None:
            continue
        if not callable(getattr(provider, method, None)):
            raise ConfigurationError(
                ConfigurationErrorData(
                    subkind="InvalidConfig",
                    message=(
                        f'Provider "{provider.name}" declares capability "{cap}" '
                        f'but is missing method "{method}"'
                    ),
                )
            )


# ── define_provider — the defineProvider analog (eager backstop) ────────────
class _DefinedProvider:
    """Concrete provider built by `define_provider`. Optional strategy methods
    are set as instance attributes ONLY when supplied, so an absent method reads
    back as `getattr(p, "stream", None) is None` — the faithful `provider.stream
    === undefined` analog. An instance-attribute callable is NOT descriptor-bound,
    so `provider.stream(req, ctx)` calls the supplied function verbatim (no spare
    `self`); `chat` is a real method that delegates to the supplied callable so it
    satisfies the `Provider` protocol structurally."""

    # Declared for the type checker; set dynamically (when supplied) via setattr.
    stream: StreamFn
    apply_cache_breakpoints: ApplyCacheBreakpointsFn
    recover_from_context_overflow: RecoverFromContextOverflowFn
    estimate_input_tokens: EstimateInputTokensFn
    patch_empty_content: PatchEmptyContentFn
    map_reasoning_effort: MapReasoningEffortFn
    close: CloseFn
    invoke: RespondFn
    stream_events: ResponseStreamFn
    analyze_request: Callable[[CanonicalResponseRequest, FidelityPolicy], Any]
    with_defaults: Callable[[CanonicalResponseRequest], CanonicalResponseRequest]
    count_input_tokens: Callable[[CanonicalResponseRequest, RequestContext], Awaitable[int]]

    def __init__(
        self,
        *,
        name: str,
        capabilities: frozenset[ProviderCapability],
        chat: ChatFn,
        optional: dict[str, object],
    ) -> None:
        self.name = name
        self.capabilities = capabilities
        self._chat = chat
        for attr, fn in optional.items():
            setattr(self, attr, fn)

    async def chat(self, req: ChatRequest, ctx: RequestContext) -> ChatResponse:
        return await self._chat(req, ctx)


def define_provider(
    *,
    name: str,
    capabilities: Iterable[ProviderCapability],
    chat: ChatFn,
    stream: StreamFn | None = None,
    apply_cache_breakpoints: ApplyCacheBreakpointsFn | None = None,
    recover_from_context_overflow: RecoverFromContextOverflowFn | None = None,
    estimate_input_tokens: EstimateInputTokensFn | None = None,
    patch_empty_content: PatchEmptyContentFn | None = None,
    map_reasoning_effort: MapReasoningEffortFn | None = None,
    close: CloseFn | None = None,
    invoke: RespondFn | None = None,
    stream_events: ResponseStreamFn | None = None,
    count_input_tokens: Callable[[CanonicalResponseRequest, RequestContext], Awaitable[int]]
    | None = None,
    profile: dict[str, Any] | None = None,
    analyze_request: Callable[[CanonicalResponseRequest, FidelityPolicy], Any] | None = None,
    with_defaults: Callable[[CanonicalResponseRequest], CanonicalResponseRequest] | None = None,
) -> Provider:
    """Build a provider, running the capability backstop EAGERLY.

    Mirrors `defineProvider`: every declared capability must have its method
    supplied here, else `ConfigurationError(InvalidConfig)` is raised at
    construction — recovering the TS "fail at authoring time" ergonomics (at
    runtime, the closest Python gets without a conditional-intersection type).
    A supplied `profile` is checked here too: `validate_provider_profile` raises
    `TypeError` for a bad one, as `defineProvider` does.
    """
    if profile is not None:
        validate_provider_profile(profile)
    optional: dict[str, object] = {
        "stream": stream,
        "apply_cache_breakpoints": apply_cache_breakpoints,
        "recover_from_context_overflow": recover_from_context_overflow,
        "estimate_input_tokens": estimate_input_tokens,
        "patch_empty_content": patch_empty_content,
        "map_reasoning_effort": map_reasoning_effort,
        "close": close,
        "invoke": invoke,
        "stream_events": stream_events,
        "count_input_tokens": count_input_tokens,
        "profile": profile,
        "analyze_request": analyze_request,
        "with_defaults": with_defaults,
    }
    provider = _DefinedProvider(
        name=name,
        capabilities=frozenset(capabilities),
        chat=chat,
        optional={attr: fn for attr, fn in optional.items() if fn is not None},
    )
    validate_provider_capabilities(provider)
    return provider
