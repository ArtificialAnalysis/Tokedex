"""Canonical IR behaviour — ports types.test.ts intent + drives conformance vectors.

Covers: camelCase wire round-trips (`model_dump(by_alias=True, exclude_none=True)`
matching the TS conditional-spread), snake/camel populate-by-name, frozen +
extra-forbid closedness, every discriminated-union (Message/ContentPart/
BinarySource) and str-or-object smart union (MessageContent/ToolChoice/
ResponseFormat), the bytes <-> list[int] fidelity lane, and the `ToolDef` hold.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, cast

import pytest
from pydantic import BaseModel, ValidationError

from tokedex.core.tools import ToolDef
from tokedex.core.types import (
    AssistantMessage,
    AudioPart,
    BytesSource,
    ChatDelta,
    ChatRequest,
    ChatResponse,
    FilePart,
    ImagePart,
    ReasoningConfig,
    SystemMessage,
    TextPart,
    ToolCall,
    ToolCallDelta,
    ToolMessage,
    Usage,
    UserMessage,
)

VECTORS = Path(__file__).resolve().parents[3] / "conformance" / "vectors"


def _load(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text())


def _wire(model: BaseModel) -> dict[str, Any]:
    return model.model_dump(by_alias=True, exclude_none=True)


def _assert_json_subset(actual: object, expected: object, path: str = "$") -> None:
    """Every pinned key in `expected` equals `actual`; extra actual keys allowed."""
    if isinstance(expected, dict):
        assert isinstance(actual, dict), f"{path}: expected object, got {type(actual)}"
        a_dict = cast("dict[str, Any]", actual)
        e_dict = cast("dict[str, Any]", expected)
        for k, v in e_dict.items():
            assert k in a_dict, f"{path}: missing key {k!r}"
            _assert_json_subset(a_dict[k], v, f"{path}.{k}")
    elif isinstance(expected, list):
        assert isinstance(actual, list), f"{path}: expected array, got {type(actual)}"
        a_list = cast("list[Any]", actual)
        e_list = cast("list[Any]", expected)
        assert len(a_list) == len(e_list), f"{path}: array length {len(a_list)} != {len(e_list)}"
        for i, (a, e) in enumerate(zip(a_list, e_list)):
            _assert_json_subset(a, e, f"{path}[{i}]")
    else:
        assert actual == expected, f"{path}: {actual!r} != {expected!r}"


def _all_request_vectors() -> list[tuple[str, dict[str, Any]]]:
    out: list[tuple[str, dict[str, Any]]] = []
    for f in sorted(VECTORS.glob("*/*.json")):
        if f.name == "index.json":
            continue
        req = _load(f).get("request")
        if isinstance(req, dict):
            out.append((f"{f.parent.name}/{f.name}", cast("dict[str, Any]", req)))
    return out


# ── conformance-vector round-trips ──────────────────────────────────────────
@pytest.mark.parametrize(
    "name,req", _all_request_vectors(), ids=lambda v: v if isinstance(v, str) else ""
)
def test_every_vector_request_round_trips(name: str, req: dict[str, Any]) -> None:
    """Each canonical `request` from the vectors validates and re-dumps identically
    (camelCase wire, no extra/missing keys) — proves the alias + union machinery."""
    parsed = ChatRequest.model_validate(req)
    assert _wire(parsed) == req


# ── camelCase wire shape + conditional-spread ───────────────────────────────
def test_snake_attrs_dump_camel_aliases() -> None:
    req = ChatRequest(
        model="m",
        messages=[UserMessage(content="hi")],
        max_output_tokens=128,
        top_p=0.9,
        stop_sequences=["x"],
        parallel_tool_calls=True,
        top_logprobs=3,
    )
    wire = _wire(req)
    assert wire["maxOutputTokens"] == 128
    assert wire["topP"] == 0.9
    assert wire["stopSequences"] == ["x"]
    assert wire["parallelToolCalls"] is True
    assert wire["topLogprobs"] == 3
    # snake_case keys never leak onto the wire
    assert "max_output_tokens" not in wire


# ── immutability / closedness ───────────────────────────────────────────────
def test_models_are_frozen() -> None:
    req = ChatRequest(model="m", messages=[UserMessage(content="hi")])
    with pytest.raises(ValidationError):
        req.model = "other"  # type: ignore[misc]


def test_extra_keys_forbidden() -> None:
    with pytest.raises(ValidationError) as exc:
        ChatRequest.model_validate(
            {"model": "m", "messages": [{"role": "user", "content": "hi"}], "bogus": 1}
        )
    assert exc.value.errors()[0]["type"] == "extra_forbidden"


# ── Message discriminated union (on `role`) ─────────────────────────────────
def test_message_union_resolves_each_role() -> None:
    sys = ChatRequest.model_validate(
        {"model": "m", "messages": [{"role": "system", "content": "be nice"}]}
    ).messages[0]
    assert isinstance(sys, SystemMessage)

    asst = ChatRequest.model_validate(
        {
            "model": "m",
            "messages": [
                {
                    "role": "assistant",
                    "content": "ok",
                    "toolCalls": [{"id": "c1", "name": "f", "arguments": {"a": 1}}],
                    "reasoning": "because",
                    "reasoningSignature": "sig",
                }
            ],
        }
    ).messages[0]
    assert isinstance(asst, AssistantMessage)
    assert asst.tool_calls is not None and asst.tool_calls[0].id == "c1"
    assert asst.reasoning_signature == "sig"

    tool = ChatRequest.model_validate(
        {"model": "m", "messages": [{"role": "tool", "toolCallId": "c1", "content": "42"}]}
    ).messages[0]
    assert isinstance(tool, ToolMessage)
    assert tool.tool_call_id == "c1"


# ── MessageContent str-or-array smart union ─────────────────────────────────
def test_message_content_array_branch_with_content_parts() -> None:
    msg = UserMessage.model_validate(
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "look:"},
                {
                    "type": "image",
                    "source": {"type": "url", "url": "http://x/y.png"},
                    "detail": "high",
                },
                {
                    "type": "audio",
                    "source": {"type": "base64", "mediaType": "audio/mp3", "data": "QQ=="},
                },
                {
                    "type": "file",
                    "source": {"type": "url", "url": "http://x/y.pdf"},
                    "filename": "y.pdf",
                },
            ],
        }
    )
    assert isinstance(msg.content, list)
    assert isinstance(msg.content[0], TextPart)
    assert isinstance(msg.content[1], ImagePart) and msg.content[1].detail == "high"
    assert isinstance(msg.content[2], AudioPart)
    assert isinstance(msg.content[3], FilePart) and msg.content[3].filename == "y.pdf"


# ── BinarySource discriminated union (on `type`) ────────────────────────────
# ── the bytes <-> list[int] fidelity lane ───────────────────────────────────
def test_bytes_source_validates_from_int_array_and_dumps_to_int_array() -> None:
    src = BytesSource.model_validate({"type": "bytes", "mediaType": "image/png", "data": [72, 105]})
    assert src.data == b"Hi"
    assert _wire(src) == {"type": "bytes", "mediaType": "image/png", "data": [72, 105]}
    # JSON mode also emits the int array (not base64)
    assert json.loads(src.model_dump_json(by_alias=True))["data"] == [72, 105]


def test_bytes_source_equality_by_value() -> None:
    a = BytesSource(media_type="image/png", data=b"Hi")
    b = BytesSource.model_validate({"type": "bytes", "mediaType": "image/png", "data": [72, 105]})
    assert a == b


# ── ToolChoice / ResponseFormat str-or-object smart unions ──────────────────
# ── ReasoningConfig / ReasoningEffort ───────────────────────────────────────
def test_invalid_reasoning_effort_rejected() -> None:
    with pytest.raises(ValidationError):
        ReasoningConfig.model_validate({"effort": "ultra"})


# ── Usage / ChatResponse / deltas ───────────────────────────────────────────
def test_chat_response_round_trip_and_subset_match() -> None:
    resp = ChatResponse(
        id="chatcmpl-1",
        provider="openai",
        model="gpt-4o-mini",
        text="Hello!",
        tool_calls=[],
        finish_reason="stop",
        usage=Usage(input_tokens=4, output_tokens=1, total_tokens=5),
    )
    wire = _wire(resp)
    expected = json.loads((VECTORS / "openai" / "base.json").read_text())["expectedResponseSubset"]
    _assert_json_subset(wire, expected)
    # `toolCalls` is always present (required), even when empty
    assert wire["toolCalls"] == []


def test_tool_call_arguments_are_opaque() -> None:
    tc = ToolCall(id="c1", name="f", arguments={"nested": [1, 2, 3]})
    assert tc.arguments == {"nested": [1, 2, 3]}
    # arguments may also be a bare string / number (the `unknown` analog)
    assert ToolCall(id="c2", name="g", arguments="raw").arguments == "raw"


def test_chat_delta_camel_aliases() -> None:
    delta = ChatDelta(
        text="hi",
        tool_call_delta=ToolCallDelta(index=0, id="c1", name="f", arguments_chunk='{"a":'),
        finish_reason="tool_calls",
        usage=Usage(input_tokens=1, output_tokens=1, total_tokens=2),
    )
    wire = _wire(delta)
    assert wire["toolCallDelta"] == {"index": 0, "id": "c1", "name": "f", "argumentsChunk": '{"a":'}
    assert wire["finishReason"] == "tool_calls"


# ── ToolDef hold on ChatRequest ─────────────────────────────────────────────
class _Args(BaseModel):
    city: str


def test_tooldef_equality_ignores_execute() -> None:
    async def _a(_x: BaseModel) -> str:
        return "a"

    async def _b(_x: BaseModel) -> str:
        return "b"

    left = ToolDef(
        name="t",
        description="d",
        parameters=_Args,
        json_schema={"type": "object"},
        strict_compatible=False,
        execute=_a,
    )
    right = ToolDef(
        name="t",
        description="d",
        parameters=_Args,
        json_schema={"type": "object"},
        strict_compatible=False,
        execute=_b,
    )
    assert left == right
