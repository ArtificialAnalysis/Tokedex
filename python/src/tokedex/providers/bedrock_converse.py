"""Amazon Bedrock's Converse host as compiled routing serves it.

The port of TypeScript's ``BEDROCK_CONVERSE_HOST`` (``provider-configuration/bedrock-hosts``)
and of the compiled Converse client's transport rules (``@tokedex/bedrock``). Converse is
transport only: no catalogue row names it yet, so the host row, its binding and its signing
profile are reviewed here, and a deployment is served only when it restates them exactly.
"""

from __future__ import annotations

import json
import re
from collections.abc import Sequence
from typing import Any, NoReturn

import httpx2

from tokedex.codecs.bedrock_converse import CONVERSE, ConverseWire
from tokedex.core._internal.json import is_object
from tokedex.core.errors import (
    ProviderErrorData,
    materialize_router_error,
    upstream_error_body,
)
from tokedex.core.retry import parse_retry_after_ms
from tokedex.providers.error_body import (
    read_error_body,
)

Json = dict[str, Any]

IMPLEMENTATION_ID = "amazon-bedrock.converse"
PROFILE_ID = "amazon-bedrock.converse.aws-sigv4"
ADAPTER_ID = "amazon-bedrock.converse"
REPLAY_DOMAIN = "bedrock.converse.conversation"

# https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_Converse.html
HOST: Json = {
    "implementationId": IMPLEMENTATION_ID,
    "providerId": "amazon-bedrock",
    "providerApiId": "amazon-bedrock-converse",
    "origin": "https://bedrock-runtime.{region}.amazonaws.com",
    "providerTenantId": "amazon-bedrock-default",
    "credential": "AWS_BEDROCK_SECRET_ACCESS_KEY",
    "slots": {"region": {"kind": "host-label", "pattern": "^[a-z]{2}(?:-[a-z]+){1,2}-[0-9]{1,2}$"}},
    "slotResolverRefs": {"region": {"kind": "environment", "reference": "AWS_BEDROCK_REGION"}},
    "nativeTransport": {
        "basePath": "",
        "requestPath": "/model/{model}/converse",
        "streamPath": "/model/{model}/converse-stream",
    },
}
CREDENTIAL_REF: Json = {"kind": "environment", "reference": HOST["credential"]}
PROFILE: Json = {
    "type": "aws-sigv4",
    "service": "bedrock",
    "accessKeyIdReference": "AWS_BEDROCK_ACCESS_KEY_ID",
    "sessionTokenReference": "AWS_BEDROCK_SESSION_TOKEN",
    "bearerTokenReference": "AWS_BEDROCK_API_KEY",
}
# Bedrock's Converse host shares InvokeModel's account and key pair.
BINDING: Json = {
    "providerId": HOST["providerId"],
    "trustedImplementationId": IMPLEMENTATION_ID,
    "origin": HOST["origin"],
    "providerTenantId": HOST["providerTenantId"],
    "credential": HOST["credential"],
}

_SUPPORT = {"accepted": True, "absent": False}


def converse_wire(native: Any) -> ConverseWire | None:
    """A deployment's reviewed Converse wire record, or None when it is missing or invalid."""
    if not is_object(native) or native.get("adapterId") != ADAPTER_ID:
        return None
    wire = native.get("converseWire")
    if set(native) != {"adapterId", "converseWire"} or not is_object(wire):
        return None
    if set(wire) != {"namedToolChoice", "toolResultStatus"} or any(
        not isinstance(value, str) or value not in _SUPPORT for value in wire.values()
    ):
        return None
    return ConverseWire(
        named_tool_choice=_SUPPORT[wire["namedToolChoice"]],
        tool_result_status=_SUPPORT[wire["toolResultStatus"]],
    )


def is_converse(deployment: Json) -> bool:
    return any(
        operation.get("providerDialectId") == CONVERSE
        for operation in deployment.get("operations", [deployment.get("operation", {})])
    )


def pinned(deployment: Json) -> bool:
    """A Converse deployment restates its reviewed host row: implementation, origin template,
    slot grammar and resolvers, account, paths and a valid wire record. It is checked before
    any slot or credential is resolved. Anything else is outside the row, so its
    signed request never reaches a host the row doesn't name."""
    return (
        deployment.get("trustedImplementationId") == IMPLEMENTATION_ID
        and deployment.get("providerId") == HOST["providerId"]
        and deployment.get("providerTenantId") == HOST["providerTenantId"]
        and deployment.get("providerApiOrigin") == HOST["origin"]
        and deployment.get("slots") == HOST["slots"]
        and deployment.get("slotResolverRefs") == HOST["slotResolverRefs"]
        and deployment.get("credentialResolverRef") == CREDENTIAL_REF
        and deployment.get("nativeTransport") == HOST["nativeTransport"]
        and converse_wire(deployment.get("native")) is not None
        and all(
            operation.get("providerDialectId") == CONVERSE
            for operation in deployment.get("operations", [deployment.get("operation", {})])
        )
    )


# ── HTTP errors ─────────────────────────────────────────────────────────


# Bedrock's ValidationException prose for an input over the model's window.
_CONTEXT_OVERFLOW = re.compile(
    r"input is too long|too many input tokens"
    r"|exceeds? the (?:model's )?(?:maximum )?context (?:window|length)|prompt is too long",
    re.IGNORECASE,
)


def _error_type(header: str | None, body_type: Any) -> str | None:
    """restJson1's error shape name: ``x-amzn-ErrorType``, else the body's ``__type`` or
    ``code``, with a ``:`` suffix and a ``namespace#`` prefix dropped."""
    raw = header if header is not None else body_type if isinstance(body_type, str) else None
    if raw is None:
        return None
    name = raw.split(":")[0]
    return name[name.rfind("#") + 1 :].strip()


def _subkind(status: int, error_type: str | None, message: str) -> str:
    if status == 400 and error_type == "ValidationException" and _CONTEXT_OVERFLOW.search(message):
        return "ContextWindowExceeded"
    if status == 401:
        return "Authentication"
    if status == 403:
        return "PermissionDenied"
    if status == 429:
        return "RateLimit"
    if status == 503:
        return "ServiceUnavailable"
    if status >= 500:
        return "ServerError"
    return "BadRequest"


async def raise_http_error(
    response: httpx2.Response, provider: str, model: str, secrets: Sequence[str | None]
) -> NoReturn:
    """Classify a failed, still unread Converse response from a bounded read of its body."""
    body, complete = await read_error_body(response)
    http_error(response, provider, model, secrets, body, complete)


def http_error(
    response: httpx2.Response,
    provider: str,
    model: str,
    secrets: Sequence[str | None],
    content: bytes,
    complete: bool,
) -> NoReturn:
    """Classify a failed Converse response from the bytes read of its body. Provider prose rides
    on ``upstream``, scrubbed, and only when ``content`` is the whole body: a cut-off body can
    end in part of a sent value that scrubbing cannot recognize. ``message`` stays our own."""
    status = response.status_code
    text = content.decode("utf-8", errors="replace")
    message = ""
    body_type: Any = None
    try:
        body: Any = json.loads(text) if text else None
    except ValueError:
        body = None
    if is_object(body):
        if isinstance(body.get("message"), str):
            message = body["message"]
        body_type = body.get("__type", body.get("code"))
    redirected = 300 <= status < 400
    retry = parse_retry_after_ms(response.headers.get("retry-after"))
    data = ProviderErrorData.model_validate(
        {
            "subkind": "ServerError"
            if redirected
            else _subkind(
                status, _error_type(response.headers.get("x-amzn-errortype"), body_type), message
            ),
            "provider": provider,
            "model": model,
            "statusCode": status,
            "clientSafeDetail": f"provider returned HTTP {status}",
            "message": "bedrock converse: provider request failed",
            **(
                {"upstream": upstream_error_body(status, text, secrets, model=model)}
                if complete
                else {}
            ),
            **({"credentialFault": True} if not redirected and status == 401 else {}),
            **({"retryAfterMs": retry} if retry is not None else {}),
        }
    )
    # Every field but ``upstream`` is our own text, and ``upstream`` is scrubbed.
    raise materialize_router_error(data)


def stream_fault(exception_type: str | None, provider: str, model: str) -> NoReturn:
    """A ConverseStream exception or error frame, classified; its prose is never carried."""
    if exception_type is None:
        raise materialize_router_error(
            ProviderErrorData(
                subkind="ServerError",
                provider=provider,
                model=model,
                client_safe_detail="provider reported a stream error",
                message="bedrock converse stream: provider reported an error",
            )
        )
    from tokedex.providers.aws_event_stream import CONVERSE_EXCEPTION_SUBKINDS

    known = CONVERSE_EXCEPTION_SUBKINDS.get(exception_type)
    raise materialize_router_error(
        ProviderErrorData.model_validate(
            {
                "subkind": known or "ServerError",
                "provider": provider,
                "model": model,
                **({"providerType": exception_type} if known is not None else {}),
                "clientSafeDetail": "provider reported a stream exception",
                "message": "bedrock converse stream: provider reported an exception",
            }
        )
    )


__all__ = [
    "ADAPTER_ID",
    "BINDING",
    "HOST",
    "IMPLEMENTATION_ID",
    "PROFILE",
    "PROFILE_ID",
    "REPLAY_DOMAIN",
    "converse_wire",
    "http_error",
    "is_converse",
    "pinned",
    "raise_http_error",
    "read_error_body",
    "stream_fault",
]
