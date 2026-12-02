"""Protocol custom-tool carriers shared by provider and compiled execution."""

from __future__ import annotations

import copy
import json
from typing import Any

from tokedex.core._internal.json import array_value, is_array, is_object
from tokedex.core.ir import FidelityError, FidelityIssue

Json = dict[str, Any]


def restore_custom_calls(response: Any, prepared: Json) -> Any:
    names = prepared.get("_customToolNames", set())
    if not names:
        return response
    output = copy.deepcopy(response.output)
    for item in output:
        if item["type"] == "function_call" and item["name"] in names:
            value = CustomToolStreamProjection.decode_input(item.pop("arguments"), complete=True)
            item["type"] = "custom_tool_call"
            item["input"] = value
            item.pop("argumentsMalformed", None)
            item.pop("providerState", None)
    return response.model_copy(update={"output": output})


class CustomToolStreamProjection:
    """Decode the approved string-function carrier incrementally, including escapes."""

    def __init__(self, prepared: Json):
        self.names: set[str] = prepared.get("_customToolNames", set())
        self.calls: dict[str, tuple[str, str]] = {}

    def project(self, event: Json) -> Json | None:
        if not self.names:
            return event
        kind = event["type"]
        item = event.get("item")
        if (
            kind in {"response.output_item.added", "response.output_item.done"}
            and item
            and item["type"] == "function_call"
            and item["name"] in self.names
        ):
            event = copy.deepcopy(event)
            item = event["item"]
            self.calls.setdefault(item["id"], ("", ""))
            arguments = item.pop("arguments")
            item["type"] = "custom_tool_call"
            item["input"] = (
                self.decode_input(arguments, complete=kind.endswith(".done")) if arguments else ""
            )
            return event
        item_id = event.get("itemId")
        if item_id not in self.calls:
            return event
        if kind == "response.function_call_arguments.delta":
            raw, emitted = self.calls[item_id]
            raw += event["delta"]
            value = self.decode_input(raw, complete=False)
            if not value.startswith(emitted):
                raise ValueError("custom tool string input changed during streaming")
            self.calls[item_id] = (raw, value)
            if value == emitted:
                return None
            event = {
                **event,
                "type": "response.custom_tool_call_input.delta",
                "delta": value[len(emitted) :],
            }
        elif kind == "response.function_call_arguments.done":
            event = {
                **event,
                "type": "response.custom_tool_call_input.done",
                "value": self.decode_input(event["value"], complete=True),
            }
            event.pop("name", None)
        return event

    @staticmethod
    def decode_input(raw: str, *, complete: bool) -> str:
        if complete:
            parsed = json.loads(raw)
            if (
                not is_object(parsed)
                or set(parsed) != {"input"}
                or not isinstance(parsed["input"], str)
            ):
                raise ValueError("custom tool carrier must contain one string input")
            return parsed["input"]
        import re

        match = re.search(r'"input"\s*:\s*"', raw)
        if match is None:
            return ""
        encoded = raw[match.end() :]
        # raw_decode supplies the complete JSON string prefix. Incomplete escape
        # sequences are held until a following fragment completes them.
        for count in range(len(encoded), -1, -1):
            candidate = encoded[:count]
            try:
                value, _ = json.JSONDecoder().raw_decode('"' + candidate + '"')
            except ValueError:
                continue
            if isinstance(value, str) and not any(
                0xD800 <= ord(character) <= 0xDFFF for character in value
            ):
                return value
        return ""


def xai_custom_tool_names(request: Json) -> set[str]:
    return {tool["name"] for tool in array_value(request.get("tools")) if tool["type"] == "custom"}


def prepare_xai_custom_tools(request: Json) -> Json:
    """xAI carries a custom tool as one function whose argument is a string."""
    result = copy.deepcopy(request)
    names: set[str] = set()
    for index, tool in enumerate(array_value(result.get("tools"))):
        if tool["type"] in {"custom", "function"}:
            if tool["name"] in names:
                raise FidelityError(
                    [FidelityIssue(path="$.tools", feature="tool name declared twice")], "request"
                )
            names.add(tool["name"])
        if tool["type"] != "custom":
            continue
        format: Json = tool.get("format") or Json()
        if format.get("type") == "grammar":
            raise FidelityError(
                [
                    FidelityIssue(
                        path=f"$.tools[{index}].format",
                        feature="grammar-constrained custom tool",
                        reason="A string function argument cannot enforce the custom tool grammar.",
                    )
                ],
                "request",
            )
        property: Json = {"type": "string"}
        if tool.get("format") is not None:
            property["description"] = (
                "Input constrained by the caller's custom format: "
                + json.dumps(tool["format"], ensure_ascii=False, separators=(",", ":"))
            )
        converted: Json = {
            "type": "function",
            "name": tool["name"],
            "parameters": {
                "type": "object",
                "properties": {"input": property},
                "required": ["input"],
                "additionalProperties": False,
            },
        }
        if tool.get("description") is not None:
            converted["description"] = tool["description"]
        tool.clear()
        tool.update(converted)
    choice = result.get("toolChoice")
    if is_object(choice) and choice.get("type") == "custom":
        choice["type"] = "function"
    history = array_value(result["input"]) if is_array(result.get("input")) else list[Any]()
    for item in history:
        if item["type"] == "custom_tool_call":
            item["type"] = "function_call"
            item["arguments"] = json.dumps(
                {"input": item.pop("input")}, ensure_ascii=False, separators=(",", ":")
            )
        elif item["type"] == "custom_tool_call_output":
            item["type"] = "function_call_output"
    return result


class XaiCustomToolStreamProjection:
    """Publish complete custom input only after its function carrier validates."""

    def __init__(self, names: set[str]) -> None:
        self.names = names
        self.calls: set[str] = set()
        self.sequence = 0

    def _item(self, item: Json, *, added: bool = False) -> Json:
        item = copy.deepcopy(item)
        if item.get("type") != "function_call" or item.get("name") not in self.names:
            return item
        self.calls.add(item["id"])
        arguments = item.pop("arguments", "")
        item["type"] = "custom_tool_call"
        item["input"] = (
            "" if added else CustomToolStreamProjection.decode_input(arguments, complete=True)
        )
        item.pop("argumentsMalformed", None)
        item.pop("providerState", None)
        return item

    def project(self, event: Json) -> list[Json]:
        value = copy.deepcopy(event)
        kind = value["type"]
        result: list[Json]
        if kind == "response.function_call_arguments.delta" and value.get("itemId") in self.calls:
            return []
        if kind == "response.function_call_arguments.done" and value.get("itemId") in self.calls:
            input = CustomToolStreamProjection.decode_input(value.pop("value", ""), complete=True)
            value.pop("name", None)
            result = [
                *(
                    [{**value, "type": "response.custom_tool_call_input.delta", "delta": input}]
                    if input
                    else []
                ),
                {**value, "type": "response.custom_tool_call_input.done", "value": input},
            ]
        else:
            if kind in {"response.output_item.added", "response.output_item.done"}:
                value["item"] = self._item(value["item"], added=kind.endswith(".added"))
            if is_object(value.get("response")):
                value["response"]["output"] = [
                    self._item(item) for item in value["response"]["output"]
                ]
            result = [value]
        for value in result:
            value["sequenceNumber"] = self.sequence
            self.sequence += 1
        return result
