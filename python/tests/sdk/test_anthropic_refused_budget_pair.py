"""Messages hosts can have different budget rules with and without an output effort."""

from __future__ import annotations

import json
from typing import Any, Literal

import httpx2
import pytest

from tokedex.core.errors import ConfigurationError
from tokedex.core.provider import CancelToken, RequestContext
from tokedex.core.types import ChatRequest, ReasoningConfig, UserMessage
from tokedex.providers.anthropic import anthropic
from tokedex.providers.request_analysis import MessagesWire

TAKES_PAIR = {
    "midConversationSystem": "accepted",
    "thinkingBlock": "accepted",
    "adaptiveThinking": "accepted",
    "outputEffort": "accepted",
    "disabledThinking": "accepted",
}
REFUSES_PAIR = {**TAKES_PAIR, "budgetWithEffort": "refused"}


async def _send(
    wire: MessagesWire, reasoning: ReasoningConfig, fidelity: Literal["strict", "best_effort"]
) -> tuple[list[dict[str, Any]], Any]:
    sent: list[dict[str, Any]] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200,
            json={
                "id": "fixture-response",
                "model": "fixture-model",
                "content": [{"type": "text", "text": "ready"}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 1, "output_tokens": 1},
            },
        )

    request = ChatRequest(
        model="fixture-model",
        messages=[UserMessage(content="hello")],
        reasoning=reasoning,
        max_output_tokens=8192,
    )
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = anthropic(api_key="fixture", http_client=client, messages_wire=wire)
        response = await provider.chat(
            request, RequestContext(cancel=CancelToken(), fidelity=fidelity)
        )
    return sent, response


async def test_a_refused_budget_pair_goes_out_as_adaptive_thinking_at_the_effort() -> None:
    pair = ReasoningConfig(mode="manual", budget_tokens=2048, effort="low")
    with pytest.raises(ConfigurationError) as caught:
        await _send(REFUSES_PAIR, pair, "strict")
    assert caught.value.data.subkind == "UnsupportedRequest"
    sent, response = await _send(REFUSES_PAIR, pair, "best_effort")
    assert sent[0]["thinking"] == {"type": "adaptive"}
    assert sent[0]["output_config"] == {"effort": "low"}
    assert [loss.code for loss in response.fidelity.degradations] == [
        "provider.degradation.anthropic.thinking_budget_omitted"
    ]
    # A host without the fact gets the pair as sent.
    sent, response = await _send(TAKES_PAIR, pair, "strict")
    assert sent[0]["thinking"] == {"type": "enabled", "budget_tokens": 2048}
    assert sent[0]["output_config"] == {"effort": "low"}
    # A budget alone stays a manual budget, unreported.
    sent, response = await _send(
        REFUSES_PAIR, ReasoningConfig(mode="manual", budget_tokens=2048), "strict"
    )
    assert sent[0]["thinking"] == {"type": "enabled", "budget_tokens": 2048}
    assert "output_config" not in sent[0]
    assert not (response.fidelity and response.fidelity.degradations)


async def test_a_host_can_require_a_larger_budget_only_without_an_effort() -> None:
    wire: MessagesWire = {**TAKES_PAIR, "minimumThinkingBudgetWithoutEffort": 2048}
    small = ReasoningConfig(mode="manual", budget_tokens=2047)
    with pytest.raises(ConfigurationError) as caught:
        await _send(wire, small, "best_effort")
    assert caught.value.data.subkind == "UnsupportedRequest"
    sent, _ = await _send(wire, ReasoningConfig(mode="manual", budget_tokens=2048), "strict")
    assert sent[0]["thinking"] == {"type": "enabled", "budget_tokens": 2048}
    assert "output_config" not in sent[0]
    pair = ReasoningConfig(mode="manual", budget_tokens=1024, effort="high")
    sent, _ = await _send(wire, pair, "best_effort")
    assert sent[0]["thinking"] == {"type": "enabled", "budget_tokens": 1024}
    assert sent[0]["output_config"] == {"effort": "high"}
    sent, _ = await _send(TAKES_PAIR, small, "strict")
    assert sent[0]["thinking"] == {"type": "enabled", "budget_tokens": 2047}


async def test_a_host_can_refuse_an_effort_only_with_thinking() -> None:
    wire = {**TAKES_PAIR, "refusedEffortWithThinking": "medium"}
    for request in [
        ReasoningConfig(mode="adaptive", effort="medium"),
        ReasoningConfig(mode="manual", effort="medium", budget_tokens=2048),
    ]:
        with pytest.raises(ConfigurationError) as caught:
            await _send(wire, request, "best_effort")
        assert caught.value.data.subkind == "UnsupportedRequest"
    sent, _ = await _send(wire, ReasoningConfig(effort="medium"), "strict")
    assert sent[0]["output_config"] == {"effort": "medium"}
    assert "thinking" not in sent[0]
