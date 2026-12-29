"""Gemini models reviewed as refusing penalties or logprobs are refused before dispatch."""

import copy
from typing import Any

import pytest

from tokedex.catalogue import load_provider_facts
from tokedex.codecs.canonical import encode_request
from tokedex.core.ir import FidelityError

CODE = "provider.google.generation_control_refused"


def _facts(refused: list[str]) -> dict[str, Any]:
    facts = copy.deepcopy(load_provider_facts())
    facts["google"]["refusedControls"] = [["fixture-model", refused]]
    return facts


def _encode(request: dict[str, Any], facts: dict[str, Any], policy: str = "strict") -> Any:
    return encode_request(
        {"model": "fixture-model", "input": "hi", **request},
        {
            "upstreamModelId": "fixture-model",
            "operation": {"providerDialectId": "google.generate-content"},
        },
        facts,
        fidelity=policy,
    )


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize(
    ("request_fields", "paths"),
    [
        (
            {"presencePenalty": 0.5, "frequencyPenalty": 0.5},
            ["$.presencePenalty", "$.frequencyPenalty"],
        ),
        ({"logprobs": {"enabled": True, "topLogprobs": 2}}, ["$.logprobs"]),
    ],
)
def test_refuses_reviewed_controls(
    policy: str, request_fields: dict[str, Any], paths: list[str]
) -> None:
    with pytest.raises(FidelityError) as caught:
        _encode(request_fields, _facts(["penalties", "logprobs"]), policy)
    assert [issue.path for issue in caught.value.issues if issue.code == CODE] == paths


def test_keeps_controls_the_model_does_not_refuse() -> None:
    body = _encode({"logprobs": {"enabled": False}}, _facts(["penalties", "logprobs"]))
    assert body["generationConfig"]["responseLogprobs"] is False
    body = _encode({"logprobs": {"enabled": True}}, _facts(["penalties"]))
    assert body["generationConfig"]["responseLogprobs"] is True
    body = _encode({"presencePenalty": 0.5}, _facts([]))
    assert body["generationConfig"]["presencePenalty"] == 0.5


@pytest.mark.parametrize("refused", [["penalties"], []], ids=["refused", "taken"])
@pytest.mark.parametrize("policy", ["strict", "best_effort"])
def test_a_zero_penalty_asks_for_nothing_and_is_not_sent(policy: str, refused: list[str]) -> None:
    facts = _facts(refused)
    zero = _encode({"presencePenalty": 0, "frequencyPenalty": 0.0}, facts, policy)
    assert zero == _encode({}, facts, policy)


def test_packaged_facts_refuse_each_reviewed_model() -> None:
    facts = load_provider_facts()
    reviewed = facts["google"]["refusedControls"]
    assert reviewed
    for model, controls in reviewed:
        with pytest.raises(FidelityError) as caught:
            encode_request(
                {
                    "model": model,
                    "input": "hi",
                    "presencePenalty": 0.5,
                    "logprobs": {"enabled": True},
                },
                {
                    "upstreamModelId": model,
                    "operation": {"providerDialectId": "google.generate-content"},
                },
                facts,
            )
        expected = [
            *(["$.presencePenalty"] if "penalties" in controls else []),
            *(["$.logprobs"] if "logprobs" in controls else []),
        ]
        assert [issue.path for issue in caught.value.issues if issue.code == CODE] == expected
