"""Cohere factory: Cohere's v2 Chat API through ``tokedex.codecs.cohere``."""

from __future__ import annotations

import os
from collections.abc import AsyncGenerator, Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, overload

import httpx2

from tokedex.codecs import cohere as codec
from tokedex.core._internal.json import is_object
from tokedex.core._internal.streams import closing_stream
from tokedex.core.capabilities import ProviderCapability
from tokedex.core.errors import ConfigurationError, ConfigurationErrorData, redact_secrets_in_value
from tokedex.core.ir import (
    CanonicalResponse,
    CanonicalResponseRequest,
    CanonicalStreamEvent,
    FidelityError,
    FidelityIssue,
    FidelityPolicy,
    ModelInvocationResult,
    ModelStreamEvent,
    request_dict,
)
from tokedex.core.provider import Provider, RequestContext, define_provider
from tokedex.providers.canonical import (
    CanonicalClient,
    PreparedRequest,
    call_fidelity,
    http_error,
    invalid_response,
    read_response,
    request_secrets,
    resolve_sensitive,
    scrubbed_invocation,
    scrubbed_response,
    send_json,
    stream_events,
)
from tokedex.providers.error_body import bounded_failure

ApiKeyResolver = Callable[[], str | Awaitable[str]]
RequestAuthorizer = Callable[[dict[str, Any], RequestContext], Any]

DEFAULT_BASE_URL = "https://api.cohere.com"
COHERE_API_KEY = "COHERE_API_KEY"
COHERE_CAPABILITIES: tuple[ProviderCapability, ...] = (
    "streaming",
    "toolCalling",
    "structuredOutput",
    "reasoning",
    "vision",
)

Json = dict[str, Any]


@dataclass(frozen=True, slots=True)
class CohereOptions:
    api_key: str | ApiKeyResolver | None = field(default=None, repr=False)
    authorize: RequestAuthorizer | None = None
    base_url: str | None = None
    headers: Mapping[str, str] | None = None
    http_client: httpx2.AsyncClient | None = None
    keep_raw: bool = False
    # The input kinds a model the catalogue does not review accepts.
    input_modalities: list[str] | None = None


def _environment_key() -> str:
    value = os.environ.get(COHERE_API_KEY)
    if value:
        return value
    raise ConfigurationError(
        ConfigurationErrorData(
            subkind="InvalidConfig",
            message=f"cohere(): apiKey is required; pass apiKey or set {COHERE_API_KEY}",
        )
    )


def _scrubbed(response: CanonicalResponse, secrets: list[str]) -> CanonicalResponse:
    """Citations ride in the extensions and quote tool output; the shared scrub covers them."""
    return scrubbed_response(response, secrets)


class CohereClient(CanonicalClient):
    """CanonicalClient's transport and Chat lanes over the Cohere codec."""

    def profile(self) -> Json:
        import copy

        return copy.deepcopy(codec.PROFILE)

    def with_defaults(self, request: CanonicalResponseRequest) -> CanonicalResponseRequest:
        return request

    def analyze_request(
        self,
        request: CanonicalResponseRequest,
        policy: FidelityPolicy = "strict",
        *,
        flat_chat: bool = False,
    ) -> Json:
        report = codec.analysis(request_dict(request), policy)
        refused = self._analysis.input_issues(request_dict(request))
        if not refused:
            return report
        issues = [issue.model_dump(by_alias=True, exclude_unset=True) for issue in refused]
        return {**report, "issues": [*report["issues"], *issues], "decision": None}

    def _url(self, model: str, stream: bool) -> str:
        return self._base_url + "/v2/chat"

    async def _prepare_request(
        self,
        request: CanonicalResponseRequest,
        ctx: RequestContext,
        *,
        stream: bool,
        flat_chat: bool,
    ) -> PreparedRequest:
        if refused := self._analysis.input_issues(request_dict(request)):
            raise FidelityError(refused, "request")
        prepared = codec.carried(request_dict(request), call_fidelity(request, ctx))
        issues = [
            FidelityIssue.model_validate(issue)
            for issue in codec.analyze(prepared)
            if issue["fidelity"] == "unsupported"
        ]
        if issues:
            raise FidelityError(issues, "request")
        sensitive = list(self._headers.values())
        body = resolve_sensitive(codec.encode(prepared, stream=stream), ctx, sensitive)
        return PreparedRequest(prepared, body, {}, sensitive)

    async def invoke(
        self, request: CanonicalResponseRequest, ctx: RequestContext, *, flat_chat: bool = False
    ) -> ModelInvocationResult:
        native = await self._prepare_request(request, ctx, stream=False, flat_chat=flat_chat)
        url = self._url(request.model, False)
        headers = await self._request_headers(url, native.body, ctx)
        secrets = request_secrets(headers, native.sensitive)
        # A failed body is read bounded, so the response stays unread until classified.
        response = await send_json(self._client, url, headers, native.body, ctx, stream=True)
        try:
            if not response.is_success:
                failed, complete = await bounded_failure(response)
                http_error(
                    failed,
                    self.name,
                    request.model,
                    native.sensitive,
                    dialect=codec.COHERE,
                    complete=complete,
                )
            await read_response(response, ctx, request.model)
            try:
                raw = response.json()
            except ValueError as error:
                raise invalid_response(self.name, request.model) from error
            if not is_object(raw):
                raise invalid_response(self.name, request.model)
            safe = redact_secrets_in_value(raw, secrets)
            if ctx.capture_raw:
                ctx.capture_raw(safe)
            try:
                decoded = codec.decode_invocation(raw, self.name, request.model)
            except (ValueError, KeyError, IndexError) as error:
                raise invalid_response(self.name, request.model) from error
            decoded = scrubbed_invocation(decoded, secrets)
            if self._keep_raw:
                for item in decoded.responses:
                    setattr(item, "_raw", safe)
            return decoded
        finally:
            await response.aclose()

    async def count_input_tokens(
        self, request: CanonicalResponseRequest, ctx: RequestContext
    ) -> int:
        raise ConfigurationError(
            ConfigurationErrorData(
                subkind="UnsupportedRequest", message="native token counting is unavailable"
            )
        )

    async def stream_events(
        self, request: CanonicalResponseRequest, ctx: RequestContext, *, flat_chat: bool = False
    ) -> AsyncGenerator[ModelStreamEvent, None]:
        native = await self._prepare_request(request, ctx, stream=True, flat_chat=flat_chat)
        url = self._url(request.model, True)
        headers = await self._request_headers(url, native.body, ctx)
        secrets = request_secrets(headers, native.sensitive)
        decoder = codec.CohereStream(self.name, request.model)
        async with closing_stream(
            stream_events(self._client, url, headers, native.body, ctx, decoder, native.sensitive)
        ) as active_stream:
            async for event in active_stream:
                inner = event.event
                # Only the terminal event's response carries citations and upstream error prose.
                if isinstance(inner, CanonicalStreamEvent) and inner.response is not None:
                    response = _scrubbed(inner.response, secrets)
                    event = event.model_copy(
                        update={"event": inner.model_copy(update={"response": response})}
                    )
                yield event


@overload
def cohere(options: CohereOptions, /) -> Provider: ...


@overload
def cohere(
    *,
    api_key: str | ApiKeyResolver | None = None,
    authorize: RequestAuthorizer | None = None,
    base_url: str | None = None,
    headers: Mapping[str, str] | None = None,
    http_client: httpx2.AsyncClient | None = None,
    keep_raw: bool = False,
    input_modalities: list[str] | None = None,
) -> Provider: ...


def cohere(options: CohereOptions | None = None, /, **kwargs: Any) -> Provider:
    if options is not None and kwargs:
        raise TypeError("cohere() accepts either CohereOptions or keyword arguments, not both")
    options = options or CohereOptions(**kwargs)
    api_key = options.api_key
    if isinstance(api_key, str) and not api_key.strip():
        raise ConfigurationError(
            ConfigurationErrorData(subkind="InvalidConfig", message="cohere(): apiKey is required")
        )
    base = (options.base_url or DEFAULT_BASE_URL).rstrip("/")
    if api_key is None and options.authorize is None:
        # The ambient COHERE_API_KEY goes to Cohere's own origin only.
        if base != DEFAULT_BASE_URL:
            raise ConfigurationError(
                ConfigurationErrorData(
                    subkind="InvalidConfig",
                    message=(
                        f"cohere(): a base_url other than {DEFAULT_BASE_URL} needs an explicit "
                        f"api_key or authorize; {COHERE_API_KEY} is sent to {DEFAULT_BASE_URL} only"
                    ),
                )
            )
        api_key = _environment_key
    client = CohereClient(
        name="cohere",
        dialect=codec.COHERE,
        api_key=api_key,
        base_url=base,
        http_client=options.http_client or httpx2.AsyncClient(),
        owns_client=options.http_client is None,
        headers=options.headers,
        keep_raw=options.keep_raw,
        authorize=options.authorize,
        input_modalities=options.input_modalities,
    )
    return define_provider(
        name="cohere",
        capabilities=COHERE_CAPABILITIES,
        chat=client.chat,
        stream=client.stream,
        invoke=client.invoke,
        stream_events=client.stream_events,
        analyze_request=client.analyze_request,
        with_defaults=client.with_defaults,
        profile=client.profile(),
        close=client.close,
    )


__all__ = ["ApiKeyResolver", "CohereOptions", "cohere"]
