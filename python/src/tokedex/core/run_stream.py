"""Typed streaming counterpart to :func:`tokedex.core.run.run`."""

from __future__ import annotations

import json
from collections.abc import AsyncIterator, Callable, Sequence
from dataclasses import dataclass, field
from typing import Annotated, Any, Generic, Literal, TypeAlias, TypeVar, overload

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel
from typing_extensions import TypeAliasType

from tokedex.core._internal.streams import closing_stream
from tokedex.core.chat_lane import ChatLane, chat_lane
from tokedex.core.errors import (
    ConfigurationError,
    ConfigurationErrorData,
    NetworkError,
    NetworkErrorData,
    RouterError,
    RouterErrorData,
    ToolExecutionError,
)
from tokedex.core.ir import FidelityDecision, FidelityPolicy
from tokedex.core.provider import CancelToken
from tokedex.core.router import TokedexRouter
from tokedex.core.run import (
    DEFAULT_MAX_STEPS,
    OnStep,
    OutputRunResult,
    PlainRunResult,
    RunOptions,
    RunResult,
    RunSession,
    RunStep,
    invoke_run_tool,
    prepare_run_tool,
)
from tokedex.core.stream import StreamCallOptions
from tokedex.core.tools import ToolDef
from tokedex.core.types import (
    ChatDelta,
    ChatRequest,
    ChatResponse,
    ChatStreamOptions,
    Message,
    ReasoningConfig,
    ToolCall,
)

__all__ = [
    "AnyRunEvent",
    "PlainRunEvent",
    "RunCancelledEvent",
    "RunCompletedEvent",
    "RunEvent",
    "RunFailedEvent",
    "RunModelDeltaEvent",
    "RunModelPhase",
    "RunModelStartedEvent",
    "RunStepCompletedEvent",
    "RunToolCompletedEvent",
    "RunToolFailedEvent",
    "RunToolStartedEvent",
    "run_stream",
]

TOutput = TypeVar("TOutput", bound=BaseModel)
TResult_co = TypeVar("TResult_co", bound=RunResult, covariant=True)
RunModelPhase = Literal["agent", "output"]


class _RunEventModel(BaseModel):
    model_config = ConfigDict(
        frozen=True,
        populate_by_name=True,
        alias_generator=to_camel,
        extra="forbid",
        arbitrary_types_allowed=True,
    )


class RunModelStartedEvent(_RunEventModel):
    """Run stream event: a model call began in the given step, in the `agent` or `output` phase."""

    type: Literal["model.started"] = "model.started"
    step_number: int
    phase: RunModelPhase


class RunModelDeltaEvent(_RunEventModel):
    """Run stream event: a streamed delta from the model call in the given step and phase."""

    type: Literal["model.delta"] = "model.delta"
    step_number: int
    phase: RunModelPhase
    delta: ChatDelta


class RunToolStartedEvent(_RunEventModel):
    """Run stream event: a tool call the model requested began executing."""

    type: Literal["tool.started"] = "tool.started"
    step_number: int
    tool_call: ToolCall


class RunToolCompletedEvent(_RunEventModel):
    """Run stream event: a tool call finished and produced `result`."""

    type: Literal["tool.completed"] = "tool.completed"
    step_number: int
    tool_call: ToolCall
    result: Any


class RunToolFailedEvent(_RunEventModel):
    """Run stream event: a tool call failed with `error`."""

    type: Literal["tool.failed"] = "tool.failed"
    step_number: int
    tool_call: ToolCall
    error: RouterErrorData


class RunStepCompletedEvent(_RunEventModel):
    """Run stream event: a step finished; `step` is its record."""

    type: Literal["step.completed"] = "step.completed"
    step: RunStep


class RunCompletedEvent(_RunEventModel, Generic[TResult_co]):
    """Terminal run stream event: the run ended normally with `result`, either completed or
    stopped at the step limit (see `result.termination_reason`).
    """

    type: Literal["run.completed"] = "run.completed"
    result: TResult_co


class RunFailedEvent(_RunEventModel):
    """Terminal run stream event: the run ended with `error`."""

    type: Literal["run.failed"] = "run.failed"
    error: RouterErrorData


class RunCancelledEvent(_RunEventModel):
    """Terminal run stream event: the run was cancelled; `error` describes the cancellation."""

    type: Literal["run.cancelled"] = "run.cancelled"
    error: RouterErrorData


PlainRunEvent: TypeAlias = Annotated[
    RunModelStartedEvent
    | RunModelDeltaEvent
    | RunToolStartedEvent
    | RunToolCompletedEvent
    | RunToolFailedEvent
    | RunStepCompletedEvent
    | RunCompletedEvent[PlainRunResult]
    | RunFailedEvent
    | RunCancelledEvent,
    Field(discriminator="type"),
]
RunEvent = TypeAliasType(
    "RunEvent",
    Annotated[
        RunModelStartedEvent
        | RunModelDeltaEvent
        | RunToolStartedEvent
        | RunToolCompletedEvent
        | RunToolFailedEvent
        | RunStepCompletedEvent
        | RunCompletedEvent[OutputRunResult[TOutput]]
        | RunFailedEvent
        | RunCancelledEvent,
        Field(discriminator="type"),
    ],
    type_params=(TOutput,),
)
AnyRunEvent: TypeAlias = Annotated[
    RunModelStartedEvent
    | RunModelDeltaEvent
    | RunToolStartedEvent
    | RunToolCompletedEvent
    | RunToolFailedEvent
    | RunStepCompletedEvent
    | RunCompletedEvent[RunResult]
    | RunFailedEvent
    | RunCancelledEvent,
    Field(discriminator="type"),
]


@overload
def run_stream(
    router: TokedexRouter | ChatLane,
    prompt_or_messages: str | Sequence[Message],
    /,
    *,
    tools: Sequence[ToolDef],
    max_steps: int = DEFAULT_MAX_STEPS,
    on_step: OnStep | None = None,
    output_schema: None = None,
    output_schema_name: str | None = None,
    output_schema_description: str | None = None,
    temperature: float | None = None,
    top_p: float | None = None,
    max_output_tokens: int | None = None,
    stream_options: ChatStreamOptions | None = None,
    stop_sequences: Sequence[str] | None = None,
    reasoning: ReasoningConfig | None = None,
    seed: int | None = None,
    logprobs: bool | None = None,
    top_logprobs: int | None = None,
    parallel_tool_calls: bool | None = None,
    provider_options: dict[str, dict[str, Any]] | None = None,
    extra: dict[str, dict[str, Any]] | None = None,
    tags: Sequence[str] | None = None,
    cancel: CancelToken | None = None,
    request_id_override: str | None = None,
    fidelity: FidelityPolicy | None = None,
    admit_fidelity: Callable[[FidelityDecision], Any] | None = None,
) -> AsyncIterator[PlainRunEvent]: ...


@overload
def run_stream(
    router: TokedexRouter | ChatLane,
    prompt_or_messages: str | Sequence[Message],
    /,
    *,
    tools: Sequence[ToolDef],
    output_schema: type[TOutput],
    max_steps: int = DEFAULT_MAX_STEPS,
    on_step: OnStep | None = None,
    output_schema_name: str | None = None,
    output_schema_description: str | None = None,
    temperature: float | None = None,
    top_p: float | None = None,
    max_output_tokens: int | None = None,
    stream_options: ChatStreamOptions | None = None,
    stop_sequences: Sequence[str] | None = None,
    reasoning: ReasoningConfig | None = None,
    seed: int | None = None,
    logprobs: bool | None = None,
    top_logprobs: int | None = None,
    parallel_tool_calls: bool | None = None,
    provider_options: dict[str, dict[str, Any]] | None = None,
    extra: dict[str, dict[str, Any]] | None = None,
    tags: Sequence[str] | None = None,
    cancel: CancelToken | None = None,
    request_id_override: str | None = None,
    fidelity: FidelityPolicy | None = None,
    admit_fidelity: Callable[[FidelityDecision], Any] | None = None,
) -> AsyncIterator[RunEvent[TOutput]]: ...


def run_stream(
    router: TokedexRouter | ChatLane,
    prompt_or_messages: str | Sequence[Message],
    /,
    *,
    tools: Sequence[ToolDef],
    max_steps: int = DEFAULT_MAX_STEPS,
    on_step: OnStep | None = None,
    output_schema: type[TOutput] | None = None,
    output_schema_name: str | None = None,
    output_schema_description: str | None = None,
    temperature: float | None = None,
    top_p: float | None = None,
    max_output_tokens: int | None = None,
    stream_options: ChatStreamOptions | None = None,
    stop_sequences: Sequence[str] | None = None,
    reasoning: ReasoningConfig | None = None,
    seed: int | None = None,
    logprobs: bool | None = None,
    top_logprobs: int | None = None,
    parallel_tool_calls: bool | None = None,
    provider_options: dict[str, dict[str, Any]] | None = None,
    extra: dict[str, dict[str, Any]] | None = None,
    tags: Sequence[str] | None = None,
    cancel: CancelToken | None = None,
    request_id_override: str | None = None,
    fidelity: FidelityPolicy | None = None,
    admit_fidelity: Callable[[FidelityDecision], Any] | None = None,
) -> AsyncIterator[AnyRunEvent]:
    """Open a multi-step run event stream.

    Tool arguments and model text are observable as deltas, but tools execute
    only after a model stream closes and a complete canonical call exists.
    """
    return _run_stream_generator(
        chat_lane(router),
        prompt_or_messages,
        RunOptions(
            tools=tools,
            max_steps=max_steps,
            on_step=on_step,
            output_schema=output_schema,
            output_schema_name=output_schema_name,
            output_schema_description=output_schema_description,
            temperature=temperature,
            top_p=top_p,
            max_output_tokens=max_output_tokens,
            stream_options=stream_options,
            stop_sequences=stop_sequences,
            reasoning=reasoning,
            seed=seed,
            logprobs=logprobs,
            top_logprobs=top_logprobs,
            parallel_tool_calls=parallel_tool_calls,
            provider_options=provider_options,
            extra=extra,
            tags=tags,
        ),
        cancel=cancel,
        request_id_override=request_id_override,
        fidelity=fidelity,
        admit_fidelity=admit_fidelity,
    )


async def _run_stream_generator(
    router: ChatLane,
    prompt_or_messages: str | Sequence[Message],
    options: RunOptions[TOutput],
    *,
    cancel: CancelToken | None,
    request_id_override: str | None,
    fidelity: FidelityPolicy | None,
    admit_fidelity: Callable[[FidelityDecision], Any] | None,
) -> AsyncIterator[AnyRunEvent]:
    token = cancel if cancel is not None else CancelToken()
    try:
        _check_cancel(router, token)
        session = RunSession(router, prompt_or_messages, options, streaming=True)
        call_options = StreamCallOptions(
            cancel=token,
            tags=options.tags,
            request_id_override=request_id_override,
            fidelity=fidelity,
            admit_fidelity=admit_fidelity,
        )

        for step_number in range(options.max_steps):
            if session.phase == "agent":
                _check_cancel(router, token)
            request = session.request()
            streamed = _StreamedModelStep()
            async with closing_stream(
                _model_step_events(
                    router,
                    request,
                    call_options,
                    step_number=step_number,
                    phase=session.phase,
                    streamed=streamed,
                )
            ) as active_stream:
                async for event in active_stream:
                    yield event
            response = streamed.require_response()
            _assert_complete_tool_stream(response, streamed.tool_fragments)
            session.accept_response(response)

            if session.phase == "agent" and response.finish_reason == "tool_calls":
                for tool_call in response.tool_calls:
                    _check_cancel(router, token)
                    try:
                        prepared_tool = prepare_run_tool(tool_call, session.tools_by_name)
                    except ToolExecutionError as exc:
                        yield RunToolFailedEvent(
                            step_number=step_number,
                            tool_call=tool_call,
                            error=exc.data,
                        )
                        yield RunFailedEvent(error=exc.data)
                        return

                    yield RunToolStartedEvent(step_number=step_number, tool_call=tool_call)
                    try:
                        completed = await invoke_run_tool(prepared_tool)
                        _check_cancel(router, token)
                    except ToolExecutionError as exc:
                        if token.aborted:
                            raise _cancellation_error(router) from exc
                        yield RunToolFailedEvent(
                            step_number=step_number,
                            tool_call=tool_call,
                            error=exc.data,
                        )
                        yield RunFailedEvent(error=exc.data)
                        return
                    session.accept_tool(completed)
                    yield RunToolCompletedEvent(
                        step_number=step_number,
                        tool_call=tool_call,
                        result=completed.result,
                    )

            step = await session.record_step()
            yield RunStepCompletedEvent(step=step)
            result = session.advance()
            if result is not None:
                yield RunCompletedEvent(result=result)
                return
    except RouterError as exc:
        if _is_cancellation(exc.data, token):
            yield RunCancelledEvent(error=_cancellation_error(router).data)
            return
        yield RunFailedEvent(error=exc.data)


@dataclass
class _StreamedModelStep:
    response: ChatResponse | None = None
    tool_fragments: dict[int, _ToolFragments] = field(
        default_factory=lambda: dict[int, _ToolFragments]()
    )

    def accumulate_tool_fragment(self, delta: ChatDelta) -> None:
        fragment = delta.tool_call_delta
        if fragment is None:
            return
        current = self.tool_fragments.setdefault(fragment.index, _ToolFragments())
        if fragment.id is not None:
            current.id = fragment.id
        if fragment.name is not None:
            current.name = fragment.name
        if fragment.arguments_chunk is not None:
            current.arguments_buffer += fragment.arguments_chunk

    def require_response(self) -> ChatResponse:
        if self.response is None:
            raise ConfigurationError(
                ConfigurationErrorData(
                    subkind="Other",
                    message="runStream: model stream closed without a final response",
                )
            )
        return self.response


async def _model_step_events(
    router: ChatLane,
    request: ChatRequest,
    options: StreamCallOptions,
    *,
    step_number: int,
    phase: RunModelPhase,
    streamed: _StreamedModelStep,
) -> AsyncIterator[AnyRunEvent]:
    yield RunModelStartedEvent(step_number=step_number, phase=phase)

    def capture(response: ChatResponse) -> None:
        streamed.response = response

    iterator = router.stream(request, options, capture)
    async with closing_stream(iterator) as active_stream:
        async for delta in active_stream:
            streamed.accumulate_tool_fragment(delta)
            yield RunModelDeltaEvent(step_number=step_number, phase=phase, delta=delta)


@dataclass
class _ToolFragments:
    id: str | None = None
    name: str | None = None
    arguments_buffer: str = ""


def _assert_complete_tool_stream(
    response: ChatResponse, tool_fragments: dict[int, _ToolFragments]
) -> None:
    for index in sorted(tool_fragments):
        fragment = tool_fragments[index]
        missing: list[str] = []
        if fragment.id is None:
            missing.append("id")
        if fragment.name is None:
            missing.append("name")
        if fragment.arguments_buffer:
            try:
                json.loads(fragment.arguments_buffer)
            except (json.JSONDecodeError, ValueError):
                missing.append("valid JSON arguments")
        if missing:
            _raise_malformed_tool_call(f"indexed tool call {index} is missing {', '.join(missing)}")

    if response.finish_reason == "tool_calls" and not tool_fragments and not response.tool_calls:
        _raise_malformed_tool_call(
            "finishReason was tool_calls but no complete indexed tool call was emitted"
        )


def _raise_malformed_tool_call(reason: str) -> None:
    raise ConfigurationError(
        ConfigurationErrorData(
            subkind="ProviderAuthorBug",
            message=(
                f"runStream: provider stream ended without a complete canonical tool call: {reason}"
            ),
        )
    )


def _check_cancel(router: ChatLane, cancel: CancelToken) -> None:
    if cancel.aborted:
        raise _cancellation_error(router)
    router.check_budget()


def _cancellation_error(router: ChatLane) -> NetworkError:
    return NetworkError(
        NetworkErrorData(
            subkind="Abort",
            provider=router.provider,
            model=router.model or "unknown",
            message="runStream: cancelled",
        )
    )


def _is_cancellation(error: RouterErrorData, cancel: CancelToken) -> bool:
    return cancel.aborted or (error.kind == "Network" and error.subkind == "Abort")
