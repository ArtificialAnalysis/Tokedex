"""Cohere's v2 Chat API (``POST /v2/chat``) as a provider dialect.

The TypeScript codec (``@tokedex/codecs/cohere``) is the reference; this port
follows its rules:

- ``thinking`` content blocks are a reasoning item's ``content``, and
  ``tool_plan`` its ``summary``. Both replay on the assistant turn they came
  from and stay apart. A caller's own reasoning summary replays as
  ``tool_plan``, the only summary carrier Cohere has. A model without a
  thinking mode refuses ``thinking`` in its history, and a public wire hands
  both carriers back as plain reasoning text, so a deployment that binds no
  reasoning replays every one as ``tool_plan``.
- Thinking is set by a token budget only: ``reasoning.budgetTokens`` is sent as
  ``thinking.token_budget``, and effort ``none`` turns thinking off. A named
  effort level has no carrier and is refused under every fidelity policy.
  Cohere refuses a budget above ``max_tokens``, so one above
  ``maxOutputTokens`` is refused before sending.
- Citations ride the response's ``cohere.chat`` extension verbatim, buffered
  and streamed, and are never replayed.
- Only ``providerOptions.other.cohere`` is read, and only its checked native
  fields; every other provider's options are refused.
- Cohere takes no prompt-cache hint or breakpoint, Anthropic beta, request metadata or
  context-management edit. The codec never sends one; ``analyze_report``
  reports it through the profile's degradation, dropped at best effort and
  refused under strict.
"""

from __future__ import annotations

import copy
import json
import time
import uuid
from collections.abc import Callable, Sequence
from typing import Any

from tokedex.codecs.conversation_details import (
    analyzed_conversation,
    carried_conversation,
    conversation_detail_rule,
    conversation_places,
)
from tokedex.codecs.request_fields import asks_for, unsent_field_issues
from tokedex.codecs.request_issues import (
    MESSAGE_NAME_FEATURE,
    UNKNOWN_FIELD_FEATURE,
    UNKNOWN_FIELDS,
    chat_reasoning_include_issues,
    encrypted_reasoning_requested,
    failed_result_text,
    holds_call_metadata,
    implied_request_notes,
    item_status_issues,
    located_items,
    message_name_issues,
    original_image_detail_issues,
    raw_setting_issues,
    tool_result_issues,
    unknown_field_issues,
    unknown_field_rule,
)
from tokedex.codecs.responses_cache import foreign_breakpoints
from tokedex.codecs.shared.unknown_event import carries_content
from tokedex.codecs.shared.unknown_members import COHERE_PLACES, UnknownMembers
from tokedex.core._internal.json import is_array, is_object, object_value
from tokedex.core._ir_usage import normalize_provider_usage
from tokedex.core.ir import (
    CanonicalResponse,
    FidelityError,
    FidelityIssue,
    FidelityPolicy,
    ModelInvocationResult,
    ModelStreamEvent,
    apply_provider_degradations,
    canonical_item_id_kind,
    create_canonical_id_generator,
    fidelity_decision,
    fidelity_report,
    merge_fidelity_reports,
)

Json = dict[str, Any]

COHERE = "cohere.chat"
COHERE_CHAT_EXTENSION = "cohere.chat"
# The contract a deployment of a Cohere reasoning model binds.
REASONING_CONTRACT = "behavior.cohere.chat.reasoning.v1"
PROVIDER = "cohere"
PROMPT_CACHE_HINT_OMITTED = "provider.degradation.cohere.prompt_cache_hint_omitted"
PROMPT_CACHE_FEATURE = "prompt_cache.transport_hint"
PUBLIC_BETA_OMITTED = "provider.degradation.cohere.public_beta_omitted"
PUBLIC_BETA_FEATURE = "request.anthropic_beta"
CACHE_CONTROL_OMITTED = "provider.degradation.cohere.cache_control_omitted"
CACHE_CONTROL_FEATURE = "prompt_cache.breakpoint"
MESSAGE_NAME_OMITTED = "provider.degradation.cohere.message_name_omitted"
REQUEST_METADATA_OMITTED = "provider.degradation.cohere.request_metadata_omitted"
REQUEST_METADATA_FEATURE = "request.metadata"
CONTEXT_MANAGEMENT_NOOP = "provider.degradation.cohere.context_management_noop"
CONTEXT_MANAGEMENT_FEATURE = "request.context_management"

PROFILE: Json = {
    "id": "cohere-chat-default",
    "provider": PROVIDER,
    "dialect": COHERE,
    "capabilities": {
        "text": "native",
        "multimodal": "native",
        "reasoning": "lossless_transform",
        "function_tools": "native",
        "structured_output": "native",
        "streaming": "native",
    },
    "usage": {
        "inputTokens": "cache_inclusive",
        "outputTokens": "infer_from_total",
        "streaming": "cumulative",
    },
    "functionInputSchema": {
        "presence": "optional",
        "nullability": "non_null",
        "topLevel": "general_json_schema",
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
                "Cohere's Chat API takes no prompt-cache hint, so the hint is dropped and the "
                "request is sent without it."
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
                "Cohere's Chat API has no carrier for any anthropic-beta value, so every "
                "requested value is dropped."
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
                "Cohere's Chat API has no carrier for a caller-placed prompt-cache breakpoint, "
                "so every breakpoint is dropped and the provider caches as it would without one."
            ),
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
            "reason": (
                "Cohere's Chat API takes no name on a message, so the message is sent without it."
            ),
        },
        unknown_field_rule(COHERE),
        conversation_detail_rule(
            "provider.degradation.cohere.conversation_detail_omitted", "Cohere's Chat API"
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
                "Cohere's Chat API has no request-metadata carrier, so the label is dropped "
                "rather than forwarded."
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
    ],
}

STOP_SEQUENCE_LIMIT = 5
TOP_K_MAX = 500
EFFORT_CODE = "provider.fidelity.cohere.reasoning_effort"
EFFORT_REASON = (
    "Cohere sets thinking by a token budget only, so a reasoning effort level is refused under "
    'every fidelity policy: set reasoning.budgetTokens, or effort "none" to turn thinking off.'
)


BUDGET_OVER_MAX_TOKENS_REASON = (
    "Cohere refuses a thinking budget above max_tokens; set reasoning.budgetTokens at or "
    "below maxOutputTokens."
)


def _positive_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def _int_in(value: Any, low: int, high: int) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and low <= value <= high


# The native Cohere fields a caller may set through providerOptions.other.cohere,
# each checked against Cohere's v2 Chat reference; every other native field is
# the codec's to write. safety_mode is further refused beside tools.
NATIVE_OPTIONS: dict[str, Callable[[Any], bool]] = {
    "safety_mode": lambda value: value in ("CONTEXTUAL", "STRICT", "OFF"),
    "priority": lambda value: _int_in(value, 0, 999),
}

# The request fields this codec reads; any other field that is set is refused. The
# first three are never sent: ``analyze_report`` reports them.
_READ = {
    "promptCache",
    "metadata",
    "contextManagement",
    "model",
    "input",
    "instructions",
    "stream",
    "streamOptions",
    "temperature",
    "topP",
    "topK",
    "maxOutputTokens",
    "stop",
    "seed",
    "frequencyPenalty",
    "presencePenalty",
    "tools",
    "toolChoice",
    "text",
    "reasoning",
    "parallelToolCalls",
    "candidateCount",
    "providerOptions",
    "extensions",
    "fidelity",
}


def _issue(path: str, feature: str, reason: str | None = None, **extra: Any) -> Json:
    return {
        "path": path,
        "feature": feature,
        "fidelity": "unsupported",
        **({"reason": reason} if reason is not None else {}),
        **extra,
    }


def _obj(value: Any) -> Json:
    """The value as an object, or an empty one when it is anything else."""
    return value if is_object(value) else {}


def _arr(value: Any) -> list[Any]:
    """The value as a list, or an empty one when it is anything else."""
    return value if is_array(value) else []


def _items(value: Any) -> list[Json]:
    return [item for item in _arr(value) if is_object(item)]


def _other_extensions(value: Any) -> Json:
    # The shared rule names each field that only the Responses API or no API takes.
    return {
        key: child
        for key, child in _obj(value).items()
        if key not in {"openai.responses", UNKNOWN_FIELDS}
    }


def analyze(request: Json) -> list[Json]:
    """Every refusal Cohere's carriers imply, as fidelity issue dicts."""
    issues: list[Json] = [
        *_call_metadata_issues(request),
        *(
            issue.model_dump(by_alias=True, exclude_unset=True)
            for issue in (
                *original_image_detail_issues(request, COHERE, PROVIDER),
                *raw_setting_issues(request, COHERE),
                *item_status_issues(located_items(request), COHERE, PROVIDER),
            )
        ),
    ]
    for key in request:
        # Encrypted reasoning is asked for as a favour, which the report says Cohere doesn't do.
        served = key == "include" and encrypted_reasoning_requested(request)
        if key not in _READ and asks_for(request, key) and not served:
            issues.append(
                _issue(
                    f"$.{key}", f"request field {key}", "Cohere's Chat API has no carrier for it."
                )
            )
    issues.extend(
        _issue(issue.path, issue.feature) for issue in unsent_field_issues(request, COHERE)
    )
    if is_object(request.get("input")):
        issues.append(_issue("$.input", "token IDs or prompt batches", "Cohere takes messages."))
    # Only text.format and streamOptions.includeUsage have Cohere carriers.
    for parent, carried in (("text", "format"), ("streamOptions", "includeUsage")):
        for key, value in _obj(request.get(parent)).items():
            if key == "extensions":
                value = _other_extensions(value) or None
            if key != carried and value is not None:
                issues.append(_issue(f"$.{parent}.{key}", f"{parent} {key}"))
    issues.extend(_replay_issues(request))
    options = _obj(request.get("providerOptions"))
    for key in options:
        # Anthropic betas alone are dropped, reported by ``analyze_report``.
        if key == "anthropic" and not _obj(options[key]).keys() - {"betas"}:
            continue
        if key != "other":
            issues.append(_issue(f"$.providerOptions.{key}", f"{key} provider options on Cohere"))
    other = _obj(options.get("other"))
    for key in other:
        if key != PROVIDER:
            issues.append(
                _issue(f"$.providerOptions.other.{key}", f"{key} provider options on Cohere")
            )
    native = other.get(PROVIDER)
    if native is not None:
        if not is_object(native):
            issues.append(_issue(f"$.providerOptions.other.{PROVIDER}", "native Cohere options"))
        else:
            for key, value in native.items():
                check = NATIVE_OPTIONS.get(key) if key in NATIVE_OPTIONS else None
                path = f"$.providerOptions.other.{PROVIDER}.{key}"
                if check is None:
                    issues.append(
                        _issue(
                            path,
                            f"native field {key}",
                            "Only safety_mode and priority may be set natively; the rest are "
                            "written from canonical fields.",
                        )
                    )
                elif not check(value):
                    issues.append(
                        _issue(
                            path, f"native field {key}", "The value is not one Cohere documents."
                        )
                    )
                elif key == "safety_mode" and request.get("tools"):
                    issues.append(
                        _issue(
                            path,
                            "safety mode beside tools",
                            "Cohere does not take safety_mode together with tools.",
                            relatedPaths=["$.tools"],
                        )
                    )
    reasoning = _obj(request.get("reasoning"))
    if reasoning:
        budget = reasoning.get("budgetTokens")
        effort = reasoning.get("effort")
        if budget is not None and not _positive_int(budget):
            issues.append(
                _issue(
                    "$.reasoning.budgetTokens",
                    "thinking token budget",
                    "Cohere takes a positive integer thinking budget.",
                )
            )
        max_tokens = request.get("maxOutputTokens")
        if (
            isinstance(budget, int)
            and isinstance(max_tokens, int)
            and _positive_int(budget)
            and _positive_int(max_tokens)
            and budget > max_tokens
        ):
            issues.append(
                _issue(
                    "$.reasoning.budgetTokens",
                    "thinking budget above the output limit",
                    BUDGET_OVER_MAX_TOKENS_REASON,
                    relatedPaths=["$.maxOutputTokens"],
                )
            )
        if effort is not None and effort != "none" and budget is None:
            issues.append(
                _issue(
                    "$.reasoning.effort", "reasoning effort level", EFFORT_REASON, code=EFFORT_CODE
                )
            )
        if effort == "none" and budget is not None:
            issues.append(
                _issue(
                    "$.reasoning.budgetTokens",
                    "thinking budget with thinking off",
                    relatedPaths=["$.reasoning.effort"],
                )
            )
        if effort is not None and effort != "none" and budget is not None:
            issues.append(
                _issue(
                    "$.reasoning.effort",
                    "reasoning effort beside a token budget",
                    "Cohere takes the budget alone; send one or the other.",
                    relatedPaths=["$.reasoning.budgetTokens"],
                )
            )
        mode = reasoning.get("mode")
        if mode is not None and not (mode == "manual" and budget is not None):
            issues.append(
                _issue(
                    "$.reasoning.mode",
                    "reasoning mode",
                    "Cohere has no reasoning mode; a manual budget is sent as "
                    "thinking.token_budget.",
                )
            )
        for field in ("summary", "context", "display", "includeThoughts"):
            if reasoning.get(field) is not None:
                issues.append(_issue(f"$.reasoning.{field}", f"reasoning {field}"))
    top_k = request.get("topK")
    if top_k is not None and not _int_in(top_k, 0, TOP_K_MAX):
        issues.append(
            _issue("$.topK", "top-k sampling", f"Cohere's k is an integer from 0 to {TOP_K_MAX}.")
        )
    stop = request.get("stop")
    if is_array(stop) and len(stop) > STOP_SEQUENCE_LIMIT:
        issues.append(_issue("$.stop", "more than five stop sequences"))
    if is_object(request.get("toolChoice")):
        issues.append(
            _issue(
                "$.toolChoice",
                "named tool choice",
                "Cohere takes tool_choice REQUIRED or NONE only.",
            )
        )
    text_format = _obj(request.get("text")).get("format")
    if is_object(text_format) and text_format.get("type") != "text" and request.get("tools"):
        issues.append(
            _issue(
                "$.text.format",
                "structured output beside tools",
                "Cohere refuses response_format together with tools.",
                relatedPaths=["$.tools"],
            )
        )
    if request.get("parallelToolCalls") is False:
        issues.append(_issue("$.parallelToolCalls", "serial tool calls"))
    if asks_for(request, "candidateCount"):
        issues.append(_issue("$.candidateCount", "several candidates"))
    if _obj(request.get("streamOptions")).get("includeUsage") is False:
        issues.append(
            _issue(
                "$.streamOptions.includeUsage",
                "usage left out of the stream",
                "Cohere always ends a stream with its usage.",
            )
        )
    for index, tool in enumerate(_items(request.get("tools"))):
        if tool.get("type") != "function":
            issues.append(
                _issue(
                    f"$.tools[{index}]",
                    f"{tool.get('type')} tool",
                    "Cohere takes function tools only.",
                )
            )
    strict = {tool.get("strict") is True for tool in _items(request.get("tools"))}
    if len(strict) > 1:
        issues.append(
            _issue(
                "$.tools",
                "strict and non-strict tools together",
                "Cohere's strict_tools applies to every tool in the request.",
            )
        )
    if not any(issue["fidelity"] == "unsupported" for issue in issues):
        try:
            encode(request, stream=False)
        except FidelityError as error:
            issues.extend(
                issue.model_dump(by_alias=True, exclude_unset=True) for issue in error.issues
            )
    return issues


REPLAYED_CITATIONS_CODE = "provider.cohere.replayed_citations_omitted"


def analyze_report(request: Json, policy: FidelityPolicy) -> Json:
    """``analyze`` under ``policy``, with what Cohere never sends: best effort turns each
    loss the profile reviews into a reported degradation, and strict keeps it a refusal."""
    issues = [FidelityIssue.model_validate(issue) for issue in analyze(request)]
    features: set[str] = set()

    def drop(feature: str, code: str, path: str, label: str) -> None:
        features.add(feature)
        issues.append(FidelityIssue(code=code, path=path, feature=label))

    if request.get("promptCache") is not None:
        drop(PROMPT_CACHE_FEATURE, PROMPT_CACHE_HINT_OMITTED, "$.promptCache", "promptCache")
    if _obj(_obj(request.get("providerOptions")).get("anthropic")).get("betas"):
        drop(
            PUBLIC_BETA_FEATURE,
            PUBLIC_BETA_OMITTED,
            "$.providerOptions.anthropic.betas",
            "Anthropic beta header",
        )
    if foreign_breakpoints(request):
        drop(
            CACHE_CONTROL_FEATURE,
            CACHE_CONTROL_OMITTED,
            "$.promptCacheBreakpoint",
            "prompt-cache breakpoint",
        )
    if names := message_name_issues(request, COHERE):
        features.add(MESSAGE_NAME_FEATURE)
        issues.extend(names)
    if unknown := unknown_field_issues(request, COHERE):
        features.add(UNKNOWN_FIELD_FEATURE)
        issues.extend(unknown)
    issues.extend(implied_request_notes(request, COHERE))
    issues.extend(chat_reasoning_include_issues(request, COHERE))
    issues.extend(tool_result_issues(request, COHERE))
    if request.get("metadata") is not None:
        drop(REQUEST_METADATA_FEATURE, REQUEST_METADATA_OMITTED, "$.metadata", "metadata")
    if asks_for(request, "contextManagement"):
        drop(
            CONTEXT_MANAGEMENT_FEATURE,
            CONTEXT_MANAGEMENT_NOOP,
            "$.contextManagement",
            "contextManagement",
        )
    return apply_provider_degradations(PROFILE, features, issues, policy)


def carried(request: Json, policy: FidelityPolicy) -> Json:
    """The request with the conversation Cohere can be sent."""
    return carried_conversation(request, policy, conversation_places(COHERE, PROVIDER))


def analysis(request: Json, policy: FidelityPolicy) -> Json:
    """The engine's analysis shape: the issues, and the decision when the request is admissible."""
    request, left_out = analyzed_conversation(
        request, PROFILE, policy, conversation_places(COHERE, PROVIDER)
    )
    report = analyze_report(request, policy)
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


def _call_metadata_issues(request: Json) -> list[Json]:
    """The first replayed call or result with a caller or namespace, as the Chat encoder that
    TypeScript shapes the request with refuses it."""
    features = {
        "function_call": "function call metadata/replay state",
        "function_call_output": "tool result metadata",
    }
    return [
        _issue(f"$.{root}[{index}]", features[item["type"]])
        for root in ("instructions", "input")
        for index, item in enumerate(_arr(request.get(root)))
        if item.get("type") in features and holds_call_metadata(item)
    ][:1]


def _replay_issues(request: Json) -> list[Json]:
    """Replayed assistant text: Anthropic citations are dropped with a report, as in
    TypeScript; any other annotation, and logprobs, are refused."""
    issues: list[Json] = []
    cited: list[str] = []
    for root in ("instructions", "input"):
        for index, item in enumerate(_arr(request.get(root))):
            item = _obj(item)
            if item.get("type", "message") != "message" or item.get("role") != "assistant":
                continue
            for part_index, part in enumerate(_arr(item.get("content"))):
                part = _obj(part)
                path = f"$.{root}[{index}].content[{part_index}]"
                if part.get("providerState") is not None:
                    issues.append(_issue(f"{path}.providerState", "signed content part"))
                if part.get("type") != "output_text":
                    continue
                annotations = [_obj(annotation) for annotation in _arr(part.get("annotations"))]
                anthropic = [
                    annotation.get("type") == "provider_citation"
                    and annotation.get("dialect") == "anthropic.messages"
                    for annotation in annotations
                ]
                if not all(anthropic) or part.get("logprobs") is not None:
                    issues.append(_issue(path, "annotations/logprobs in replay"))
                elif annotations:
                    cited.append(f"{path}.annotations")
    if cited:
        replayed = "one cited text is" if len(cited) == 1 else f"{len(cited)} cited texts are"
        issues.append(
            {
                "code": REPLAYED_CITATIONS_CODE,
                "path": cited[0],
                "feature": "replayed citations",
                "fidelity": "lossless_transform",
                "reason": (
                    f"Cohere takes no citations in history, so {replayed} replayed without them."
                ),
            }
        )
    return issues


def _refuse(path: str, feature: str, reason: str | None = None) -> FidelityError:
    return FidelityError([FidelityIssue.model_validate(_issue(path, feature, reason))], "request")


def _text_of(parts: Any, path: str, *, images: bool) -> Any:
    if isinstance(parts, str):
        return parts
    if not is_array(parts):
        raise _refuse(path, "message content")
    blocks: list[Json] = []
    for index, part in enumerate(parts):
        part = _obj(part)
        kind = part.get("type")
        if kind in ("input_text", "output_text", "text"):
            blocks.append({"type": "text", "text": part.get("text", "")})
        elif images and kind == "input_image":
            source = _obj(part.get("source"))
            if source.get("type") == "url":
                url = source["url"]
            elif source.get("type") == "base64":
                url = f"data:{source['mediaType']};base64,{source['data']}"
            else:
                raise _refuse(f"{path}[{index}]", "image source")
            image: Json = {"url": url}
            if part.get("detail") is not None:
                image["detail"] = part["detail"]
            blocks.append({"type": "image_url", "image_url": image})
        else:
            raise _refuse(
                f"{path}[{index}]",
                f"{kind} content",
                "Cohere takes text and images in a user turn."
                if images
                else "Cohere takes text only here.",
            )
    return blocks


def with_reasoning_as_tool_plan(request: Json) -> Json:
    """Reasoning text moved to the summary, which Cohere takes as ``tool_plan``.

    Text with replay state stays, to be refused.
    """

    def moved(items: Any) -> Any:
        if not isinstance(items, list):
            return items
        result: list[Any] = []
        for raw in _arr(items):
            item = _obj(raw)
            content = _arr(item.get("content"))
            if (
                item.get("type") != "reasoning"
                or not content
                or any(_obj(part).get("providerState") is not None for part in content)
            ):
                result.append(raw)
                continue
            text = "".join(str(_obj(part).get("text", "")) for part in content)
            result.append(
                {
                    **item,
                    "content": [],
                    "summary": [
                        {"type": "summary_text", "text": text},
                        *_arr(item.get("summary")),
                    ],
                }
            )
        return result

    return {
        **request,
        **{field: moved(request[field]) for field in ("input", "instructions") if field in request},
    }


class _Assistant:
    def __init__(self, group: Any) -> None:
        self.group = group
        self.content: list[Json] = []
        self.plan: list[str] = []
        self.calls: list[Json] = []

    def message(self) -> Json:
        return {
            "role": "assistant",
            **({"content": self.content} if self.content else {}),
            **({"tool_plan": "\n\n".join(self.plan)} if self.plan else {}),
            **({"tool_calls": self.calls} if self.calls else {}),
        }


def _messages(request: Json) -> list[Json]:
    messages: list[Json] = []
    instructions = request.get("instructions")
    sequence: list[tuple[Json, str]] = []
    if isinstance(instructions, str):
        if instructions:
            messages.append({"role": "system", "content": instructions})
    else:
        sequence.extend(
            (item, f"$.instructions[{index}]") for index, item in enumerate(_items(instructions))
        )
    raw_input = request.get("input")
    if isinstance(raw_input, str):
        sequence.append(({"type": "message", "role": "user", "content": raw_input}, "$.input"))
    else:
        sequence.extend((item, f"$.input[{index}]") for index, item in enumerate(_items(raw_input)))
    assistant: _Assistant | None = None

    def turn(group: Any) -> _Assistant:
        nonlocal assistant
        if assistant is None or (group is not None and assistant.group != group):
            flush()
            assistant = _Assistant(group)
        return assistant

    def flush() -> None:
        nonlocal assistant
        if assistant is not None:
            messages.append(assistant.message())
            assistant = None

    for item, path in sequence:
        kind = item.get("type", "message")
        group = item.get("assistantMessageId")
        if kind == "message":
            role = item.get("role")
            if role == "assistant":
                for part_index, part in enumerate(
                    item["content"]
                    if isinstance(item.get("content"), list)
                    else [{"type": "output_text", "text": item.get("content", "")}]
                ):
                    if not is_object(part) or part.get("type") not in (
                        "output_text",
                        "input_text",
                        "text",
                    ):
                        raise _refuse(f"{path}.content[{part_index}]", "assistant content")
                    if part.get("text"):
                        turn(group).content.append({"type": "text", "text": part["text"]})
                continue
            flush()
            if role in ("system", "developer"):
                messages.append(
                    {
                        "role": "system",
                        "content": _text_of(
                            item.get("content", ""), f"{path}.content", images=False
                        ),
                    }
                )
            elif role == "user":
                messages.append(
                    {
                        "role": "user",
                        "content": _text_of(
                            item.get("content", ""), f"{path}.content", images=True
                        ),
                    }
                )
            else:
                raise _refuse(f"{path}.role", f"{role} role")
        elif kind == "reasoning":
            if (
                item.get("encryptedContent") is not None
                or item.get("providerState") is not None
                or any(
                    _obj(part).get("providerState") is not None
                    for part in _arr(item.get("content"))
                )
            ):
                raise _refuse(path, "reasoning carrying another provider's replay state")
            content = "".join(str(_obj(part).get("text", "")) for part in _arr(item.get("content")))
            summary = "\n\n".join(
                str(_obj(part).get("text", "")) for part in _arr(item.get("summary"))
            )
            target = turn(group)
            if content:
                target.content.append({"type": "thinking", "thinking": content})
            if summary:
                target.plan.append(summary)
        elif kind == "function_call":
            if item.get("providerState") is not None:
                raise _refuse(
                    f"{path}.providerState",
                    "tool call replay state",
                    "Cohere's tool calls carry no provider replay state.",
                )
            turn(group).calls.append(
                {
                    "id": item["callId"],
                    "type": "function",
                    "function": {"name": item["name"], "arguments": item.get("arguments", "")},
                }
            )
        elif kind == "function_call_output":
            flush()
            output = item.get("output", "")
            content = _text_of(output, f"{path}.output", images=False)
            # A result goes as text blocks: Cohere reads a bare string as a JSON object.
            blocks: list[Json] = (
                [{"type": "text", "text": content}] if isinstance(content, str) else content
            )
            if item.get("isError") is True:
                # Cohere has no error flag either, so a failed result says so as it does on Chat.
                text = "".join(block["text"] for block in blocks)
                blocks = [{"type": "text", "text": failed_result_text(text)}]
            messages.append({"role": "tool", "tool_call_id": item["callId"], "content": blocks})
        else:
            raise _refuse(path, f"{kind} input item")
    flush()
    return messages


def encode(request: Json, *, stream: bool) -> Json:
    """The Cohere body for an admitted request; anything without a carrier is refused."""
    body: Json = {"model": request["model"], "messages": _messages(request)}
    for field, wire in (
        ("temperature", "temperature"),
        ("topP", "p"),
        ("topK", "k"),
        ("maxOutputTokens", "max_tokens"),
        ("seed", "seed"),
        ("frequencyPenalty", "frequency_penalty"),
        ("presencePenalty", "presence_penalty"),
    ):
        if request.get(field) is not None:
            body[wire] = request[field]
    stop = request.get("stop")
    if stop is not None:
        body["stop_sequences"] = [stop] if isinstance(stop, str) else list(stop)
    tools = _items(request.get("tools"))
    if tools:
        encoded: list[Json] = []
        for tool in tools:
            function: Json = {"name": tool["name"]}
            if tool.get("description") is not None:
                function["description"] = tool["description"]
            function["parameters"] = tool.get("parameters") or {"type": "object", "properties": {}}
            encoded.append({"type": "function", "function": function})
        body["tools"] = encoded
        if any(tool.get("strict") is True for tool in tools):
            body["strict_tools"] = True
    choice = request.get("toolChoice")
    if choice == "required":
        body["tool_choice"] = "REQUIRED"
    elif choice == "none":
        body["tool_choice"] = "NONE"
    elif choice not in (None, "auto"):
        raise _refuse(
            "$.toolChoice", "named tool choice", "Cohere takes tool_choice REQUIRED or NONE only."
        )
    text_format = _obj(request.get("text")).get("format")
    if is_object(text_format):
        if text_format.get("type") in ("text", "json_object"):
            body["response_format"] = {"type": text_format["type"]}
        elif text_format.get("type") == "json_schema":
            body["response_format"] = {
                "type": "json_object",
                "json_schema": text_format.get("schema"),
            }
        else:
            raise _refuse("$.text.format", f"{text_format.get('type')} response format")
    reasoning = _obj(request.get("reasoning"))
    if reasoning.get("budgetTokens") is not None:
        body["thinking"] = {"type": "enabled", "token_budget": reasoning["budgetTokens"]}
    elif reasoning.get("effort") == "none":
        body["thinking"] = {"type": "disabled"}
    native = _obj(_obj(_obj(request.get("providerOptions")).get("other")).get(PROVIDER))
    for key, value in native.items():
        if key not in NATIVE_OPTIONS:
            raise _refuse(f"$.providerOptions.other.{PROVIDER}.{key}", f"native field {key}")
        body[key] = copy.deepcopy(value)
    if stream:
        body["stream"] = True
    return body


# ── Response ────────────────────────────────────────────────────────────

FINISH_REASONS = {
    "COMPLETE": "stop",
    "STOP_SEQUENCE": "stop",
    "MAX_TOKENS": "length",
    "TOOL_CALL": "tool_calls",
    "ERROR": "error",
    "TIMEOUT": "error",
}


def _termination(native: Any) -> Json:
    if not isinstance(native, str):
        raise ValueError("$.finish_reason: expected a string")
    return {"reason": FINISH_REASONS.get(native, "unknown"), "nativeReason": native}


def _status(termination: Json) -> str:
    reason = termination["reason"]
    if reason == "error":
        return "failed"
    if reason in ("length", "content_filter"):
        return "incomplete"
    return "completed"


def _count(value: Any, path: str) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError(f"{path}: expected a non-negative integer")
    return value


def usage(raw: Any) -> Json | None:
    """Cohere's ``tokens`` are what the model read and wrote; ``billed_units`` is billing."""
    if raw is None:
        return None
    if not is_object(raw):
        raise ValueError("$.usage: expected an object")
    tokens = object_value(raw.get("tokens"))
    inp = _count(tokens.get("input_tokens"), "$.usage.tokens.input_tokens")
    out = _count(tokens.get("output_tokens"), "$.usage.tokens.output_tokens")
    cached = _count(raw.get("cached_tokens"), "$.usage.cached_tokens")
    if inp is None or out is None:
        return None
    value: Json = {"inputTokens": inp, "outputTokens": out}
    if cached is not None:
        value["cachedTokens"] = cached
    return normalize_provider_usage(value, PROFILE)


def _citations(citations: Sequence[Any]) -> Json | None:
    return (
        {COHERE_CHAT_EXTENSION: {"citations": copy.deepcopy(list(citations))}}
        if citations
        else None
    )


def _blocks(raw: Any) -> list[tuple[str, str]]:
    if raw is None:
        return []
    if isinstance(raw, str):
        return [("text", raw)] if raw else []
    if not is_array(raw):
        raise ValueError("$.message.content: expected a content block list")
    blocks: list[tuple[str, str]] = []
    for index, entry in enumerate(raw):
        block = _obj(entry)
        kind = block.get("type")
        field = {"text": "text", "thinking": "thinking"}.get(str(kind))
        if field is None or not isinstance(block.get(field), str):
            raise ValueError(f"$.message.content[{index}]: unsupported Cohere content block")
        blocks.append((field, block[field]))
    return blocks


def _id(kind: str) -> str:
    return create_canonical_id_generator().next(canonical_item_id_kind(kind))


def decode_response(raw: Json, provider: str, model: str) -> CanonicalResponse:
    if not isinstance(raw.get("id"), str):
        raise ValueError("$.id: expected a string")
    message = raw.get("message")
    if not is_object(message):
        raise ValueError("$.message: expected an object")
    if message.get("role") not in (None, "assistant"):
        raise ValueError('$.message.role: expected "assistant"')
    assistant_id = "msg_" + uuid.uuid4().hex
    output: list[Json] = []
    # Consecutive blocks of one kind are one item, as the stream reads them.
    runs: list[list[str]] = []
    for kind, text in _blocks(message.get("content")):
        if not text:
            continue
        if runs and runs[-1][0] == kind:
            runs[-1][1] += text
        else:
            runs.append([kind, text])
    for kind, text in runs:
        if kind == "text":
            output.append(
                {
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": text, "annotations": []}],
                }
            )
        else:
            output.append(
                {
                    "type": "reasoning",
                    "content": [{"type": "reasoning_text", "text": text}],
                    "summary": [],
                }
            )
    plan = message.get("tool_plan")
    if plan is not None:
        if not isinstance(plan, str):
            raise ValueError("$.message.tool_plan: expected a string")
        if plan:
            output.append(
                {
                    "type": "reasoning",
                    "content": [],
                    "summary": [{"type": "summary_text", "text": plan}],
                }
            )
    calls = message.get("tool_calls")
    if calls is not None:
        if not is_array(calls):
            raise ValueError("$.message.tool_calls: expected a list")
        seen: set[str] = set()
        for index, call in enumerate(calls):
            at = f"$.message.tool_calls[{index}]"
            if not is_object(call) or call.get("type") not in (None, "function"):
                raise ValueError(f"{at}: expected a function call")
            call_id, function = call.get("id"), call.get("function")
            if (
                not isinstance(call_id, str)
                or not is_object(function)
                or not isinstance(function.get("name"), str)
            ):
                raise ValueError(f"{at}: expected an id and a function name")
            if call_id in seen:
                raise ValueError(f"{at}.id repeats a tool call id")
            seen.add(call_id)
            arguments = function.get("arguments")
            if arguments is not None and not isinstance(arguments, str):
                raise ValueError(f"{at}.function.arguments: expected a string")
            output.append(
                {
                    "type": "function_call",
                    "callId": call_id,
                    "callIdSource": "provider",
                    "name": function["name"],
                    "arguments": arguments or "",
                }
            )
    for item in output:
        item.update(
            {
                "id": _id(item["type"]),
                "idSource": "router",
                "assistantMessageId": assistant_id,
                "status": "completed",
            }
        )
    citations = message.get("citations")
    if citations is not None and not isinstance(citations, list):
        raise ValueError("$.message.citations: expected a list")
    termination = _termination(raw.get("finish_reason"))
    values: Json = {
        "object": "response",
        "id": "resp_" + uuid.uuid4().hex,
        "providerResponseId": raw["id"],
        "provider": provider,
        "model": model,
        "createdAt": int(time.time()),
        "status": _status(termination),
        "output": output,
        "termination": termination,
    }
    decoded_usage = usage(raw.get("usage"))
    if decoded_usage is not None:
        values["usage"] = decoded_usage
    unknown = UnknownMembers()
    unknown.note(raw, COHERE_PLACES)
    if extensions := {**(_citations(_arr(citations)) or {}), **unknown.extension()}:
        values["extensions"] = extensions
    return CanonicalResponse.model_validate(values)


def decode_invocation(raw: Json, provider: str, model: str) -> ModelInvocationResult:
    return ModelInvocationResult(
        responses=[decode_response(raw, provider, model)],
        coordinates=[{"responseIndex": 0, "inputIndex": 0, "candidateIndex": 0}],
    )


# ── Stream ──────────────────────────────────────────────────────────────


_EVENTS = frozenset(
    "message-start content-start content-delta content-end tool-plan-delta tool-call-start "
    "tool-call-delta tool-call-end citation-start citation-end debug message-end".split()
)


class CohereStream:
    """Decodes Cohere's named SSE events into canonical stream events."""

    dialect = COHERE

    def __init__(self, provider: str, model: str) -> None:
        self.provider, self.model = provider, model
        self.response_id = "resp_" + uuid.uuid4().hex
        self.assistant_id = "msg_" + uuid.uuid4().hex
        self.created_at = int(time.time())
        self.provider_response_id: str | None = None
        self.sequence = 0
        self.output: list[Json] = []
        self.active: Json | None = None
        self.tools: dict[int, Json] = {}
        self.call_ids: set[str] = set()
        self.citations: list[Any] = []
        self.termination: Json | None = None
        self.final_usage: Json | None = None
        self.error: str | None = None
        self.unknown = UnknownMembers()
        # Events nobody has named that came before message-start.
        self.early: list[Json] = []

    def _event(self, value: Json) -> ModelStreamEvent:
        value = {**value, "sequenceNumber": self.sequence, "responseId": self.response_id}
        self.sequence += 1
        return ModelStreamEvent.model_validate(
            {"responseIndex": 0, "inputIndex": 0, "candidateIndex": 0, "event": value}
        )

    def _unknown_event(self, packet: Json) -> ModelStreamEvent:
        return self._event(
            {
                "type": "opaque",
                "dialect": COHERE,
                "nativeType": packet["type"],
                "data": copy.deepcopy(packet),
            }
        )

    def _base_response(self, status: str) -> Json:
        return {
            "object": "response",
            "id": self.response_id,
            "providerResponseId": self.provider_response_id,
            "provider": self.provider,
            "model": self.model,
            "createdAt": self.created_at,
            "status": status,
            "output": copy.deepcopy(self.output),
        }

    def _close(self, out: list[ModelStreamEvent]) -> None:
        part = self.active
        if part is None:
            return
        self.active = None
        item, index, text = part["item"], part["outputIndex"], part["text"]
        if part["kind"] == "plan":
            summary = {"type": "summary_text", "text": text}
            out.append(
                self._event(
                    {
                        "type": "response.reasoning_summary_text.done",
                        "itemId": item["id"],
                        "outputIndex": index,
                        "contentIndex": 0,
                        "summaryIndex": 0,
                        "text": text,
                    }
                )
            )
            out.append(
                self._event(
                    {
                        "type": "response.reasoning_summary_part.done",
                        "itemId": item["id"],
                        "outputIndex": index,
                        "summaryIndex": 0,
                        "part": summary,
                    }
                )
            )
            done = {**item, "status": "completed", "summary": [summary]}
        else:
            text_part: Json = (
                {"type": "output_text", "text": text, "annotations": []}
                if part["kind"] == "text"
                else {"type": "reasoning_text", "text": text}
            )
            delta_type = (
                "response.output_text.done"
                if part["kind"] == "text"
                else "response.reasoning_text.done"
            )
            out.append(
                self._event(
                    {
                        "type": delta_type,
                        "itemId": item["id"],
                        "outputIndex": index,
                        "contentIndex": 0,
                        "text": text,
                    }
                )
            )
            out.append(
                self._event(
                    {
                        "type": "response.content_part.done",
                        "itemId": item["id"],
                        "outputIndex": index,
                        "contentIndex": 0,
                        "part": text_part,
                    }
                )
            )
            done = {**item, "status": "completed", "content": [text_part]}
        self.output[index] = done
        out.append(
            self._event({"type": "response.output_item.done", "outputIndex": index, "item": done})
        )

    def _open(self, kind: str, native_index: int | None, out: list[ModelStreamEvent]) -> None:
        self._close(out)
        index = len(self.output)
        base = {
            "idSource": "router",
            "assistantMessageId": self.assistant_id,
            "status": "in_progress",
        }
        empty: Json = (
            {"type": "output_text", "text": "", "annotations": []}
            if kind == "text"
            else {"type": "reasoning_text", "text": ""}
        )
        # A text or thinking item opens holding its empty part, as TypeScript's decoder emits it.
        if kind == "text":
            item: Json = {
                "type": "message",
                "id": _id("message"),
                "role": "assistant",
                "content": [copy.deepcopy(empty)],
                **base,
            }
        else:
            item = {
                "type": "reasoning",
                "id": _id("reasoning"),
                "content": [] if kind == "plan" else [copy.deepcopy(empty)],
                "summary": [],
                **base,
            }
        self.output.append(item)
        self.active = {
            "kind": kind,
            "index": native_index,
            "outputIndex": index,
            "item": item,
            "text": "",
        }
        out.append(
            self._event({"type": "response.output_item.added", "outputIndex": index, "item": item})
        )
        if kind == "plan":
            out.append(
                self._event(
                    {
                        "type": "response.reasoning_summary_part.added",
                        "itemId": item["id"],
                        "outputIndex": index,
                        "summaryIndex": 0,
                        "part": {"type": "summary_text", "text": ""},
                    }
                )
            )
        else:
            out.append(
                self._event(
                    {
                        "type": "response.content_part.added",
                        "itemId": item["id"],
                        "outputIndex": index,
                        "contentIndex": 0,
                        "part": empty,
                    }
                )
            )

    def _append(
        self, kind: str, native_index: int | None, text: str, out: list[ModelStreamEvent]
    ) -> None:
        active = self.active
        if (
            active is None
            or active["kind"] != kind
            or (kind != "plan" and active["index"] != native_index)
        ):
            self._open(kind, native_index, out)
        part = self.active
        assert part is not None
        part["text"] += text
        item, index = part["item"], part["outputIndex"]
        if kind == "plan":
            out.append(
                self._event(
                    {
                        "type": "response.reasoning_summary_text.delta",
                        "itemId": item["id"],
                        "outputIndex": index,
                        "contentIndex": 0,
                        "summaryIndex": 0,
                        "delta": text,
                    }
                )
            )
        else:
            delta_type = (
                "response.output_text.delta" if kind == "text" else "response.reasoning_text.delta"
            )
            out.append(
                self._event(
                    {
                        "type": delta_type,
                        "itemId": item["id"],
                        "outputIndex": index,
                        "contentIndex": 0,
                        "delta": text,
                    }
                )
            )

    @staticmethod
    def _index(packet: Json) -> int:
        index = packet.get("index")
        if isinstance(index, bool) or not isinstance(index, int) or index < 0:
            raise ValueError("$.index: expected a non-negative integer")
        return index

    @staticmethod
    def _message(packet: Json) -> Json:
        delta = object_value(packet.get("delta"))
        message = object_value(delta.get("message"))
        return message

    def feed(self, packet: Json, event: str | None = None) -> list[ModelStreamEvent]:
        kind = packet.get("type")
        if not isinstance(kind, str):
            raise ValueError("$.type: expected a string")
        if self.termination is not None:
            raise ValueError(f"$.type: {kind} after message-end")
        out: list[ModelStreamEvent] = []
        if kind not in _EVENTS:
            if carries_content(COHERE, kind):
                raise ValueError(f"$.type: unsupported Cohere content event {json.dumps(kind)}")
            if self.provider_response_id is None:
                self.early.append(packet)
            else:
                out.append(self._unknown_event(packet))
            return out
        if kind != "message-start" and self.provider_response_id is None and kind != "debug":
            raise ValueError(f"$.type: {kind} before message-start")
        self.unknown.note(packet, COHERE_PLACES)
        if kind == "message-start":
            if self.provider_response_id is not None:
                raise ValueError("$.type: a second message-start")
            if not isinstance(packet.get("id"), str):
                raise ValueError("$.id: expected a string")
            self.provider_response_id = packet["id"]
            out.append(
                self._event(
                    {"type": "response.created", "response": self._base_response("in_progress")}
                )
            )
            out.extend(self._unknown_event(early) for early in self.early)
            self.early.clear()
        elif kind in ("content-start", "content-delta"):
            content = self._message(packet).get("content")
            if not is_object(content):
                raise ValueError("$.delta.message.content: expected an object")
            index = self._index(packet)
            if kind == "content-start":
                block = content.get("type", "text")
                if block not in ("text", "thinking"):
                    raise ValueError("$.delta.message.content.type: unsupported Cohere content")
                self._open(block, index, out)
                initial = content.get(block)
                if isinstance(initial, str) and initial:
                    self._append(block, index, initial, out)
            else:
                for block in ("thinking", "text"):
                    value = content.get(block)
                    if isinstance(value, str) and value:
                        self._append(block, index, value, out)
        elif kind == "content-end":
            active = self.active
            if (
                active is not None
                and active["kind"] != "plan"
                and active["index"] == self._index(packet)
            ):
                self._close(out)
        elif kind == "tool-plan-delta":
            plan = self._message(packet).get("tool_plan")
            if isinstance(plan, str) and plan:
                self._append("plan", None, plan, out)
        elif kind == "tool-call-start":
            self._close(out)
            index = self._index(packet)
            if index in self.tools:
                raise ValueError(f"$.index: tool call {index} started twice")
            call = self._message(packet).get("tool_calls")
            if not is_object(call) or call.get("type") not in (None, "function"):
                raise ValueError("$.delta.message.tool_calls: expected a function call")
            function = call.get("function")
            if (
                not isinstance(call.get("id"), str)
                or not is_object(function)
                or not isinstance(function.get("name"), str)
            ):
                raise ValueError("$.delta.message.tool_calls: expected an id and a function name")
            # Calls are correlated by their provider id, so a repeat is refused before emitting.
            if call["id"] in self.call_ids:
                raise ValueError("$.delta.message.tool_calls.id repeats a tool call id")
            self.call_ids.add(call["id"])
            item: Json = {
                "type": "function_call",
                "id": _id("function_call"),
                "idSource": "router",
                "assistantMessageId": self.assistant_id,
                "status": "in_progress",
                "callId": call["id"],
                "callIdSource": "provider",
                "name": function["name"],
                "arguments": "",
            }
            output_index = len(self.output)
            self.output.append(item)
            self.tools[index] = {"outputIndex": output_index, "ended": False}
            out.append(
                self._event(
                    {
                        "type": "response.output_item.added",
                        "outputIndex": output_index,
                        "item": item,
                    }
                )
            )
            self._arguments(index, function.get("arguments"), out)
        elif kind == "tool-call-delta":
            index = self._index(packet)
            call = self._message(packet).get("tool_calls")
            function = call.get("function") if is_object(call) else None
            if not is_object(function):
                raise ValueError("$.delta.message.tool_calls.function: expected an object")
            self._arguments(index, function.get("arguments"), out)
        elif kind == "tool-call-end":
            index = self._index(packet)
            tool = self.tools.get(index)
            if tool is None or tool["ended"]:
                raise ValueError("$.index: tool-call-end for no open tool call")
            tool["ended"] = True
            item: Json = {**self.output[tool["outputIndex"]], "status": "completed"}
            self.output[tool["outputIndex"]] = item
            out.append(
                self._event(
                    {
                        "type": "response.function_call_arguments.done",
                        "itemId": item["id"],
                        "outputIndex": tool["outputIndex"],
                        "name": item["name"],
                        "value": item["arguments"],
                    }
                )
            )
            out.append(
                self._event(
                    {
                        "type": "response.output_item.done",
                        "outputIndex": tool["outputIndex"],
                        "item": item,
                    }
                )
            )
        elif kind == "citation-start":
            citation = self._message(packet).get("citations")
            if citation is not None:
                if not is_object(citation):
                    raise ValueError("$.delta.message.citations: expected an object")
                self.citations.append(copy.deepcopy(citation))
        elif kind in ("citation-end", "debug"):
            pass
        else:  # message-end
            delta = object_value(packet.get("delta"))
            error = delta.get("error")
            if isinstance(error, str) and error:
                self.error = error
            reason = delta.get("finish_reason")
            # A reported error ends the response as failed, whatever finish reason rides beside it.
            if self.error is not None:
                self.termination = {
                    "reason": "error",
                    **({"nativeReason": reason} if isinstance(reason, str) else {}),
                }
            else:
                self.termination = _termination(reason)
            self.final_usage = usage(delta.get("usage"))
        return out

    def _arguments(self, index: int, arguments: Any, out: list[ModelStreamEvent]) -> None:
        tool = self.tools.get(index)
        if tool is None or tool["ended"]:
            raise ValueError("$.index: tool-call-delta for no open tool call")
        if arguments is None or arguments == "":
            return
        if not isinstance(arguments, str):
            raise ValueError("$.delta.message.tool_calls.function.arguments: expected a string")
        item: Json = self.output[int(tool["outputIndex"])]
        item["arguments"] += arguments
        out.append(
            self._event(
                {
                    "type": "response.function_call_arguments.delta",
                    "itemId": item["id"],
                    "outputIndex": tool["outputIndex"],
                    "delta": arguments,
                }
            )
        )

    def terminate(self) -> None:
        """Cohere's live stream may close with `data: [DONE]`, accepted after message-end only."""
        if self.termination is None:
            raise ValueError("$.data: [DONE] before message-end")

    def finish(self) -> list[ModelStreamEvent]:
        if self.provider_response_id is None:
            raise ValueError("Cohere stream ended before message-start")
        if self.termination is None:
            raise ValueError("Cohere stream ended before message-end")
        out: list[ModelStreamEvent] = []
        self._close(out)
        if any(not tool["ended"] for tool in self.tools.values()):
            raise ValueError("Cohere stream ended with a tool call still open")
        status = _status(self.termination)
        response = {
            **self._base_response(status),
            "completedAt": int(time.time()),
            "termination": self.termination,
        }
        if self.final_usage is not None:
            response["usage"] = self.final_usage
        if extensions := {**(_citations(self.citations) or {}), **self.unknown.extension()}:
            response["extensions"] = extensions
        if self.error is not None:
            response["error"] = {"code": "provider_error", "message": self.error}
        terminal = {"failed": "response.failed", "incomplete": "response.incomplete"}.get(
            status, "response.completed"
        )
        out.append(self._event({"type": terminal, "response": response}))
        return out


__all__ = [
    "COHERE",
    "COHERE_CHAT_EXTENSION",
    "PROFILE",
    "CohereStream",
    "analyze",
    "decode_invocation",
    "decode_response",
    "encode",
    "usage",
]
