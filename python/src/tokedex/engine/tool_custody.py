"""Owned public tool handles for signed native Chat and Messages continuations."""

from __future__ import annotations

import copy
import json
import re
import uuid
from collections.abc import Callable
from dataclasses import asdict, dataclass, field
from typing import Any

from tokedex.catalogue import canonical_json, single_wire_operation
from tokedex.codecs import gemini
from tokedex.codecs.canonical import CHAT, MESSAGES, items, refuse
from tokedex.codecs.request_issues import items_without_message_names
from tokedex.codecs.responses_cache import items_without_breakpoints
from tokedex.core.ir import (
    CanonicalResponse,
    CanonicalStreamEvent,
    declared_tool_argument_defaults,
    without_echoed_argument_defaults,
)
from tokedex.engine.state import (
    MAX_BUFFERED_STREAM_BYTES,
    ReservableResponseContinuationStore,
    StoredContinuation,
    exceeds_response_record,
)

Json = dict[str, Any]
_PREFIX = "tokedex_public_tool_"
_HANDLE = re.compile(r"^tokedex_public_tool_([0-9a-f-]{36})_(0|[1-9][0-9]*)$")
_GENERATED = re.compile(r"^(?:resp|msg|rs|call|item)_[0-9a-f]{32}$")


def _call(item: Json) -> bool:
    return item.get("type") in {"function_call", "custom_tool_call"}


def _result(item: Json) -> bool:
    return item.get("type") in {"function_call_output", "custom_tool_call_output"}


def _payload(item: Json) -> str:
    # A custom input is a literal string. Only function arguments are JSON.
    return str(item["input" if item["type"] == "custom_tool_call" else "arguments"])


def has_handles(rows: list[Json]) -> bool:
    return any(item.get("callId", "").startswith(_PREFIX) for item in rows)


def supports(group: Json) -> bool:
    # Custody retains one replay contract, so a Group on several wires has none.
    if len(group["operations"]) != 1:
        return False
    operation = single_wire_operation(group)
    bindings = {entry["behaviorContractId"] for entry in operation["effectiveBehaviorBindings"]}
    return (
        group["clientDialectId"] in {CHAT, MESSAGES}
        and operation.get("replayContractId") == "google.generate-content.replay.v1"
        and operation.get("responseContractId") == "google.generate-content.response.v1"
        and group["continuationPolicyId"] == "canonical-history"
        and {
            "behavior.google.generate-content.function-roundtrip.v1",
            "behavior.google.generate-content.opaque-signed-tool-continuation.v1",
        }
        <= bindings
    )


def _bounded(value: Any) -> None:
    if exceeds_response_record(value):
        refuse("$.input", "public tool custody history exceeds its bounded record")


def _visible_call(call: Json) -> Json:
    custom = call.get("custom")
    return {
        "type": "custom_tool_call" if custom else "function_call",
        "callId": call["publicCallId"],
        "name": call["name"],
        "input" if custom else "arguments": call["arguments"],
    }


def _visible_text(assistant: str, texts: list[str]) -> Json:
    return {
        "type": "message",
        "role": "assistant",
        "assistantMessageId": assistant,
        "content": [{"type": "output_text", "text": text, "annotations": []} for text in texts],
    }


def _normalize(rows: list[Json], calls: list[Json]) -> list[Json]:
    by_id = {call["publicCallId"]: call for call in calls}
    groups: dict[str, int] = {}
    normalized: list[Json] = []
    for source in rows:
        item = copy.deepcopy(source)
        if _GENERATED.fullmatch(item.get("id", "")):
            item.pop("id", None)
        item.pop("idSource", None)
        if item["type"] == "function_call":
            call = by_id.get(item["callId"])
            arguments = item["arguments"]
            if call is not None:
                arguments = without_echoed_argument_defaults(
                    arguments, call["arguments"], call.get("argumentDefaults")
                )
            try:
                item["arguments"] = canonical_json(json.loads(arguments))
            except ValueError:
                item["arguments"] = arguments
        if item["type"] == "message" and isinstance(item["content"], str):
            item["content"] = [
                {"type": "output_text", "text": item["content"], "annotations": []}
                if item["role"] == "assistant"
                else {"type": "input_text", "text": item["content"]}
            ]
        if _result(item) and isinstance(item["output"], str):
            item["output"] = [{"type": "input_text", "text": item["output"]}]
        identity = item.get("assistantMessageId")
        if isinstance(identity, str) and _GENERATED.fullmatch(identity):
            item["assistantMessageId"] = str(groups.setdefault(identity, len(groups)))
        normalized.append(item)
    ordered: list[Json] = []
    index = 0
    while index < len(normalized):
        end = index + 1
        group = normalized[index].get("assistantMessageId")
        if group is not None:
            while end < len(normalized) and normalized[end].get("assistantMessageId") == group:
                end += 1
        ordered.extend(sorted(normalized[index:end], key=canonical_json))
        index = end
    return ordered


def comparable_history(history: list[Json]) -> list[Json]:
    """The caller's history without what it can change between turns and Gemini is never sent.

    A caching client moves its marks, and one that names its participants adds a name to the
    turn it was answered with. Custody records and compares neither.
    """
    return items_without_message_names(items_without_breakpoints(history))


async def restore(
    request: Json,
    dialect: str,
    owner: str,
    digest: str,
    store: ReservableResponseContinuationStore,
    now: Callable[[], float],
    policy: str | None = None,
) -> tuple[Json, StoredContinuation | None]:
    asked = items(request)
    public = comparable_history(asked)
    turns: dict[str, list[Json]] = {}
    for item in public:
        handle = item.get("callId", "")
        if not handle.startswith(_PREFIX):
            continue
        match = _HANDLE.fullmatch(handle)
        if match is None:
            refuse("$.input", "public tool custody handle is malformed")
        if _call(item):
            turns.setdefault(match[1], []).append(item)
    if not turns:
        if any(item.get("callId", "").startswith(_PREFIX) for item in public):
            refuse("$.input", "public tool result lacks its retained assistant turn")
        return request, None

    async def read(record_id: str) -> StoredContinuation:
        record = await store.get(owner, record_id)
        custody = record.tool_custody if record is not None else None
        if (
            record is None
            or custody is None
            or record.owner_key != owner
            or record.model != request["model"]
            or record.expires_at <= now()
            or custody.get("authorityDigest") != digest
            or custody.get("dialect") != dialect
        ):
            refuse("$.input", "public tool custody is missing, expired or outside this authority")
        _bounded(custody)
        return record

    def mismatch() -> tuple[Json, None]:
        if policy != "best_effort":
            refuse(
                "$.input", "public tool custody history differs from its retained assistant turn"
            )
        # The reviewed provider placeholder handles caller-owned rewritten history.
        # No stored native bytes, call identities, or routing authority are restored.
        return request, None

    latest = await read(next(reversed(turns)))
    assert latest.tool_custody is not None
    custody = latest.tool_custody
    chain: list[str] = [*custody.get("ancestry", []), latest.response_id]
    if list(turns)[-len(chain) :] != chain:
        return mismatch()
    records: list[StoredContinuation] = []
    calls: list[Json] = []
    for record_id in chain:
        record = latest if record_id == latest.response_id else await read(record_id)
        assert record.tool_custody is not None
        owned = record.tool_custody
        if owned.get("ancestry", []) != [ancestor.response_id for ancestor in records]:
            refuse("$.input", "public tool custody ancestry differs from its retained chain")
        owned_calls: list[Json] = owned["calls"]
        actual = turns[record_id]
        if len(actual) != len(owned_calls):
            refuse("$.input", "public tool custody assistant call structure changed")
        for item, call in zip(actual, owned_calls, strict=True):
            expected_call = _visible_call(call)
            compared = {key: item.get(key) for key in expected_call}
            if item["type"] != expected_call["type"]:
                refuse("$.input", "public tool custody call type changed")
            if _normalize([compared], owned_calls) != _normalize([expected_call], owned_calls):
                refuse("$.input", "public tool custody assistant call structure changed")
        group = actual[0].get("assistantMessageId")
        assistant = [item for item in public if item.get("assistantMessageId") == group]
        visible: list[Json] = owned["visibleHistory"]
        expected_assistant = visible[owned["assistantStart"] :]
        if _normalize(assistant, owned_calls) != _normalize(expected_assistant, owned_calls):
            refuse("$.input", "public tool custody assistant turn changed")
        records.append(record)
        calls.extend(owned_calls)
    expected: list[Json] = custody["visibleHistory"]
    if _normalize(public[: len(expected)], calls) != _normalize(expected, calls):
        return mismatch()
    mappings = {call["publicCallId"]: call["nativeCallId"] for call in calls}
    suffix = copy.deepcopy(public[len(expected) :])
    seen = {
        item["callId"]
        for item in public[: len(expected)]
        if _result(item) and item["callId"] in mappings
    }
    appended = False
    current_input = False
    for item in suffix:
        if not _result(item) or not item.get("callId", "").startswith(_PREFIX):
            current_input = True
            continue
        if current_input:
            refuse("$.input", "public tool results must precede current input")
        call_id = item["callId"]
        if call_id in mappings:
            call = next(c for c in calls if c["publicCallId"] == call_id)
            if (item["type"] == "custom_tool_call_output") != bool(call.get("custom")):
                refuse("$.input", "public tool custody result type changed")
            if call_id in seen:
                refuse("$.input", "public tool custody has duplicate tool results")
            seen.add(call_id)
            appended = True
            item["callId"] = mappings[call_id]
        elif call_id.startswith(_PREFIX):
            refuse("$.input", "public tool result is outside its retained assistant turn")
    if not appended:
        refuse("$.input", "public tool custody requires a result for the retained tool turn")
    native = [*copy.deepcopy(latest.history), *suffix]
    # One of the caller's cache marks and one of its message names go back on. Where they sit
    # decides nothing: they are there for the encoder to report, or under strict to refuse.
    last = max(index for index, item in enumerate(native) if _call(item))
    if items_without_breakpoints(asked) is not asked:
        native[last]["promptCacheBreakpoint"] = {"type": "prompt_cache_breakpoint"}
    names = [item.get("name") for item in asked if item["type"] == "message"]
    named = next((name for name in names if name is not None), None)
    if named is not None:
        # Where Chat ingress puts the name of a turn that is only calls: before the first of them.
        group = native[last]["assistantMessageId"]
        first = next(
            index
            for index, item in enumerate(native)
            if _call(item) and item["assistantMessageId"] == group
        )
        native.insert(
            first,
            {
                "type": "message",
                "role": "assistant",
                "assistantMessageId": group,
                "name": named,
                "content": [],
            },
        )
    return {**request, "input": native}, latest


@dataclass
class ToolCustody:
    public_input: list[Json]
    request: Json
    dialect: str
    owner: str
    digest: str
    store: ReservableResponseContinuationStore
    expires_at: float
    record_id: str = field(default_factory=lambda: str(uuid.uuid4()))
    ancestry: list[str] = field(default_factory=list[str])
    calls: list[Json] = field(default_factory=list[Json])
    buffered: list[CanonicalStreamEvent] = field(default_factory=list[CanonicalStreamEvent])
    buffered_bytes: int = 0
    committed: bool = False

    def check(self) -> None:
        _bounded([self.public_input, items(self.request)])

    def buffer(self, event: CanonicalStreamEvent) -> None:
        self.buffered_bytes += len(event.model_dump_json().encode())
        if self.buffered_bytes > MAX_BUFFERED_STREAM_BYTES:
            refuse("$.stream", "public tool custody stream exceeds its bounded record")
        self.buffered.append(event)

    async def finalize(
        self, response: CanonicalResponse, deployment: Json, account_digest: str, revision: str
    ) -> CanonicalResponse:
        raw: Json = response.model_dump(by_alias=True, exclude_unset=True)
        native_calls = [
            item
            for item in raw["output"]
            if item["type"] == "function_call"
            or (self.dialect == CHAT and item["type"] == "custom_tool_call")
        ]
        if not native_calls:
            return response
        if (
            len({item["callId"] for item in native_calls}) != len(native_calls)
            or len({item["assistantMessageId"] for item in native_calls}) != 1
            or any(
                item["type"] not in {"message", "reasoning"} and item not in native_calls
                for item in raw["output"]
            )
        ):
            refuse("$.output", "public tool custody requires one unambiguous function-tool turn")
        tools: list[Json] = self.request.get("tools") or []
        schemas: Json = {
            tool["name"]: tool.get("parameters") for tool in tools if tool["type"] == "function"
        }
        for index, item in enumerate(native_calls):
            self.calls.append(
                {
                    "publicCallId": f"{_PREFIX}{self.record_id}_{index}",
                    "nativeCallId": item["callId"],
                    "name": item["name"],
                    "arguments": _payload(item),
                    "custom": item["type"] == "custom_tool_call",
                    "argumentDefaults": declared_tool_argument_defaults(schemas.get(item["name"])),
                }
            )
        public = response.model_copy(
            update={"output": [self._item(item) for item in raw["output"]]}
        )
        streaming = bool(self.request.get("stream"))
        # A buffered reply joins texts once their signatures are gone. A stream has sent each apart.
        shown = gemini.serving_response(response if streaming else public, streaming=streaming)
        visible: list[Json] = []
        texts: list[str] = []
        assistant = "msg_" + uuid.uuid4().hex
        calls = iter(self.calls)
        for item in shown.model_dump(by_alias=True, exclude_unset=True)["output"]:
            if _call(item):
                visible.append(
                    {
                        **_visible_call(next(calls)),
                        "assistantMessageId": assistant,
                        "callIdSource": "provider",
                    }
                )
            elif item["type"] == "message":
                if any(part["type"] != "output_text" for part in item["content"]):
                    refuse("$.output", "public tool custody requires text and function calls")
                parts = [part["text"] for part in item["content"]]
                texts.extend(parts)
                visible.append(_visible_text(assistant, parts))
        if self.dialect == CHAT and len(texts) > 1:
            # Chat has one text per message, so text a call interrupted comes back joined and
            # before the calls.
            visible = [
                _visible_text(assistant, ["".join(texts)]),
                *(item for item in visible if _call(item)),
            ]
        custody = {
            "authorityDigest": self.digest,
            "dialect": self.dialect,
            "visibleHistory": [*self.public_input, *visible],
            "assistantStart": len(self.public_input),
            "ancestry": self.ancestry,
            "calls": self.calls,
        }
        history = [*comparable_history(items(self.request)), *raw["output"]]
        record = StoredContinuation(
            response_id=self.record_id,
            owner_key=self.owner,
            revision=revision,
            model=self.request["model"],
            history=history,
            deployment_id=deployment["deploymentId"],
            provider_response_id=None,
            account_digest=account_digest,
            operation_id=deployment["operation"]["operationId"],
            expires_at=self.expires_at,
            tool_custody=custody,
        )
        _bounded(asdict(record))
        self.committed = True
        await self.store.commit(record)
        return public

    def _item(self, item: Json) -> Json:
        result = copy.deepcopy(item)
        if _call(item):
            call = next((c for c in self.calls if c["nativeCallId"] == item["callId"]), None)
            if (
                not call
                or call["name"] != item["name"]
                or call["custom"] != (item["type"] == "custom_tool_call")
                or not call["arguments"].startswith(_payload(item))
            ):
                refuse("$.stream", "public tool call differs from the committed response")
            result["callId"] = call["publicCallId"]
            result.pop("providerState", None)
        elif item["type"] in {"message", "reasoning"}:
            for part in result.get("content", []):
                part.pop("providerState", None)
        return result

    def events(self) -> list[CanonicalStreamEvent]:
        result: list[CanonicalStreamEvent] = []
        for event in self.buffered:
            raw: Json = event.model_dump(by_alias=True, exclude_unset=True)
            if self.calls:
                if raw["type"] == "response.provider_replay_state.added":
                    continue
                if "item" in raw:
                    raw["item"] = self._item(raw["item"])
                if "part" in raw:
                    raw["part"].pop("providerState", None)
                if "response" in raw:
                    raw["response"]["output"] = [
                        self._item(item) for item in raw["response"]["output"]
                    ]
            projected = CanonicalStreamEvent.model_validate(raw)
            setattr(projected, "_fidelity", getattr(event, "_fidelity", None))
            result.append(projected)
        return result
