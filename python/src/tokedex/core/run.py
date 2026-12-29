"""Bounded, buffered multi-step run orchestration.

``chat`` remains the one-turn primitive. ``run`` may make several ordinary
``chat`` calls and execute local tool callbacks between them, so its additional
cost and side effects stay explicit at the call surface.
"""

from __future__ import annotations

import inspect
import json
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any, Generic, Literal, TypeAlias, TypeGuard, TypeVar, overload

from pydantic import BaseModel, ConfigDict
from pydantic.alias_generators import to_camel
from typing_extensions import TypeAliasType

from tokedex.core._internal.schema_failure import reports_failure
from tokedex.core._internal.structured_output import (
    OUTPUT_INSTRUCTION,
    parse_run_output,
    prepare_run_output,
)
from tokedex.core.chat import ChatCallOptions, SleepFn
from tokedex.core.chat_lane import ChatLane, chat_lane
from tokedex.core.errors import (
    ConfigurationError,
    ConfigurationErrorData,
    ToolExecutionError,
    ToolExecutionErrorData,
)
from tokedex.core.hooks import MaybeAsync
from tokedex.core.ir import FidelityDecision, FidelityPolicy
from tokedex.core.provider import CancelToken
from tokedex.core.router import TokedexRouter
from tokedex.core.sinks import sink_warn
from tokedex.core.tools import ToolDef
from tokedex.core.types import (
    AssistantMessage,
    ChatRequest,
    ChatResponse,
    ChatStreamOptions,
    Message,
    ReasoningConfig,
    ToolCall,
    ToolMessage,
    Usage,
    UserMessage,
)

__all__ = [
    "DEFAULT_MAX_STEPS",
    "ExecutedToolCall",
    "OnStep",
    "OutputRunResult",
    "PlainRunResult",
    "RunCompletedResult",
    "RunIncompleteResult",
    "RunMaxStepsResult",
    "RunOptions",
    "RunResult",
    "RunResultWithOutput",
    "RunStep",
    "RunTerminationReason",
    "run",
]

DEFAULT_MAX_STEPS = 10
RunTerminationReason = Literal["completed", "incomplete", "max_steps"]
TOutput = TypeVar("TOutput", bound=BaseModel)


class _RunModel(BaseModel):
    """Immutable result model with the canonical camelCase projection."""

    model_config = ConfigDict(
        frozen=True,
        populate_by_name=True,
        alias_generator=to_camel,
        extra="forbid",
        arbitrary_types_allowed=True,
    )


class ExecutedToolCall(_RunModel):
    """A model-emitted tool call and the callback's raw result."""

    tool_call: ToolCall
    result: Any


class RunStep(_RunModel):
    """One completed model call and any tools it executed, in emitted order."""

    step_number: int
    response: ChatResponse
    tool_calls_executed: list[ExecutedToolCall]


class _RunResultBase(_RunModel):
    final_response: ChatResponse
    steps: list[RunStep]
    messages: list[Message]
    usage: Usage


class RunCompletedResult(_RunResultBase):
    """Base result for a run that reached a natural terminal response."""

    termination_reason: Literal["completed"] = "completed"


class RunIncompleteResult(_RunResultBase):
    """The final response is available for inspection but cannot be replayed or parsed."""

    termination_reason: Literal["incomplete"] = "incomplete"


class RunMaxStepsResult(_RunResultBase):
    """A run that exhausted its model-call budget before finalization."""

    termination_reason: Literal["max_steps"] = "max_steps"


class RunResultWithOutput(RunCompletedResult, Generic[TOutput]):
    """A completed schema run with its validated native Pydantic value."""

    output: TOutput


PlainRunResult: TypeAlias = RunCompletedResult | RunMaxStepsResult | RunIncompleteResult
OutputRunResult = TypeAliasType(
    "OutputRunResult",
    RunResultWithOutput[TOutput] | RunMaxStepsResult | RunIncompleteResult,
    type_params=(TOutput,),
)
RunResult: TypeAlias = PlainRunResult


# ``on_step`` may be sync or async. It is observation-only: failures are logged
# and suppressed after the step has been recorded.
OnStep = Callable[[RunStep], MaybeAsync[None]]


@dataclass(frozen=True)
class RunOptions(Generic[TOutput]):
    """Typed authoring bag for the keyword options accepted by :func:`run`.

    Python keeps the prompt-or-messages input positional, so unlike the
    TypeScript overload this bag does not carry ``messages``.
    """

    tools: Sequence[ToolDef]
    max_steps: int = DEFAULT_MAX_STEPS
    on_step: OnStep | None = None
    output_schema: type[TOutput] | None = None
    output_schema_name: str | None = None
    output_schema_description: str | None = None
    temperature: float | None = None
    top_p: float | None = None
    max_output_tokens: int | None = None
    stream_options: ChatStreamOptions | None = None
    stop_sequences: Sequence[str] | None = None
    reasoning: ReasoningConfig | None = None
    seed: int | None = None
    logprobs: bool | None = None
    top_logprobs: int | None = None
    parallel_tool_calls: bool | None = None
    provider_options: dict[str, dict[str, Any]] | None = None
    extra: dict[str, dict[str, Any]] | None = None
    tags: Sequence[str] | None = None


@overload
async def run(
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
    sleep: SleepFn | None = None,
) -> PlainRunResult: ...


@overload
async def run(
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
    sleep: SleepFn | None = None,
) -> OutputRunResult[TOutput]: ...


async def run(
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
    sleep: SleepFn | None = None,
) -> PlainRunResult | OutputRunResult[TOutput]:
    """Run a bounded, sequential tool-execution loop.

    ``max_steps`` counts model calls. Tools requested by the final permitted
    response still execute and appear in the returned transcript.
    """
    lane = chat_lane(router)
    session = RunSession(
        lane,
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
    )
    call_options = ChatCallOptions(
        cancel=cancel,
        request_id_override=request_id_override,
        fidelity=fidelity,
        admit_fidelity=admit_fidelity,
        sleep=sleep,
    )
    for _ in range(max_steps):
        response = await lane.chat(session.request(), call_options)
        session.accept_response(response)
        if session.phase == "agent" and response.finish_reason == "tool_calls":
            for tool_call in response.tool_calls:
                lane.check_budget()
                prepared_tool = prepare_run_tool(tool_call, session.tools_by_name)
                completed = await invoke_run_tool(prepared_tool)
                lane.check_budget()
                session.accept_tool(completed)
        await session.record_step()
        result = session.advance()
        if result is not None:
            return result
    raise AssertionError("run exhausted its validated step budget without a result")


class RunSession(Generic[TOutput]):
    """Own the shared tool-run transcript, phase transitions and output finalization."""

    def __init__(
        self,
        lane: ChatLane,
        prompt_or_messages: str | Sequence[Message],
        options: RunOptions[TOutput],
        *,
        streaming: bool = False,
    ) -> None:
        surface = "runStream" if streaming else "run"
        if not is_positive_integer(options.max_steps):
            raise ConfigurationError(
                ConfigurationErrorData(
                    subkind="InvalidConfig",
                    message=(
                        f"{surface}: maxSteps must be a positive integer, got {options.max_steps}"
                    ),
                )
            )
        if options.output_schema is None and (
            options.output_schema_name is not None or options.output_schema_description is not None
        ):
            raise ConfigurationError(
                ConfigurationErrorData(
                    subkind="InvalidConfig",
                    message=(
                        f"{surface}: outputSchemaName and outputSchemaDescription "
                        "require outputSchema"
                    ),
                )
            )
        # Preserve validation precedence: streaming checks route availability first;
        # buffered runs prepare the output schema before checking their route.
        if streaming and lane.model is None:
            raise ConfigurationError(
                ConfigurationErrorData(
                    subkind="InvalidConfig",
                    message=f"{surface}: router has no routes",
                )
            )
        self.output = (
            None
            if options.output_schema is None
            else prepare_run_output(
                options.output_schema,
                name=options.output_schema_name,
                description=options.output_schema_description,
            )
        )
        if lane.model is None:
            raise ConfigurationError(
                ConfigurationErrorData(
                    subkind="InvalidConfig",
                    message=f"{surface}: router has no routes",
                )
            )
        self.model = lane.model
        self.options = options
        self.streaming = streaming
        self.tools_by_name = {run_tool.name: run_tool for run_tool in options.tools}
        self.messages: list[Message] = (
            [UserMessage(content=prompt_or_messages)]
            if isinstance(prompt_or_messages, str)
            else list(prompt_or_messages)
        )
        self.usage = Usage(input_tokens=0, output_tokens=0, total_tokens=0)
        self.steps: list[RunStep] = []
        self.phase: Literal["agent", "output"] = "agent"
        self.response: ChatResponse | None = None
        self.executed: list[ExecutedToolCall] = []
        self.tool_messages: list[Message] = []

    def request(self) -> ChatRequest:
        """Build the next model call, retaining each surface's field presence."""
        options = self.options
        phase_options: dict[str, Any] = {}
        if self.phase == "agent":
            phase_options["tools"] = list(options.tools)
        if self.streaming:
            phase_options["tools"] = phase_options.get("tools") or None
            phase_options["response_format"] = None
        if self.phase == "output":
            assert self.output is not None
            phase_options["response_format"] = self.output.response_format
        return ChatRequest(
            model=self.model,
            messages=self.messages,
            temperature=options.temperature,
            top_p=options.top_p,
            max_output_tokens=options.max_output_tokens,
            stream_options=options.stream_options,
            stop_sequences=list(options.stop_sequences)
            if options.stop_sequences is not None
            else None,
            reasoning=options.reasoning,
            seed=options.seed,
            logprobs=options.logprobs,
            top_logprobs=options.top_logprobs,
            parallel_tool_calls=options.parallel_tool_calls,
            provider_options=options.provider_options,
            extra=options.extra,
            tags=list(options.tags) if options.tags is not None else None,
            **phase_options,
        )

    def accept_response(self, response: ChatResponse) -> None:
        """Accumulate model usage and begin a step's ordered tool results."""
        self.response = response
        self.usage = add_run_usage(self.usage, response.usage)
        self.executed = []
        self.tool_messages = []

    def accept_tool(self, completed: ExecutedToolCall) -> None:
        """Serialize each tool result before the next callback can mutate it."""
        self.executed.append(completed)
        self.tool_messages.append(run_tool_result_message(completed))

    async def record_step(self) -> RunStep:
        """Record the completed step and preserve callback/transcript ordering."""
        assert self.response is not None
        step = RunStep(
            step_number=len(self.steps),
            response=self.response,
            tool_calls_executed=self.executed,
        )
        self.steps.append(step)
        if self.streaming:
            self.append_messages()
        await emit_run_step(self.options.on_step, step)
        if not self.streaming:
            self.append_messages()
        return step

    def append_messages(self) -> None:
        """Append the completed assistant turn and already serialized tool results."""
        assert self.response is not None
        if reports_failure(self.response.fidelity):
            return
        self.messages = [
            *self.messages,
            assistant_run_message(self.response),
            *self.tool_messages,
        ]

    def advance(self) -> PlainRunResult | OutputRunResult[TOutput] | None:
        """Finish the run or schedule its next agent/output model call."""
        assert self.response is not None
        if reports_failure(self.response.fidelity):
            return RunIncompleteResult(
                final_response=self.response,
                steps=self.steps,
                messages=self.messages,
                usage=self.usage,
            )
        if self.phase == "output":
            assert self.output is not None
            return RunResultWithOutput[TOutput](
                final_response=self.response,
                steps=self.steps,
                messages=self.messages,
                usage=self.usage,
                termination_reason="completed",
                output=parse_run_output(self.output, self.response.text),
            )
        terminal = self.response.finish_reason != "tool_calls"
        if terminal and self.output is None:
            return RunCompletedResult(
                final_response=self.response,
                steps=self.steps,
                messages=self.messages,
                usage=self.usage,
                termination_reason="completed",
            )
        if len(self.steps) >= self.options.max_steps:
            return RunMaxStepsResult(
                final_response=self.response,
                steps=self.steps,
                messages=self.messages,
                usage=self.usage,
                termination_reason="max_steps",
            )
        if terminal:
            self.messages = [*self.messages, UserMessage(content=OUTPUT_INSTRUCTION)]
            self.phase = "output"
        return None


def assistant_run_message(response: ChatResponse) -> AssistantMessage:
    # A turn the provider did not complete (truncation, a safety stop, a provider
    # failure) has no replay ledger, but its partial content still belongs in the
    # caller's history.
    if response.assistant is not None:
        return response.assistant
    return AssistantMessage(
        content=response.text,
        tool_calls=response.tool_calls if response.tool_calls else None,
        reasoning=response.reasoning,
        reasoning_signature=response.reasoning_signature,
    )


@dataclass(frozen=True)
class PreparedRunTool:
    tool_call: ToolCall
    tool: ToolDef
    validated_args: BaseModel


def prepare_run_tool(
    tool_call: ToolCall,
    tools_by_name: dict[str, ToolDef],
) -> PreparedRunTool:
    run_tool = tools_by_name.get(tool_call.name)
    if run_tool is None:
        raise _tool_error(
            "ToolNotFound",
            tool_call,
            f'run: model called tool "{tool_call.name}" but it was not provided in tools',
        )
    if run_tool.execute is None:
        raise _tool_error(
            "NoExecuteCallback",
            tool_call,
            f'run: tool "{tool_call.name}" has no execute() callback; '
            "cannot execute the run automatically",
        )
    try:
        validated_args = run_tool.parameters.model_validate(tool_call.arguments)
    except Exception as exc:  # noqa: BLE001 - classified at this boundary
        raise _tool_error(
            "ArgValidationFailed",
            tool_call,
            f'run: tool "{tool_call.name}" rejected model arguments: {exc}',
            cause=exc,
        ) from exc
    return PreparedRunTool(
        tool_call=tool_call,
        tool=run_tool,
        validated_args=validated_args,
    )


async def invoke_run_tool(prepared: PreparedRunTool) -> ExecutedToolCall:
    execute = prepared.tool.execute
    if execute is None:  # pragma: no cover - guaranteed by prepare_run_tool
        raise _tool_error(
            "NoExecuteCallback",
            prepared.tool_call,
            f'run: tool "{prepared.tool_call.name}" has no execute() callback; '
            "cannot execute the run automatically",
        )
    try:
        result = execute(prepared.validated_args)
        if inspect.isawaitable(result):
            result = await result
    except Exception as exc:  # noqa: BLE001 - classified at this boundary
        raise _tool_error(
            "ExecuteFailed",
            prepared.tool_call,
            f'run: tool "{prepared.tool_call.name}" threw: {exc}',
            cause=exc,
        ) from exc
    return ExecutedToolCall(tool_call=prepared.tool_call, result=result)


def run_tool_result_message(completed: ExecutedToolCall) -> ToolMessage:
    return ToolMessage(
        tool_call_id=completed.tool_call.id,
        content=_tool_result_text(completed.result),
    )


def _tool_result_text(result: Any) -> str:
    if result is None:
        return ""
    if isinstance(result, str):
        return result
    return json.dumps(result, ensure_ascii=False, separators=(",", ":"))


def add_run_usage(total: Usage, next_usage: Usage) -> Usage:
    optional = {
        name: _sum_optional(getattr(total, name), getattr(next_usage, name))
        for name in (
            "reasoning_output_tokens",
            "cached_input_tokens",
            "cache_creation_input_tokens",
            "image_input_tokens",
            "audio_input_tokens",
        )
    }
    return Usage.model_validate(
        {
            "input_tokens": total.input_tokens + next_usage.input_tokens,
            "output_tokens": total.output_tokens + next_usage.output_tokens,
            "total_tokens": total.total_tokens + next_usage.total_tokens,
            **{name: value for name, value in optional.items() if value is not None},
        }
    )


def _sum_optional(previous: int | None, next_value: int | None) -> int | None:
    if previous is None and next_value is None:
        return None
    return (previous or 0) + (next_value or 0)


def _tool_error(
    subkind: Literal["ToolNotFound", "NoExecuteCallback", "ArgValidationFailed", "ExecuteFailed"],
    tool_call: ToolCall,
    message: str,
    *,
    cause: object | None = None,
) -> ToolExecutionError:
    return ToolExecutionError(
        ToolExecutionErrorData(
            subkind=subkind,
            tool_name=tool_call.name,
            tool_call_id=tool_call.id,
            message=message,
            cause=cause,
        )
    )


async def emit_run_step(on_step: OnStep | None, step: RunStep) -> None:
    if on_step is None:
        return
    try:
        result = on_step(step)
        if inspect.isawaitable(result):
            await result
    except Exception as exc:  # noqa: BLE001 - observer failures are suppressed
        sink_warn("[tokedex] run on_step callback threw — suppressed:", exc)


def is_positive_integer(value: object) -> TypeGuard[int]:
    # Keep the runtime check explicit even though the public annotation is int:
    # untyped callers and decoded conformance data can still supply float/bool.
    return isinstance(value, int) and not isinstance(value, bool) and value >= 1
