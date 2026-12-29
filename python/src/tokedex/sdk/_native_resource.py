"""Owned execution shared by the generated native SDK resources."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Callable, Mapping, Sequence
from dataclasses import replace
from typing import Any, Generic, TypeVar, cast

from pydantic import BaseModel

from tokedex.codecs import gemini
from tokedex.codecs.canonical import MESSAGES
from tokedex.core._internal.json import is_object
from tokedex.core._internal.streams import closing_stream
from tokedex.core.ir import (
    CanonicalResponseRequest,
    CanonicalStreamEvent,
    FidelityError,
    InvocationSecretRegistry,
    ModelInvocationResult,
    ModelStreamEvent,
    fidelity_decision_schema,
)
from tokedex.core.json_schema import pydantic_to_strict_json_schema
from tokedex.engine.provider_pin import (
    PROVIDER_ORDER_HEADER,
    PROVIDER_PIN_HEADER,
    Served,
    call_provider_order,
    call_provider_pin,
    combine_header_lines,
)
from tokedex.engine.runtime import CallDeadline, CallOptions, CompiledEngine
from tokedex.engine.unrequested_output import StreamedAnswer, answer_encoding_error
from tokedex.providers.canonical import invalid_response
from tokedex.sdk._client_options import requested_fidelity
from tokedex.sdk._gateway import GatewayHost
from tokedex.sdk._request_options import split_call_options
from tokedex.sdk._resources import Resource
from tokedex.sdk._streams import AsyncOwner, AsyncStream
from tokedex.sdk.wire import MessageTokenCount, ParsedResponse, Response

R = TypeVar("R", bound=BaseModel)
E = TypeVar("E", bound=BaseModel)
T = TypeVar("T", bound=BaseModel)
Json = dict[str, Any]
NativeHost = CompiledEngine | GatewayHost


def served_gemini_invocation(result: ModelInvocationResult) -> Json:
    """Match the gateway's buffered single-response disclosure after native replay projection."""
    body = gemini.encode_invocation(result)
    if len(result.responses) == 1:
        for part in body["candidates"][0]["content"]["parts"]:
            if "text" in part:
                part.pop("thoughtSignature", None)
    return body


def _set_response_format(body: Json, text_format: type[BaseModel]) -> None:
    """Select native Responses JSON Schema formatting while preserving other text options."""
    schema, strict = pydantic_to_strict_json_schema(text_format)
    if schema.get("type") != "object" or not strict:
        raise ValueError("text_format must describe a strict-compatible JSON object")
    text: Any = body.get("text")
    if text is None:
        text = cast(Json, {})
    if not is_object(text):
        raise TypeError("text must be a JSON object")
    if "format" in text:
        raise ValueError("text.format and text_format cannot be supplied together")
    body["text"] = {
        **text,
        "format": {
            "type": "json_schema",
            "name": "response",
            "schema": schema,
            "strict": True,
        },
    }


def buffered_delivery(dialect: str, body: Json) -> None:
    """Admit a buffered call's ``stream`` member as the gateway does.

    Messages refuses a non-boolean ``stream``; Responses and Chat serve any value
    but ``true`` as a buffered call, so the embedded decoder never sees it.
    """
    if dialect == MESSAGES:
        if not isinstance(body.get("stream", False), bool):
            raise TypeError("stream must be a bool")
    elif body.get("stream") is not True:
        body.pop("stream", None)


class NativeResource(Resource, Generic[R, E]):
    """Apply one admitted engine path to buffered results, streams and input counts."""

    def __init__(
        self,
        engine: NativeHost,
        owner: AsyncOwner,
        dialect: str,
        decode: Callable[
            [Json, Mapping[str, str] | None, InvocationSecretRegistry],
            Json | CanonicalResponseRequest,
        ],
        # Called with the response, the public model and the egress options.
        encode: Callable[..., Json],
        result: type[R],
        event: type[E],
        projector: Callable[..., Callable[[CanonicalStreamEvent], list[Json]]],
        invocation: tuple[
            Callable[[ModelInvocationResult], Json],
            Callable[[], Callable[[ModelStreamEvent], list[Json]]],
        ]
        | None = None,
        egress: Callable[[Json], Mapping[str, Any]] | None = None,
    ) -> None:
        super().__init__(owner)
        self._engine = engine
        self._dialect = dialect
        self._decode = decode
        self._encode = encode
        self._result = result
        self._event = event
        self._projector = projector
        self._invocation = invocation
        # Request facts a dialect's egress depends on, such as Responses' include.
        self._egress = egress

    @staticmethod
    def _json(value: Any) -> Any:
        if isinstance(value, BaseModel):
            return value.model_dump(exclude_unset=True)
        if isinstance(value, Mapping):
            return {
                key: NativeResource._json(child)
                for key, child in cast(Mapping[str, Any], value).items()
            }
        if isinstance(value, Sequence) and not isinstance(value, (str, bytes, bytearray)):
            return [NativeResource._json(child) for child in cast(Sequence[Any], value)]
        return value

    @staticmethod
    def _body(body: Json) -> Json:
        extras = body.pop("extra_body", {})
        if not is_object(extras):
            raise TypeError("extra_body must be a JSON object")
        overlap = set(extras).intersection({*body, "stream"})
        if overlap:
            raise TypeError(f"extra_body overrides explicit fields: {', '.join(sorted(overlap))}")
        return NativeResource._json({**body, **extras})

    def _controls(self, body: Json) -> tuple[CallOptions | None, Mapping[str, str] | None]:
        options = split_call_options(body)
        headers: Mapping[str, str] | None = body.pop("extra_headers", None)
        if headers and isinstance(self._engine, CompiledEngine):
            # Repeated lines are one list, as a gateway reads them.
            headers = combine_header_lines(headers)
            policy = requested_fidelity(
                headers.get("x-tokedex-fidelity-policy"), options.fidelity if options else None
            )
            if policy is not None:
                options = replace(options or CallOptions(), fidelity=policy)
            # The header pins as a gateway reads it; with the option, only the providers both name.
            header = headers.get(PROVIDER_PIN_HEADER)
            if header is not None:
                pin = call_provider_pin(
                    self._engine.provider_pin_for(options.providers if options else None), header
                )
                options = replace(options or CallOptions(), providers=pin)
            # The order header must name the same list as the option, as a gateway reads it.
            header = headers.get(PROVIDER_ORDER_HEADER)
            if header is not None:
                order = call_provider_order(options.provider_order if options else None, header)
                options = replace(options or CallOptions(), provider_order=order)
        return options, headers

    @Resource.owned_call
    async def _create(self, body: Json, *, deadline: CallDeadline | None = None) -> R:
        options, headers = self._controls(body)
        body = self._body(body)
        if isinstance(self._engine, GatewayHost):
            remote = await self._engine.buffered(
                self._dialect, body, headers, options, deadline=deadline
            )
            return self._result.model_validate(remote.json())
        buffered_delivery(self._dialect, body)
        registry = InvocationSecretRegistry()
        try:
            request = self._decode(body, headers, registry)
            options = replace(options or CallOptions(), secrets=registry)
            provider, observer = "provider", options.on_served

            def served(serving: Served) -> None:
                nonlocal provider
                provider = serving.provider
                if observer is not None:
                    observer(serving)

            options = replace(options, on_served=served)
            output: list[Any] = []
            try:
                if self._invocation is not None:
                    async with closing_stream(
                        self._engine.invoke(request, options, self._dialect)
                    ) as invocations:
                        invocation = await anext(invocations)
                        assert isinstance(invocation, ModelInvocationResult)
                        output = [item for each in invocation.responses for item in each.output]
                        return self._result.model_validate(self._invocation[0](invocation))
                response = await self._engine.create(
                    request, options, dialects=(self._dialect,), deadline=deadline
                )
                output = response.output
                return self._result.model_validate(
                    self._encode(
                        gemini.serving_response(response),
                        body["model"],
                        **self._egress_options(body),
                    )
                )
            except FidelityError as error:
                raise answer_encoding_error(error, request, output, provider)
        finally:
            registry.dispose()

    @Resource.owned_call
    async def _parse(
        self: NativeResource[Response, E], body: Json, text_format: type[T]
    ) -> ParsedResponse[T]:
        model = body["model"]
        cancel = body.get("cancel")
        deadline = CallDeadline(body.get("timeout_ms"), cancel)

        def check() -> None:
            if cancel is not None and cancel.aborted:
                if isinstance(self._engine, GatewayHost):
                    raise asyncio.CancelledError("Gateway request cancelled")
                raise deadline.error("tokedex", model)
            deadline.check("tokedex", model)

        check()
        _set_response_format(body, text_format)
        check()
        response = await self._create(body, deadline=deadline)
        check()
        parsed = ParsedResponse[T].from_response(response, text_format)
        check()
        return parsed

    def _egress_options(self, body: Json) -> Mapping[str, Any]:
        return {} if self._egress is None else self._egress(body)

    def _stream_projector(
        self, model: str, options: Mapping[str, Any]
    ) -> Callable[[CanonicalStreamEvent], list[Json]]:
        encode = self._projector(model, **options)

        def project(event: CanonicalStreamEvent) -> list[Json]:
            if (
                event.type == "response.provider_replay_state.added"
                and event.content_index is not None
                and event.state is not None
                and event.state["type"] == "google.thought_signature"
            ):
                return []
            if event.response is not None:
                event = event.model_copy(
                    update={"response": gemini.serving_response(event.response, streaming=True)}
                )
            return encode(event)

        return project

    def _stream(self, body: Json) -> AsyncStream[E]:
        self._owner.ensure_open()
        options, headers = self._controls(body)
        body = self._body(body)
        body["stream"] = True

        async def events() -> AsyncIterator[E]:
            if isinstance(self._engine, GatewayHost):
                async with closing_stream(
                    self._engine.events(self._dialect, body, headers, options)
                ) as packets:
                    async for packet in packets:
                        yield self._event.model_validate(packet)
                return
            registry = InvocationSecretRegistry()
            answer: StreamedAnswer | None = None
            try:
                request = self._decode(body, headers, registry)
                scoped = replace(options or CallOptions(), secrets=registry)
                answer = StreamedAnswer(request)
                if self._invocation is not None:
                    async with closing_stream(
                        self._engine.invoke(
                            request,
                            scoped,
                            self._dialect,
                            projection=answer.watch(self._invocation[1]),
                        )
                    ) as invocations:
                        async for packet in invocations:
                            for value in getattr(packet, "_public_events"):
                                yield self._event.model_validate(value)
                    return
                async with closing_stream(
                    self._engine.stream(
                        request,
                        scoped,
                        dialects=(self._dialect,),
                        stream_projection=answer.watch(
                            lambda: self._stream_projector(
                                body["model"], self._egress_options(body)
                            )
                        ),
                    )
                ) as stream:
                    async for event in stream:
                        for value in getattr(event, "_public_events"):
                            yield self._event.model_validate(value)
            except FidelityError as error:
                raise answer.reported(error) if answer is not None else error
            finally:
                registry.dispose()

        return self._open_stream(events())

    @Resource.owned_call
    async def _count_tokens(self, body: Json) -> MessageTokenCount:
        controls, headers = self._controls(body)
        body = self._body(body)
        if isinstance(self._engine, GatewayHost):
            remote = await self._engine.buffered(self._dialect, body, headers, controls, count=True)
            result = remote.json()
            result["estimated"] = remote.headers.get("x-tokedex-token-count") == "estimated"
            result.pop("fidelity", None)
            header = remote.headers.get("x-tokedex-fidelity-v1")
            if header is not None:
                try:
                    report = json.loads(header)
                    fidelity_decision_schema.parse(report)
                except (TypeError, ValueError, RecursionError):
                    raise invalid_response("tokedex", body["model"]) from None
                result["fidelity"] = report
            return MessageTokenCount.model_validate(result)
        registry = InvocationSecretRegistry()
        try:
            request = self._decode(body, headers, registry)
            scoped = replace(controls or CallOptions(), secrets=registry)
            input_tokens, estimated, decision = await self._engine.count_tokens(request, scoped)
            result: Json = {"input_tokens": input_tokens, "estimated": estimated}
            if decision is not None:
                result["fidelity"] = decision.model_dump(by_alias=True, exclude_unset=True)
            return MessageTokenCount.model_validate(result)
        finally:
            registry.dispose()
