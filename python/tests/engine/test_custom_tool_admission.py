"""The closed custom tool contract of a Responses request, wherever its items stand."""

from __future__ import annotations

from typing import Any

import pytest

from tokedex.core.ir import FidelityError
from tokedex.engine.tool_admission import admit_custom_responses_tools

Json = dict[str, Any]

CALL: Json = {
    "type": "custom_tool_call",
    "assistantMessageId": "assistant_1",
    "callId": "call_1",
    "callIdSource": "provider",
    "name": "patch",
    "input": "x",
}
OUTPUT: Json = {"type": "custom_tool_call_output", "callId": "call_1", "output": "done"}
PROGRAM: Json = {"caller": {"type": "program", "caller_id": "prog_1"}}
EXTRA: Json = {"extensions": {"openai.responses": {"fixture_field": 1}}}


def _admit(field: str, *items: Json, responses: bool = True, best_effort: bool = True) -> None:
    request: Json = {"input": [], field: list(items)}
    admit_custom_responses_tools(request, responses_target=responses, best_effort=best_effort)


@pytest.mark.parametrize("field", ["instructions", "input"])
@pytest.mark.parametrize("responses", [True, False])
def test_a_plain_call_and_its_result_are_admitted(field: str, responses: bool) -> None:
    result = {**OUTPUT, "status": "completed", "createdBy": "user_1"}
    _admit(field, CALL, result, responses=responses)


@pytest.mark.parametrize("field", ["instructions", "input"])
@pytest.mark.parametrize(
    ("item", "path"),
    [
        ({**CALL, "input": 7}, "[1]"),
        ({**CALL, "callIdSource": "router"}, "[1]"),
        ({**CALL, **EXTRA}, "[1].extensions"),
        ({**OUTPUT, "isError": True}, "[1].isError"),
        ({**OUTPUT, "output": [{"type": "refusal", "refusal": "no"}]}, "[1].output[0]"),
    ],
    ids=["input", "id-source", "extra-field", "error-flag", "part"],
)
def test_an_item_outside_the_contract_is_refused_where_it_stands(
    field: str, item: Json, path: str
) -> None:
    with pytest.raises(FidelityError) as raised:
        _admit(field, CALL, item)
    assert [issue.path for issue in raised.value.issues] == [f"$.{field}{path}"]


@pytest.mark.parametrize("field", ["instructions", "input"])
@pytest.mark.parametrize("item", [CALL, OUTPUT], ids=["call", "output"])
def test_what_made_a_call_is_only_for_a_responses_target_to_judge(field: str, item: Json) -> None:
    _admit(field, {**item, **PROGRAM})
    with pytest.raises(FidelityError) as raised:
        _admit(field, {**item, **PROGRAM}, responses=False)
    assert [issue.path for issue in raised.value.issues] == [f"$.{field}[0].caller"]


def test_a_call_the_router_named_is_admitted_only_where_its_tool_is_translated() -> None:
    item = {**CALL, "callIdSource": "router"}
    _admit("instructions", item, responses=False)
    with pytest.raises(FidelityError):
        _admit("instructions", item, responses=False, best_effort=False)
