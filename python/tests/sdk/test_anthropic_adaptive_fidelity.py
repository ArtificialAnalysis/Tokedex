"""Manual-only reviewed models require disclosure before approximating adaptive thinking."""

from __future__ import annotations

import json
from typing import Any

import httpx2
import pytest

from tokedex.catalogue import load_provider_facts
from tokedex.core.errors import ConfigurationError
from tokedex.core.provider import CancelToken, RequestContext
from tokedex.core.types import ChatRequest, ReasoningConfig, UserMessage
from tokedex.providers.anthropic import anthropic


async def test_public_anthropic_adaptive_on_manual_model_requires_disclosed_approximation() -> None:
    facts = load_provider_facts()["anthropic"]
    model = next(
        model
        for model, wire in facts["messagesWire"]
        if wire["thinkingBlock"] == "accepted"
        and wire["outputEffort"] != "accepted"
        and wire["adaptiveThinking"] != "accepted"
    )
    sent: list[dict[str, Any]] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200,
            json={
                "id": "fixture-response",
                "model": model,
                "content": [{"type": "text", "text": "ready"}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 1, "output_tokens": 1},
            },
        )

    request = ChatRequest(
        model=model,
        messages=[UserMessage(content="hello")],
        reasoning=ReasoningConfig(mode="adaptive", effort="low"),
        max_output_tokens=4096,
    )
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = anthropic(api_key="fixture", http_client=client)
        with pytest.raises(ConfigurationError) as caught:
            await provider.chat(request, RequestContext(cancel=CancelToken(), fidelity="strict"))
        assert caught.value.data.subkind == "UnsupportedRequest"
        assert not sent
        response = await provider.chat(
            request, RequestContext(cancel=CancelToken(), fidelity="best_effort")
        )
    assert response.text == "ready"
    assert len(sent) == 1 and sent[0]["model"] == model
    assert sent[0]["max_tokens"] == 4096
    assert sent[0]["thinking"] == {"type": "enabled", "budget_tokens": 1024}
    assert "output_config" not in sent[0]
    assert response.fidelity is not None and response.fidelity.policy == "best_effort"
    assert [loss.code for loss in response.fidelity.degradations] == [
        "provider.degradation.anthropic.adaptive_thinking_manual_budget"
    ]
