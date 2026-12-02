"""Focused unit coverage for the bounded ``run`` orchestration surface."""

from __future__ import annotations

from collections.abc import Sequence

from pydantic import BaseModel

import tokedex.core as core
from tokedex.core.capabilities import ProviderCapability
from tokedex.core.provider import RequestContext
from tokedex.core.router import Route, create_router
from tokedex.core.run import RunStep, run
from tokedex.core.sinks import set_warn_logger
from tokedex.core.tools import tool
from tokedex.core.types import (
    ChatRequest,
    ChatResponse,
    FinishReason,
    ToolCall,
    ToolMessage,
    Usage,
    UserMessage,
)


class _ScriptedProvider:
    def __init__(self, responses: Sequence[ChatResponse]) -> None:
        self.name = "scripted"
        self.capabilities: frozenset[ProviderCapability] = frozenset()
        self.responses = list(responses)
        self.call_count = 0
        self.requests: list[ChatRequest] = []

    async def chat(self, req: ChatRequest, ctx: RequestContext) -> ChatResponse:
        del ctx
        index = self.call_count
        self.call_count += 1
        self.requests.append(req)
        if index >= len(self.responses):
            raise AssertionError("scripted response budget exhausted")
        return self.responses[index]


class _ValueArgs(BaseModel):
    value: str


def _response(
    *,
    id: str,
    finish_reason: FinishReason = "stop",
    text: str = "",
    tool_calls: Sequence[ToolCall] = (),
    usage: Usage | None = None,
) -> ChatResponse:
    return ChatResponse(
        id=id,
        provider="scripted",
        model="model-1",
        text=text,
        tool_calls=list(tool_calls),
        finish_reason=finish_reason,
        usage=usage or Usage(input_tokens=1, output_tokens=1, total_tokens=2),
    )


def _router(provider: _ScriptedProvider) -> core.TokedexRouter:
    return create_router(routes=[Route(provider=provider, model="model-1")])


async def test_returns_replayable_result_and_aggregates_every_usage_dimension() -> None:
    raw_result = {"value": "ok"}

    async def execute(arguments: _ValueArgs) -> dict[str, str]:
        assert arguments.value == "x"
        return raw_result

    execute_tool = tool("echo", "Echo", parameters=_ValueArgs, execute=execute)
    provider = _ScriptedProvider(
        [
            _response(
                id="r1",
                finish_reason="tool_calls",
                tool_calls=[ToolCall(id="c1", name="echo", arguments={"value": "x"})],
                usage=Usage(
                    input_tokens=2,
                    output_tokens=3,
                    total_tokens=5,
                    reasoning_output_tokens=1,
                    cached_input_tokens=2,
                    image_input_tokens=3,
                ),
            ),
            _response(
                id="r2",
                text="done",
                usage=Usage(
                    input_tokens=4,
                    output_tokens=5,
                    total_tokens=9,
                    cache_creation_input_tokens=6,
                    audio_input_tokens=7,
                ),
            ),
        ]
    )

    result = await run(
        _router(provider),
        [UserMessage(content="go")],
        tools=[execute_tool],
        stream_options=core.ChatStreamOptions(include_usage=False),
    )

    assert all(
        request.stream_options == core.ChatStreamOptions(include_usage=False)
        for request in provider.requests
    )
    assert result.final_response.id == "r2"
    assert result.termination_reason == "completed"
    assert [step.step_number for step in result.steps] == [0, 1]
    assert result.steps[0].tool_calls_executed[0].result is raw_result
    assert [message.role for message in result.messages] == [
        "user",
        "assistant",
        "tool",
        "assistant",
    ]
    tool_message = result.messages[2]
    assert isinstance(tool_message, ToolMessage)
    assert tool_message.content == '{"value":"ok"}'
    assert result.messages[-1].content == "done"
    assert result.usage == Usage(
        input_tokens=6,
        output_tokens=8,
        total_tokens=14,
        reasoning_output_tokens=1,
        cached_input_tokens=2,
        cache_creation_input_tokens=6,
        image_input_tokens=3,
        audio_input_tokens=7,
    )


async def test_max_steps_executes_last_tools_and_returns_tool_terminated_transcript() -> None:
    execute_tool = tool(
        "echo",
        "Echo",
        parameters=_ValueArgs,
        execute=lambda arguments: arguments.value,
    )
    provider = _ScriptedProvider(
        [
            _response(
                id="r1",
                finish_reason="tool_calls",
                tool_calls=[ToolCall(id="c1", name="echo", arguments={"value": "one"})],
            ),
            _response(
                id="r2",
                finish_reason="tool_calls",
                tool_calls=[ToolCall(id="c2", name="echo", arguments={"value": "two"})],
            ),
        ]
    )

    result = await run(_router(provider), "go", tools=[execute_tool], max_steps=2)

    assert result.termination_reason == "max_steps"
    assert result.final_response.id == "r2"
    assert provider.call_count == 2
    assert isinstance(result.messages[-1], ToolMessage)
    assert result.messages[-1].content == "two"


async def test_forwards_every_portable_generation_option() -> None:
    provider = _ScriptedProvider([_response(id="r1", text="done")])
    reasoning = core.ReasoningConfig(effort="high", budget_tokens=123)

    await run(
        _router(provider),
        "go",
        tools=[],
        temperature=0.2,
        top_p=0.8,
        max_output_tokens=99,
        stop_sequences=["stop"],
        reasoning=reasoning,
        seed=7,
        logprobs=True,
        top_logprobs=4,
        parallel_tool_calls=False,
        provider_options={"openai": {"service_tier": "flex"}},
        extra={"openai": {"x": 1}},
        tags=["run"],
    )

    request = provider.requests[0]
    assert request.model == "model-1"
    assert request.temperature == 0.2
    assert request.top_p == 0.8
    assert request.max_output_tokens == 99
    assert request.stop_sequences == ["stop"]
    assert request.reasoning == reasoning
    assert request.seed == 7
    assert request.logprobs is True
    assert request.top_logprobs == 4
    assert request.parallel_tool_calls is False
    assert request.provider_options == {"openai": {"service_tier": "flex"}}
    assert request.extra == {"openai": {"x": 1}}
    assert request.tags == ["run"]


async def test_prompt_string_becomes_user_message_and_terminal_assistant_is_appended() -> None:
    provider = _ScriptedProvider([_response(id="r1", text="hello")])
    result = await run(_router(provider), "say hello", tools=[])

    assert [(message.role, message.content) for message in provider.requests[0].messages] == [
        ("user", "say hello")
    ]
    assert [(message.role, message.content) for message in result.messages] == [
        ("user", "say hello"),
        ("assistant", "hello"),
    ]


async def test_on_step_accepts_async_callback_and_suppresses_callback_errors() -> None:
    provider = _ScriptedProvider([_response(id="r1", text="done")])
    observed: list[RunStep] = []
    warnings: list[tuple[str, object]] = []

    async def on_step(step: RunStep) -> None:
        observed.append(step)
        raise RuntimeError("observer failed")

    restore = set_warn_logger(lambda message, error: warnings.append((message, error)))
    try:
        result = await run(_router(provider), "go", tools=[], on_step=on_step)
    finally:
        restore()

    assert result.termination_reason == "completed"
    assert observed == result.steps
    assert any("run on_step callback threw" in message for message, _ in warnings)


async def test_none_tool_result_becomes_empty_tool_message() -> None:
    execute_tool = tool(
        "void",
        "Return nothing",
        parameters=_ValueArgs,
        execute=lambda arguments: None,
    )
    provider = _ScriptedProvider(
        [
            _response(
                id="r1",
                finish_reason="tool_calls",
                tool_calls=[ToolCall(id="c1", name="void", arguments={"value": "x"})],
            ),
            _response(id="r2", text="done"),
        ]
    )

    result = await run(_router(provider), "go", tools=[execute_tool])
    tool_message = result.messages[2]
    assert isinstance(tool_message, ToolMessage)
    assert tool_message.content == ""
