"""Canonical SDK values, validation, replay custody and stream contracts."""

from __future__ import annotations

import copy
import json
import math
import re
import uuid
import weakref
from collections.abc import Callable, Iterable, Iterator, Mapping
from dataclasses import dataclass
from decimal import Decimal
from typing import (
    TYPE_CHECKING,
    Annotated,
    Any,
    ClassVar,
    Literal,
    Protocol,
    TypeAlias,
    TypeGuard,
    cast,
)

from pydantic import (
    BaseModel,
    ConfigDict,
    Discriminator,
    Field,
    PrivateAttr,
    Tag,
    ValidationError,
    model_validator,
)
from pydantic.alias_generators import to_camel

from tokedex.core._ir_continuation import (
    ContinuationLeaseStore,
    assert_continuation_native_witness_lease,
    clone_provider_continuation_lease,
    continuable_terminal_response,
    continuable_terminal_result,
    continuation_history_references,
    continuation_key_id,
    continuation_lookup,
    continuation_lookup_references,
    create_in_memory_continuation_lease_store,
    open_continuation_from_output_item,
    open_continuation_from_response,
    open_continuation_from_result,
    parse_continuation_native_witness,
    prune_continuation_native_witness,
)
from tokedex.core._ir_preservation import (
    assert_native_request_preservation,
    assert_native_request_preservation_permit,
    native_request_preservation,
    native_request_preservation_capability,
    provider_egress_context,
)
from tokedex.core._ir_usage import ProviderUsageAccumulator, normalize_provider_usage
from tokedex.core._ir_validation import (
    CanonicalValidationError,
    RequestBoundsError,
    SensitiveValueError,
    assert_structure_bounds,
    contract,
    path_of,
    request_bounds_message,
    validate,
)

ReasoningEffort: TypeAlias = Literal["none", "minimal", "low", "medium", "high", "xhigh", "max"]
FidelityPolicy: TypeAlias = Literal["strict", "best_effort"]
Fidelity: TypeAlias = Literal["native", "lossless_transform", "lossy_transform", "unsupported"]
FidelityPhase: TypeAlias = Literal["request", "response"]
# The canonical schema validates the nested dictionaries before Pydantic sees
# them. Static contracts improve authoring without adding another coercion or
# serialization layer that could drop provider fields from accepted wire data.
if TYPE_CHECKING:
    from tokedex.core._ir_continuation_types import (
        ContinuationLookupReference,
        ProviderContinuationLease,
        ProviderContinuationTarget,
    )
    from tokedex.core._ir_types import (
        InputItem,
        OutputItem,
        ProviderReplayState,
        ResponseCoordinate,
    )
else:
    InputItem: TypeAlias = dict[str, Any]
    OutputItem: TypeAlias = dict[str, Any]
    ProviderReplayState: TypeAlias = dict[str, Any]

    ProviderContinuationTarget: TypeAlias = dict[str, Any]
    ResponseCoordinate: TypeAlias = dict[str, int]
    ContinuationLookupReference: TypeAlias = dict[str, Any]
    ProviderContinuationLease: TypeAlias = dict[str, Any]


def canonical_value(value: Any) -> Any:
    if isinstance(value, BaseModel):
        value = value.model_dump(by_alias=True, exclude_unset=True)
    assert_structure_bounds(value)
    return _canonical_value(value)


def _canonical_value(value: Any) -> Any:
    if isinstance(value, BaseModel):
        return value.model_dump(by_alias=True, exclude_unset=True)
    if isinstance(value, SensitiveReference):
        return value
    if isinstance(value, dict):
        return {key: _canonical_value(child) for key, child in cast(dict[str, Any], value).items()}
    if isinstance(value, list):
        return [_canonical_value(child) for child in cast(list[Any], value)]
    return value


class _Value(BaseModel):
    model_config = ConfigDict(
        frozen=True, populate_by_name=True, alias_generator=to_camel, extra="forbid", strict=True
    )
    _schema_name: ClassVar[str | None] = None

    @model_validator(mode="before")
    @classmethod
    def canonical_contract(cls, value: Any) -> Any:
        if not isinstance(value, Mapping):
            return value
        aliases = {name: field.alias or name for name, field in cls.model_fields.items()}
        normalized = canonical_value(
            {aliases.get(key, key): child for key, child in cast(Mapping[str, Any], value).items()}
        )
        if cls._schema_name is not None:
            validate(cls._schema_name, normalized)
        return normalized


class PromptCacheBreakpoint(_Value):
    """A marker on a request part asking the provider to cache the prompt up to that point, with an
    optional time to live.
    """

    type: Literal["prompt_cache_breakpoint"]
    ttl: str | None = None
    extensions: dict[str, dict[str, Any]] | None = None


class FidelityReasoningSettings(_Value):
    """Reasoning controls that can be disclosed without exposing request content."""

    mode: Literal["standard", "pro", "manual", "adaptive", "disabled"] | None = None
    effort: ReasoningEffort | int | float | None = None
    budget_tokens: int | float | None = None
    summary: Literal["auto", "concise", "detailed"] | None = None
    display: Literal["summarized", "omitted"] | None = None


class FidelityReasoningChange(_Value):
    """The caller's settings and those the selected route can send."""

    requested: FidelityReasoningSettings
    effective: FidelityReasoningSettings


class FidelityDegradation(_Value):
    """One recorded loss when a request or response is mapped to a provider: the feature, its path,
    the action taken (omit, approximate, serialize and so on) and the reason.
    """

    code: str = Field(pattern=r"^provider\.degradation\.")
    path: str
    feature: str
    action: Literal["omit", "approximate", "provider_default", "forward_unhonoured", "serialize"]
    source: str
    target: str | None = None
    reasoning: FidelityReasoningChange | None = None
    reason: str
    related_paths: list[str] | None = None
    provider_profile_id: str | None = None


class FidelityIssue(_Value):
    """A feature at some path whose mapping to the provider is native, lossless, lossy or
    unsupported, with the reason.
    """

    path: str
    feature: str
    fidelity: Fidelity = "unsupported"
    code: str | None = None
    reason: str | None = None
    related_paths: list[str] | None = None
    provider_profile_id: str | None = None

    @model_validator(mode="after")
    def include_fidelity(self) -> FidelityIssue:
        """Mark `fidelity` as set so it is always serialized, even at its default."""
        self.__pydantic_fields_set__.add("fidelity")
        return self


class FidelityDecision(_Value):
    """The outcome of mapping a request or response to a provider: the policy applied, the overall
    fidelity level, and the degradations and issues behind it.
    """

    policy: FidelityPolicy
    degradations: list[FidelityDegradation] = Field(
        default_factory=lambda: list[FidelityDegradation]()
    )
    provider_profile_id: str = "tokedex"
    fidelity: Literal["native", "lossless_transform", "lossy_transform"] = "native"
    issues: list[FidelityIssue] | None = None

    @model_validator(mode="after")
    def include_required_defaults(self) -> FidelityDecision:
        """Mark `degradations`, `provider_profile_id` and `fidelity` as set so they are always
        serialized, even at their defaults.
        """
        self.__pydantic_fields_set__.update({"degradations", "provider_profile_id", "fidelity"})
        return self


class FidelityError(ValueError):
    """Raised when part of a request or response cannot be mapped to the provider; `issues` lists
    the issues behind the failure and `phase` says whether it arose on the request or the response.
    """

    response_projection_report: FidelityDecision | None = None
    """Observed output loss if the committed public stream failed during projection."""

    def __init__(self, issues: list[FidelityIssue], phase: FidelityPhase = "response"):
        self.issues = issues
        self.phase = phase
        summary = ", ".join(f"{issue.path}: {issue.feature}" for issue in issues)
        super().__init__("Canonical mapping is unsupported" + (f" ({summary})" if summary else ""))


class _ResponseControls(_Value):
    tools: list[dict[str, Any]] | None = None
    tool_choice: str | dict[str, Any] | None = None
    parallel_tool_calls: bool | None = None
    max_tool_calls: int | float | None = None
    temperature: int | float | None = None
    top_p: int | float | None = None
    max_output_tokens: int | float | None = None
    text: dict[str, Any] | None = None
    reasoning: dict[str, Any] | None = None
    include: list[str] | None = None
    metadata: dict[str, str] | None = None
    service_tier: str | None = None
    prompt_cache: dict[str, Any] | None = None
    candidate_count: int | float | None = None
    stop: str | list[str] | None = None
    top_k: int | float | None = None
    frequency_penalty: int | float | None = None
    presence_penalty: int | float | None = None
    logit_bias: dict[str, int | float] | None = None
    seed: int | float | None = None
    logprobs: dict[str, Any] | None = None
    modalities: list[Literal["text", "audio"]] | None = None
    audio: dict[str, Any] | None = None
    best_of: int | float | None = None
    echo: bool | None = None
    suffix: str | None = None
    extensions: dict[str, dict[str, Any]] | None = None


class CanonicalResponseRequest(_ResponseControls):
    """The canonical Responses request: model, input items, instructions, tools, sampling and
    reasoning controls, state and continuation options, and the fidelity policy.
    """

    _schema_name = "CanonicalResponseRequestSchema"
    model: str
    input: str | list[InputItem] | dict[str, Any]
    instructions: str | list[InputItem] | None = None
    stream: bool | None = None
    stream_options: dict[str, bool] | None = None
    background: bool | None = None
    store: bool | None = None
    previous_response_id: str | None = None
    conversation: str | dict[str, Any] | None = None
    prompt: dict[str, Any] | None = None
    truncation: Literal["auto", "disabled"] | None = None
    context_management: list[dict[str, Any]] | None = None
    user: str | None = None
    provider_options: dict[str, Any] | None = None
    fidelity: FidelityPolicy | None = None
    _native_preservation: Any = PrivateAttr(default=None)


class CanonicalResponse(_ResponseControls):
    """The canonical Responses result for one response: status, output items, usage, error, and the
    request-level controls it was produced under.
    """

    _schema_name = "CanonicalResponseSchema"
    id: str
    object: Literal["response"]
    provider: str
    model: str
    created_at: int | float
    completed_at: int | float | None = None
    provider_response_id: str | None = None
    status: Literal["queued", "in_progress", "completed", "incomplete", "failed", "cancelled"]
    output: list[OutputItem]
    usage: dict[str, Any] | None = None
    error: dict[str, Any] | None = None
    incomplete_details: dict[str, Any] | None = None
    termination: dict[str, Any] | None = None
    instructions: str | list[InputItem] | None = None
    previous_response_id: str | None = None
    conversation: str | dict[str, Any] | None = None
    store: bool | None = None
    background: bool | None = None
    truncation: Literal["auto", "disabled"] | None = None
    prompt: dict[str, Any] | None = None
    user: str | None = None
    provider_options: dict[str, Any] | None = None
    _fidelity: FidelityDecision | None = PrivateAttr(default=None)
    _raw: Any = PrivateAttr(default=None)


class CanonicalStreamEvent(_Value):
    """One event in a streamed canonical response: its type and sequence number, the response id,
    and the item, delta or other payload that event carries.
    """

    _schema_name = "CanonicalStreamEventSchema"
    type: str
    sequence_number: int
    response_id: str
    response: CanonicalResponse | None = None
    item: OutputItem | None = None
    output_index: int | None = None
    item_id: str | None = None
    content_index: int | None = None
    summary_index: int | None = None
    delta: str | None = None
    text: str | None = None
    arguments: str | None = None
    value: str | None = None
    name: str | None = None
    refusal: str | None = None
    audio: str | None = None
    transcript: str | None = None
    logprobs: list[dict[str, Any]] | None = None
    part: dict[str, Any] | None = None
    annotation: dict[str, Any] | None = None
    annotation_index: int | None = None
    family: str | None = None
    native_event_type: str | None = None
    status: str | None = None
    payload: dict[str, Any] | None = None
    state: ProviderReplayState | None = None
    error: dict[str, Any] | None = None
    dialect: str | None = None
    native_type: str | None = None
    data: dict[str, Any] | None = None
    obfuscation: str | None = None
    extensions: dict[str, dict[str, Any]] | None = None
    _fidelity: FidelityDecision | None = PrivateAttr(default=None)


class ModelInvocationResult(_Value):
    """The final result of a model invocation: the responses produced, their coordinates within the
    invocation, and the fidelity decision.
    """

    _schema_name = "ModelInvocationResultSchema"
    responses: list[CanonicalResponse]
    coordinates: list[ResponseCoordinate]
    invocation: dict[str, Any] | None = None
    fidelity: FidelityDecision | None = None
    extensions: dict[str, dict[str, Any]] | None = None


class InvocationCompletedEvent(_Value):
    type: Literal["invocation.completed"]
    sequence_number: int
    result: ModelInvocationResult


def _model_event_kind(value: Any) -> str:
    kind = (
        cast(dict[str, Any], value).get("type")
        if isinstance(value, dict)
        else getattr(value, "type", None)
    )
    return "invocation" if kind == "invocation.completed" else "response"


class ModelStreamEvent(_Value):
    """One event in a streamed model invocation: either a candidate response event or the
    invocation-completed event, with the indexes locating it.
    """

    _schema_name = "ModelStreamEventSchema"
    event: Annotated[
        Annotated[CanonicalStreamEvent, Tag("response")]
        | Annotated[InvocationCompletedEvent, Tag("invocation")],
        Discriminator(_model_event_kind),
    ]
    response_index: int | None = None
    input_index: int | None = None
    candidate_index: int | None = None
    invocation: dict[str, Any] | None = None
    fidelity: FidelityDecision | None = None
    extensions: dict[str, dict[str, Any]] | None = None


class SensitiveReference(Mapping[str, str]):
    """An invocation-issued capability; reconstructing its JSON shape grants nothing."""

    __slots__ = ("handle", "__weakref__")
    handle: str

    def __init__(self, handle: str):
        object.__setattr__(self, "handle", handle)

    def __setattr__(self, name: str, value: Any) -> None:
        raise AttributeError("sensitive references are immutable")

    def __eq__(self, other: object) -> bool:
        return self is other

    def __hash__(self) -> int:
        return id(self)

    def __getitem__(self, key: str) -> str:
        if key == "type":
            return "sensitive_reference"
        if key == "persistence":
            return "transient"
        if key == "handle":
            return self.handle
        raise KeyError(key)

    def __iter__(self) -> Iterator[str]:
        return iter(("type", "handle", "persistence"))

    def __len__(self) -> int:
        return 3

    def __deepcopy__(self, memo: dict[int, Any]) -> SensitiveReference:
        return self


_ISSUED: weakref.WeakSet[SensitiveReference] = weakref.WeakSet()


def is_sensitive_reference(value: Any) -> TypeGuard[SensitiveReference]:
    """Return True if `value` is a sensitive reference issued by an invocation secret registry in
    this process, not merely one with the same shape.
    """
    return isinstance(value, SensitiveReference) and value in _ISSUED


class SensitiveValueResolver(Protocol):
    """Looks up the cleartext behind a sensitive reference."""

    def resolve(self, reference: SensitiveReference) -> str:
        """Return the cleartext string for `reference`."""
        ...


class InvocationSecretRegistry:
    """Holds secret cleartext for one invocation and hands out opaque references to it, so the
    cleartext never enters the request or its serialization.
    """

    def __init__(self, random_uuid: Callable[[], str] | None = None) -> None:
        self._random_uuid = random_uuid or (lambda: str(uuid.uuid4()))
        self._values: dict[SensitiveReference, str] = {}
        self._handles: set[str] = set()
        self.disposed = False

    def _active(self) -> None:
        if self.disposed:
            raise SensitiveValueError("$", "invocation secret registry has been disposed")

    def store(self, value: str) -> SensitiveReference:
        """Store `value` and return a new reference to it; raises `SensitiveValueError` if the value
        is not a string or the registry is disposed.
        """
        self._active()
        if type(value) is not str:
            raise SensitiveValueError("$", "secret cleartext must be a string")
        base = "secret_" + self._random_uuid().replace("-", "")
        handle, suffix = base, 0
        while handle in self._handles:
            suffix += 1
            handle = f"{base}_{suffix}"
        reference = SensitiveReference(handle)
        _ISSUED.add(reference)
        self._handles.add(handle)
        self._values[reference] = value
        return reference

    def resolve(self, reference: SensitiveReference) -> str:
        """Return the cleartext for a reference issued by this registry; raises
        `SensitiveValueError` for a foreign or unissued reference or a disposed registry.
        """
        self._active()
        if not is_sensitive_reference(reference):
            raise SensitiveValueError("$", "value is not a sensitive reference")
        if reference not in self._values:
            raise SensitiveValueError("$", "secret reference does not belong to this invocation")
        return self._values[reference]

    def dispose(self) -> None:
        """Discard all stored cleartext; later `store` and `resolve` calls raise."""
        self._values.clear()
        self._handles.clear()
        self.disposed = True


def create_invocation_secret_registry(
    random_uuid: Callable[[], str] | None = None,
) -> InvocationSecretRegistry:
    """Create an `InvocationSecretRegistry`; `random_uuid` replaces the handle generator."""
    return InvocationSecretRegistry(random_uuid)


@dataclass(frozen=True)
class SchemaParseResult:
    success: bool
    data: Any = None
    error: CanonicalValidationError | None = None


@dataclass(frozen=True)
class CanonicalSchema:
    name: str
    model: type[BaseModel] | None = None

    def parse(self, value: Any) -> Any:
        raw = canonical_value(value)
        validate(self.name, raw)
        if self.model is None:
            return copy.deepcopy(raw)
        try:
            return self.model.model_validate(raw)
        except ValidationError as error:
            issue = error.errors(include_input=False, include_context=False, include_url=False)[0]
            raise CanonicalValidationError(
                path_of(issue["loc"]), f"violates canonical {issue['type']} constraint"
            ) from None

    def model_validate(self, value: Any) -> Any:
        return self.parse(value)

    def safe_parse(self, value: Any) -> SchemaParseResult:
        try:
            return SchemaParseResult(True, self.parse(value))
        except CanonicalValidationError as error:
            return SchemaParseResult(False, error=error)


JsonValueSchema = CanonicalSchema("JsonValueSchema")
JsonObjectSchema = CanonicalSchema("JsonObjectSchema")
DialectSchema = CanonicalSchema("DialectSchema")
ProviderReplayStateSchema = CanonicalSchema("ProviderReplayStateSchema")
SensitiveReferenceSchema = CanonicalSchema("SensitiveReferenceSchema")
InputItemSchema = CanonicalSchema("InputItemSchema")
OutputItemSchema = CanonicalSchema("OutputItemSchema")
CanonicalInputSchema = CanonicalSchema("CanonicalInputSchema")
CanonicalUsageSchema = CanonicalSchema("CanonicalUsageSchema")
CanonicalResponseRequestSchema = CanonicalSchema(
    "CanonicalResponseRequestSchema", CanonicalResponseRequest
)
CanonicalResponseSchema = CanonicalSchema("CanonicalResponseSchema", CanonicalResponse)
CanonicalStreamEventSchema = CanonicalSchema("CanonicalStreamEventSchema", CanonicalStreamEvent)
ModelInvocationResultSchema = CanonicalSchema("ModelInvocationResultSchema", ModelInvocationResult)
ModelStreamEventSchema = CanonicalSchema("ModelStreamEventSchema", ModelStreamEvent)
StateHandleSchema = CanonicalSchema("StateHandleSchema")
fidelity_decision_schema = CanonicalSchema("fidelityDecisionSchema", FidelityDecision)


def assert_canonical_response_request(value: Any) -> None:
    """Raise if `value` is not a valid canonical Responses request."""
    validate("CanonicalResponseRequestSchema", canonical_value(value))


def assert_canonical_response(value: Any) -> None:
    """Raise if `value` is not a valid canonical response."""
    validate("CanonicalResponseSchema", canonical_value(value))


def assert_canonical_stream_event(value: Any) -> None:
    """Raise if `value` is not a valid canonical stream event."""
    validate("CanonicalStreamEventSchema", canonical_value(value))


def assert_model_invocation_result(value: Any) -> None:
    """Raise if `value` is not a valid model invocation result."""
    validate("ModelInvocationResultSchema", canonical_value(value))


def assert_model_stream_event(value: Any) -> None:
    """Raise if `value` is not a valid model stream event."""
    validate("ModelStreamEventSchema", canonical_value(value))


def _assert_at(name: str, value: Any, path: str) -> None:
    try:
        validate(name, value)
    except RequestBoundsError as error:
        raise RequestBoundsError(path + error.path[1:], error.reason, error.maximum) from error
    except CanonicalValidationError as error:
        raise CanonicalValidationError(
            path + error.path[1:], str(error).split(": ", 1)[-1]
        ) from error


def assert_input_item(value: Any, path: str = "$") -> None:
    """Raise if `value` is not a valid input item; errors report paths below `path`."""
    _assert_at("InputItemSchema", value, path)


def assert_output_item(value: Any, path: str = "$") -> None:
    """Raise if `value` is not a valid output item; errors report paths below `path`."""
    _assert_at("OutputItemSchema", value, path)


def assert_canonical_input(value: Any, path: str = "$") -> None:
    """Raise if `value` is not valid canonical input; errors report paths below `path`."""
    _assert_at("CanonicalInputSchema", value, path)


def assert_canonical_invocation_request(value: Any) -> None:
    """Raise if `value` is not a valid invocation request: it needs a valid `request` and an
    `ingress` context, and legacy Completion controls require `openai.completions` ingress.
    """
    if not isinstance(value, dict):
        raise CanonicalValidationError("$", "must be an invocation request")
    raw = cast(dict[str, Any], value)
    assert_canonical_response_request(raw.get("request"))
    ingress = raw.get("ingress")
    if not isinstance(ingress, dict):
        raise CanonicalValidationError("$.ingress", "is required and must be an ingress context")
    request = canonical_value(raw["request"])
    if cast(dict[str, Any], ingress).get("dialect") != "openai.completions" and any(
        request.get(key) is not None for key in ("bestOf", "echo", "suffix")
    ):
        raise CanonicalValidationError(
            "$.request", "legacy Completion controls require openai.completions ingress"
        )


def assert_canonical_request_bounds(value: Any) -> None:
    """Raise if a request exceeds the canonical depth, key-count or item-count bounds."""
    assert_structure_bounds(canonical_value(value), request=True)


def assert_json_structure_bounds(value: Any, path: str = "$") -> None:
    """Raise if a JSON value exceeds the canonical depth, key-count or item-count bounds; errors
    report paths below `path`.
    """
    assert_structure_bounds(value, path=path)


def request_dict(value: CanonicalResponseRequest | Mapping[str, Any]) -> dict[str, Any]:
    """Validate a request and return a deep copy of it as a camelCase dict containing only the
    fields that were set.
    """
    request = (
        value
        if isinstance(value, CanonicalResponseRequest)
        else CanonicalResponseRequest.model_validate(value)
    )
    raw = request.model_dump(by_alias=True, exclude_unset=True)
    assert_canonical_response_request(raw)
    return copy.deepcopy(raw)


def _items(response: CanonicalResponse | Mapping[str, Any]) -> list[OutputItem]:
    return (
        response.output if isinstance(response, CanonicalResponse) else response.get("output", [])
    )


def _assistant_parts(
    response: CanonicalResponse | Mapping[str, Any],
) -> Iterable[Mapping[str, Any]]:
    # Raw mappings remain a permissive convenience input; incomplete items
    # cannot be assumed to satisfy the validated OutputItem contract.
    for item in cast("Iterable[Mapping[str, Any]]", _items(response)):
        if (
            item.get("type") == "message"
            and item.get("role") == "assistant"
            and isinstance(item.get("content"), list)
        ):
            yield from item["content"]


def output_text(response: CanonicalResponse | Mapping[str, Any]) -> str:
    """Join the text of the assistant message parts of a response."""
    return "".join(
        part["text"] for part in _assistant_parts(response) if part["type"] == "output_text"
    )


def refusal_text(response: CanonicalResponse | Mapping[str, Any]) -> str:
    """Join the refusal text of the assistant message parts of a response."""
    return "".join(
        part["refusal"] for part in _assistant_parts(response) if part["type"] == "refusal"
    )


def reasoning_text(response: CanonicalResponse | Mapping[str, Any]) -> str:
    """Join the reasoning content text across a response's reasoning items."""
    return "".join(
        part["text"]
        for item in _items(response)
        if item["type"] == "reasoning"
        for part in item["content"]
    )


def reasoning_summary_text(response: CanonicalResponse | Mapping[str, Any]) -> str:
    """Join the reasoning summary text across a response's reasoning items."""
    return "".join(
        part["text"]
        for item in _items(response)
        if item["type"] == "reasoning"
        for part in item["summary"]
    )


def function_calls(response: CanonicalResponse | Mapping[str, Any]) -> list[OutputItem]:
    """Return a response's function call output items."""
    return [item for item in _items(response) if item["type"] == "function_call"]


def is_candidate_model_stream_event(event: ModelStreamEvent | Mapping[str, Any]) -> bool:
    """Return True for a stream event of a candidate response, False for the invocation-completed
    event.
    """
    return canonical_value(event)["event"]["type"] != "invocation.completed"


def canonical_json(value: Any) -> Any:
    """Return a plain-JSON copy of `value`; raises for sensitive references, non-finite numbers,
    non-string keys, cycles and non-JSON types.
    """
    active: set[int] = set()

    def visit(current: Any, parts: tuple[Any, ...]) -> Any:
        if is_sensitive_reference(current):
            raise SensitiveValueError(path_of(parts), "sensitive references cannot be serialized")
        if current is None or type(current) in (str, bool, int):
            return current
        if type(current) is float:
            if not math.isfinite(current):
                raise CanonicalValidationError(path_of(parts), "number must be finite")
            return current
        if type(current) not in (dict, list):
            raise CanonicalValidationError(path_of(parts), "value is not canonical JSON")
        if id(current) in active:
            raise CanonicalValidationError(path_of(parts), "cyclic value is not canonical JSON")
        active.add(id(current))
        try:
            if isinstance(current, list):
                return [
                    visit(child, (*parts, index))
                    for index, child in enumerate(cast(list[Any], current))
                ]
            if any(not isinstance(key, str) for key in current):
                raise CanonicalValidationError(path_of(parts), "JSON object keys must be strings")
            return {key: visit(child, (*parts, key)) for key, child in current.items()}
        finally:
            active.remove(id(cast(Any, current)))

    return visit(value, ())


def _number(value: int | float) -> str:
    if isinstance(value, int):
        return str(value)
    if value == 0.0:
        return "0"
    text = repr(value).lower()
    if 1e-6 <= abs(value) < 1e21:
        return (
            format(Decimal(text), "f").rstrip("0").rstrip(".")
            if "." in format(Decimal(text), "f")
            else format(Decimal(text), "f")
        )
    mantissa, exponent = text.split("e")
    mantissa = mantissa.removesuffix(".0")
    power = int(exponent)
    return mantissa + "e" + ("+" if power >= 0 else "-") + str(abs(power))


def _string(value: str) -> str:
    rendered = json.dumps(value, ensure_ascii=False)
    result: list[str] = []
    index = 0
    while index < len(rendered):
        code = ord(rendered[index])
        if (
            0xD800 <= code <= 0xDBFF
            and index + 1 < len(rendered)
            and 0xDC00 <= ord(rendered[index + 1]) <= 0xDFFF
        ):
            result.append(
                chr(0x10000 + (code - 0xD800) * 0x400 + ord(rendered[index + 1]) - 0xDC00)
            )
            index += 2
            continue
        result.append(f"\\u{code:04x}" if 0xD800 <= code <= 0xDFFF else rendered[index])
        index += 1
    return "".join(result)


def _render(value: Any, *, sorted_keys: bool = False) -> str:
    if value is None:
        return "null"
    if type(value) is bool:
        return "true" if value else "false"
    if type(value) in (int, float):
        return _number(value)
    if isinstance(value, str):
        return _string(value)
    if isinstance(value, list):
        return (
            "["
            + ",".join(_render(child, sorted_keys=sorted_keys) for child in cast(list[Any], value))
            + "]"
        )
    members = cast(dict[str, Any], value)
    indexes = sorted(
        (
            key
            for key in members
            if re.fullmatch(r"0|[1-9][0-9]*", key) and int(key) < 4_294_967_295
        ),
        key=int,
    )
    other = [key for key in members if key not in indexes]
    if sorted_keys:
        other.sort(key=lambda key: key.encode("utf-16-be", "surrogatepass"))
    return (
        "{"
        + ",".join(
            _string(key) + ":" + _render(members[key], sorted_keys=sorted_keys)
            for key in [*indexes, *other]
        )
        + "}"
    )


def canonical_stringify(value: Any) -> str:
    """Serialize `value` as canonical JSON text, in the same form on every language port."""
    return _render(canonical_json(value))


def tool_arguments_key(text: str) -> str:
    """Return a normalized key for tool-call argument JSON, so equal arguments written differently
    compare equal; text that is not JSON is returned unchanged.
    """
    try:
        value = canonical_json(json.loads(text, parse_int=float))
        return _render(value, sorted_keys=True)
    except (ValueError, TypeError, OverflowError):
        return text


def same_tool_arguments(left: str, right: str) -> bool:
    """Return True if two tool-call argument strings are identical or normalize to the same JSON."""
    return left == right or tool_arguments_key(left) == tool_arguments_key(right)


def declared_tool_argument_defaults(schema: Any) -> dict[str, Any] | None:
    """Collect the defaults a tool's JSON schema declares for optional properties, keyed by pointer
    path; returns None if there are none, the schema is too deep or the defaults exceed the size
    limits.
    """
    if schema is None:
        return None
    defaults: dict[str, Any] = {}
    size = 0

    def visit(value: Any, path: str, depth: int) -> bool:
        nonlocal size
        if depth > 32:
            return False
        if not isinstance(value, dict):
            return True
        value = cast(dict[str, Any], value)
        if "items" in value and not visit(value["items"], path + "/~2", depth + 1):
            return False
        properties = value.get("properties")
        if not isinstance(properties, dict):
            return True
        required = value.get("required", [])
        for name, child in cast(dict[str, Any], properties).items():
            if not isinstance(child, dict):
                continue
            child = cast(dict[str, Any], child)
            at = path + "/" + name.replace("~", "~0").replace("/", "~1")
            if name not in required and "default" in child:
                defaults[at] = child["default"]
                size += (
                    len(
                        (at + canonical_stringify(child["default"])).encode(
                            "utf-16-le", "surrogatepass"
                        )
                    )
                    // 2
                )
                if len(defaults) > 256 or size > 16384:
                    return False
            if not visit(child, at, depth + 1):
                return False
        return True

    try:
        valid = visit(canonical_json(schema), "", 0)
        return defaults if valid and defaults else None
    except (ValueError, TypeError, OverflowError):
        return None


def is_tool_argument_defaults(value: Any) -> TypeGuard[dict[str, Any]]:
    """Return True if `value` is a dict whose keys are all valid argument-default pointer paths."""
    return isinstance(value, dict) and all(
        isinstance(key, str) and re.fullmatch(r"(?:/(?:~2|(?:[^~/]|~[01])*))+", key)
        for key in cast(dict[Any, Any], value)
    )


def without_echoed_argument_defaults(
    echoed: str, recorded: str, defaults: dict[str, Any] | None
) -> str:
    """Remove from `echoed` the declared defaults that the `recorded` arguments did not contain, so
    arguments a provider echoed back with filled-in defaults match what was recorded; returns
    `echoed` unchanged if either side is not valid JSON.
    """
    if defaults is None or echoed == recorded:
        return echoed

    def visit(current: Any, prior: Any, path: str) -> Any:
        if isinstance(current, list):
            current = cast(list[Any], current)
            if not isinstance(prior, list):
                return current
            prior = cast(list[Any], prior)
            return (
                [
                    visit(child, prior[index], path + "/~2")
                    for index, child in enumerate(cast(list[Any], current))
                ]
                if len(current) == len(prior)
                else current
            )
        if not isinstance(current, dict) or not isinstance(prior, dict):
            return cast(Any, current)
        current, prior = cast(dict[str, Any], current), cast(dict[str, Any], prior)
        result: dict[str, Any] = {}
        for name, child in current.items():
            at = path + "/" + name.replace("~", "~0").replace("/", "~1")
            if name in prior:
                result[name] = visit(child, prior[name], at)
            elif at not in defaults or _render(child, sorted_keys=True) != _render(
                defaults[at], sorted_keys=True
            ):
                result[name] = child
        return result

    try:
        return canonical_stringify(
            visit(
                canonical_json(json.loads(echoed, parse_int=float)),
                canonical_json(json.loads(recorded, parse_int=float)),
                "",
            )
        )
    except (ValueError, TypeError, OverflowError):
        return echoed


def echoes_tool_call(item: Mapping[str, Any], signed: Mapping[str, Any], tools: Any) -> bool:
    """Return True if the client sent back the call the provider signed.

    A client that writes a call from its own tool schema fills in that schema's defaults, which
    changes nothing about the call: the signed arguments are what goes back.
    """
    if item["name"] != signed["name"]:
        return False
    echoed, recorded = item["arguments"], signed["arguments"]
    if same_tool_arguments(echoed, recorded):
        return True
    schema = next(
        (
            tool.get("parameters")
            for tool in cast(list[Mapping[str, Any]], tools or [])
            if tool["type"] == "function" and tool["name"] == item["name"]
        ),
        None,
    )
    defaults = declared_tool_argument_defaults(schema)
    return same_tool_arguments(
        without_echoed_argument_defaults(echoed, recorded, defaults), recorded
    )


def mark_candidate_local_refusal(error: Exception) -> Exception:
    """Flag `error` as a candidate local refusal and return it."""
    setattr(error, "_tokedex_candidate_local_refusal", True)
    return error


def is_candidate_local_refusal(error: Any) -> bool:
    """Return True if `error` was flagged by `mark_candidate_local_refusal`."""
    return (
        isinstance(error, Exception)
        and getattr(error, "_tokedex_candidate_local_refusal", False) is True
    )


def fidelity_report(
    issues: list[FidelityIssue] | None = None,
    policy: FidelityPolicy = "strict",
    degradations: list[FidelityDegradation] | None = None,
) -> dict[str, Any]:
    """Build a fidelity report from issues and degradations: the overall level is the worst issue
    level, or lossy if there are degradations.
    """
    issues, degradations = issues or [], degradations or []
    order = ["native", "lossless_transform", "lossy_transform", "unsupported"]
    fidelity = max((issue.fidelity for issue in issues), key=order.index, default="native")
    if degradations and fidelity != "unsupported":
        fidelity = "lossy_transform"
    return {"policy": policy, "fidelity": fidelity, "issues": issues, "degradations": degradations}


def merge_fidelity_reports(*reports: dict[str, Any]) -> dict[str, Any]:
    """Combine fidelity reports into one; the merged policy is best-effort if any report's is."""
    policy: FidelityPolicy = (
        "best_effort" if any(report["policy"] == "best_effort" for report in reports) else "strict"
    )
    return fidelity_report(
        [issue for report in reports for issue in report["issues"]],
        policy,
        [item for report in reports for item in report["degradations"]],
    )


def assert_supported(report: dict[str, Any]) -> None:
    """Raise `FidelityError` if a report contains any unsupported issue."""
    failures = [issue for issue in report["issues"] if issue.fidelity == "unsupported"]
    if failures:
        raise FidelityError(failures)


def fidelity_decision(
    profile: Mapping[str, Any], report: dict[str, Any], policy: FidelityPolicy | None = None
) -> FidelityDecision:
    """Build a `FidelityDecision` for a provider profile from a report; raises `FidelityError` if
    the report is unsupported.
    """
    if report["fidelity"] == "unsupported":
        raise FidelityError(report["issues"], "request")
    return FidelityDecision(
        policy=policy or report["policy"],
        provider_profile_id=profile["id"],
        fidelity=report["fidelity"],
        degradations=report["degradations"],
        **({"issues": report["issues"]} if report["issues"] else {}),
    )


def encoding_provider_request(encode: Callable[[], Any]) -> Any:
    """Run `encode` and return its result, re-raising a response-phase `FidelityError` as a
    request-phase one.
    """
    try:
        return encode()
    except FidelityError as error:
        if error.phase == "request":
            raise
        raise FidelityError(error.issues, "request") from error


def canonical_item_id_kind(kind: str) -> Literal["message", "reasoning", "call", "item"]:
    """Map an item type to the id kind used to mint its id: `message`, `reasoning`, `call` for types
    ending in `_call`, otherwise `item`.
    """
    if kind in {"message", "reasoning"}:
        return "message" if kind == "message" else "reasoning"
    return "call" if kind.endswith("_call") else "item"


class CanonicalIdGenerator:
    """Mints prefixed canonical ids for responses and their items."""

    def __init__(self, random_uuid: Callable[[], str] | None = None):
        self._random_uuid = random_uuid or (lambda: str(uuid.uuid4()))

    def next(self, kind: Literal["response", "message", "reasoning", "call", "item"]) -> str:
        """Return a new id for the given kind, made of the kind's prefix and a random hex string."""
        prefix = {
            "response": "resp",
            "message": "msg",
            "reasoning": "rs_tokedex",
            "call": "call",
            "item": "item",
        }[kind]
        return prefix + "_" + self._random_uuid().replace("-", "")


def create_canonical_id_generator(
    random_uuid: Callable[[], str] | None = None,
) -> CanonicalIdGenerator:
    """Create a `CanonicalIdGenerator`; `random_uuid` replaces the random source."""
    return CanonicalIdGenerator(random_uuid)


REQUEST_MAX_DEPTH: int = contract()["bounds"]["maxDepth"]
REQUEST_OBJECT_MAX_KEYS: int = contract()["bounds"]["objectMaxKeys"]
REQUEST_LIST_TOTAL_MAX_ITEMS: int = contract()["bounds"]["listTotalMaxItems"]
REQUEST_CONTROL_MAX_ITEMS: int = contract()["bounds"]["controlMaxItems"]
REQUEST_TOKEN_IDS_MAX_LENGTH: int = contract()["bounds"]["tokenIdsMaxLength"]

from tokedex.core._ir_fidelity import (  # noqa: E402
    analyze_function_input_schemas,
    analyze_reasoning_effort,
    apply_provider_degradations,
    evaluate_provider_constraints,
    evaluate_provider_degradations,
    lossless_transform,
    unsupported,
    validate_provider_degradations,
    validate_provider_profile,
)
from tokedex.core._ir_stream import (  # noqa: E402
    CanonicalStreamAccumulator,
    accumulate_canonical_stream,
    accumulate_model_invocation_stream,
)

__all__ = [
    "PromptCacheBreakpoint",
    "CanonicalResponse",
    "CanonicalResponseRequest",
    "CanonicalStreamEvent",
    "CanonicalResponseRequestSchema",
    "CanonicalResponseSchema",
    "CanonicalStreamEventSchema",
    "CanonicalInputSchema",
    "CanonicalUsageSchema",
    "InputItemSchema",
    "OutputItemSchema",
    "ProviderReplayStateSchema",
    "SensitiveReferenceSchema",
    "StateHandleSchema",
    "ModelInvocationResultSchema",
    "ModelStreamEventSchema",
    "JsonValueSchema",
    "JsonObjectSchema",
    "DialectSchema",
    "fidelity_decision_schema",
    "FidelityPolicy",
    "FidelityPhase",
    "Fidelity",
    "FidelityDegradation",
    "FidelityReasoningSettings",
    "FidelityReasoningChange",
    "ReasoningEffort",
    "FidelityIssue",
    "FidelityDecision",
    "FidelityError",
    "CanonicalValidationError",
    "RequestBoundsError",
    "SensitiveValueError",
    "InputItem",
    "OutputItem",
    "ProviderReplayState",
    "ProviderContinuationTarget",
    "ResponseCoordinate",
    "SensitiveReference",
    "SensitiveValueResolver",
    "InvocationSecretRegistry",
    "create_invocation_secret_registry",
    "is_sensitive_reference",
    "output_text",
    "refusal_text",
    "reasoning_text",
    "reasoning_summary_text",
    "function_calls",
    "request_dict",
    "is_candidate_model_stream_event",
    "ModelInvocationResult",
    "ModelStreamEvent",
    "ContinuationLookupReference",
    "ProviderContinuationLease",
    "ContinuationLeaseStore",
    "assert_canonical_response_request",
    "assert_canonical_response",
    "assert_canonical_stream_event",
    "assert_model_invocation_result",
    "assert_model_stream_event",
    "assert_input_item",
    "assert_output_item",
    "assert_canonical_input",
    "assert_canonical_request_bounds",
    "assert_json_structure_bounds",
    "canonical_json",
    "canonical_stringify",
    "tool_arguments_key",
    "same_tool_arguments",
    "fidelity_report",
    "merge_fidelity_reports",
    "assert_supported",
    "request_bounds_message",
    "REQUEST_MAX_DEPTH",
    "REQUEST_OBJECT_MAX_KEYS",
    "REQUEST_LIST_TOTAL_MAX_ITEMS",
    "REQUEST_CONTROL_MAX_ITEMS",
    "REQUEST_TOKEN_IDS_MAX_LENGTH",
    "CanonicalStreamAccumulator",
    "accumulate_canonical_stream",
    "accumulate_model_invocation_stream",
    "ProviderUsageAccumulator",
    "normalize_provider_usage",
    "fidelity_decision",
    "encoding_provider_request",
    "CanonicalIdGenerator",
    "create_canonical_id_generator",
    "canonical_item_id_kind",
    "assert_canonical_invocation_request",
    "assert_continuation_native_witness_lease",
    "clone_provider_continuation_lease",
    "continuable_terminal_response",
    "continuable_terminal_result",
    "continuation_history_references",
    "continuation_key_id",
    "continuation_lookup",
    "continuation_lookup_references",
    "create_in_memory_continuation_lease_store",
    "open_continuation_from_output_item",
    "open_continuation_from_response",
    "open_continuation_from_result",
    "parse_continuation_native_witness",
    "prune_continuation_native_witness",
    "assert_native_request_preservation",
    "assert_native_request_preservation_permit",
    "native_request_preservation",
    "native_request_preservation_capability",
    "provider_egress_context",
    "analyze_function_input_schemas",
    "analyze_reasoning_effort",
    "apply_provider_degradations",
    "evaluate_provider_constraints",
    "evaluate_provider_degradations",
    "lossless_transform",
    "unsupported",
    "validate_provider_degradations",
    "validate_provider_profile",
    "declared_tool_argument_defaults",
    "is_tool_argument_defaults",
    "without_echoed_argument_defaults",
    "mark_candidate_local_refusal",
    "is_candidate_local_refusal",
]
