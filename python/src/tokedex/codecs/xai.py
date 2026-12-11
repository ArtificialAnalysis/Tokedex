"""xAI Responses protocol preparation using generated admission rules."""

from __future__ import annotations

import json
import re
from typing import Any

from tokedex.codecs.custom_tools import prepare_xai_custom_tools
from tokedex.core._internal.json import array_value, is_array, is_object
from tokedex.core.ir import FidelityIssue

Json = dict[str, Any]


def xai_reasoning_origin(item: Json) -> bool:
    """Recognize xAI identity even when the public decoder made an OpenAI reference."""
    if item["type"] not in {"reasoning", "item_reference"}:
        return False
    if str(item.get("id", "")).startswith("rs_xai_"):
        return True
    state: Json = item.get("providerState", [{}])[0] if item["type"] == "reasoning" else {}
    return state.get("type") == "openai.reasoning" and str(state.get("itemId", "")).startswith(
        "rs_xai_"
    )


def xai_reasoning_reference(item: Json) -> bool:
    """An identity-only reference, not an empty or opaque encrypted-state carrier."""
    if item["type"] != "reasoning" or not xai_reasoning_origin(item):
        return False
    state = item.get("providerState", [{}])[0]
    encrypted = item.get("encryptedContent")
    return (
        not state or state["type"] == "openai.reasoning" and "encryptedContent" not in state
    ) and (not isinstance(encrypted, str) or not encrypted)


def normalized_xai_error_body(text: str) -> str:
    scrubbed = re.sub(
        r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}",
        "<id>",
        text,
        flags=re.IGNORECASE,
    )
    try:
        body: Any = json.loads(scrubbed)
    except ValueError:
        return scrubbed
    if not is_object(body) or not isinstance(body.get("error"), str):
        return scrubbed
    return json.dumps(
        {
            "error": {
                "message": body["error"],
                **({"code": body["code"]} if isinstance(body.get("code"), str) else {}),
            }
        },
        ensure_ascii=False,
        separators=(",", ":"),
    )


def prepare_xai_request(request: Json, profile: Json) -> tuple[Json, set[str], list[FidelityIssue]]:
    value = prepare_xai_custom_tools(request)
    features: set[str] = set()
    issues: list[FidelityIssue] = []

    def refuse(path: str, feature: str) -> None:
        issues.append(
            FidelityIssue(
                code="provider.fidelity.xai.unsupported",
                path=path,
                feature=feature,
                reason="xAI Responses has no native carrier for this control.",
            )
        )

    # Best effort tells the model a grammar the string function can't enforce; strict refuses it.
    if request.get("fidelity", "strict") != "best_effort":
        for index, tool in enumerate(array_value(request.get("tools"))):
            tool_format = tool.get("format")
            if (
                tool.get("type") == "custom"
                and is_object(tool_format)
                and tool_format.get("type") == "grammar"
            ):
                issues.append(
                    FidelityIssue(
                        code="provider.fidelity.xai.unsupported",
                        path=f"$.tools[{index}].format",
                        feature="grammar-constrained custom tool",
                        reason="A string function argument cannot enforce the custom tool grammar.",
                    )
                )

    def drop(feature: str) -> None:
        if feature in features:
            return
        features.add(feature)
        rule = next(rule for rule in profile["degradations"] if rule["source"] == feature)
        issues.append(
            FidelityIssue(
                code=rule["code"], path=rule["path"], feature=rule["feature"], reason=rule["reason"]
            )
        )

    def notice(code: str, path: str, feature: str, reason: str) -> None:
        issues.append(
            FidelityIssue(
                code="provider.xai." + code,
                path=path,
                feature=feature,
                fidelity="native",
                reason=reason,
                provider_profile_id=profile["id"],
            )
        )

    for key in ("prompt", "conversation", "previousResponseId", "audio"):
        if request.get(key) is not None:
            refuse("$." + key, key)
    if request.get("background") is True:
        refuse("$.background", "background response")
    elif request.get("background") is False:
        value.pop("background", None)
    if any(modality != "text" for modality in array_value(request.get("modalities"))):
        refuse("$.modalities", "audio output")
    reasoning: Json = value.get("reasoning") or Json()
    for field, feature in (
        ("budgetTokens", "reasoning token budget"),
        ("includeThoughts", "Google thought-summary inclusion"),
    ):
        if field in reasoning:
            refuse("$.reasoning." + field, feature)
    if reasoning.get("context") is not None:
        refuse("$.reasoning.context", "reasoning context control")
    if reasoning.get("mode") not in (None, "standard"):
        refuse("$.reasoning.mode", "reasoning mode")
    for index, include in enumerate(request.get("include") or []):
        if include not in {"reasoning.encrypted_content", "message.output_text.logprobs"}:
            refuse(f"$.include[{index}]", "unsupported included result")
    if request.get("metadata") is not None:
        drop("xai.metadata")
        value.pop("metadata", None)
    if request.get("maxOutputTokens") is not None:
        notice(
            "max_output_tokens_not_enforced",
            "$.maxOutputTokens",
            "maximum output tokens",
            "xAI accepts max_output_tokens but does not hold a response to it as a hard cap.",
        )
    if (request.get("text") or Json()).get("verbosity") is not None:
        notice(
            "text_verbosity_ignored",
            "$.text.verbosity",
            "text verbosity",
            "xAI Responses accepts text.verbosity but ignores it.",
        )
    if "summary" in reasoning:
        if reasoning["summary"] in (None, "concise"):
            drop("xai.reasoning_summary")
        reasoning.pop("summary")
    if request.get("truncation") == "auto":
        notice(
            "truncation_ignored",
            "$.truncation",
            "automatic truncation",
            "xAI Responses accepts truncation but never truncates.",
        )
    if (request.get("providerOptions") or Json()).get("openai", {}).get(
        "safetyIdentifier"
    ) is not None:
        notice(
            "safety_identifier_ignored",
            "$.providerOptions.openai.safetyIdentifier",
            "safety identifier",
            "xAI Responses accepts safety_identifier but ignores it.",
        )
    if request.get("maxToolCalls") is not None:
        notice(
            "max_tool_calls_ignored",
            "$.maxToolCalls",
            "maximum tool calls",
            "xAI Responses accepts max_tool_calls but ignores it.",
        )
    if (request.get("logprobs") or Json()).get(
        "enabled"
    ) is True or "message.output_text.logprobs" in (request.get("include") or []):
        notice(
            "logprobs_ignored",
            "$.logprobs",
            "token log probabilities",
            "xAI Responses accepts logprob requests but returns no log probabilities.",
        )
    if request.get("serviceTier") in {"flex", "auto"}:
        notice(
            "service_tier_ignored",
            "$.serviceTier",
            "flex or auto service tier",
            "xAI accepts the flex and auto tiers and serves both on its default tier.",
        )
    cache: Json = value.get("promptCache") or Json()
    if any(cache.get(key) is not None for key in ("retention", "mode", "ttl")):
        drop("xai.prompt_cache_options")
    if cache.get("key") is not None:
        value["promptCache"] = {"key": cache["key"]}
    else:
        value.pop("promptCache", None)
    if request.get("store") is True:
        notice(
            "store_sent_false",
            "$.store",
            "response storage",
            "The router keeps xAI responses stateless and sends store false; "
            "xAI also answers store true with store false on a zero-retention account.",
        )
    if is_array(value.get("input")):
        retained: list[Json] = []
        for index, item in enumerate(value["input"]):
            foreign = item["type"] in {"compaction", "context_compaction"}
            if item["type"] == "reasoning" and not xai_reasoning_reference(item):
                state = array_value(item.get("providerState"))
                foreign |= (
                    state[0]["type"] != "xai.reasoning"
                    if state
                    else bool(item.get("encryptedContent"))
                )
            if foreign:
                drop("xai.foreign_reasoning_state")
            elif item["type"] not in {
                "message",
                "reasoning",
                "function_call",
                "function_call_output",
            }:
                issues.append(
                    FidelityIssue(
                        code="provider.fidelity.xai.unsupported",
                        path=f"$.input[{index}]",
                        feature=item["type"] + " item",
                        reason=(
                            "xAI Responses here replays messages, reasoning "
                            "and function calls only."
                        ),
                    )
                )
            else:
                if xai_reasoning_reference(item):
                    item = {
                        key: child
                        for key, child in item.items()
                        if key not in {"id", "idSource", "providerState", "encryptedContent"}
                    }
                retained.append(item)
        value["input"] = retained
    # Govern native extension controls before any raw body merge can occur.
    for carrier, path in (
        (value, "$"),
        (reasoning, "$.reasoning"),
        (value.get("text") or Json(), "$.text"),
    ):
        extension = carrier.get("extensions", {}).get("openai.responses")
        if not is_object(extension):
            continue
        for key in list(extension):
            if path == "$" and key == "metadata":
                drop("xai.metadata")
                extension.pop(key)
            elif path == "$" and key in {"prompt_cache_retention", "prompt_cache_options"}:
                drop("xai.prompt_cache_options")
                extension.pop(key)
            elif key in {
                "background",
                "prompt",
                "conversation",
                "previous_response_id",
                "modalities",
                "audio",
                "include",
                "input",
                "tools",
                "tool_choice",
                "reasoning",
                "text",
                "stream_options",
                "prompt_cache_key",
                "service_tier",
                "summary",
                "context",
                "mode",
                "effort",
                "budget_tokens",
                "format",
            }:
                refuse(
                    path + ".extensions.openai.responses." + key,
                    "raw control must use its typed field",
                )
    if (request.get("streamOptions") or Json()).get("includeObfuscation") is True:
        notice(
            "stream_obfuscation_ignored",
            "$.streamOptions.includeObfuscation",
            "stream obfuscation",
            "xAI Responses accepts stream_options.include_obfuscation but never adds "
            "obfuscation to its stream events.",
        )
    if "reasoning.encrypted_content" not in (request.get("include") or []):
        notice(
            "reasoning_state_withheld",
            "$.include",
            "encrypted reasoning",
            "xAI returns encrypted reasoning whether or not it is asked for; "
            "the router passes it on only to a request whose include names "
            "reasoning.encrypted_content, so without it the model does not see "
            "its earlier reasoning on the next turn.",
        )
    value["store"] = False
    return value, features, issues
