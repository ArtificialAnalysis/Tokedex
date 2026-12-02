"""Buffered and streamed runs retain phase, transcript and callback boundaries."""

from __future__ import annotations

from collections.abc import AsyncIterator

import pytest
from pydantic import BaseModel

from tokedex.core._internal.streams import closing_stream
from tokedex.core.chat import ChatCallOptions
from tokedex.core.chat_lane import ChatLane, FinalResponse
from tokedex.core.provider import CancelToken
from tokedex.core.run import RunStep, run
from tokedex.core.run_stream import run_stream
from tokedex.core.stream import StreamCallOptions
from tokedex.core.tools import tool
from tokedex.core.types import (
    AssistantMessage,
    ChatDelta,
    ChatRequest,
    ChatResponse,
    ChatStreamOptions,
    ToolCall,
    ToolMessage,
    Usage,
)


class Answer(BaseModel):
    answer: str


def _response(text: str, calls: list[ToolCall] | None = None) -> ChatResponse:
    return ChatResponse(
        id="fixture",
        provider="fixture",
        model="fixture",
        text=text,
        finish_reason="tool_calls" if calls else "stop",
        tool_calls=calls or [],
        usage=Usage(input_tokens=1, output_tokens=2, total_tokens=3),
    )


def _lane(responses: list[ChatResponse], requests: list[ChatRequest]) -> ChatLane:
    async def complete(request: ChatRequest, options: ChatCallOptions | None) -> ChatResponse:
        requests.append(request)
        return responses[len(requests) - 1]

    async def stream(
        request: ChatRequest,
        options: StreamCallOptions | None,
        final: FinalResponse | None,
    ) -> AsyncIterator[ChatDelta]:
        response = await complete(request, None)
        yield ChatDelta(
            text=response.text, finish_reason=response.finish_reason, usage=response.usage
        )
        if final is not None:
            final(response)

    return ChatLane(provider="fixture", model="fixture", chat=complete, stream=stream)


@pytest.mark.parametrize("streaming", [False, True])
async def test_output_phase_retains_field_presence_and_callback_transcript_order(
    streaming: bool,
) -> None:
    requests: list[ChatRequest] = []
    lane = _lane([_response("ready"), _response('{"answer":"done"}')], requests)
    steps: list[int] = []

    def observed(step: RunStep) -> None:
        steps.append(step.step_number)
        if step.step_number == 0:
            # Frozen result fields can contain mutable lists. Buffered history
            # is appended after this callback; streaming history precedes it.
            step.response.tool_calls.append(ToolCall(id="observed", name="unused", arguments={}))

    if streaming:
        events = [
            event
            async for event in run_stream(
                lane,
                "hello",
                tools=[],
                output_schema=Answer,
                max_steps=2,
                on_step=observed,
                tags=("fixture-run",),
                stream_options=ChatStreamOptions(include_usage=False),
            )
        ]
        assert [event.phase for event in events if event.type == "model.started"] == [
            "agent",
            "output",
        ]
        terminal = events[-1]
        assert terminal.type == "run.completed"
        result = terminal.result
    else:
        result = await run(
            lane,
            "hello",
            tools=[],
            output_schema=Answer,
            max_steps=2,
            on_step=observed,
            tags=("fixture-run",),
            stream_options=ChatStreamOptions(include_usage=False),
        )
    assert steps == [0, 1]
    assert result.model_dump(by_alias=True, exclude_unset=True)["terminationReason"] == "completed"
    assert result.usage.total_tokens == 6
    assert len(requests) == 2
    assert all(request.tags == ["fixture-run"] for request in requests)
    assert all(
        request.stream_options == ChatStreamOptions(include_usage=False) for request in requests
    )
    assert ("response_format" in requests[0].model_fields_set) is streaming
    assert requests[0].tools == (None if streaming else [])
    assert ("tools" in requests[1].model_fields_set) is streaming
    assert requests[1].tools is None and requests[1].response_format is not None
    assistant = requests[1].messages[1]
    assert isinstance(assistant, AssistantMessage)
    assert bool(assistant.tool_calls) is not streaming


@pytest.mark.parametrize("streaming", [False, True])
async def test_tool_results_are_serialized_before_the_next_callback(streaming: bool) -> None:
    shared = {"value": "first"}

    def execute(arguments: Answer) -> dict[str, str]:
        if arguments.answer == "second":
            shared["value"] = "second"
        return shared

    definition = tool("lookup", "Lookup", parameters=Answer, execute=execute)
    lane = _lane(
        [
            _response(
                "",
                [
                    ToolCall(id="one", name="lookup", arguments={"answer": "first"}),
                    ToolCall(id="two", name="lookup", arguments={"answer": "second"}),
                ],
            )
        ],
        [],
    )
    if streaming:
        events = [event async for event in run_stream(lane, "go", tools=[definition], max_steps=1)]
        terminal = events[-1]
        assert terminal.type == "run.completed"
        result = terminal.result
    else:
        result = await run(lane, "go", tools=[definition], max_steps=1)
    assert result.model_dump(by_alias=True, exclude_unset=True)["terminationReason"] == "max_steps"
    assert [message.content for message in result.messages if isinstance(message, ToolMessage)] == [
        '{"value":"first"}',
        '{"value":"second"}',
    ]
    assert result.steps[0].tool_calls_executed[0].result is shared


async def test_closing_after_agent_step_does_not_start_output_phase() -> None:
    requests: list[ChatRequest] = []
    lane = _lane([_response("ready"), _response('{"answer":"unused"}')], requests)
    async with closing_stream(run_stream(lane, "go", tools=[], output_schema=Answer)) as events:
        async for event in events:
            if event.type == "step.completed":
                break
    assert len(requests) == 1


@pytest.mark.parametrize("cancel_before_read", [False, True])
async def test_stream_validation_is_lazy_and_cancellation_precedes_invalid_options(
    cancel_before_read: bool,
) -> None:
    requests: list[ChatRequest] = []
    lane = _lane([], requests)
    token = CancelToken()
    # Opening an iterator must not validate or dispatch. Cancellation arriving
    # before its first read still wins over the invalid step limit.
    events = run_stream(lane, "hello", tools=[], max_steps=0, cancel=token)
    assert requests == []
    if cancel_before_read:
        token.abort()
    terminal = await anext(events)
    if cancel_before_read:
        assert terminal.type == "run.cancelled"
    else:
        assert terminal.type == "run.failed"
        assert terminal.error.kind == "Configuration"
        assert "maxSteps must be a positive integer" in terminal.error.message
    with pytest.raises(StopAsyncIteration):
        await anext(events)
    assert requests == []
