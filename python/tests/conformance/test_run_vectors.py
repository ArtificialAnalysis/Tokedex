"""Drive every shared run vector through the real Python core implementation."""

from __future__ import annotations

from typing import Any

import pytest
from pydantic import BaseModel, create_model

from tokedex.conformance import RunCaseVector, load_run_behavior
from tokedex.core.errors import RouterError
from tokedex.core.provider import RequestContext, define_provider
from tokedex.core.router import Route, create_router
from tokedex.core.run import run
from tokedex.core.tools import ToolDef, tool
from tokedex.core.types import ChatRequest, ChatResponse

CASES = load_run_behavior().cases


@pytest.mark.parametrize("case", CASES, ids=[case.name for case in CASES])
async def test_run_behavior_vector(case: RunCaseVector) -> None:
    responses = [ChatResponse.model_validate(response) for response in case.responses]
    model_call_count = 0
    tool_execution_order: list[str] = []

    async def scripted_chat(request: ChatRequest, context: RequestContext) -> ChatResponse:
        nonlocal model_call_count
        del request, context
        response_index = model_call_count
        model_call_count += 1
        if response_index >= len(responses):
            raise AssertionError(f"{case.name}: scripted provider response budget exhausted")
        return responses[response_index]

    provider = define_provider(name="scripted", capabilities=(), chat=scripted_chat)
    router = create_router(routes=[Route(provider=provider, model="model-1")])
    messages = ChatRequest.model_validate(
        {"model": "model-1", "messages": case.input.messages}
    ).messages
    tools = _build_tools(case, tool_execution_order)

    try:
        if case.input.max_steps is None:
            result = await run(router, messages, tools=tools)
        else:
            # The vector intentionally carries a fractional negative case; its
            # dynamically loaded value must reach runtime validation unchanged.
            result = await run(router, messages, tools=tools, max_steps=case.input.max_steps)
    except RouterError as error:
        expected_error = case.expected.error
        assert case.expected.ok is False
        assert expected_error is not None
        error_wire = error.data.model_dump(by_alias=True, exclude_none=True, exclude={"cause"})
        projected_error = {key: error_wire[key] for key in expected_error}
        actual: dict[str, Any] = {
            "ok": False,
            "error": projected_error,
            "modelCallCount": model_call_count,
            "toolExecutionOrder": tool_execution_order,
        }
    else:
        assert case.expected.ok is True
        actual = {
            "ok": True,
            "result": result.model_dump(mode="json", by_alias=True, exclude_none=True),
            "modelCallCount": model_call_count,
            "toolExecutionOrder": tool_execution_order,
        }

    expected = case.expected.model_dump(by_alias=True, exclude_none=True)
    assert actual == expected


def _build_tools(case: RunCaseVector, execution_order: list[str]) -> list[ToolDef]:
    built: list[ToolDef] = []
    for tool_index, definition in enumerate(case.input.tools):
        fields: dict[str, Any] = {
            parameter: (str, ...) for parameter in definition.string_parameters
        }
        parameters = create_model(f"RunVectorArgs{tool_index}", **fields)
        outcomes = list(definition.outcomes) if definition.outcomes is not None else None

        if outcomes is None:
            built.append(
                tool(
                    definition.name,
                    definition.description,
                    parameters=parameters,
                )
            )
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
