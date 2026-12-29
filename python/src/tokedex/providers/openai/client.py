"""Openai factory over the shared canonical codec and transport."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, Literal, overload

import httpx2

from tokedex.codecs.canonical import CHAT, RESPONSES
from tokedex.core.capabilities import ProviderCapability
from tokedex.core.errors import ConfigurationError, ConfigurationErrorData
from tokedex.core.provider import Provider, RequestContext, define_provider
from tokedex.providers.canonical import CanonicalClient, environment_api_key, snapshot_headers

ApiKeyResolver = Callable[[], str | Awaitable[str]]
RequestAuthorizer = Callable[[dict[str, Any], RequestContext], Any]

DEFAULT_BASE_URL = "https://api.openai.com"
OPENAI_CAPABILITIES: tuple[ProviderCapability, ...] = (
    "streaming",
    "toolCalling",
    "parallelToolCalls",
    "structuredOutput",
    "vision",
    "reasoning",
    "multipleSystemMessages",
)


@dataclass(frozen=True, slots=True)
class OpenAiOptions:
    api_key: str | ApiKeyResolver | None = field(default=None, repr=False)
    authorize: RequestAuthorizer | None = None
    native_transport: Mapping[str, str] | None = None
    model_path_segments: list[str] | None = None
    base_url: str | None = None
    default_args: Mapping[str, Any] | None = None
    headers: Mapping[str, str] | None = None
    http_client: httpx2.AsyncClient | None = None
    keep_raw: bool = False
    metadata_namespace: str | None = None
    # Borrowed document-only transport; provider clients are refused.
    fetch_document: httpx2.AsyncBaseTransport | None = None
    input_modalities: list[str] | None = None
    api: Literal["responses", "chat_completions"] = "responses"


@overload
def openai(options: OpenAiOptions, /) -> Provider: ...


@overload
def openai(
    *,
    api_key: str | ApiKeyResolver | None = None,
    authorize: RequestAuthorizer | None = None,
    native_transport: Mapping[str, str] | None = None,
    model_path_segments: list[str] | None = None,
    base_url: str | None = None,
    default_args: Mapping[str, Any] | None = None,
    headers: Mapping[str, str] | None = None,
    http_client: httpx2.AsyncClient | None = None,
    keep_raw: bool = False,
    metadata_namespace: str | None = None,
    fetch_document: httpx2.AsyncBaseTransport | None = None,
    input_modalities: list[str] | None = None,
    api: Literal["responses", "chat_completions"] = "responses",
) -> Provider: ...


def openai(options: OpenAiOptions | None = None, /, **kwargs: Any) -> Provider:
    if options is not None and kwargs:
        raise TypeError("openai() accepts either OpenAiOptions or keyword arguments, not both")
    options = options or OpenAiOptions(**kwargs)
    api_key = options.api_key
    if api_key == "" and options.authorize is None:
        raise ConfigurationError(
            ConfigurationErrorData(subkind="InvalidConfig", message="openai(): apiKey is required")
        )
    if api_key is None and options.authorize is None:
        api_key = environment_api_key("openai")
    transport = options.http_client or httpx2.AsyncClient()
    base = (options.base_url or DEFAULT_BASE_URL).rstrip("/")
    dialect = RESPONSES if options.api == "responses" else CHAT
    if options.api not in {"responses", "chat_completions"}:
        raise ConfigurationError(
            ConfigurationErrorData(subkind="InvalidConfig", message="unknown OpenAI API")
        )
    endpoint = (
        base
        if options.native_transport is not None
        else base + ("/v1/responses" if dialect == RESPONSES else "/v1/chat/completions")
    )
    headers = snapshot_headers("openai", options.headers, ("authorization", "content-type"))
    client = CanonicalClient(
        name="openai",
        dialect=dialect,
        api_key=api_key,
        base_url=endpoint,
        http_client=transport,
        owns_client=options.http_client is None,
        headers=headers,
        default_args=options.default_args,
        keep_raw=options.keep_raw,
        input_modalities=options.input_modalities,
        native_transport=options.native_transport,
        model_path_segments=options.model_path_segments,
        authorize=options.authorize,
        metadata_namespace=options.metadata_namespace,
        fetch_document=options.fetch_document,
    )
    chat_client = client
    if dialect == RESPONSES:
        chat_client = CanonicalClient(
            name="openai",
            dialect=CHAT,
            api_key=api_key,
            base_url=base if options.native_transport else base + "/v1/chat/completions",
            http_client=transport,
            headers=headers,
            default_args=options.default_args,
            keep_raw=options.keep_raw,
            input_modalities=options.input_modalities,
            native_transport=options.native_transport,
            model_path_segments=options.model_path_segments,
            authorize=options.authorize,
            metadata_namespace=options.metadata_namespace,
            fetch_document=options.fetch_document,
        )
    return define_provider(
        name="openai",
        capabilities=OPENAI_CAPABILITIES,
        chat=chat_client.chat,
        stream=chat_client.stream,
        invoke=client.invoke,
        stream_events=client.stream_events,
        analyze_request=client.analyze_request,
        with_defaults=client.with_defaults,
        profile=client.profile(),
        close=client.close,
    )


__all__ = ["ApiKeyResolver", "OpenAiOptions", "openai"]
