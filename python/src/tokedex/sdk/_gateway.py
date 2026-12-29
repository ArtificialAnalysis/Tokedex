"""HTTP transport for gateway-mode resources."""

from __future__ import annotations

import asyncio
import json
import re
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator, Mapping
from dataclasses import replace
from types import MappingProxyType
from typing import Any, TypeVar, cast
from urllib.parse import quote

import httpx2
from pydantic import SecretStr

from tokedex.catalogue import load_provider_facts
from tokedex.codecs.canonical import (
    CHAT,
    GOOGLE,
    MESSAGES,
    RESPONSES,
    NativeStream,
    decode_response,
    encode_request,
)
from tokedex.codecs.gemini import SCHEMA_FAILURE_MESSAGE
from tokedex.codecs.public import responses_public_item
from tokedex.core._internal.json import is_object
from tokedex.core._internal.schema_failure import failed_report
from tokedex.core._internal.streams import closing_stream
from tokedex.core.ir import (
    CanonicalResponse,
    CanonicalStreamEvent,
    FidelityDecision,
    FidelityPolicy,
)
from tokedex.core.sse import frame_sse
from tokedex.engine.provider_pin import (
    PROVIDER_ORDER_HEADER,
    PROVIDER_PIN_HEADER,
    ProviderNotServedError,
    ProviderPinError,
    Served,
    call_provider_order,
    call_provider_pin,
    combine_header_lines,
    format_provider_order,
    format_provider_pin,
    provider_pin_from_header,
)
from tokedex.engine.runtime import CallDeadline, CallOptions
from tokedex.providers._async import CancelTokenTriggered, race_with_cancel
from tokedex.sdk._client_options import ResponseHeaders, requested_fidelity

Json = dict[str, Any]
T = TypeVar("T")
_PATHS = {CHAT: "/v1/chat/completions", MESSAGES: "/v1/messages", RESPONSES: "/v1/responses"}
# The gateway takes a Gemini key only in x-goog-api-key. `GET /v1/models`
# shares the prefix and keeps Bearer, so match the whole route.
_GEMINI_ROUTE = re.compile(
    r"^/v1/models/[^/]+:(?:generateContent|streamGenerateContent)(?:\?alt=sse)?$"
)


_REQUEST_HEADERS = {
    "anthropic-beta",
    "anthropic-version",
    "x-tokedex-fidelity-policy",
    "x-tokedex-provider",
    "x-tokedex-provider-order",
    "x-tokedex-trace",
    "x-tokedex-trace-enabled",
    "x-tokedex-trace-text",
    "x-tokedex-trace-id",
    "x-tokedex-trajectory-id",
    "x-tokedex-project",
    "x-tokedex-project-id",
    "x-tokedex-project-name",
    "x-tokedex-tags",
    "x-claude-code-session-id",
    "session-id",
    "thread-id",
    "x-opencode-session",
    "x-grok-session-id",
    "x-vibe-session-id",
    "x-mirror-session-id",
    "agent-session-id",
    "x-litellm-session-id",
    "helicone-session-id",
    "x-session-id",
}
_RESPONSE_HEADERS = {
    "x-tokedex-request-id",
    "x-request-id",
    "request-id",
    "x-should-retry",
    "retry-after",
    "retry-after-ms",
    *(
        f"x-tokedex-{name}"
        for name in (
            "provider",
            "local-provider",
            "model",
            "deployment",
            "strategy",
            "strategy-evidence",
            "trust",
            "fidelity-policy",
            "fidelity-v1",
            "token-count",
            "budget-limit-usd",
            "budget-remaining-usd",
            "budget-reset",
            "budget-scope",
            "budget-window",
            "ratelimit-limit",
            "ratelimit-remaining",
            "ratelimit-reset-ms",
        )
    ),
}


def _request_headers(
    headers: Mapping[str, str] | None, fidelity: FidelityPolicy | None = None
) -> dict[str, str]:
    public = {
        key: value
        for key, value in combine_header_lines(headers).items()
        if key in _REQUEST_HEADERS
    }
    policy = requested_fidelity(public.get("x-tokedex-fidelity-policy"), fidelity)
    if policy is not None:
        public["x-tokedex-fidelity-policy"] = policy
    return public


class GatewayHost:
    """Send native requests over one owned or borrowed HTTP connection pool."""

    def __init__(
        self,
        base_url: str,
        api_key: SecretStr,
        http_client: httpx2.AsyncClient | None,
        default_headers: Mapping[str, str] | None = None,
        on_response_headers: ResponseHeaders | None = None,
        provider_order: Mapping[str, tuple[str, ...]] | None = None,
    ) -> None:
        base = httpx2.URL(base_url)
        if (
            base.scheme not in ("http", "https")
            or not base.host
            or base.userinfo
            or base.query
            or base.fragment
        ):
            raise ValueError("base_url must be an HTTP(S) router URL")
        if not re.fullmatch(r"[\x21-\x7e]+", api_key.get_secret_value()):
            raise ValueError("api_key must be a nonempty credential without whitespace")
        self.base_url = str(base.copy_with(query=None, fragment=None)).rstrip("/")
        self.api_key = api_key
        self._on_response_headers = on_response_headers
        self._default_headers = _request_headers(default_headers)
        # The Router's order for each model, sent when a call names none of its own.
        self._provider_order = dict(provider_order or {})
        self.client = http_client if http_client is not None else httpx2.AsyncClient(timeout=None)
        self._owned = http_client is None

    async def close(self) -> None:
        if self._owned:
            await self.client.aclose()

    def route(self, dialect: str, body: Json, stream: bool) -> tuple[str, Json]:
        if dialect != GOOGLE:
            return _PATHS[dialect], body
        payload = dict(body)
        model = payload.pop("model")
        if not model:
            raise ValueError("Expected a nonempty model")
        payload.pop("stream", None)
        operation = "streamGenerateContent?alt=sse" if stream else "generateContent"
        return f"/v1/models/{quote(model, safe='')}:{operation}", payload

    async def request(
        self,
        method: str,
        path: str,
        body: Json | None = None,
        *,
        headers: Mapping[str, str] | None = None,
        fidelity: FidelityPolicy | None = None,
        stream: bool = False,
        timeout_ms: int | None = None,
        providers: tuple[str, ...] | None = None,
        provider_order: tuple[str, ...] | None = None,
        order_model: str | None = None,
        on_served: Callable[[Served], Any] | None = None,
    ) -> httpx2.Response:
        own = _request_headers(headers, fidelity)
        supplied = self._default_headers | own
        if providers is not None:
            # The typed option narrows a header the call or the Router set.
            supplied[PROVIDER_PIN_HEADER] = format_provider_pin(
                cast(
                    tuple[str, ...], call_provider_pin(providers, supplied.get(PROVIDER_PIN_HEADER))
                )
            )
        if provider_order is not None:
            # The typed option and the call's own header must name the same order.
            supplied[PROVIDER_ORDER_HEADER] = format_provider_order(
                cast(
                    tuple[str, ...],
                    call_provider_order(provider_order, own.get(PROVIDER_ORDER_HEADER)),
                )
            )
        elif (
            PROVIDER_ORDER_HEADER not in own
            and order_model is not None
            and order_model in self._provider_order
        ):
            # The Router's order for the model replaces a default header.
            supplied[PROVIDER_ORDER_HEADER] = format_provider_order(
                self._provider_order[order_model]
            )
        key = self.api_key.get_secret_value()
        auth = (
            {"x-goog-api-key": key}
            if _GEMINI_ROUTE.match(path)
            else {"authorization": f"Bearer {key}"}
        )
        request = httpx2.Request(
            method,
            self.base_url + path,
            headers={"cache-control": "no-store", **supplied, **auth},
            json=body,
        )
        if timeout_ms is not None:
            request.extensions["timeout"] = httpx2.Timeout(timeout_ms / 1000).as_dict()
        response = await self.client.send(request, stream=True, auth=None, follow_redirects=False)
        try:
            if self._on_response_headers is not None:
                self._on_response_headers(MappingProxyType(self._public_headers(response)))
            if response.is_success:
                served = None if on_served is None else served_from_headers(response.headers)
                if served is not None:
                    cast(Callable[[Served], Any], on_served)(served)
                if not stream:
                    await response.aread()
                return response
            await response.aread()
            try:
                wire = response.json()
            except ValueError:
                wire = None
            error = self._http_error(response, wire)
            # A refused pin is the same error an embedded Router raises.
            unserved = (
                provider_not_served_from(wire, str(error), supplied.get(PROVIDER_PIN_HEADER))
                if response.status_code == 422
                else None
            )
            if unserved is not None:
                raise unserved from None
            raise error
        except BaseException:
            await response.aclose()
            raise

    def _public_headers(self, response: httpx2.Response) -> dict[str, str]:
        return {
            key: value
            for key, value in response.headers.items()
            if key in _RESPONSE_HEADERS and not self._contains_key(value)
        }

    def _http_error(
        self, response: httpx2.Response, wire: object, *, event: bool = False
    ) -> httpx2.HTTPStatusError:
        fallback = (
            "Gateway returned a stream error"
            if event
            else f"Gateway returned HTTP {response.status_code}"
        )
        unsafe = self._contains_key(json.dumps(wire, ensure_ascii=False)) or (
            not event and self._contains_key(response.text)
        )
        if unsafe:
            wire = {"error": {"message": "Gateway diagnostic contained a credential"}}
        if unsafe or event:
            # Expose the single failing SSE frame (or a sanitized error envelope).
            response = httpx2.Response(
                response.status_code,
                json=wire,
                headers=self._public_headers(response),
                request=response.request,
            )
        detail = wire.get("error", wire) if is_object(wire) else None
        message = detail.get("message") if is_object(detail) else None
        return httpx2.HTTPStatusError(
            message if isinstance(message, str) else fallback,
            request=response.request,
            response=response,
        )

    def _contains_key(self, value: str) -> bool:
        key = self.api_key.get_secret_value()
        encoded = quote(key, safe="")
        return any(
            form in value
            for form in (
                key,
                encoded,
                re.sub(r"%[0-9A-F]{2}", lambda m: m[0].lower(), encoded),
                json.dumps(key)[1:-1],
            )
        )

    async def buffered(
        self,
        dialect: str,
        body: Json,
        headers: Mapping[str, str] | None,
        options: CallOptions | None,
        *,
        count: bool = False,
        deadline: CallDeadline | None = None,
    ) -> httpx2.Response:
        path, payload = self.route(dialect, body, False)
        wait = self._wait(body["model"], options, deadline)
        return await wait(
            lambda: self.request(
                "POST",
                path + ("/count_tokens" if count else ""),
                payload,
                headers=headers,
                fidelity=options.fidelity if options else None,
                timeout_ms=options.timeout_ms if options else None,
                providers=options.providers if options else None,
                provider_order=options.provider_order if options else None,
                order_model=body["model"],
                on_served=options.on_served if options else None,
            )
        )

    @staticmethod
    def _wait(
        model: str, options: CallOptions | None, deadline: CallDeadline | None = None
    ) -> Callable[[Callable[[], Awaitable[T]]], Awaitable[T]]:
        controls = options or CallOptions()
        if (
            controls.admit_fidelity
            or controls.on_fidelity_decision
            or controls.on_response_projection_report
        ):
            raise ValueError("Fidelity callbacks require embedded mode")
        deadline = deadline or CallDeadline(controls.timeout_ms, controls.cancel)

        async def wait(operation: Callable[[], Awaitable[T]]) -> T:
            try:
                if controls.cancel is None:
                    return await deadline.wait(model, operation)
                if controls.cancel.aborted:
                    raise asyncio.CancelledError("Gateway request cancelled")
                return await race_with_cancel(
                    deadline.wait(model, operation),
                    controls.cancel,
                    cleanup_abandoned=lambda value: (
                        value.aclose() if isinstance(value, httpx2.Response) else None
                    ),
                )
            except CancelTokenTriggered:
                raise asyncio.CancelledError("Gateway request cancelled") from None

        return wait

    async def events(
        self,
        dialect: str,
        body: Json,
        headers: Mapping[str, str] | None,
        options: CallOptions | None,
    ) -> AsyncIterator[Json]:
        path, payload = self.route(dialect, body, True)
        wait = self._wait(body["model"], options)
        response = await wait(
            lambda: self.request(
                "POST",
                path,
                payload,
                headers=headers,
                fidelity=options.fidelity if options else None,
                timeout_ms=options.timeout_ms if options else None,
                providers=options.providers if options else None,
                provider_order=options.provider_order if options else None,
                order_model=body["model"],
                on_served=options.on_served if options else None,
                stream=True,
            )
        )
        try:
            if (
                response.headers.get("content-type", "").split(";", 1)[0].strip().lower()
                != "text/event-stream"
            ):
                raise ValueError("Expected a gateway event stream")
            terminal = False
            pending_candidates: set[int] = set()
            async with closing_stream(frame_sse(response.aiter_bytes())) as records:
                while True:
                    try:
                        record = await wait(lambda: anext(records))
                    except StopAsyncIteration:
                        break
                    if dialect == CHAT and record.data == "[DONE]":
                        return
                    packet = json.loads(record.data)
                    if not isinstance(packet, dict):
                        raise ValueError("Invalid gateway stream event")
                    data = cast(Json, packet)
                    kind = data.get("type") or record.event
                    if record.event == "error" or kind == "error" or data.get("error") is not None:
                        raise self._http_error(response, data, event=True)
                    if dialect == GOOGLE:
                        for position, candidate in enumerate(data.get("candidates", [])):
                            if not is_object(candidate):
                                raise ValueError("Invalid gateway Gemini candidate")
                            index = candidate.get("index", position)
                            if type(index) is not int or not 0 <= index < 2**53:
                                raise ValueError("Invalid gateway Gemini candidate index")
                            reason = candidate.get("finishReason")
                            if isinstance(reason, str) and reason:
                                pending_candidates.discard(index)
                                terminal = True
                            else:
                                pending_candidates.add(index)
                        feedback = data.get("promptFeedback")
                        reason = feedback.get("blockReason") if is_object(feedback) else None
                        if isinstance(reason, str) and reason:
                            terminal = True
                    else:
                        terminal = terminal or (
                            dialect == RESPONSES
                            and kind
                            in {"response.completed", "response.incomplete", "response.failed"}
                            or dialect == MESSAGES
                            and kind == "message_stop"
                        )
                    yield data
            if not terminal or pending_candidates:
                raise ValueError("Gateway stream closed before its terminal event")
        finally:
            await response.aclose()

    async def _helper_request(
        self,
        value: Mapping[str, Any],
        dialects: tuple[str, ...],
        options: CallOptions,
        *,
        stream: bool,
    ) -> tuple[str, Json, CallOptions]:
        model = value["model"]
        deadline = CallDeadline(options.timeout_ms, options.cancel)
        wait = self._wait(model, options)
        if len(dialects) == 1:
            dialect = dialects[0]
        else:
            listing = await wait(
                lambda: self.request("GET", "/v1/models", timeout_ms=options.timeout_ms)
            )
            available = {
                entry.get("client_dialect_id")
                for entry in listing.json()["data"]
                if entry["id"] == model
            }
            dialect = next((dialect for dialect in dialects if dialect in available), CHAT)
        provider = {CHAT: "openai", RESPONSES: "openai", MESSAGES: "anthropic", GOOGLE: "google"}[
            dialect
        ]
        body = encode_request(
            dict(value),
            {
                "operation": {"providerDialectId": dialect},
                "providerId": provider,
                "upstreamModelId": model,
            },
            load_provider_facts(),
            chat_host={},
            stream=stream,
            public_responses_replay=responses_public_item,
        )
        body["model"] = model
        return dialect, body, replace(options, timeout_ms=deadline.remaining_ms())

    async def create(
        self,
        value: Mapping[str, Any],
        options: CallOptions,
        *,
        dialects: tuple[str, ...],
        chat_lane: bool,
    ) -> CanonicalResponse:
        dialect, body, controls = await self._helper_request(value, dialects, options, stream=False)
        response = await self.buffered(dialect, body, None, controls)
        wire = response.json()
        result = decode_response(wire, dialect, "tokedex", value["model"])
        if "x-tokedex-fidelity-v1" in wire:
            setattr(
                result, "_fidelity", FidelityDecision.model_validate(wire["x-tokedex-fidelity-v1"])
            )
        elif dialect == GOOGLE and _failed_candidate(wire):
            setattr(
                result,
                "_fidelity",
                failed_report(FidelityDecision(policy=controls.fidelity or "strict")),
            )
        return result

    async def stream(
        self,
        value: Mapping[str, Any],
        options: CallOptions,
        *,
        dialects: tuple[str, ...],
        chat_lane: bool,
        stream_projection: Callable[[str], Callable[[CanonicalStreamEvent], list[Any]]],
    ) -> AsyncIterator[CanonicalStreamEvent]:
        model = value["model"]
        dialect, body, controls = await self._helper_request(value, dialects, options, stream=True)
        state = NativeStream(dialect, "tokedex", model)
        project = stream_projection("tokedex")
        decision: FidelityDecision | None = None

        def project_events(values: list[Json]) -> Iterator[CanonicalStreamEvent]:
            for raw in values:
                event = CanonicalStreamEvent.model_validate(raw)
                if decision is not None:
                    setattr(event, "_fidelity", decision)
                object.__setattr__(event, "_public_events", project(event))
                yield event

        async with closing_stream(self.events(dialect, body, None, controls)) as packets:
            async for packet in packets:
                if dialect in {CHAT, RESPONSES} and "x-tokedex-fidelity-v1" in packet:
                    decision = FidelityDecision.model_validate(packet.pop("x-tokedex-fidelity-v1"))
                elif dialect == GOOGLE and _failed_candidate(packet):
                    decision = failed_report(FidelityDecision(policy=controls.fidelity or "strict"))
                for event in project_events(state.feed(packet, packet.get("type"))):
                    yield event
        for event in project_events(state.finish()):
            yield event


def _failed_candidate(wire: Json) -> bool:
    return any(
        candidate.get("finishReason") == "MAX_TOKENS"
        and candidate.get("finishMessage") == SCHEMA_FAILURE_MESSAGE
        for candidate in wire.get("candidates", [])
    )


def served_from_headers(headers: Mapping[str, str]) -> Served | None:
    """Who served, from the response headers a gateway sends with every served call."""
    provider = headers.get("x-tokedex-provider")
    upstream = headers.get("x-tokedex-model")
    if provider is None or upstream is None:
        return None
    return Served(
        provider=provider,
        upstream_model=upstream,
        deployment=headers.get("x-tokedex-deployment"),
        strategy=headers.get("x-tokedex-strategy"),
        api_selection=headers.get("x-tokedex-api-selection"),
    )


def provider_not_served_from(
    wire: object, message: str, header: str | None
) -> ProviderNotServedError | None:
    """A gateway's ``provider_not_served`` body, in any of its dialect envelopes."""
    detail = wire.get("error", wire) if is_object(wire) else None
    if not is_object(detail):
        return None
    try:
        requested = provider_pin_from_header(header) or ()
    except ProviderPinError:
        requested = ()

    def names(value: object) -> tuple[str, ...]:
        if isinstance(value, list) and all(
            isinstance(item, str) for item in cast(list[object], value)
        ):
            return tuple(cast(list[str], value))
        return ()

    if detail.get("code") == "provider_not_served":
        return ProviderNotServedError(message, requested, names(detail.get("providers")))
    # Gemini's envelope carries the refusal as an ErrorInfo detail, its providers comma-separated.
    for item in cast(list[object], detail.get("details") or []):
        if is_object(item) and item.get("reason") == "PROVIDER_NOT_SERVED":
            metadata = item.get("metadata")
            joined = metadata.get("providers") if is_object(metadata) else None
            return ProviderNotServedError(
                message,
                requested,
                tuple(joined.split(",")) if isinstance(joined, str) and joined else (),
            )
    return None
