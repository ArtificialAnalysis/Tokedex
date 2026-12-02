"""Generated discriminated views narrow payloads while native event models stay compatible."""

from typing import assert_type

from tokedex.sdk import AsyncRouter
from tokedex.sdk.wire import ChatCompletionChunk, MessageStreamEvent, ResponseStreamEvent


def chat_event(event: ChatCompletionChunk) -> None:
    for choice in event.typed()["choices"]:
        for call in choice["delta"].get("tool_calls", []):
            function = call.get("function")
            if function is not None:
                assert_type(function.get("arguments"), str | None)


def response_event(event: ResponseStreamEvent) -> None:
    view = event.typed()
    if view["type"] == "response.output_text.delta":
        assert_type(view["delta"], str)
        assert_type(view["item_id"], str)
    elif view["type"] == "response.completed":
        assert_type(view["response"]["id"], str)


def message_event(event: MessageStreamEvent) -> None:
    view = event.typed()
    if view["type"] == "content_block_delta":
        delta = view["delta"]
        if delta["type"] == "input_json_delta":
            assert_type(delta["partial_json"], str)
        elif delta["type"] == "signature_delta":
            assert_type(delta["signature"], str)


async def native_controls(router: AsyncRouter) -> None:
    await router.messages.create(
        model="fixture",
        messages=[{"role": "user", "content": "hello"}],
        max_tokens=128,
        fallbacks=[{"model": "fallback", "thinking": {"type": "adaptive"}}],
        output_config={"effort": "xhigh"},
    )
    await router.messages.create(
        model="fixture",
        messages=[{"role": "user", "content": "hello"}],
        max_tokens=128,
        fallback_credit_token={"token": "obvious-fixture-credit", "mode": "strict"},
    )
    await router.messages.create(
        model="fixture",
        messages=[{"role": "user", "content": "hello"}],
        max_tokens=128,
        output_config={"effort": "impossible"},  # pyright: ignore[reportArgumentType]
    )
