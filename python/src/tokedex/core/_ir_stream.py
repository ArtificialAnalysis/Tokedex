"""Stateful canonical streams, preserving item identity and opaque replay state."""

from __future__ import annotations

import copy
from collections.abc import Iterable, Mapping
from typing import Any, cast

from tokedex.core.ir import (
    CanonicalResponse,
    CanonicalStreamEvent,
    CanonicalValidationError,
    ModelInvocationResult,
    ModelStreamEvent,
    assert_canonical_stream_event,
    assert_model_stream_event,
    canonical_value,
    is_candidate_model_stream_event,
)


class CanonicalStreamAccumulator:
    def __init__(self) -> None:
        self._response: dict[str, Any] | None = None
        self._output: list[dict[str, Any]] = []
        self._added: set[int] = set()
        self._terminal = False
        self._errored = False
        self._response_id: str | None = None
        self._sequence: int | None = None

    def _fail(self, field: str, message: str) -> None:
        raise CanonicalValidationError("$.stream" + ("." + field if field else ""), message)

    def _item(self, index: int, item_id: str) -> dict[str, Any]:
        if index >= len(self._output) or self._output[index]["id"] != item_id:
            self._fail("itemId", f"does not address output[{index}]")
        return self._output[index]

    def _set_item(self, index: int, item: dict[str, Any]) -> None:
        if index > len(self._output):
            self._fail("outputIndex", "cannot create a sparse output list")
        if index == len(self._output):
            self._output.append(item)
        else:
            self._output[index] = item
        if self._response is not None:
            self._response["output"] = copy.deepcopy(self._output)

    def _content(self, item: dict[str, Any]) -> list[dict[str, Any]]:
        if item["type"] == "reasoning" or (
            item["type"] == "message"
            and item["role"] == "assistant"
            and isinstance(item["content"], list)
        ):
            return cast(list[dict[str, Any]], item["content"])
        self._fail("contentIndex", "target item has no addressable content")
        raise AssertionError("unreachable")

    def _part(self, item: dict[str, Any], index: int) -> dict[str, Any]:
        content = self._content(item)
        if index >= len(content):
            self._fail("contentIndex", "does not address an existing part")
        return content[index]

    def _set_part(self, item: dict[str, Any], index: int, part: dict[str, Any]) -> None:
        content = self._content(item)
        if index > len(content):
            self._fail("contentIndex", "cannot create a sparse content list")
        if item["type"] == "reasoning" and part["type"] != "reasoning_text":
            self._fail("contentIndex", "reasoning content only accepts reasoning_text parts")
        if index == len(content):
            content.append(part)
        else:
            content[index] = part

    def apply(self, event: CanonicalStreamEvent | Mapping[str, Any]) -> None:
        raw = copy.deepcopy(canonical_value(event))
        assert_canonical_stream_event(raw)
        if self._terminal:
            self._fail("", "received an event after a terminal lifecycle event")
        if self._response_id is not None and raw["responseId"] != self._response_id:
            self._fail("responseId", "changed within one response stream")
        if self._sequence is not None and raw["sequenceNumber"] <= self._sequence:
            self._fail("sequenceNumber", "must increase monotonically")
        self._response_id, self._sequence = raw["responseId"], raw["sequenceNumber"]
        kind = raw["type"]
        if kind in {
            "response.created",
            "response.queued",
            "response.in_progress",
            "response.completed",
            "response.incomplete",
            "response.failed",
        }:
            self._response = raw["response"]
            self._output = copy.deepcopy(raw["response"]["output"])
            self._added = set(range(len(self._output)))
            self._terminal = kind in {
                "response.completed",
                "response.incomplete",
                "response.failed",
            }
            return
        if kind == "error":
            self._errored = self._terminal = True
            return
        if kind in {"opaque", "response.hosted_tool.progress"}:
            return
        index = raw["outputIndex"]
        if kind == "response.output_item.added":
            if index in self._added:
                self._fail("outputIndex", f"output[{index}] was already added")
            self._set_item(index, raw["item"])
            self._added.add(index)
            return
        item_id = raw["item"]["id"] if kind == "response.output_item.done" else raw["itemId"]
        item = self._item(index, item_id)
        if kind == "response.output_item.done":
            self._set_item(index, raw["item"])
            return
        if kind in {"response.content_part.added", "response.content_part.done"}:
            self._set_part(item, raw["contentIndex"], raw["part"])
        elif kind == "response.provider_replay_state.added":
            state = raw["state"]
            target = self._part(item, raw["contentIndex"]) if "contentIndex" in raw else item
            accepted = {
                "reasoning": {
                    "openai.reasoning",
                    "xai.reasoning",
                    "anthropic.thinking",
                    "minimax.thinking",
                    "anthropic.redacted_thinking",
                    "bedrock.reasoning",
                    "bedrock.redacted_reasoning",
                },
                "function_call": {"google.thought_signature"},
                "output_text": {"google.thought_signature"},
                "reasoning_text": {"google.thought_signature"},
                "output_audio": {"openai.audio"},
            }
            if state["type"] not in accepted.get(target["type"], set()):
                self._fail("providerState", "state cannot target this carrier")
            if "providerState" in target:
                self._fail("providerState", "carrier already owns provider replay state")
            target["providerState"] = [state]
        elif kind.startswith("response.reasoning_summary"):
            if item["type"] != "reasoning":
                self._fail("summary", "target is not reasoning")
            summary = item["summary"]
            offset = raw.get("summaryIndex", raw.get("contentIndex"))
            if offset > len(summary):
                self._fail("summaryIndex", "cannot create a sparse summary list")
            if offset == len(summary):
                summary.append({"type": "summary_text", "text": ""})
            if "part" in raw:
                summary[offset] = raw["part"]
            else:
                summary[offset]["text"] = (
                    summary[offset]["text"] + raw["delta"] if "delta" in raw else raw["text"]
                )
        elif kind == "response.output_text.annotation.added":
            part = self._part(item, raw["contentIndex"])
            if part["type"] != "output_text":
                self._fail("annotation", "target is not output_text")
            annotations, offset = part["annotations"], raw["annotationIndex"]
            if offset > len(annotations):
                self._fail("annotationIndex", "cannot create a sparse annotation list")
            if offset == len(annotations):
                annotations.append(raw["annotation"])
            else:
                annotations[offset] = raw["annotation"]
        elif any(
            prefix in kind
            for prefix in (
                "function_call_arguments",
                "custom_tool_call_input",
                "mcp_call_arguments",
                "code_interpreter_call_code",
            )
        ):
            target_type, field = next(
                (target, field)
                for prefix, target, field in [
                    ("function_call_arguments", "function_call", "arguments"),
                    ("custom_tool_call_input", "custom_tool_call", "input"),
                    ("mcp_call_arguments", "mcp_call", "arguments"),
                    ("code_interpreter_call_code", "code_interpreter_call", "code"),
                ]
                if prefix in kind
            )
            if item["type"] != target_type:
                self._fail("payload", "event does not match the target tool family")
            if "name" in raw and raw["name"] != item["name"]:
                self._fail("name", "must match the target function name")
            item[field] = item.get(field, "") + raw["delta"] if "delta" in raw else raw["value"]
        else:
            part = self._part(item, raw["contentIndex"])
            family = kind.removeprefix("response.").rsplit(".", 1)[0]
            target_type, field = {
                "output_text": ("output_text", "text"),
                "refusal": ("refusal", "refusal"),
                "reasoning_text": ("reasoning_text", "text"),
                "audio": ("output_audio", "data"),
                "audio.transcript": ("output_audio", "transcript"),
            }[family]
            if part["type"] != target_type:
                self._fail("contentIndex", "event does not match the target content type")
            if "delta" in raw:
                part[field] = part.get(field, "") + raw["delta"]
            else:
                value_key = {"data": "audio"}.get(field, field)
                if value_key in raw:
                    part[field] = raw[value_key]
        self._set_item(index, item)

    def current(self) -> CanonicalResponse | None:
        return (
            CanonicalResponse.model_validate(copy.deepcopy(self._response))
            if self._response is not None
            else None
        )

    def value(self) -> CanonicalResponse:
        if self._errored:
            self._fail("", "stream ended with an error event rather than a terminal response")
        if not self._terminal or self._response is None:
            self._fail("", "stream has not reached a terminal response")
        return CanonicalResponse.model_validate(copy.deepcopy(self._response))


class ModelInvocationAccumulator:
    def __init__(self) -> None:
        self.accumulators: dict[int, CanonicalStreamAccumulator] = {}
        self.coordinates: dict[int, dict[str, int]] = {}
        self.invocation: dict[str, Any] | None = None
        self.terminal: dict[str, Any] | None = None

    def apply(self, wrapped: ModelStreamEvent | Mapping[str, Any]) -> None:
        raw = canonical_value(wrapped)
        assert_model_stream_event(raw)
        if self.terminal is not None:
            raise CanonicalValidationError(
                "$.stream", "received an event after an invocation terminal"
            )
        if not is_candidate_model_stream_event(raw):
            if self.accumulators:
                raise CanonicalValidationError(
                    "$.stream", "cannot mix invocation and candidate events"
                )
            self.terminal = raw["event"]["result"]
            return
        index = raw["responseIndex"]
        coordinate = {key: raw[key] for key in ("responseIndex", "inputIndex", "candidateIndex")}
        if index in self.coordinates and coordinate != self.coordinates[index]:
            raise CanonicalValidationError("$.stream.coordinate", "changed within one response")
        self.coordinates[index] = coordinate
        if "invocation" in raw:
            incoming = raw["invocation"]
            if self.invocation is None and "id" not in incoming:
                raise CanonicalValidationError(
                    "$.stream.invocation.id", "must be observed before other invocation metadata"
                )
            self.invocation = self.invocation or {}
            for key, value in incoming.items():
                if (
                    key in {"id", "providerInvocationId", "model", "createdAt"}
                    and key in self.invocation
                    and self.invocation[key] != value
                ):
                    raise CanonicalValidationError(
                        "$.stream.invocation." + key, "changed within one invocation"
                    )
                self.invocation[key] = copy.deepcopy(value)
        accumulator = self.accumulators.setdefault(index, CanonicalStreamAccumulator())
        accumulator.apply(raw["event"])

    def value(self) -> ModelInvocationResult:
        if self.terminal is not None:
            return ModelInvocationResult.model_validate(self.terminal)
        ordered = sorted(self.accumulators)
        return ModelInvocationResult.model_validate(
            {
                **({"invocation": self.invocation} if self.invocation is not None else {}),
                "responses": [
                    canonical_value(self.accumulators[index].value()) for index in ordered
                ],
                "coordinates": [self.coordinates[index] for index in ordered],
            }
        )


def accumulate_model_invocation_stream(
    events: Iterable[ModelStreamEvent | Mapping[str, Any]],
) -> ModelInvocationResult:
    accumulator = ModelInvocationAccumulator()
    for event in events:
        accumulator.apply(event)
    return accumulator.value()


def accumulate_canonical_stream(
    events: Iterable[ModelStreamEvent | Mapping[str, Any]],
) -> list[CanonicalResponse]:
    def candidates() -> Iterable[ModelStreamEvent | Mapping[str, Any]]:
        for wrapped in events:
            if not is_candidate_model_stream_event(wrapped):
                raise CanonicalValidationError(
                    "$.stream",
                    "candidate response accumulation does not accept an invocation terminal",
                )
            yield wrapped

    return accumulate_model_invocation_stream(candidates()).responses
