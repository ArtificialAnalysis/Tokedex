"""Scope the Chat convenience view before canonical provider admission."""

from __future__ import annotations

import copy
from typing import Any

from tokedex.codecs.request_issues import strict_tool_issues
from tokedex.core._internal.json import array_value, is_array, is_object
from tokedex.core.ir import FidelityError, FidelityIssue, FidelityPolicy

Json = dict[str, Any]


def scope_chat_request(
    request: Json,
    dialect: str,
    provider: str,
    policy: FidelityPolicy,
    profile: Json | None = None,
    *,
    rewrite_adaptive_thinking: bool = False,
) -> tuple[Json, list[FidelityIssue]]:
    value = copy.deepcopy(request)
    issues: list[FidelityIssue] = []
    family = (
        "openai"
        if dialect.startswith("openai.")
        else "google"
        if dialect.startswith("google.")
        else "anthropic"
        if dialect == "anthropic.messages"
        else "other"
    )
    if family == "other":
        return value, issues

    def dropped(path: str, feature: str, reason: str, *, reshaped: bool = False) -> None:
        issues.append(
            FidelityIssue(
                code="request.legacy_chat_shape" if reshaped else "request.addressed_elsewhere",
                path=path,
                feature=feature,
                fidelity="native",
                reason=reason,
            )
        )

    options: Json = value.get("providerOptions") or Json()
    own = {"openai", provider} if family == "openai" else {family}
    scoped: Json = {}
    for namespace, bag in options.items():
        if namespace in {"other", "extensions"}:
            continue
        if namespace in own:
            scoped[namespace] = bag
        else:
            dropped(
                "$.providerOptions." + namespace,
                namespace + " options",
                f"addressed to {namespace}, not {provider}",
            )
    other: Json = {}
    for namespace, bag in (options.get("other") or Json()).items():
        if namespace in own:
            other[namespace] = bag
        else:
            dropped(
                "$.providerOptions." + namespace,
                namespace + " options",
                f"addressed to {namespace}, not {provider}",
            )
    if other:
        scoped["other"] = other
    if "extensions" in options:
        scoped["extensions"] = options["extensions"]
    if scoped:
        value["providerOptions"] = scoped
    else:
        value.pop("providerOptions", None)
    if family != "openai" and value.pop("promptCache", None) is not None:
        dropped("$.promptCache", "OpenAI prompt-cache hint", f"addressed to openai, not {provider}")
    if family == "anthropic" and not rewrite_adaptive_thinking:
        for field in ("seed", "logprobs", "frequencyPenalty", "presencePenalty", "logitBias"):
            if value.pop(field, None) is not None:
                dropped(
                    "$." + field,
                    field,
                    "Anthropic Chat has no field for this control",
                    reshaped=True,
                )

    def without_breakpoints(child: Any) -> Any:
        if is_array(child):
            return [without_breakpoints(item) for item in child]
        if not is_object(child):
            return child
        if child.pop("promptCacheBreakpoint", None) is not None:
            dropped(
                "$.promptCacheBreakpoint",
                "prompt-cache breakpoint",
                f"{provider} has no caller-placed cache breakpoints",
            )
        for key in ("content", "output"):
            if key in child:
                child[key] = without_breakpoints(child[key])
        return child

    if family != "anthropic":
        for key in ("input", "instructions", "tools"):
            if key in value:
                value[key] = without_breakpoints(value[key])
    reasoning: Json = value.get("reasoning") or Json()
    own_reasoning = {
        "openai": {"effort", "summary", "context"},
        "google": {"effort", "budgetTokens", "includeThoughts"},
        "anthropic": {"mode", "effort", "budgetTokens", "display"},
    }[family]
    kept: Json = {}
    for field, member in reasoning.items():
        if field == "extensions":
            selected = {key: child for key, child in member.items() if key == dialect}
            if len(selected) != len(member):
                dropped(
                    "$.reasoning.extensions",
                    "another dialect's reasoning fields",
                    "addressed to another dialect",
                )
            if selected:
                kept[field] = selected
        elif member is None or field in own_reasoning:
            kept[field] = member
        else:
            dropped(
                "$.reasoning." + field,
                "reasoning " + field,
                f"a reasoning control {provider} has no field for",
            )
    if family == "google":
        if kept.get("budgetTokens") is not None and kept.get("effort") is not None:
            kept.pop("effort")
            dropped(
                "$.reasoning.effort",
                "reasoning effort beside a token budget",
                "the token budget decides Gemini's thinking",
                reshaped=True,
            )
        elif kept.get("effort") == "none":
            kept.pop("effort")
            dropped(
                "$.reasoning.effort",
                "reasoning effort none",
                "the selected model keeps its default thinking",
                reshaped=True,
            )
    if kept:
        if family == "google" and (
            kept.get("effort") is not None or kept.get("budgetTokens") is not None
        ):
            kept.setdefault("includeThoughts", True)
        value["reasoning"] = kept
    else:
        value.pop("reasoning", None)
    if family == "google":
        if unasked := strict_tool_issues(value, dialect, flat_chat=True):
            for tool in value["tools"]:
                if tool["type"] == "function":
                    tool.pop("strict", None)
            issues.extend(unasked)
        has_tools = any(
            tool.get("type") in {"function", "custom"} for tool in array_value(value.get("tools"))
        )
        if value.get("parallelToolCalls") is not None and (
            policy == "strict" or not has_tools or value["parallelToolCalls"]
        ):
            value.pop("parallelToolCalls")
            dropped(
                "$.parallelToolCalls",
                "parallel tool calls",
                "Gemini has no field for it",
                reshaped=True,
            )
        if value.get("toolChoice") is not None and not has_tools:
            value.pop("toolChoice")
            dropped(
                "$.toolChoice",
                "tool choice without tools",
                "Gemini takes no tool config without function declarations",
                reshaped=True,
            )
        history = value.get("input")
        if is_array(history):

            def instruction(item: Json) -> bool:
                return item.get("type") == "message" and item.get("role") in {"system", "developer"}

            leading = next(
                (index for index, item in enumerate(history) if not instruction(item)), len(history)
            )
            if any(instruction(item) for item in history[leading:]):
                value["input"] = [item for item in history if instruction(item)] + [
                    item for item in history if not instruction(item)
                ]
                dropped(
                    "$.input",
                    "system message after the conversation began",
                    "hoisted into Gemini's leading system instruction",
                    reshaped=True,
                )
    if family in {"openai", "google"}:
        for item in array_value(value.get("input")):
            if (
                item.get("type") != "message"
                or item.get("role") != "assistant"
                or not is_array(item.get("content"))
            ):
                continue
            for part in array_value(item["content"]):
                if part.get("type") != "output_text":
                    continue
                annotations = array_value(part.get("annotations"))
                kept_annotations: list[Any] = [
                    entry
                    for entry in annotations
                    if entry.get("type") == "provider_citation"
                    and entry.get("dialect") == "anthropic.messages"
                ]
                if len(kept_annotations) != len(annotations) or "logprobs" in part:
                    part["annotations"] = kept_annotations
                    part.pop("logprobs", None)
                    dropped(
                        "$.input",
                        "replayed annotations and logprobs",
                        "only the answer's text and Anthropic citations are sent back",
                        reshaped=True,
                    )
    normalize_native_generation(value, dialect, provider)
    capabilities: Json = (profile or Json()).get("capabilities") or Json()
    if (
        dialect == "openai.chat-completions"
        and (
            capabilities.get("reasoning") == "unsupported"
            or capabilities.get("reasoning_replay") == "unsupported"
        )
        and is_array(value.get("input"))
    ):

        def retained(item: Json) -> bool:
            return (
                item.get("type") != "reasoning"
                or item.get("encryptedContent") is not None
                or "providerState" in item
                or any("providerState" in part for part in array_value(item.get("content")))
            )

        original = array_value(value["input"])
        selected = [item for item in original if retained(item)]
        if len(selected) < len(original):
            value["input"] = selected
            dropped(
                "$.input",
                "replayed reasoning",
                f"replayed reasoning is not sent back to {provider}",
                reshaped=True,
            )
    return value, issues


def normalize_native_generation(value: Json, dialect: str, provider: str) -> Json:
    """Lift native generation options before canonical validation and admission."""
    family = (
        "openai"
        if dialect.startswith("openai.")
        else "google"
        if dialect.startswith("google.")
        else "anthropic"
    )
    # The Chat contract lets its own per-call native options override generation
    # fields. Normalize only the residual bags the selected encoder actually reads.
    options: Json = value.get("providerOptions") or Json()
    other: Json = options.get("other") or Json()
    bags = [other.get(key) for key in (("openai", provider) if family == "openai" else (family,))]
    extensions: Json = value.get("extensions") or Json()
    bags.extend(
        extensions.get(key)
        for key in ({"google.generate-content": "google.gemini"}.get(dialect, dialect),)
    )
    if dialect in {"openai.chat-completions", "google.generate-content"}:
        bags = [bag for _, _, bag in chat_passthrough_bags(value, dialect, provider)]
    for bag in bags:
        if not is_object(bag):
            continue
        if family == "anthropic" and "tool_choice" in bag:
            from tokedex.codecs.anthropic.decode_request import (
                parse_native_parallel_tool_calls,
                parse_native_tool_choice,
            )
            from tokedex.codecs.shared.errors import WireParseError

            native = bag.pop("tool_choice")
            try:
                choice = parse_native_tool_choice(native)
            except WireParseError as error:
                raise FidelityError(
                    [FidelityIssue(path="$.toolChoice", feature=str(error))], "request"
                ) from error
            if choice is not None:
                value["toolChoice"] = (
                    {"type": "function", "name": choice["name"]} if is_object(choice) else choice
                )
            parallel = parse_native_parallel_tool_calls(native)
            if parallel is not None:
                value["parallelToolCalls"] = parallel
        generation: Json = bag.get("generationConfig") or Json() if family == "google" else bag
        mapping = {
            "temperature": "temperature",
            "top_p": "topP",
            "topP": "topP",
            "top_k": "topK",
            "topK": "topK",
            "seed": "seed",
            "max_tokens": "maxOutputTokens",
            "max_completion_tokens": "maxOutputTokens",
            "max_output_tokens": "maxOutputTokens",
            "maxOutputTokens": "maxOutputTokens",
            "stop": "stop",
            "stop_sequences": "stop",
            "stopSequences": "stop",
            "parallel_tool_calls": "parallelToolCalls",
            "n": "candidateCount",
            "candidateCount": "candidateCount",
            "frequency_penalty": "frequencyPenalty",
            "presence_penalty": "presencePenalty",
            "logit_bias": "logitBias",
            "user": "user",
        }
        for source, target in mapping.items():
            if family == "openai" and target == "topK":
                continue
            if source in generation:
                value[target] = generation.pop(source)
        if "reasoning_effort" in bag:
            value.setdefault("reasoning", {})["effort"] = bag.pop("reasoning_effort")
        native_stream = bag.pop("stream_options", None)
        if is_object(native_stream):
            stream_options: Json = value.get("streamOptions") or Json()
            if "include_usage" in native_stream:
                stream_options["includeUsage"] = native_stream.pop("include_usage")
            if "include_obfuscation" in native_stream:
                stream_options["includeObfuscation"] = native_stream.pop("include_obfuscation")
            if native_stream:
                # Unknown native fields remain visible to strict admission.
                bag["stream_options"] = native_stream
            if stream_options:
                value["streamOptions"] = stream_options
        enabled = (
            generation.pop("responseLogprobs", None)
            if family == "google"
            else generation.pop("logprobs", None)
        )
        count = (
            generation.pop("logprobs", None)
            if family == "google"
            else generation.pop("top_logprobs", None)
        )
        if enabled is not None:
            value["logprobs"] = {
                "enabled": enabled,
                **({"topLogprobs": count} if enabled and count is not None else {}),
            }
        if family == "google" and not generation:
            bag.pop("generationConfig", None)
    return value


def refuse_unbounded_max_tokens(value: Json, provider: str, host: Json) -> None:
    """Refuse a native max_tokens before it is lifted or sent where it does not bound reasoning."""
    if host.get("maxTokensDoesNotBoundReasoning") is not True:
        return
    for location, namespace, bag in chat_passthrough_bags(
        value, "openai.chat-completions", provider
    ):
        if "max_tokens" in bag:
            raise FidelityError(
                [
                    FidelityIssue(
                        code="provider.constraint.openai_compatible.max_tokens_does_not_bound_reasoning",
                        path=f"$.{location}.{namespace}.max_tokens",
                        related_paths=["$.maxOutputTokens"],
                        feature="max_tokens passthrough",
                        reason=(
                            "This host does not bound reasoning output by max_tokens; set the "
                            "canonical output cap, which is sent as max_completion_tokens."
                        ),
                    )
                ],
                "request",
            )


def refuse_host_refused_options(value: Json, provider: str, host: Json) -> None:
    """Refuse a raw stop or a none tool choice a reviewed host refuses, before it is sent."""
    stop_refused = host.get("stopRefused") is True
    none_refused = host.get("noneToolChoiceRefused") is True
    if not stop_refused and not none_refused:
        return
    for location, namespace, bag in chat_passthrough_bags(
        value, "openai.chat-completions", provider
    ):
        if stop_refused and "stop" in bag:
            raise FidelityError(
                [
                    FidelityIssue(
                        code="provider.constraint.openai_compatible.stop_refused",
                        path=f"$.{location}.{namespace}.stop",
                        feature="stop sequences",
                        reason="This host refuses stop sequences.",
                    )
                ],
                "request",
            )
        if none_refused and bag.get("tool_choice") == "none":
            raise FidelityError(
                [
                    FidelityIssue(
                        code="provider.constraint.openai_compatible.none_tool_choice_refused",
                        path=f"$.{location}.{namespace}.tool_choice",
                        feature="none tool choice",
                        reason=(
                            'This host refuses a "none" tool_choice; '
                            "send the request without tools instead."
                        ),
                    )
                ],
                "request",
            )


def chat_passthrough_bags(
    request: Json, dialect: str, provider: str
) -> list[tuple[str, str, Json]]:
    """Return the residual bags in the exact order the native encoder spreads them."""
    options: Json = request.get("providerOptions") or Json()
    other: Json = options.get("other") or Json()
    if dialect == "openai.chat-completions":
        namespace = provider if other.get(provider) is not None else "openai"
        value = other.get(namespace)
        return [("providerOptions.other", namespace, value)] if is_object(value) else []
    if dialect == "google.generate-content":
        result: list[tuple[str, str, Json]] = []
        for location, namespace, value in [
            ("providerOptions.other", "google", other.get("google")),
            *(
                [("providerOptions.other", provider, other.get(provider))]
                if provider != "google"
                else []
            ),
            (
                "extensions",
                "google.gemini",
                (request.get("extensions") or Json()).get("google.gemini"),
            ),
        ]:
            if is_object(value):
                result.append((location, namespace, value))
        return result
    return []


def effective_chat_request(request: Json, dialect: str, provider: str) -> Json:
    """Exclude canonical turns a winning native Chat field replaces before any work."""
    bags = chat_passthrough_bags(request, dialect, provider)
    replaced = {key for _, _, bag in bags for key in bag}
    if dialect == "openai.chat-completions":
        if "messages" not in replaced:
            return request
        value = dict(request)
        value["input"] = list[Any]()
        value.pop("instructions", None)
        return value
    if dialect != "google.generate-content" or not replaced.intersection(
        {"contents", "systemInstruction"}
    ):
        return request

    def sent(item: Json) -> bool:
        system = item.get("type") == "message" and item.get("role") in {"system", "developer"}
        return ("systemInstruction" if system else "contents") not in replaced

    value = dict(request)
    for key, role in [("input", "user"), ("instructions", "developer")]:
        contents = request.get(key)
        if is_array(contents):
            value[key] = [item for item in contents if sent(item)]
        elif isinstance(contents, str) and not sent({"type": "message", "role": role}):
            if key == "input":
                value[key] = []
            else:
                value.pop(key, None)
    return value


def chat_wire_model(request: Json, dialect: str, provider: str) -> str:
    if dialect == "openai.chat-completions":
        for _, _, bag in reversed(chat_passthrough_bags(request, dialect, provider)):
            if "model" in bag:
                return bag["model"] if isinstance(bag["model"], str) else str(request["model"])
    return str(request["model"])


def _data_url_mime(value: Any) -> str:
    import re

    matched = (
        re.match(r"^data:([^;,]*)", value.strip(), re.IGNORECASE)
        if isinstance(value, str)
        else None
    )
    return matched[1].strip().lower() if matched else ""


def _document_mime(mime: str) -> bool:
    return (
        "/" in mime
        and mime != "application/octet-stream"
        and not mime.startswith(("image/", "audio/", "video/"))
    )


def raw_chat_input_paths(request: Json, dialect: str, provider: str) -> dict[str, str]:
    """Locate the actual native input, retaining original residual-bag paths."""
    import json

    paths: dict[str, str] = {}
    fields: dict[str, tuple[str, Any]] = {}
    for location, namespace, bag in chat_passthrough_bags(request, dialect, provider):
        for key, value in bag.items():
            fields[key] = (f"$.{location}[{json.dumps(namespace)}][{json.dumps(key)}]", value)

    def mark(kind: str, path: str) -> None:
        paths.setdefault(kind, path)

    def mime_kinds(mime: Any, path: str) -> None:
        mime = mime.strip().lower() if isinstance(mime, str) else ""
        if mime.startswith("audio/"):
            mark("audio", path)
        elif mime.startswith("video/"):
            mark("video", path)
        elif mime.startswith("image/"):
            mark("image", path)
        else:
            mark("file", path)
            if not _document_mime(mime):
                mark("image", path)

    if dialect == "openai.chat-completions" and "messages" in fields:
        path, messages = fields["messages"]
        for message in messages if is_array(messages) else []:
            if not is_object(message):
                continue
            content = message.get("content")
            for part in content if is_array(content) else []:
                if not is_object(part):
                    continue
                if part.get("type") == "image_url":
                    mark("image", path)
                    image = part.get("image_url")
                    mime = _data_url_mime(image.get("url") if is_object(image) else image)
                    if _document_mime(mime):
                        mark("file", path)
                    for kind in ("audio", "video"):
                        if mime.startswith(kind + "/"):
                            mark(kind, path)
                elif part.get("type") == "input_audio":
                    mark("audio", path)
                elif part.get("type") == "file":
                    file = part.get("file")
                    mime_kinds(
                        _data_url_mime(file.get("file_data")) if is_object(file) else "", path
                    )
    if dialect == "google.generate-content":
        for field in ("systemInstruction", "system_instruction", "contents"):
            if field not in fields:
                continue
            path, content = fields[field]
            contents = content if field == "contents" and is_array(content) else [content]
            for entry in contents:
                parts = entry.get("parts") if is_object(entry) else None
                for part in parts if is_array(parts) else []:
                    if not is_object(part):
                        continue
                    for key in ("inlineData", "inline_data", "fileData", "file_data"):
                        source = part.get(key)
                        if not is_object(source):
                            continue
                        if not (
                            isinstance(source.get("data"), str)
                            if key.startswith("inline")
                            else any(
                                isinstance(source.get(payload), str)
                                for payload in ("fileUri", "file_uri")
                            )
                        ):
                            continue
                        mimes = [source[key] for key in ("mimeType", "mime_type") if key in source]
                        for mime in mimes or [None]:
                            mime_kinds(mime, path)
    return paths


def raw_chat_document_in_image_path(request: Json, dialect: str, provider: str) -> str | None:
    if dialect != "openai.chat-completions":
        return None
    import json

    for location, namespace, bag in reversed(chat_passthrough_bags(request, dialect, provider)):
        if "messages" not in bag:
            continue
        messages = bag["messages"]
        for index, message in enumerate(messages if is_array(messages) else []):
            content = message.get("content") if is_object(message) else None
            for part_index, part in enumerate(content if is_array(content) else []):
                if not is_object(part) or part.get("type") != "image_url":
                    continue
                image = part.get("image_url")
                if _document_mime(_data_url_mime(image.get("url") if is_object(image) else image)):
                    root = f'$.{location}[{json.dumps(namespace)}]["messages"]'
                    return f"{root}[{index}].content[{part_index}].image_url"
        return None
    return None
