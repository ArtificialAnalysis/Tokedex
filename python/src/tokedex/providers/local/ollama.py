"""Ollama preset over the shared canonical OpenAI-compatible provider."""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any, overload

import httpx2

from tokedex.core.provider import Provider
from tokedex.providers.openai_compatible.client import (
    ApiKeyResolver,
    LocalLlmDeclarativeCapability,
    openai_compatible,
)

__all__ = ["OllamaOptions", "ollama"]

OLLAMA_DEFAULT_BASE_URL = "http://localhost:11434"


@dataclass(frozen=True, slots=True)
class OllamaOptions:
    """Ollama connection and model capability options."""

    base_url: str | None = None
    api_key: str | ApiKeyResolver | None = field(default=None, repr=False)
    capabilities: Iterable[LocalLlmDeclarativeCapability] | None = None
    default_args: Mapping[str, Any] | None = None
    headers: Mapping[str, str] | None = None
    http_client: httpx2.AsyncClient | None = None
    keep_raw: bool = False


@overload
def ollama(options: OllamaOptions, /) -> Provider: ...


@overload
def ollama(
    *,
    base_url: str | None = None,
    api_key: str | ApiKeyResolver | None = None,
    capabilities: Iterable[LocalLlmDeclarativeCapability] | None = None,
    default_args: Mapping[str, Any] | None = None,
    headers: Mapping[str, str] | None = None,
    http_client: httpx2.AsyncClient | None = None,
    keep_raw: bool = False,
) -> Provider: ...


def ollama(
    options: OllamaOptions | None = None,
    /,
    *,
    base_url: str | None = None,
    api_key: str | ApiKeyResolver | None = None,
    capabilities: Iterable[LocalLlmDeclarativeCapability] | None = None,
    default_args: Mapping[str, Any] | None = None,
    headers: Mapping[str, str] | None = None,
    http_client: httpx2.AsyncClient | None = None,
    keep_raw: bool = False,
) -> Provider:
    """Connect to Ollama's OpenAI-compatible Chat Completions endpoint.

    Authentication is optional. Declare capabilities supported by the loaded
    model; all request execution uses the shared canonical provider.
    """
    if options is not None:
        if (
            any(
                value is not None
                for value in (
                    base_url,
                    api_key,
                    capabilities,
                    default_args,
                    headers,
                    http_client,
                )
            )
            or keep_raw
        ):
            raise TypeError("pass OllamaOptions or keyword arguments, not both")
        base_url = options.base_url
        api_key = options.api_key
        capabilities = options.capabilities
        default_args = options.default_args
        headers = options.headers
        http_client = options.http_client
        keep_raw = options.keep_raw
    return openai_compatible(
        name="ollama",
        base_url=base_url if base_url is not None else OLLAMA_DEFAULT_BASE_URL,
        api_key=api_key,
        capabilities=capabilities,
        default_args=default_args,
        headers=headers,
        http_client=http_client,
        keep_raw=keep_raw,
    )
