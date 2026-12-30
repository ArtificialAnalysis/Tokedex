"""Native canonical strategies shared by direct clients and compiled execution."""

from __future__ import annotations

import copy
import hashlib
import inspect
import json
import os
import re
from collections.abc import AsyncGenerator, AsyncIterator, Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from typing import Any, Literal, Protocol, TypeVar, cast

import httpx2

from tokedex.catalogue import load_provider_facts
from tokedex.codecs.bedrock_converse import CONVERSE
from tokedex.codecs.bedrock_converse import KNOWN_EVENTS as CONVERSE_EVENTS
from tokedex.codecs.canonical import (
    CHAT,
    GOOGLE,
    MESSAGES,
    RESPONSES,
    ChatStreamProjector,
    NativeModelStream,
    anthropic_request_betas,
    chat_request,
    decode_invocation,
    prepare_anthropic_chat_structured,
    project_anthropic_chat_structured,
    refuse,
    to_chat,
)
from tokedex.codecs.custom_tools import custom_tool_names
from tokedex.codecs.hosted_search import reads_search
from tokedex.codecs.shared.errors import (
    classify_protocol_http_status,
    google_credential_fault,
    google_retry_delay_ms,
    google_signed_state_rejected,
    known_anthropic_error_type,
    known_google_status,
    lift_openai_error_fields,
    parse_error_message,
    protocol_retry_after_ms,
    stream_credential_subkind,
)
from tokedex.codecs.xai import normalized_xai_error_body
from tokedex.core._internal.json import is_array, is_json_object_text, is_object
from tokedex.core._internal.schema_failure import is_schema_failure
from tokedex.core._internal.sensitive import resolve_sensitive_values
from tokedex.core._internal.streams import closing_stream
from tokedex.core._ir_validation import CanonicalValidationError
from tokedex.core.capabilities import ProviderCapability
from tokedex.core.documents import prepare_document_parts, with_fetched_document_placeholders
from tokedex.core.errors import (
    ConfigurationError,
    ConfigurationErrorData,
    NetworkError,
    NetworkErrorData,
    ProviderErrorData,
    ServerError,
    materialize_router_error,
    not_found_target,
    redact_secrets,
    redact_secrets_in_value,
    upstream_error_body,
)
from tokedex.core.ir import (
    CanonicalResponse,
    CanonicalResponseRequest,
    CanonicalStreamEvent,
    FidelityDecision,
    FidelityError,
    FidelityIssue,
    FidelityPolicy,
    InvocationCompletedEvent,
    ModelInvocationResult,
    ModelStreamEvent,
    SensitiveReference,
    request_dict,
)
from tokedex.core.provider import FidelityAdmissionVeto, Provider, RequestContext, define_provider
from tokedex.core.sse import frame_sse
from tokedex.core.types import ChatDelta, ChatRequest, ChatResponse
from tokedex.providers import bedrock_converse
from tokedex.providers._async import CancelTokenTriggered, race_with_cancel
from tokedex.providers.aws_event_stream import (
    AwsEventStreamError,
    ConverseStreamFault,
    bedrock_messages_records,
    converse_records,
)
from tokedex.providers.error_body import bounded_failure
from tokedex.providers.request_analysis import MessagesWire, RequestAnalysis

# How a streamed body is framed: server-sent events, or AWS event-stream (Bedrock InvokeModel).
StreamFraming = Literal["sse", "aws-event-stream", "converse"]

Json = dict[str, Any]
DecodedEvent = TypeVar("DecodedEvent", covariant=True)
_Event = TypeVar("_Event")


@dataclass(frozen=True)
class _PreparedRequest:
    request: Json
    body: Json
    cache_headers: dict[str, str]
    sensitive: list[str]
    reads_search: bool = False


def call_fidelity(request: CanonicalResponseRequest, ctx: RequestContext) -> FidelityPolicy:
    return (
        ctx.fidelity.policy
        if isinstance(ctx.fidelity, FidelityDecision)
        else request.fidelity or ctx.fidelity or "strict"
    )


class NativeDecoder(Protocol[DecodedEvent]):
    @property
    def dialect(self) -> str: ...
    @property
    def provider(self) -> str: ...
    @property
    def model(self) -> str: ...
    def feed(self, packet: Json, /, event: str | None = None) -> Sequence[DecodedEvent]: ...
    def finish(self) -> Sequence[DecodedEvent]: ...


def project_response_include(value: Json, provider: str, include: list[str] | None) -> Json:
    """Keep unsolicited xAI reasoning state outside the public canonical view."""
    if provider != "xai" or "reasoning.encrypted_content" in (include or []):
        return value

    def project(child: Any) -> Any:
        if is_array(child):
            return [project(item) for item in child]
        if not is_object(child):
            return child
        result = {key: project(item) for key, item in child.items()}
        if child.get("type") == "reasoning":
            result.pop("encryptedContent", None)
            if "providerState" in result:
                states = [
                    state
                    for state in result["providerState"]
                    if state.get("type") != "xai.reasoning"
                ]
                if states:
                    result["providerState"] = states
                else:
                    result.pop("providerState")
        return result

    return project(value)


def scope_prompt_cache(
    body: Json,
    request: Json,
    provider: str,
    dialect: str,
    scope: str | None,
    *,
    header: str | None = None,
    chat_body_key: bool = False,
) -> dict[str, str]:
    cache: Json = request.get("promptCache") or Json()
    # Every Responses host but xAI (whose codec maps the canonical key) takes the final
    # body's key, as OpenAI does: Azure OpenAI is OpenAI's wire.
    openai_body = (provider in {"openai", "operator"} and dialect == "openai.chat-completions") or (
        dialect == "openai.responses" and provider != "xai"
    )
    key = body.get("prompt_cache_key") if openai_body else cache.get("key")
    if chat_body_key:
        key = body.get("prompt_cache_key", key)
    if key is None:
        return {}
    scoped_body = (
        openai_body or chat_body_key or (provider == "xai" and dialect == "openai.responses")
    )
    if header is None and not scoped_body:
        return {}
    if scope is None or not isinstance(key, str):
        raise ConfigurationError(
            ConfigurationErrorData(
                subkind="InvalidConfig",
                message="a provider prompt-cache key requires a cache scope",
            )
        )
    framed = bytearray()
    for part in (
        "prompt-cache-affinity.v1",
        provider,
        body.get("model", request["model"]),
        scope,
        key,
    ):
        encoded = part.encode("utf-16-be", "surrogatepass")
        framed.extend((len(encoded) // 2).to_bytes(4, "big"))
        framed.extend(encoded)
    affinity = hashlib.sha256(framed).hexdigest()
    if header is not None:
        body.pop("prompt_cache_key", None)
        return {header: affinity}
    body["prompt_cache_key"] = affinity
    return {}


def environment_api_key(provider: str) -> Callable[[], str]:
    """Resolve installed credential bindings lazily, including Google aliases."""
    bindings = load_provider_facts()["providerBindings"]
    names = list(
        dict.fromkeys(
            binding["credential"] for binding in bindings if binding["providerId"] == provider
        )
    )
    if provider == "google":
        names += ["GOOGLE_AI_API_KEY", "GOOGLE_API_KEY"]

    def resolve() -> str:
        for name in names:
            value = os.environ.get(name)
            if value:
                return value
        joiner = ", " if provider == "google" else " or "
        raise ConfigurationError(
            ConfigurationErrorData(
                subkind="InvalidConfig",
                message=(
                    f"{provider}(): apiKey is required; pass apiKey or set {joiner.join(names)}"
                ),
            )
        )

    return resolve


def _network_error(
    error: httpx2.HTTPError | OSError, provider: str, model: str, message: str
) -> NetworkError:
    subkind = "Timeout" if isinstance(error, httpx2.TimeoutException) else "Other"
    if isinstance(error, httpx2.ConnectError):
        subkind = (
            "DnsFailure"
            if any(
                value in str(error).lower()
                for value in (
                    "name or service not known",
                    "nodename nor servname",
                    "getaddrinfo",
                )
            )
            else "ConnectionRefused"
        )
    return NetworkError(
        NetworkErrorData.model_validate(
            {"subkind": subkind, "provider": provider, "model": model, "message": message}
        )
    )


_SIGNER_OWNED_HEADERS = frozenset({"host", "x-amz-date", "x-amz-security-token", "authorization"})


async def send_json(
    client: httpx2.AsyncClient,
    url: str,
    headers: Mapping[str, str],
    body: Json,
    ctx: RequestContext,
    *,
    stream: bool = False,
    isolated: bool = False,
    sign_request: Callable[[str, str, Mapping[str, str], bytes], Mapping[str, str]] | None = None,
) -> httpx2.Response:
    if ctx.cancel.aborted:
        raise NetworkError(
            NetworkErrorData(
                subkind="Abort", provider="tokedex", model="", message="request cancelled"
            )
        )
    content = json.dumps(body, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()
    timeout = (
        httpx2.Timeout(ctx.timeout_ms / 1000) if ctx.timeout_ms is not None else client.timeout
    )
    if isolated:
        # A federated credential authorizes alone. Do not merge a borrowed
        # client's default headers, cookies or query parameters.
        request = httpx2.Request(
            "POST", url, headers=headers, content=content, extensions={"timeout": timeout.as_dict()}
        )
    else:
        request = client.build_request(
            "POST", url, headers=headers, content=content, timeout=timeout
        )
    if sign_request is not None:
        if request.url.userinfo:
            raise ConfigurationError(
                ConfigurationErrorData(
                    subkind="InvalidConfig", message="a signed request URL carries no credentials"
                )
            )
        # Signed over the request as built, client defaults included: the
        # signer owns the date, token and authorization, and Host is the URL's.
        built = {
            name: value
            for name, value in request.headers.items()
            if name.lower() not in _SIGNER_OWNED_HEADERS
        }
        signed = sign_request(request.method, str(request.url), built, request.content)
        request.headers = httpx2.Headers({**signed, "host": request.url.netloc.decode("ascii")})
    try:
        return await race_with_cancel(
            client.send(
                request,
                stream=stream,
                follow_redirects=False,
                # A client-level auth would replace the signature.
                **({"auth": None} if isolated or sign_request is not None else {}),
            ),
            ctx.cancel,
            cleanup_abandoned=lambda response: response.aclose(),
        )
    except CancelTokenTriggered:
        raise NetworkError(
            NetworkErrorData(
                subkind="Abort", provider="tokedex", model="", message="request cancelled"
            )
        ) from None
    except httpx2.RequestError as error:
        raise _network_error(
            error, "tokedex", body.get("model", ""), "provider transport failed"
        ) from error


async def read_response(response: httpx2.Response, ctx: RequestContext, model: str = "") -> None:
    """Read a response sent with ``stream=True``, mapping a cancel or a transport failure as
    ``send_json`` maps them for a buffered send."""
    try:
        await race_with_cancel(response.aread(), ctx.cancel)
    except CancelTokenTriggered:
        raise NetworkError(
            NetworkErrorData(
                subkind="Abort", provider="tokedex", model="", message="request cancelled"
            )
        ) from None
    except httpx2.RequestError as error:
        raise _network_error(error, "tokedex", model, "provider transport failed") from error


async def native_records(
    client: httpx2.AsyncClient,
    url: str,
    headers: Mapping[str, str],
    body: Json,
    ctx: RequestContext,
    provider: str,
    model: str,
    dialect: str,
    sensitive_values: Sequence[str] = (),
    *,
    compatible_http_errors: bool = False,
    error_body_normalizer: Callable[[str], str] | None = None,
    sign_request: Callable[[str, str, Mapping[str, str], bytes], Mapping[str, str]] | None = None,
    isolated: bool = False,
    framing: StreamFraming = "sse",
) -> AsyncIterator[Any]:
    response = await send_json(
        client, url, headers, body, ctx, stream=True, sign_request=sign_request, isolated=isolated
    )
    try:
        if not response.is_success:
            if dialect == CONVERSE:
                await bedrock_converse.raise_http_error(
                    response,
                    provider,
                    model,
                    _request_secrets(response.request.headers, sensitive_values),
                )
            failed = response
            if dialect == "cohere.chat" or response.status_code == 404:
                failed, complete = await bounded_failure(response)
            else:
                complete = True
                await race_with_cancel(response.aread(), ctx.cancel)
            http_error(
                failed,
                provider,
                model,
                sensitive_values,
                dialect=dialect,
                complete=complete,
                compatible_http_errors=compatible_http_errors,
                error_body_normalizer=error_body_normalizer,
            )
        records = (
            bedrock_messages_records(response.aiter_bytes())
            if framing == "aws-event-stream"
            else converse_records(response.aiter_bytes())
            if framing == "converse"
            else frame_sse(response.aiter_bytes())
        ).__aiter__()
        while True:
            try:
                record = await race_with_cancel(anext(records), ctx.cancel)
            except StopAsyncIteration:
                return
            except AwsEventStreamError as error:
                raise invalid_response(provider, model) from error
            except ConverseStreamFault as fault:
                bedrock_converse.stream_fault(fault.exception_type, provider, model)
            # An event name Converse may add later is skipped, as an AWS SDK skips it.
            if framing == "converse" and record.event not in CONVERSE_EVENTS:
                continue
            yield record
    except (httpx2.HTTPError, OSError) as error:
        raise _network_error(
            error, provider, model, f"{provider} stream: response read failed"
        ) from None
    except CancelTokenTriggered:
        raise NetworkError(
            NetworkErrorData(
                subkind="Abort", provider=provider, model=model, message="request cancelled"
            )
        ) from None
    finally:
        await response.aclose()


async def stream_events(
    client: httpx2.AsyncClient,
    url: str,
    headers: Mapping[str, str],
    body: Json,
    ctx: RequestContext,
    decoder: NativeDecoder[DecodedEvent],
    sensitive_values: Sequence[str] = (),
    *,
    compatible_http_errors: bool = False,
    error_body_normalizer: Callable[[str], str] | None = None,
    flat_chat: bool = False,
    sign_request: Callable[[str, str, Mapping[str, str], bytes], Mapping[str, str]] | None = None,
    isolated: bool = False,
    framing: StreamFraming = "sse",
) -> AsyncIterator[DecodedEvent]:
    async with closing_stream(
        native_records(
            client,
            url,
            headers,
            body,
            ctx,
            decoder.provider,
            decoder.model,
            decoder.dialect,
            sensitive_values,
            compatible_http_errors=compatible_http_errors,
            error_body_normalizer=error_body_normalizer,
            sign_request=sign_request,
            isolated=isolated,
            framing=framing,
        )
    ) as active_stream:
        secrets = _request_secrets(headers, sensitive_values)
        async for record in active_stream:
            if record.data == "[DONE]":
                # A decoder with terminate() checks where [DONE] came, and nothing may follow it.
                terminate = getattr(decoder, "terminate", None)
                if terminate is None:
                    break
                try:
                    terminate()
                except ValueError as error:
                    raise invalid_response(decoder.provider, decoder.model) from error
                async for _ in active_stream:
                    raise invalid_response(decoder.provider, decoder.model)
                break
            try:
                value = json.loads(record.data)
            except ValueError as error:
                raise ServerError(
                    ProviderErrorData(
                        subkind="ServerError",
                        provider=decoder.provider,
                        model=decoder.model,
                        invalid_response=True,
                        message=(
                            f"{decoder.provider} stream: upstream returned malformed JSON "
                            "in SSE data"
                        ),
                    )
                ) from error
            if not is_object(value):
                raise invalid_response(decoder.provider, decoder.model)
            if ctx.capture_raw_event:
                ctx.capture_raw_event(redact_secrets_in_value(value, secrets))
            if "error" in value and decoder.dialect != CONVERSE:
                native_error: Json = value["error"] if is_object(value["error"]) else Json()
                credential_subkind = stream_credential_subkind(
                    decoder.dialect, native_error.get("type"), native_error.get("code")
                )
                fault = credential_subkind == "Authentication"
                permission = credential_subkind == "PermissionDenied"
                native_type = known_anthropic_error_type(native_error.get("type"))
                if decoder.dialect == MESSAGES and not (fault or permission or flat_chat):
                    pass  # The canonical codec owns terminal error events.
                else:
                    raise materialize_router_error(
                        ProviderErrorData(
                            subkind=(
                                "Authentication"
                                if fault
                                else "PermissionDenied"
                                if permission
                                else classify_protocol_http_status(
                                    500, MESSAGES, parse_error_message(value, ""), native_type, None
                                )
                                if decoder.dialect == MESSAGES and flat_chat
                                else "ServerError"
                            ),
                            provider=decoder.provider,
                            model=decoder.model,
                            credential_fault=True if fault else None,
                            provider_type=native_type if decoder.dialect == MESSAGES else None,
                            message=(
                                f"{decoder.provider} stream: upstream returned an "
                                "authentication or permission error"
                                if decoder.dialect != MESSAGES and (fault or permission)
                                else f"{decoder.provider} stream: upstream sent an error "
                                + ("event" if decoder.dialect == MESSAGES else "payload")
                            ),
                        )
                    )
            try:
                for event in decoder.feed(value, record.event):
                    if decoder.dialect == CHAT and _failed_turn_event(event):
                        raise _failed_turn_error(decoder.provider, decoder.model)
                    event = scrubbed_event(event, secrets)
                    if ctx.cancel.aborted:
                        raise NetworkError(
                            NetworkErrorData(
                                subkind="Abort",
                                provider=decoder.provider,
                                model=decoder.model,
                                message="request cancelled",
                            )
                        )
                    yield event
            except (ValueError, KeyError, IndexError, CanonicalValidationError) as error:
                raise invalid_response(decoder.provider, decoder.model, error) from error
    try:
        finished = list(decoder.finish())
    except (ValueError, CanonicalValidationError) as error:
        raise invalid_response(decoder.provider, decoder.model, error) from error
    for event in finished:
        if decoder.dialect == CHAT and _failed_turn_event(event):
            raise _failed_turn_error(decoder.provider, decoder.model)
        yield scrubbed_event(event, secrets)


# A host that documents a failed-turn finish reason (Mistral's `error`) failed upstream, so a
# Group may retry or fall back.
def _failed_turn(response: CanonicalResponse) -> bool:
    return response.status == "failed" and (response.termination or {}).get("reason") == "error"


def _failed_turn_event(event: object) -> bool:
    if (
        not isinstance(event, ModelStreamEvent)
        or getattr(event.event, "type", None) != "response.failed"
    ):
        return False
    response = getattr(event.event, "response", None)
    return isinstance(response, CanonicalResponse) and _failed_turn(response)


def _failed_turn_error(provider: str, model: str) -> ServerError:
    return ServerError(
        ProviderErrorData(
            subkind="ServerError",
            provider=provider,
            model=model,
            message=f"{provider}: upstream ended the turn with an error",
        )
    )


# The upstream's own text on a decoded response or stream event besides model output: a failed
# response's error, its native finish reason and incomplete details, the upstream's ids, its
# extensions, and an opaque event's native type and data. Each can quote a value this client sent,
# so each is scrubbed of every one (keys and string values) before a caller sees it.
_RESPONSE_FIELDS = (
    "error",
    "termination",
    "incompleteDetails",
    "providerResponseId",
    "extensions",
)
_EVENT_FIELDS = ("error", "nativeEventType", "nativeType", "data", "payload", "extensions")
_INVOCATION_FIELDS = ("invocation", "extensions")


# Fields whose object keys are the IR's own schema: their values are scrubbed, their keys never.
_TYPED_FIELDS = frozenset({"error", "termination", "incompleteDetails", "invocation"})


def _scrubbed_fields(value: Json, secrets: Sequence[str], fields: Sequence[str]) -> Json:
    scrubbed = dict(value)
    for key in fields:
        field = scrubbed.get(key)
        if field is None:
            continue
        scrubbed[key] = (
            _scrubbed_typed(field, secrets)
            if key in _TYPED_FIELDS
            else redact_secrets_in_value(field, secrets)
        )
    return scrubbed


def _scrubbed_typed(value: Any, secrets: Sequence[str]) -> Any:
    """Scrub a typed IR object's values at every depth, keeping its schema keys as they are."""
    if is_object(value):
        return {name: _scrubbed_typed(child, secrets) for name, child in value.items()}
    if is_array(value):
        return [_scrubbed_typed(child, secrets) for child in value]
    return redact_secrets_in_value(value, secrets)


def _scrubbed_response_value(value: Json, secrets: Sequence[str]) -> Json:
    return _scrubbed_fields(value, secrets, _RESPONSE_FIELDS)


def _scrubbed_event_value(value: Json, secrets: Sequence[str]) -> Json:
    scrubbed = _scrubbed_fields(value, secrets, _EVENT_FIELDS)
    if is_object(scrubbed.get("response")):
        scrubbed["response"] = _scrubbed_response_value(scrubbed["response"], secrets)
    return scrubbed


def _scrubbed_invocation_value(value: Json, secrets: Sequence[str]) -> Json:
    scrubbed = _scrubbed_fields(value, secrets, _INVOCATION_FIELDS)
    if isinstance(scrubbed.get("responses"), list):
        scrubbed["responses"] = [
            _scrubbed_response_value(item, secrets) if is_object(item) else item
            for item in cast("list[Any]", scrubbed["responses"])
        ]
    return scrubbed


def scrubbed_response(response: CanonicalResponse, secrets: Sequence[str]) -> CanonicalResponse:
    """A decoded response with the upstream's own diagnostics scrubbed of `secrets`."""
    value = response.model_dump(by_alias=True, exclude_unset=True)
    scrubbed = _scrubbed_response_value(value, secrets)
    if scrubbed == value:
        return response
    result = CanonicalResponse.model_validate(scrubbed)
    raw = getattr(response, "_raw", None)
    if raw is not None:
        setattr(result, "_raw", raw)
    return result


def scrubbed_invocation(
    result: ModelInvocationResult, secrets: Sequence[str]
) -> ModelInvocationResult:
    """A decoded invocation with its responses' diagnostics, the upstream's invocation id and its
    extensions scrubbed of `secrets`."""
    responses = [scrubbed_response(item, secrets) for item in result.responses]
    value = result.model_dump(by_alias=True, exclude_unset=True, exclude={"responses"})
    scrubbed = _scrubbed_fields(value, secrets, _INVOCATION_FIELDS)
    updates: dict[str, Any] = {"responses": responses}
    for key, field in (("invocation", "invocation"), ("extensions", "extensions")):
        if scrubbed.get(key) != value.get(key):
            updates[field] = scrubbed[key]
    return result.model_copy(update=updates)


def scrubbed_event(event: _Event, secrets: Sequence[str]) -> _Event:
    """A decoded stream event with the upstream's own diagnostics scrubbed of `secrets`: a
    model stream event, a canonical event or a plain event mapping."""
    if is_object(event):
        value = _scrubbed_event_value(cast("Json", event), secrets)
        return cast("_Event", value) if value != event else event
    if isinstance(event, (ModelStreamEvent, CanonicalStreamEvent)):
        original = event.model_dump(by_alias=True, exclude_unset=True)
        if isinstance(event, ModelStreamEvent):
            value = _scrubbed_fields(original, secrets, _INVOCATION_FIELDS)
            inner = value.get("event")
            if is_object(inner):
                value["event"] = (
                    {**inner, "result": _scrubbed_invocation_value(inner["result"], secrets)}
                    if inner.get("type") == "invocation.completed"
                    and is_object(inner.get("result"))
                    else _scrubbed_event_value(inner, secrets)
                )
        else:
            value = _scrubbed_event_value(original, secrets)
        if value == original:
            return event
        result = type(event).model_validate(value)
        for name in ("_fidelity", "_public_events", "_raw"):
            if hasattr(event, name):
                try:
                    setattr(result, name, getattr(event, name))
                except (AttributeError, ValueError):
                    pass
        return cast("_Event", result)
    return event


async def _buffered_response(
    response: httpx2.Response, ctx: RequestContext, model: str
) -> tuple[httpx2.Response, bool]:
    if response.status_code == 404:
        return await bounded_failure(response)
    await read_response(response, ctx, model)
    return response, True


def http_error(
    response: httpx2.Response,
    provider: str,
    model: str,
    sensitive_values: Sequence[str] = (),
    *,
    dialect: str,
    compatible_http_errors: bool = False,
    error_body_normalizer: Callable[[str], str] | None = None,
    complete: bool = True,
) -> None:
    """``complete`` is False when ``response`` holds only a bounded read of the body: provider
    prose then never rides on ``upstream``, since a cut-off body can end in part of a sent value
    that scrubbing cannot recognize."""
    status = response.status_code
    secrets = _request_secrets(response.request.headers, sensitive_values)
    if dialect == CONVERSE:
        # Converse classifies only from a bounded read: bedrock_converse.raise_http_error.
        raise AssertionError("a Converse failure is classified from its bounded body read")
    # Classify before xAI reshapes the flat error and discards fields such as model_id.
    target = not_found_target(response.text, model) if status == 404 and complete else None
    text = error_body_normalizer(response.text) if error_body_normalizer else response.text
    upstream = upstream_error_body(status, text, secrets) if complete else None
    if upstream is not None and target is not None:
        upstream["notFound"] = target
    raw: Any = None
    try:
        raw = json.loads(text)
    except (ValueError, RecursionError):
        pass
    error = raw.get("error", {}) if is_object(raw) else Json()
    message: Any = error.get("message", "") if is_object(error) else ""
    if not isinstance(message, str):
        message = ""
    native_type = error.get("type") if is_object(error) else None
    native_status = error.get("status") if is_object(error) else None
    native_type = native_type if isinstance(native_type, str) else None
    if dialect == MESSAGES:
        native_type = known_anthropic_error_type(native_type)
    native_status = known_google_status(native_status) if dialect == GOOGLE else None
    provider_code, _ = lift_openai_error_fields(raw)
    parsed_message = parse_error_message(raw, text)
    subkind = classify_protocol_http_status(
        status, dialect, parsed_message, native_type, native_status
    )
    retry = protocol_retry_after_ms(
        dialect, response.headers.get("retry-after"), response.headers.get("retry-after-ms")
    )
    if retry is None and dialect == GOOGLE and is_object(error):
        retry = google_retry_delay_ms(error.get("details"))
    data = ProviderErrorData.model_validate(
        {
            "subkind": subkind,
            "provider": provider,
            "model": model,
            "statusCode": status,
            **({"upstream": upstream} if upstream is not None else {}),
            **(
                {"clientSafeDetail": f"provider returned HTTP {status}"}
                if not compatible_http_errors
                else {}
            ),
            **(
                {"credentialFault": True}
                if dialect == GOOGLE
                and not 300 <= status < 400
                and is_object(error)
                and google_credential_fault(error.get("details"))
                or dialect == "cohere.chat"
                and status in (401, 498)
                else {}
            ),
            **(
                {"signedStateRejected": True}
                if dialect == GOOGLE
                and google_signed_state_rejected(status, native_status, parsed_message)
                # OpenAI and Azure OpenAI each refuse a Responses reasoning item the other
                # encrypted (its own tampered items too) with this 400.
                or dialect == RESPONSES
                and not compatible_http_errors
                and status == 400
                and provider_code == "invalid_encrypted_content"
                else {}
            ),
            "message": "google: provider request failed"
            if dialect == GOOGLE
            else "cohere: provider request failed"
            if dialect == "cohere.chat"
            else redact_secrets(
                message,
                secrets,
            )
            if message
            else f"provider request failed with HTTP {status}",
            **({"retryAfterMs": retry} if retry is not None else {}),
            **(
                {
                    "providerType": redact_secrets(
                        str(native_status if dialect == GOOGLE else native_type), secrets
                    )
                }
                if (
                    dialect == GOOGLE
                    and native_status is not None
                    or dialect == MESSAGES
                    and isinstance(native_type, str)
                    or compatible_http_errors
                    and isinstance(native_type, str)
                )
                else {}
            ),
            **(
                {"providerCode": redact_secrets(provider_code, secrets)}
                if compatible_http_errors and provider_code is not None
                else {}
            ),
            **(
                {
                    "requestId": redact_secrets(
                        response.headers.get("x-request-id")
                        or response.headers.get("request-id")
                        or "",
                        secrets,
                    )
                }
                if compatible_http_errors
                and (response.headers.get("x-request-id") or response.headers.get("request-id"))
                else {}
            ),
        }
    )
    raise materialize_router_error(data)


_RESPONSE_FAULTS = {
    **dict.fromkeys(
        (
            "usage",
            "inputTokens",
            "outputTokens",
            "totalTokens",
            "inputTokensDetails",
            "outputTokensDetails",
        ),
        "usage",
    ),
    "termination": "termination",
    **dict.fromkeys(("output", "content", "choices", "message"), "output"),
    **dict.fromkeys(("id", "model", "created", "createdAt", "object"), "identity"),
}


def canonical_response_fault(error: BaseException | None) -> str:
    """The fixed part of a canonical response that failed validation, never its path or message.

    A provider controls the deeper path, its keys and the message, so only the first two
    segments are read, and only to choose one of a fixed set of names.
    """
    if not isinstance(error, CanonicalValidationError):
        return "shape"
    segments = [part for part in re.split(r"[.\[\]]", error.path) if part not in ("", "$")]
    for segment in segments[:2]:
        if segment in _RESPONSE_FAULTS:
            return _RESPONSE_FAULTS[segment]
    return "shape"


def invalid_response(provider: str, model: str, error: BaseException | None = None) -> ServerError:
    return ServerError(
        ProviderErrorData(
            subkind="ServerError",
            provider=provider,
            model=model,
            message=(
                "provider returned an invalid or incomplete response "
                f"({canonical_response_fault(error)})"
            ),
            invalid_response=True,
        )
    )


def snapshot_headers(
    provider: str, headers: Mapping[str, str] | None, reserved: Sequence[str] = ()
) -> dict[str, str]:
    snapshot: dict[str, str] = {}
    for name, value in (headers or {}).items():
        if (
            not re.fullmatch(r"[!#$%&'*+\-.^_`|~0-9A-Za-z]+", name)
            or any(character in value.strip("\t\n\r ") for character in "\r\n\0")
            or any(ord(character) > 255 for character in value)
        ):
            raise ConfigurationError(
                ConfigurationErrorData(
                    subkind="InvalidConfig",
                    message=f"{provider}(): headers must be valid HTTP headers",
                )
            )
        lower = name.lower()
        if lower not in reserved:
            normalized = value.strip("\t\n\r ")
            snapshot[lower] = (
                snapshot[lower] + ", " + normalized if lower in snapshot else normalized
            )
    return snapshot


class CanonicalClient:
    """One wire codec/transport for canonical and flat SDK request surfaces."""

    def __init__(
        self,
        *,
        name: str,
        dialect: str,
        api_key: str | Callable[[], str | Awaitable[str]] | None,
        base_url: str,
        http_client: httpx2.AsyncClient,
        owns_client: bool = False,
        headers: Mapping[str, str] | None = None,
        default_args: Mapping[str, Any] | None = None,
        keep_raw: bool = False,
        input_modalities: list[str] | None = None,
        reviewed_host: str | None = None,
        native_transport: Mapping[str, str] | None = None,
        model_path_segments: list[str] | None = None,
        authorize: Callable[[Json, RequestContext], Any] | None = None,
        max_output_tokens: int | None = None,
        messages_wire: MessagesWire | Callable[[str], MessagesWire] | None = None,
        metadata_namespace: str | None = None,
        declared_capabilities: tuple[ProviderCapability, ...] = (),
        fetch_document: httpx2.AsyncBaseTransport | None = None,
        prompt_cache_placement: str | None = None,
        unreviewed_input: bool = False,
        document_input: bool = False,
        capabilities_explicit: bool = False,
        runtime: Json | None = None,
        facts: Json | None = None,
        responses_cache_policy: Json | None = None,
        request_contract_id: str | None = None,
        compatible_http_errors: bool = False,
        error_body_normalizer: Callable[[str], str] | None = None,
    ) -> None:
        if fetch_document is not None and not isinstance(
            cast(object, fetch_document), httpx2.AsyncBaseTransport
        ):
            raise TypeError("fetch_document requires an isolated document transport")
        self.name = name
        self.dialect = dialect
        self._api_key = api_key
        self._base_url = base_url.rstrip("/")
        self._client = http_client
        self._owns_client = owns_client
        self._headers = snapshot_headers(name, headers)
        self._analysis = RequestAnalysis(
            name=name,
            dialect=dialect,
            default_args=default_args,
            input_modalities=input_modalities,
            reviewed_host=reviewed_host,
            max_output_tokens=max_output_tokens,
            messages_wire=messages_wire,
            declared_capabilities=declared_capabilities,
            fetch_documents=fetch_document is not None,
            prompt_cache_placement=prompt_cache_placement,
            unreviewed_input=unreviewed_input,
            document_input=document_input,
            capabilities_explicit=capabilities_explicit,
            runtime=runtime,
            facts=facts,
            responses_cache_policy=responses_cache_policy,
            request_contract_id=request_contract_id,
        )
        self._keep_raw = keep_raw
        self._native_transport = dict(native_transport) if native_transport is not None else None
        self._model_path_segments = model_path_segments
        self._authorize = authorize
        self._metadata_namespace = metadata_namespace
        self._fetch_document = fetch_document
        self._compatible_http_errors = compatible_http_errors
        self._error_body_normalizer = error_body_normalizer

    def profile(self) -> Json:
        return self._analysis.profile()

    def with_defaults(self, request: CanonicalResponseRequest) -> CanonicalResponseRequest:
        return self._analysis.with_defaults(request)

    def analyze_request(
        self,
        request: CanonicalResponseRequest,
        policy: FidelityPolicy = "strict",
        *,
        flat_chat: bool = False,
    ) -> Json:
        return self._analysis.analyze_request(request, policy, flat_chat=flat_chat)

    async def _authorization(self) -> dict[str, str]:
        source = self._api_key
        value: Any = source() if callable(source) else source
        if inspect.isawaitable(value):
            value = await value
        if value is not None and (
            not isinstance(value, str)
            or not value.strip()
            or any(character in value for character in "\r\n\0")
            # A JSON document (a workload-identity principal, a service-account key) is never sent.
            or is_json_object_text(value)
        ):
            raise ConfigurationError(
                ConfigurationErrorData(
                    subkind="InvalidConfig",
                    message="API key resolver must return a non-empty string",
                )
            )
        headers = {"content-type": "application/json", **self._headers}
        if self.dialect == MESSAGES:
            headers.setdefault("anthropic-version", "2023-06-01")
            if value:
                headers["x-api-key"] = value
        elif self.dialect == GOOGLE:
            if value:
                headers["x-goog-api-key"] = value
        elif value:
            headers["authorization"] = "Bearer " + value
        return headers

    def _url(self, model: str, stream: bool) -> str:
        from urllib.parse import quote

        if self._native_transport is not None:
            native = self._native_transport
            path = (
                native.get("streamPath", native["requestPath"]) if stream else native["requestPath"]
            )
            segments = self._model_path_segments or ([model] if self.dialect == GOOGLE else [])
            return (
                self._base_url
                + native["basePath"]
                + path.replace("{model}", "/".join(quote(segment, safe="") for segment in segments))
            )
        if self.dialect == GOOGLE:
            return (
                self._base_url
                + "/models/"
                + quote(model, safe="")
                + (":streamGenerateContent?alt=sse" if stream else ":generateContent")
            )
        return self._base_url

    async def _request_headers(
        self,
        url: str,
        body: Json,
        ctx: RequestContext,
        cache_headers: Mapping[str, str] | None = None,
        *,
        request_betas: Sequence[str] = (),
    ) -> Mapping[str, str]:
        headers = (
            await self._authorization()
            if self._authorize is None
            else {"content-type": "application/json", **self._headers}
        )
        headers.update(cache_headers or {})
        if self.dialect == MESSAGES and request_betas:
            normalized = httpx2.Headers(headers)
            betas = [
                part.strip()
                for part in normalized.get("anthropic-beta", "").split(",")
                if part.strip()
            ]
            normalized["anthropic-beta"] = ",".join(dict.fromkeys([*betas, *request_betas]))
            headers = dict(normalized)
        if self._authorize is None:
            return headers
        try:
            result: Any = self._authorize(
                {
                    "method": "POST",
                    "url": url,
                    "headers": headers,
                    "body": json.dumps(
                        body, ensure_ascii=False, separators=(",", ":"), allow_nan=False
                    ),
                },
                ctx,
            )
            if inspect.isawaitable(result):
                result = await result
            if not is_object(result) or any(
                not isinstance(value, str) for value in result.values()
            ):
                raise ValueError("authorizer must return headers")
            return dict(result)
        except Exception as error:
            raise ConfigurationError(
                ConfigurationErrorData(
                    subkind="InvalidConfig", message="Request authorization is unavailable"
                )
            ) from error

    async def _prepare_request(
        self,
        request: CanonicalResponseRequest,
        ctx: RequestContext,
        *,
        stream: bool,
        flat_chat: bool,
    ) -> _PreparedRequest:
        prepared = request_dict(self.with_defaults(request))
        if flat_chat:
            prepared = self._analysis.flat_input(prepared)
        if self._fetch_document is not None and self.dialect == "openai.chat-completions":
            self._analysis.prepare(
                with_fetched_document_placeholders(prepared),
                stream=stream,
                fidelity=call_fidelity(request, ctx),
                flat_chat=flat_chat,
            )
            prepared = await prepare_document_parts(
                prepared, self._fetch_document, cancel=ctx.cancel
            )
        body, _ = self._analysis.prepare(
            prepared,
            stream=stream,
            prompt_cache_placement=ctx.prompt_cache_placement,
            flat_chat=flat_chat,
            fidelity=call_fidelity(request, ctx),
        )
        sensitive = list(self._headers.values())
        body = _resolve_sensitive(body, ctx, sensitive)
        cache_headers = scope_prompt_cache(
            body,
            prepared,
            self.name,
            self.dialect,
            ctx.prompt_cache_scope
            or ("xai" if self.name == "xai" and self.dialect == "openai.responses" else None),
        )
        return _PreparedRequest(
            prepared,
            body,
            cache_headers,
            sensitive,
            reads_search(prepared, self.dialect, call_fidelity(request, ctx)),
        )

    async def invoke(
        self, request: CanonicalResponseRequest, ctx: RequestContext, *, flat_chat: bool = False
    ) -> ModelInvocationResult:
        native = await self._prepare_request(request, ctx, stream=False, flat_chat=flat_chat)
        url = self._url(request.model, False)
        headers = await self._request_headers(
            url,
            native.body,
            ctx,
            native.cache_headers,
            request_betas=anthropic_request_betas(native.request)
            if self.dialect == MESSAGES
            else (),
        )
        response = await send_json(self._client, url, headers, native.body, ctx, stream=True)
        try:
            buffered, complete = await _buffered_response(response, ctx, request.model)
            if not buffered.is_success:
                http_error(
                    buffered,
                    self.name,
                    request.model,
                    native.sensitive,
                    dialect=self.dialect,
                    complete=complete,
                    compatible_http_errors=self._compatible_http_errors,
                    error_body_normalizer=self._error_body_normalizer,
                )
            try:
                raw = response.json()
            except ValueError as error:
                raise invalid_response(self.name, request.model, error) from error
            if not is_object(raw):
                raise invalid_response(self.name, request.model)
            secrets = _request_secrets(headers, native.sensitive)
            safe = redact_secrets_in_value(raw, secrets)
            if ctx.capture_raw:
                ctx.capture_raw(safe)
            try:
                decoded = decode_invocation(
                    raw,
                    self.dialect,
                    self.name,
                    request.model,
                    custom_names=custom_tool_names(native.request),
                    chat_host=self._analysis.chat_host,
                    translate_search=native.reads_search,
                )
                if self.name == "xai":
                    decoded = decoded.model_copy(
                        update={
                            "responses": [
                                CanonicalResponse.model_validate(
                                    project_response_include(
                                        item.model_dump(by_alias=True, exclude_unset=True),
                                        self.name,
                                        request.include,
                                    )
                                )
                                for item in decoded.responses
                            ]
                        }
                    )
            except (ValueError, KeyError, IndexError, CanonicalValidationError) as error:
                raise invalid_response(self.name, request.model, error) from error
            if self.dialect == CHAT and any(_failed_turn(item) for item in decoded.responses):
                raise _failed_turn_error(self.name, request.model)
            decoded = scrubbed_invocation(decoded, secrets)
            if self._keep_raw or self._metadata_namespace:
                for response_value in decoded.responses:
                    setattr(response_value, "_raw", safe)
            return decoded
        finally:
            await response.aclose()

    async def count_input_tokens(
        self, request: CanonicalResponseRequest, ctx: RequestContext
    ) -> int:
        prepared = request_dict(self.with_defaults(request))
        body, _ = self._analysis.prepare(
            prepared,
            prompt_cache_placement=ctx.prompt_cache_placement,
            fidelity=call_fidelity(request, ctx),
        )
        if self.dialect == MESSAGES:
            allowed = {"model", "messages", "system", "tools", "tool_choice", "thinking"}
            body = {key: value for key, value in body.items() if key in allowed}
            url = (
                self._url(request.model, False).removesuffix("/messages") + "/messages/count_tokens"
            )
            field = "input_tokens"
        elif self.dialect == GOOGLE:
            body = {"generateContentRequest": {"model": "models/" + request.model, **body}}
            url = self._url(request.model, False).removesuffix(":generateContent") + ":countTokens"
            field = "totalTokens"
        else:
            raise ConfigurationError(
                ConfigurationErrorData(
                    subkind="UnsupportedRequest", message="native token counting is unavailable"
                )
            )
        sensitive = list(self._headers.values())
        body = _resolve_sensitive(body, ctx, sensitive)
        headers = await self._request_headers(
            url,
            body,
            ctx,
            request_betas=anthropic_request_betas(prepared) if self.dialect == MESSAGES else (),
        )
        response = await send_json(self._client, url, headers, body, ctx, stream=True)
        try:
            buffered, complete = await _buffered_response(response, ctx, request.model)
            if not buffered.is_success:
                http_error(
                    buffered,
                    self.name,
                    request.model,
                    sensitive,
                    dialect=self.dialect,
                    complete=complete,
                    compatible_http_errors=self._compatible_http_errors,
                    error_body_normalizer=self._error_body_normalizer,
                )
            raw: Any = response.json()
            count = raw.get(field) if is_object(raw) else None
            if isinstance(count, bool) or not isinstance(count, int) or count < 0:
                raise invalid_response(self.name, request.model)
            return count
        finally:
            await response.aclose()

    async def stream_events(
        self, request: CanonicalResponseRequest, ctx: RequestContext, *, flat_chat: bool = False
    ) -> AsyncGenerator[ModelStreamEvent, None]:
        native = await self._prepare_request(request, ctx, stream=True, flat_chat=flat_chat)
        decoder = NativeModelStream(
            self.dialect,
            self.name,
            request.model,
            expected_candidates=int(native.request["candidateCount"])
            if native.request.get("candidateCount") is not None
            else None,
            custom_names=custom_tool_names(native.request),
            chat_host=self._analysis.chat_host,
            translate_search=native.reads_search,
        )
        url = self._url(request.model, True)
        async with closing_stream(
            stream_events(
                self._client,
                url,
                await self._request_headers(
                    url,
                    native.body,
                    ctx,
                    native.cache_headers,
                    request_betas=anthropic_request_betas(native.request)
                    if self.dialect == MESSAGES
                    else (),
                ),
                native.body,
                ctx,
                decoder,
                native.sensitive,
                compatible_http_errors=self._compatible_http_errors,
                error_body_normalizer=self._error_body_normalizer,
                flat_chat=flat_chat,
            )
        ) as active_stream:
            async for event in active_stream:
                yield (
                    ModelStreamEvent.model_validate(
                        project_response_include(
                            event.model_dump(by_alias=True, exclude_unset=True),
                            self.name,
                            request.include,
                        )
                    )
                    if self.name == "xai"
                    else event
                )

    async def chat(self, request: ChatRequest, ctx: RequestContext) -> ChatResponse:
        try:
            canonical, decision, structured_name = await self._admit_chat(request, ctx)
            result = await self.invoke(canonical, replace(ctx, fidelity=decision), flat_chat=True)
        except FidelityError as error:
            raise self._chat_refusal(error) from error
        if not result.responses and self._blocked(result.extensions):
            self._raise_blocked(request.model)
        if len(result.responses) != 1:
            raise invalid_response(self.name, request.model)
        response = result.responses[0]
        if is_schema_failure(response):
            raise self._schema_failure(request.model)
        try:
            projected = project_anthropic_chat_structured(
                to_chat(response, request.model), structured_name
            )
        except (FidelityError, ValueError, KeyError) as error:
            raise invalid_response(self.name, request.model, error) from error
        updates: Json = {"fidelity": decision, "raw": None}
        raw = getattr(response, "_raw", None)
        if self._keep_raw:
            updates["raw"] = raw
        if self._metadata_namespace and is_object(raw):
            updates["provider_metadata"] = self._metadata(raw)
        result = projected.model_copy(update=updates)
        if not self._keep_raw:
            result.model_fields_set.discard("raw")
        return result

    def _metadata(self, raw: Json) -> Json | None:
        if not self._metadata_namespace:
            return None
        if self.dialect == MESSAGES:
            from tokedex.codecs.anthropic.metadata import extract_provider_metadata
        elif self.dialect == "openai.chat-completions":
            from tokedex.codecs.openai_chat.metadata import extract_provider_metadata
        else:
            return None
        return extract_provider_metadata(raw, self._metadata_namespace)

    def _blocked(self, extensions: Json | None) -> bool:
        native: Json = (extensions or Json()).get("google.gemini") or Json()
        feedback = native.get("promptFeedback")
        return self.dialect == GOOGLE and is_object(feedback) and bool(feedback.get("blockReason"))

    def _raise_blocked(self, model: str, *, stream: bool = False) -> None:
        raise materialize_router_error(
            ProviderErrorData(
                subkind="SafetyBlocked",
                provider=self.name,
                model=model,
                status_code=400,
                message=f"google{' stream' if stream else ''}: provider blocked the prompt",
            )
        )

    async def stream(self, request: ChatRequest, ctx: RequestContext) -> AsyncIterator[ChatDelta]:
        try:
            canonical, decision, _ = await self._admit_chat(
                request.model_copy(update={"stream": True}), ctx
            )
        except FidelityError as error:
            raise self._chat_refusal(error) from error
        reported = False
        projector = ChatStreamProjector(initial_usage=False)
        metadata: Json = {}

        def capture(raw: Json) -> None:
            if ctx.capture_raw_event:
                ctx.capture_raw_event(raw)
            incoming = self._metadata(raw.get("delta", raw))
            if incoming:
                for namespace, values in incoming.items():
                    metadata.setdefault(namespace, {}).update(values)

        events = self.stream_events(
            canonical,
            replace(ctx, fidelity=decision, capture_raw_event=capture)
            if self._metadata_namespace
            else replace(ctx, fidelity=decision),
            flat_chat=True,
        )
        try:
            async for wrapped in events:
                if isinstance(wrapped.event, InvocationCompletedEvent) and self._blocked(
                    wrapped.event.result.extensions
                ):
                    self._raise_blocked(request.model, stream=True)
                if (
                    wrapped.response_index not in (None, 0)
                    or wrapped.event.type == "invocation.completed"
                ):
                    raise invalid_response(self.name, request.model)
                if wrapped.event.response is not None and is_schema_failure(wrapped.event.response):
                    raise self._schema_failure(request.model)
                event = wrapped.event.model_dump(by_alias=True, exclude_unset=True)
                for delta in projector.project(event):
                    if metadata:
                        delta = delta.model_copy(
                            update={"provider_metadata": copy.deepcopy(metadata)}
                        )
                    if not reported:
                        delta = delta.model_copy(update={"fidelity": decision})
                        reported = True
                    yield delta
        except FidelityError as error:
            raise self._chat_refusal(error) from error
        finally:
            await events.aclose()

    def _schema_failure(self, model: str) -> ServerError:
        return ServerError(
            ProviderErrorData(
                subkind="ServerError",
                provider=self.name,
                model=model,
                # No route retries a turn that was billed and can fail the same way again.
                invalid_response=True,
                client_safe_detail=(
                    "schema_enforcement_failed: the output never matched the request's schema, "
                    "so the whole turn must be discarded"
                ),
                message=(
                    f"{self.name}: the turn ended with schema_enforcement_failed and must be "
                    "discarded"
                ),
            )
        )

    def _chat_refusal(self, error: FidelityError) -> ConfigurationError | ServerError:
        if error.phase != "request":
            return invalid_response(self.name, "")
        return ConfigurationError(
            ConfigurationErrorData(
                subkind="UnsupportedRequest", message=f"{self.name}: {error}", cause=error
            )
        )

    async def close(self) -> None:
        if self._owns_client:
            await self._client.aclose()

    async def _admit_chat(
        self, request: ChatRequest, ctx: RequestContext
    ) -> tuple[CanonicalResponseRequest, FidelityDecision, str | None]:
        decision = FidelityDecision(
            policy=(
                ctx.fidelity
                if isinstance(ctx.fidelity, str)
                else ctx.fidelity.policy
                if isinstance(ctx.fidelity, FidelityDecision)
                else "best_effort"
            ),
            provider_profile_id=self.profile()["id"],
        )
        from tokedex.codecs.chat_scope import scope_chat_request

        native = chat_request(request)
        self._analysis.refuse_unbounded_max_tokens(native)
        scoped, scoped_issues = scope_chat_request(
            native,
            self.dialect,
            self.name,
            decision.policy,
            profile=self.profile(),
            rewrite_adaptive_thinking=(
                self.dialect == MESSAGES
                and (native.get("reasoning") or Json()).get("mode") == "adaptive"
                and self._analysis.messages_wire(native["model"]).get("adaptiveThinking")
                != "accepted"
            ),
        )
        structured_name: str | None = None
        if self.dialect == MESSAGES:
            scoped, structured_name = prepare_anthropic_chat_structured(request, scoped)
        canonical = self.with_defaults(CanonicalResponseRequest.model_validate(scoped))
        for value in (canonical, self.with_defaults(canonical)):
            prepared = request_dict(value)
            other: Json = (prepared.get("providerOptions") or Json()).get("other") or Json()
            bags: list[Json] = [*other.values(), *(prepared.get("extensions") or Json()).values()]
            if (value.candidate_count or 1) > 1 or any(
                (bag.get("n") or 1) > 1
                or (bag.get("generationConfig") or Json()).get("candidateCount", 1) > 1
                for bag in bags
            ):
                refuse("$.candidateCount", "several response candidates on the Chat lane")
        analysis = self.analyze_request(canonical, decision.policy, flat_chat=True)
        failures = [
            FidelityIssue.model_validate(issue)
            for issue in analysis["issues"]
            if issue["fidelity"] == "unsupported"
        ]
        if failures:
            raise FidelityError(failures, "request")
        decision = FidelityDecision.model_validate(analysis["decision"])
        if scoped_issues:
            decision = decision.model_copy(
                update={"issues": [*(decision.issues or []), *scoped_issues]}
            )
        if ctx.admit_fidelity is not None:
            try:
                admitted: Any = ctx.admit_fidelity(decision)
                if inspect.isawaitable(admitted):
                    admitted = await admitted
                if admitted is not None:
                    decision = FidelityDecision.model_validate(admitted)
            except Exception as error:
                raise FidelityAdmissionVeto(error) from error
        return canonical, decision, structured_name


# The prepared request, request secrets and sensitive-value resolution, for a
# client that subclasses CanonicalClient with its own codec (Cohere).
PreparedRequest = _PreparedRequest


def request_secrets(headers: Mapping[str, str], extra: Sequence[str] = ()) -> list[str]:
    return _request_secrets(headers, extra)


def resolve_sensitive(value: Any, ctx: RequestContext, values: list[str] | None = None) -> Any:
    return _resolve_sensitive(value, ctx, values)


def canonical_provider(
    *,
    name: str,
    dialect: str,
    api_key: Any,
    base_url: str,
    capabilities: tuple[ProviderCapability, ...],
    http_client: httpx2.AsyncClient | None = None,
    headers: Mapping[str, str] | None = None,
    default_args: Mapping[str, Any] | None = None,
    keep_raw: bool = False,
    input_modalities: list[str] | None = None,
    reviewed_host: str | None = None,
    metadata_namespace: str | None = None,
    fetch_document: httpx2.AsyncBaseTransport | None = None,
    unreviewed_input: bool = False,
    document_input: bool = False,
    capabilities_explicit: bool = False,
    native_transport: Mapping[str, str] | None = None,
    model_path_segments: list[str] | None = None,
    authorize: Callable[[Json, RequestContext], Any] | None = None,
) -> Provider:
    client = CanonicalClient(
        name=name,
        dialect=dialect,
        api_key=api_key,
        base_url=base_url,
        http_client=http_client or httpx2.AsyncClient(),
        owns_client=http_client is None,
        headers=headers,
        default_args=default_args,
        keep_raw=keep_raw,
        input_modalities=input_modalities,
        reviewed_host=reviewed_host,
        metadata_namespace=metadata_namespace,
        declared_capabilities=capabilities,
        fetch_document=fetch_document,
        unreviewed_input=unreviewed_input,
        document_input=document_input,
        capabilities_explicit=capabilities_explicit,
        native_transport=native_transport,
        model_path_segments=model_path_segments,
        authorize=authorize,
        compatible_http_errors=True,
        error_body_normalizer=normalized_xai_error_body if dialect == "openai.responses" else None,
    )
    return define_provider(
        name=name,
        capabilities=capabilities,
        chat=client.chat,
        stream=client.stream,
        close=client.close,
        invoke=client.invoke,
        stream_events=client.stream_events,
        analyze_request=client.analyze_request,
        with_defaults=client.with_defaults,
        profile=client.profile(),
        count_input_tokens=client.count_input_tokens if dialect in {MESSAGES, GOOGLE} else None,
    )


def _request_secrets(headers: Mapping[str, str], extra: Sequence[str] = ()) -> list[str]:
    public = {"content-type", "accept", "user-agent", "anthropic-version", "anthropic-beta"}
    return [
        *extra,
        *(
            value.removeprefix("Bearer ")
            for name, value in headers.items()
            if name.lower() not in public
        ),
    ]


def _resolve_sensitive(value: Any, ctx: RequestContext, values: list[str] | None = None) -> Any:
    def resolve(reference: SensitiveReference) -> str:
        if ctx.secrets is None:
            raise ValueError("canonical sensitive references require an invocation resolver")
        return ctx.secrets.resolve(reference)

    return resolve_sensitive_values(value, resolve, values)


__all__ = [
    "CanonicalClient",
    "canonical_provider",
    "environment_api_key",
    "http_error",
    "send_json",
    "stream_events",
]
