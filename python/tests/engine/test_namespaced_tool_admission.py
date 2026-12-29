"""Admission of Codex's namespaced tool declarations on native Responses."""

from __future__ import annotations

from typing import Any

import pytest

from tokedex.core.ir import FidelityError
from tokedex.engine.tool_admission import admit_namespaced_responses_tools

Json = dict[str, Any]


def _declaration(identity: str, namespaces: list[str]) -> Json:
    return {
        "type": "additional_tools",
        "id": identity,
        "role": "developer",
        "tools": [
            {
                "type": "namespace",
                "config": {
                    "name": name,
                    "description": "Fixture namespace.",
                    "tools": [{"type": "function", "name": "lookup"}],
                },
            }
            for name in namespaces
        ],
    }


def test_a_namespace_that_a_later_declaration_repeats_is_admitted() -> None:
    # Codex sends a second declaration when its tool set changes mid-conversation.
    request = {
        "input": [
            _declaration("tools_first", ["functions", "clock"]),
            _declaration("tools_second", ["functions"]),
        ]
    }
    admit_namespaced_responses_tools(request, same_native=True)


def test_a_namespace_repeated_within_one_declaration_is_admitted() -> None:
    request = {"input": [_declaration("tools_first", ["functions", "functions"])]}
    admit_namespaced_responses_tools(request, same_native=True)


def test_a_namespace_without_a_name_is_refused() -> None:
    item = _declaration("tools_first", ["functions"])
    item["tools"][0]["config"]["name"] = 7
    with pytest.raises(FidelityError):
        admit_namespaced_responses_tools({"input": [item]}, same_native=True)


def test_a_namespaced_result_may_say_who_made_it() -> None:
    result = {"type": "function_call_output", "callId": "call_1", "output": "found"}
    named = {**result, "name": "lookup", "namespace": "functions", "createdBy": "user_1"}
    admit_namespaced_responses_tools({"input": [named]}, same_native=True)
