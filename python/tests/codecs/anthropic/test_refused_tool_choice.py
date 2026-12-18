"""Messages wire restrictions on forced tool choice are enforced before dispatch.

The TypeScript reference is ``codecs/src/anthropic/ignored-wire-controls.test.ts``.
"""

from __future__ import annotations

from typing import Any

import pytest

from tokedex.catalogue import load_provider_facts
from tokedex.codecs.canonical import MESSAGES, encode_request
from tokedex.core.ir import FidelityError

_WIRE: dict[str, str] = {
    "midConversationSystem": "accepted",
    "thinkingBlock": "absent",
    "adaptiveThinking": "accepted",
    "outputEffort": "accepted",
    "disabledThinking": "refused",
}
_TOOL: dict[str, Any] = {
    "type": "function",
    "name": "lookup",
    "parameters": {"type": "object", "properties": {}},
}


def _encode(tool_choice: Any, support: str) -> dict[str, Any]:
    request: dict[str, Any] = {
        "model": "fixture-refusing-model",
        "input": "Look it up.",
        "maxOutputTokens": 256,
        "tools": [_TOOL],
        "toolChoice": tool_choice,
    }
    deployment = {
        "providerId": "anthropic",
        "upstreamModelId": "fixture-refusing-model",
        "operation": {"providerDialectId": MESSAGES},
        "limits": {"maxOutputTokens": 4096},
        "native": {"messagesWire": {**_WIRE, "toolChoice": support}},
    }
    return encode_request(request, deployment, load_provider_facts())


@pytest.mark.parametrize("tool_choice", ["required", {"type": "function", "name": "lookup"}])
@pytest.mark.parametrize("support", ["ignored", "refused", "unsupported"])
def test_a_forced_choice_is_refused(tool_choice: Any, support: str) -> None:
    with pytest.raises(FidelityError) as raised:
        _encode(tool_choice, support)
    issue = raised.value.issues[0]
    assert issue.path == "$.toolChoice"
    if support == "unsupported":
        assert issue.feature == "a forced tool choice outside the reviewed Messages contract"
    if support == "ignored":
        assert issue.feature == "a forced tool choice, which this model does not honour"


@pytest.mark.parametrize("tool_choice", ["auto", "none"])
@pytest.mark.parametrize("support", ["ignored", "refused", "unsupported"])
def test_auto_and_none_reach_the_wire(tool_choice: str, support: str) -> None:
    assert _encode(tool_choice, support)["tool_choice"] == {"type": tool_choice}
