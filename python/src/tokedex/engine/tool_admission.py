"""Closed compiled Responses declarations, before any lossy projection."""

from __future__ import annotations

from typing import Any, NoReturn

from tokedex.core._internal.json import is_array, is_object
from tokedex.core.ir import FidelityError, FidelityIssue

Json = dict[str, Any]


def _refuse(path: str, feature: str) -> NoReturn:
    raise FidelityError([FidelityIssue(path=path, feature=feature)], "request")


def _record(value: Any, path: str) -> Json:
    if not is_object(value):
        _refuse(path, "invalid custom tool control")
    return value


def _closed(value: Json, fields: set[str], path: str) -> None:
    for key in value:
        if key not in fields:
            _refuse(path + "." + key, "unqualified custom tool control")


def _definition(value: Any, path: str, depth: int) -> None:
    if depth >= 8:
        _refuse(path, "nested tool declaration exceeds the compiled depth limit")
    tool = _record(value, path)
    kind = tool.get("type")
    if not isinstance(kind, str):
        _refuse(path, "unqualified nested tool family")
    if kind in {"function", "custom"}:
        fields = (
            {"parameters", "strict", "outputSchema", "allowedCallers", "deferLoading"}
            if kind == "function"
            else {"format"}
        )
        _closed(tool, {"type", "name", "description"} | fields, path)
        if not isinstance(tool.get("name"), str):
            _refuse(
                path,
                "invalid nested function tool" if kind == "function" else "invalid custom tool",
            )
        if tool.get("description") is not None and not isinstance(tool["description"], str):
            _refuse(path + ".description", "invalid custom tool description")
        if kind == "function":
            for key in ("parameters", "outputSchema"):
                if tool.get(key) is not None:
                    _record(tool[key], path + "." + key)
            for key in ("strict", "deferLoading"):
                if tool.get(key) is not None and not isinstance(tool[key], bool):
                    _refuse(path + "." + key, "invalid nested function tool control")
            callers = tool.get("allowedCallers")
            if callers is not None and (
                not is_array(callers)
                or any(
                    not isinstance(c, str) or c not in {"direct", "programmatic"} for c in callers
                )
            ):
                _refuse(path + ".allowedCallers", "invalid nested function tool callers")
        elif "format" in tool:
            fmt = _record(tool["format"], path + ".format")
            if fmt.get("type") == "text":
                _closed(fmt, {"type"}, path + ".format")
            elif fmt.get("type") == "grammar":
                _closed(fmt, {"type", "syntax", "definition"}, path + ".format")
                if (
                    not isinstance(fmt.get("syntax"), str)
                    or fmt["syntax"] not in {"lark", "regex"}
                    or not isinstance(fmt.get("definition"), str)
                ):
                    _refuse(path + ".format", "unsupported custom tool format")
            else:
                _refuse(path + ".format", "unsupported custom tool format")
        return
    _closed(tool, {"type", "config"}, path)
    if kind != "namespace":
        _refuse(path, "unqualified nested tool family")
    config = _record(tool.get("config"), path + ".config")
    _closed(config, {"name", "description", "tools"}, path + ".config")
    if (
        not isinstance(config.get("name"), str)
        or not config["name"]
        or not isinstance(config.get("description"), str)
        or not is_array(config.get("tools"))
    ):
        _refuse(path + ".config", "invalid namespace declaration")
    names: set[str] = set()
    for index, child in enumerate(config["tools"]):
        at = f"{path}.config.tools[{index}]"
        child = _record(child, at)
        name = (
            _record(child.get("config"), at + ".config").get("name")
            if child.get("type") == "namespace"
            else child.get("name")
        )
        if not isinstance(name, str) or name in names:
            _refuse(at + ".name", "ambiguous nested tool identity")
        names.add(name)
        _definition(child, at, depth + 1)


def _output_part(value: Any, path: str) -> None:
    part = _record(value, path)
    kind = part.get("type")
    if not isinstance(kind, str):
        _refuse(path, "unsupported custom tool output part")
    if kind == "input_text":
        _closed(part, {"type", "text"}, path)
        if isinstance(part.get("text"), str):
            return
    elif kind in {"input_image", "input_file", "input_audio"}:
        _closed(
            part,
            {"type", "source"}
            | (
                {"format"}
                if kind == "input_audio"
                else {"filename", "detail"}
                if kind == "input_file"
                else {"detail"}
            ),
            path,
        )
        source = _record(part.get("source"), path + ".source")
        carrier = source.get("type")
        if not isinstance(carrier, str):
            _refuse(path + ".source", "invalid custom tool output source")
        fields = {"type", "mediaType"} | {
            "url": {"url"},
            "file_id": {"fileId", "provider"},
            "base64": {"data"},
        }.get(carrier, set())
        _closed(source, fields, path + ".source")
        if kind == "input_file":
            if "detail" in part or part.get("filename") is not None:
                _refuse(path, "unpreserved custom tool output control")
            if carrier == "base64":
                _refuse(path + ".source.mediaType", "unpreserved custom tool output control")
        if kind == "input_audio":
            media_type = source.get("mediaType")
            fmt = part.get("format", media_type)
            if not isinstance(fmt, str):
                _refuse(path, "unsupported custom tool output part")
            mapped = {"wav": "audio/wav", "mp3": "audio/mpeg"}.get(fmt, fmt)
            if (
                carrier == "base64"
                and isinstance(source.get("data"), str)
                and isinstance(media_type, str)
                and mapped == media_type
            ):
                return
        elif carrier in {"url", "file_id"}:
            if "mediaType" in source:
                _refuse(path + ".source.mediaType", "unpreserved custom tool output control")
            if isinstance(source.get("url" if carrier == "url" else "fileId"), str):
                return
        elif carrier == "base64" and all(
            isinstance(source.get(key), str) for key in ("mediaType", "data")
        ):
            return
    _refuse(path, "unsupported custom tool output part")


def admit_namespaced_responses_tools(request: Json, *, same_native: bool) -> None:
    """The compiled contract admits a closed subset of the generic Responses IR."""
    values = request.get("input")
    values = values if is_array(values) else []
    if not any(
        item["type"] == "additional_tools"
        or item["type"] in {"custom_tool_call", "function_call", "function_call_output"}
        and "namespace" in item
        for item in values
    ):
        return
    if not same_native:
        _refuse("$.input", "cross-native namespaced custom tool round trip")
    identities: set[str] = set()
    namespaces: set[str] = set()
    for index, item in enumerate(values):
        path = f"$.input[{index}]"
        kind = item["type"]
        if kind == "additional_tools":
            _closed(item, {"type", "id", "idSource", "role", "tools"}, path)
            if (
                "id" in item
                and not isinstance(item["id"], str)
                or item.get("role") != "developer"
                or not is_array(item.get("tools"))
            ):
                _refuse(path, "invalid additional tools declaration")
            identity = item.get("id", f"additional_tools_{index}")
            if identity in identities:
                _refuse(path + ".id", "ambiguous additional tools identity")
            identities.add(identity)
            for at, tool in enumerate(item["tools"]):
                location = f"{path}.tools[{at}]"
                tool = _record(tool, location)
                if tool.get("type") != "namespace":
                    _refuse(location, "unqualified additional tool family")
                config = _record(tool.get("config"), location + ".config")
                name = config.get("name")
                if not isinstance(name, str) or name in namespaces:
                    _refuse(location + ".config.name", "ambiguous namespace identity")
                namespaces.add(name)
                _definition(tool, location, 0)
        elif "namespace" in item and kind in {
            "custom_tool_call",
            "function_call",
            "function_call_output",
        }:
            fields = {"type", "id", "idSource", "callId", "name", "namespace", "status"}
            fields |= (
                {"output"}
                if kind == "function_call_output"
                else {"assistantMessageId", "callIdSource", "arguments", "argumentsMalformed"}
                if kind == "function_call"
                else {"assistantMessageId", "callIdSource", "input"}
            )
            _closed(item, fields, path)
            if not isinstance(item.get("callId"), str):
                _refuse(path, "invalid namespaced function replay")
            if kind != "function_call_output" and (
                not isinstance(item.get("assistantMessageId"), str)
                or item.get("callIdSource") != "provider"
                or not isinstance(item.get("name"), str)
                or not isinstance(
                    item.get("arguments" if kind == "function_call" else "input"), str
                )
            ):
                _refuse(path, "invalid namespaced function call replay")
            if kind == "function_call_output" and not (
                isinstance(item.get("output"), str) or is_array(item.get("output"))
            ):
                _refuse(path, "invalid namespaced function output replay")
            if not isinstance(item["namespace"], str) or not item["namespace"]:
                _refuse(path + ".namespace", "invalid custom tool namespace")
            if "status" in item and (
                not isinstance(item["status"], str)
                or item["status"] not in {"in_progress", "completed", "incomplete", "failed"}
            ):
                _refuse(path + ".status", "invalid namespaced function lifecycle status")
            if kind == "function_call_output" and is_array(item.get("output")):
                for at, part in enumerate(item["output"]):
                    _output_part(part, f"{path}.output[{at}]")
