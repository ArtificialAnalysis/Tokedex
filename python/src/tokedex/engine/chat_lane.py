"""Private model lane for structured output and bounded tool orchestration."""

from __future__ import annotations

from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from dataclasses import replace
from typing import Any, Protocol

from tokedex.codecs.canonical import (
    CHAT,
    GOOGLE,
    MESSAGES,
    RESPONSES,
    ChatStreamProjector,
    chat_request,
    to_chat,
)
from tokedex.core._internal.schema_failure import (
    failed_report,
    has_call,
    is_schema_failure,
    schema_failure_error,
)
from tokedex.core._internal.streams import closing_stream
from tokedex.core.chat import ChatCallOptions
from tokedex.core.chat_lane import ChatLane, FinalResponse
from tokedex.core.ir import (
    CanonicalResponse,
    CanonicalStreamEvent,
    FidelityDecision,
    FidelityError,
)
from tokedex.core.stream import StreamCallOptions
from tokedex.core.types import ChatDelta, ChatRequest, ChatResponse
from tokedex.engine.runtime import CallDeadline, CallOptions
from tokedex.engine.unrequested_output import StreamedAnswer, answer_encoding_error


class ChatHost(Protocol):
    """Execution operations used by structured output and tool runs."""

    def create(
        self,
        value: Mapping[str, Any],
        options: CallOptions,
        *,
        dialects: tuple[str, ...],
        chat_lane: bool,
    ) -> Awaitable[CanonicalResponse]: ...

    def stream(
        self,
        value: Mapping[str, Any],
        options: CallOptions,
        *,
        dialects: tuple[str, ...],
        chat_lane: bool,
        stream_projection: Callable[[str], Callable[[CanonicalStreamEvent], list[Any]]],
    ) -> AsyncIterator[CanonicalStreamEvent]: ...


def helper_lane(
    engine: ChatHost,
    model: str,
    options: CallOptions | None,
    *,
    deadline: CallDeadline,
    client_dialect_id: str | None = None,
) -> ChatLane:
    """Keep helper semantics on the shared engine with one deadline for the whole run."""
    dialects = (CHAT, RESPONSES, MESSAGES, GOOGLE)
    if client_dialect_id is not None:
        if client_dialect_id not in dialects:
            raise ValueError("unknown helper client_dialect_id")
        dialects = (client_dialect_id,)
    options = options or CallOptions()

    def controls(ctx: ChatCallOptions | StreamCallOptions | None) -> CallOptions:
        return replace(
            options,
            timeout_ms=deadline.remaining_ms(),
            cancel=(ctx.cancel if ctx else None) or options.cancel,
            fidelity=(ctx.fidelity if ctx else None) or options.fidelity,
            admit_fidelity=(ctx.admit_fidelity if ctx else None) or options.admit_fidelity,
        )

    async def call(request: ChatRequest, ctx: ChatCallOptions | None) -> ChatResponse:
        canonical = chat_request(request.model_copy(update={"model": model}))
        response = await engine.create(
            canonical,
            controls(ctx),
            dialects=dialects,
            chat_lane=True,
        )
        if is_schema_failure(response):
            if has_call(response):
                raise schema_failure_error()
            decision = getattr(response, "_fidelity", None) or FidelityDecision(
                policy=controls(ctx).fidelity or "strict"
            )
            setattr(response, "_fidelity", failed_report(decision))
        try:
            return to_chat(response, model)
        except FidelityError as error:
            raise answer_encoding_error(error, canonical, response.output, "tokedex")

    async def events(
        request: ChatRequest,
        ctx: StreamCallOptions | None,
        on_final_response: FinalResponse | None,
    ) -> AsyncIterator[ChatDelta]:
        completed: ChatResponse | None = None
        schema_failed = False
        saw_call = False

        def projection() -> Callable[[CanonicalStreamEvent], list[Any]]:
            projector = ChatStreamProjector()
            first = True

            def project(event: CanonicalStreamEvent) -> list[Any]:
                nonlocal first, completed
                if event.type in {"response.completed", "response.incomplete"}:
                    completed = to_chat(CanonicalResponse.model_validate(event.response), model)
                    decision = getattr(event, "_fidelity", None)
                    if event.response and is_schema_failure(event.response):
                        decision = failed_report(
                            decision or FidelityDecision(policy=controls(ctx).fidelity or "strict")
                        )
                    completed = completed.model_copy(update={"fidelity": decision})
                values: list[Any] = []
                for delta in projector.project(event.model_dump(by_alias=True, exclude_unset=True)):
                    if first:
                        delta = delta.model_copy(
                            update={"fidelity": getattr(event, "_fidelity", None)}
                        )
                        first = False
                    values.append(delta)
                return values

            return project

        canonical = chat_request(request.model_copy(update={"model": model}))
        answer = StreamedAnswer(canonical)
        async with closing_stream(
            engine.stream(
                canonical,
                controls(ctx),
                dialects=dialects,
                chat_lane=True,
                stream_projection=answer.watch(projection),
            )
        ) as stream:
            try:
                async for event in stream:
                    if event.item:
                        saw_call |= event.item["type"] in {"function_call", "custom_tool_call"}
                    if (
                        event.response is not None
                        and is_schema_failure(event.response)
                        and saw_call
                    ):
                        # Read to the end first, so the served turn's usage is still observed.
                        schema_failed = True
                        continue
                    for delta in getattr(event, "_public_events"):
                        yield delta
            except FidelityError as error:
                raise answer.reported(error)
        if schema_failed:
            raise schema_failure_error()
        if completed is not None and on_final_response is not None:
            on_final_response(completed)

    def check_budget() -> None:
        deadline.check("tokedex", model)

    return ChatLane(
        provider="tokedex", model=model, chat=call, stream=events, check_budget=check_budget
    )
