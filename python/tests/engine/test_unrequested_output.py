"""Whose fault an answer is that a client API cannot hold."""

from __future__ import annotations

from typing import Any

import pytest

from tokedex.core.errors import ServerError
from tokedex.core.ir import FidelityError, FidelityIssue
from tokedex.engine.unrequested_output import answer_encoding_error

REQUEST: dict[str, Any] = {"model": "fixture-model", "input": "Say ready."}
TEXT: dict[str, Any] = {"type": "message", "id": "msg_1", "role": "assistant", "content": []}
INTERPRETER = {"type": "code_interpreter_call", "id": "ci_1"}
CLAUDE: dict[str, Any] = {
    "type": "opaque",
    "id": "item_1",
    "dialect": "anthropic.messages",
    "nativeType": "server_tool_use",
    "data": {},
}
RESPONSES = {
    "type": "opaque",
    "id": "item_1",
    "dialect": "openai.responses",
    "nativeType": "mcp_list_tools",
    "data": {"type": "mcp_list_tools"},
}
CODE_TOOL = {"type": "code_interpreter", "container": "cntr_1"}
ADDED = {"type": "additional_tools", "id": "at_1", "role": "developer", "tools": [CODE_TOOL]}
REFUSED = FidelityError([FidelityIssue(path="$.output[0]", feature="opaque")])


def _reported(request: dict[str, Any], item: dict[str, Any]) -> Exception:
    return answer_encoding_error(REFUSED, {**REQUEST, **request}, [TEXT, item], "fixture")


UNREQUESTED: list[tuple[dict[str, Any], dict[str, Any]]] = [
    ({}, INTERPRETER),
    ({}, CLAUDE),
    ({}, RESPONSES),
    ({"tools": [{"type": "web_search"}]}, INTERPRETER),
]


@pytest.mark.parametrize(("request_fields", "item"), UNREQUESTED)
def test_a_tool_run_nobody_asked_for_is_an_invalid_provider_response(
    request_fields: dict[str, Any], item: dict[str, Any]
) -> None:
    error = _reported(request_fields, item)
    assert isinstance(error, ServerError)
    assert (error.data.provider, error.data.model) == ("fixture", "fixture-model")
    assert error.data.invalid_response is True
    assert error.__cause__ is REFUSED


MAY_BE_ASKED_FOR: list[tuple[dict[str, Any], dict[str, Any]]] = [
    ({"tools": [CODE_TOOL]}, INTERPRETER),
    ({"input": [ADDED]}, INTERPRETER),
    ({"providerOptions": {"other": {"fixture": {"tools": []}}}}, CLAUDE),
    ({"extensions": {"anthropic.messages": {"mcp_servers": []}}}, CLAUDE),
    ({}, TEXT),
]


@pytest.mark.parametrize(("request_fields", "item"), MAY_BE_ASKED_FOR)
def test_an_answer_the_request_may_have_asked_for_keeps_its_own_error(
    request_fields: dict[str, Any], item: dict[str, Any]
) -> None:
    assert _reported(request_fields, item) is REFUSED
