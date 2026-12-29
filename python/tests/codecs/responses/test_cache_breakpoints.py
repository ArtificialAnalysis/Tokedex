"""A cache breakpoint is judged by the same policy in `instructions` as in `input`."""

from __future__ import annotations

from typing import Any

import pytest

from tokedex.codecs.responses_cache import assert_cache_breakpoints
from tokedex.core.ir import FidelityError

Json = dict[str, Any]

POLICY: Json = {
    "mode": "explicit",
    "ttl": "30m",
    "maxBreakpoints": 2,
    "placements": ["message.input_text", "function_call_output.input_text"],
}
MARK: Json = {"promptCacheBreakpoint": {"type": "prompt_cache_breakpoint"}}
TEXT: Json = {"type": "input_text", "text": "Stable."}
FILE: Json = {"type": "input_file", "source": {"type": "file_id", "fileId": "file_1"}}


def _message(*parts: Json) -> Json:
    return {"type": "message", "role": "user", "content": list(parts)}


def _request(field: str, *items: Json) -> Json:
    cache = {"mode": POLICY["mode"], "ttl": POLICY["ttl"]}
    return {"input": [_message(TEXT)], "promptCache": cache, field: list(items)}


def _refused(request: Json) -> list[str]:
    with pytest.raises(FidelityError) as raised:
        assert_cache_breakpoints(request, POLICY)
    return [issue.path for issue in raised.value.issues]


@pytest.mark.parametrize("field", ["instructions", "input"])
def test_a_breakpoint_in_a_reviewed_place_is_admitted(field: str) -> None:
    output = {"type": "function_call_output", "callId": "call_1", "output": [{**TEXT, **MARK}]}
    assert_cache_breakpoints(_request(field, _message({**TEXT, **MARK}), output), POLICY)


@pytest.mark.parametrize("field", ["instructions", "input"])
@pytest.mark.parametrize(
    ("part", "path"),
    [
        ({**FILE, **MARK}, ".promptCacheBreakpoint"),
        (
            {**TEXT, "promptCacheBreakpoint": {**MARK["promptCacheBreakpoint"], "ttl": "1h"}},
            ".promptCacheBreakpoint.ttl",
        ),
        (
            {**TEXT, "extensions": {"openai.responses": {"prompt_cache_breakpoint": {}}}},
            ".extensions.openai.responses.prompt_cache_breakpoint",
        ),
    ],
    ids=["file", "ttl", "raw"],
)
def test_any_other_breakpoint_is_refused_where_it_stands(field: str, part: Json, path: str) -> None:
    assert _refused(_request(field, _message(TEXT, part))) == [f"$.{field}[0].content[1]{path}"]


def test_the_breakpoints_of_both_fields_share_one_limit() -> None:
    marked = _message({**TEXT, **MARK})
    request = {**_request("instructions", marked, marked), "input": [marked]}
    assert _refused(request) == ["$.input"]
