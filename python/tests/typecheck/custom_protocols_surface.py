"""Custom protocol declarations remain typed at both public import paths."""

# Every ignored diagnostic is intentional; widening a type fails this proof.
# pyright: reportUnnecessaryTypeIgnoreComment=true

from collections.abc import Awaitable, Callable
from typing import assert_type

from tokedex import (
    AsyncRouterOptions,
    RouterCustomModel,
    RouterCustomProtocol,
    RouterMessagesConfig,
    RouterOptions,
)
from tokedex.sdk import RouterCustomModel as SdkCustomModel
from tokedex.sdk import RouterCustomProtocol as SdkProtocol
from tokedex.sdk import RouterMessagesConfig as SdkMessagesConfig


def check_custom_protocols(key: Callable[[], str | Awaitable[str]]) -> None:
    # The existing positional declaration and implicit Chat protocol stay valid.
    chat = RouterCustomModel("local", "https://fixture.invalid", "native", key, False)
    responses = RouterCustomModel(
        "responses", "https://fixture.invalid", protocol="openai.responses"
    )
    config: RouterMessagesConfig = {"api_version": "2023-06-01", "max_output_tokens": 128}
    messages = RouterCustomModel(
        "messages", "https://fixture.invalid", protocol="anthropic.messages", messages=config
    )
    # Unset only on a provider-hosted model, whose router reads it from the provider's APIs.
    assert_type(chat.protocol, RouterCustomProtocol | None)
    assert_type(responses.protocol, SdkProtocol | None)
    assert_type(messages.messages, RouterMessagesConfig | None)
    assert_type(SdkCustomModel("local", "https://fixture.invalid"), RouterCustomModel)
    assert_type(
        SdkMessagesConfig(api_version="2023-06-01", max_output_tokens=64), RouterMessagesConfig
    )
    _ = RouterOptions(custom_models=(chat, responses, messages))
    _ = AsyncRouterOptions(custom_models=(chat, responses, messages))

    _ = RouterCustomModel("bad", "https://fixture.invalid", protocol="messages")  # pyright: ignore[reportArgumentType]
    _ = RouterCustomModel("bad", "https://fixture.invalid", protocol=42)  # pyright: ignore[reportArgumentType]
    _ = RouterCustomModel("bad", "https://fixture.invalid", messages={"api_version": "2023-06-01"})  # pyright: ignore[reportArgumentType]
    _ = RouterCustomModel(
        "bad",
        "https://fixture.invalid",
        messages={"api_version": "future", "max_output_tokens": 64},  # pyright: ignore[reportArgumentType]
    )
    _ = RouterMessagesConfig(api_version="2023-06-01", max_output_tokens="many")  # pyright: ignore[reportArgumentType]
    _ = RouterMessagesConfig(api_version="2023-06-01", max_output_tokens=64, beta="uninstalled")  # pyright: ignore[reportCallIssue]
    _ = RouterCustomModel("bad", "https://fixture.invalid", None, None, True, "openai.responses")  # pyright: ignore[reportCallIssue]
