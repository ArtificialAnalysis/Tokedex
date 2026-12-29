"""xAI Responses protocol preparation using generated admission rules."""

from __future__ import annotations

import json
import re
from typing import Any

from tokedex.codecs.custom_tools import prepare_xai_custom_tools
from tokedex.codecs.input_sources import source_parts
from tokedex.codecs.request_issues import item_status_issues, names_caller
from tokedex.core._internal.json import array_value, is_array, is_object, object_value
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


# What xAI takes and ignores, by the wire field that asks for it: the notice's code, path, feature
# and reason.
_NOTICES: dict[str, tuple[str, str, str, str]] = {
    "max_output_tokens": (
        "max_output_tokens_not_enforced",
        "$.maxOutputTokens",
        "maximum output tokens",
        "xAI accepts max_output_tokens but does not hold a response to it as a hard cap.",
    ),
    "verbosity": (
        "text_verbosity_ignored",
        "$.text.verbosity",
        "text verbosity",
        "xAI Responses accepts text.verbosity but ignores it.",
    ),
    "truncation": (
        "truncation_ignored",
        "$.truncation",
        "automatic truncation",
        "xAI Responses accepts truncation but never truncates.",
    ),
    "safety_identifier": (
        "safety_identifier_ignored",
        "$.providerOptions.openai.safetyIdentifier",
        "safety identifier",
        "xAI Responses accepts safety_identifier but ignores it.",
    ),
    "max_tool_calls": (
        "max_tool_calls_ignored",
        "$.maxToolCalls",
        "maximum tool calls",
        "xAI Responses accepts max_tool_calls but ignores it.",
    ),
    "top_logprobs": (
        "logprobs_ignored",
        "$.logprobs",
        "token log probabilities",
        "xAI Responses accepts logprob requests but returns no log probabilities.",
    ),
    "store": (
        "store_sent_false",
        "$.store",
        "response storage",
        "The router keeps xAI responses stateless and sends store false; "
        "xAI also answers store true with store false on a zero-retention account.",
    ),
}
# The raw extension fields xAI is not sent, and the profile's rule for each loss.
_RAW_DROPS = {
    "metadata": "xai.metadata",
    "prompt_cache_retention": "xai.prompt_cache_options",
    "prompt_cache_options": "xai.prompt_cache_options",
}


def without_raw_drops(request: Json) -> Json:
    """The request without the raw extension fields xAI is not sent, for the checks they'd fail."""
    extensions: Json = request.get("extensions") or Json()
    raw = extensions.get("openai.responses")
    if not is_object(raw):
        return request
    kept = {key: value for key, value in raw.items() if key not in _RAW_DROPS}
    return {**request, "extensions": {**extensions, "openai.responses": kept}}


def prepare_xai_request(
    request: Json, profile: Json, policy: str
) -> tuple[Json, set[str], list[FidelityIssue]]:
    value = prepare_xai_custom_tools(request)
    features: set[str] = set()
    issues: list[FidelityIssue] = []

    def refuse(
        path: str,
        feature: str,
        reason: str = "xAI Responses has no native carrier for this control.",
    ) -> None:
        issues.append(
            FidelityIssue(
                code="provider.fidelity.xai.unsupported", path=path, feature=feature, reason=reason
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
        code = "provider.xai." + code
        # Told once, however it was asked for.
        if any(issue.code == code for issue in issues):
            return
        issues.append(
            FidelityIssue(
                code=code,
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
    best_effort = policy == "best_effort"
    choice = request.get("toolChoice")
    names: set[str] = set()
    for index, tool in enumerate(array_value(request.get("tools"))):
        kind = tool["type"]
        if kind in {"function", "custom"}:
            # A custom tool's calls come back as function calls, told apart by name.
            if tool["name"] in names:
                refuse(
                    f"$.tools[{index}].name",
                    "tool name declared twice",
                    "xAI tells a custom tool's calls from a function's by name alone.",
                )
            names.add(tool["name"])
            raw = object_value(object_value(tool.get("extensions")).get("openai.responses"))
            for key in [
                key for key, value in raw.items() if kind == "custom" and value is not None
            ]:
                refuse(
                    f"$.tools[{index}].extensions.openai.responses.{key}",
                    f"raw Responses field {key}",
                    "xAI is sent a custom tool as a function, which has no place for this field.",
                )
        elif not (best_effort and tool == {"type": "web_search"} and choice in (None, "auto")):
            refuse(
                f"$.tools[{index}]",
                f"{kind} tool",
                "xAI Responses here serves functions, translated custom tools and automatic "
                "web search at best effort.",
            )
    if is_object(choice) and choice["type"] not in {"function", "custom"}:
        refuse(
            "$.toolChoice",
            f"{choice['type']} tool choice",
            "xAI Responses accepts auto, none, required or one named function.",
        )
    # xAI refuses an auto choice and the parallel switch when no tools are declared, whether the
    # list is empty or absent. Neither asks for anything there, so both are left out unreported.
    # Codex's compaction request has this shape. Any other choice is forwarded for xAI to judge.
    if not array_value(request.get("tools")):
        value.pop("parallelToolCalls", None)
        if choice == "auto":
            value.pop("toolChoice")
    if request.get("metadata") is not None:
        drop("xai.metadata")
        value.pop("metadata", None)
    if request.get("maxOutputTokens") is not None:
        notice(*_NOTICES["max_output_tokens"])
    if (request.get("text") or Json()).get("verbosity") is not None:
        notice(*_NOTICES["verbosity"])
    if "summary" in reasoning:
        if reasoning["summary"] in (None, "concise"):
            drop("xai.reasoning_summary")
        reasoning.pop("summary")
    if request.get("truncation") == "auto":
        notice(*_NOTICES["truncation"])
    if (request.get("providerOptions") or Json()).get("openai", {}).get(
        "safetyIdentifier"
    ) is not None:
        notice(*_NOTICES["safety_identifier"])
    if request.get("maxToolCalls") is not None:
        notice(*_NOTICES["max_tool_calls"])
    if (request.get("logprobs") or Json()).get(
        "enabled"
    ) is True or "message.output_text.logprobs" in (request.get("include") or []):
        notice(*_NOTICES["top_logprobs"])
    if request.get("serviceTier") in {"flex", "auto"}:
        notice(
            "service_tier_ignored",
            "$.serviceTier",
            "flex or auto service tier",
            "xAI accepts the flex and auto tiers and serves both on its default tier.",
        )
    cache: Json = value.get("promptCache") or Json()
    raw_options = object_value(object_value(cache.get("extensions")).get("openai.responses"))
    options = [cache.get(key) for key in ("retention", "mode", "ttl")]
    if any(value is not None for value in [*options, *raw_options.values()]):
        drop("xai.prompt_cache_options")
    if cache.get("key") is not None:
        value["promptCache"] = {"key": cache["key"]}
    else:
        value.pop("promptCache", None)
    if request.get("store") is True:
        notice(*_NOTICES["store"])
    for part, path in source_parts(request):
        if part.get("type") == "input_file" and not str(
            part["source"].get("mediaType", "")
        ).strip().lower().startswith("image/"):
            notice(
                "document_tool_calls_reported",
                path,
                "xAI's own document tool",
                "xAI may read an attached file with a document tool of its own and returns "
                "that call in its output. The call is xAI's, never one for the caller to "
                "answer, so the router leaves it out of the output and reports it in the "
                "response's xai.responses metadata.",
            )
            break
    if is_array(value.get("input")):
        retained: list[Json] = []
        for index, item in enumerate(value["input"]):
            path = f"$.input[{index}]"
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
                        path=path,
                        feature=item["type"] + " item",
                        reason=(
                            "xAI Responses here replays messages, reasoning "
                            "and function calls only."
                        ),
                    )
                )
            else:
                if names_caller(item):
                    issues.append(
                        FidelityIssue(
                            code="provider.fidelity.xai.unsupported",
                            path=path + ".caller",
                            feature="tool caller",
                            reason="xAI Responses has no field for what made a tool call.",
                        )
                    )
                issues.extend(item_status_issues([(item, path)], "openai.responses", "xai"))
                item = {key: child for key, child in item.items() if key != "caller"}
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
            if path == "$" and key in _RAW_DROPS:
                drop(_RAW_DROPS[key])
                extension.pop(key)
            elif key in _NOTICES and path == ("$.text" if key == "verbosity" else "$"):
                notice(*_NOTICES[key])
                if key == "store":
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
    # Best effort tells the model a grammar the string function can't enforce; strict refuses it.
    if not best_effort:
        for index, tool in enumerate(array_value(request.get("tools"))):
            tool_format = tool.get("format")
            if (
                tool["type"] == "custom"
                and is_object(tool_format)
                and tool_format.get("type") == "grammar"
            ):
                refuse(
                    f"$.tools[{index}].format",
                    "custom tool grammar",
                    "A function taking one string cannot enforce a custom tool grammar.",
                )
    value["store"] = False
    return value, features, issues


def caller_output(items: list[Json]) -> tuple[list[Json], Json | None]:
    """xAI receives caller tools as functions. Its native custom calls already ran."""
    calls = [item for item in items if item.get("type") == "custom_tool_call"]
    if not calls:
        return items, None
    outputs = {
        item["id"]: item
        for item in items
        if item.get("type") == "reasoning" and isinstance(item.get("id"), str)
    }
    hidden: set[str] = set()
    records: list[Json] = []
    for call in calls:
        record: Json = {
            "id": call["id"],
            "callId": call["call_id"],
            "name": call["name"],
            "input": call["input"],
        }
        if "status" in call:
            record["status"] = call["status"]
        if call["id"].startswith("ctc_"):
            key = "tco_" + call["id"][4:]
            if key in outputs:
                hidden.add(key)
                record["output"] = "".join(
                    part.get("text", "") for part in outputs[key].get("content", [])
                )
        records.append(record)
    return [
        item
        for item in items
        if item.get("type") != "custom_tool_call"
        and not (item.get("type") == "reasoning" and item.get("id") in hidden)
    ], {"xai.responses": {"serverSideToolCalls": records}}


class DocumentToolStream:
    """Keep the caller's event indices consistent with filtered xAI output."""

    def __init__(self) -> None:
        self.ids: set[str] = set()
        self.indices: set[int] = set()

    def accept(self, packet: Json) -> Json | None:
        item = packet.get("item") or Json()
        index = packet.get("output_index")
        item_id = item.get("id") or packet.get("item_id")
        server = item.get("type") == "custom_tool_call" or packet.get("type") in {
            "response.custom_tool_call_input.delta",
            "response.custom_tool_call_input.done",
        }
        if server or item_id in self.ids:
            if isinstance(item_id, str):
                self.ids.add(item_id)
                if server and item_id.startswith("ctc_"):
                    self.ids.add("tco_" + item_id[4:])
            if isinstance(index, int):
                self.indices.add(index)
            return None
        if isinstance(index, int) and self.indices:
            return {**packet, "output_index": index - sum(i < index for i in self.indices)}
        return packet
