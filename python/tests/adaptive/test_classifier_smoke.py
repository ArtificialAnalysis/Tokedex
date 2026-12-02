from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from tokedex.adaptive.classifier import HeuristicClassifier
from tokedex.adaptive.domain import TurnContext
from tokedex.adaptive.turns import tool_call_action, turn_context

_GOLDENS_PATH = Path(__file__).parent / "fixtures/source_classifier_goldens.json"


def _goldens() -> dict[str, Any]:
    return json.loads(_GOLDENS_PATH.read_text())


def test_classifier_smoke_matches_source_or_declared_target_fix() -> None:
    """One bounded smoke over the predeclared source/target classifier corpus."""
    for case in _goldens()["classifier_cases"]:
        classifier = HeuristicClassifier(**case.get("classifier_options", {}))
        task_class, reason = classifier.classify_with_reason(
            TurnContext.model_validate(case["context"])
        )
        expected = case.get("target_expected", case["expected"])
        actual = {"task_class": task_class.value, "reason": reason}
        assert actual == expected, case["id"]


def test_turn_projection_smoke_normalizes_native_tool_aliases() -> None:
    for case in _goldens()["tool_alias_cases"]:
        tool_name, command = tool_call_action(case["call"])
        expected = case.get("target_expected", case["expected"])
        assert {"tool_name": tool_name, "command": command} == expected, case["id"]

    context = turn_context(
        [
            {"role": "system", "content": "You are a coding agent."},
            {"role": "user", "content": "Inspect this repository."},
            {
                "role": "assistant",
                "content": None,
                "tool_calls": [
                    {
                        "id": "call-1",
                        "type": "function",
                        "function": {
                            "name": "exec_command",
                            "arguments": '{"command":"git checkout ."}',
                        },
                    }
                ],
            },
            {"role": "tool", "tool_call_id": "call-1", "content": "done"},
        ],
        turn=1,
        current_endpoint_id="cheap",
        elapsed_seconds=2.5,
    )
    assert context.tool_name == "run_command"
    assert context.last_command == "git checkout ."
    assert context.text_is_tool_result is True
    assert context.current_endpoint_id == "cheap"
