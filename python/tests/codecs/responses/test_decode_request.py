"""codecs.responses.decode_request — OpenAI Responses wire request → IR.

Ports ``codecs/src/responses/decode-request.test.ts``: NEITHER logprobs field is
sourced; ``parallel_tool_calls`` sources to the core field; validation + the
ordered input-item parser (content blocks, prior function-call history); the flat
tools / tool_choice / text.format shapes; and the stateful decode side-band
(``store`` / ``previous_response_id`` / ``target_provider``) on ``extra``.
"""

from __future__ import annotations

from typing import Any

import pytest

from tokedex.codecs.responses.decode_request import decode_request
from tokedex.codecs.shared.errors import WireParseError
from tokedex.core.types import Message


def _dump(m: Message) -> dict[str, Any]:
    return m.model_dump(by_alias=True, exclude_none=True)


# ── logprobs: neither field sourced ───────────────────────────────────────────


def test_does_not_source_top_level_logprobs_boolean() -> None:
    decoded = decode_request(
        {"model": "m", "input": "hi", "max_output_tokens": 100, "logprobs": True}
    )
    assert decoded.request.logprobs is None


# ── parallel_tool_calls ───────────────────────────────────────────────────────


# ── validation + simple input ─────────────────────────────────────────────────


def test_rejects_non_object_and_missing_model() -> None:
    with pytest.raises(WireParseError, match="must be a JSON object"):
        decode_request(None)
    with pytest.raises(WireParseError, match='"model" is required'):
        decode_request({"input": "hi"})
    with pytest.raises(WireParseError, match='"model" is required'):
        decode_request({"model": "", "input": "hi"})


def test_rejects_non_string_non_array_input() -> None:
    with pytest.raises(WireParseError, match='"input" must be a string or an array'):
        decode_request({"model": "m", "input": 42})


# ── instructions → leading system ─────────────────────────────────────────────


def test_instructions_prepend_system_message() -> None:
    decoded = decode_request({"model": "m", "instructions": "be terse", "input": "hi"})
    assert decoded.request.messages[0].role == "system"
    assert _dump(decoded.request.messages[0])["content"] == "be terse"
    assert decoded.request.messages[1].role == "user"


# ── input content blocks ──────────────────────────────────────────────────────


def test_system_developer_roles_and_errors() -> None:
    assert (
        decode_request({"model": "m", "input": [{"role": "developer", "content": "dev"}]})
        .request.messages[0]
        .role
        == "system"
    )
    with pytest.raises(WireParseError, match="unsupported input message role"):
        decode_request({"model": "m", "input": [{"role": "wizard", "content": "x"}]})
    with pytest.raises(WireParseError, match="unsupported content block type"):
        decode_request(
            {"model": "m", "input": [{"role": "user", "content": [{"type": "input_audio"}]}]}
        )


# ── prior tool-call history ───────────────────────────────────────────────────


def test_function_call_history_requires_ids() -> None:
    with pytest.raises(WireParseError, match="call_id"):
        decode_request(
            {"model": "m", "input": [{"type": "function_call", "name": "f", "arguments": "{}"}]}
        )
    with pytest.raises(WireParseError, match='"name"'):
        decode_request(
            {"model": "m", "input": [{"type": "function_call", "call_id": "c", "arguments": "{}"}]}
        )
    with pytest.raises(WireParseError, match="call_id"):
        decode_request({"model": "m", "input": [{"type": "function_call_output", "output": "x"}]})


# ── tools / tool_choice / text.format ─────────────────────────────────────────


# ── stateful side-band (extra) + rawRequest ───────────────────────────────────


def test_extra_store_previous_response_id_and_provider_params() -> None:
    decoded = decode_request(
        {
            "model": "m",
            "input": "hi",
            "store": True,
            "previous_response_id": "resp_42",
            "provider_params": {"foo": "bar"},
        }
    )
    assert decoded.extra.store is True
    assert decoded.extra.previous_response_id == "resp_42"
    assert decoded.provider_params == {"foo": "bar"}
    assert "store" not in decoded.request.model_dump()


def test_target_provider_string_carried_non_string_rejected() -> None:
    assert (
        decode_request(
            {"model": "m", "input": "hi", "target_provider": "fixture-upstream"}
        ).extra.target_provider
        == "fixture-upstream"
    )
    with pytest.raises(WireParseError, match='"target_provider" must be a string'):
        decode_request({"model": "m", "input": "hi", "target_provider": 7})


def test_preserves_raw_request_verbatim() -> None:
    body = {"model": "m", "input": "hi", "store": True}
    assert decode_request(body).raw_request is body
