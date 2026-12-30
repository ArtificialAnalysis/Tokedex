"""Anthropic factory over the shared canonical codec and transport."""

from __future__ import annotations

import re
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, Literal, overload

import httpx2

from tokedex.codecs.anthropic import apply_anthropic_cache_breakpoints
from tokedex.codecs.canonical import MESSAGES
from tokedex.core.capabilities import ProviderCapability
from tokedex.core.errors import ConfigurationError, ConfigurationErrorData
from tokedex.core.provider import Provider, RequestContext, define_provider
from tokedex.providers.canonical import CanonicalClient, environment_api_key, snapshot_headers
from tokedex.providers.request_analysis import MessagesWire

ApiKeyResolver = Callable[[], str | Awaitable[str]]
RequestAuthorizer = Callable[[dict[str, Any], RequestContext], Any]

DEFAULT_BASE_URL = "https://api.anthropic.com"
ANTHROPIC_CAPABILITIES: tuple[ProviderCapability, ...] = (
    "streaming",
    "toolCalling",
    "parallelToolCalls",
    "structuredOutput",
    "vision",
    "reasoning",
    "cacheControlHints",
    "multipleSystemMessages",
)


@dataclass(frozen=True, slots=True)
class AnthropicOptions:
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
    input_modalities: list[str] | None = None
    anthropic_version: str | None = None
    anthropic_beta: list[str] | None = None
    max_output_tokens: int | None = None
    messages_wire: MessagesWire | Callable[[str], MessagesWire] | None = None
    prompt_cache_placement: Literal["automatic", "caller"] | None = None


@overload
def anthropic(options: AnthropicOptions, /) -> Provider: ...


@overload
def anthropic(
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
    input_modalities: list[str] | None = None,
    anthropic_version: str | None = None,
    anthropic_beta: list[str] | None = None,
    max_output_tokens: int | None = None,
    messages_wire: MessagesWire | Callable[[str], MessagesWire] | None = None,
    prompt_cache_placement: Literal["automatic", "caller"] | None = None,
) -> Provider: ...


def anthropic(options: AnthropicOptions | None = None, /, **kwargs: Any) -> Provider:
    if options is not None and kwargs:
        raise TypeError(
            "anthropic() accepts either AnthropicOptions or keyword arguments, not both"
        )
    options = options or AnthropicOptions(**kwargs)
    api_key = options.api_key
    if api_key == "" and options.authorize is None:
        raise ConfigurationError(
            ConfigurationErrorData(
                subkind="InvalidConfig", message="anthropic(): apiKey is required"
            )
        )
    if api_key is None and options.authorize is None:
        api_key = environment_api_key("anthropic")
    base = (options.base_url or DEFAULT_BASE_URL).rstrip("/")
    dialect = MESSAGES
    endpoint = base if options.native_transport is not None else base + "/v1/messages"
    headers = snapshot_headers(
        "anthropic",
        options.headers,
        ("x-api-key", "authorization", "anthropic-version", "anthropic-beta", "content-type"),
    )
    version = options.anthropic_version if options.anthropic_version is not None else "2023-06-01"
    if not version.strip():
        raise ConfigurationError(
            ConfigurationErrorData(
                subkind="InvalidConfig", message="anthropic(): headers must be valid HTTP headers"
            )
        )
    headers.update(snapshot_headers("anthropic", {"anthropic-version": version}))
    if options.anthropic_beta:
        if any(
            not re.fullmatch(r"[!#$%&'*+\-.^_`|~0-9A-Za-z]+", b) for b in options.anthropic_beta
        ):
            raise ConfigurationError(
                ConfigurationErrorData(
                    subkind="InvalidConfig",
                    message="anthropic(): beta header values must be valid HTTP tokens",
                )
            )
        headers["anthropic-beta"] = ",".join(options.anthropic_beta)
    transport = options.http_client or httpx2.AsyncClient()
    client = CanonicalClient(
        name="anthropic",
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
        max_output_tokens=options.max_output_tokens,
        messages_wire=options.messages_wire,
        prompt_cache_placement=options.prompt_cache_placement,
    )
    chat_client = client
    return define_provider(
        name="anthropic",
        capabilities=ANTHROPIC_CAPABILITIES,
        chat=chat_client.chat,
        stream=chat_client.stream,
        invoke=client.invoke,
        stream_events=client.stream_events,
        analyze_request=client.analyze_request,
        with_defaults=client.with_defaults,
        profile=client.profile(),
        count_input_tokens=client.count_input_tokens if options.native_transport is None else None,
        close=client.close,
        apply_cache_breakpoints=apply_anthropic_cache_breakpoints,
    )


__all__ = ["ApiKeyResolver", "AnthropicOptions", "anthropic"]
