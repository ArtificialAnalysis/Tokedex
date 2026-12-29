"""Typed Python request keywords and the boundary shared by both SDK clients."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from typing import Any, Literal, TypeAlias

from typing_extensions import TypedDict

from tokedex.core.chat import SleepFn
from tokedex.core.ir import (
    FidelityDecision,
    FidelityPolicy,
)
from tokedex.core.provider import CancelToken
from tokedex.core.run import OnStep
from tokedex.core.types import Message
from tokedex.engine.admission import FidelityAdmission
from tokedex.engine.provider_pin import Served, call_provider_order, call_provider_pin
from tokedex.engine.runtime import CallOptions
from tokedex.sdk._chat_options import (
    ChatReasoningInput as ChatReasoningInput,
)
from tokedex.sdk._chat_options import (
    ChatStreamInput as ChatStreamInput,
)
from tokedex.sdk._not_given import NOT_GIVEN


class CommonCallKeywordOptions(TypedDict, total=False):
    cancel: CancelToken | None
    timeout_ms: int | None
    fidelity: FidelityPolicy | None
    on_fidelity_decision: FidelityAdmission | None
    admit_fidelity: FidelityAdmission | None
    providers: Sequence[str] | None
    provider_order: Sequence[str] | None
    on_served: Callable[[Served], Any] | None
    on_response_projection_report: FidelityAdmission | None


# Core signatures name model instances, while ChatRequest also validates their
# mapping forms. Cast at the core boundary so that validation and ordering stay
# owned by the core rather than normalizing these inputs a second time here.
PromptInput: TypeAlias = str | Sequence[Message | Mapping[str, Any]]


class _HelperOptions(TypedDict, total=False):
    temperature: float | None
    max_output_tokens: int | None
    provider_options: dict[str, dict[str, Any]] | None
    extra: dict[str, dict[str, Any]] | None
    tags: Sequence[str] | None
    cancel: CancelToken | None
    request_id_override: str | None
    fidelity: FidelityPolicy | None
    admit_fidelity: Callable[[FidelityDecision], Any] | None


ClientDialectId = Literal[
    "openai.chat-completions", "openai.responses", "anthropic.messages", "google.generate-content"
]


class _AdditionalCallOptions(TypedDict, total=False):
    client_dialect_id: ClientDialectId
    timeout_ms: int | None
    on_fidelity_decision: FidelityAdmission | None
    # The providers allowed to serve every model call of a tool run, as a call's providers.
    providers: Sequence[str] | None
    # The providers every model call of a tool run tries first, as a call's provider_order.
    provider_order: Sequence[str] | None


class RunCoreOptions(_HelperOptions, total=False):
    max_steps: int
    on_step: OnStep | None
    output_schema_name: str | None
    output_schema_description: str | None
    top_p: float | None
    stop_sequences: Sequence[str] | None
    seed: int | None
    logprobs: bool | None
    top_logprobs: int | None
    parallel_tool_calls: bool | None


class RunKeywordOptions(RunCoreOptions, _AdditionalCallOptions, total=False):
    pass


class BufferedRunCoreOptions(RunCoreOptions, total=False):
    sleep: SleepFn | None


class BufferedRunKeywordOptions(BufferedRunCoreOptions, _AdditionalCallOptions, total=False):
    pass


def helper_keywords(option_type: type, arguments: Mapping[str, Any]) -> dict[str, Any]:
    """Collect only supplied helper keywords declared by the public signature."""
    return {
        key: arguments[key]
        for key in option_type.__annotations__
        if arguments[key] is not NOT_GIVEN
    }


def split_call_options(keywords: dict[str, Any]) -> CallOptions | None:
    """Separate execution controls from native wire fields without changing either."""
    controls = {
        key: keywords.pop(key)
        for key in CommonCallKeywordOptions.__annotations__
        if key in keywords
    }
    removed = {"options", "call_options"}.intersection(keywords)
    if removed:
        raise TypeError("pass call controls directly as keywords, not an options bag")
    if controls.get("providers") is not None:
        # Refused here when malformed, before anything is sent.
        controls["providers"] = call_provider_pin(controls["providers"], None)
    if controls.get("provider_order") is not None:
        controls["provider_order"] = call_provider_order(controls["provider_order"], None)
    return CallOptions(**controls) if controls else None
