"""Error taxonomy: `RouterErrorData` union (flows) + exception tree (raised).

Python keeps the TS two-layer split verbatim (this is where Python is *closer to
TS than Rust*, which collapsed both into one enum):

* **Data layer** — `RouterErrorData`, a discriminated union (on `kind`) of frozen
  pydantic models with `Literal` subkinds and the exact TS fields. This is what
  flows through hooks/sinks/observers/telemetry and what the conformance vectors
  assert on (`{kind, subkind, statusCode, retryAfterMs}` — camelCase on the wire).
* **Exception layer** — `RouterError(Exception)` + subclasses, raised only at the
  public boundary. `.data` carries the structured form; `.__cause__` carries the
  originating exception (the TS `cause`).

`materialize_router_error` is a byte-faithful port of `materializeRouterError`
(same subkind -> class table). `is_retryable` / `backoff_for_attempt` /
`parse_retry_after_ms` are NOT here — they are pure functions on the data ported
in `retry.py`.
"""

from __future__ import annotations

import json
import re
from collections.abc import Sequence
from typing import TYPE_CHECKING, Annotated, Any, Literal, cast

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError
from pydantic.alias_generators import to_camel

if TYPE_CHECKING:
    from tokedex.core.ir import FidelityDecision

__all__ = [
    "AllRoutesFailedError",
    "AllRoutesFailedErrorData",
    "AttemptData",
    "AttemptRoute",
    "AuthenticationError",
    "BadRequestError",
    "ConfigurationError",
    "ConfigurationErrorData",
    "ConfigurationErrorSubkind",
    "ContextWindowExceededError",
    "ClientSafeErrorMessageOptions",
    "NetworkError",
    "NetworkErrorData",
    "NetworkErrorSubkind",
    "ProviderError",
    "ProviderErrorData",
    "ProviderErrorSubkind",
    "RateLimitError",
    "RouterError",
    "RouterErrorData",
    "ServerError",
    "StructuredOutputError",
    "StructuredOutputErrorData",
    "StructuredOutputErrorSubkind",
    "ToolExecutionError",
    "ToolExecutionErrorData",
    "ToolExecutionErrorSubkind",
    "client_safe_error_message",
    "materialize_router_error",
    "redact_secret",
]


class _ErrorData(BaseModel):
    """Shared config for the error-data models (camelCase wire, frozen, closed)."""

    model_config = ConfigDict(
        frozen=True,
        populate_by_name=True,
        alias_generator=to_camel,
        extra="forbid",
    )


# ── subkind vocabularies (Literal, verbatim from errors.ts) ─────────────────
ProviderErrorSubkind = Literal[
    "Authentication",
    "PermissionDenied",
    "RateLimit",
    "ContextWindowExceeded",
    "BadRequest",
    "ServerError",
    "ServiceUnavailable",
    "ContentRisk",
    "SafetyBlocked",
]

NetworkErrorSubkind = Literal["Timeout", "Abort", "ConnectionRefused", "DnsFailure", "Other"]

ConfigurationErrorSubkind = Literal[
    "ProviderAuthorBug", "InvalidConfig", "UnsupportedRequest", "Other"
]

ToolExecutionErrorSubkind = Literal[
    "ToolNotFound",
    "NoExecuteCallback",
    "ArgValidationFailed",
    "ExecuteFailed",
    "Other",
]

StructuredOutputErrorSubkind = Literal["InvalidJson", "SchemaValidationFailed"]


# ── data models (tagged on `kind`) ──────────────────────────────────────────
class ProviderErrorData(_ErrorData):
    """Error data for a failure reported by an upstream provider: HTTP status, provider error code
    and type, retry-after delay, request id and a sanitized upstream body.
    """

    kind: Literal["Provider"] = "Provider"
    subkind: ProviderErrorSubkind
    provider: str
    model: str
    message: str
    status_code: int | None = None
    # The upstream provider error's OWN structured fields, lifted verbatim from the
    # error response JSON (e.g. OpenAI-shaped ``error.code`` / ``error.type``) — the
    # secret-free classification an observer can surface without touching the
    # freeform ``message``. Absent when the upstream gave none.
    provider_code: str | None = None
    provider_type: str | None = None
    retry_after_ms: int | None = None
    request_id: str | None = None
    raw: Any | None = None
    invalid_response: Literal[True] | None = None
    credential_fault: Literal[True] | None = None
    # The upstream refused signed reasoning state in the request because another host
    # issued it (Gemini on Google AI Studio and on Vertex each answer the other's thought
    # signature with HTTP 400 INVALID_ARGUMENT). A Group served from more than one
    # continuation domain retries it on a member of another domain; the subkind and
    # status stay the provider's.
    signed_state_rejected: Literal[True] | None = None
    client_safe_detail: str | None = None
    upstream: dict[str, Any] | None = None
    admitted_fidelity: dict[str, Any] | None = None


class NetworkErrorData(_ErrorData):
    """Error data for a transport failure: timeout, abort, refused connection, DNS failure or
    other.
    """

    kind: Literal["Network"] = "Network"
    subkind: NetworkErrorSubkind
    provider: str
    model: str
    message: str
    cause: Any | None = None
    admitted_fidelity: dict[str, Any] | None = None


class ConfigurationErrorData(_ErrorData):
    """Error data for invalid router, provider or request configuration, such as an unsupported
    request or a provider authoring bug.
    """

    kind: Literal["Configuration"] = "Configuration"
    subkind: ConfigurationErrorSubkind
    message: str
    cause: Any | None = None


class AttemptRoute(_ErrorData):
    """The provider and model of one route attempt."""

    provider: str
    model: str


class AttemptData(_ErrorData):
    """One failed attempt in an all-routes-failed error: its route, error, duration in milliseconds
    and ISO start time.
    """

    route: AttemptRoute
    error: RouterErrorData
    duration_ms: float
    started_at: str


class AllRoutesFailedErrorData(_ErrorData):
    """Error data for a failover that ran out of routes after more than one was tried; `attempts`
    lists every failed attempt in order.
    """

    kind: Literal["AllRoutesFailed"] = "AllRoutesFailed"
    attempts: list[AttemptData]
    message: str


class ToolExecutionErrorData(_ErrorData):
    """Error data for a tool call that could not run: unknown tool, missing execute callback,
    invalid arguments or a failed execution.
    """

    kind: Literal["ToolExecution"] = "ToolExecution"
    subkind: ToolExecutionErrorSubkind
    tool_name: str
    tool_call_id: str
    message: str
    cause: Any | None = None


class StructuredOutputErrorData(_ErrorData):
    """Error data for model output that was not valid JSON or did not match the requested schema."""

    kind: Literal["StructuredOutput"] = "StructuredOutput"
    subkind: StructuredOutputErrorSubkind
    message: str
    cause: Any | None = None


class DocumentRequestLimit(_ErrorData):
    """The per-request document limit that was exceeded: its unit (`documents` or `bytes`) and
    maximum.
    """

    unit: Literal["documents", "bytes"]
    maximum: int = Field(ge=0)


class DocumentInputErrorData(_ErrorData):
    """Error data for a document or image input that could not be read: unreachable, refused URL,
    too large or unsupported type.
    """

    kind: Literal["DocumentInput"] = "DocumentInput"
    subkind: Literal["InvalidDocument"] = "InvalidDocument"
    reason: Literal["unreachable", "url-refused", "too-large", "unsupported-type"]
    message: str
    path: str | None = None
    attachment: Literal["image"] | None = None
    status_code: int | None = None
    request_limit: DocumentRequestLimit | None = None
    cause: Any | None = None


RouterErrorData = Annotated[
    ProviderErrorData
    | NetworkErrorData
    | ConfigurationErrorData
    | AllRoutesFailedErrorData
    | ToolExecutionErrorData
    | StructuredOutputErrorData
    | DocumentInputErrorData,
    Field(discriminator="kind"),
]

# `AttemptData.error` forward-references `RouterErrorData` (the union closes the
# cycle AttemptData -> RouterErrorData -> AllRoutesFailedErrorData -> AttemptData);
# rebuild now that the alias exists.
AttemptData.model_rebuild()
AllRoutesFailedErrorData.model_rebuild()


# ── exception tree (raised at the public boundary only) ─────────────────────
class RouterError(Exception):
    """Base raised error. Carries the structured `.data`; `.__cause__` holds the
    originating exception (the TS `cause`)."""

    response_projection_report: FidelityDecision | None = None
    """Observed output loss if a projected public stream failed after commitment."""

    def __init__(self, data: RouterErrorData) -> None:
        super().__init__(data.message)
        self._data: RouterErrorData = data

    @property
    def data(self) -> RouterErrorData:
        """The structured error data this exception carries."""
        return self._data


class ProviderError(RouterError):
    """Raised for a failure reported by an upstream provider; `data` is a `ProviderErrorData`."""

    def __init__(self, data: ProviderErrorData) -> None:
        super().__init__(data)

    if TYPE_CHECKING:

        @property
        def data(self) -> ProviderErrorData:
            """The structured provider error data."""
            ...  # narrowed accessor


class AuthenticationError(ProviderError):
    """Provider error for rejected credentials or denied permission."""

    pass


class RateLimitError(ProviderError):
    """Provider error for a rate limit response."""

    pass


class ContextWindowExceededError(ProviderError):
    """Provider error for a request that exceeds the model's context window."""

    pass


class ServerError(ProviderError):
    """Provider error for an upstream server failure or unavailable service."""

    pass


class BadRequestError(ProviderError):
    """Provider error for a request the provider rejected, including content and safety blocks."""

    pass


class NetworkError(RouterError):
    """Raised for a transport failure; `data` is a `NetworkErrorData`."""

    def __init__(self, data: NetworkErrorData) -> None:
        super().__init__(data)

    if TYPE_CHECKING:

        @property
        def data(self) -> NetworkErrorData:
            """The structured network error data."""
            ...


class AllRoutesFailedError(RouterError):
    """Raised when failover ran out of routes after more than one was tried; `data` lists each
    attempt. A chat call that exhausts its retry budget on a retryable error raises that error.
    """

    def __init__(self, data: AllRoutesFailedErrorData) -> None:
        super().__init__(data)

    if TYPE_CHECKING:

        @property
        def data(self) -> AllRoutesFailedErrorData:
            """The structured all-routes-failed data."""
            ...


class ConfigurationError(RouterError):
    """Raised for invalid configuration or an unsupported request; `data` is a
    `ConfigurationErrorData`.
    """

    def __init__(self, data: ConfigurationErrorData) -> None:
        super().__init__(data)

    if TYPE_CHECKING:

        @property
        def data(self) -> ConfigurationErrorData:
            """The structured configuration error data."""
            ...


class ToolExecutionError(RouterError):
    """Raised when a tool call could not run; `data` is a `ToolExecutionErrorData`."""

    def __init__(self, data: ToolExecutionErrorData) -> None:
        super().__init__(data)

    if TYPE_CHECKING:

        @property
        def data(self) -> ToolExecutionErrorData:
            """The structured tool execution error data."""
            ...


class StructuredOutputError(RouterError):
    """Raised when model output failed structured-output parsing or validation."""

    def __init__(self, data: StructuredOutputErrorData) -> None:
        super().__init__(data)

    if TYPE_CHECKING:

        @property
        def data(self) -> StructuredOutputErrorData:
            """The structured output error data."""
            ...


class DocumentInputError(RouterError):
    """Raised when a document or image input could not be read; `data` is a
    `DocumentInputErrorData`.
    """

    def __init__(self, data: DocumentInputErrorData) -> None:
        super().__init__(data)

    if TYPE_CHECKING:

        @property
        def data(self) -> DocumentInputErrorData:
            """The structured document input error data."""
            ...


def materialize_router_error(data: RouterErrorData) -> RouterError:
    """Materialise `RouterErrorData` into the right thrown subclass (byte-faithful
    port of `materializeRouterError` — same subkind -> class table)."""
    if isinstance(data, NetworkErrorData):
        return NetworkError(data)
    if isinstance(data, ConfigurationErrorData):
        return ConfigurationError(data)
    if isinstance(data, AllRoutesFailedErrorData):
        return AllRoutesFailedError(data)
    if isinstance(data, ToolExecutionErrorData):
        return ToolExecutionError(data)
    if isinstance(data, StructuredOutputErrorData):
        return StructuredOutputError(data)
    if isinstance(data, DocumentInputErrorData):
        return DocumentInputError(data)
    # ProviderErrorData — dispatch on subkind.
    subkind = data.subkind
    if subkind in ("Authentication", "PermissionDenied"):
        return AuthenticationError(data)
    if subkind == "RateLimit":
        return RateLimitError(data)
    if subkind == "ContextWindowExceeded":
        return ContextWindowExceededError(data)
    if subkind in ("ServerError", "ServiceUnavailable"):
        return ServerError(data)
    # BadRequest / ContentRisk / SafetyBlocked
    return BadRequestError(data)


class ClientSafeErrorMessageOptions(_ErrorData):
    """Options for `client_safe_error_message`; `upstream_message` opts in to including the
    sanitized upstream message, which is still left out for credential faults.
    """

    upstream_message: bool = Field(default=False, strict=True)


def client_safe_error_message(
    err: BaseException, options: ClientSafeErrorMessageOptions | None = None
) -> str:
    """The client-facing message for ANY error reaching a client-facing surface.
    Port of the TypeScript ``clientSafeErrorMessage``.

    WHY THIS LIVES IN CORE. This is the single source of truth for "what may a
    caller be told about a failure". It started at the gateway's HTTP envelope,
    but the STREAM surfaces need the identical rule: the per-dialect SSE
    self-framers in :mod:`tokedex.codecs` publish a terminal error frame
    post-first-byte and cannot import the gateway. Duplicating the rule is how
    this bug survived its first fix — this port kept a second copy at its stream
    seam, so the HTTP-seam fix silently did not reach it. One function, imported
    everywhere, is the fix for that class of drift.

    WHAT IT DROPS. For a ``Provider`` error, ``data.message`` is the UPSTREAM's
    freeform prose lifted from the provider's HTTP error body, and real providers
    quote the credential they rejected. ``AllRoutesFailed`` embeds
    ``describe_error(last_error)``, re-publishing the same prose one level up.
    ``Network`` text is ours, but it can carry the upstream URL and a
    ``base_url`` may embed credentials. All three are replaced by a message built
    ONLY from fields we control.

    It also covers a case the HTTP seam never sees: a mid-stream ``Provider``
    error whose message embeds a JSON parse failure. Python's
    ``JSONDecodeError`` does not echo the offending input, but V8's
    ``SyntaxError`` quotes its first ~10 bytes — so the TS sibling of this path
    republished raw upstream bytes. The non-Router arm below refuses to publish
    arbitrary exception text for the same reason.

    WHY NOT REDACT. Pattern-matching secrets out of freeform text fails open on
    the first provider whose wording, encoding or truncation we did not predict.
    Dropping the prose fails closed.

    WHAT SURVIVES. Everything actionable that we control: the HTTP status (at the
    HTTP seam), the stable ``code``/subkind, the provider and the model.
    ``Configuration`` messages stay VERBATIM — we author them, they name env-var
    BINDINGS and never values, and they tell an operator what to fix.
    """
    if isinstance(err, RouterError):
        data = err.data
        if isinstance(data, ProviderErrorData):
            status = f" (HTTP {data.status_code})" if data.status_code is not None else ""
            message = (
                f"upstream provider request failed: {data.provider} returned "
                f"{data.subkind}{status} for model {data.model}"
            )
            details = [data.client_safe_detail] if data.client_safe_detail is not None else []
            upstream_message = data.upstream.get("message") if data.upstream is not None else None
            if (
                options is not None
                and options.upstream_message
                and not is_credential_fault(data)
                and isinstance(upstream_message, str)
            ):
                details.append(upstream_message)
            return message + (" — " + ": ".join(details) if details else "")
        if isinstance(data, AllRoutesFailedErrorData):
            # `data.message` ends with `describe_error(last_error)` — provider prose.
            return f"all {len(data.attempts)} route attempt(s) failed"
        if isinstance(data, NetworkErrorData):
            return f"upstream network failure: {data.subkind}"
        if isinstance(data, DocumentInputErrorData):
            return document_input_public_message(data)
        # Configuration (and the remaining gateway-origin kinds) are authored by us.
        return data.message
    # Not a typed router error: an internal bug (a TypeError in an encoder, say).
    # Its text is neither classified nor authored for a caller, so it is dropped
    # wholesale rather than republished.
    return "stream failed: internal error"


def redact_secret(text: str, secret: str | None) -> str:
    """Remove an exact secret value from provider-supplied text
    (layer 2). Port of the TypeScript ``redactSecret``.

    Providers quote the credential they rejected — OpenAI's genuine 401 reads
    ``Incorrect API key provided: sk-...``. A provider client holds the exact
    value it just sent, so it can guarantee, structurally, that its own
    credential never rides its own error object. That guarantee travels with the
    error wherever it goes: logs, traces, error chains, and any future sink that
    does not pass through the gateway's client-facing envelope.

    This is EXACT-VALUE removal, not pattern matching. It makes no attempt to
    recognise "things that look like secrets" — that approach fails open on the
    first format nobody predicted. It only removes a string we already hold,
    which is why it is safe to rely on as hardening. It is a WEAKER guarantee
    than :func:`client_safe_error_message`, which is the categorical boundary;
    this layers underneath, it does not substitute.

    A value that IS the secret (or the secret trimmed) is replaced whatever its
    length, so a provider echoing a short credential back as a code, type or
    request id does not keep it. Inside longer text only a secret of at least 8
    characters is removed: masking a 3-character value there would mangle
    unrelated prose for no security gain.
    """
    return redact_secrets(text, [secret])


UPSTREAM_ERROR_BODY_MAX_CHARS = 2048
UPSTREAM_ERROR_MESSAGE_MAX_CHARS = 1024


def document_input_public_message(data: DocumentInputErrorData) -> str:
    """Build the client-facing description of a document input failure from its reason, path, status
    and limit, without echoing the document URL.
    """
    path = (
        data.path
        if data.path
        and len(data.path) <= 128
        and re.fullmatch(r"\$(?:\.[A-Za-z_][A-Za-z0-9_]*|\[\d{1,9}\])*", data.path)
        else None
    )
    noun = data.attachment or "document"
    document = f"the {noun} at {path}" if path else f"a {noun} in this request"
    status = (
        f" (HTTP {data.status_code})"
        if data.status_code is not None and 100 <= data.status_code <= 599
        else ""
    )
    if data.reason == "unreachable":
        return f"{document} could not be fetched from its URL{status}"
    if data.reason == "url-refused":
        return f"{document} has a URL the router does not fetch; only public https URLs are fetched"
    if data.reason == "unsupported-type":
        return f"{document} is not " + (
            "a PNG, JPEG, GIF or WebP image" if data.attachment == "image" else "a PDF"
        )
    if data.request_limit:
        maximum = data.request_limit.maximum
        if data.request_limit.unit == "documents":
            return (
                f"this request has more than {maximum} documents to read; "
                f"at most {maximum} are read for one request"
            )
        return (
            f"the documents in this request total more than {maximum} bytes; "
            f"at most {maximum} bytes are read for one request"
        )
    return f"{document} is too large to read"


def extract_router_error_data(error: Any) -> RouterErrorData | None:
    """Return the validated `RouterErrorData` carried by a `RouterError`, or None if `error` is not
    one or its data fails validation; an invalid `admitted_fidelity` is dropped.
    """
    if not isinstance(error, RouterError):
        return None
    try:
        from tokedex.core._ir_validation import validate

        value = error.data.model_dump(by_alias=True, exclude_none=True)

        def admitted_fields(data: dict[str, Any]) -> None:
            if data.get("kind") in ("Provider", "Network") and "admittedFidelity" in data:
                try:
                    validate("fidelityDecisionSchema", data["admittedFidelity"])
                except (TypeError, ValueError, RecursionError):
                    data.pop("admittedFidelity")
            elif data.get("kind") == "AllRoutesFailed":
                for attempt in data.get("attempts", []):
                    admitted_fields(attempt["error"])

        admitted_fields(value)
        adapter: TypeAdapter[RouterErrorData] = TypeAdapter(RouterErrorData)
        return adapter.validate_python(value)
    except (ValidationError, AttributeError, RecursionError):
        return None


def is_credential_fault(data: ProviderErrorData) -> bool:
    """Return True if a provider error points at the caller's credential: flagged as a credential
    fault, an authentication or permission subkind, or HTTP 401 or 403.
    """
    return (
        data.credential_fault is True
        or data.subkind in {"Authentication", "PermissionDenied"}
        or data.status_code in {401, 403}
    )


def _is_secret(text: str, secrets: Sequence[str | None]) -> bool:
    """True when `text` is exactly a non-empty secret, or that secret trimmed, of any length."""
    return any(
        secret and (text == secret or (text == secret.strip() and secret.strip()))
        for secret in secrets
    )


def redact_secrets(text: str, secrets: Sequence[str | None]) -> str:
    """Return `[redacted]` when `text` is exactly a secret (or a secret trimmed), whatever its
    length. Otherwise replace each secret of at least 8 characters inside `text` with `[redacted]`,
    including its JSON-escaped forms; shorter, empty or None secrets are matched only whole.
    """
    if _is_secret(text, secrets):
        return "[redacted]"
    forms: set[str] = set()
    for secret in secrets:
        if secret and len(secret) >= 8:
            for value in (secret, secret.strip()):
                if len(value) >= 8:
                    forms.add(value)
                    forms.add(json.dumps(value, ensure_ascii=False)[1:-1])
                    forms.add(json.dumps(value, ensure_ascii=True)[1:-1])
    ranges: list[tuple[int, int]] = []
    for value in forms:
        start = 0
        while (position := text.find(value, start)) >= 0:
            ranges.append((position, position + len(value)))
            start = position + 1
    merged: list[tuple[int, int]] = []
    for start, end in sorted(ranges):
        if merged and start <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(end, merged[-1][1]))
        else:
            merged.append((start, end))
    result, previous = "", 0
    for start, end in merged:
        result += text[previous:start] + "[redacted]"
        previous = end
    return result + text[previous:]


def _json_number_text(value: int | float) -> str:
    from tokedex.catalogue import canonical_json

    try:
        return canonical_json(value)
    except (ValueError, OverflowError):
        return json.dumps(value)


def redact_secrets_in_value(value: Any, secrets: Sequence[str | None]) -> Any:
    """Redact `secrets` throughout a JSON-like value, including strings that contain embedded JSON:
    every string and key (a whole-value match at any length, a substring at 8 or more characters),
    and every number whose JSON form is a secret; booleans are kept. A part that is too deep or
    cyclic is replaced by a placeholder string, and the whole value is
    replaced by one if a secret would still remain.
    """
    from tokedex.core._internal.json import is_array, is_object

    ancestors: set[int] = set()

    def walk(item: Any, depth: int = 0) -> Any:
        if depth > 32 or (is_object(item) or is_array(item)) and id(item) in ancestors:
            return "[redacted: secret outside a string]"
        if isinstance(item, int | float) and not isinstance(item, bool):
            # A number whose JSON form is a secret becomes the redaction marker; one that only
            # contains a long secret is caught by the whole-value check below.
            return "[redacted]" if _is_secret(_json_number_text(item), secrets) else item
        if isinstance(item, str):
            scrubbed = redact_secrets(item, secrets)
            try:
                decoded: Any = json.loads(scrubbed)
            except (ValueError, RecursionError):
                return scrubbed
            if is_object(decoded) or is_array(decoded):
                cleaned = walk(decoded, depth + 1)
                if cleaned != decoded:
                    return json.dumps(cleaned, ensure_ascii=False, separators=(",", ":"))
            return scrubbed
        if is_object(item):
            ancestors.add(id(item))
            result = {
                redact_secrets(key, secrets): walk(child, depth + 1) for key, child in item.items()
            }
            ancestors.remove(id(item))
            return result
        if is_array(item):
            ancestors.add(id(item))
            result_list = [walk(child, depth + 1) for child in item]
            ancestors.remove(id(item))
            return result_list
        return item

    result = walk(value)
    serialized = json.dumps(result, ensure_ascii=False, separators=(",", ":"))
    return (
        result
        if redact_secrets(serialized, secrets) == serialized
        else "[redacted: secret outside a string]"
    )


def not_found_target(text: str, model: str) -> Literal["model", "unspecified", "other"]:
    """Classify the bounded response before clipping the diagnostic preview."""
    from tokedex.core._internal.json import is_array, is_object

    if len(text.encode("utf-8")) > 64 * 1024:
        return "other"
    if not text.lstrip().startswith(("{", "[", '"')):
        return "unspecified"
    try:
        body: Any = json.loads(text)
    except (ValueError, RecursionError):
        return "other"
    root = body[0] if is_array(body) and body else body
    if not is_object(root):
        return "unspecified"
    target: Literal["model", "unspecified"] = "unspecified"
    for error in (root, root.get("error")):
        if not is_object(error):
            continue
        if error.get("param") not in (None, "model"):
            return "other"
        if error.get("param") == "model":
            target = "model"
        for key in ("route", "path", "endpoint"):
            if isinstance(error.get(key), str) and error[key]:
                return "other"
        for key in ("model", "model_id"):
            identifier = error.get(key)
            if not isinstance(identifier, str) or not identifier:
                continue
            if identifier != model:
                return "other"
            target = "model"
        for key in ("code", "error_code", "type", "reason", "status"):
            value = error.get(key)
            if not isinstance(value, str):
                continue
            if value.lower() in {"route_not_found", "path_not_found"}:
                return "other"
            if value.lower() == "model_not_found":
                target = "model"
    return target


def upstream_error_body(
    status: int, text: str, secrets: Sequence[str | None] = (), *, model: str | None = None
) -> dict[str, Any]:
    """Build the sanitized upstream error record for a failed response: the status, the redacted and
    truncated body, the extracted `error.message` when present, and a `truncated` flag when anything
    was cut.
    """
    scrubbed = redact_secrets(text, secrets)
    parsed: Any = None
    try:
        original: Any = json.loads(text)
        parsed = redact_secrets_in_value(original, secrets)
        if parsed != original:
            scrubbed = json.dumps(parsed, ensure_ascii=False, separators=(",", ":"))
    except (ValueError, RecursionError):
        pass
    result: dict[str, Any] = {"status": status, "body": scrubbed[:UPSTREAM_ERROR_BODY_MAX_CHARS]}
    if status == 404 and model is not None:
        result["notFound"] = not_found_target(text, model)
    message: Any = None
    if isinstance(parsed, dict):
        error = cast("dict[str, Any]", parsed).get("error", {})
        if isinstance(error, dict):
            message = cast("dict[str, Any]", error).get("message")
    if isinstance(message, str):
        safe = re.sub(r"[\x00-\x1f\x7f]+", " ", message).strip()
        result["message"] = safe[:UPSTREAM_ERROR_MESSAGE_MAX_CHARS]
    if (
        len(scrubbed) > UPSTREAM_ERROR_BODY_MAX_CHARS
        or isinstance(message, str)
        and len(message) > UPSTREAM_ERROR_MESSAGE_MAX_CHARS
    ):
        result["truncated"] = True
    return result


__all__ += [
    "DocumentInputError",
    "DocumentInputErrorData",
    "DocumentRequestLimit",
    "document_input_public_message",
    "extract_router_error_data",
    "is_credential_fault",
    "redact_secrets",
    "redact_secrets_in_value",
    "upstream_error_body",
    "UPSTREAM_ERROR_BODY_MAX_CHARS",
    "UPSTREAM_ERROR_MESSAGE_MAX_CHARS",
]
