"""Conformance-vector loader over ``conformance/vectors/**``.

The shared, language-neutral JSON under ``conformance/vectors/`` is generated
from the TypeScript provider contract fixtures by
``typescript/packages/_test-suite/src/export-conformance.ts`` and ALSO drives the
Rust port. The Python suite consumes the *same* vectors — we do not regenerate
them. This module is the byte-faithful loader: pydantic models for the vector
JSON shape (documented in ``conformance/VECTORS.md``) plus path-resolving
loaders.

The open / flexible lanes (canonical ``ChatRequest`` payloads, native wire
bodies, recorded responses) are kept as raw JSON (``dict[str, Any]`` / ``Any``):
the implementation under test re-serialises its own typed values and asserts
against these via :func:`tokedex.conformance.helpers.assert_json_subset`. This
keeps provider fixture loading decoupled from the canonical core types.

Vector-root resolution
----------------------
The source of truth lives at ``<repo>/conformance/vectors`` and Hatch bundles the
same directory into the wheel as package data. Resolution order
(:func:`vectors_root`):

1. an explicit ``root=`` argument, then
2. the ``TOKEDEX_CONFORMANCE_VECTORS`` environment variable, then
3. the repo-relative path when running from a checkout, then
4. the packaged wheel data.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Annotated, Any, Literal, TypeAlias, TypeVar

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, model_validator
from pydantic.alias_generators import to_camel

# ── Base model config ────────────────────────────────────────────────────────


class _VectorModel(BaseModel):
    """Frozen base for every vector model.

    ``alias_generator=to_camel`` maps snake_case attributes to the camelCase wire
    keys the exporter emits; ``populate_by_name`` lets code construct models with
    either spelling; ``extra="forbid"`` makes the models a *complete* description
    of the vector shape — an unmodelled field fails loudly (a strong smoke test
    against schema drift).
    """

    model_config = ConfigDict(
        alias_generator=to_camel,
        populate_by_name=True,
        extra="forbid",
        frozen=True,
        protected_namespaces=(),
    )


# ── Shared sub-shapes ────────────────────────────────────────────────────────


class WireShape(_VectorModel):
    """Wire-shape knobs for providers diverging from ``{ model, messages }``.

    Google carries the model in the URL path (``model_in_wire_body=False``) and
    spells the history ``contents`` (``wire_messages_key='contents'``).
    """

    model_in_wire_body: bool
    wire_messages_key: str


class RecordedResponse(_VectorModel):
    """A recorded native HTTP response served back to the implementation.

    ``body`` is parsed JSON (SSE bodies live on the streaming suites as raw
    strings instead).
    """

    status: int
    headers: dict[str, str] | None = None
    body: Any = None


class ExpectedError(_VectorModel):
    """The classified ``RouterError`` a negative case must map to."""

    kind: str
    subkind: str
    status_code: int | None = None
    retry_after_ms: int | None = None


class NegativeCase(_VectorModel):
    """One error-classification case: serve ``response``, expect ``expected``."""

    case: str
    response: RecordedResponse
    expected: ExpectedError


class ExpectedToolCall(_VectorModel):
    """One expected canonical tool call (order-preserving).

    ``arguments`` is compared after the provider's native argument parsing.
    ``signature`` (Gemini per-call thought signature) is asserted only when the
    fixture pins it.
    """

    id: str
    name: str
    arguments: Any
    signature: str | None = None


class ExpectedReasoning(_VectorModel):
    """Canonical reasoning fields a response must surface.

    Only the present fields are asserted; when both reasoning + output tokens are
    pinned, the runner additionally asserts
    ``reasoning_output_tokens <= output_tokens``.
    """

    reasoning: str | None = None
    reasoning_signature: str | None = None
    reasoning_output_tokens: int | None = None
    output_tokens: int | None = None


# ── Per-suite models (discriminated on ``suite``) ────────────────────────────


class BaseVectors(_VectorModel):
    """``base.json`` — every provider. Round-trip + closed error taxonomy."""

    provider: str
    suite: Literal["base"]
    wire: WireShape
    request: dict[str, Any]
    native_request_subset: dict[str, Any]
    native_response: dict[str, Any]
    expected_response_subset: dict[str, Any]
    negative: list[NegativeCase]


class VisionVectors(_VectorModel):
    """``vision.json`` — gated on ``vision``."""

    provider: str
    suite: Literal["vision"]
    request: dict[str, Any]
    native_response: dict[str, Any]
    base64_wire_marker: str


class StreamingVectors(_VectorModel):
    """``streaming.json`` — gated on ``streaming``. SSE bodies are raw strings."""

    provider: str
    suite: Literal["streaming"]
    request: dict[str, Any]
    # When present, each SSE-notation record is sent framed this way instead
    # of as text (``aws-event-stream``: one AWS event-stream message apiece).
    stream_framing: Literal["aws-event-stream"] | None = None
    basic_streaming_sse_body: str
    mid_stream_error_sse_body: str
    # When present, the exact classified error the body must surface (the
    # cross-language byte-exact message pin): {"subkind": ..., "message": ...}.
    mid_stream_error_expected: dict[str, str] | None = None


class ToolStreamingVectors(_VectorModel):
    """``tool-streaming.json`` — gated on ``toolCalling`` + ``streaming``."""

    provider: str
    suite: Literal["tool-streaming"]
    request: dict[str, Any]
    stream_framing: Literal["aws-event-stream"] | None = None
    tool_call_streaming_sse_body: str
    # When present, the SSE body is replayed through the real stream accumulator
    # and the snapshot's tool calls (incl. per-call ``signature``) are asserted —
    # the streaming pin for Gemini thought signatures.
    expected_tool_calls: list[ExpectedToolCall] | None = None


class StructuredVectors(_VectorModel):
    """``structured.json`` — gated on ``structuredOutput``."""

    provider: str
    suite: Literal["structured"]
    request: dict[str, Any]
    native_request_subset: dict[str, Any]
    native_response: dict[str, Any]
    expected_parsed: dict[str, Any]


class MultipleSystemVectors(_VectorModel):
    """``multiple-system.json`` — gated on ``multipleSystemMessages``."""

    provider: str
    suite: Literal["multiple-system"]
    request: dict[str, Any]
    native_request_subset: dict[str, Any]
    native_response: dict[str, Any]


class ParallelToolCallsVectors(_VectorModel):
    """``parallel-tools.json`` — gated on ``parallelToolCalls``."""

    provider: str
    suite: Literal["parallel-tools"]
    request: dict[str, Any]
    native_response: dict[str, Any]
    expected_tool_calls: list[ExpectedToolCall]


class ReasoningVectors(_VectorModel):
    """``reasoning.json`` — gated on ``reasoning``."""

    provider: str
    suite: Literal["reasoning"]
    request: dict[str, Any]
    native_request_subset: dict[str, Any]
    native_response: dict[str, Any]
    expected_reasoning: ExpectedReasoning


class CacheControlVectors(_VectorModel):
    """``cache-control.json`` — gated on the method-bearing ``cacheControlHints``."""

    provider: str
    suite: Literal["cache-control"]
    request: dict[str, Any]
    native_response: dict[str, Any]
    expected_wire_markers: list[str]


class ToolCallSignatureVectors(_VectorModel):
    """``tool-call-signature.json`` — Gemini per-call thought signatures.

    Read+write fixed point: ``native_response`` carries a ``functionCall`` part
    with a sibling ``thoughtSignature`` (assert the decoded
    ``ToolCall.signature``); ``request``'s signed assistant tool call must
    re-emit the sibling ``thoughtSignature`` proven by ``native_request_subset``.
    Runs on fixture presence (no capability gate).
    """

    provider: str
    suite: Literal["tool-call-signature"]
    request: dict[str, Any]
    native_request_subset: dict[str, Any]
    native_response: dict[str, Any]
    expected_tool_calls: list[ExpectedToolCall]


class ToolResultImagesCase(_VectorModel):
    """One tool-result-images case: drive ``request`` through ``to_native`` and
    subset-match the native body against ``native_request_subset``."""

    name: str
    request: dict[str, Any]
    native_request_subset: dict[str, Any]


class ToolResultImagesVectors(_VectorModel):
    """``tool-result-images.json`` — multimodal (text + image) tool results.

    Runs when the fixture file is present (no capability flag). Each case pins the
    native wire body a request with an array-form ``tool`` message must produce:
    native providers emit the image inline; the OpenAI-wire family applies the
    deterministic downgrade transform. ``base64_wire_marker`` (native providers
    only) proves image bytes were base64-encoded on the wire.
    """

    provider: str
    suite: Literal["tool-result-images"]
    cases: list[ToolResultImagesCase]
    base64_wire_marker: str | None = None


class VideoCase(_VectorModel):
    """One video case: drive ``request`` through ``to_native`` and subset-match the
    native body against ``native_request_subset``."""

    name: str
    request: dict[str, Any]
    native_request_subset: dict[str, Any]


class VideoVectors(_VectorModel):
    """``video.json`` — the ``video`` content-part user-input suite (Gap B).

    Export-only, mirroring :class:`ToolResultImagesVectors`: ``{cases,
    base64_wire_marker?}`` with NO ``native_response`` and no contract-runner
    lane. Runs when the fixture file is present (no capability flag — video enters
    the IR only via the Google provider, the one codec that encodes it). Google is
    the only provider with a fixture; every other codec rejects a video part via
    per-language unit tests (there is no shared rejection vector suite).
    """

    provider: str
    suite: Literal["video"]
    cases: list[VideoCase]
    base64_wire_marker: str | None = None


#: Any loaded suite, discriminated on the ``suite`` tag.
VectorSuite: TypeAlias = Annotated[
    BaseVectors
    | VisionVectors
    | StreamingVectors
    | ToolStreamingVectors
    | StructuredVectors
    | MultipleSystemVectors
    | ParallelToolCallsVectors
    | ReasoningVectors
    | CacheControlVectors
    | ToolResultImagesVectors
    | ToolCallSignatureVectors
    | VideoVectors,
    Field(discriminator="suite"),
]

_SUITE_ADAPTER: TypeAdapter[VectorSuite] = TypeAdapter(VectorSuite)


# ── Manifests ────────────────────────────────────────────────────────────────


class ProviderManifest(_VectorModel):
    """Per-provider manifest (``<provider>/index.json``): the exported suites."""

    provider: str
    suites: list[str]


class ProviderSuites(_VectorModel):
    """One entry in the top-level manifest's ``providers`` list."""

    provider: str
    suites: list[str]


class TsCompiledVectors(_VectorModel):
    """``tsCompiled`` in ``index.json``: the TypeScript compiled-gateway host goldens."""

    config_store: str
    gateway_status: str
    master_key_rotation: str
    control_events: str
    control_event_schema: str


class VectorIndex(_VectorModel):
    """Top-level manifest (``index.json``)."""

    note: str
    providers: list[ProviderSuites]
    schema_goldens: str
    #: The TypeScript compiled-gateway host goldens. Python models these paths
    #: without reading them.
    ts_compiled: TsCompiledVectors
    #: Relative path to the console OTLP environment golden.
    observability_console_otlp: str
    #: Relative path to the OTLP span-behavior golden.
    observability_otlp_behavior: str
    #: Relative path to the global observability-enablement golden.
    observability_default_enablement: str
    #: Relative path to the per-request observability opt-out golden.
    observability_request_opt_out: str
    #: Relative path to the observability read-API DTO golden (``read-dtos.json``).
    observability_read_dtos: str
    #: Relative path to the rotating-resolver credential-redaction
    #: vectors (``credential-redaction.json``).
    credential_redaction: str
    #: Relative path to the run-orchestration file manifest (``run/index.json``).
    run: str
    #: Relative path to the gateway-dialect file manifest
    #: (``gateway-dialects/index.json``).
    gateway_dialects: str
    #: Relative path to the OpenAI Chat multimodal content-part vectors
    #: (``openai-chat/content-parts.json``).
    open_ai_chat_content_parts: str
    #: Relative path to the canonical Google reasoning-signature vectors.
    google_reasoning_signatures: str


# ── Verifier-root normalization golden ───────────────────────────────────────


class VerifierRootPaddingCase(_VectorModel):
    """One accepted-padding case from ``verifier-root/normalization.json``.

    Codepoints are INTEGERS, never literal characters: this vector is about
    invisible characters, and a raw U+FEFF is indistinguishable from nothing in
    every editor and diff.
    """

    name: str
    prefix: list[int]
    suffix: list[int]
    interior_index: int | None = None
    interior: list[int] | None = None


class VerifierRootRejectedCase(VerifierRootPaddingCase):
    """One rejected case, with the codepoint and position the error must name.

    ``env_path_unsupported`` lists languages that physically cannot drive the
    case through the environment override — declared in the SHARED vector so an
    exemption is visible to every port rather than being a silent skip in one
    language's file.
    """

    offending_codepoint: int
    position: int
    env_path_unsupported: list[str] | None = None
    env_path_unsupported_reason: str | None = None


class VerifierRootMalformedOverride(_VectorModel):
    """A value the env override must refuse for not being 64 lowercase hex."""

    name: str
    value: str


class VerifierRootNormalizationVector(_VectorModel):
    """``verifier-root/normalization.json`` — the single source for the
    root-normalisation rule, read by all three ports."""

    note: str
    root: str
    token: str
    stored: str
    trimmed_codepoints: list[int]
    accepted: list[VerifierRootPaddingCase]
    rejected: list[VerifierRootRejectedCase]
    malformed_overrides: list[VerifierRootMalformedOverride]


# ── Observability goldens ───────────────────────────────────────────────────


class ConsoleOtelExpected(_VectorModel):
    """Normalized console OTLP destination for one environment case."""

    name: str
    url: str
    headers: dict[str, str]


class ConsoleOtelCase(_VectorModel):
    """Environment input and its normalized console OTLP destination."""

    name: str
    env: dict[str, str]
    expected: ConsoleOtelExpected | None


class ConsoleOtelVectors(_VectorModel):
    """``observability/console-otlp.json`` environment-normalization cases."""

    note: str
    token_header: str
    cases: list[ConsoleOtelCase]


class ObservabilityEnablementExpected(_VectorModel):
    """The resolved global switch a ``default-enablement.json`` case pins.

    ``warns`` (absent ⇒ ``False``) asserts that exactly ONE startup warning is
    emitted — the message TEXT is deliberately not pinned, since diagnostics are not
    cross-language stable."""

    enabled: bool
    source: Literal["env", "config", "default"]
    warns: bool = False


class ObservabilityEnablementCase(_VectorModel):
    """One global-enablement precedence case.

    ``config_enabled`` is tri-state: ``None`` means the config key is ABSENT (TS
    ``undefined`` / Rust ``None`` / Python ``None``) — NOT the boolean ``False``."""

    name: str
    env: dict[str, str]
    config_enabled: bool | None = None
    expected: ObservabilityEnablementExpected


class ObservabilityDefaultEnablementVectors(_VectorModel):
    """``observability/default-enablement.json`` — the default-ON resolution and the
    built-in default < config file < ``TOKEDEX_*`` env precedence."""

    note: str
    env_var: str
    env_var_alias: str
    config_key: str
    truthy: list[str]
    falsy: list[str]
    cases: list[ObservabilityEnablementCase]


class ObservabilityRequestOptOutExpected(_VectorModel):
    """What one request-surface case records.

    ``record_span`` = a metadata span is exported; ``record_timeline`` = lifecycle
    trace events / the emitted-tool-call metric are recorded; ``capture_text`` =
    prompt/response/tool/error TEXT is persisted (independent of observation)."""

    trace_enabled: bool
    record_span: bool
    record_timeline: bool
    capture_text: bool


class ObservabilityRequestOptOutCase(_VectorModel):
    """One per-request opt-out case: the resolved global switch + the gateway default
    + the request headers, and what the gateway then records."""

    name: str
    global_enabled: bool
    trace_by_default: bool
    headers: dict[str, str]
    server_text_capture: bool = False
    expected: ObservabilityRequestOptOutExpected


class ObservabilityRequestOptOutVectors(_VectorModel):
    """``observability/request-opt-out.json`` — the tri-state ``x-tokedex-trace``
    resolution, the global-OFF hard floor, and text capture's independence."""

    note: str
    header: str
    header_alias: str
    text_header: str
    truthy: list[str]
    falsy: list[str]
    cases: list[ObservabilityRequestOptOutCase]


class ObservabilityPriceVector(_VectorModel):
    """Per-million-token price carried by an observability context."""

    input: float
    output: float
    cached_input: float | None = None


class ObservabilityRoutePriceVector(_VectorModel):
    """Price metadata for one provider/model route."""

    provider: str
    model: str
    price: ObservabilityPriceVector | None = None


class ObservabilityContextVector(_VectorModel):
    """Request context accepted by the cross-language observability recorder."""

    endpoint: Literal["chat_completions", "responses", "messages", "direct"]
    agent_name: str | None = None
    trajectory_id: str | None = None
    trace_id: str | None = None
    project_id: str | None = None
    project_name: str | None = None
    trace_enabled: bool | None = None
    capture_text: bool | None = None
    tags: list[str] | None = None
    key_hash: str | None = None
    key_label: str | None = None
    route_prices: list[ObservabilityRoutePriceVector] | None = None


class ObservabilityRequestSummaryVector(_VectorModel):
    """Privacy-bounded request metadata used by a request-start event."""

    message_count: int
    has_tools: bool
    has_images: bool
    has_reasoning: bool
    tool_count: int | None = None


class ObservabilityRequestStartVector(_VectorModel):
    """Request-start sink event in an observability behavior case."""

    request_id: str
    provider: str
    model: str
    started_at: str
    route_tags: list[str] | None = None
    request_summary: ObservabilityRequestSummaryVector


class ObservabilityUsageVector(_VectorModel):
    """Token usage carried by a response sink event."""

    input_tokens: int
    output_tokens: int
    total_tokens: int
    reasoning_output_tokens: int | None = None
    cached_input_tokens: int | None = None
    cache_creation_input_tokens: int | None = None
    image_input_tokens: int | None = None
    audio_input_tokens: int | None = None


class ObservabilityResponseVector(_VectorModel):
    """Successful response sink event in an observability behavior case."""

    request_id: str
    provider: str
    model: str
    duration_ms: float
    finish_reason: str
    usage: ObservabilityUsageVector


class OtelAnyValue(_VectorModel):
    """One expected OTLP JSON ``AnyValue``.

    OTLP encodes 64-bit integers as decimal strings. Exactly one value lane is
    permitted, so a newly generated encoding cannot silently pass as raw JSON.
    """

    string_value: str | None = None
    int_value: str | None = None
    double_value: float | None = None
    bool_value: bool | None = None
    array_value: OtelArray | None = None

    @model_validator(mode="after")
    def _exactly_one_value_lane(self) -> OtelAnyValue:
        if len(self.model_fields_set) != 1:
            raise ValueError("an OTLP AnyValue must contain exactly one value lane")
        return self


class OtelArray(_VectorModel):
    """Array payload nested inside an OTLP ``AnyValue``."""

    values: list[OtelAnyValue]


OtelAnyValue.model_rebuild()


class ObservabilityExpectedVector(_VectorModel):
    """Stable OTLP assertions for one behavior case."""

    span_name: str
    status_code: int
    resource_attributes: dict[str, OtelAnyValue]
    attributes: dict[str, OtelAnyValue]
    absent_attributes: list[str]


class ObservabilityBehaviorCase(_VectorModel):
    """One metadata-only OTLP span behavior case."""

    name: str
    service_name: str
    now: str
    context: ObservabilityContextVector
    request_start: ObservabilityRequestStartVector
    response: ObservabilityResponseVector
    expected: ObservabilityExpectedVector
    forbidden_payload_substrings: list[str]


class ObservabilityBehaviorVectors(_VectorModel):
    """``observability/otlp-behavior.json`` span behavior cases."""

    note: str
    cases: list[ObservabilityBehaviorCase]


# ── JSON-Schema strict-patch goldens ─────────────────────────────────────────


class StrictPatchExpected(_VectorModel):
    """The post-strict-patch result a golden pins."""

    json_schema: dict[str, Any]
    strict_compatible: bool


class StrictPatchCase(_VectorModel):
    """One strict-patch golden: feed ``input`` to the patcher, expect ``expected``."""

    name: str
    description: str
    input: dict[str, Any]
    expected: StrictPatchExpected


class StrictPatchVectors(_VectorModel):
    """``json-schema/strict-patch.json`` — the JSON-Schema strict-patch goldens."""

    note: str | None = None
    cases: list[StrictPatchCase]
    patcher_cases: list[StrictPatchCase]


# ── Run-orchestration vectors (``run/*.json``) ────────────────────────────────


class RunToolOutcomeVector(_VectorModel):
    """One scripted callback result or exception."""

    result: Any = None
    error: str | None = None


class RunToolVector(_VectorModel):
    """Language-neutral tool definition used by a run behavior case."""

    name: str
    description: str
    string_parameters: list[str]
    outcomes: list[RunToolOutcomeVector] | None = None


class RunInputVector(_VectorModel):
    """Initial transcript, tools, and optional model-call budget."""

    messages: list[dict[str, Any]]
    tools: list[RunToolVector]
    max_steps: Any = None


class RunExpectedVector(_VectorModel):
    """Full result/error projection plus observable execution counters."""

    ok: bool
    result: dict[str, Any] | None = None
    error: dict[str, Any] | None = None
    model_call_count: int
    tool_execution_order: list[str]


class RunCaseVector(_VectorModel):
    """One scripted run conformance case."""

    name: str
    description: str
    input: RunInputVector
    responses: list[dict[str, Any]]
    expected: RunExpectedVector


class RunBehaviorVectors(_VectorModel):
    """``run/behavior.json`` — buffered orchestration behavior cases."""

    note: str
    cases: list[RunCaseVector]


class RunOutputSchemaVector(_VectorModel):
    json_schema: dict[str, Any]
    name: str | None = None
    description: str | None = None


class RunObservedRequestVector(_VectorModel):
    tool_names: list[str]
    last_message: dict[str, Any]
    response_format: Any = None


class RunTerminalInputVector(_VectorModel):
    messages: list[dict[str, Any]]
    tools: list[RunToolVector]
    max_steps: Any = None
    output_schema: RunOutputSchemaVector


class RunTerminalExpectedVector(_VectorModel):
    ok: bool
    result: dict[str, Any] | None = None
    error: dict[str, Any] | None = None
    model_call_count: int
    tool_execution_order: list[str]
    requests: list[RunObservedRequestVector]


class RunTerminalCaseVector(_VectorModel):
    name: str
    description: str
    input: RunTerminalInputVector
    responses: list[dict[str, Any]]
    expected: RunTerminalExpectedVector


class RunTerminalOutputVectors(_VectorModel):
    note: str
    cases: list[RunTerminalCaseVector]


class RunStreamScriptVector(_VectorModel):
    deltas: list[dict[str, Any]]
    error_after_deltas: Literal["abort"] | None = None


class RunStreamInputVector(_VectorModel):
    messages: list[dict[str, Any]]
    tools: list[RunToolVector]
    max_steps: Any = None
    output_schema: RunOutputSchemaVector | None = None
    abort_before_start: bool = False


class RunStreamExpectedVector(_VectorModel):
    events: list[dict[str, Any]]
    model_call_count: int
    tool_execution_order: list[str]
    requests: list[RunObservedRequestVector]


class RunStreamCaseVector(_VectorModel):
    name: str
    description: str
    input: RunStreamInputVector
    streams: list[RunStreamScriptVector]
    expected: RunStreamExpectedVector


class RunStreamVectors(_VectorModel):
    note: str
    cases: list[RunStreamCaseVector]


class RunVectorIndex(_VectorModel):
    """``run/index.json`` — the list of run vector files."""

    suite: Literal["run"]
    files: list[str]


# ── Gateway-dialect vectors (``gateway-dialects/*.json``) ────────────────────


class GatewayDialectMeta(_VectorModel):
    """The gateway-minted egress meta each dialect encoder is handed."""

    id: str
    model: str
    created: int


class GatewayDialectEgress(_VectorModel):
    """IR → wire leg: encode ``response`` and compare the ONE tool-call wire
    object the dialect emits (exact equality — an extra key fails)."""

    #: Canonical IR ``ChatResponse`` in its camelCase wire spelling.
    response: dict[str, Any]
    #: The tool-call object at the dialect's ``toolCallWirePath``.
    expected_tool_call_wire: dict[str, Any]


class GatewayDialectIngress(_VectorModel):
    """Wire → IR leg: decode a complete dialect request body and compare the
    assistant turn's tool calls."""

    wire_request: dict[str, Any]
    #: Canonical IR ``ToolCall``s; ``signature`` is OMITTED when absent.
    expected_tool_calls: list[dict[str, Any]]


class GatewayDialectCase(_VectorModel):
    """One signed / unsigned / empty-signature case for a dialect."""

    name: str
    description: str
    egress: GatewayDialectEgress
    ingress: GatewayDialectIngress


class GatewayDialectGroup(_VectorModel):
    """All cases for one SERVER dialect, plus where its signature lives."""

    dialect: str
    signature_wire_path: str
    tool_call_wire_path: str
    echo_shape: str
    cases: list[GatewayDialectCase]


class GatewayDialectFile(_VectorModel):
    """One ``gateway-dialects/<name>.json`` vector file."""

    note: str
    suite: Literal["gateway-dialects"]
    name: str
    meta: GatewayDialectMeta
    #: The opaque signature string the signed cases carry.
    signature: str
    dialects: list[GatewayDialectGroup]


class GatewayDialectsVectorIndex(_VectorModel):
    """``gateway-dialects/index.json`` — the list of gateway-dialect vector files."""

    suite: Literal["gateway-dialects"]
    files: list[str]


# ── Path resolution ──────────────────────────────────────────────────────────

#: Environment variable pointing at a ``conformance/vectors`` directory.
VECTORS_ROOT_ENV = "TOKEDEX_CONFORMANCE_VECTORS"


def _repo_vectors_root() -> Path:
    # this file: .../python/src/tokedex/conformance/vectors.py
    # parents:    [0]conformance [1]tokedex [2]src [3]python [4]<repo root>
    return Path(__file__).resolve().parents[4] / "conformance" / "vectors"


def _packaged_vectors_root() -> Path:
    return Path(__file__).resolve().with_name("_vectors")


def vectors_root(root: str | Path | None = None) -> Path:
    """Resolve the ``conformance/vectors`` directory (see module docstring)."""
    if root is not None:
        return Path(root)
    env = os.environ.get(VECTORS_ROOT_ENV)
    if env:
        return Path(env)
    repo = _repo_vectors_root()
    if repo.is_dir():
        return repo
    packaged = _packaged_vectors_root()
    if packaged.is_dir():
        return packaged
    raise FileNotFoundError(
        "conformance vectors not found in the repository or installed package "
        f"(checked {repo} and {packaged}). Set {VECTORS_ROOT_ENV} or pass root= "
        "to use an explicit vector directory."
    )


def _read_json(relative: str, root: str | Path | None) -> Any:
    path = vectors_root(root) / relative
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:  # pragma: no cover - exercised via wrapped message
        raise FileNotFoundError(f"conformance: cannot read {path}: {exc}") from exc
    try:
        return json.loads(text)
    except json.JSONDecodeError as exc:
        raise ValueError(f"conformance: cannot parse {path}: {exc}") from exc


_M = TypeVar("_M", bound=BaseModel)


def load_typed(provider: str, suite: str, model: type[_M], *, root: str | Path | None = None) -> _M:
    """Load ``<provider>/<suite>.json`` straight into a known concrete model."""
    return model.model_validate(_read_json(f"{provider}/{suite}.json", root))


# ── Public loaders ───────────────────────────────────────────────────────────


def load_index(*, root: str | Path | None = None) -> VectorIndex:
    """Load the top-level ``index.json`` manifest."""
    return VectorIndex.model_validate(_read_json("index.json", root))


def load_provider_index(provider: str, *, root: str | Path | None = None) -> ProviderManifest:
    """Load ``<provider>/index.json`` (which suites the provider exported)."""
    return ProviderManifest.model_validate(_read_json(f"{provider}/index.json", root))


def load_suite(provider: str, suite: str, *, root: str | Path | None = None) -> VectorSuite:
    """Load and validate a single suite file, e.g. ``("openai", "base")``.

    Returns the concrete model for the suite (discriminated on the ``suite``
    tag) — ``isinstance(load_suite(p, "base"), BaseVectors)`` holds.
    """
    return _SUITE_ADAPTER.validate_python(_read_json(f"{provider}/{suite}.json", root))


def load_all_suites(*, root: str | Path | None = None) -> list[VectorSuite]:
    """Load every suite declared for every provider in the top-level manifest.

    The smoke test that the loader + models parse the real, committed JSON.
    """
    index = load_index(root=root)
    out: list[VectorSuite] = []
    for entry in index.providers:
        for suite in entry.suites:
            out.append(load_suite(entry.provider, suite, root=root))
    return out


def load_strict_patch(*, root: str | Path | None = None) -> StrictPatchVectors:
    """Load the ``json-schema/strict-patch.json`` goldens."""
    return StrictPatchVectors.model_validate(_read_json("json-schema/strict-patch.json", root))


class CredentialRedactionVector(_VectorModel):
    """One provider row from ``credential-redaction.json``.

    Shared wire data for the rotating-resolver harness in every language, plus
    the byte-exact expected safe message. ``message_policy`` selects whether
    that message preserves reviewed provider prose with exact-value redaction
    or deliberately discards upstream prose for an authored fixed-safe value."""

    provider: str
    auth_header: str
    value_prefix: str
    first_key: str
    second_key: str
    bystander: str
    #: Upstream 401 message template; ``{key}`` / ``{bystander}`` placeholders.
    echo_message: str
    #: Closed safety contract for the exact expected message.
    message_policy: Literal["redacted-provider-prose", "fixed-safe-message"]
    #: The exact safe message the error object must carry.
    expected_message: str

    def render_echo_message(self, key: str) -> str:
        """Realize the upstream echo message for the key the mock received."""
        return self.echo_message.replace("{key}", key).replace("{bystander}", self.bystander)


class CredentialRedactionFile(_VectorModel):
    """Top-level ``credential-redaction.json``."""

    note: str
    vectors: list[CredentialRedactionVector]


def load_credential_redaction(
    provider: str, *, root: str | Path | None = None
) -> CredentialRedactionVector:
    """Load one provider's row from the credential-redaction vectors."""
    index = load_index(root=root)
    file = CredentialRedactionFile.model_validate(_read_json(index.credential_redaction, root))
    for vector in file.vectors:
        if vector.provider == provider:
            return vector
    msg = f'no credential-redaction vector for provider "{provider}"'
    raise KeyError(msg)


def load_verifier_root_normalization(
    *, root: str | Path | None = None
) -> VerifierRootNormalizationVector:
    """Load ``verifier-root/normalization.json`` — the root-normalisation rule, single-sourced."""
    return VerifierRootNormalizationVector.model_validate(
        _read_json("verifier-root/normalization.json", root)
    )


def load_observability_console_otlp(*, root: str | Path | None = None) -> ConsoleOtelVectors:
    """Load the console OTLP environment-normalization golden."""
    index = load_index(root=root)
    return ConsoleOtelVectors.model_validate(_read_json(index.observability_console_otlp, root))


def load_observability_otlp_behavior(
    *, root: str | Path | None = None
) -> ObservabilityBehaviorVectors:
    """Load the metadata-only OTLP span-behavior golden."""
    index = load_index(root=root)
    return ObservabilityBehaviorVectors.model_validate(
        _read_json(index.observability_otlp_behavior, root)
    )


def load_observability_default_enablement(
    *, root: str | Path | None = None
) -> ObservabilityDefaultEnablementVectors:
    """Load the global observability-enablement golden (default-ON + precedence)."""
    index = load_index(root=root)
    return ObservabilityDefaultEnablementVectors.model_validate(
        _read_json(index.observability_default_enablement, root)
    )


def load_observability_request_opt_out(
    *, root: str | Path | None = None
) -> ObservabilityRequestOptOutVectors:
    """Load the per-request observability opt-out golden (``x-tokedex-trace``)."""
    index = load_index(root=root)
    return ObservabilityRequestOptOutVectors.model_validate(
        _read_json(index.observability_request_opt_out, root)
    )


def load_observability_read_dtos(*, root: str | Path | None = None) -> dict[str, Any]:
    """Load the observability read-API DTO golden (``read-dtos.json``).

    Returned as raw JSON: the golden is heterogeneous (list/detail/usage/status DTO
    samples plus sanitizer + invalid cases), so it is consumed field-by-field by the
    embedded-store read-API tests rather than through a single pydantic model."""
    index = load_index(root=root)
    data: dict[str, Any] = _read_json(index.observability_read_dtos, root)
    return data


def load_run_index(*, root: str | Path | None = None) -> RunVectorIndex:
    """Load the run-orchestration file manifest (``run/index.json``)."""
    index = load_index(root=root)
    return RunVectorIndex.model_validate(_read_json(index.run, root))


def load_run_behavior(*, root: str | Path | None = None) -> RunBehaviorVectors:
    """Load the buffered run-orchestration behavior cases."""
    return RunBehaviorVectors.model_validate(_read_json("run/behavior.json", root))


def load_run_terminal_output(*, root: str | Path | None = None) -> RunTerminalOutputVectors:
    """Load buffered run structured terminal-output cases."""
    return RunTerminalOutputVectors.model_validate(_read_json("run/terminal-output.json", root))


def load_run_stream_events(*, root: str | Path | None = None) -> RunStreamVectors:
    """Load typed run-event streaming cases."""
    return RunStreamVectors.model_validate(_read_json("run/stream-events.json", root))


def load_gateway_dialects_index(*, root: str | Path | None = None) -> GatewayDialectsVectorIndex:
    """Load the gateway-dialect file manifest (``gateway-dialects/index.json``)."""
    index = load_index(root=root)
    return GatewayDialectsVectorIndex.model_validate(_read_json(index.gateway_dialects, root))


def load_gateway_dialect_file(file: str, *, root: str | Path | None = None) -> GatewayDialectFile:
    """Load one gateway-dialect vector file by its manifest-listed name."""
    return GatewayDialectFile.model_validate(_read_json(f"gateway-dialects/{file}", root))
