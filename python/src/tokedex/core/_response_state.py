"""Owner-scoped custody for caller-routed canonical executions."""

from __future__ import annotations

import copy
import inspect
import json
import time
import uuid
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any, Protocol

from tokedex.core._internal.json import is_array, is_object
from tokedex.core.ir import (
    CanonicalResponseRequest,
    ContinuationLeaseStore,
    FidelityError,
    FidelityIssue,
    ModelInvocationResult,
    ModelStreamEvent,
    continuable_terminal_response,
    continuable_terminal_result,
    continuation_key_id,
    continuation_lookup,
    continuation_lookup_references,
    open_continuation_from_output_item,
    open_continuation_from_response,
    open_continuation_from_result,
)
from tokedex.core.router import Route, TokedexRouter

Json = dict[str, Any]


@dataclass(frozen=True)
class ResponseContinuationOptions:
    store: ContinuationLeaseStore
    owner_key: str
    public_model_group: str
    lookup_references: Sequence[Json] = ()
    lease_ttl_ms: int = 300_000
    now: Callable[[], float] = lambda: time.time() * 1000
    random_uuid: Callable[[], str] = lambda: str(uuid.uuid4())
    unleased_tool_calls: str | None = None
    on_unleased_tool_calls_served: Callable[[], None] | None = None
    tool_call_loss_point: bool = False


class ResponseContinuationAttempt(Protocol):
    def validate_result(self, result: ModelInvocationResult) -> None: ...
    def validate_event(self, event: ModelStreamEvent) -> None: ...
    def stage(
        self, opened: Json, path: str, original: ModelInvocationResult | ModelStreamEvent
    ) -> Any: ...
    def complete(self, result: ModelInvocationResult) -> Any: ...
    def discard(self) -> None: ...


class ResponseContinuationSession(Protocol):
    def begin_attempt(self, target: Json) -> ResponseContinuationAttempt: ...


class ResponseRouteSelectionPolicy(Protocol):
    def select(
        self, routes: Sequence[Route], request: CanonicalResponseRequest, target: Json | None
    ) -> Any: ...


def target(route: Route) -> Json:
    from tokedex.core.responses import response_continuation_target

    return response_continuation_target(route)


def refuse(code: str, reason: str, path: str = "$.input") -> None:
    raise FidelityError(
        [
            FidelityIssue(
                code="router.continuation." + code,
                path=path,
                feature="continuation affinity",
                reason=reason,
            )
        ],
        "request",
    )


async def maybe(value: Any) -> Any:
    return await value if inspect.isawaitable(value) else value


def materialize_replay(request: Json, replay: Sequence[Json]) -> Json:
    """Restore signed state only onto a caller-supplied matching tool call."""
    if not replay:
        return request
    expected = {item["callId"]: item for item in replay}
    seen: set[str] = set()
    rows: list[Json] = []
    source = request.get("input")
    rows_source: list[Json] = source if is_array(source) else []
    for index, item in enumerate(rows_source):
        signed = expected.get(item.get("callId")) if item["type"] == "function_call" else None
        if signed is not None:
            path = f"$.input[{index}]"
            try:
                equivalent = json.loads(item["arguments"]) == json.loads(signed["arguments"])
            except (ValueError, TypeError):
                equivalent = item["arguments"] == signed["arguments"]
            if item["name"] != signed["name"] or not equivalent:
                refuse(
                    "affinity_conflict", "replayed tool call conflicts with its signed lease", path
                )
            if "providerState" in item and item["providerState"] != signed["providerState"]:
                refuse("affinity_conflict", "provider replay state conflicts with its lease", path)
            seen.add(item["callId"])
            item = {
                **item,
                "arguments": signed["arguments"],
                "providerState": copy.deepcopy(signed["providerState"]),
            }
        rows.append(item)
    if expected.keys() - seen:
        refuse("affinity_missing", "the client omitted the provider-signed tool call")
    return {**request, "input": rows}


class ResponseScope:
    def __init__(
        self,
        router: TokedexRouter,
        request: CanonicalResponseRequest,
        continuation: ResponseContinuationOptions | None,
        session: ResponseContinuationSession | None,
        policy: ResponseRouteSelectionPolicy | None,
    ):
        if continuation is not None and session is not None:
            raise ValueError("continuation session and ordinary lease writer cannot be combined")
        self.router = router
        self.request = request
        self.continuation = continuation
        self.session = session
        self.policy = policy
        self.lookup: Json | None = None
        self.unleased = False
        self.attempt: ResponseContinuationAttempt | None = None
        self.completed = False

    async def routes(self) -> list[Route]:
        continuation = self.continuation
        references = [
            *continuation_lookup_references(self.request),
            *(continuation.lookup_references if continuation else ()),
        ]
        affinity: Json | None = None
        replay: dict[str, Json] = {}
        if references:
            if continuation is None:
                if len(self.router.routes) != 1:
                    refuse(
                        "affinity_missing",
                        "multiple routes require an owner-scoped continuation lease",
                    )
            else:
                self.lookup = continuation_lookup(
                    continuation.owner_key, continuation.public_model_group, references
                )
                leases = await continuation.store.resolve(self.lookup)
                held = {continuation_key_id(key) for lease in leases for key in lease["keys"]}
                missing = [
                    reference
                    for reference in references
                    if continuation_key_id(reference["key"]) not in held
                ]
                if missing and not (continuation.tool_call_loss_point and leases):
                    if (
                        not leases
                        and continuation.unleased_tool_calls == "unpinned"
                        and all(reference["key"]["type"] == "tool_call" for reference in references)
                    ):
                        self.unleased = True
                    elif (
                        not leases
                        and continuation.unleased_tool_calls is None
                        and len(self.router.routes) == 1
                    ):
                        pass
                    else:
                        refuse(
                            "affinity_missing",
                            "no unexpired lease exists for this owner and public model group",
                            missing[0]["path"],
                        )
                for lease in leases:
                    if affinity is not None and affinity != lease["target"]:
                        refuse(
                            "affinity_conflict",
                            "continuation keys resolve to different provider targets",
                        )
                    affinity = lease["target"]
                    for item in lease.get("replayItems", []):
                        if item["callId"] in replay and replay[item["callId"]] != item:
                            refuse("affinity_conflict", "continuation replay state conflicts")
                        replay[item["callId"]] = copy.deepcopy(item)
        resolver = getattr(self.session, "resolve_dispatch_target", None)
        if callable(resolver):
            resolved: Any = await maybe(resolver(self.request))
            if resolved is not None:
                affinity = resolved
        routes = list(self.router.routes)
        if self.policy is not None:
            chosen: Any = await maybe(self.policy.select(routes, self.request, affinity))
            routes = list(chosen)
            if len({id(route) for route in routes}) != len(routes) or any(
                all(route is not candidate for candidate in self.router.routes) for route in routes
            ):
                raise ValueError(
                    "route selection policy returned an unregistered or duplicate route"
                )
        if affinity is not None:
            routes = [route for route in routes if target(route) == affinity]
            if len(routes) != 1:
                refuse(
                    "affinity_unavailable",
                    "continuation affinity does not identify exactly one eligible route",
                )
        if replay:
            self.request = CanonicalResponseRequest.model_validate(
                materialize_replay(
                    self.request.model_dump(by_alias=True, exclude_unset=True),
                    list(replay.values()),
                )
            )
        return routes

    def begin(self, route: Route) -> None:
        self.completed = False
        self.attempt = self.session.begin_attempt(target(route)) if self.session else None

    async def _put(self, opened: Json, route: Route) -> bool:
        options = self.continuation
        if options is None:
            return False
        now = options.now()
        await options.store.put(
            {
                "schemaVersion": 1,
                "leaseId": options.random_uuid(),
                "ownerKey": options.owner_key,
                "publicModelGroup": options.public_model_group,
                "target": target(route),
                **opened,
                "createdAt": now,
                "expiresAt": now + options.lease_ttl_ms,
            }
        )
        return True

    async def event(self, event: ModelStreamEvent, route: Route) -> bool:
        if self.attempt:
            self.attempt.validate_event(event)
        native = event.event
        item = getattr(native, "item", None)
        opened: Json | None = None
        path = "$.output"
        if native.type == "response.output_item.done" and is_object(item):
            opened = open_continuation_from_output_item(item)
            path += f"[{native.output_index}]"
        response = getattr(native, "response", None)
        if response is not None and native.type in {"response.completed", "response.incomplete"}:
            if continuable_terminal_response(response):
                opened = open_continuation_from_response(response, target(route)["provider"])
        if opened:
            if self.attempt:
                await maybe(self.attempt.stage(opened, path, event))
            else:
                return await self._put(opened, route)
        return False

    async def result(
        self, result: ModelInvocationResult, route: Route, *, stream: bool = False
    ) -> None:
        if self.attempt and not stream:
            self.attempt.validate_result(result)
        continuable = continuable_terminal_result(result)
        if continuable and self.continuation and self.lookup:
            await self.continuation.store.consume(self.lookup)
        opened = (
            None if stream else open_continuation_from_result(result, target(route)["provider"])
        )
        if opened:
            if self.attempt:
                await maybe(self.attempt.stage(opened, "$.output", result))
            else:
                await self._put(opened, route)
        ready = bool(result.responses) and all(
            response.status == "completed" for response in result.responses
        )
        if ready:
            if self.attempt:
                await maybe(self.attempt.complete(result))
            self.completed = True
            if (
                self.unleased
                and self.continuation
                and self.continuation.on_unleased_tool_calls_served
            ):
                try:
                    self.continuation.on_unleased_tool_calls_served()
                except Exception:
                    pass

    def discard(self) -> None:
        if self.attempt is not None and not self.completed:
            attempt, self.attempt = self.attempt, None
            attempt.discard()
