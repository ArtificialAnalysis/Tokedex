"""Opt-in, bounded tool execution for synchronous and asynchronous SDK clients."""

from __future__ import annotations

from collections.abc import AsyncIterator, Callable, Coroutine, Sequence
from typing import Any, TypeVar, cast, overload

from pydantic import BaseModel
from typing_extensions import Unpack

from tokedex.core._internal.streams import closing_stream
from tokedex.core.chat import SleepFn
from tokedex.core.chat_lane import ChatLane
from tokedex.core.ir import (
    FidelityDecision,
    FidelityPolicy,
)
from tokedex.core.provider import CancelToken
from tokedex.core.run import OnStep, OutputRunResult, PlainRunResult, run
from tokedex.core.run_stream import PlainRunEvent, RunEvent, run_stream
from tokedex.core.tools import ToolDef
from tokedex.core.types import (
    ChatStreamOptions,
    Message,
    ReasoningConfig,
)
from tokedex.engine.admission import FidelityAdmission
from tokedex.engine.chat_lane import helper_lane
from tokedex.engine.runtime import CallDeadline
from tokedex.sdk._chat_options import validate_run_controls
from tokedex.sdk._native_resource import NativeHost
from tokedex.sdk._not_given import NOT_GIVEN, NotGiven
from tokedex.sdk._request_options import (
    BufferedRunCoreOptions,
    BufferedRunKeywordOptions,
    ChatReasoningInput,
    ChatStreamInput,
    ClientDialectId,
    PromptInput,
    RunCoreOptions,
    RunKeywordOptions,
    helper_keywords,
    split_call_options,
)
from tokedex.sdk._resources import Resource
from tokedex.sdk._streams import AsyncOwner, AsyncStream
from tokedex.sdk._sync import SyncRuntime, SyncStream
from tokedex.sdk.async_router import AsyncRouter
from tokedex.sdk.router import Router

T = TypeVar("T", bound=BaseModel)


class _ToolExecution(Resource):
    """Execute bounded tool workflows under the client's shared lifecycle owner."""

    def __init__(self, engine: NativeHost, owner: AsyncOwner) -> None:
        self._engine = engine
        super().__init__(owner)

    def _lane(self, model: str, options: dict[str, Any]) -> ChatLane:
        call_options = split_call_options(options)
        if call_options is not None:
            options.setdefault("cancel", call_options.cancel)
        deadline = (
            CallDeadline(call_options.timeout_ms, call_options.cancel)
            if call_options
            else CallDeadline(None)
        )
        return helper_lane(
            self._engine,
            model,
            call_options,
            deadline=deadline,
            client_dialect_id=options.pop("client_dialect_id", None),
        )

    @Resource.owned_call
    async def create(
        self,
        prompt_or_messages: PromptInput,
        *,
        model: str,
        tools: Sequence[ToolDef],
        output_schema: type[T] | None = None,
        stream_options: ChatStreamInput = None,
        reasoning: ChatReasoningInput = None,
        **keywords: Unpack[BufferedRunKeywordOptions],
    ) -> PlainRunResult | OutputRunResult[T]:
        """Run the tool loop and return its buffered result."""
        options: dict[str, Any] = dict(keywords)
        validate_run_controls(stream_options=stream_options, reasoning=reasoning)
        lane = self._lane(model, options)
        core_options = cast(BufferedRunCoreOptions, options)
        return await run(
            lane,
            cast("str | Sequence[Message]", prompt_or_messages),
            tools=tools,
            output_schema=output_schema,
            stream_options=cast("ChatStreamOptions | None", stream_options),
            reasoning=cast("ReasoningConfig | None", reasoning),
            **core_options,
        )

    def stream(
        self,
        prompt_or_messages: PromptInput,
        *,
        model: str,
        tools: Sequence[ToolDef],
        output_schema: type[T] | None = None,
        stream_options: ChatStreamInput = None,
        reasoning: ChatReasoningInput = None,
        **keywords: Unpack[RunKeywordOptions],
    ) -> AsyncStream[PlainRunEvent | RunEvent[T]]:
        """Run the tool loop as a stream of typed lifecycle events."""
        self._owner.ensure_open()
        options: dict[str, Any] = dict(keywords)

        async def events() -> AsyncIterator[PlainRunEvent | RunEvent[T]]:
            # The shared helper budget starts when this pull-driven stream starts.
            validate_run_controls(stream_options=stream_options, reasoning=reasoning)
            lane = self._lane(model, options)
            core_options = cast(RunCoreOptions, options)
            async with closing_stream(
                run_stream(
                    lane,
                    cast("str | Sequence[Message]", prompt_or_messages),
                    tools=tools,
                    output_schema=output_schema,
                    stream_options=cast("ChatStreamOptions | None", stream_options),
                    reasoning=cast("ReasoningConfig | None", reasoning),
                    **core_options,
                )
            ) as active_stream:
                async for event in active_stream:
                    yield event

        return self._open_stream(events())


def _tool_context(router: Router | AsyncRouter) -> tuple[_ToolExecution, SyncRuntime | None]:
    # Both client types share one async engine. The sync client additionally owns its event loop.
    if isinstance(router, Router):
        client, runtime = router._async, router._runtime  # pyright: ignore[reportPrivateUsage]
    else:
        client, runtime = router, None
    return _ToolExecution(client._engine, client._owner), runtime  # pyright: ignore[reportPrivateUsage]


@overload
def run_tools(
    router: Router,
    prompt_or_messages: PromptInput,
    *,
    model: str,
    tools: Sequence[ToolDef],
    output_schema: type[T],
    stream_options: ChatStreamInput = None,
    reasoning: ChatReasoningInput = None,
    **options: Unpack[BufferedRunKeywordOptions],
) -> OutputRunResult[T]: ...


@overload
def run_tools(
    router: Router,
    prompt_or_messages: PromptInput,
    *,
    model: str,
    tools: Sequence[ToolDef],
    output_schema: None = None,
    stream_options: ChatStreamInput = None,
    reasoning: ChatReasoningInput = None,
    **options: Unpack[BufferedRunKeywordOptions],
) -> PlainRunResult: ...


@overload
def run_tools(
    router: AsyncRouter,
    prompt_or_messages: PromptInput,
    *,
    model: str,
    tools: Sequence[ToolDef],
    output_schema: type[T],
    stream_options: ChatStreamInput = None,
    reasoning: ChatReasoningInput = None,
    **options: Unpack[BufferedRunKeywordOptions],
) -> Coroutine[Any, Any, OutputRunResult[T]]: ...


@overload
def run_tools(
    router: AsyncRouter,
    prompt_or_messages: PromptInput,
    *,
    model: str,
    tools: Sequence[ToolDef],
    output_schema: None = None,
    stream_options: ChatStreamInput = None,
    reasoning: ChatReasoningInput = None,
    **options: Unpack[BufferedRunKeywordOptions],
) -> Coroutine[Any, Any, PlainRunResult]: ...


def run_tools(
    router: Router | AsyncRouter,
    prompt_or_messages: PromptInput,
    *,
    model: str,
    tools: Sequence[ToolDef],
    output_schema: type[T] | None = None,
    stream_options: ChatStreamInput = None,
    reasoning: ChatReasoningInput = None,
    # Generated keywords: BufferedRunKeywordOptions
    temperature: float | None | NotGiven = NOT_GIVEN,
    max_output_tokens: int | None | NotGiven = NOT_GIVEN,
    provider_options: dict[str, dict[str, Any]] | None | NotGiven = NOT_GIVEN,
    extra: dict[str, dict[str, Any]] | None | NotGiven = NOT_GIVEN,
    tags: Sequence[str] | None | NotGiven = NOT_GIVEN,
    cancel: CancelToken | None | NotGiven = NOT_GIVEN,
    request_id_override: str | None | NotGiven = NOT_GIVEN,
    fidelity: FidelityPolicy | None | NotGiven = NOT_GIVEN,
    admit_fidelity: Callable[[FidelityDecision], Any] | None | NotGiven = NOT_GIVEN,
    max_steps: int | NotGiven = NOT_GIVEN,
    on_step: OnStep | None | NotGiven = NOT_GIVEN,
    output_schema_name: str | None | NotGiven = NOT_GIVEN,
    output_schema_description: str | None | NotGiven = NOT_GIVEN,
    top_p: float | None | NotGiven = NOT_GIVEN,
    stop_sequences: Sequence[str] | None | NotGiven = NOT_GIVEN,
    seed: int | None | NotGiven = NOT_GIVEN,
    logprobs: bool | None | NotGiven = NOT_GIVEN,
    top_logprobs: int | None | NotGiven = NOT_GIVEN,
    parallel_tool_calls: bool | None | NotGiven = NOT_GIVEN,
    sleep: SleepFn | None | NotGiven = NOT_GIVEN,
    client_dialect_id: ClientDialectId | NotGiven = NOT_GIVEN,
    timeout_ms: int | None | NotGiven = NOT_GIVEN,
    on_fidelity_decision: FidelityAdmission | None | NotGiven = NOT_GIVEN,
    providers: Sequence[str] | None | NotGiven = NOT_GIVEN,
    provider_order: Sequence[str] | None | NotGiven = NOT_GIVEN,
    # End generated keywords
) -> PlainRunResult | OutputRunResult[T] | Coroutine[Any, Any, PlainRunResult | OutputRunResult[T]]:
    """Run application tools and return the bounded workflow result."""
    options = helper_keywords(BufferedRunKeywordOptions, locals())
    execution, runtime = _tool_context(router)
    operation = execution.create(
        prompt_or_messages,
        model=model,
        tools=tools,
        output_schema=output_schema,
        stream_options=stream_options,
        reasoning=reasoning,
        **options,
    )
    return runtime.run(operation) if runtime is not None else operation


@overload
def stream_tools(
    router: Router,
    prompt_or_messages: PromptInput,
    *,
    model: str,
    tools: Sequence[ToolDef],
    output_schema: type[T],
    stream_options: ChatStreamInput = None,
    reasoning: ChatReasoningInput = None,
    **options: Unpack[RunKeywordOptions],
) -> SyncStream[RunEvent[T]]: ...


@overload
def stream_tools(
    router: Router,
    prompt_or_messages: PromptInput,
    *,
    model: str,
    tools: Sequence[ToolDef],
    output_schema: None = None,
    stream_options: ChatStreamInput = None,
    reasoning: ChatReasoningInput = None,
    **options: Unpack[RunKeywordOptions],
) -> SyncStream[PlainRunEvent]: ...


@overload
def stream_tools(
    router: AsyncRouter,
    prompt_or_messages: PromptInput,
    *,
    model: str,
    tools: Sequence[ToolDef],
    output_schema: type[T],
    stream_options: ChatStreamInput = None,
    reasoning: ChatReasoningInput = None,
    **options: Unpack[RunKeywordOptions],
) -> AsyncStream[RunEvent[T]]: ...


@overload
def stream_tools(
    router: AsyncRouter,
    prompt_or_messages: PromptInput,
    *,
    model: str,
    tools: Sequence[ToolDef],
    output_schema: None = None,
    stream_options: ChatStreamInput = None,
    reasoning: ChatReasoningInput = None,
    **options: Unpack[RunKeywordOptions],
) -> AsyncStream[PlainRunEvent]: ...


def stream_tools(
    router: Router | AsyncRouter,
    prompt_or_messages: PromptInput,
    *,
    model: str,
    tools: Sequence[ToolDef],
    output_schema: type[T] | None = None,
    stream_options: ChatStreamInput = None,
    reasoning: ChatReasoningInput = None,
    # Generated keywords: RunKeywordOptions
    temperature: float | None | NotGiven = NOT_GIVEN,
    max_output_tokens: int | None | NotGiven = NOT_GIVEN,
    provider_options: dict[str, dict[str, Any]] | None | NotGiven = NOT_GIVEN,
    extra: dict[str, dict[str, Any]] | None | NotGiven = NOT_GIVEN,
    tags: Sequence[str] | None | NotGiven = NOT_GIVEN,
    cancel: CancelToken | None | NotGiven = NOT_GIVEN,
    request_id_override: str | None | NotGiven = NOT_GIVEN,
    fidelity: FidelityPolicy | None | NotGiven = NOT_GIVEN,
    admit_fidelity: Callable[[FidelityDecision], Any] | None | NotGiven = NOT_GIVEN,
    max_steps: int | NotGiven = NOT_GIVEN,
    on_step: OnStep | None | NotGiven = NOT_GIVEN,
    output_schema_name: str | None | NotGiven = NOT_GIVEN,
    output_schema_description: str | None | NotGiven = NOT_GIVEN,
    top_p: float | None | NotGiven = NOT_GIVEN,
    stop_sequences: Sequence[str] | None | NotGiven = NOT_GIVEN,
    seed: int | None | NotGiven = NOT_GIVEN,
    logprobs: bool | None | NotGiven = NOT_GIVEN,
    top_logprobs: int | None | NotGiven = NOT_GIVEN,
    parallel_tool_calls: bool | None | NotGiven = NOT_GIVEN,
    client_dialect_id: ClientDialectId | NotGiven = NOT_GIVEN,
    timeout_ms: int | None | NotGiven = NOT_GIVEN,
    on_fidelity_decision: FidelityAdmission | None | NotGiven = NOT_GIVEN,
    providers: Sequence[str] | None | NotGiven = NOT_GIVEN,
    provider_order: Sequence[str] | None | NotGiven = NOT_GIVEN,
    # End generated keywords
) -> SyncStream[PlainRunEvent | RunEvent[T]] | AsyncStream[PlainRunEvent | RunEvent[T]]:
    """Stream tool progress and the terminal result of a bounded workflow."""
    options = helper_keywords(RunKeywordOptions, locals())
    execution, runtime = _tool_context(router)

    def events() -> AsyncStream[PlainRunEvent | RunEvent[T]]:
        return execution.stream(
            prompt_or_messages,
            model=model,
            tools=tools,
            output_schema=output_schema,
            stream_options=stream_options,
            reasoning=reasoning,
            **options,
        )

    return runtime.open_stream(events) if runtime is not None else events()
