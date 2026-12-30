"""Native Gemini request and event projections shared by the embedded SDK resources."""

from __future__ import annotations

import copy
import json
import math
import re
from collections.abc import Callable, Mapping
from typing import Any

from tokedex.codecs.hosted_search import refuse_hosted_search
from tokedex.codecs.native_wire import provider_body, validate_wire
from tokedex.codecs.request_issues import holds_call_metadata
from tokedex.codecs.shared.unknown_members import UnknownMembers
from tokedex.core._internal.json import is_array, is_object
from tokedex.core._internal.schema_failure import reports_failure
from tokedex.core.ir import (
    CanonicalResponse,
    CanonicalStreamEvent,
    FidelityError,
    FidelityIssue,
    InvocationCompletedEvent,
    ModelInvocationResult,
    ModelStreamEvent,
    assert_json_structure_bounds,
    create_canonical_id_generator,
)

Json = dict[str, Any]
_NAMESPACE = "google.gemini"
SCHEMA_FAILURE_MESSAGE = (
    "schema_enforcement_failed: the output never matched the request's schema. "
    "Discard this reply and leave it out of the conversation."
)

# Gemini generationConfig fields with no canonical home, which the Gemini
# encoder merges field by field and never spreads onto the request body.
GENERATION_CONFIG_EXTENSION = "google.gemini.generation-config"
CANDIDATE_METADATA_FIELDS = (
    "citationMetadata",
    "finishMessage",
    "groundingMetadata",
    "urlContextMetadata",
    "avgLogprobs",
    "logprobsResult",
    "tokenCount",
    "safetyRatings",
)


def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def _signature(part: Json) -> Json:
    signature = part.get("thoughtSignature")
    return (
        {
            "providerState": [
                {"type": "google.thought_signature", "encoding": "base64", "signature": signature}
            ]
        }
        if signature
        else {}
    )


def _input_part(part: Json) -> Json:
    if "text" in part and len(part) == 1:
        return {"type": "input_text", "text": part["text"]}
    if "inlineData" in part:
        raw = part["inlineData"]
        source = {"type": "base64", "data": raw["data"], "mediaType": raw["mimeType"]}
    elif "fileData" in part:
        raw = part["fileData"]
        source = {"type": "url", "url": raw["fileUri"]}
        if "mimeType" in raw:
            source["mediaType"] = raw["mimeType"]
    else:
        raise ValueError("unsupported Gemini user content part")
    # A Part's own media resolution, like a video's clip controls, rides its
    # Gemini extension, which only the Gemini encoder writes back on the Part.
    resolution = {"mediaResolution": part["mediaResolution"]} if "mediaResolution" in part else {}
    if "videoMetadata" not in part:
        return {
            "type": "input_file",
            "source": source,
            **({"extensions": {_NAMESPACE: resolution}} if resolution else {}),
        }
    controls = part["videoMetadata"]
    if not source.get("mediaType", "").strip().lower().startswith("video/"):
        raise ValueError("videoMetadata requires video media")
    for key, value in controls.items():
        if key == "fps":
            if value <= 0 or not math.isfinite(value):
                raise ValueError("expected positive video fps")
        elif not re.fullmatch(r"[0-9]+(?:\.[0-9]{1,9})?s", value):
            raise ValueError("expected video duration in seconds")
    return {
        "type": "input_video",
        "source": source,
        "extensions": {_NAMESPACE: {"videoMetadata": controls, **resolution}},
    }


def _items(contents: list[Json]) -> list[Json]:
    ids = create_canonical_id_generator()
    calls: dict[str, str] = {}
    pending: dict[str, list[str]] = {}
    consumed: set[str] = set()
    result: list[Json] = []
    if not contents:
        raise ValueError("contents must be nonempty")
    for turn in contents:
        if not turn["parts"]:
            raise ValueError("parts must be nonempty")
        if turn.get("role", "user") == "user":
            parts: list[Json] = []
            for part in turn["parts"]:
                if "functionResponse" not in part:
                    parts.append(_input_part(part))
                    continue
                if parts:
                    result.append({"type": "message", "role": "user", "content": parts})
                    parts = []
                response = part["functionResponse"]
                name = response["name"]
                matches = pending.get(name, [])
                id_ = response.get("id")
                if not id_:
                    if len(matches) != 1:
                        raise ValueError("ambiguous or missing functionResponse id")
                    id_ = matches[0]
                if id_ in consumed or calls.get(id_, name) != name:
                    raise ValueError("functionResponse does not match its call")
                consumed.add(id_)
                if id_ in matches:
                    matches.remove(id_)
                result.append(
                    {
                        "type": "function_call_output",
                        "name": name,
                        "callId": id_,
                        "output": _json(response["response"]),
                        "extensions": {
                            _NAMESPACE: {
                                "functionResponse": response["response"],
                                "functionResponseIdPresent": bool(response.get("id")),
                            }
                        },
                    }
                )
            if parts:
                result.append({"type": "message", "role": "user", "content": parts})
            continue
        assistant = ids.next("message")
        for part in turn["parts"]:
            common = {"assistantMessageId": assistant, "idSource": "router"}
            if "functionCall" in part:
                call = part["functionCall"]
                id_ = call["id"] if "id" in call else ids.next("call")
                if id_ in calls or id_ in consumed:
                    raise ValueError("duplicate Gemini function call id")
                calls[id_] = call["name"]
                if "id" not in call:
                    pending.setdefault(call["name"], []).append(id_)
                result.append(
                    {
                        **common,
                        "type": "function_call",
                        "id": ids.next("call"),
                        "name": call["name"],
                        "callId": id_,
                        "callIdSource": "provider" if "id" in call else "router",
                        "arguments": _json(call.get("args") or {}),
                        **_signature(part),
                    }
                )
            elif "text" in part:
                thought = part.get("thought") is True
                content = {"text": part["text"], **_signature(part)}
                if thought:
                    result.append(
                        {
                            **common,
                            "type": "reasoning",
                            "id": ids.next("reasoning"),
                            "summary": [],
                            "content": [{"type": "reasoning_text", **content}],
                        }
                    )
                else:
                    result.append(
                        {
                            **common,
                            "type": "message",
                            "id": ids.next("message"),
                            "role": "assistant",
                            "content": [{"type": "output_text", "annotations": [], **content}],
                        }
                    )
            elif (kind := server_tool_part(part)) is not None:
                _check_sent_server_tool(kind, part)
                result.append(
                    {
                        **common,
                        "id": ids.next("item"),
                        **server_tool_item(kind, copy.deepcopy(part)),
                    }
                )
            else:
                raise ValueError("model parts must contain text or a function call")
    return result


def _integer(config: Json, field: str) -> int | None:
    if field not in config:
        return None
    if config[field] % 1:
        raise ValueError(f"{field} must be an integer")
    return int(config[field])


def _output_shape(config: Json) -> tuple[Json | None, Json]:
    """Split Gemini's output controls into a canonical format and Gemini-only fields.

    JSON output has a canonical home: ``application/json`` alone is a JSON
    object, and with ``responseJsonSchema`` a JSON Schema format. What has none
    (an OpenAPI ``responseSchema``, another MIME type, the text-only
    ``responseModalities``, media resolution and civic answers) rides the
    request's Gemini generationConfig extension as the fields they are.
    """
    mime = config.get("responseMimeType")
    schema = config.get("responseSchema")
    json_schema = config.get("responseJsonSchema")
    if schema is not None and json_schema is not None:
        raise ValueError("responseSchema and responseJsonSchema are mutually exclusive")
    if (schema is not None or json_schema is not None) and mime is None:
        raise ValueError("a response schema needs a responseMimeType")
    extra: Json = {}
    text: Json | None = None
    if mime == "application/json":
        text = {
            "format": {"type": "json_object"}
            if json_schema is None
            else {"type": "json_schema", "name": "response", "schema": json_schema}
        }
        if schema is not None:
            extra["responseSchema"] = schema
    elif mime is not None:
        extra["responseMimeType"] = mime
        if schema is not None:
            extra["responseSchema"] = schema
        if json_schema is not None:
            extra["responseJsonSchema"] = json_schema
    if "responseModalities" in config:
        if config["responseModalities"] != ["TEXT"]:
            raise ValueError('this gateway returns text only, so only ["TEXT"] is installed')
        extra["responseModalities"] = ["TEXT"]
    for field in ("mediaResolution", "enableEnhancedCivicAnswers"):
        if field in config:
            extra[field] = config[field]
    return text, extra


def decode_request(body: Json, model: str, stream: bool, v2: bool) -> Json:
    """Admit the route's generateContent grammar and normalize its public controls."""
    assert_json_structure_bounds(body)
    body = provider_body(body)
    if is_array(body.get("tools")):
        refuse_hosted_search(
            {**body, "tools": [t for t in body["tools"] if t != {"googleSearch": {}}]}
        )
    else:
        refuse_hosted_search(body)
    validate_wire("GeminiRequest", body)
    result: Json = {
        "model": model,
        "stream": stream,
        "input": _items(body["contents"]),
    }
    if "systemInstruction" in body:
        result["instructions"] = "".join(p["text"] for p in body["systemInstruction"]["parts"])
    config = body.get("generationConfig", {})
    for field in (
        "temperature",
        "topP",
        "presencePenalty",
        "frequencyPenalty",
        "maxOutputTokens",
        "candidateCount",
        "stopSequences",
    ):
        if field in config:
            result["stop" if field == "stopSequences" else field] = config[field]
    for field in ("topK", "seed"):
        if (value := _integer(config, field)) is not None:
            result[field] = value
    top_logprobs = _integer(config, "logprobs")
    if top_logprobs is not None and config.get("responseLogprobs") is not True:
        raise ValueError("logprobs needs responseLogprobs: true")
    if "responseLogprobs" in config or top_logprobs is not None:
        result["logprobs"] = {
            "enabled": config.get("responseLogprobs") is True,
            **({"topLogprobs": top_logprobs} if top_logprobs is not None else {}),
        }
    text, extra = _output_shape(config)
    if text is not None:
        result["text"] = text
    if extra:
        result["extensions"] = {GENERATION_CONFIG_EXTENSION: extra}
    if "safetySettings" in body:
        result["providerOptions"] = {"google": {"safetySettings": body["safetySettings"]}}
    if "candidateCount" in config and (
        config["candidateCount"] < 1 or config["candidateCount"] % 1
    ):
        raise ValueError("candidateCount must be a positive integer")
    if "thinkingConfig" in config:
        thinking = config["thinkingConfig"]
        if not v2 and (
            set(thinking) != {"thinkingBudget", "includeThoughts"}
            or thinking["includeThoughts"] is not True
        ):
            raise ValueError("this route requires thinkingBudget and includeThoughts=true")
        if not thinking or {"thinkingBudget", "thinkingLevel"} <= thinking.keys():
            raise ValueError("invalid Gemini thinkingConfig")
        reasoning: Json = {}
        if "thinkingBudget" in thinking:
            if thinking["thinkingBudget"] % 1:
                raise ValueError("thinkingBudget must be integral")
            reasoning["budgetTokens"] = int(thinking["thinkingBudget"])
        if "thinkingLevel" in thinking:
            reasoning["effort"] = thinking["thinkingLevel"].lower()
        if v2 and "includeThoughts" in thinking:
            reasoning["includeThoughts"] = thinking["includeThoughts"]
        result["reasoning"] = reasoning
    tools: list[Json] = []
    for group in body.get("tools", []):
        if group == {"googleSearch": {}}:
            tools.append(
                {
                    "type": "web_search",
                    "extensions": {"google.generate-content": {"googleSearch": {}}},
                }
            )
            continue
        for declaration in group["functionDeclarations"]:
            tool: Json = {"type": "function", "name": declaration["name"]}
            if "description" in declaration:
                tool["description"] = declaration["description"]
            if {"parameters", "parametersJsonSchema"} <= declaration.keys():
                raise ValueError("conflicting Gemini function parameter schemas")
            key = "parameters" if "parameters" in declaration else "parametersJsonSchema"
            if key in declaration and (key != "parameters" or declaration[key] is not None):
                if not is_object(declaration[key]):
                    raise ValueError("Gemini function parameter schema must be an object")
                tool.update(
                    parameters=declaration[key],
                    extensions={_NAMESPACE: {"functionParametersField": key}},
                )
            tools.append(tool)
    if tools:
        result["tools"] = tools
    if "toolConfig" in body:
        calling = body["toolConfig"]["functionCallingConfig"]
        mode = calling["mode"]
        names: list[str] | None = calling.get("allowedFunctionNames")
        if names is not None and not all(names):
            raise ValueError("allowedFunctionNames must be non-empty strings")
        if names is None:
            result["toolChoice"] = {"ANY": "required", "AUTO": "auto", "NONE": "none"}[mode]
        elif mode == "ANY" and len(names) == 1:
            result["toolChoice"] = {"type": "function", "name": names[0]}
        elif mode == "ANY":
            result["toolChoice"] = {
                "type": "allowed_tools",
                "mode": "required",
                "tools": [{"type": "function", "name": name} for name in names],
            }
        else:
            raise ValueError("unsupported tool mode and allowedFunctionNames combination")
    return result


def _wire_signature(item: Json) -> Json:
    state = (item.get("providerState") or [Json()])[0]
    return (
        {"thoughtSignature": state["signature"]}
        if state.get("type") == "google.thought_signature"
        else {}
    )


def _function(item: Json, arguments: str) -> Json:
    args = json.loads(arguments or "{}")
    if not is_object(args):
        raise ValueError("Gemini function arguments must be an object")
    call: Json = {"name": item["name"], "args": args}
    if item.get("callIdSource") == "provider":
        call["id"] = item["callId"]
    return {"functionCall": call, **_wire_signature(item)}


def serving_response(response: CanonicalResponse, *, streaming: bool = False) -> CanonicalResponse:
    """Build the displayed Google content while preserving the provider-owned turn for replay."""
    if _NAMESPACE not in (response.extensions or {}):
        return response
    output: list[Mapping[str, Any]] = []
    active: Json | None = None
    for item in response.output:
        content = item.get("content")
        part = content[0] if is_array(content) and len(content) == 1 else None
        if not is_object(part) or part.get("type") not in ("output_text", "reasoning_text"):
            output.append(item)
            active = None
            continue
        if part["type"] == "output_text" and not part["text"]:
            continue
        unsigned = not part.get("providerState")
        if unsigned and active is not None and active["type"] == part["type"]:
            active["text"] += part["text"]
            continue
        if streaming or unsigned and part["type"] == "output_text":
            active = dict(part)
            output.append({**item, "content": [active]})
        else:
            active = None
            output.append(item)
    return response.model_copy(update={"output": output})


def _check_has_part(item: Json, path: str) -> None:
    """Refuse an item no Gemini Part can say.

    A function call has no field for the program that made it or for its namespace, and the
    client could not send either back. A hosted search is told of in the text and its grounding.
    """
    kind = item["type"]
    if kind == "function_call":
        if not holds_call_metadata(item):
            return
        feature = "function-call metadata outside Gemini functionCall"
    elif kind in {"message", "reasoning", "web_search_call"} or server_tool_kind(item):
        return
    else:
        feature = f"{kind} output"
    raise FidelityError([FidelityIssue(path=path, feature=feature)])


def _parts(output: list[Json]) -> list[Json]:
    parts: list[Json] = []
    for index, item in enumerate(output):
        _check_has_part(item, f"$.output[{index}]")
        if item["type"] == "function_call":
            parts.append(_function(item, item["arguments"]))
        elif server_tool_kind(item):
            parts.append(item["data"])
        elif item["type"] == "reasoning" or item.get("role") == "assistant":
            for part in item.get("content", []):
                if part["type"] in ("reasoning_text", "output_text"):
                    text: Json = {"text": part["text"], **_wire_signature(part)}
                    if part["type"] == "reasoning_text":
                        text["thought"] = True
                    parts.append(text)
                elif part["type"] == "output_media":
                    parts.append(_media_part(part))
                else:
                    raise ValueError("unsupported Gemini output part")
    return parts


def _media_part(part: Json) -> Json:
    source = part["source"]
    if source["type"] == "base64":
        return {"inlineData": {"mimeType": source["mediaType"], "data": source["data"]}}
    if source["type"] == "url":
        named = {"mimeType": source["mediaType"]} if "mediaType" in source else {}
        return {"fileData": {"fileUri": source["url"], **named}}
    raise ValueError("unsupported Gemini output media source")


_USAGE_CONTRIBUTORS = (
    "promptTokenCount",
    "toolUsePromptTokenCount",
    "candidatesTokenCount",
    "thoughtsTokenCount",
)
_USAGE_COUNTS = {*_USAGE_CONTRIBUTORS, "cachedContentTokenCount", "totalTokenCount"}
_USAGE_DETAILS = {
    "cacheTokensDetails",
    "candidatesTokensDetails",
    "promptTokensDetails",
    "toolUsePromptTokensDetails",
}
_USAGE_FIELDS = {*_USAGE_COUNTS, *_USAGE_DETAILS, "trafficType", "serviceTier"}


def usage_metadata(raw: object) -> Json:
    """Validate and retain Google's native token usage, including partial reports.

    A field nobody has named is left out.
    """
    if not is_object(raw):
        raise ValueError("Gemini usageMetadata must be an object")
    value = {name: field for name, field in raw.items() if name in _USAGE_FIELDS}
    for name, field in value.items():
        if name in _USAGE_COUNTS:
            if (
                not (type(field) is int or isinstance(field, float) and field.is_integer())
                or field < 0
            ):
                raise ValueError(f"Gemini {name} must be a nonnegative integer")
        elif name in _USAGE_DETAILS:
            if not isinstance(field, list):
                raise ValueError(f"Gemini {name} must be an array")
        elif not isinstance(field, str) or not field:
            raise ValueError(f"Gemini {name} must be a nonempty string")
    total = value.get("totalTokenCount")
    known = sum(value.get(name, 0) for name in _USAGE_CONTRIBUTORS)
    if total is not None and (
        total < known
        or "promptTokenCount" in value
        and "candidatesTokenCount" in value
        and total != known
    ):
        raise ValueError("Gemini totalTokenCount is inconsistent with native usage")
    return value


def update_usage(previous: Json, update: object) -> Json:
    """Accumulate partial stream snapshots and invalidate obsolete aggregate counts."""
    current = usage_metadata(update)
    merged = {**previous, **current}
    # A search result frame may report only the prompt. Its total excludes
    # output tokens retained from earlier frames.
    changed = any(
        key in current and current[key] != previous.get(key, 0) for key in _USAGE_CONTRIBUTORS
    )
    omitted = any(key in previous and key not in current for key in _USAGE_CONTRIBUTORS)
    if ("totalTokenCount" in current and omitted) or ("totalTokenCount" not in current and changed):
        merged.pop("totalTokenCount", None)
    return usage_metadata(merged)


def known_metadata(frame: Json) -> Json:
    """The frame with its usage and model status checked, and no member of either nobody has named.

    Null and empty usage both say that Gemini counted nothing here, as leaving it out does.
    """
    known = dict(frame)
    if "modelStatus" in frame:
        raw = frame["modelStatus"]
        if not is_object(raw):
            raise ValueError("invalid Gemini modelStatus")
        status = {key: raw[key] for key in _MODEL_STATUS_FIELDS if key in raw}
        if any(not isinstance(value, str) for value in status.values()):
            raise ValueError("invalid Gemini modelStatus")
        known["modelStatus"] = status
    counted = frame.get("usageMetadata")
    if counted is not None and (counted := usage_metadata(counted)):
        known["usageMetadata"] = counted
    else:
        known.pop("usageMetadata", None)
    if "promptFeedback" in frame and frame["promptFeedback"] is not None:
        validate_wire("GeminiResponse", {"promptFeedback": frame["promptFeedback"]})
    return known


_MODEL_STATUS_FIELDS = ("modelStage", "message", "retirementTime")
_PART_MEMBERS = frozenset(
    (
        "text inlineData fileData functionCall functionResponse executableCode codeExecutionResult "
        "toolCall toolResponse thought thoughtSignature videoMetadata mediaResolution"
    ).split()
)
# The Parts of a tool that Gemini runs itself: the members each must have, and the others it may.
SERVER_TOOLS: dict[str, tuple[tuple[str, ...], tuple[str, ...]]] = {
    "executableCode": (("language", "code"), ("id",)),
    "codeExecutionResult": (("outcome",), ("output", "id")),
    "toolCall": (("toolType",), ("id", "args")),
    "toolResponse": (("toolType",), ("id", "response")),
}
_PAYLOAD_MEMBERS = {
    # The last two say that a call's arguments have not all arrived.
    "functionCall": frozenset({"id", "name", "args", "partialArgs", "willContinue"}),
    "inlineData": frozenset({"mimeType", "data"}),
    "fileData": frozenset({"mimeType", "fileUri"}),
    **{kind: frozenset((*required, *others)) for kind, (required, others) in SERVER_TOOLS.items()},
}


def server_tool_part(part: Json) -> str | None:
    """The kind of a Part that one of Gemini's own tools added to a turn."""
    return next((kind for kind in SERVER_TOOLS if kind in part), None)


def server_tool_item(kind: str, part: Json) -> Json:
    """The item that keeps such a Part. It has no canonical form, so the Part is kept whole, with
    its signature, for a Gemini caller and for Gemini's next turn."""
    return {"type": "opaque", "dialect": _NAMESPACE, "nativeType": kind, "data": part}


def server_tool_kind(item: Mapping[str, Any]) -> str | None:
    """The kind of a canonical item that holds a Part of Gemini's own tools as it came."""
    native = item.get("nativeType")
    held = item["type"] == "opaque" and item["dialect"] == _NAMESPACE and native in SERVER_TOOLS
    return native if held else None


def _check_server_tool(kind: str, body: Any) -> None:
    if not is_object(body):
        raise ValueError(f"Gemini {kind} must be an object")
    required, _ = SERVER_TOOLS[kind]
    for name in required:
        if name not in body:
            raise ValueError(f"Gemini {kind}.{name} is missing")
    for name, value in body.items():
        if name in {"args", "response"}:
            valid = is_object(value)
        else:
            # Text a tool produced may be empty; a name or an id may not.
            valid = isinstance(value, str) and (bool(value) or name in {"code", "output"})
        if not valid:
            raise ValueError(f"invalid Gemini {kind}.{name}")


def _check_sent_server_tool(kind: str, part: Json) -> None:
    """Refuse a Part a caller sends back that Gemini could not have written."""
    signature = part.get("thoughtSignature", "none")
    if part.keys() - {kind, "thoughtSignature"} or not isinstance(signature, str) or not signature:
        raise ValueError("invalid Gemini part sidecar")
    _check_server_tool(kind, part[kind])
    if unknown := part[kind].keys() - _PAYLOAD_MEMBERS[kind]:
        raise ValueError(f"unknown Gemini {kind}.{min(unknown)}")


def _documented_part(raw: Json, unknown: UnknownMembers) -> Json:
    """The Part without what Gemini does not document, which ``unknown`` notes. A Part that held
    nothing else is refused as empty."""
    at = "$.candidates[*].content.parts[*]"
    part = unknown.leave_out(raw, _PART_MEMBERS, at)
    return {
        key: unknown.leave_out(value, _PAYLOAD_MEMBERS[key], f"{at}.{key}")
        if key in _PAYLOAD_MEMBERS and is_object(value)
        else value
        for key, value in part.items()
    }


def candidate_parts(
    candidate: Json, unknown: UnknownMembers, *, translate_search: bool = False
) -> list[Json]:
    """Admit exactly one reviewed native payload and its permitted sidecars per part."""
    # An answer cut off at the output limit carries an opaque token that resumes it through a
    # request field the gateway never sends, so no caller can use it: it is read and left out.
    if candidate.get("continuationToken") is not None and not isinstance(
        candidate["continuationToken"], str
    ):
        raise ValueError("Gemini candidate continuationToken must be a string")
    metadata = {key: candidate[key] for key in CANDIDATE_METADATA_FIELDS if key in candidate}
    if metadata:
        validate_wire("GeminiResponse", {"candidates": [{"index": 0, **metadata}]})
    content = candidate.get("content", {})
    if not is_object(content):
        raise ValueError("Gemini candidate content must be an object")
    parts = content.get("parts", [])
    if not is_array(parts):
        raise ValueError("Gemini candidate parts must be an array")
    result: list[Json] = []
    for raw in parts:
        if not is_object(raw):
            raise ValueError("Gemini candidate part must be an object")
        part = _documented_part(raw, unknown)
        server_tool = server_tool_part(part)
        if "text" in part:
            allowed = {"text", "thought", "thoughtSignature"}
            if not isinstance(part["text"], str) or not isinstance(
                part.get("thought", False), bool
            ):
                raise ValueError("invalid Gemini text part")
        elif translate_search and ("toolCall" in part or "toolResponse" in part):
            allowed = {"toolCall" if "toolCall" in part else "toolResponse", "thoughtSignature"}
        elif server_tool is not None and not translate_search:
            allowed = {server_tool, "thoughtSignature"}
            _check_server_tool(server_tool, part[server_tool])
        elif "functionCall" in part:
            allowed = {"functionCall", "thoughtSignature"}
            call = part["functionCall"]
            if (
                not is_object(call)
                or call.keys() - {"name", "args", "id"}
                or not isinstance(call.get("name"), str)
                or not call["name"]
                or "id" in call
                and (not isinstance(call["id"], str) or not call["id"])
                or "args" in call
                and not is_object(call["args"])
            ):
                raise ValueError("invalid Gemini functionCall")
        else:
            payload = "inlineData" if "inlineData" in part else "fileData"
            allowed = {payload}
            if not is_object(part.get(payload)):
                raise ValueError("unsupported Gemini part")
        if (
            part.keys() - allowed
            or "thoughtSignature" in part
            and (not isinstance(part["thoughtSignature"], str) or not part["thoughtSignature"])
        ):
            raise ValueError("invalid Gemini part sidecar")
        result.append(part)
    return result


def _usage(usage: Json | None, ext: Json) -> Json:
    if "usageMetadata" in ext:
        native = usage_metadata(ext["usageMetadata"])
        if usage is not None:
            inp = usage.get("inputTokensDetails") or Json()
            out = usage.get("outputTokensDetails") or Json()
            tool, cached, thoughts = (
                native.get(name)
                for name in (
                    "toolUsePromptTokenCount",
                    "cachedContentTokenCount",
                    "thoughtsTokenCount",
                )
            )
            if (
                tool != inp.get("toolUseTokens")
                or thoughts != out.get("reasoningTokens")
                or cached != inp.get("cachedTokens")
                or (cached or 0) > usage["inputTokens"]
                or (tool or 0) > usage["inputTokens"]
                or (thoughts or 0) > usage["outputTokens"]
                or "promptTokenCount" in native
                and native["promptTokenCount"] + (tool or 0) != usage["inputTokens"]
                or "candidatesTokenCount" in native
                and native["candidatesTokenCount"] + (thoughts or 0) != usage["outputTokens"]
                or "totalTokenCount" in native
                and native["totalTokenCount"] != usage["totalTokens"]
            ):
                raise ValueError("Gemini native usage differs from the canonical counts")
        return {"usageMetadata": native}
    if usage is None:
        return {}
    inp = usage.get("inputTokensDetails") or Json()
    out = usage.get("outputTokensDetails") or Json()
    counts = {
        "promptTokenCount": usage["inputTokens"] - (inp.get("toolUseTokens") or 0),
        "candidatesTokenCount": usage["outputTokens"] - (out.get("reasoningTokens") or 0),
        "totalTokenCount": usage["totalTokens"],
    }
    for details, key, native in (
        (inp, "toolUseTokens", "toolUsePromptTokenCount"),
        (inp, "cachedTokens", "cachedContentTokenCount"),
        (out, "reasoningTokens", "thoughtsTokenCount"),
    ):
        if details.get(key) is not None:
            counts[native] = details[key]
    return {"usageMetadata": counts}


def _frame(raw: Json, terminal: bool, model: str, failed: bool = False) -> Json:
    ext = (raw.get("extensions") or Json()).get(_NAMESPACE, Json())
    candidate: Json = {"index": 0, **{k: ext[k] for k in CANDIDATE_METADATA_FIELDS if k in ext}}
    if not terminal:
        candidate["content"] = {
            "role": "model",
            "parts": _parts(raw["output"]),
        }
    termination = raw.get("termination") or Json()
    finish = termination.get("nativeReason") or {
        "stop": "STOP",
        "tool_calls": "STOP",
        "length": "MAX_TOKENS",
        "content_filter": "SAFETY",
    }.get(termination.get("reason", ""), "OTHER" if termination.get("reason") else None)
    if finish is not None:
        candidate["finishReason"] = finish
        if failed:
            candidate["finishMessage"] = SCHEMA_FAILURE_MESSAGE
    frame: Json = {
        "candidates": [candidate],
        **{k: ext[k] for k in ("modelVersion", "modelStatus", "promptFeedback") if k in ext},
    }
    if not terminal:
        frame.setdefault("modelVersion", raw.get("model") or model)
    if raw.get("providerResponseId") is not None:
        frame["responseId"] = raw["providerResponseId"]
    frame.update(_usage(raw.get("usage"), ext))
    return frame


def encode_response(response: CanonicalResponse, model: str) -> Json:
    """Project a completed native candidate, preserving provider identity and usage."""
    return _frame(
        serving_response(response).model_dump(by_alias=True, exclude_unset=True), False, model
    )


def stream_projector(model: str) -> Callable[[CanonicalStreamEvent], list[Json]]:
    """Project deltas and terminal metadata without repeating completed output text."""
    calls: dict[int, Json] = {}
    signatures: dict[str, str] = {}

    def project(event: CanonicalStreamEvent) -> list[Json]:
        raw = event.model_dump(by_alias=True, exclude_unset=True)
        kind = raw["type"]
        if kind in ("response.completed", "response.incomplete", "response.failed"):
            return [_frame(raw["response"], True, model)]
        if kind == "response.output_item.added":
            _check_has_part(raw["item"], f"$.output[{raw['outputIndex']}]")
            if raw["item"]["type"] == "function_call":
                calls[raw["outputIndex"]] = raw["item"]
        if (
            kind == "response.provider_replay_state.added"
            and raw["state"]["type"] == "google.thought_signature"
        ):
            signatures[raw["itemId"]] = raw["state"]["signature"]
        if kind in ("response.output_text.delta", "response.reasoning_text.delta"):
            part: Json = {"text": raw["delta"]}
            if kind == "response.reasoning_text.delta":
                part["thought"] = True
            if raw["itemId"] in signatures:
                part["thoughtSignature"] = signatures.pop(raw["itemId"])
        elif kind == "response.function_call_arguments.done":
            part = _function(calls[raw["outputIndex"]], raw["value"])
        elif kind == "response.content_part.added" and raw["part"]["type"] == "output_media":
            # Media arrives whole. Text and thoughts open empty and follow as deltas.
            part = _media_part(raw["part"])
        elif kind == "response.output_item.done" and server_tool_kind(raw["item"]):
            part = raw["item"]["data"]
        else:
            return []
        return [{"candidates": [{"index": 0, "content": {"role": "model", "parts": [part]}}]}]

    return project


def encode_invocation(result: ModelInvocationResult) -> Json:
    """Project Gemini candidates at their provider indexes and shared invocation metadata once."""
    metadata = result.invocation or Json()
    ext = (result.extensions or {}).get(_NAMESPACE, {})
    frame = {k: ext[k] for k in ("promptFeedback", "modelStatus") if k in ext}
    for source, target in (("model", "modelVersion"), ("providerInvocationId", "responseId")):
        if source in metadata:
            frame[target] = metadata[source]
    first: Json = {}
    candidates: list[Json] = []
    for coordinate, response in zip(result.coordinates, result.responses, strict=True):
        raw = serving_response(response).model_dump(by_alias=True, exclude_unset=True)
        if not candidates:
            first = raw
        candidate = _frame(raw, False, "", reports_failure(result.fidelity))["candidates"][0]
        candidates.append({**candidate, "index": coordinate["candidateIndex"]})
    if candidates:
        frame["candidates"] = candidates
    first_ext = (first.get("extensions") or Json()).get(_NAMESPACE, Json())
    if "modelVersion" in first_ext:
        frame["modelVersion"] = first_ext["modelVersion"]
    if first.get("providerResponseId") is not None:
        frame["responseId"] = first["providerResponseId"]
    usage = metadata.get("usage", first.get("usage") if len(candidates) == 1 else None)
    frame.update(_usage(usage, first_ext if "usageMetadata" in first_ext else ext))
    return frame


def invocation_stream_projector() -> Callable[[ModelStreamEvent], list[Json]]:
    """Track interleaved tool and signature state separately for each candidate."""
    states: dict[int, Callable[[CanonicalStreamEvent], list[Json]]] = {}

    def project(wrapped: ModelStreamEvent) -> list[Json]:
        event = wrapped.event
        if isinstance(event, InvocationCompletedEvent):
            value = encode_invocation(event.result)
            if "promptFeedback" not in value:
                raise ValueError("Gemini invocation terminal lacks prompt feedback")
            return [value]
        index = wrapped.response_index
        if index is None or wrapped.candidate_index is None:
            raise ValueError("Gemini candidate lacks a coordinate")
        if event.type == "response.created":
            if index in states:
                raise ValueError("duplicate Gemini candidate")
            states[index] = stream_projector("")
        if index not in states:
            raise ValueError("Gemini event outside candidate lifecycle")
        frames = states[index](event)
        for frame in frames:
            frame["candidates"][0]["index"] = wrapped.candidate_index
            if reports_failure(wrapped.fidelity):
                frame["candidates"][0]["finishMessage"] = SCHEMA_FAILURE_MESSAGE
        if event.type in {"response.completed", "response.incomplete", "response.failed"}:
            del states[index]
            if usage := (wrapped.invocation or Json()).get("usage"):
                terminal = event.model_dump(by_alias=True, exclude_unset=True)["response"]
                frames[0].update(
                    _usage(usage, (terminal.get("extensions") or Json()).get(_NAMESPACE, Json()))
                )
        return frames

    return project
