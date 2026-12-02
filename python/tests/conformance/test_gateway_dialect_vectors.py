"""Shared gateway-dialect vectors, run through the Python codecs.

``conformance/vectors/gateway-dialects/tool-call-signature.json`` is the
language-agnostic contract for the provider-neutral ``ToolCall.signature`` on
the three SERVER dialects: where each spells it, that an unsigned call emits a
byte-identical no-key wire, and that an empty-string signature is absent in both
directions. Each case is a two-leg fixed point — IR → wire (exact object
equality, so an extra key fails) and wire → IR — so the Python codecs and the
TS canon agree on the bytes a client sees and on what a client echo restores.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any, cast

import pytest

from tokedex.codecs.anthropic.decode_request import decode_request as anthropic_decode_request
from tokedex.codecs.anthropic.encode import encode_response as anthropic_encode_response
from tokedex.codecs.openai_chat.decode_request import decode_request as chat_decode_request
from tokedex.codecs.openai_chat.encode import encode_response as chat_encode_response
from tokedex.codecs.responses.decode_request import decode_request as responses_decode_request
from tokedex.codecs.responses.encode import encode_response as responses_encode_response
from tokedex.conformance import (
    GatewayDialectCase,
    GatewayDialectFile,
    GatewayDialectGroup,
    load_gateway_dialect_file,
    load_gateway_dialects_index,
)
from tokedex.core.codec import Decoded, EncodeMeta
from tokedex.core.types import AssistantMessage, ChatResponse, ToolCall

_FILES = [load_gateway_dialect_file(name) for name in load_gateway_dialects_index().files]


def _cases(file: GatewayDialectFile) -> list[tuple[GatewayDialectFile, GatewayDialectGroup, Any]]:
    return [(file, group, case) for group in file.dialects for case in group.cases]


_CASES = [entry for file in _FILES for entry in _cases(file)]

# Per-dialect adapters: encode the IR response, pluck the ONE tool-call wire
# object the dialect emits, and decode a full wire request back to IR.
_EncodeFn = Callable[[ChatResponse, EncodeMeta], dict[str, Any]]
_PluckFn = Callable[[dict[str, Any]], dict[str, Any]]
_DecodeFn = Callable[[dict[str, Any]], Decoded[Any]]


def _pluck_chat(wire: dict[str, Any]) -> dict[str, Any]:
    choices = cast("list[dict[str, Any]]", wire["choices"])
    return cast("list[dict[str, Any]]", choices[0]["message"]["tool_calls"])[0]


def _pluck_responses(wire: dict[str, Any]) -> dict[str, Any]:
    items = cast("list[dict[str, Any]]", wire["output"])
    return next(item for item in items if item["type"] == "function_call")


def _pluck_anthropic(wire: dict[str, Any]) -> dict[str, Any]:
    blocks = cast("list[dict[str, Any]]", wire["content"])
    return blocks[0]


_ADAPTERS: dict[str, tuple[_EncodeFn, _PluckFn, _DecodeFn]] = {
    "openai-chat": (chat_encode_response, _pluck_chat, chat_decode_request),
    "responses": (responses_encode_response, _pluck_responses, responses_decode_request),
    "anthropic": (anthropic_encode_response, _pluck_anthropic, anthropic_decode_request),
}


def _ir_tool_calls(decoded: Decoded[Any]) -> list[dict[str, Any]]:
    """Every assistant tool call in the decoded request, as plain IR dicts
    (``signature`` omitted when absent — matching the vector spelling)."""
    out: list[dict[str, Any]] = []
    for message in decoded.request.messages:
        if not isinstance(message, AssistantMessage) or message.tool_calls is None:
            continue
        for call in message.tool_calls:
            out.append(_ir_tool_call(call))
    return out


def _ir_tool_call(call: ToolCall) -> dict[str, Any]:
    fields: dict[str, Any] = {"id": call.id, "name": call.name, "arguments": call.arguments}
    if call.signature is not None:
        fields["signature"] = call.signature
    return fields


def _case_id(entry: tuple[GatewayDialectFile, GatewayDialectGroup, GatewayDialectCase]) -> str:
    file, group, case = entry
    return f"{file.name}-{group.dialect}-{case.name}"


def _group_id(entry: tuple[GatewayDialectFile, GatewayDialectGroup]) -> str:
    file, group = entry
    return f"{file.name}-{group.dialect}"


_GROUPS = [(file, group) for file in _FILES for group in file.dialects]


@pytest.mark.parametrize("entry", _CASES, ids=_case_id)
def test_egress_matches_the_expected_tool_call_wire(
    entry: tuple[GatewayDialectFile, GatewayDialectGroup, GatewayDialectCase],
) -> None:
    file, group, case = entry
    encode, pluck, _ = _ADAPTERS[group.dialect]
    meta = EncodeMeta(id=file.meta.id, model=file.meta.model, created=file.meta.created)
    wire = encode(ChatResponse.model_validate(case.egress.response), meta)
    assert pluck(wire) == case.egress.expected_tool_call_wire


@pytest.mark.parametrize("entry", _CASES, ids=_case_id)
def test_ingress_matches_the_expected_ir_tool_calls(
    entry: tuple[GatewayDialectFile, GatewayDialectGroup, GatewayDialectCase],
) -> None:
    _, group, case = entry
    _, _, decode = _ADAPTERS[group.dialect]
    assert _ir_tool_calls(decode(case.ingress.wire_request)) == case.ingress.expected_tool_calls


@pytest.mark.parametrize("entry", _GROUPS, ids=_group_id)
def test_signed_case_is_a_wire_ir_wire_fixed_point(
    entry: tuple[GatewayDialectFile, GatewayDialectGroup],
) -> None:
    file, group = entry
    case = next(case for case in group.cases if case.name == "signed_survives_wire_to_ir_to_wire")
    encode, pluck, decode = _ADAPTERS[group.dialect]
    decoded_calls = _ir_tool_calls(decode(case.ingress.wire_request))
    assert decoded_calls[0]["signature"] == file.signature

    response = ChatResponse.model_validate(case.egress.response).model_copy(
        update={"tool_calls": [ToolCall.model_validate(call) for call in decoded_calls]}
    )
    meta = EncodeMeta(id=file.meta.id, model=file.meta.model, created=file.meta.created)
    assert pluck(encode(response, meta)) == case.egress.expected_tool_call_wire


@pytest.mark.parametrize("entry", _GROUPS, ids=_group_id)
def test_unsigned_and_empty_signatures_share_the_same_keyless_wire(
    entry: tuple[GatewayDialectFile, GatewayDialectGroup],
) -> None:
    _, group = entry
    unsigned = next(case for case in group.cases if case.name == "unsigned_emits_no_signature_key")
    empty = next(
        case for case in group.cases if case.name == "empty_signature_is_absent_in_both_directions"
    )

    assert empty.egress.expected_tool_call_wire == unsigned.egress.expected_tool_call_wire
    assert "signature" not in json.dumps(unsigned.egress.expected_tool_call_wire)
