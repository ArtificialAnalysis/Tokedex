"""Request-scoped authority, observed serving identity, and native fallback custody."""

from __future__ import annotations

import copy
import hashlib
import json
import secrets
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from tokedex.catalogue import canonical_json
from tokedex.codecs.anthropic.fallback import validate_boundary, validate_observation
from tokedex.codecs.canonical import refuse
from tokedex.codecs.native_wire import validate_wire
from tokedex.core._internal.json import is_array
from tokedex.core.ir import ContinuationLeaseStore

Json = dict[str, Any]
_MAX_BYTES = 12_000_000
_OWNED = {"thinking", "redacted_thinking", "tool_use"}
_ACCOUNT = (
    "providerApiId",
    "providerApiOrigin",
    "providerTenantId",
    "credentialResolverRef",
    "slots",
    "slotResolverRefs",
)


def digest(value: Any) -> str:
    """Hash the bounded canonical value used in a native continuation proof."""
    raw = canonical_json(value).encode()
    if len(raw) > _MAX_BYTES:
        refuse("$.messages", "native witness exceeds bounded proof capacity")
    return "sha256:" + hashlib.sha256(raw).hexdigest()


def account_digest(deployment: Json) -> str:
    """Bind native custody to the declaration, excluding rotating credential values."""
    return digest({key: deployment[key] for key in _ACCOUNT if key in deployment})


def same_account(left: Json, right: Json) -> bool:
    """Provider-managed delegation must stay inside the exact installed account."""
    return all(left.get(key) == right.get(key) for key in _ACCOUNT)


def authority_targets(operation: Json, contracts: Json, domains: Json) -> set[str]:
    """Read reviewed named fallback targets from bound parameter domains."""
    selected = [
        binding
        for binding in operation.get("effectiveBehaviorBindings", [])
        if contracts[binding["behaviorContractId"]]["capabilityId"]
        == "routing.provider-managed-fallback.named"
    ]
    if not selected:
        return set()
    if len(selected) != 1:
        raise ValueError("provider-managed fallback selects multiple named contracts")
    parameter = next(
        (
            entry
            for entry in selected[0]["parameterBindings"]
            if entry["parameterId"] == "routing.provider-managed-fallback.target-model"
        ),
        None,
    )
    domain = domains.get(parameter["parameterDomainId"]) if parameter else None
    values = domain.get("domain", {}).get("values") if domain else None
    if (
        domain is None
        or domain["domain"].get("kind") != "enum"
        or domain.get("parameterId") != "routing.provider-managed-fallback.target-model"
        or not is_array(values)
        or not values
        or any(not isinstance(value, str) or not value for value in values)
        or len(values) != len(set(values))
    ):
        raise ValueError("provider-managed fallback requires a distinct model-id enum")
    return set(values)


def _blocks(message: Json) -> list[Json]:
    return message["content"] if isinstance(message.get("content"), list) else []


def _without_boundaries(message: Json) -> Json:
    return (
        {
            **message,
            "content": [block for block in message["content"] if block.get("type") != "fallback"],
        }
        if isinstance(message.get("content"), list)
        else message
    )


def _proof(block: Json, prefix: Json, messages: list[Json], preceding: list[Json]) -> Json:
    block_hash = digest(block)
    prefix_hash = digest(
        {
            **prefix,
            "messages": [
                _without_boundaries(message)
                for message in [*messages, {"role": "assistant", "content": preceding}]
            ],
        }
    )
    return {
        "blockDigest": block_hash,
        "echoPrefixDigest": prefix_hash,
        "lookupHandle": "native-witness:"
        + digest({"blockDigest": block_hash, "echoPrefixDigest": prefix_hash}),
    }


@dataclass
class NativeFallback:
    """An admitted attempt's native evidence; caller metadata cannot create one."""

    body: Json
    primary: Json
    targets: list[Json]
    kind: str
    store: ContinuationLeaseStore
    owner: str
    namespace: str
    authority_digest: str
    now: Callable[[], float]
    ttl: float
    target_of: Callable[[Json], Json]
    serving: str = field(init=False)
    raw: Json = field(default_factory=Json)
    prior: list[Json] = field(default_factory=list[Json])
    observed: set[str] = field(default_factory=set[str])
    start_model: str | None = None
    boundaries: int = 0
    open_call: int | None = None
    finished: bool = False
    bytes_seen: int = 0
    commit_started: bool = False
    frames: list[Json] = field(default_factory=list[Json])
    usage_observations: list[Json] = field(default_factory=list[Json])

    def __post_init__(self) -> None:
        self.serving = self.primary["upstreamModelId"]

    async def admit_history(self) -> None:
        """Verify the latest owned turn before credentials or provider dispatch."""
        if self.kind == "credit":
            references: list[str] = []
            for message in reversed(self.body["messages"]):
                if message["role"] == "assistant":
                    break
                references.extend(
                    block["tool_use_id"]
                    for block in _blocks(message)
                    if block.get("type") == "tool_result"
                )
            if not references:
                return
            leases = await self.store.resolve(
                {
                    "ownerKey": self.owner,
                    "publicModelGroup": self.namespace,
                    "keys": [{"type": "tool_call", "callId": call_id} for call_id in references],
                }
            )
            for call_id in references:
                matches = [
                    lease
                    for lease in leases
                    if any(key.get("callId") == call_id for key in lease["keys"])
                ]
                if len(matches) != 1 or (
                    matches[0]["target"] != self.target_of(self.primary)
                    or matches[0]["ownerKey"] != self.owner
                    or matches[0]["publicModelGroup"] != self.namespace
                    or matches[0]["expiresAt"] <= self.now() * 1000
                ):
                    refuse("$.messages", "native credit continuation lacks owned target authority")
            return
        messages = self.body["messages"]
        last = next(
            (
                index
                for index in range(len(messages) - 1, -1, -1)
                if messages[index]["role"] == "assistant"
                and any(block.get("type") in _OWNED for block in _blocks(messages[index]))
            ),
            None,
        )
        if last is None:
            return
        prefix = {key: self.body[key] for key in ("system", "tools") if key in self.body}
        selected: list[Json] = []
        preceding: list[Json] = []
        for block in _blocks(messages[last]):
            if block.get("type") in _OWNED:
                selected.append(_proof(block, prefix, messages[:last], preceding))
            preceding.append(block)
        if len(selected) > 64:
            refuse("$.messages", "native fallback continuation custody ceiling reached")
        leases = await self.store.resolve(
            {
                "ownerKey": self.owner,
                "publicModelGroup": self.namespace,
                "keys": [
                    {
                        "type": "provider_handle",
                        "provider": "anthropic",
                        "handle": proof["lookupHandle"],
                    }
                    for proof in selected
                ],
            }
        )
        for proof in selected:
            matches = [
                lease
                for lease in leases
                if any(key.get("handle") == proof["lookupHandle"] for key in lease["keys"])
            ]
            witness: Json = matches[0].get("nativeWitness", {}) if len(matches) == 1 else {}
            record: Json | None = next(
                (
                    entry
                    for entry in witness.get("blocks", [])
                    if entry["lookupHandle"] == proof["lookupHandle"]
                ),
                None,
            )
            if (
                len(matches) != 1
                or record is None
                or witness.get("dispatchTarget") != self.target_of(self.primary)
                or witness.get("authorityDigest") != self.authority_digest
                or witness.get("accountDigest") != account_digest(self.primary)
                or matches[0]["ownerKey"] != self.owner
                or matches[0]["publicModelGroup"] != self.namespace
                or matches[0]["expiresAt"] <= self.now() * 1000
                or any(record.get(key) != value for key, value in proof.items())
            ):
                refuse(
                    "$.messages", "native continuation lacks current owned exact-prefix authority"
                )
            self.prior.append(copy.deepcopy(record))

    def _model(self, model: Any) -> None:
        if not isinstance(model, str) or not model.strip() or len(model.encode()) > 8192:
            raise ValueError("invalid provider-managed model identity")
        if self.kind != "default" and model not in {
            self.primary["upstreamModelId"],
            *(entry["upstreamModelId"] for entry in self.targets),
        }:
            raise ValueError("unadmitted provider-managed serving identity")

    def _boundary(self, block: Json, index: int, *, streaming: bool) -> None:
        validate_boundary(block)
        source, destination = block["from"]["model"], block["to"]["model"]
        self._model(destination)
        pre_output = (
            streaming
            and self.boundaries == 0
            and index == 0
            and source == self.primary["upstreamModelId"]
            and destination == self.start_model == self.serving
            and destination != source
        )
        if not pre_output and source != self.serving:
            raise ValueError("inconsistent native fallback boundary")
        if self.kind == "default":
            if destination == source:
                raise ValueError("self native fallback boundary")
        elif not pre_output:
            ranking = [
                self.primary["upstreamModelId"],
                *(entry["upstreamModelId"] for entry in self.targets),
            ]
            if ranking.index(destination) <= ranking.index(self.serving):
                raise ValueError("unordered native fallback boundary")
        self.observed.update((source, destination))
        self.serving = destination
        self.boundaries += 1

    def _iterations(self, usage: Json, *, terminal: bool, observed: bool = False) -> None:
        iterations = usage.get("iterations")
        if iterations is None:
            return
        if not is_array(iterations):
            raise ValueError("fallback usage iterations must be an array")
        for iteration in iterations:
            kind, model = iteration.get("type"), iteration.get("model")
            if kind not in {"message", "fallback_message"} or (kind == "message" and model is None):
                continue
            self._model(model)
            if (terminal or observed) and model not in self.observed:
                raise ValueError("iteration names an unobserved serving segment")
            if terminal and self.kind != "default":
                order = [
                    self.primary["upstreamModelId"],
                    *(entry["upstreamModelId"] for entry in self.targets),
                ]
                if order.index(model) > order.index(self.serving):
                    raise ValueError("iteration names a hop beyond the terminal serving model")
            if (
                terminal
                and self.boundaries == 0
                and self.serving != self.primary["upstreamModelId"]
                and kind == "message"
                and model == self.primary["upstreamModelId"]
            ):
                raise ValueError("primary iteration contradicts a marker-free sticky target")
            if (
                kind == "fallback_message"
                and self.kind != "default"
                and model not in {entry["upstreamModelId"] for entry in self.targets}
            ):
                raise ValueError("iteration is not an admitted fallback target")
            if terminal and kind == "fallback_message" and model != self.serving:
                raise ValueError("iteration contradicts terminal serving identity")

    def observe(self, value: Json, *, streaming: bool) -> None:
        """Validate trusted transport observations before exposing decoded output."""
        validate_wire("MessageStreamEvent" if streaming else "MessageResponse", value)
        validate_observation(value, streaming=streaming)
        self.bytes_seen += len(json.dumps(value, ensure_ascii=False).encode()) + 16
        if self.bytes_seen > _MAX_BYTES or self.finished:
            raise ValueError("native fallback observation bound exceeded")
        if streaming:
            self.frames.append(copy.deepcopy(value))
        kind = value.get("type") if streaming else "message"
        if kind == "message":
            self._model(value.get("model"))
            self.observed.add(value["model"])
            for index, block in enumerate(value.get("content", [])):
                if block.get("type") == "fallback":
                    self._boundary(block, index, streaming=False)
            if self.boundaries and self.serving != value["model"]:
                raise ValueError("native fallback terminal identity mismatch")
            self.serving = value["model"]
            self._iterations(value.get("usage", {}), terminal=True)
            self.raw = copy.deepcopy(value)
            self.finished = True

        elif kind == "message_start":
            if self.start_model is not None:
                raise ValueError("repeated native fallback stream start")
            self.raw = copy.deepcopy(value["message"])
            self._model(self.raw.get("model"))
            self.start_model = self.serving = self.raw["model"]
            self.observed.add(self.serving)
            self._iterations(self.raw.get("usage", {}), terminal=False)
            self.usage_observations.append(copy.deepcopy(self.raw.get("usage", {})))
        elif kind == "content_block_start":
            index, block = value["index"], copy.deepcopy(value["content_block"])
            if index != len(self.raw.setdefault("content", [])):
                raise ValueError("native fallback content blocks must be ordered")
            if block.get("type") == "fallback":
                self._boundary(block, index, streaming=True)
            self.raw["content"].append(block)
            self.open_call = index if block.get("type") == "tool_use" else None
        elif kind == "content_block_delta":
            block = self.raw["content"][value["index"]]
            delta = value["delta"]
            for key in ("text", "thinking", "signature"):
                if key in delta:
                    block[key] = block.get(key, "") + delta[key]
            if "partial_json" in delta:
                block["_arguments"] = block.get("_arguments", "") + delta["partial_json"]
            if delta.get("type") == "citations_delta":
                block.setdefault("citations", []).append(copy.deepcopy(delta["citation"]))
        elif kind == "content_block_stop":
            block = self.raw["content"][value["index"]]
            if "_arguments" in block:
                block["input"] = json.loads(block.pop("_arguments") or "{}")
            if value["index"] == self.open_call:
                self.open_call = None
        elif kind == "message_delta":
            self.raw.update(copy.deepcopy(value.get("delta", {})))
            self.raw.setdefault("usage", {}).update(copy.deepcopy(value.get("usage", {})))
            self._iterations(value.get("usage", {}), terminal=False)
            self.usage_observations.append(copy.deepcopy(value.get("usage", {})))
        elif kind == "message_stop":
            if self.start_model is None or not self.raw.get("stop_reason"):
                raise ValueError("native fallback stopped without terminal evidence")
            if self.open_call is not None:
                # The decoder accepted an interrupted call here; it is no part of the turn.
                del self.raw["content"][self.open_call]
            for usage in self.usage_observations:
                self._iterations(usage, terminal=False, observed=True)
            self._iterations(self.raw.get("usage", {}), terminal=True)
            self.finished = True

    def observe_stream(self, value: Json) -> None:
        """Observe one native frame before the canonical stream decoder reads it."""
        self.observe(value, streaming=True)

    def drain(self, response_id: str, *, terminal: bool) -> list[Json]:
        """Expose checked native frames, holding terminal frames until custody commits."""
        output: list[Json] = []
        while self.frames:
            value = self.frames[0]
            if not terminal and value.get("type") in {"message_delta", "message_stop"}:
                break
            value = self.frames.pop(0)
            if value.get("type") == "message_start":
                value["message"]["id"] = response_id
            output.append(value)
        return output

    async def commit(self) -> None:
        """Store bounded owned-block evidence before the terminal response is exposed."""
        if not self.finished:
            raise ValueError("native fallback lacks a terminal observation")
        if self.kind == "credit":
            return  # The engine's ordinary call lease owns credit continuations.
        blocks = self.raw.get("content", [])
        boundary = max(
            (index for index, block in enumerate(blocks) if block.get("type") == "fallback"),
            default=-1,
        )
        blocks = [
            block
            for index, block in enumerate(blocks)
            if index > boundary or block.get("type") not in _OWNED
        ]
        prefix = {key: self.body[key] for key in ("system", "tools") if key in self.body}
        serving = next(
            (entry for entry in self.targets if entry["upstreamModelId"] == self.serving),
            self.primary,
        )
        serving_target = {**self.target_of(serving), "model": self.serving}
        records: list[Json] = []
        keys: list[Json] = []
        preceding: list[Json] = []
        for block in blocks:
            if block.get("type") in _OWNED:
                records.append(
                    {
                        **_proof(block, prefix, self.body["messages"], preceding),
                        "segmentTarget": serving_target,
                    }
                )
                if block["type"] == "tool_use":
                    keys.append({"type": "tool_call", "callId": block["id"]})
            preceding.append(block)
        if not records:
            records = copy.deepcopy(self.prior)
        records = list({record["lookupHandle"]: record for record in records}.values())
        keys.extend(
            {"type": "provider_handle", "provider": "anthropic", "handle": record["lookupHandle"]}
            for record in records
        )
        if not keys:
            return
        now = self.now() * 1000
        lease: Json = {
            "schemaVersion": 1,
            "leaseId": "lease_" + secrets.token_hex(16),
            "ownerKey": self.owner,
            "publicModelGroup": self.namespace,
            "target": serving_target,
            "reason": "client_tool_calls"
            if any(key["type"] == "tool_call" for key in keys)
            else "provider_continuation_handle",
            "keys": keys,
            "createdAt": now,
            "expiresAt": now + self.ttl * 1000,
            "nativeWitness": {
                "version": 1,
                "dispatchTarget": self.target_of(self.primary),
                "authorityDigest": self.authority_digest,
                "accountDigest": account_digest(self.primary),
                "blocks": records,
            },
        }
        if len(keys) > 64 or len(canonical_json(lease).encode()) > 64 * 1024:
            refuse("$.messages", "native fallback continuation custody ceiling reached")
        self.commit_started = True
        await self.store.put(lease)
