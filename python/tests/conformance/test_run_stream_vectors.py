"""Consume every shared typed run-event streaming vector."""

from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Any

import pytest
from pydantic import BaseModel, ConfigDict, create_model

from tokedex.conformance import RunStreamCaseVector, load_run_stream_events
from tokedex.core.errors import NetworkError, NetworkErrorData, RouterErrorData
from tokedex.core.provider import CancelToken, RequestContext, define_provider
from tokedex.core.router import Route, create_router
from tokedex.core.run_stream import AnyRunEvent, run_stream
from tokedex.core.tools import ToolDef, tool
from tokedex.core.types import ChatDelta, ChatRequest, ChatResponse


class AnswerOutput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    answer: str


CASES = load_run_stream_events().cases


@pytest.mark.parametrize("case", CASES, ids=[case.name for case in CASES])
async def test_run_stream_vector(case: RunStreamCaseVector) -> None:
    model_call_count = 0
    tool_execution_order: list[str] = []
    requests: list[dict[str, Any]] = []

    async def unused_chat(request: ChatRequest, context: RequestContext) -> ChatResponse:
        del request, context
        raise AssertionError("run stream vectors must not call provider.chat")

    def scripted_stream(request: ChatRequest, context: RequestContext) -> AsyncIterator[ChatDelta]:
        nonlocal model_call_count
        del context
        index = model_call_count
        model_call_count += 1
        observed: dict[str, Any] = {
            "toolNames": [definition.name for definition in (request.tools or [])],
            "lastMessage": request.messages[-1].model_dump(
                mode="json", by_alias=True, exclude_none=True
            ),
        }
        if request.response_format is not None:
            observed["responseFormat"] = (
                request.response_format
                if isinstance(request.response_format, str)
                else request.response_format.model_dump(
                    mode="json", by_alias=True, exclude_none=True
                )
            )
        requests.append(observed)
        if index >= len(case.streams):
            raise AssertionError(f"{case.name}: scripted stream budget exhausted")
        script = case.streams[index]

        async def generate() -> AsyncIterator[ChatDelta]:
            for delta in script.deltas:
                yield ChatDelta.model_validate(delta)
            if script.error_after_deltas == "abort":
                raise NetworkError(
                    NetworkErrorData(
                        subkind="Abort",
                        provider="scripted",
                        model="model-1",
                        message="scripted provider aborted",
                    )
                )

        return generate()

    provider = define_provider(
        name="scripted",
        capabilities=("streaming", "toolCalling", "structuredOutput"),
        chat=unused_chat,
        stream=scripted_stream,
    )
    router = create_router(routes=[Route(provider=provider, model="model-1")])
    messages = ChatRequest.model_validate(
        {"model": "model-1", "messages": case.input.messages}
    ).messages
    tools = _build_tools(case, tool_execution_order)
    cancel = CancelToken()
    if case.input.abort_before_start:
        cancel.abort()

    kwargs: dict[str, Any] = {}
    if case.input.max_steps is not None:
        kwargs["max_steps"] = case.input.max_steps
    if case.input.output_schema is not None:
        kwargs.update(
            output_schema=AnswerOutput,
            output_schema_name=case.input.output_schema.name,
            output_schema_description=case.input.output_schema.description,
        )

    events: list[dict[str, Any]] = []
    async for event in run_stream(
        router,
        messages,
        tools=tools,
        cancel=cancel,
        request_id_override="run-stream-vector",
        **kwargs,
    ):
        events.append(_project_event(event))

    actual = {
        "events": events,
        "modelCallCount": model_call_count,
        "toolExecutionOrder": tool_execution_order,
        "requests": requests,
    }
    expected = case.expected.model_dump(mode="json", by_alias=True, exclude_none=True)
    assert actual == expected


def _build_tools(case: RunStreamCaseVector, execution_order: list[str]) -> list[ToolDef]:
    built: list[ToolDef] = []
    for index, definition in enumerate(case.input.tools):
        fields: dict[str, Any] = {
            parameter: (str, ...) for parameter in definition.string_parameters
        }
        parameters = create_model(f"RunStreamVectorArgs{index}", **fields)
        outcomes = list(definition.outcomes) if definition.outcomes is not None else None
        if outcomes is None:
            built.append(tool(definition.name, definition.description, parameters=parameters))
            continue

        async def execute(
            arguments: BaseModel,
            *,
            name: str = definition.name,
            scripted_outcomes: list[Any] = outcomes,
        ) -> Any:
            del arguments
            execution_order.append(name)
            if not scripted_outcomes:
                raise AssertionError(f'{case.name}: tool "{name}" outcome budget exhausted')
            outcome = scripted_outcomes.pop(0)
            if outcome.error is not None:
                raise RuntimeError(outcome.error)
            return outcome.result

        built.append(
            tool(
                definition.name,
                definition.description,
                parameters=parameters,
                execute=execute,
            )
        )
    return built


def _project_event(event: AnyRunEvent) -> dict[str, Any]:
    event_type = event.type
    if event_type in ("tool.failed", "run.failed", "run.cancelled"):
        wire = event.model_dump(
            mode="json",
            by_alias=True,
            exclude_none=True,
            exclude={"error": {"cause"}},
        )
    else:
        wire = event.model_dump(mode="json", by_alias=True, exclude_none=True)
    if event_type in ("tool.failed", "run.failed", "run.cancelled"):
        wire["error"] = _project_error(event.error)  # type: ignore[union-attr]
    elif event_type == "step.completed":
        _normalize_step(wire["step"])
    elif event_type == "run.completed":
        _normalize_result(wire["result"])
    return wire


def _project_error(error: RouterErrorData) -> dict[str, Any]:
    data = error.model_dump(
        mode="json",
        by_alias=True,
        exclude_none=True,
        exclude={"cause"},
    )
    if data["kind"] == "ToolExecution":
        return {
            "kind": data["kind"],
            "subkind": data["subkind"],
            "toolName": data["toolName"],
            "toolCallId": data["toolCallId"],
        }
    if data["kind"] in ("Network", "Provider"):
        return {
            "kind": data["kind"],
            "subkind": data["subkind"],
            "provider": data["provider"],
            "model": data["model"],
        }
    if data["kind"] in ("Configuration", "StructuredOutput"):
        return {"kind": data["kind"], "subkind": data["subkind"]}
    return {"kind": data["kind"]}


def _normalize_step(step: dict[str, Any]) -> None:
    step["response"]["id"] = f"response_{step['stepNumber'] + 1}"


def _normalize_result(result: dict[str, Any]) -> None:
    for step in result["steps"]:
        _normalize_step(step)
    if result["steps"]:
        result["finalResponse"]["id"] = result["steps"][-1]["response"]["id"]
