"""Google factory over the shared canonical codec and transport."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, overload

import httpx2

from tokedex.codecs.canonical import GOOGLE
from tokedex.core.capabilities import ProviderCapability
from tokedex.core.errors import ConfigurationError, ConfigurationErrorData
from tokedex.core.provider import Provider, RequestContext, define_provider
from tokedex.providers.canonical import CanonicalClient, environment_api_key, snapshot_headers

ApiKeyResolver = Callable[[], str | Awaitable[str]]
RequestAuthorizer = Callable[[dict[str, Any], RequestContext], Any]

DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta"
GOOGLE_CAPABILITIES: tuple[ProviderCapability, ...] = (
    "streaming",
    "toolCalling",
    "structuredOutput",
    "reasoning",
    "vision",
)


@dataclass(frozen=True, slots=True)
class GoogleOptions:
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


@overload
def google(options: GoogleOptions, /) -> Provider: ...


@overload
def google(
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
) -> Provider: ...


def google(options: GoogleOptions | None = None, /, **kwargs: Any) -> Provider:
    if options is not None and kwargs:
        raise TypeError("google() accepts either GoogleOptions or keyword arguments, not both")
    options = options or GoogleOptions(**kwargs)
    api_key = options.api_key
    if api_key == "" and options.authorize is None:
        raise ConfigurationError(
            ConfigurationErrorData(subkind="InvalidConfig", message="google(): apiKey is required")
        )
    if api_key is None and options.authorize is None:
        api_key = environment_api_key("google")
    transport = options.http_client or httpx2.AsyncClient()
    base = (options.base_url or DEFAULT_BASE_URL).rstrip("/")
    dialect = GOOGLE
    endpoint = base
    headers = snapshot_headers(
        "google", options.headers, ("x-goog-api-key", "authorization", "content-type")
    )
    client = CanonicalClient(
        name="google",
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
    )
    chat_client = client
    return define_provider(
        name="google",
        capabilities=GOOGLE_CAPABILITIES,
        chat=chat_client.chat,
        stream=chat_client.stream,
        invoke=client.invoke,
        stream_events=client.stream_events,
        analyze_request=client.analyze_request,
        with_defaults=client.with_defaults,
        profile=client.profile(),
        count_input_tokens=client.count_input_tokens if options.native_transport is None else None,
        close=client.close,
    )


__all__ = ["ApiKeyResolver", "GoogleOptions", "google"]
