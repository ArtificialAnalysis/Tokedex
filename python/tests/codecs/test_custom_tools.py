from __future__ import annotations

from typing import Any

import pytest

from tokedex.codecs.canonical import decode_response
from tokedex.codecs.custom_tools import (
    CustomToolStreamProjection,
    WholeCustomToolStreamProjection,
    restore_custom_calls,
)
from tokedex.core.ir import CanonicalResponse

Json = dict[str, Any]


@pytest.fixture(params=['{"path":"note.txt"}', '{"input":"ordinary argument"}'])
def same_name_response(request: pytest.FixtureRequest) -> CanonicalResponse:
    namespaced_call = {
        "id": "fc_files",
        "type": "function_call",
        "call_id": "call_files",
        "name": "save",
        "namespace": "files",
        "arguments": request.param,
    }
    carrier = {
        "id": "fc_save",
        "type": "function_call",
        "call_id": "call_save",
        "name": "save",
        "arguments": '{"input":"custom input"}',
    }
    return decode_response(
        {"id": "resp_fixture", "output": [namespaced_call, carrier], "status": "completed"},
        "openai.responses",
        "fixture",
        "fixture",
    )


def test_custom_call_restoration_distinguishes_namespaced_functions(
    same_name_response: CanonicalResponse,
) -> None:
    ordinary, custom = restore_custom_calls(
        same_name_response, {"_customToolNames": {"save"}}
    ).output
    assert ordinary == same_name_response.output[0]
    assert ordinary["namespace"] == "files" and ordinary["type"] == "function_call"
    assert custom["type"] == "custom_tool_call" and custom["input"] == "custom input"


@pytest.mark.parametrize("standalone_xai", [False, True])
def test_custom_call_stream_preserves_namespaced_functions(
    same_name_response: CanonicalResponse, standalone_xai: bool
) -> None:
    item = same_name_response.output[0]
    assert item["type"] == "function_call" and item.get("namespace") == "files"
    events: list[Json] = [
        {"type": "response.output_item.added", "item": {**item, "arguments": ""}},
        {
            "type": "response.function_call_arguments.delta",
            "itemId": item["id"],
            "delta": item["arguments"],
        },
        {
            "type": "response.function_call_arguments.done",
            "itemId": item["id"],
            "name": "save",
            "value": item["arguments"],
        },
        {"type": "response.output_item.done", "item": item},
    ]
    if standalone_xai:
        projection = WholeCustomToolStreamProjection({"save"})
        for index, event in enumerate(events):
            assert projection.project(event) == [{**event, "sequenceNumber": index}]
    else:
        compiled = CustomToolStreamProjection({"_customToolNames": {"save"}})
        assert [compiled.project(event) for event in events] == events
