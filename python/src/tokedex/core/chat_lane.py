"""One-model Chat execution shared by structured output and tool orchestration."""

from __future__ import annotations

from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass

from tokedex.core._internal.run_stream_call import run_stream_call
from tokedex.core.chat import ChatCallOptions, chat
from tokedex.core.router import TokedexRouter
from tokedex.core.stream import StreamCallOptions
from tokedex.core.types import ChatDelta, ChatRequest, ChatResponse

FinalResponse = Callable[[ChatResponse], None]


def _unbounded() -> None:
    return None


@dataclass(frozen=True)
class ChatLane:
    """Chat entry points: a unary `chat` callable and a streaming `stream` callable, plus the
    provider and model names used to label them and a check that the call has time left.
    """

    provider: str
    model: str | None
    chat: Callable[[ChatRequest, ChatCallOptions | None], Awaitable[ChatResponse]]
    # Python async generators cannot return a value. The callback delivers the
    # authoritative completed response only after the iterator closes naturally.
    stream: Callable[
        [ChatRequest, StreamCallOptions | None, FinalResponse | None], AsyncIterator[ChatDelta]
    ]
    # Raises once the call this lane serves has no time left. A run asks around each
    # tool, because a tool can outlast the budget with no model call left to notice.
    check_budget: Callable[[], None] = _unbounded


def chat_lane(source: TokedexRouter | ChatLane) -> ChatLane:
    """Return `source` unchanged if it is already a `ChatLane`; otherwise wrap a router as a lane
    whose calls run through all of its routes, with failover (and retries for unary calls). Only
    the lane's labels come from the first route (provider `unknown`, model `None` if no routes).
    """
    if isinstance(source, ChatLane):
        return source
    route = source.routes[0] if source.routes else None

    async def call(request: ChatRequest, options: ChatCallOptions | None = None) -> ChatResponse:
        options = options or ChatCallOptions()
        return await chat(
            source,
            request,
            cancel=options.cancel,
            tags=options.tags,
            request_id_override=options.request_id_override,
            sleep=options.sleep,
            fidelity=options.fidelity,
            admit_fidelity=options.admit_fidelity,
        )

    def events(
        request: ChatRequest,
        options: StreamCallOptions | None = None,
        on_final_response: FinalResponse | None = None,
    ) -> AsyncIterator[ChatDelta]:
        return run_stream_call(
            source, request, options or StreamCallOptions(), on_final_response=on_final_response
        )

    return ChatLane(
        provider=route.provider.name if route else "unknown",
        model=route.model if route else None,
        chat=call,
        stream=events,
    )


__all__ = ["ChatLane", "chat_lane"]
