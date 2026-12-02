"""Density-aware token estimation for the routing context and window guard."""

from __future__ import annotations

import base64
import random

from tokedex.adaptive.ports import JsonObject
from tokedex.adaptive.turns import estimate_input_tokens, turn_context


def test_dense_base64_estimates_near_two_thirds_of_characters() -> None:
    random.seed(11)
    blob = base64.b64encode(bytes(random.getrandbits(8) for _ in range(90_000))).decode()
    estimate = estimate_input_tokens(blob)
    # grok-4.6 measured ~1.47 chars/token on base64; len // 4 would be ~30k and
    # admit an over-window request. The dense rate lands within the real range.
    assert estimate >= len(blob) // 2
    assert estimate <= len(blob)


def test_turn_context_counts_dense_tool_results_at_the_dense_rate() -> None:
    random.seed(12)
    blob = base64.b64encode(bytes(random.getrandbits(8) for _ in range(90_000))).decode()
    messages: list[JsonObject] = [
        {"role": "system", "content": "You are a synthetic coding agent."},
        {"role": "user", "content": "Read the audio file."},
        {"role": "assistant", "content": "Reading."},
        {"role": "user", "content": f"File dump follows.\n{blob}"},
    ]
    context = turn_context(messages, 3, "grok", 10.0)
    assert context.input_tokens >= len(blob) // 2


def test_many_short_messages_aggregate_before_rounding() -> None:
    messages: list[JsonObject] = [{"role": "user", "content": "yes"}] * 1_000
    context = turn_context(messages, 2, "grok", 10.0)
    # Independent flooring would count zero; the aggregate is ~3000 chars / 4.
    assert context.input_tokens >= 700


def test_line_wrapped_hex_dump_is_counted_dense() -> None:
    random.seed(14)
    digits = "".join(random.choice("0123456789abcdef") for _ in range(120_000))
    wrapped = "\n".join(digits[i : i + 60] for i in range(0, len(digits), 60))
    estimate = estimate_input_tokens(wrapped)
    # xxd -p wraps at 60 columns; the block still tokenizes at the dense rate.
    assert estimate >= len(wrapped) // 2


def test_wrapped_prose_paragraphs_stay_at_the_prose_rate() -> None:
    paragraph = "\n".join("the quick brown fox jumps over the lazy dog again" for _ in range(400))
    assert estimate_input_tokens(paragraph) == len(paragraph) // 4


def test_tool_call_arguments_and_tool_use_inputs_are_counted() -> None:
    random.seed(15)
    blob = base64.b64encode(bytes(random.getrandbits(8) for _ in range(90_000))).decode()
    messages: list[JsonObject] = [
        {"role": "user", "content": "Write the audio file."},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "call-1",
                    "type": "function",
                    "function": {"name": "write_file", "arguments": f'{{"data": "{blob}"}}'},
                }
            ],
        },
        {
            "role": "assistant",
            "content": [
                {"type": "tool_use", "id": "toolu_1", "name": "write_file", "input": {"data": blob}}
            ],
        },
    ]
    context = turn_context(messages, 2, "grok", 10.0)
    # Both dialects' call payloads are forwarded on the wire, so both count.
    assert context.input_tokens >= 2 * (len(blob) // 2)
