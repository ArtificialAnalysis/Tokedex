"""Convenience orchestration preserves the engine's typed refusal boundary."""

from __future__ import annotations

import httpx2
import pytest

from tokedex import run_tools, stream_tools
from tokedex.core.ir import FidelityError
from tokedex.core.types import UserMessage
from tokedex.engine import GatewayError
from tokedex.sdk import AsyncRouter, RouterCustomModel


@pytest.mark.parametrize("operation", ["run", "run_stream"])
@pytest.mark.parametrize("failure", ["missing", "fidelity"])
async def test_orchestration_preserves_typed_engine_errors_without_dispatch(
    operation: str, failure: str
) -> None:
    dispatches = 0

    def upstream(request: httpx2.Request) -> httpx2.Response:
        nonlocal dispatches
        dispatches += 1
        raise AssertionError("engine admission must fail before provider dispatch")

    model = "missing" if failure == "missing" else "fixture-custom"
    messages = [
        UserMessage.model_validate(
            {
                "content": "hello"
                if failure == "missing"
                else [
                    {
                        "type": "image",
                        "source": {"type": "url", "url": "https://example.invalid/image.png"},
                    }
                ]
            }
        )
    ]
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with AsyncRouter(
            credentials={},
            custom_models=[
                RouterCustomModel(
                    "fixture-custom", "http://127.0.0.1:9", protocol="openai.responses"
                )
            ],
            http_client=client,
        ) as router:
            expected = GatewayError if failure == "missing" else FidelityError
            with pytest.raises(expected) as caught:
                if operation == "run":
                    await run_tools(router, messages, model=model, tools=[])
                else:
                    _ = [
                        event
                        async for event in stream_tools(router, messages, model=model, tools=[])
                    ]
            if isinstance(caught.value, GatewayError):
                assert caught.value.kind == "NotFound"
                assert "not served" in str(caught.value)
            else:
                assert caught.value.phase == "request"
                assert caught.value.issues
                assert any("input" in issue.path for issue in caught.value.issues)
            assert dispatches == 0
