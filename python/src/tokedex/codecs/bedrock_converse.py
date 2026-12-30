"""Amazon Bedrock's Converse API (``POST /model/{modelId}/converse`` and
``/converse-stream``) as a provider dialect.

The TypeScript codec (``@tokedex/codecs/bedrock-converse``) is the reference;
this port follows its rules:

- Converse is one request shape for every Bedrock model: ``system`` beside
  alternating ``user`` and ``assistant`` messages of typed content blocks. The
  model id rides the path, so the body has none.
- v1 carries text, inline images, function tools and reasoning. Best effort
  drops a prompt-cache hint or breakpoint, an Anthropic beta, request metadata
  and a context-management edit, and moves a later instruction into the user
  turn beside it; each is reported. The rest is refused under every fidelity
  policy.
- Reasoning comes back as ``reasoningContent`` blocks, signed text or opaque
  redacted bytes, and replays unmodified through ``bedrock.reasoning`` and
  ``bedrock.redacted_reasoning``. AWS binds a signature to the messages before
  it, so assistant turns are merged only when neither carries signed reasoning.
- A named tool choice and a tool result's ``status`` are per-model reviewed wire
  facts (``ConverseWire``); without them a request that needs either is refused.
"""

from __future__ import annotations

import json
import math
import re
import time
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from tokedex.codecs.conversation_details import (
    analyzed_conversation,
    conversation_detail_rule,
    conversation_places,
)
from tokedex.codecs.request_fields import asks_for, unsent_field_issues
from tokedex.codecs.request_issues import (
    MESSAGE_NAME_FEATURE,
    STRICT_TOOL_FEATURE,
    UNKNOWN_FIELD_FEATURE,
    UNKNOWN_FIELDS,
    holds_call_metadata,
    image_detail_paths,
    implied_request_notes,
    item_status_issues,
    located_items,
    message_name_issues,
    names_caller,
    original_image_detail_issues,
    raw_setting_issues,
    strict_tool_issues,
    strict_tool_rule,
    unknown_field_issues,
    unknown_field_rule,
)
from tokedex.codecs.responses_cache import foreign_breakpoints
from tokedex.codecs.shared.unknown_event import carries_content
from tokedex.codecs.shared.unknown_members import CONVERSE_PLACES, UnknownMembers
from tokedex.core._internal.json import is_array, is_object
from tokedex.core._ir_usage import normalize_provider_usage
from tokedex.core.ir import (
    CanonicalResponse,
    FidelityError,
    FidelityIssue,
    FidelityPolicy,
    ModelInvocationResult,
    ModelStreamEvent,
    apply_provider_degradations,
    create_canonical_id_generator,
    fidelity_decision,
    fidelity_report,
    merge_fidelity_reports,
)

Json = dict[str, Any]

CONVERSE = "bedrock.converse"
PROVIDER = "amazon-bedrock"
PROMPT_CACHE_HINT_OMITTED = "provider.degradation.bedrock.prompt_cache_hint_omitted"
PROMPT_CACHE_FEATURE = "prompt_cache.transport_hint"
PUBLIC_BETA_OMITTED = "provider.degradation.bedrock.public_beta_omitted"
PUBLIC_BETA_FEATURE = "request.anthropic_beta"
CACHE_CONTROL_OMITTED = "provider.degradation.bedrock.cache_control_omitted"
CACHE_CONTROL_FEATURE = "prompt_cache.breakpoint"
REQUEST_METADATA_OMITTED = "provider.degradation.bedrock.request_metadata_omitted"
REQUEST_METADATA_FEATURE = "request.metadata"
CONTEXT_MANAGEMENT_NOOP = "provider.degradation.bedrock.context_management_noop"
CONTEXT_MANAGEMENT_FEATURE = "request.context_management"
IMAGE_DETAIL_OMITTED = "provider.degradation.bedrock.image_detail_omitted"
IMAGE_DETAIL_FEATURE = "image.detail"
IMAGE_DETAIL_REASON = "Converse has no image detail level, so the provider chooses the resolution."
MESSAGE_NAME_OMITTED = "provider.degradation.bedrock.message_name_omitted"
INSTRUCTION_HOISTED = "provider.degradation.bedrock.non_leading_instruction_hoisted"
INSTRUCTION_HOIST_FEATURE = "responses.non_leading_instruction"
PROFILE: Json = {
    "id": "amazon-bedrock-converse-default",
    "provider": PROVIDER,
    "dialect": CONVERSE,
    "capabilities": {
        "text": "native",
        "multimodal": "native",
        "reasoning": "lossless_transform",
        "function_tools": "native",
        "structured_output": "unsupported",
        "streaming": "native",
    },
    "usage": {
        "inputTokens": "cache_exclusive",
        "outputTokens": "infer_from_total",
        "streaming": "cumulative",
    },
    "functionInputSchema": {
        "presence": "optional",
        "nullability": "non_null",
        "topLevel": "object",
    },
    "degradations": [
        {
            "code": PROMPT_CACHE_HINT_OMITTED,
            "when": {"all": [PROMPT_CACHE_FEATURE]},
            "path": "$.promptCache",
            "feature": "prompt cache transport hint",
            "action": "omit",
            "semantic": "advisory",
            "source": PROMPT_CACHE_FEATURE,
            "target": "provider_default",
            "reason": (
                "Converse takes no prompt-cache hint, so the hint is dropped and the request "
                "is sent without it."
            ),
        },
        {
            "code": PUBLIC_BETA_OMITTED,
            "when": {"all": [PUBLIC_BETA_FEATURE]},
            "path": "$.providerOptions.anthropic.betas",
            "feature": "Anthropic beta header",
            "action": "omit",
            "semantic": "advisory",
            "source": PUBLIC_BETA_FEATURE,
            "target": "provider_default",
            "reason": (
                "Converse has no carrier for any anthropic-beta value, so every requested "
                "value is dropped."
            ),
        },
        {
            "code": CACHE_CONTROL_OMITTED,
            "when": {"all": [CACHE_CONTROL_FEATURE]},
            "path": "$.promptCacheBreakpoint",
            "feature": "prompt-cache breakpoint",
            "action": "omit",
            "semantic": "advisory",
            "source": CACHE_CONTROL_FEATURE,
            "target": "provider_default",
            "reason": (
                "Converse has no carrier for a caller-placed prompt-cache breakpoint, so every "
                "breakpoint is dropped and the provider caches as it would without one."
            ),
        },
        {
            "code": IMAGE_DETAIL_OMITTED,
            "when": {"all": [IMAGE_DETAIL_FEATURE]},
            "path": "$.input",
            "feature": "image detail",
            "action": "omit",
            "semantic": "operational",
            "source": IMAGE_DETAIL_FEATURE,
            "target": "provider_default",
            "reason": IMAGE_DETAIL_REASON,
        },
        {
            "code": MESSAGE_NAME_OMITTED,
            "when": {"all": [MESSAGE_NAME_FEATURE]},
            "path": "$.input",
            "feature": "message name",
            "action": "omit",
            "semantic": "operational",
            "source": MESSAGE_NAME_FEATURE,
            "target": "provider_default",
            "reason": "Converse takes no name on a message, so the message is sent without it.",
        },
        strict_tool_rule(CONVERSE),
        unknown_field_rule(CONVERSE),
        conversation_detail_rule(
            "provider.degradation.bedrock.conversation_detail_omitted", "Converse"
        ),
        {
            "code": REQUEST_METADATA_OMITTED,
            "when": {"all": [REQUEST_METADATA_FEATURE]},
            "path": "$.metadata",
            "feature": "request metadata",
            "action": "omit",
            "semantic": "advisory",
            "source": REQUEST_METADATA_FEATURE,
            "target": "provider_default",
            "reason": (
                "Converse request metadata is not carried, so the label is dropped rather "
                "than forwarded."
            ),
        },
        {
            "code": CONTEXT_MANAGEMENT_NOOP,
            "when": {"all": [CONTEXT_MANAGEMENT_FEATURE]},
            "path": "$.contextManagement",
            "feature": "context management edits",
            "action": "omit",
            "semantic": "operational",
            "source": CONTEXT_MANAGEMENT_FEATURE,
            "target": "provider_default",
            "reason": (
                "Cross-dialect history carries no Anthropic thinking blocks, so a clear-thinking "
                "edit has nothing to clear."
            ),
        },
        {
            "code": INSTRUCTION_HOISTED,
            "when": {"all": [INSTRUCTION_HOIST_FEATURE]},
            "path": "$.input",
            "feature": "non-leading system or developer instruction",
            "action": "approximate",
            "semantic": "operational",
            "source": INSTRUCTION_HOIST_FEATURE,
            "target": "bedrock.user_turn",
            "reason": (
                "Converse takes system content before the conversation only, so a later "
                "instruction is sent as text in the adjacent user turn."
            ),
        },
    ],
}
# What best effort drops or rewrites; ``analysis`` refuses each under strict.
_DEGRADED = frozenset(rule["code"] for rule in PROFILE["degradations"])


@dataclass(frozen=True)
class ConverseWire:
    """Reviewed per-model Converse facts; each is off unless a deployment's wire record says so."""

    named_tool_choice: bool = False
    """The model takes ``toolChoice: {tool: {name}}``."""
    tool_result_status: bool = False
    """The model takes a tool result's ``status``, so an error result can say so."""


# ── Request ─────────────────────────────────────────────────────────────

# Canonical request fields Converse has no carrier for. Each is refused when
# set, except for the values that ask for nothing.
_UNCARRIED = (
    "background",
    "conversation",
    "previousResponseId",
    "prompt",
    "store",
    "truncation",
    "serviceTier",
    "modalities",
    "audio",
    "bestOf",
    "echo",
    "suffix",
    "maxToolCalls",
    "logitBias",
    "user",
    "seed",
    "frequencyPenalty",
    "presencePenalty",
    "topK",
    "logprobs",
)
# Fields the encoder reads, or that ask the router for nothing.
_HANDLED = frozenset(
    {
        "model",
        "input",
        "instructions",
        "stream",
        "streamOptions",
        "tools",
        "toolChoice",
        "parallelToolCalls",
        "temperature",
        "topP",
        "maxOutputTokens",
        "text",
        "reasoning",
        "promptCache",
        "metadata",
        "contextManagement",
        "include",
        "candidateCount",
        "stop",
        "providerOptions",
        "fidelity",
        "extensions",
    }
)
_REASONS = {
    "seed": "Converse has no seed.",
    "frequencyPenalty": "Converse has no frequency penalty.",
    "presencePenalty": "Converse has no presence penalty.",
    "topK": "Converse has no portable top-k; it is a model-specific field.",
    "logprobs": "Converse returns no token logprobs.",
    "logitBias": "Converse has no logit bias.",
    "serviceTier": "Converse service tiers are not carried in v1.",
}
_CACHE_REASON = "Converse prompt caching (cachePoint) is not carried in v1."
_IMAGE_FORMATS = {
    "image/png": "png",
    "image/jpeg": "jpeg",
    "image/gif": "gif",
    "image/webp": "webp",
}


class _Issues:
    def __init__(self) -> None:
        self.list: list[Json] = []

    def add(self, path: str, feature: str, reason: str, code: str | None = None) -> None:
        self.list.append(
            {
                **({"code": code} if code is not None else {}),
                "path": path,
                "feature": feature,
                "fidelity": "unsupported",
                "reason": reason,
            }
        )

    def extend(self, issues: Sequence[FidelityIssue]) -> None:
        self.list.extend(issue.model_dump(by_alias=True, exclude_none=True) for issue in issues)


@dataclass
class _Message:
    role: str
    content: list[Json]
    # The canonical assistant message id its assistant blocks came from.
    turn: str | None
    # The turn carries signed or redacted reasoning.
    signed: bool


def _text_of(parts: Sequence[Json]) -> str:
    return "".join(part["text"] for part in parts)


def _image(part: Json, path: str, issues: _Issues) -> Json | None:
    source = part["source"]
    if source["type"] != "base64":
        issues.add(
            f"{path}.source",
            f"{source['type']} image source",
            "Converse takes inline image bytes only in v1.",
        )
        return None
    image_format = _IMAGE_FORMATS.get(source["mediaType"])
    if image_format is None:
        issues.add(
            f"{path}.source.mediaType",
            f"{source['mediaType']} image",
            "Converse takes png, jpeg, gif and webp images.",
        )
        return None
    return {"image": {"format": image_format, "source": {"bytes": source["data"]}}}


def _user_blocks(content: Any, path: str, issues: _Issues, images: bool = True) -> list[Json]:
    if isinstance(content, str):
        return [{"text": content}]
    blocks: list[Json] = []
    for index, part in enumerate(content):
        at = f"{path}[{index}]"
        if part["type"] == "input_text":
            blocks.append({"text": part["text"]})
            continue
        if part["type"] == "input_image" and images:
            block = _image(part, at, issues)
            if block is not None:
                blocks.append(block)
            continue
        issues.add(
            at,
            f"{part['type']} content",
            "Converse v1 takes text and inline images."
            if images
            else "Converse takes text only here.",
        )
    return blocks


def _first_state(item: Json) -> Json | None:
    states = item.get("providerState")
    return states[0] if states else None


def _reasoning_block(item: Json, path: str, issues: _Issues) -> Json | None:
    """Only Bedrock's own signed or redacted reasoning has a Converse form."""
    state = _first_state(item)
    if item.get("encryptedContent") is not None:
        issues.add(
            f"{path}.encryptedContent",
            "encrypted reasoning",
            "Converse cannot read another provider's encrypted reasoning.",
        )
    if item.get("summary"):
        issues.add(
            f"{path}.summary", "reasoning summary", "Converse has no reasoning summary carrier."
        )
    content: list[Json] = item.get("content") or []
    if any("providerState" in part for part in content):
        issues.add(
            f"{path}.content",
            "content-level reasoning state",
            "Converse reasoning state is per block.",
        )
    if state is not None and state["type"] == "bedrock.reasoning":
        return {
            "reasoningContent": {
                "reasoningText": {"text": _text_of(content), "signature": state["signature"]}
            }
        }
    if state is not None and state["type"] == "bedrock.redacted_reasoning":
        if content:
            issues.add(
                f"{path}.content",
                "redacted reasoning with visible text",
                "Redacted reasoning carries opaque bytes only.",
            )
        return {"reasoningContent": {"redactedContent": state["data"]}}
    issues.add(
        path if state is None else f"{path}.providerState",
        "unsigned reasoning replay" if state is None else f"{state['type']} reasoning state",
        "Converse replays only reasoning it signed; unsigned reasoning text has no Converse form."
        if state is None
        else "Converse cannot replay another provider's signed reasoning.",
        "provider.fidelity.bedrock.foreign_reasoning_replay",
    )
    return None


def _tool_result(item: Json, path: str, issues: _Issues, wire: ConverseWire) -> Json:
    for field, uncarried in (
        ("namespace", item.get("namespace") is not None),
        ("caller", names_caller(item)),
    ):
        if uncarried:
            issues.add(
                f"{path}.{field}",
                f"tool result {field}",
                "Converse tool results carry an id, content and status only.",
            )
    is_error = item.get("isError") is True
    if is_error and not wire.tool_result_status:
        issues.add(
            f"{path}.isError",
            "tool result error status",
            "This model's reviewed Converse wire record does not take a tool result status, "
            "so the error flag cannot be sent; it is refused rather than dropped.",
        )
    output = item["output"]
    # Tool-result images are model-gated on Converse; v1 sends text only.
    content = (
        [{"text": output}]
        if isinstance(output, str)
        else _user_blocks(output, f"{path}.output", issues, images=False)
    )
    return {
        "toolResult": {
            "toolUseId": item["callId"],
            "content": content,
            **({"status": "error"} if is_error else {}),
        }
    }


def _tool_use(item: Json, path: str, issues: _Issues) -> Json | None:
    if holds_call_metadata(item) or item.get("providerState") is not None:
        issues.add(
            path,
            "function call metadata or replay state",
            "Converse tool calls carry an id, name and input only.",
        )
    arguments = item["arguments"]
    try:
        value: Any = {} if arguments == "" else json.loads(arguments)
    except ValueError:
        value = None
    if not is_object(value):
        issues.add(
            f"{path}.arguments",
            "tool call arguments that are not a JSON object",
            "Converse tool input is a JSON object.",
        )
        return None
    return {"toolUse": {"toolUseId": item["callId"], "name": item["name"], "input": value}}


def _has_signed(item: Json) -> bool:
    state = _first_state(item) if item["type"] == "reasoning" else None
    return state is not None and state["type"] in {
        "bedrock.reasoning",
        "bedrock.redacted_reasoning",
    }


def _foreign_extensions(node: Json) -> bool:
    # The shared rule names each field that only the Responses API or no API takes.
    return bool((node.get("extensions") or Json()).keys() - {"openai.responses", UNKNOWN_FIELDS})


def _build(
    request: Json, wire: ConverseWire, issues: _Issues, *, flat_chat: bool = False
) -> tuple[Json, set[str]]:
    features: set[str] = set()
    for key, value in request.items():
        if value is None:
            continue
        if key in _UNCARRIED:
            if asks_for(request, key):
                issues.add(
                    f"$.{key}", key, _REASONS.get(key, f"Converse has no carrier for {key}.")
                )
        elif key not in _HANDLED:
            issues.add(f"$.{key}", key, f"Converse has no carrier for {key}.")
    issues.extend(list(unsent_field_issues(request, CONVERSE)))
    if _foreign_extensions(request):
        issues.add(
            "$.extensions", "request extensions", "Converse has no carrier for wire extensions."
        )
    issues.extend(raw_setting_issues(request, CONVERSE))
    if unknown := unknown_field_issues(request, CONVERSE):
        features.add(UNKNOWN_FIELD_FEATURE)
        issues.extend(unknown)
    issues.extend(item_status_issues(located_items(request), CONVERSE, "bedrock"))
    provider_options: Json = request.get("providerOptions") or {}
    anthropic: Json = provider_options.get("anthropic") or {}
    for key, options in provider_options.items():
        # Anthropic betas alone are dropped, below.
        if not options or (key == "anthropic" and not anthropic.keys() - {"betas"}):
            continue
        issues.add(
            f"$.providerOptions.{key}",
            f"{key} provider options",
            "Converse v1 takes no native provider options.",
        )
    stream_options: Json = request.get("streamOptions") or {}
    if stream_options.get("includeUsage") is False:
        issues.add(
            "$.streamOptions.includeUsage",
            "usage left out of the stream",
            "Converse always ends a stream with its usage.",
        )
    if stream_options.get("includeObfuscation") is True:
        issues.add(
            "$.streamOptions.includeObfuscation",
            "stream obfuscation",
            "Converse has no stream obfuscation.",
        )
    if asks_for(request, "candidateCount"):
        issues.add("$.candidateCount", "several candidates", "Converse returns one candidate.")
    if request.get("parallelToolCalls") is False:
        issues.add(
            "$.parallelToolCalls",
            "serial tool calls",
            "Converse has no control over parallel tool calls.",
        )
    if request.get("promptCache") is not None:
        features.add(PROMPT_CACHE_FEATURE)
        issues.add("$.promptCache", "promptCache", _CACHE_REASON, PROMPT_CACHE_HINT_OMITTED)
    if anthropic.get("betas"):
        features.add(PUBLIC_BETA_FEATURE)
        issues.add(
            "$.providerOptions.anthropic.betas",
            "Anthropic beta header",
            "Converse has no carrier for an anthropic-beta value.",
            PUBLIC_BETA_OMITTED,
        )
    if foreign_breakpoints(request):
        features.add(CACHE_CONTROL_FEATURE)
        issues.add(
            "$.promptCacheBreakpoint",
            "prompt-cache breakpoint",
            "Converse has no carrier for a caller-placed prompt-cache breakpoint.",
            CACHE_CONTROL_OMITTED,
        )
    issues.extend(original_image_detail_issues(request, CONVERSE, PROVIDER))
    if detailed := image_detail_paths(request):
        features.add(IMAGE_DETAIL_FEATURE)
        issues.extend(
            [
                FidelityIssue(
                    code=IMAGE_DETAIL_OMITTED,
                    path="$.input",
                    related_paths=detailed,
                    feature="image detail",
                    reason=IMAGE_DETAIL_REASON,
                )
            ]
        )
    if names := message_name_issues(request, CONVERSE):
        features.add(MESSAGE_NAME_FEATURE)
        issues.extend(names)
    if request.get("metadata") is not None:
        features.add(REQUEST_METADATA_FEATURE)
        issues.add(
            "$.metadata",
            "metadata",
            "Converse request metadata is not carried in v1.",
            REQUEST_METADATA_OMITTED,
        )
    if asks_for(request, "contextManagement"):
        features.add(CONTEXT_MANAGEMENT_FEATURE)
        issues.add(
            "$.contextManagement",
            "contextManagement",
            "Converse has no context-management edits.",
            CONTEXT_MANAGEMENT_NOOP,
        )
    if request.get("reasoning") is not None:
        issues.add(
            "$.reasoning",
            "reasoning control",
            "Converse has no portable reasoning control; each model takes its own fields.",
            "provider.fidelity.bedrock.reasoning_control",
        )
    include: list[str] = request.get("include") or []
    if any(entry != "reasoning.encrypted_content" for entry in include):
        issues.add("$.include", "response include", "Converse returns no optional response parts.")
    issues.extend(implied_request_notes(request, CONVERSE))
    text: Json = request.get("text") or {}
    text_format = text.get("format")
    if text_format is not None and text_format.get("type") != "text":
        issues.add(
            "$.text.format", "structured output", "Converse structured output is not carried in v1."
        )
    if text.get("verbosity") is not None:
        issues.add("$.text.verbosity", "text verbosity", "Converse has no verbosity control.")

    system: list[Json] = []
    messages: list[_Message] = []
    conversation_started = False
    tool_history = False
    # Instructions met inside the conversation. Each becomes text in the user turn beside
    # it: the next one, after its tool results, or the one an assistant turn is about to
    # follow.
    later_instructions: list[Json] = []
    hoisted = False

    def place_instructions(at: str) -> None:
        placed = list(later_instructions)
        later_instructions.clear()
        for block in placed:
            push("user", block, at)

    def push(
        role: str, block: Json, at: str, turn: str | None = None, signed: bool = False
    ) -> None:
        if role == "assistant" and messages and messages[-1].role == "user":
            place_instructions(at)
        last = messages[-1] if messages else None
        if last is not None and last.role == role:
            # A signed turn keeps its boundaries: two assistant turns are merged
            # only when neither carries signed reasoning.
            if role == "assistant" and last.turn != turn and (last.signed or signed):
                issues.add(
                    at,
                    "adjacent assistant turns with signed reasoning",
                    "Converse needs alternating roles, and merging these turns would change "
                    "the history a reasoning signature is bound to.",
                    "provider.fidelity.bedrock.signed_turn_boundary",
                )
            last.content.append(block)
            last.signed = last.signed or signed
            return
        messages.append(_Message(role, [block], turn, signed))

    def system_text(content: Any, at: str) -> None:
        nonlocal hoisted
        blocks = _user_blocks(content, f"{at}.content", issues, images=False)
        if not conversation_started:
            system.extend(blocks)
            return
        hoisted = True
        later_instructions.extend(block for block in blocks if block["text"].strip())

    instructions = request.get("instructions")
    if isinstance(instructions, str):
        system.append({"text": instructions})
    history = list(located_items(request))
    if isinstance(request["input"], str):
        asked = {"type": "message", "role": "user", "content": request["input"]}
        history.append((asked, "$.input"))
    for item, at in history:
        kind = item["type"]
        if kind == "message":
            role = item["role"]
            if role in ("system", "developer"):
                system_text(item["content"], at)
                continue
            conversation_started = True
            if role == "user":
                place_instructions(at)
                for block in _user_blocks(item["content"], f"{at}.content", issues):
                    push("user", block, at)
                continue
            turn = item.get("assistantMessageId") if role == "assistant" else None
            content = item["content"]
            parts: list[Json] = (
                [{"type": "output_text", "text": content, "annotations": []}]
                if isinstance(content, str)
                else content
            )
            for part_index, part in enumerate(parts):
                if part["type"] == "output_text" and part.get("providerState") is not None:
                    states = part["providerState"]
                    issues.add(
                        f"{at}.content[{part_index}].providerState",
                        f"{states[0]['type'] if states else 'unknown'} text replay state",
                        "Converse text blocks carry no replay state, and another provider's "
                        "cannot be dropped silently.",
                        "provider.fidelity.bedrock.foreign_reasoning_replay",
                    )
                elif (
                    part["type"] == "output_text"
                    and not part.get("annotations")
                    and part.get("logprobs") is None
                ):
                    # Converse refuses blank text, which an agent sends beside a tool call.
                    if part["text"].strip():
                        push("assistant", {"text": part["text"]}, at, turn)
                else:
                    issues.add(
                        f"{at}.content[{part_index}]",
                        f"assistant {part['type']} content",
                        "Converse replays assistant text without annotations.",
                    )
            continue
        conversation_started = True
        if kind == "reasoning":
            block = _reasoning_block(item, at, issues)
            if block is not None:
                push("assistant", block, at, item.get("assistantMessageId"), _has_signed(item))
            continue
        if kind == "function_call":
            tool_history = True
            block = _tool_use(item, at, issues)
            if block is not None:
                push("assistant", block, at, item.get("assistantMessageId"))
            continue
        if kind == "function_call_output":
            tool_history = True
            push("user", _tool_result(item, at, issues, wire), at)
            continue
        issues.add(
            at,
            f"{kind} item",
            "Converse v1 carries messages, reasoning, function calls and their results.",
        )
    # A trailing assistant turn is a prefill, which a user turn would end, so an
    # instruction after it goes with the system text.
    if messages and messages[-1].role == "user":
        place_instructions("$.input")
    system.extend(later_instructions)
    if hoisted:
        features.add(INSTRUCTION_HOIST_FEATURE)
        issues.add(
            "$.input",
            "non-leading system or developer instruction",
            "Converse takes system content before the conversation only, so a later "
            "instruction is sent as text in the adjacent user turn.",
            INSTRUCTION_HOISTED,
        )

    body: Json = {
        "messages": [{"role": message.role, "content": message.content} for message in messages],
        **({"system": system} if system else {}),
    }
    inference: Json = {}
    maximum = request.get("maxOutputTokens")
    if maximum is not None:
        if isinstance(maximum, bool) or not _is_integer(maximum) or maximum < 1:
            issues.add(
                "$.maxOutputTokens",
                "output token limit",
                "Converse takes a positive integer maxTokens.",
            )
        inference["maxTokens"] = maximum
    if request.get("temperature") is not None:
        inference["temperature"] = request["temperature"]
    if request.get("topP") is not None:
        inference["topP"] = request["topP"]
    stop = request.get("stop")
    if stop is not None:
        sequences = [stop] if isinstance(stop, str) else stop
        if sequences:
            inference["stopSequences"] = sequences
    if inference:
        body["inferenceConfig"] = inference

    tools: list[Json] = request.get("tools") or []
    functions: list[Json] = []
    for index, tool in enumerate(tools):
        at = f"$.tools[{index}]"
        if tool["type"] != "function":
            issues.add(at, f"{tool['type']} tool", "Converse v1 takes function tools only.")
            continue
        if _foreign_extensions(tool):
            issues.add(
                f"{at}.extensions",
                "tool extensions",
                "Converse has no carrier for wire extensions.",
            )
        # Converse's ToolInputSchema is a JSON schema whose top level is an object.
        # An omitted schema gets the empty object schema; an explicit null is a
        # schema Converse has no form for.
        parameters = tool.get("parameters", _OMITTED)
        if parameters is None:
            issues.add(
                f"{at}.parameters",
                "null tool input schema",
                "Converse tool input schemas are JSON objects; omit the schema instead of "
                "sending null.",
                "provider.tool_schema.input_schema_non_null_required",
            )
        elif parameters is not _OMITTED and parameters.get("type") != "object":
            issues.add(
                f"{at}.parameters",
                "tool input schema that is not an object schema",
                'Converse tool input schemas must have a top-level "type": "object".',
            )
        schema: Json = parameters if is_object(parameters) else {"type": "object", "properties": {}}
        functions.append(
            {
                "toolSpec": {
                    "name": tool["name"],
                    **(
                        {"description": tool["description"]}
                        if tool.get("description") is not None
                        else {}
                    ),
                    "inputSchema": {"json": schema},
                }
            }
        )
    if strict := strict_tool_issues(request, CONVERSE, flat_chat=flat_chat):
        if not flat_chat:
            features.add(STRICT_TOOL_FEATURE)
        issues.extend(strict)
    choice = request.get("toolChoice")
    if choice == "none":
        features.add("tool_choice.none")
        issues.add(
            "$.toolChoice",
            "tool choice none",
            'Converse has no tool choice "none", and omitting the tools would change what the '
            "model may do; it is refused under every policy.",
            "provider.fidelity.bedrock.tool_choice_none",
        )
    if functions or tools:
        tool_choice: Json | None = None
        if choice is None or choice == "auto":
            features.add("tool_choice.auto")
        elif choice == "required":
            features.add("tool_choice.required")
            tool_choice = {"any": {}}
        elif is_object(choice) and choice.get("type") == "function":
            features.add("tool_choice.named")
            if not wire.named_tool_choice:
                issues.add(
                    "$.toolChoice",
                    "named tool choice",
                    "This model's reviewed Converse wire record does not take a named tool choice.",
                    "provider.fidelity.bedrock.named_tool_choice",
                )
            tool_choice = {"tool": {"name": choice["name"]}}
        elif choice != "none":
            issues.add(
                "$.toolChoice",
                "tool choice",
                "Converse takes auto, any (required) or a named function tool.",
            )
        body["toolConfig"] = {
            "tools": functions,
            **({"toolChoice": tool_choice} if tool_choice is not None else {}),
        }
    else:
        if choice is not None and choice not in ("auto", "none"):
            issues.add(
                "$.toolChoice", "tool choice without tools", "There are no tools to choose from."
            )
        if tool_history:
            issues.add(
                "$.tools",
                "tool history without tools",
                "Converse requires the tool definitions whenever the history holds tool calls "
                "or results.",
            )
    return body, features


_OMITTED: Any = object()


def _is_integer(value: Any) -> bool:
    return isinstance(value, int) or (
        isinstance(value, float) and math.isfinite(value) and value.is_integer()
    )


def analyze(
    request: Json,
    wire: ConverseWire | None = None,
    profile: Json | None = None,
    *,
    flat_chat: bool = False,
) -> tuple[list[Json], set[str]]:
    """Every refusal Converse's carriers imply, as fidelity issue dicts, and the features."""
    issues = _Issues()
    _, features = _build(request, wire or ConverseWire(), issues, flat_chat=flat_chat)
    profile_id = (profile or PROFILE)["id"]
    return [{**issue, "providerProfileId": profile_id} for issue in issues.list], features


def analysis(
    request: Json,
    policy: FidelityPolicy,
    wire: ConverseWire | None = None,
    *,
    flat_chat: bool = False,
) -> Json:
    """The engine's analysis shape: the issues, and the decision when the request is admissible."""
    request, left_out = analyzed_conversation(
        request, PROFILE, policy, conversation_places(CONVERSE, PROVIDER)
    )
    found, features = analyze(request, wire, flat_chat=flat_chat)
    issues = [FidelityIssue.model_validate(issue) for issue in found]
    report = apply_provider_degradations(PROFILE, features, issues, policy)
    report = merge_fidelity_reports(fidelity_report([], policy, left_out), report)
    return {
        "issues": [
            issue.model_dump(by_alias=True, exclude_unset=True) for issue in report["issues"]
        ],
        "decision": fidelity_decision(PROFILE, report, policy).model_dump(
            by_alias=True, exclude_unset=True
        )
        if report["fidelity"] != "unsupported"
        else None,
    }


def encode(request: Json, wire: ConverseWire | None = None, *, flat_chat: bool = False) -> Json:
    """The Converse body for a request; the model id and stream choice ride the path.

    What best effort drops is never sent: ``analysis`` refuses it or reports it dropped.
    """
    issues = _Issues()
    body, _ = _build(request, wire or ConverseWire(), issues, flat_chat=flat_chat)
    refused = [
        issue
        for issue in issues.list
        if issue["fidelity"] == "unsupported" and issue.get("code") not in _DEGRADED
    ]
    if refused:
        raise FidelityError([FidelityIssue.model_validate(issue) for issue in refused], "request")
    return body


# ── Response ────────────────────────────────────────────────────────────

_STOP_REASONS = {
    "end_turn": "stop",
    "stop_sequence": "stop",
    "tool_use": "tool_calls",
    "max_tokens": "length",
    "model_context_window_exceeded": "length",
    "guardrail_intervened": "content_filter",
    "content_filtered": "content_filter",
}
# Converse's own report that what the model wrote is not a valid response.
_MALFORMED = frozenset({"malformed_model_output", "malformed_tool_use"})


def _object(value: Any, path: str) -> Json:
    if not is_object(value):
        raise ValueError(f"{path}: expected object")
    return value


def _string(value: Any, path: str) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{path}: expected string")
    return value


def _number(value: Any) -> float | int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return value if math.isfinite(value) else None


def _termination(native: Any, path: str) -> Json:
    reason = _string(native, path)
    if reason in _MALFORMED:
        raise ValueError(f"{path}: Converse reported {reason}")
    return {"reason": _STOP_REASONS.get(reason, "unknown"), "nativeReason": reason}


def _status(termination: Json) -> str:
    reason = termination["reason"]
    if reason in ("error", "cancelled"):
        return "failed"
    if reason in ("length", "content_filter"):
        return "incomplete"
    return "completed"


def _count(raw: Any, path: str, required: bool) -> int | None:
    if raw is None:
        if required:
            raise ValueError(f"{path}: expected a token count")
        return None
    value = _number(raw)
    if value is None or not _is_integer(value) or value < 0:
        raise ValueError(f"{path}: expected a non-negative integer")
    return int(value)


def usage(value: Any, path: str = "$.usage") -> Json | None:
    """Converse counts cache reads and writes apart from ``inputTokens``.

    Its ``totalTokens`` includes both, and normalization checks that total. None says that
    Converse reported no usage.
    """
    if value is None:
        return None
    raw = _object(value, path)
    counts = {
        "inputTokens": _count(raw.get("inputTokens"), f"{path}.inputTokens", True),
        "outputTokens": _count(raw.get("outputTokens"), f"{path}.outputTokens", True),
        "totalTokens": _count(raw.get("totalTokens"), f"{path}.totalTokens", True),
        "cachedTokens": _count(
            raw.get("cacheReadInputTokens"), f"{path}.cacheReadInputTokens", False
        ),
        "cacheWriteTokens": _count(
            raw.get("cacheWriteInputTokens"), f"{path}.cacheWriteInputTokens", False
        ),
    }
    return normalize_provider_usage(
        {key: count for key, count in counts.items() if count is not None}, PROFILE, path
    )


def _assert_client_tool_use(use: Json, at: str) -> None:
    """Only a client ``tool_use`` is one; a server tool use or any other type is refused."""
    if "type" in use and use["type"] != "tool_use":
        raise ValueError(f"{at}.type: unsupported Converse tool use {json.dumps(use['type'])}")


_BASE64 = re.compile(r"(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?")


def _signed_state(signature: str, path: str) -> Json:
    if not signature:
        raise ValueError(f"{path}: invalid bedrock.reasoning replay state")
    return {"type": "bedrock.reasoning", "signature": signature}


def _redacted_state(data: str, path: str) -> Json:
    if not data or _BASE64.fullmatch(data) is None:
        raise ValueError(f"{path}: invalid bedrock.redacted_reasoning replay state")
    return {"type": "bedrock.redacted_reasoning", "data": data}


def _tool_input(raw: Any, path: str) -> str:
    if not is_object(raw):
        raise ValueError(f"{path}: expected a JSON object")
    return json.dumps(raw, separators=(",", ":"), ensure_ascii=False)


def decode_response(raw: Json, provider: str, model: str) -> CanonicalResponse:
    response = _object(raw, "$")
    message = _object(
        _object(response.get("output"), "$.output").get("message"), "$.output.message"
    )
    if message.get("role") != "assistant":
        raise ValueError('$.output.message.role: expected "assistant"')
    content = message.get("content")
    if not is_array(content):
        raise ValueError("$.output.message.content: expected a list")
    termination = _termination(response.get("stopReason"), "$.stopReason")
    decoded_usage = usage(response.get("usage"), "$.usage")
    ids = create_canonical_id_generator()
    assistant_id = ids.next("message")
    call_ids: set[str] = set()
    base = {"idSource": "router", "assistantMessageId": assistant_id, "status": "completed"}
    # One canonical item per Converse block, so a replay rebuilds the blocks a
    # reasoning signature is bound to.
    output: list[Json] = []
    for index, entry in enumerate(content):
        at = f"$.output.message.content[{index}]"
        block = _object(entry, at)
        if len(block) != 1:
            raise ValueError(f"{at}: expected exactly one content block member")
        if isinstance(block.get("text"), str):
            output.append(
                {
                    "type": "message",
                    "id": ids.next("message"),
                    **base,
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": block["text"], "annotations": []}],
                }
            )
            continue
        if "toolUse" in block:
            use = _object(block["toolUse"], f"{at}.toolUse")
            _assert_client_tool_use(use, f"{at}.toolUse")
            call_id = _string(use.get("toolUseId"), f"{at}.toolUse.toolUseId")
            if call_id in call_ids:
                raise ValueError(f"{at}.toolUse.toolUseId repeats a tool use id")
            call_ids.add(call_id)
            output.append(
                {
                    "type": "function_call",
                    "id": ids.next("call"),
                    **base,
                    "callId": call_id,
                    "callIdSource": "provider",
                    "name": _string(use.get("name"), f"{at}.toolUse.name"),
                    "arguments": _tool_input(use.get("input"), f"{at}.toolUse.input"),
                }
            )
            continue
        if "reasoningContent" in block:
            reasoning = _object(block["reasoningContent"], f"{at}.reasoningContent")
            if len(reasoning) != 1:
                raise ValueError(f"{at}.reasoningContent: expected exactly one member")
            if "redactedContent" in reasoning:
                data = _string(
                    reasoning["redactedContent"], f"{at}.reasoningContent.redactedContent"
                )
                output.append(
                    {
                        "type": "reasoning",
                        "id": ids.next("reasoning"),
                        **base,
                        "content": [],
                        "summary": [],
                        "providerState": [_redacted_state(data, at)],
                    }
                )
                continue
            text = _object(reasoning.get("reasoningText"), f"{at}.reasoningContent.reasoningText")
            signature = text.get("signature")
            output.append(
                {
                    "type": "reasoning",
                    "id": ids.next("reasoning"),
                    **base,
                    "content": [
                        {
                            "type": "reasoning_text",
                            "text": _string(
                                text.get("text"), f"{at}.reasoningContent.reasoningText.text"
                            ),
                        }
                    ],
                    "summary": [],
                    **(
                        {}
                        if signature is None
                        else {
                            "providerState": [
                                _signed_state(
                                    _string(
                                        signature,
                                        f"{at}.reasoningContent.reasoningText.signature",
                                    ),
                                    at,
                                )
                            ]
                        }
                    ),
                }
            )
            continue
        raise ValueError(
            f"{at}: unsupported Converse content block {json.dumps(next(iter(block)))}"
        )
    unknown = UnknownMembers()
    unknown.note(response, CONVERSE_PLACES)
    extensions = unknown.extension()
    return CanonicalResponse.model_validate(
        {
            "id": ids.next("response"),
            "object": "response",
            "provider": provider,
            "model": model,
            "createdAt": int(time.time()),
            "status": _status(termination),
            "output": output,
            **({} if decoded_usage is None else {"usage": decoded_usage}),
            "termination": termination,
            **({"extensions": extensions} if extensions else {}),
        }
    )


def decode_invocation(raw: Json, provider: str, model: str) -> ModelInvocationResult:
    return ModelInvocationResult(
        responses=[decode_response(raw, provider, model)],
        coordinates=[{"responseIndex": 0, "inputIndex": 0, "candidateIndex": 0}],
    )


# ── Stream ──────────────────────────────────────────────────────────────

KNOWN_EVENTS = frozenset(
    {
        "messageStart",
        "contentBlockStart",
        "contentBlockDelta",
        "contentBlockStop",
        "messageStop",
        "metadata",
    }
)


class StreamEndedEarly(Exception):
    """The stream closed cleanly before its lifecycle finished."""


def _block_index(event: Json, path: str) -> int:
    index = _number(event.get("contentBlockIndex"))
    if index is None or not _is_integer(index) or index < 0:
        raise ValueError(f"{path}.contentBlockIndex: expected a non-negative integer")
    return int(index)


def _only(value: Json, path: str) -> str:
    if len(value) != 1:
        raise ValueError(f"{path}: expected exactly one member")
    return next(iter(value))


class ConverseStream:
    """Decodes ConverseStream events (event type and JSON payload) into canonical stream events."""

    dialect = CONVERSE

    def __init__(self, provider: str, model: str) -> None:
        self.provider, self.model = provider, model
        self._ids = create_canonical_id_generator()
        self._assistant_id = self._ids.next("message")
        self._response_id = ""
        self._created_at = int(time.time())
        self._sequence = 0
        self._output: list[Json] = []
        self._open: dict[int, Json] = {}
        self._closed: set[int] = set()
        self._call_ids: set[str] = set()
        self._next_block = 0
        self._started = False
        self._termination: Json | None = None
        self._usage: Json | None = None
        self._saw_metadata = False
        self._unknown = UnknownMembers()
        # Events nobody has named that came before messageStart.
        self._early: list[tuple[str, Json]] = []

    def _event(self, value: Json) -> ModelStreamEvent:
        value = {**value, "sequenceNumber": self._sequence, "responseId": self._response_id}
        self._sequence += 1
        return ModelStreamEvent.model_validate(
            {"responseIndex": 0, "inputIndex": 0, "candidateIndex": 0, "event": value}
        )

    def _unknown_event(self, kind: str, packet: Json) -> ModelStreamEvent:
        data = _object(packet, "$")
        return self._event(
            {"type": "opaque", "dialect": CONVERSE, "nativeType": kind, "data": data}
        )

    def _fresh(self, index: int, path: str) -> None:
        """Converse numbers blocks from 0 in message order; a block opens at the next index."""
        if index in self._open or index in self._closed:
            raise ValueError(f"{path}.contentBlockIndex: block {index} already started")
        if index != self._next_block:
            raise ValueError(
                f"{path}.contentBlockIndex: block {index} opened before block {self._next_block}"
            )
        self._next_block += 1

    def _item_base(self) -> Json:
        return {
            "idSource": "router",
            "assistantMessageId": self._assistant_id,
            "status": "in_progress",
        }

    def _add(self, block: Json, out: list[ModelStreamEvent]) -> None:
        block["outputIndex"] = len(self._output)
        self._output.append(block["item"])
        out.append(
            self._event(
                {
                    "type": "response.output_item.added",
                    "outputIndex": block["outputIndex"],
                    "item": block["item"],
                }
            )
        )

    def _open_part(self, index: int, kind: str, out: list[ModelStreamEvent]) -> Json:
        if kind == "text":
            part: Json = {"type": "output_text", "text": "", "annotations": []}
            item: Json = {
                "type": "message",
                "id": self._ids.next("message"),
                **self._item_base(),
                "role": "assistant",
                "content": [part],
            }
        else:
            part = {"type": "reasoning_text", "text": ""}
            item = {
                "type": "reasoning",
                "id": self._ids.next("reasoning"),
                **self._item_base(),
                "content": [part],
                "summary": [],
            }
        block: Json = {"kind": kind, "item": item, "text": ""}
        self._open[index] = block
        self._add(block, out)
        out.append(
            self._event(
                {
                    "type": "response.content_part.added",
                    "itemId": item["id"],
                    "outputIndex": block["outputIndex"],
                    "contentIndex": 0,
                    "part": part,
                }
            )
        )
        return block

    def _done(self, block: Json, item: Json, out: list[ModelStreamEvent]) -> None:
        self._output[block["outputIndex"]] = item
        out.append(
            self._event(
                {
                    "type": "response.output_item.done",
                    "outputIndex": block["outputIndex"],
                    "item": item,
                }
            )
        )

    def _close(self, index: int, out: list[ModelStreamEvent]) -> None:
        block = self._open.pop(index, None)
        if block is None:
            raise ValueError(f"$.contentBlockIndex: block {index} is not open")
        self._closed.add(index)
        item, at = block["item"], block["outputIndex"]
        if block["kind"] in ("text", "reasoning"):
            text = block["text"]
            part: Json = (
                {"type": "output_text", "text": text, "annotations": []}
                if block["kind"] == "text"
                else {"type": "reasoning_text", "text": text}
            )
            common = {"itemId": item["id"], "outputIndex": at, "contentIndex": 0}
            done_type = (
                "response.output_text.done"
                if block["kind"] == "text"
                else "response.reasoning_text.done"
            )
            out.append(self._event({"type": done_type, **common, "text": text}))
            out.append(self._event({"type": "response.content_part.done", **common, "part": part}))
            state = (
                _signed_state(block["signature"], "$.delta.reasoningContent.signature")
                if block["kind"] == "reasoning" and "signature" in block
                else None
            )
            if state is not None:
                out.append(
                    self._event(
                        {
                            "type": "response.provider_replay_state.added",
                            "itemId": item["id"],
                            "outputIndex": at,
                            "state": state,
                        }
                    )
                )
            self._done(
                block,
                {
                    **item,
                    "status": "completed",
                    "content": [part],
                    **({"providerState": [state]} if state is not None else {}),
                },
                out,
            )
            return
        if block["kind"] == "redacted":
            self._done(block, {**item, "status": "completed"}, out)
            return
        raw = block["input"]
        try:
            parsed: Any = json.loads("{}" if raw == "" else raw)
        except ValueError:
            parsed = None
        arguments = _tool_input(parsed, "$.delta.toolUse.input")
        value = arguments if raw == "" else raw
        out.append(
            self._event(
                {
                    "type": "response.function_call_arguments.done",
                    "itemId": item["id"],
                    "outputIndex": at,
                    "name": item["name"],
                    "value": value,
                }
            )
        )
        self._done(block, {**item, "status": "completed", "arguments": value}, out)

    def _delta(self, event: Json, out: list[ModelStreamEvent]) -> None:
        index = _block_index(event, "$")
        if index in self._closed:
            raise ValueError(f"$.contentBlockIndex: block {index} is already stopped")
        body = _object(event.get("delta"), "$.delta")
        kind = _only(body, "$.delta")
        block = self._open.get(index)
        redacted_start = kind == "reasoningContent" and "redactedContent" in _object(
            body["reasoningContent"], "$.delta.reasoningContent"
        )
        if block is None and not redacted_start and kind in ("text", "reasoningContent"):
            self._fresh(index, "$")
        if kind == "text":
            text = _string(body["text"], "$.delta.text")
            if block is None:
                block = self._open_part(index, "text", out)
            if block["kind"] != "text":
                raise ValueError(f"$.delta: text on a {block['kind']} block")
            block["text"] += text
            out.append(
                self._event(
                    {
                        "type": "response.output_text.delta",
                        "itemId": block["item"]["id"],
                        "outputIndex": block["outputIndex"],
                        "contentIndex": 0,
                        "delta": text,
                    }
                )
            )
            return
        if kind == "toolUse":
            if block is None or block["kind"] != "tool":
                raise ValueError("$.delta.toolUse: input for no started tool use")
            piece = _string(
                _object(body["toolUse"], "$.delta.toolUse").get("input"), "$.delta.toolUse.input"
            )
            block["input"] += piece
            block["item"] = {**block["item"], "arguments": block["input"]}
            out.append(
                self._event(
                    {
                        "type": "response.function_call_arguments.delta",
                        "itemId": block["item"]["id"],
                        "outputIndex": block["outputIndex"],
                        "delta": piece,
                    }
                )
            )
            return
        if kind == "reasoningContent":
            reasoning = _object(body["reasoningContent"], "$.delta.reasoningContent")
            member = _only(reasoning, "$.delta.reasoningContent")
            if member == "redactedContent":
                if block is not None:
                    raise ValueError(
                        "$.delta.reasoningContent.redactedContent: redacted reasoning on an "
                        "open block"
                    )
                self._fresh(index, "$")
                state = _redacted_state(
                    _string(
                        reasoning["redactedContent"], "$.delta.reasoningContent.redactedContent"
                    ),
                    "$.delta.reasoningContent.redactedContent",
                )
                redacted: Json = {
                    "kind": "redacted",
                    "item": {
                        "type": "reasoning",
                        "id": self._ids.next("reasoning"),
                        **self._item_base(),
                        "content": [],
                        "summary": [],
                        "providerState": [state],
                    },
                }
                self._open[index] = redacted
                self._add(redacted, out)
                return
            if block is None:
                block = self._open_part(index, "reasoning", out)
            if block["kind"] != "reasoning":
                raise ValueError(f"$.delta.reasoningContent: reasoning on a {block['kind']} block")
            if member == "text":
                if "signature" in block:
                    raise ValueError(
                        "$.delta.reasoningContent.text: reasoning text after its signature"
                    )
                text = _string(reasoning["text"], "$.delta.reasoningContent.text")
                block["text"] += text
                out.append(
                    self._event(
                        {
                            "type": "response.reasoning_text.delta",
                            "itemId": block["item"]["id"],
                            "outputIndex": block["outputIndex"],
                            "contentIndex": 0,
                            "delta": text,
                        }
                    )
                )
                return
            if member == "signature":
                if "signature" in block:
                    raise ValueError("$.delta.reasoningContent.signature: a second signature")
                block["signature"] = _string(
                    reasoning["signature"], "$.delta.reasoningContent.signature"
                )
                return
            raise ValueError(f"$.delta.reasoningContent: unsupported member {json.dumps(member)}")
        raise ValueError(f"$.delta: unsupported Converse delta {json.dumps(kind)}")

    def feed(self, packet: Json, event: str | None = None) -> list[ModelStreamEvent]:
        """One ConverseStream event: its ``:event-type`` and parsed JSON payload."""
        event_type = event or ""
        if event_type not in KNOWN_EVENTS:
            if carries_content(CONVERSE, event_type):
                raise ValueError(f"$: unsupported Converse content event {json.dumps(event_type)}")
            if self._started:
                return [self._unknown_event(event_type, packet)]
            self._early.append((event_type, packet))
            return []
        value = _object(packet, "$")
        if self._saw_metadata:
            raise ValueError(f"$: {event_type} after metadata")
        if event_type != "messageStart" and not self._started:
            raise ValueError(f"$: {event_type} before messageStart")
        if self._termination is not None and event_type != "metadata":
            raise ValueError(f"$: {event_type} after messageStop")
        self._unknown.note(value, CONVERSE_PLACES)
        out: list[ModelStreamEvent] = []
        if event_type == "messageStart":
            if self._started:
                raise ValueError("$: a second messageStart")
            if value.get("role") != "assistant":
                raise ValueError('$.role: expected "assistant"')
            self._started = True
            self._response_id = self._ids.next("response")
            out.append(
                self._event(
                    {
                        "type": "response.created",
                        "response": {
                            "id": self._response_id,
                            "object": "response",
                            "provider": self.provider,
                            "model": self.model,
                            "createdAt": self._created_at,
                            "status": "in_progress",
                            "output": [],
                        },
                    }
                )
            )
            out.extend(self._unknown_event(*early) for early in self._early)
            self._early.clear()
        elif event_type == "contentBlockStart":
            index = _block_index(value, "$")
            self._fresh(index, "$")
            start = _object(value.get("start"), "$.start")
            kind = _only(start, "$.start")
            # Only a client tool use has a start event in v1; Converse's other
            # starts (image, toolResult, server tool use) are refused.
            if kind != "toolUse":
                raise ValueError(f"$.start: unsupported Converse block start {json.dumps(kind)}")
            use = _object(start["toolUse"], "$.start.toolUse")
            _assert_client_tool_use(use, "$.start.toolUse")
            call_id = _string(use.get("toolUseId"), "$.start.toolUse.toolUseId")
            if call_id in self._call_ids:
                raise ValueError("$.start.toolUse.toolUseId repeats a tool use id")
            self._call_ids.add(call_id)
            block: Json = {
                "kind": "tool",
                "input": "",
                "item": {
                    "type": "function_call",
                    "id": self._ids.next("call"),
                    **self._item_base(),
                    "callId": call_id,
                    "callIdSource": "provider",
                    "name": _string(use.get("name"), "$.start.toolUse.name"),
                    "arguments": "",
                },
            }
            self._open[index] = block
            self._add(block, out)
        elif event_type == "contentBlockDelta":
            self._delta(value, out)
        elif event_type == "contentBlockStop":
            self._close(_block_index(value, "$"), out)
        elif event_type == "messageStop":
            if self._open:
                raise ValueError("$: messageStop with a content block still open")
            self._termination = _termination(value.get("stopReason"), "$.stopReason")
        else:
            # metadata: the stream's last event, with the usage.
            if self._termination is None:
                raise ValueError("$: metadata before messageStop")
            metrics = _object(value.get("metrics"), "$.metrics")
            latency = _number(metrics.get("latencyMs"))
            if latency is None or not _is_integer(latency) or latency < 0:
                raise ValueError("$.metrics.latencyMs: expected a non-negative integer")
            self._usage = usage(value.get("usage"), "$.usage")
            self._saw_metadata = True
        return out

    def finish(self) -> list[ModelStreamEvent]:
        """Success needs the whole lifecycle: an early clean end is a failed response."""
        if not self._started or self._termination is None or not self._saw_metadata:
            raise StreamEndedEarly(
                "Converse stream ended before "
                + (
                    "messageStart"
                    if not self._started
                    else "messageStop"
                    if self._termination is None
                    else "its metadata"
                )
            )
        status = _status(self._termination)
        extensions = self._unknown.extension()
        response = {
            "id": self._response_id,
            "object": "response",
            "provider": self.provider,
            "model": self.model,
            "createdAt": self._created_at,
            "completedAt": int(time.time()),
            "status": status,
            "output": list(self._output),
            **({} if self._usage is None else {"usage": self._usage}),
            "termination": self._termination,
            **({"extensions": extensions} if extensions else {}),
        }
        terminal = {"failed": "response.failed", "incomplete": "response.incomplete"}.get(
            status, "response.completed"
        )
        return [self._event({"type": terminal, "response": response})]


__all__ = [
    "CONVERSE",
    "KNOWN_EVENTS",
    "PROFILE",
    "ConverseStream",
    "ConverseWire",
    "StreamEndedEarly",
    "analysis",
    "analyze",
    "decode_invocation",
    "decode_response",
    "encode",
    "usage",
]
