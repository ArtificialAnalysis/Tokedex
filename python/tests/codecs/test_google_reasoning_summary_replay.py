"""A replayed reasoning summary on the way to Gemini.

The TypeScript reference is ``codecs/src/google/canonical.test.ts`` ("a replayed reasoning
summary"). Grok Build sends a Gemini reasoning item back with its text copied into the
summary; that summary adds nothing and is dropped. Any other replayed summary is refused.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Literal

import pytest

from tokedex.catalogue import load_provider_facts
from tokedex.codecs import canonical
from tokedex.codecs.public import responses_request
from tokedex.core.ir import FidelityError

Json = dict[str, Any]

google_encoder = canonical._google_request  # pyright: ignore[reportPrivateUsage]

RECORDED: Json = json.loads(
    (
        Path(__file__).resolve().parents[3]
        / "conformance"
        / "fixtures"
        / "grok_build_gemini_second_turn_request.json"
    ).read_text()
)
REASONING = next(i for i, item in enumerate(RECORDED["input"]) if item["type"] == "reasoning")
THOUGHT: str = RECORDED["input"][REASONING]["content"][0]["text"]
DEPLOYMENT: Json = {"upstreamModelId": "fixture-gemini", "providerId": "google"}


def _contents(body: Json, fidelity: Literal["strict", "best_effort"]) -> list[Json]:
    return google_encoder(responses_request(body), DEPLOYMENT, load_provider_facts(), fidelity)[
        "contents"
    ]


def test_a_summary_that_repeats_its_reasoning_text_is_dropped() -> None:
    # Strict refuses only what the bare codec cannot admit: nothing on the reasoning item.
    try:
        _contents(RECORDED, "strict")
    except FidelityError as error:
        assert not [
            issue for issue in error.issues if issue.path.startswith(f"$.input[{REASONING}]")
        ]
    # The bare codec has no Group admission for the recorded unsigned call: best effort.
    contents = _contents(RECORDED, "best_effort")
    model = next(content for content in contents if content["role"] == "model")
    assert model["parts"][0] == {"thought": True, "text": THOUGHT}
    assert json.dumps(contents).count(json.dumps(THOUGHT)) == 1


@pytest.mark.parametrize("fidelity", ["strict", "best_effort"])
def test_a_summary_that_says_something_else_is_still_refused(
    fidelity: Literal["strict", "best_effort"],
) -> None:
    input_items = [
        {**item, "summary": [{"type": "summary_text", "text": "A summary of other work."}]}
        if index == REASONING
        else item
        for index, item in enumerate(RECORDED["input"])
    ]
    with pytest.raises(FidelityError) as raised:
        _contents({**RECORDED, "input": input_items}, fidelity)
    assert [(issue.code, issue.path) for issue in raised.value.issues] == [
        (
            "provider.fidelity.google.reasoning_summary_replay",
            f"$.input[{REASONING}].summary",
        )
    ]
