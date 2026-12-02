"""Chat runner (port of internal/run-call.ts).

Walks routes in order (the built-in Failover strategy). Retries happen WITHIN a
route on retryable errors and consume the per-call attempt budget
(`policy.max_attempts`, total across the call). A non-retryable error advances to
the next route WITHOUT consuming the budget.

Throw shape:
* single route + non-retryable error → the typed error (e.g. `AuthenticationError`).
* single route + retryable budget exhaustion → that route's last typed error.
* multiple routes, all exhausted via non-retryable → `AllRoutesFailedError` (`attempts[]`).
* multiple routes but only the first ever tried (retryable budget exhausted before
  failover could fire) → that route's typed error (no failover to summarize).

CRITICAL INVARIANT — **seed each next iteration from `initial_request`, NOT the
prepared request**: re-running `on_pre_submit` on its own prior output would let
a mutating hook (e.g. one prepending a system message) fire N times across N
retries/failovers. `on_pre_submit` must run exactly once per route iteration.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from tokedex.core import observers as obs
from tokedex.core._internal.runner_shared import (
    BackoffAborted,
    default_sleep,
    emit_lifecycle,
    epoch_ms,
    error_to_data,
    generate_request_id,
    prepare_attempt,
    raise_route_failure,
)
from tokedex.core.errors import (
    AttemptData,
    ConfigurationErrorData,
    NetworkErrorData,
    RouterErrorData,
    materialize_router_error,
)
from tokedex.core.hooks import (
    RespondDecision,
    RetryAttemptEvent,
    first_non_none,
)
from tokedex.core.provider import CancelToken, FidelityAdmissionVeto, RequestContext
from tokedex.core.retry import backoff_for_attempt, is_retryable, is_terminal_failure
from tokedex.core.sinks import sink_warn

if TYPE_CHECKING:
    from tokedex.core.chat import ChatCallOptions
    from tokedex.core.router import TokedexRouter
    from tokedex.core.types import ChatRequest, ChatResponse


async def run_call(
    router: TokedexRouter,
    initial_request: ChatRequest,
    opts: ChatCallOptions,
) -> ChatResponse:
    """Run a chat call through the route loop (port of `runCall`)."""
    request_id = (
        opts.request_id_override if opts.request_id_override is not None else generate_request_id()
    )
    cancel = opts.cancel if opts.cancel is not None else CancelToken()
    sleep = opts.sleep if opts.sleep is not None else default_sleep

    # `create_router` enforces routes.length > 0; the loop is safe to enter.
    policy = router.retries
    attempts: list[AttemptData] = []
    request = initial_request
    attempt_number = 0
    route_index = 0
    # Distinct routes actually attempted — chooses AllRoutesFailed (>1) vs typed
    # error (==1) at the natural loop exit.
    distinct_routes_attempted = 0
    last_attempted_route_index = -1

    while route_index < len(router.routes):
        if route_index != last_attempted_route_index:
            distinct_routes_attempted += 1
            last_attempted_route_index = route_index
        current = await prepare_attempt(
            router,
            request,
            route_index=route_index,
            number=attempt_number,
            request_id=request_id,
            cancel=cancel,
            tags=opts.tags,
        )
        route, ctx, prepared = current.route, current.ctx, current.prepared
        started_ms = current.started_ms
        cached = await current.cache()
        if cached is not None:
            await emit_lifecycle(
                router,
                obs.CacheLookupEvent(
                    **current.lifecycle(attempt=attempt_number),
                    response=cached,
                ),
                route=route,
                request_model=prepared.model,
            )
            return cached

        await current.start()

        # ── provider call ───────────────────────────────────────────────────
        response: ChatResponse | None = None
        error_data: RouterErrorData | None = None
        try:
            response = await route.provider.chat(
                prepared,
                RequestContext(
                    cancel=cancel,
                    fidelity=opts.fidelity,
                    admit_fidelity=opts.admit_fidelity,
                    prompt_cache_scope=opts.prompt_cache_scope,
                ),
            )
        except FidelityAdmissionVeto as exc:
            if isinstance(exc.vetoed, BaseException):
                raise exc.vetoed
            raise
        except Exception as exc:  # noqa: BLE001 — classify any provider throw
            error_data = error_to_data(exc, route)

        duration_ms = epoch_ms() - started_ms

        # ── happy path: on_completion, emit response sink, return ───────────
        if response is not None:
            return await current.complete(response, duration_ms)

        # ── error path ──────────────────────────────────────────────────────
        err: RouterErrorData = (
            error_data
            if error_data is not None
            else ConfigurationErrorData(
                subkind="ProviderAuthorBug",
                message="Provider returned no response and no error — bug in provider client",
            )
        )

        await current.record_failure(err, duration_ms, attempts)

        if is_terminal_failure(err):
            raise materialize_router_error(err)

        # ── on_error hooks decide retry / respond / propagate ───────────────
        decision = await first_non_none(
            router.hooks.on_error,
            lambda hook, err=err, prepared=prepared, ctx=ctx: hook(err, prepared, ctx),
        )
        if decision is not None:
            if isinstance(decision, RespondDecision):
                # Skip on_completion — the hook owns the response (matches cache).
                return decision.response
            # RetryDecision — hook-driven same-route retry, consumes budget. Fall
            # back to initial_request (not prepared) when the hook supplies none
            # — same seed-from-initial reasoning as the failover branch below.
            request = decision.request if decision.request is not None else initial_request
            attempt_number += 1
            if attempt_number >= policy.max_attempts:
                raise materialize_router_error(err)
            continue

        # No hook intervention — classify and act.
        if is_retryable(err):
            if attempt_number + 1 >= policy.max_attempts:
                # Budget exhausted on this route — single-route throw, no failover.
                raise materialize_router_error(err)
            backoff_ms = backoff_for_attempt(policy, attempt_number, err)
            attempt_number += 1
            for retry_hook in router.hooks.on_retry_attempt:
                try:
                    retry_hook(
                        RetryAttemptEvent(
                            request_id=request_id,
                            route=route,
                            attempt=attempt_number,
                            error=err,
                            backoff_ms=backoff_ms,
                        ),
                        ctx,
                    )
                except Exception as hook_exc:  # noqa: BLE001 — observation only
                    sink_warn("[tokedex] onRetryAttempt hook threw — suppressed:", hook_exc)
            # ── lifecycle: retry-attempt (post-decision; same data as sink) ──
            await emit_lifecycle(
                router,
                obs.RetryAttemptEvent(
                    **current.lifecycle(attempt=attempt_number),
                    error=err,
                    backoff_ms=backoff_ms,
                ),
                route=route,
                request_model=prepared.model,
            )
            # Wrap the backoff sleep so a cancel-token abort surfaces as a typed
            # Network{Abort} rather than a raw sentinel escaping the runner.
            try:
                await sleep(backoff_ms, cancel)
            except BackoffAborted as abort_exc:
                raise materialize_router_error(
                    NetworkErrorData(
                        subkind="Abort",
                        provider=route.provider.name,
                        model=prepared.model,
                        message="aborted during retry backoff",
                        cause=abort_exc,
                    )
                ) from abort_exc
            # Seed the next iteration from initial_request (see module docstring).
            request = initial_request
            continue  # same route

        # Non-retryable: failover to the next route. Budget is NOT consumed.
        # Seed from initial_request (see module docstring).
        route_index += 1
        request = initial_request

    # Loop exited naturally — every configured route failed non-retryably.
    raise_route_failure(attempts, distinct_routes_attempted)
