"""Native runtime signatures expose the same typed keywords as their static option bags."""

import inspect
from dataclasses import fields
from typing import get_type_hints

import pytest

from tokedex import AsyncRouter, AsyncRouterOptions, Router, RouterOptions
from tokedex.sdk._native_request_types import GeminiOptions
from tokedex.sdk._native_resources import (
    AsyncChatCompletionsResource,
    AsyncGenerateContentResource,
    AsyncMessagesResource,
    AsyncResponsesResource,
    ChatCompletionsResource,
    GenerateContentResource,
    MessagesResource,
    ResponsesResource,
)
from tokedex.sdk.wire import ChatCompletionsOptions, MessagesOptions, ResponsesOptions


@pytest.mark.parametrize(
    ("resource", "options", "required"),
    [
        (AsyncGenerateContentResource, GeminiOptions, {"model", "contents"}),
        (GenerateContentResource, GeminiOptions, {"model", "contents"}),
        (AsyncResponsesResource, ResponsesOptions, {"model", "input"}),
        (ResponsesResource, ResponsesOptions, {"model", "input"}),
        (AsyncMessagesResource, MessagesOptions, {"model", "messages", "max_tokens"}),
        (MessagesResource, MessagesOptions, {"model", "messages", "max_tokens"}),
        (AsyncChatCompletionsResource, ChatCompletionsOptions, {"model", "messages"}),
        (ChatCompletionsResource, ChatCompletionsOptions, {"model", "messages"}),
    ],
)
def test_native_keywords_are_explicit(resource: type, options: type, required: set[str]) -> None:
    expected = set(get_type_hints(options)) | required | {"self"}
    methods = ["create", "stream"]
    if options is ResponsesOptions:
        methods.append("parse")
    for method in methods:
        parameters = inspect.signature(getattr(resource, method)).parameters
        additional: set[str] = {"text_format"} if method == "parse" else set()
        if method == "create" and options is not GeminiOptions:
            additional.add("stream")
        assert set(parameters) == expected | additional
        assert all(
            parameter.kind != inspect.Parameter.VAR_KEYWORD for parameter in parameters.values()
        )


@pytest.mark.parametrize(
    ("client", "options"), [(Router, RouterOptions), (AsyncRouter, AsyncRouterOptions)]
)
def test_constructor_signature_matches_settings(client: type, options: type) -> None:
    assert set(inspect.signature(client).parameters) == {
        "options",
        "base_url",
        "api_key",
        "default_headers",
        "on_response_headers",
    } | {field.name for field in fields(options)}


@pytest.mark.parametrize("gateway", [False, True])
async def test_sync_and_async_clients_expose_the_same_public_resources(gateway: bool) -> None:
    expected = {"responses", "messages", "chat", "generate_content", "models", "batches", "limits"}
    async with (
        AsyncRouter(base_url="https://gateway.invalid", api_key="fixture")
        if gateway
        else AsyncRouter()
    ) as async_router:
        with (
            Router(base_url="https://gateway.invalid", api_key="fixture") if gateway else Router()
        ) as router:
            for client in (router, async_router):
                assert {name for name in vars(client) if not name.startswith("_")} == expected
                assert hasattr(client.chat, "completions")
