"""OpenAI-compatible factories over the shared canonical native engine."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any, Literal, TypeAlias, cast, overload

import httpx2

from tokedex.catalogue import load_provider_facts
from tokedex.codecs.canonical import CHAT
from tokedex.core.capabilities import ProviderCapability
from tokedex.core.errors import (
    ConfigurationError,
    ConfigurationErrorData,
)
from tokedex.core.provider import Provider, RequestContext
from tokedex.providers.canonical import canonical_provider

__all__ = [
    "ApiKeyResolver",
    "LocalLlmDeclarativeCapability",
    "OpenAiCompatibleDocumentInput",
    "OpenAiCompatibleOptions",
    "openai_compatible",
]

DEFAULT_NAME = "openai-compatible"
DEFAULT_PATH_PREFIX = "/v1"

#: Lazy API-key resolver (the TS ``() => string | Promise<string>``).
ApiKeyResolver = Callable[[], "str | Awaitable[str]"]

#: Declarative-only capabilities safe to advertise for an OpenAI-compatible host.
#: ``streaming`` is always declared (its ``stream`` method is always provided) so
#: it is not part of this opt-in set. Input modalities and canonical logprobs
#: use their typed request and factory controls instead.
LocalLlmDeclarativeCapability: TypeAlias = Literal[
    "toolCalling",
    "parallelToolCalls",
    "structuredOutput",
    "vision",
    "reasoning",
    "multipleSystemMessages",
]


@dataclass(frozen=True, slots=True)
class OpenAiCompatibleDocumentInput:
    mode: Literal["native"] = "native"
    # Borrowed document-only transport; provider clients are refused.
    fetch_document: httpx2.AsyncBaseTransport | None = None


@dataclass(frozen=True, slots=True)
class OpenAiCompatibleOptions:
    """Options for :func:`openai_compatible` (the TS ``OpenAiCompatibleOptions``).

    Pass an instance directly to :func:`openai_compatible`, or use the
    equivalent keyword arguments.
    """

    base_url: str
    reviewed_host: str | None = None
    name: str | None = None
    api_key: str | ApiKeyResolver | None = field(default=None, repr=False)
    path_prefix: str | None = None
    capabilities: Iterable[LocalLlmDeclarativeCapability] | None = None
    default_args: Mapping[str, Any] | None = None
    headers: Mapping[str, str] | None = None
    http_client: httpx2.AsyncClient | None = None
    keep_raw: bool = False
    metadata_namespace: str | None = None
    # Borrowed document-only transport; provider clients are refused.
    fetch_document: httpx2.AsyncBaseTransport | None = None
    input_modalities: list[str] | None = None
    document_input: OpenAiCompatibleDocumentInput | None = None
    authorize: Callable[[dict[str, Any], RequestContext], Any] | None = None
    native_transport: Mapping[str, str] | None = None
    model_path_segments: list[str] | None = None


@overload
def openai_compatible(options: OpenAiCompatibleOptions, /) -> Provider: ...


@overload
def openai_compatible(
    *,
    base_url: str,
    reviewed_host: str | None = None,
    name: str | None = None,
    api_key: str | ApiKeyResolver | None = None,
    path_prefix: str | None = None,
    capabilities: Iterable[LocalLlmDeclarativeCapability] | None = None,
    default_args: Mapping[str, Any] | None = None,
    headers: Mapping[str, str] | None = None,
    http_client: httpx2.AsyncClient | None = None,
    keep_raw: bool = False,
    metadata_namespace: str | None = None,
    fetch_document: httpx2.AsyncBaseTransport | None = None,
    input_modalities: list[str] | None = None,
    document_input: OpenAiCompatibleDocumentInput | None = None,
    authorize: Callable[[dict[str, Any], RequestContext], Any] | None = None,
    native_transport: Mapping[str, str] | None = None,
    model_path_segments: list[str] | None = None,
) -> Provider: ...


def openai_compatible(
    options: OpenAiCompatibleOptions | None = None,
    /,
    *,
    base_url: str | None = None,
    reviewed_host: str | None = None,
    name: str | None = None,
    api_key: str | ApiKeyResolver | None = None,
    path_prefix: str | None = None,
    capabilities: Iterable[LocalLlmDeclarativeCapability] | None = None,
    default_args: Mapping[str, Any] | None = None,
    headers: Mapping[str, str] | None = None,
    http_client: httpx2.AsyncClient | None = None,
    keep_raw: bool = False,
    metadata_namespace: str | None = None,
    fetch_document: httpx2.AsyncBaseTransport | None = None,
    input_modalities: list[str] | None = None,
    document_input: OpenAiCompatibleDocumentInput | None = None,
    authorize: Callable[[dict[str, Any], RequestContext], Any] | None = None,
    native_transport: Mapping[str, str] | None = None,
    model_path_segments: list[str] | None = None,
) -> Provider:
    """Construct a generic OpenAI-compatible provider.

    ``OpenAiCompatibleOptions`` and keyword arguments are equivalent and cannot
    be mixed. Raises :class:`ConfigurationError` (``InvalidConfig``) if ``base_url`` is
    empty. ``name`` defaults to ``"openai-compatible"`` (set a stable id like
    ``"lm-studio"`` or ``"ollama"`` so downstream consumers can
    route on it). The client posts to ``{base_url}{path_prefix}/chat/completions``
    with ``path_prefix`` defaulting to ``/v1`` (both have trailing slashes
    trimmed).

    ``api_key`` is OPTIONAL — when omitted no ``Authorization`` header is sent
    (most local hosts ignore auth). ``capabilities`` advertises declarative caps
    beyond the always-on ``streaming``. ``http_client`` is the test seam — when
    omitted a fresh :class:`httpx2.AsyncClient` is built (and closed by the
    provider's ``close()``). See the module docstring for the ``metadata_namespace``
    and ``keep_raw`` lanes.
    """
    if options is not None:
        if (
            any(
                value is not None
                for value in (
                    base_url,
                    reviewed_host,
                    name,
                    api_key,
                    path_prefix,
                    capabilities,
                    default_args,
                    headers,
                    http_client,
                    metadata_namespace,
                    input_modalities,
                    document_input,
                    fetch_document,
                    authorize,
                    native_transport,
                    model_path_segments,
                )
            )
            or keep_raw
        ):
            raise TypeError(
                "openai_compatible() accepts either OpenAiCompatibleOptions or keyword "
                "arguments, not both"
            )
        base_url = options.base_url
        reviewed_host = options.reviewed_host
        name = options.name
        api_key = options.api_key
        path_prefix = options.path_prefix
        capabilities = options.capabilities
        default_args = options.default_args
        headers = options.headers
        http_client = options.http_client
        keep_raw = options.keep_raw
        metadata_namespace = options.metadata_namespace
        fetch_document = options.fetch_document
        input_modalities = options.input_modalities
        document_input = options.document_input
        authorize = options.authorize
        native_transport = options.native_transport
        model_path_segments = options.model_path_segments
    if base_url is None:
        raise TypeError("openai_compatible() missing required argument: 'base_url'")
    if base_url == "":
        raise ConfigurationError(
            ConfigurationErrorData(
                subkind="InvalidConfig", message="openai_compatible(): baseUrl is required"
            )
        )
    provider_name = name if name is not None else DEFAULT_NAME
    if document_input is not None:
        if document_input.mode != "native":
            raise ConfigurationError(
                ConfigurationErrorData(
                    subkind="InvalidConfig", message="unknown document input mode"
                )
            )
        fetch_document = document_input.fetch_document or fetch_document
    if reviewed_host is not None:
        if native_transport is not None:
            raise ConfigurationError(
                ConfigurationErrorData(
                    subkind="InvalidConfig",
                    message="reviewed_host cannot replace its native transport",
                )
            )
        row = next(
            (
                entry
                for entry in load_provider_facts()["openAiCompatibleHosts"]
                if entry["providerId"] == reviewed_host
            ),
            None,
        )
        if row is None:
            raise ConfigurationError(
                ConfigurationErrorData(
                    subkind="InvalidConfig", message="reviewed_host names no installed host"
                )
            )
        prefix = path_prefix if path_prefix is not None else row["pathPrefix"]
        if base_url.rstrip("/") != row["origin"] or prefix.rstrip("/") != row["pathPrefix"]:
            raise ConfigurationError(
                ConfigurationErrorData(
                    subkind="InvalidConfig",
                    message="reviewed_host must use its installed origin and path prefix",
                )
            )
        return canonical_provider(
            name=name or reviewed_host,
            dialect=CHAT,
            api_key=api_key,
            base_url=base_url.rstrip("/") + prefix + "/chat/completions",
            capabilities=tuple(
                ["streaming", *cast("Iterable[ProviderCapability]", capabilities or ())]
            ),
            http_client=http_client,
            headers=headers,
            default_args=default_args,
            keep_raw=keep_raw,
            metadata_namespace=metadata_namespace,
            fetch_document=fetch_document,
            input_modalities=input_modalities,
            document_input=document_input is not None,
            capabilities_explicit=capabilities is not None,
            authorize=authorize,
            native_transport=native_transport,
            model_path_segments=model_path_segments,
            reviewed_host=reviewed_host,
        )
    return canonical_provider(
        name=provider_name,
        dialect=CHAT,
        api_key=api_key,
        base_url=(
            base_url.rstrip("/")
            if native_transport is not None
            else base_url.rstrip("/")
            + (path_prefix if path_prefix is not None else DEFAULT_PATH_PREFIX).rstrip("/")
            + "/chat/completions"
        ),
        capabilities=tuple(
            ["streaming", *cast("Iterable[ProviderCapability]", capabilities or ())]
        ),
        input_modalities=input_modalities,
        unreviewed_input=True,
        document_input=document_input is not None,
        capabilities_explicit=capabilities is not None,
        http_client=http_client,
        headers=headers,
        default_args=default_args,
        keep_raw=keep_raw,
        metadata_namespace=metadata_namespace,
        fetch_document=fetch_document,
        authorize=authorize,
        native_transport=native_transport,
        model_path_segments=model_path_segments,
    )
