"""Canonical caller-routed execution over the same provider strategies as the SDK."""

from __future__ import annotations

import asyncio
import inspect
import json
import math
import secrets
import time
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from functools import partial
from typing import Any, TypeVar, cast

from tokedex.core._internal.json import is_array, is_object
from tokedex.core._internal.reported_failure import failed_without_answer, reported_failure
from tokedex.core._internal.runner_shared import admitted_error, error_to_data, lifecycle_base
from tokedex.core._ir_stream import ModelInvocationAccumulator
from tokedex.core._response_state import (
    ResponseContinuationAttempt,
    ResponseContinuationOptions,
    ResponseContinuationSession,
    ResponseRouteSelectionPolicy,
    ResponseScope,
)
from tokedex.core.errors import (
    ConfigurationError,
    ConfigurationErrorData,
    NetworkErrorData,
    ProviderErrorData,
    RouterError,
    ServerError,
)
from tokedex.core.ir import (
    CanonicalResponseRequest,
    CanonicalStreamEvent,
    CanonicalValidationError,
    FidelityDecision,
    FidelityError,
    FidelityIssue,
    FidelityPolicy,
    ModelInvocationResult,
    ModelStreamEvent,
    SensitiveValueResolver,
    assert_model_invocation_result,
    request_dict,
)
from tokedex.core.observers import (
    CanonicalLifecycleEvent,
    LifecycleObserver,
    LifecycleStage,
    fanout_observers,
)
from tokedex.core.provider import CancelToken, RequestContext, RespondFn, ResponseStreamFn
from tokedex.core.retry import backoff_for_attempt, is_retryable, is_terminal_failure
from tokedex.core.router import Route, TokedexRouter


@dataclass(frozen=True)
class ResponseCallOptions:
    """Per-call options for the Responses functions: cancel token, fidelity policy and admission
    callback, secret resolver, failover predicate, continuation and route policy, and raw-capture
    callbacks.
    """

    cancel: CancelToken | None = None
    fidelity: FidelityPolicy | None = None
    secrets: SensitiveValueResolver | None = None
    admit_fidelity: Callable[[FidelityDecision], Any] | None = None
    failover: Callable[[Any], bool] | None = None
    prepare_candidate_request: (
        Callable[[CanonicalResponseRequest, Route], CanonicalResponseRequest] | None
    ) = None
    capture_raw: Callable[[Any], None] | None = None
    capture_raw_event: Callable[[Any], None] | None = None
    on_deployment_selected: Callable[[dict[str, Any]], Any] | None = None
    sleep: Callable[[float, CancelToken], Any] | None = None
    continuation: ResponseContinuationOptions | None = None
    continuation_session: ResponseContinuationSession | None = None
    route_policy: ResponseRouteSelectionPolicy | None = None
    commits_public_output: Callable[[ModelStreamEvent, dict[str, Any]], bool] | None = None
    # Classifies a failure a provider reports in its stream, from the error its
    # dialect decoded; otherwise a server error.
    classify_stream_failure: Callable[[dict[str, Any]], dict[str, Any] | None] | None = None
    # Raises a response the provider itself marks as failed as the provider's failure, so the
    # call retries or moves on while nothing has reached the caller. A buffered one that still
    # holds an answer and names no error stays a result. By default every failed response does,
    # for a caller whose API has failed responses of its own.
    failed_response_is_failure: bool = False
    raw_event_budget_bytes: int = 1024 * 1024
    on_raw_events_truncated: Callable[[], None] | None = None
    tags: Sequence[str] | None = None
    request_id_override: str | None = None
    observers: Sequence[LifecycleObserver] = ()
    prompt_cache_placement: str | None = None
    prompt_cache_scope: str | None = None


ResponseStreamOptions = ResponseCallOptions
_LocalValue = TypeVar("_LocalValue")


async def _local_request(
    run: Callable[[], _LocalValue | Awaitable[_LocalValue]],
) -> _LocalValue:
    try:
        value = run()
        return (
            cast(_LocalValue, await value)
            if inspect.isawaitable(value)
            else cast(_LocalValue, value)
        )
    except Exception as error:
        raise admitted_error(error, None) from None


def _observe(
    router: TokedexRouter,
    selected: Route,
    stage: LifecycleStage,
    request_id: str,
    *,
    options: ResponseCallOptions,
    attempt: int = 0,
    **payload: Any,
) -> None:
    fanout_observers(
        [*router.observers, *options.observers],
        CanonicalLifecycleEvent(
            **lifecycle_base(
                route=selected,
                attempt=attempt,
                request_id=request_id,
                tags=options.tags,
                route_index=router.routes.index(selected),
            ),
            stage=stage,
            **payload,
        ),
    )


async def _deployment_selected(
    router: TokedexRouter, route: Route, options: ResponseCallOptions
) -> None:
    if options.on_deployment_selected is None:
        return
    profile = getattr(route.provider, "profile", None)
    selection = {
        "deploymentId": response_continuation_target(route)["originDeploymentId"],
        "provider": route.provider.name,
        "model": route.model,
        "routeIndex": router.routes.index(route),
        **({"providerProfileId": profile["id"]} if is_object(profile) else {}),
    }
    try:
        selected = options.on_deployment_selected(selection)
        if inspect.isawaitable(selected):
            await selected
    except Exception:
        pass


class _RawCapture:
    def __init__(self, options: ResponseCallOptions):
        if options.raw_event_budget_bytes < 0:
            raise ValueError("raw_event_budget_bytes must be non-negative")
        self.options = options
        self.pending: list[Any] = []
        self.bytes = 0
        self.committed = False
        self.truncated = False
        self.notified = False

    def append(self, value: Any) -> None:
        size = len(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode())
        if self.truncated or self.bytes + size > self.options.raw_event_budget_bytes:
            self.truncated = True
            if self.committed:
                self.commit()
            return
        self.bytes += size
        if self.committed and self.options.capture_raw_event:
            self.options.capture_raw_event(value)
        else:
            self.pending.append(value)

    def commit(self) -> None:
        self.committed = True
        if self.options.capture_raw_event:
            for value in self.pending:
                self.options.capture_raw_event(value)
        self.pending.clear()
        if self.truncated and not self.notified and self.options.on_raw_events_truncated:
            self.notified = True
            self.options.on_raw_events_truncated()


def _candidate(
    request: CanonicalResponseRequest, route: Route, options: ResponseCallOptions
) -> CanonicalResponseRequest:
    value = request.model_copy(update={"model": route.model})
    policy = "strict" if "strict" in (value.fidelity, options.fidelity) else "best_effort"
    value = value.model_copy(update={"fidelity": policy})
    if options.prepare_candidate_request is not None:
        value = options.prepare_candidate_request(value, route)
    return value


async def _admit(
    route: Route, request: CanonicalResponseRequest, options: ResponseCallOptions
) -> FidelityDecision:
    analyze = getattr(route.provider, "analyze_request", None)
    decision = FidelityDecision(
        policy=request.fidelity or "best_effort", provider_profile_id=route.provider.name
    )
    if callable(analyze):
        analysis: Any = analyze(request, request.fidelity or "best_effort")
        if inspect.isawaitable(analysis):
            analysis = await analysis
        issues = [
            issue for issue in analysis.get("issues", []) if issue["fidelity"] == "unsupported"
        ]
        if issues:
            raise FidelityError(
                [FidelityIssue.model_validate(issue) for issue in issues], "request"
            )
        if analysis.get("decision") is not None:
            decision = FidelityDecision.model_validate(analysis["decision"])
    return decision


async def _admit_callback(
    options: ResponseCallOptions, decision: FidelityDecision
) -> FidelityDecision:
    if options.admit_fidelity is None:
        return decision
    callback = options.admit_fidelity
    result = await _local_request(lambda: callback(decision))
    return FidelityDecision.model_validate(result) if result is not None else decision


def _stream_failure(
    event: ModelStreamEvent, route: Route, options: ResponseCallOptions
) -> RouterError | None:
    """The failure this event reports, or None."""
    inner = event.event
    if not isinstance(inner, CanonicalStreamEvent):
        return None
    if inner.type == "error":
        error = inner.error
    elif inner.type == "response.failed" and options.failed_response_is_failure:
        error = inner.response.error if inner.response is not None else None
    else:
        return None
    classify = options.classify_stream_failure
    classified = classify(error or {}) if classify is not None else None
    return reported_failure(route.provider.name, route.model, error, classified)


async def respond(
    router: TokedexRouter,
    request: CanonicalResponseRequest | Mapping[str, Any],
    options: ResponseCallOptions | None = None,
) -> ModelInvocationResult:
    """Run a canonical Responses request through the routes the continuation and route policy
    allow, in order, and return the first successful result.

    A retryable error is retried on the same route, up to the router's attempt limit per route,
    before moving on. A terminal failure is raised at once, and so is an error the `failover`
    predicate rejects once retries are used up. If every route fails, the last error is raised.
    """
    value = (
        request
        if isinstance(request, CanonicalResponseRequest)
        else CanonicalResponseRequest.model_validate(request)
    )
    options = options or ResponseCallOptions()
    cancel = options.cancel or CancelToken()
    request_id = options.request_id_override or "req_" + secrets.token_hex(16)
    observe = partial(_observe, options=options)
    errors: list[Exception] = []
    scope = ResponseScope(
        router, value, options.continuation, options.continuation_session, options.route_policy
    )
    routes = await _local_request(scope.routes)
    value = scope.request
    for route in routes:
        candidate = await _local_request(lambda: _candidate(value, route, options))
        try:
            decision = await _local_request(lambda: _admit(route, candidate, options))
        except FidelityError as error:
            errors.append(error)
            continue
        decision = await _admit_callback(options, decision)
        # An admission veto is outside retry/failover: it ends the invocation.
        callback = getattr(route.provider, "invoke", None)
        if not callable(callback):
            errors.append(
                ConfigurationError(
                    ConfigurationErrorData(
                        subkind="UnsupportedRequest",
                        message="provider has no canonical response strategy",
                    )
                )
            )
            continue
        strategy = cast(RespondFn, callback)
        for attempt in range(router.retries.max_attempts):
            observe = partial(_observe, options=options, attempt=attempt)
            await _local_request(lambda: scope.begin(route))
            started = time.monotonic()
            observe(router, route, "route-select", request_id, route=route)
            observe(router, route, "pre-submit", request_id, request=candidate)
            trusted = False
            raw: list[Any] = []
            try:
                invocation = await strategy(
                    candidate,
                    RequestContext(
                        cancel=cancel,
                        secrets=options.secrets,
                        fidelity=decision,
                        prompt_cache_placement=options.prompt_cache_placement,
                        prompt_cache_scope=options.prompt_cache_scope,
                        capture_raw=raw.append,
                        capture_raw_event=options.capture_raw_event,
                    ),
                )
                try:
                    assert_model_invocation_result(invocation)
                except CanonicalValidationError as error:
                    raise ServerError(
                        ProviderErrorData(
                            subkind="ServerError",
                            provider=route.provider.name,
                            model=route.model,
                            invalid_response=True,
                            message="provider returned an invalid canonical invocation",
                        )
                    ) from error
                if options.failed_response_is_failure:
                    for response in invocation.responses:
                        if failed_without_answer(response):
                            raise reported_failure(route.provider.name, route.model, response.error)
                trusted = True
                await scope.result(invocation, route)
                if options.capture_raw:
                    for value in raw:
                        options.capture_raw(value)
                await _deployment_selected(router, route, options)
                invocation = invocation.model_copy(
                    update={
                        "fidelity": decision,
                        "invocation": {
                            **(
                                invocation.invocation
                                or {
                                    "id": invocation.responses[0].id
                                    if invocation.responses
                                    else request_id
                                }
                            ),
                            "fidelity": decision.model_dump(by_alias=True, exclude_unset=True),
                        },
                    }
                )
                observe(
                    router,
                    route,
                    "completion",
                    request_id,
                    result=invocation,
                    duration_ms=(time.monotonic() - started) * 1000,
                )
                return invocation
            except (RouterError, FidelityError) as error:
                error = admitted_error(error, decision if not trusted else None)
                observe(
                    router,
                    route,
                    "error",
                    request_id,
                    error=error_to_data(error, route),
                    duration_ms=(time.monotonic() - started) * 1000,
                )
                scope.discard()
                if trusted:
                    raise error
                errors.append(error)
                if isinstance(error, RouterError) and is_terminal_failure(error.data):
                    raise error
                if (
                    isinstance(error, RouterError)
                    and is_retryable(error.data)
                    and attempt + 1 < router.retries.max_attempts
                ):
                    delay = backoff_for_attempt(router.retries, attempt, error.data)
                    observe(
                        router,
                        route,
                        "retry-attempt",
                        request_id,
                        error=error.data,
                        backoff_ms=delay,
                    )
                    if options.sleep is not None:
                        sleep = options.sleep
                        await _local_request(lambda: sleep(delay, cancel))
                    else:
                        await asyncio.sleep(delay / 1000)
                    continue
                if options.failover is not None and not options.failover(
                    getattr(error, "data", error)
                ):
                    raise error
                break
            finally:
                scope.discard()
    if errors:
        raise errors[-1]
    raise ConfigurationError(
        ConfigurationErrorData(subkind="InvalidConfig", message="respond: router has no routes")
    )


async def stream_response(
    router: TokedexRouter,
    request: CanonicalResponseRequest | Mapping[str, Any],
    options: ResponseStreamOptions | None = None,
) -> AsyncIterator[ModelStreamEvent]:
    """Run a canonical Responses request as a stream of events from the first route that succeeds.

    Nothing is retried within a route. Once an event has been committed to the consumer or a
    continuation, a later error is raised instead of failing over. If every route fails before
    that point, the last error is raised.
    """
    value = (
        request
        if isinstance(request, CanonicalResponseRequest)
        else CanonicalResponseRequest.model_validate(request)
    )
    options = options or ResponseStreamOptions()
    cancel = options.cancel or CancelToken()
    request_id = options.request_id_override or "req_" + secrets.token_hex(16)
    observe = partial(_observe, options=options)
    errors: list[Exception] = []
    selection_reported = False
    scope = ResponseScope(
        router, value, options.continuation, options.continuation_session, options.route_policy
    )
    routes = await _local_request(scope.routes)
    value = scope.request
    for route in routes:
        candidate = (await _local_request(lambda: _candidate(value, route, options))).model_copy(
            update={"stream": True}
        )
        try:
            decision = await _local_request(lambda: _admit(route, candidate, options))
        except FidelityError as error:
            errors.append(error)
            continue
        decision = await _admit_callback(options, decision)
        callback = getattr(route.provider, "stream_events", None)
        if not callable(callback):
            errors.append(
                ConfigurationError(
                    ConfigurationErrorData(
                        subkind="UnsupportedRequest",
                        message="provider has no canonical stream strategy",
                    )
                )
            )
            continue
        committed = False
        trusted = False
        await _local_request(lambda: scope.begin(route))
        started = time.monotonic()
        ended = False
        observe(router, route, "route-select", request_id, route=route)
        observe(router, route, "pre-submit", request_id, request=candidate)
        observe(router, route, "stream-start", request_id)
        capture = _RawCapture(options)
        attempt_token = secrets.token_hex(16)
        accumulator = ModelInvocationAccumulator()
        decision_attached = False
        terminal_failure: RouterError | None = None
        provider_boundary = True
        try:
            iterator = cast(ResponseStreamFn, callback)(
                candidate,
                RequestContext(
                    cancel=cancel,
                    secrets=options.secrets,
                    fidelity=decision,
                    prompt_cache_placement=options.prompt_cache_placement,
                    prompt_cache_scope=options.prompt_cache_scope,
                    capture_raw=options.capture_raw,
                    capture_raw_event=capture.append,
                ),
            )
            try:
                async for event in iterator:
                    try:
                        accumulator.apply(event)
                    except CanonicalValidationError as error:
                        raise ServerError(
                            ProviderErrorData(
                                subkind="ServerError",
                                provider=route.provider.name,
                                model=route.model,
                                invalid_response=True,
                                message="provider returned an invalid canonical stream",
                            )
                        ) from error
                    trusted = True
                    provider_boundary = False
                    persisted = await scope.event(event, route)
                    if persisted:
                        committed = True
                        capture.commit()
                        if not selection_reported:
                            await _deployment_selected(router, route, options)
                            selection_reported = True
                    trusted = False
                    failure = _stream_failure(event, route, options)
                    if failure is not None and not committed:
                        # A failure the provider reports before anything reached the caller is
                        # not output, so retry and failover apply to it.
                        provider_boundary = True
                        raise failure
                    visible = (
                        options.commits_public_output is None
                        or options.commits_public_output(
                            event,
                            {
                                "continuationPersisted": persisted,
                                "attemptToken": attempt_token,
                            },
                        )
                    )
                    committed = committed or persisted or visible
                    if (persisted or visible) and not selection_reported:
                        await _deployment_selected(router, route, options)
                        selection_reported = True
                    if committed:
                        capture.commit()
                    updates: dict[str, Any] = {}
                    if not decision_attached or event.fidelity is not None:
                        updates["fidelity"] = decision
                    if isinstance(event.event, CanonicalStreamEvent):
                        if not decision_attached or event.invocation is not None:
                            updates["invocation"] = {
                                **(event.invocation or {"id": event.event.response_id}),
                                "fidelity": decision.model_dump(by_alias=True, exclude_unset=True),
                            }
                    else:
                        result = event.event.result
                        invocation = {
                            **(result.invocation or {"id": request_id}),
                            "fidelity": decision.model_dump(by_alias=True, exclude_unset=True),
                        }
                        result = result.model_copy(update={"invocation": invocation})
                        updates["event"] = event.event.model_copy(update={"result": result})
                    public_event = event.model_copy(update=updates)
                    decision_attached = True
                    observe(router, route, "chunk", request_id, event=public_event)
                    yield public_event
                    provider_boundary = True
                    if failure is not None:
                        terminal_failure = failure
            finally:
                close = getattr(iterator, "aclose", None)
                if callable(close):
                    closing = close()
                    if inspect.isawaitable(closing):
                        await closing
            if terminal_failure is not None:
                raise terminal_failure
            trusted = True
            try:
                terminal = accumulator.value()
            except CanonicalValidationError as error:
                raise ServerError(
                    ProviderErrorData(
                        subkind="ServerError",
                        provider=route.provider.name,
                        model=route.model,
                        invalid_response=True,
                        message="provider stream ended before every candidate completed",
                    )
                ) from error
            terminal = terminal.model_copy(
                update={
                    "fidelity": decision,
                    "invocation": {
                        **(
                            terminal.invocation
                            or {
                                "id": terminal.responses[0].id if terminal.responses else request_id
                            }
                        ),
                        "fidelity": decision.model_dump(by_alias=True, exclude_unset=True),
                    },
                }
            )
            provider_boundary = False
            await scope.result(terminal, route, stream=True)
            observe(router, route, "stream-end", request_id)
            ended = True
            observe(
                router,
                route,
                "completion",
                request_id,
                result=terminal,
                duration_ms=(time.monotonic() - started) * 1000,
            )
            return
        except (RouterError, FidelityError) as error:
            error = admitted_error(error, decision if provider_boundary else None)
            observe(router, route, "stream-end", request_id)
            ended = True
            observe(
                router,
                route,
                "error",
                request_id,
                error=error_to_data(error, route),
                duration_ms=(time.monotonic() - started) * 1000,
            )
            if (
                trusted
                or committed
                or (isinstance(error, RouterError) and is_terminal_failure(error.data))
            ):
                raise error
            if options.failover is not None and not options.failover(getattr(error, "data", error)):
                raise error
            errors.append(error)
        finally:
            if not ended:
                observe(router, route, "stream-end", request_id)
            scope.discard()
    if errors:
        raise errors[-1]
    raise ConfigurationError(
        ConfigurationErrorData(
            subkind="InvalidConfig", message="stream_response: router has no routes"
        )
    )


def estimate_canonical_input_tokens(request: CanonicalResponseRequest | Mapping[str, Any]) -> int:
    """Estimate the input tokens of a request without calling a provider: a quarter of the
    characters in its instructions, input and tools (string values and object keys), plus 1600 per
    inline media item.
    """
    value = request_dict(request)
    characters = 0
    media = 0

    def visit(item: Any) -> None:
        nonlocal characters, media
        if isinstance(item, str):
            if item.startswith("data:"):
                media += 1
            else:
                characters += len(item)
        elif is_array(item):
            for child in item:
                visit(child)
        elif is_object(item):
            if item.get("type") == "base64":
                media += 1
                return
            for key, child in item.items():
                if key in {"providerState", "encryptedContent", "signature", "data"}:
                    continue
                characters += len(key)
                visit(child)

    for key in ("instructions", "input", "tools"):
        visit(value.get(key))
    return math.ceil(characters / 4) + media * 1600


def response_continuation_target(route: Route) -> dict[str, Any]:
    """Describe a route as a continuation target: the deployment, provider profile, provider,
    continuation domain and model that a stored response is tied to.
    """
    import json

    profile: dict[str, Any] = getattr(route.provider, "profile", {})
    provider = profile.get("provider", route.provider.name)
    profile_id = profile.get("id", route.provider.name)
    origin = route.deployment_id or "route:" + json.dumps(
        [provider, profile_id, route.model], separators=(",", ":")
    )
    return {
        "originDeploymentId": origin,
        "providerProfileId": profile_id,
        "provider": provider,
        "continuationDomain": profile.get("continuationDomain", origin),
        "model": route.model,
    }


def admit_provider_request(
    provider: Any,
    request: CanonicalResponseRequest | Mapping[str, Any],
    fidelity: FidelityPolicy | None = None,
) -> FidelityDecision:
    """Ask the provider to analyze a request and return its fidelity decision; raises
    `FidelityError` if any part is unsupported. A provider without an analyzer gets a default
    decision under the request's policy, or `fidelity`, or best effort.
    """
    value = (
        request
        if isinstance(request, CanonicalResponseRequest)
        else CanonicalResponseRequest.model_validate(request)
    )
    policy = "strict" if "strict" in (value.fidelity, fidelity) else "best_effort"
    analyze = getattr(provider, "analyze_request", None)
    if callable(analyze):
        analysis: Any = analyze(value, policy)
        issues = [
            issue for issue in analysis.get("issues", []) if issue["fidelity"] == "unsupported"
        ]
        if issues:
            raise FidelityError(
                [FidelityIssue.model_validate(issue) for issue in issues], "request"
            )
        if analysis.get("decision") is not None:
            return FidelityDecision.model_validate(analysis["decision"])
    return FidelityDecision(policy=policy, provider_profile_id=provider.name)


async def count_input_tokens(
    router: TokedexRouter,
    request: CanonicalResponseRequest | Mapping[str, Any],
    options: ResponseCallOptions | None = None,
) -> dict[str, Any]:
    """Count a request's input tokens on the first route that admits it.

    The route's provider counts when it can; a provider without a counter, or one that is
    unavailable, gets an estimate instead. Routes that cannot admit the request are skipped. The
    result reports the count, whether it is `estimated`, and the `route` used.
    """
    value = (
        request
        if isinstance(request, CanonicalResponseRequest)
        else CanonicalResponseRequest.model_validate(request)
    )
    options = options or ResponseCallOptions()
    unsupported: list[FidelityIssue] = []
    for route in router.routes:
        candidate = await _local_request(lambda: _candidate(value, route, options))
        try:
            decision = await _local_request(lambda: _admit(route, candidate, options))
        except FidelityError as error:
            unsupported.extend(error.issues)
            continue
        decision = await _admit_callback(options, decision)
        callback = getattr(route.provider, "count_input_tokens", None)
        if callable(callback):
            try:
                result: Any = callback(
                    candidate,
                    RequestContext(
                        cancel=options.cancel or CancelToken(),
                        secrets=options.secrets,
                        fidelity=decision,
                        prompt_cache_placement=options.prompt_cache_placement,
                        prompt_cache_scope=options.prompt_cache_scope,
                    ),
                )
                if inspect.isawaitable(result):
                    result = await result
            except RouterError as error:
                data = error.data
                unavailable = (
                    isinstance(data, NetworkErrorData)
                    and data.subkind != "Abort"
                    or isinstance(data, ProviderErrorData)
                    and (
                        data.invalid_response is True
                        or data.subkind in ("RateLimit", "ServerError", "ServiceUnavailable")
                    )
                )
                if not unavailable or (options.cancel is not None and options.cancel.aborted):
                    raise admitted_error(error, decision) from None
            else:
                if (
                    isinstance(result, bool)
                    or not isinstance(result, int)
                    or not 0 <= result <= 2**53 - 1
                ):
                    raise admitted_error(
                        ServerError(
                            ProviderErrorData(
                                subkind="ServerError",
                                provider=route.provider.name,
                                model=route.model,
                                invalid_response=True,
                                message=(
                                    f"{route.provider.name}: token count is not "
                                    "a nonnegative integer"
                                ),
                            )
                        ),
                        decision,
                    )
                return {"inputTokens": result, "estimated": False, "route": route}
        return {
            "inputTokens": estimate_canonical_input_tokens(candidate),
            "estimated": True,
            "route": route,
        }
    if unsupported:
        raise FidelityError(unsupported, "request")
    raise ConfigurationError(
        ConfigurationErrorData(
            subkind="InvalidConfig", message="countInputTokens: router has no routes"
        )
    )


__all__ = [
    "ResponseContinuationAttempt",
    "admit_provider_request",
    "response_continuation_target",
    "ResponseCallOptions",
    "ResponseContinuationOptions",
    "ResponseContinuationSession",
    "ResponseRouteSelectionPolicy",
    "ResponseStreamOptions",
    "respond",
    "stream_response",
    "estimate_canonical_input_tokens",
    "count_input_tokens",
]
