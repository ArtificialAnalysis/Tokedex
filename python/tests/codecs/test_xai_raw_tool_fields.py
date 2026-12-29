"""xAI is sent a custom tool as a function, which has no place for the tool's raw fields."""

from __future__ import annotations

from typing import Any

import pytest

from tokedex.catalogue import load_provider_facts
from tokedex.codecs.canonical import RESPONSES, encode_request
from tokedex.core.ir import FidelityError, FidelityPolicy

Json = dict[str, Any]


def _encode(tool: Json, policy: FidelityPolicy) -> Json:
    raw = {"openai.responses": {"fixture_field": "kept", "unset": None}}
    request = {"model": "target", "input": "Go.", "tools": [{**tool, "extensions": raw}]}
    deployment = {
        "providerId": "xai",
        "upstreamModelId": "target",
        "operation": {"providerDialectId": RESPONSES},
    }
    return encode_request(request, deployment, load_provider_facts(), fidelity=policy)


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
def test_a_raw_field_is_refused_on_a_custom_tool_and_sent_on_a_function(
    policy: FidelityPolicy,
) -> None:
    with pytest.raises(FidelityError) as raised:
        _encode({"type": "custom", "name": "patch"}, policy)
    paths = [issue.path for issue in raised.value.issues]
    assert "$.tools[0].extensions.openai.responses.fixture_field" in paths
    assert "$.tools[0].extensions.openai.responses.unset" not in paths
    function = {"type": "function", "name": "lookup", "parameters": {"type": "object"}}
    assert _encode(function, policy)["tools"][0]["fixture_field"] == "kept"
