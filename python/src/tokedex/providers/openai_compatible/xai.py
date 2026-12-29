"""xAI's reviewed Chat Completions and Responses provider presets.

Both use the shared canonical codecs at the fixed xAI endpoint. Omitted API keys
resolve ``XAI_API_KEY`` for each request, so environment credential rotation is observed.
"""

from __future__ import annotations

import inspect
import os
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any, Literal, overload

import httpx2

from tokedex.codecs.canonical import RESPONSES
from tokedex.core.errors import ConfigurationError, ConfigurationErrorData
from tokedex.core.provider import Provider, RequestContext
from tokedex.providers.canonical import canonical_provider, snapshot_headers
from tokedex.providers.openai_compatible.client import (
    ApiKeyResolver,
    LocalLlmDeclarativeCapability,
    OpenAiCompatibleDocumentInput,
    openai_compatible,
)

__all__ = ["XAI_BASE_URL", "XaiOptions", "xai"]

#: The fixed xAI base URL. The ``/v1`` path prefix is added by the preset, giving
#: ``https://api.x.ai/v1/chat/completions``.
XAI_BASE_URL = "https://api.x.ai"


@dataclass(frozen=True, slots=True)
class XaiOptions:
    """Options for :func:`xai` (the TS ``XaiOptions`` interface).

    Mirrors :class:`OpenAiCompatibleOptions` with the endpoint knobs
    (``base_url`` / ``name`` / ``path_prefix``) removed — the endpoint is fixed.
    Pass an instance directly to :func:`xai`, or use the equivalent keyword
    arguments.
    """

    api_key: str | ApiKeyResolver | None = field(default=None, repr=False)
    authorize: Callable[[dict[str, Any], RequestContext], Any] | None = None
    api: Literal["chat_completions", "responses"] = "chat_completions"
    capabilities: Iterable[LocalLlmDeclarativeCapability] | None = None
    default_args: Mapping[str, Any] | None = None
    headers: Mapping[str, str] | None = None
    http_client: httpx2.AsyncClient | None = None
    keep_raw: bool = False
    metadata_namespace: str | None = None
    input_modalities: list[str] | None = None
    document_input: OpenAiCompatibleDocumentInput | None = None


@overload
def xai(options: XaiOptions, /) -> Provider: ...


@overload
def xai(
    *,
    api_key: str | ApiKeyResolver | None = None,
    authorize: Callable[[dict[str, Any], RequestContext], Any] | None = None,
    api: Literal["chat_completions", "responses"] = "chat_completions",
    capabilities: Iterable[LocalLlmDeclarativeCapability] | None = None,
    default_args: Mapping[str, Any] | None = None,
    headers: Mapping[str, str] | None = None,
    http_client: httpx2.AsyncClient | None = None,
    keep_raw: bool = False,
    metadata_namespace: str | None = None,
    input_modalities: list[str] | None = None,
    document_input: OpenAiCompatibleDocumentInput | None = None,
) -> Provider: ...


def xai(
    options: XaiOptions | None = None,
    /,
    *,
    api_key: str | ApiKeyResolver | None = None,
    authorize: Callable[[dict[str, Any], RequestContext], Any] | None = None,
    api: Literal["chat_completions", "responses"] = "chat_completions",
    capabilities: Iterable[LocalLlmDeclarativeCapability] | None = None,
    default_args: Mapping[str, Any] | None = None,
    headers: Mapping[str, str] | None = None,
    http_client: httpx2.AsyncClient | None = None,
    keep_raw: bool = False,
    metadata_namespace: str | None = None,
    input_modalities: list[str] | None = None,
    document_input: OpenAiCompatibleDocumentInput | None = None,
) -> Provider:
    """Build an xAI provider for its OpenAI-compatible Chat Completions API at the
    fixed ``https://api.x.ai/v1`` endpoint.

    ``XaiOptions`` and keyword arguments are equivalent and cannot be mixed.
    ``http_client`` is the test seam — when omitted a fresh
    :class:`httpx2.AsyncClient` is built (and closed by the provider's ``close()``).
    """
    if options is not None:
        if (
            any(
                value is not None
                for value in (
                    api_key,
                    authorize,
                    capabilities,
                    default_args,
                    headers,
                    http_client,
                    metadata_namespace,
                    input_modalities,
                    document_input,
                )
            )
            or keep_raw
        ):
            raise TypeError("xai() accepts either XaiOptions or keyword arguments, not both")
        api_key = options.api_key
        authorize = options.authorize
        api = options.api
        capabilities = options.capabilities
        default_args = options.default_args
        headers = options.headers
        http_client = options.http_client
        keep_raw = options.keep_raw
        metadata_namespace = options.metadata_namespace
        input_modalities = options.input_modalities
        document_input = options.document_input
    resolved = _normalize_xai_api_key(api_key) if authorize is None else api_key
    if api == "responses":
        if (
            capabilities is not None
            or default_args is not None
            or metadata_namespace is not None
            or document_input is not None
        ):
            raise ConfigurationError(
                ConfigurationErrorData(
                    subkind="InvalidConfig",
                    message="xAI Responses does not accept Chat-only provider options",
                )
            )
        return canonical_provider(
            name="xai",
            dialect=RESPONSES,
            api_key=resolved,
            base_url=XAI_BASE_URL + "/v1/responses",
            capabilities=(
                "streaming",
                "toolCalling",
                "parallelToolCalls",
                "structuredOutput",
                "vision",
                "reasoning",
                "multipleSystemMessages",
            ),
            http_client=http_client,
            headers=snapshot_headers("xai", headers, ("authorization", "content-type")),
            keep_raw=keep_raw,
            input_modalities=input_modalities,
            authorize=authorize,
        )
    if api != "chat_completions":
        raise ConfigurationError(
            ConfigurationErrorData(subkind="InvalidConfig", message="unsupported xAI API")
        )
    return openai_compatible(
        reviewed_host="xai",
        name="xai",
        capabilities=capabilities,
        base_url=XAI_BASE_URL,
        path_prefix="/v1",
        api_key=resolved,
        default_args=default_args,
        headers=headers,
        http_client=http_client,
        keep_raw=keep_raw,
        metadata_namespace=metadata_namespace,
        input_modalities=input_modalities,
        document_input=document_input,
        authorize=authorize,
    )


def _normalize_xai_api_key(value: str | ApiKeyResolver | None) -> str | ApiKeyResolver:
    """Port of ``normalizeXaiApiKey``: a non-empty string passes through; an empty
    string errors eagerly; a resolver is wrapped to validate its result; an
    omitted key installs the lazy ``XAI_API_KEY`` resolver."""
    if value is None:
        return _require_xai_api_key
    if isinstance(value, str):
        if value != "":
            return value
        raise _invalid_xai_api_key("xai(): apiKey is required")
    if callable(value):

        async def resolver() -> str:
            produced = value()
            resolved: Any = await produced if inspect.isawaitable(produced) else produced
            if not isinstance(resolved, str) or resolved == "":
                raise _invalid_xai_api_key("xai(): apiKey resolver must return a non-empty string")
            return resolved

        return resolver
    raise _invalid_xai_api_key("xai(): apiKey must be a string or resolver")


def _require_xai_api_key() -> str:
    """Lazy default resolver: read ``XAI_API_KEY`` per request; a missing/empty
    value is a required-key configuration error surfaced before network I/O."""
    value = os.environ.get("XAI_API_KEY")
    if value is not None and value != "":
        return value
    raise _invalid_xai_api_key("xai(): apiKey is required; pass apiKey or set XAI_API_KEY")


def _invalid_xai_api_key(message: str) -> ConfigurationError:
    return ConfigurationError(ConfigurationErrorData(subkind="InvalidConfig", message=message))
