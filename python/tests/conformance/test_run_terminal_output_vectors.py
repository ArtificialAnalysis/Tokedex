"""Consume every shared buffered terminal-output run vector."""

from __future__ import annotations

from typing import Any

import pytest
from pydantic import BaseModel, ConfigDict, RootModel, create_model

from tokedex.conformance import RunTerminalCaseVector, load_run_terminal_output
from tokedex.core.errors import RouterError
from tokedex.core.provider import RequestContext, define_provider
from tokedex.core.router import Route, create_router
from tokedex.core.run import run
from tokedex.core.tools import ToolDef, tool
from tokedex.core.types import ChatRequest, ChatResponse


class AnswerOutput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    answer: str


class StringArrayOutput(RootModel[list[str]]):
    pass


CASES = load_run_terminal_output().cases


@pytest.mark.parametrize("case", CASES, ids=[case.name for case in CASES])
async def test_run_terminal_output_vector(case: RunTerminalCaseVector) -> None:
    responses = [ChatResponse.model_validate(response) for response in case.responses]
    model_call_count = 0
    tool_execution_order: list[str] = []
    requests: list[dict[str, Any]] = []

    async def scripted_chat(request: ChatRequest, context: RequestContext) -> ChatResponse:
        nonlocal model_call_count
        del context
        last_message = request.messages[-1]
        observed: dict[str, Any] = {
            "toolNames": [definition.name for definition in (request.tools or [])],
            "lastMessage": last_message.model_dump(mode="json", by_alias=True, exclude_none=True),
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
        index = model_call_count
        model_call_count += 1
        if index >= len(responses):
            raise AssertionError(f"{case.name}: scripted response budget exhausted")
        return responses[index]

    provider = define_provider(
        name="scripted",
        capabilities=("structuredOutput",),
        chat=scripted_chat,
    )
    router = create_router(routes=[Route(provider=provider, model="model-1")])
    messages = ChatRequest.model_validate(
        {"model": "model-1", "messages": case.input.messages}
    ).messages
    tools = _build_tools(case, tool_execution_order)
    schema = (
        StringArrayOutput
        if case.input.output_schema.json_schema.get("type") == "array"
        else AnswerOutput
    )

    try:
        result = await run(
            router,
            messages,
            tools=tools,
            output_schema=schema,
            output_schema_name=case.input.output_schema.name,
            output_schema_description=case.input.output_schema.description,
            **({"max_steps": case.input.max_steps} if case.input.max_steps is not None else {}),
        )
    except RouterError as error:
        assert case.expected.ok is False
        assert case.expected.error is not None
        error_wire = error.data.model_dump(by_alias=True, exclude_none=True, exclude={"cause"})
        projected = {key: error_wire[key] for key in case.expected.error}
        actual: dict[str, Any] = {
            "ok": False,
            "error": projected,
            "modelCallCount": model_call_count,
            "toolExecutionOrder": tool_execution_order,
            "requests": requests,
        }
    else:
        assert case.expected.ok is True
        actual = {
            "ok": True,
            "result": result.model_dump(mode="json", by_alias=True, exclude_none=True),
            "modelCallCount": model_call_count,
            "toolExecutionOrder": tool_execution_order,
            "requests": requests,
        }

    expected = case.expected.model_dump(mode="json", by_alias=True, exclude_none=True)
    assert actual == expected


def _build_tools(case: RunTerminalCaseVector, execution_order: list[str]) -> list[ToolDef]:
    built: list[ToolDef] = []
    for index, definition in enumerate(case.input.tools):
        fields: dict[str, Any] = {
            parameter: (str, ...) for parameter in definition.string_parameters
        }
        parameters = create_model(f"RunTerminalVectorArgs{index}", **fields)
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
