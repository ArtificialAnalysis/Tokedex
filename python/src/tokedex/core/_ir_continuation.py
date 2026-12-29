"""Scoped continuation leases and replay custody shared by native SDK hosts."""

from __future__ import annotations

import copy
import json
import math
import re
import time
from collections.abc import Callable, Mapping
from typing import Any, Protocol, cast

from tokedex.core._ir_validation import validate

Json = dict[str, Any]
_TARGET_FIELDS = {
    "originDeploymentId",
    "providerProfileId",
    "provider",
    "continuationDomain",
    "model",
}
_CALLS = {
    "function_call",
    "custom_tool_call",
    "computer_call",
    "local_shell_call",
    "shell_call",
    "apply_patch_call",
    "tool_search_call",
    "program",
}
_RESULTS = {
    "function_call_output",
    "custom_tool_call_output",
    "computer_call_output",
    "local_shell_call_output",
    "shell_call_output",
    "apply_patch_call_output",
    "tool_search_output",
    "program_output",
}


def _record(value: Any, allowed: set[str]) -> Json:
    if not isinstance(value, dict) or set(cast(Json, value)) - allowed:
        raise TypeError("Continuation value contains malformed fields")
    return cast(Json, value)


def _text(value: Any, *, bounded: bool = False) -> str:
    if not isinstance(value, str) or not value.strip() or (bounded and len(value.encode()) > 8192):
        raise TypeError("Continuation identity must be non-empty and bounded")
    return value


def _target(value: Any, *, bounded: bool = False) -> Json:
    parsed = _record(value, _TARGET_FIELDS)
    return {key: _text(parsed.get(key), bounded=bounded) for key in sorted(_TARGET_FIELDS)}


def _key(key: Json) -> None:
    fields = (
        {"type", "callId"} if key.get("type") == "tool_call" else {"type", "provider", "handle"}
    )
    _record(key, fields)
    if key.get("type") not in {"tool_call", "provider_handle"}:
        raise TypeError("Continuation lookup key type is invalid")
    for field in fields - {"type"}:
        _text(key.get(field))


def continuation_key_id(key: Json) -> str:
    _key(key)
    return (
        "tool_call\0" + key["callId"]
        if key["type"] == "tool_call"
        else "provider_handle\0" + key["provider"] + "\0" + key["handle"]
    )


def parse_continuation_native_witness(value: Any) -> Json:
    witness = _record(
        value, {"version", "dispatchTarget", "authorityDigest", "accountDigest", "blocks"}
    )
    if (
        type(witness.get("version")) is not int
        or witness["version"] != 1
        or not isinstance(witness.get("blocks"), list)
        or len(witness["blocks"]) > 64
    ):
        raise TypeError("Continuation native witness version or blocks are malformed")

    def digest(value: Any) -> str:
        if not isinstance(value, str) or re.fullmatch(r"sha256:[0-9a-f]{64}", value) is None:
            raise TypeError("Continuation native witness digest is malformed")
        return value

    blocks: list[Json] = []
    handles: set[str] = set()
    for value in witness["blocks"]:
        block = _record(value, {"lookupHandle", "segmentTarget", "blockDigest", "echoPrefixDigest"})
        handle = block.get("lookupHandle")
        if (
            not isinstance(handle, str)
            or re.fullmatch(r"native-witness:sha256:[0-9a-f]{64}", handle) is None
            or handle in handles
        ):
            raise TypeError("Continuation native witness lookup handles are malformed")
        handles.add(handle)
        blocks.append(
            {
                "lookupHandle": handle,
                "segmentTarget": _target(block.get("segmentTarget"), bounded=True),
                "blockDigest": digest(block.get("blockDigest")),
                "echoPrefixDigest": digest(block.get("echoPrefixDigest")),
            }
        )
    return {
        "version": 1,
        "dispatchTarget": _target(witness.get("dispatchTarget"), bounded=True),
        "authorityDigest": digest(witness.get("authorityDigest")),
        "accountDigest": digest(witness.get("accountDigest")),
        "blocks": blocks,
    }


def _encoded(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()


def assert_continuation_native_witness_lease(lease: Json) -> None:
    if "nativeWitness" not in lease:
        return
    witness = parse_continuation_native_witness(lease["nativeWitness"])
    keys = {continuation_key_id(key) for key in lease["keys"]}
    for block in witness["blocks"]:
        key = {
            "type": "provider_handle",
            "provider": block["segmentTarget"]["provider"],
            "handle": block["lookupHandle"],
        }
        if continuation_key_id(key) not in keys:
            raise TypeError("Continuation native witness has no matching lookup key")
    if not 1 <= len(lease["keys"]) <= 64:
        raise TypeError("Continuation native witness lookup-key count is invalid")
    encoded = [(continuation_key_id(key).encode(), _encoded(key)) for key in lease["keys"]]
    if any(len(key) > 8192 or len(raw) > 8192 for key, raw in encoded):
        raise TypeError("Continuation native witness lookup key is too large")
    size = (
        len(_encoded({**lease, "nativeWitness": witness, "keys": []}))
        + len(lease["leaseId"].encode())
        + sum(len(key) + len(raw) for key, raw in encoded)
    )
    if size > 65536:
        raise TypeError("Continuation native witness lease is too large")


def clone_provider_continuation_lease(lease: Json) -> Json:
    result = copy.deepcopy(lease)
    if "nativeWitness" in lease:
        result["nativeWitness"] = parse_continuation_native_witness(lease["nativeWitness"])
    return result


def prune_continuation_native_witness(lease: Json) -> Json:
    result = clone_provider_continuation_lease(lease)
    if "nativeWitness" in result:
        keys = {continuation_key_id(key) for key in result["keys"]}
        result["nativeWitness"]["blocks"] = [
            block
            for block in result["nativeWitness"]["blocks"]
            if continuation_key_id(
                {
                    "type": "provider_handle",
                    "provider": block["segmentTarget"]["provider"],
                    "handle": block["lookupHandle"],
                }
            )
            in keys
        ]
    return result


def _lease(lease: Json) -> None:
    _record(
        lease,
        {
            "schemaVersion",
            "leaseId",
            "ownerKey",
            "publicModelGroup",
            "target",
            "reason",
            "keys",
            "replayItems",
            "nativeWitness",
            "createdAt",
            "expiresAt",
        },
    )
    if type(lease.get("schemaVersion")) is not int or lease["schemaVersion"] != 1:
        raise TypeError("Continuation lease schemaVersion must be 1")
    for field in ("leaseId", "ownerKey", "publicModelGroup"):
        _text(lease.get(field))
    _target(lease.get("target"))
    if lease.get("reason") not in {
        "client_tool_calls",
        "provider_pause",
        "provider_continuation_handle",
    }:
        raise TypeError("Continuation reason is invalid")
    if not isinstance(lease.get("keys"), list) or not lease["keys"]:
        raise TypeError("Continuation lease must contain lookup keys")
    for key in lease["keys"]:
        _key(key)
    calls = {key["callId"] for key in lease["keys"] if key["type"] == "tool_call"}
    seen: set[str] = set()
    for replay in lease.get("replayItems", []):
        _record(replay, {"type", "callId", "name", "arguments", "providerState"})
        if (
            replay.get("type") != "function_call"
            or replay.get("callId") not in calls
            or replay["callId"] in seen
        ):
            raise TypeError("Continuation replay has no unique matching call key")
        _text(replay.get("name"))
        if (
            not isinstance(replay.get("arguments"), str)
            or not isinstance(replay.get("providerState"), list)
            or len(replay["providerState"]) != 1
        ):
            raise TypeError("Continuation replay state is malformed")
        validate("ProviderReplayStateSchema", replay["providerState"][0])
        if replay["providerState"][0]["type"] != "google.thought_signature":
            raise TypeError("Continuation tool replay must be a Google thought signature")
        seen.add(replay["callId"])
    created, expires = lease.get("createdAt"), lease.get("expiresAt")
    if (
        not isinstance(created, (int, float))
        or isinstance(created, bool)
        or not isinstance(expires, (int, float))
        or isinstance(expires, bool)
        or not math.isfinite(created)
        or not math.isfinite(expires)
        or expires <= created
    ):
        raise TypeError("Continuation expiry must be finite and later than creation")
    assert_continuation_native_witness_lease(lease)


class ContinuationLeaseStore(Protocol):
    async def put(self, lease: Json) -> None: ...
    async def resolve(self, lookup: Json) -> list[Json]: ...
    async def consume(self, lookup: Json) -> None: ...


class InMemoryContinuationLeaseStore:
    def __init__(self, *, now: Callable[[], float] | None = None, max_entries: int = 1024):
        if isinstance(max_entries, bool) or max_entries < 1:
            raise ValueError("max_entries must be a positive integer")
        self._now = now or (lambda: time.time() * 1000)
        self._max_entries = max_entries
        self._leases: dict[str, Json] = {}
        self._keys: dict[tuple[str, str, str], str] = {}

    def _owned(self, owner: str, group: str, key: Json) -> tuple[str, str, str]:
        return (_text(owner), _text(group), continuation_key_id(key))

    def _remove(self, lease_id: str) -> None:
        lease = self._leases.pop(lease_id, None)
        if lease is not None:
            for key in lease["keys"]:
                owned = self._owned(lease["ownerKey"], lease["publicModelGroup"], key)
                if self._keys.get(owned) == lease_id:
                    del self._keys[owned]

    async def put(self, lease: Json) -> None:
        _lease(lease)
        now = self._now()
        for lease_id, stored in list(self._leases.items()):
            if stored["expiresAt"] <= now:
                self._remove(lease_id)
        if lease["expiresAt"] <= now:
            return
        lease = clone_provider_continuation_lease(lease)
        lease_id = lease["leaseId"]
        self._remove(lease_id)
        self._leases[lease_id] = lease
        for key in lease["keys"]:
            owned = self._owned(lease["ownerKey"], lease["publicModelGroup"], key)
            previous = self._keys.get(owned)
            if previous is not None and previous != lease_id:
                self._remove(previous)
            self._keys[owned] = lease_id
        while len(self._leases) > self._max_entries:
            self._remove(next(iter(self._leases)))

    async def resolve(self, lookup: Json) -> list[Json]:
        _text(lookup["ownerKey"])
        _text(lookup["publicModelGroup"])
        found: dict[str, Json] = {}
        for key in lookup["keys"]:
            owned = self._owned(lookup["ownerKey"], lookup["publicModelGroup"], key)
            lease_id = self._keys.get(owned)
            lease = self._leases.get(lease_id) if lease_id is not None else None
            if lease is not None:
                assert lease_id is not None
                if lease["expiresAt"] <= self._now():
                    self._remove(lease_id)
                else:
                    found[lease_id] = lease
        return [clone_provider_continuation_lease(lease) for lease in found.values()]

    async def consume(self, lookup: Json) -> None:
        consumed: dict[str, set[str]] = {}
        for key in lookup["keys"]:
            owned = self._owned(lookup["ownerKey"], lookup["publicModelGroup"], key)
            lease_id = self._keys.pop(owned, None)
            if lease_id is not None:
                consumed.setdefault(lease_id, set()).add(continuation_key_id(key))
        for lease_id, removed in consumed.items():
            lease = self._leases[lease_id]
            lease["keys"] = [
                key for key in lease["keys"] if continuation_key_id(key) not in removed
            ]
            if not lease["keys"]:
                self._remove(lease_id)
            else:
                remaining = {key["callId"] for key in lease["keys"] if key["type"] == "tool_call"}
                if "replayItems" in lease:
                    lease["replayItems"] = [
                        item for item in lease["replayItems"] if item["callId"] in remaining
                    ]
                self._leases[lease_id] = prune_continuation_native_witness(lease)


def create_in_memory_continuation_lease_store(
    *, now: Callable[[], float] | None = None, max_entries: int = 1024
) -> InMemoryContinuationLeaseStore:
    return InMemoryContinuationLeaseStore(now=now, max_entries=max_entries)


def _value(value: Any) -> Json:
    if isinstance(value, Mapping):
        return cast(Json, value)
    return value.model_dump(by_alias=True, exclude_unset=True)


def continuation_lookup_references(request: Any) -> list[Json]:
    value = _value(request)["input"]
    if not isinstance(value, list):
        return []
    value = cast(list[Any], value)
    result: list[Json] = []
    for index in range(len(value) - 1, -1, -1):
        item = cast(Json, value[index])
        if "assistantMessageId" in item:
            break
        if item["type"] in _RESULTS and item.get("callId"):
            result.append(
                {
                    "key": {"type": "tool_call", "callId": item["callId"]},
                    "path": f"$.input[{index}]",
                }
            )
    return list(reversed(result))


def continuation_history_references(request: Any) -> list[Json]:
    value = _value(request)["input"]
    if not isinstance(value, list):
        return []
    return [
        {"key": {"type": "tool_call", "callId": item["callId"]}, "path": f"$.input[{index}]"}
        for index, item in enumerate(cast(list[Json], value))
        if item["type"] == "function_call" and "providerState" not in item and item.get("callId")
    ]


def continuation_lookup(owner_key: str, public_model_group: str, references: list[Json]) -> Json:
    return {
        "ownerKey": owner_key,
        "publicModelGroup": public_model_group,
        "keys": [copy.deepcopy(reference["key"]) for reference in references],
    }


def open_continuation_from_output_item(item: Json) -> Json | None:
    if item["type"] not in _CALLS or not item.get("callId"):
        return None
    result: Json = {
        "reason": "client_tool_calls",
        "keys": [{"type": "tool_call", "callId": item["callId"]}],
    }
    if item["type"] == "function_call" and "providerState" in item:
        result["replayItems"] = [
            {
                key: copy.deepcopy(item[key])
                for key in ("type", "callId", "name", "arguments", "providerState")
            }
        ]
    return result


def open_continuation_from_response(response: Any, provider: str) -> Json | None:
    value = _value(response)
    opened = [
        part
        for item in value["output"]
        if (part := open_continuation_from_output_item(item)) is not None
    ]
    if opened:
        replay = [item for part in opened for item in part.get("replayItems", [])]
        return {
            "reason": "client_tool_calls",
            "keys": [key for part in opened for key in part["keys"]],
            **({"replayItems": replay} if replay else {}),
        }
    termination: Json = value.get("termination") or {}
    if termination.get("reason") == "pause" and value.get("providerResponseId"):
        return {
            "reason": "provider_pause",
            "keys": [
                {
                    "type": "provider_handle",
                    "provider": provider,
                    "handle": value["providerResponseId"],
                }
            ],
        }
    return None


def continuable_terminal_response(response: Any) -> bool:
    value = _value(response)
    termination: Json = value.get("termination") or {}
    return value["status"] == "completed" or (
        value["status"] == "incomplete"
        and termination.get("reason") == "length"
        # Anthropic requires a turn that never matched its schema to stay out of the history.
        and termination.get("nativeReason") != "schema_enforcement_failed"
    )


def open_continuation_from_result(result: Any, provider: str) -> Json | None:
    opened = [
        part
        for response in _value(result)["responses"]
        if continuable_terminal_response(response)
        and (part := open_continuation_from_response(response, provider)) is not None
    ]
    if not opened:
        return None
    keys = {continuation_key_id(key): key for part in opened for key in part["keys"]}
    replay = {item["callId"]: item for part in opened for item in part.get("replayItems", [])}
    return {
        "reason": "client_tool_calls"
        if any(part["reason"] == "client_tool_calls" for part in opened)
        else opened[0]["reason"],
        "keys": list(keys.values()),
        **({"replayItems": list(replay.values())} if replay else {}),
    }


def continuable_terminal_result(result: Any) -> bool:
    responses = _value(result)["responses"]
    return bool(responses) and all(
        continuable_terminal_response(response) for response in responses
    )
