"""Select canonical thinking ownership from the installed Messages implementation."""

from __future__ import annotations

import json
from typing import Any, cast

_PREFIX = "tokedex.messages-thinking.v1:"
CLAUDE = "anthropic.messages.conversation"
MINIMAX = "minimax.messages.conversation"
Json = dict[str, Any]


def messages_origin(deployment: Json, group: Json) -> Json | None:
    operation = deployment["operation"]
    if (
        operation["providerDialectId"] != "anthropic.messages"
        or group["clientDialectId"] != "anthropic.messages"
    ):
        return None
    custom = deployment.get("_custom")
    domain = operation["continuationDomainId"]
    if not custom and domain in (CLAUDE, MINIMAX):
        return None
    return {
        "provider": deployment["providerId"],
        "continuationDomain": "custom.messages" if custom else domain,
        "model": deployment["upstreamModelId"] if custom else group["canonicalModelId"],
    }


def thinking_label(item: Json) -> Json | None:
    extensions: Json = item.get("extensions") or {}
    return extensions.get("tokedex.reasoning-origin")


def foreign_thinking(item: Json, deployment: Json, group: Json, providers: frozenset[str]) -> bool:
    if (
        item["type"] != "reasoning"
        or group["clientDialectId"] != "anthropic.messages"
        or deployment["operation"]["providerDialectId"] != "anthropic.messages"
    ):
        return False
    origin = thinking_label(item)
    custom = deployment.get("_custom")
    domain = deployment["operation"]["continuationDomainId"]
    if origin:
        # Reviewed Messages hosts share replay across a domain for the same model.
        # A custom declaration has no such guarantee across providers.
        destination = messages_origin(deployment, group)
        if custom or destination is None:
            return origin != destination
        return bool(
            origin["continuationDomain"] != domain
            or origin["model"] != group["canonicalModelId"]
            or origin["provider"] not in providers
        )
    state = next(iter(item.get("providerState", [])), None)
    if not state:
        return not custom and domain == CLAUDE
    return bool(custom or domain != (MINIMAX if state["type"] == "minimax.thinking" else CLAUDE))


def label_thinking(state: Json, origin: Json, field: str) -> str:
    return _PREFIX + json.dumps(
        {**origin, "kind": state["type"], "bytes": state[field]},
        ensure_ascii=False,
        separators=(",", ":"),
    )


def public_redacted(state: Json, origin: Json | None) -> str:
    if origin:
        return label_thinking(state, origin, "data")
    data: str = state["data"]
    if data.startswith(
        (
            "tokedex.messages-thinking.",
            "tokedex.anthropic-redacted-thinking.",
            "tokedex.bedrock-redacted-reasoning.",
        )
    ):
        return "tokedex.anthropic-redacted-thinking.v1:" + json.dumps(data, ensure_ascii=False)
    return data


def redacted_data(value: str) -> str:
    prefix = "tokedex.anthropic-redacted-thinking.v1:"
    if value.startswith(prefix):
        raw = json.loads(value[len(prefix) :])
        if not isinstance(raw, str) or not raw:
            raise ValueError("invalid Messages redacted thinking escape")
        return raw
    return value


def carried_thinking(value: str, field: str) -> tuple[Json, Json] | None:
    if not value.startswith("tokedex.messages-thinking."):
        return None
    if value.startswith(_PREFIX):
        parsed: object = json.loads(value[len(_PREFIX) :])
        if not isinstance(parsed, dict):
            raise ValueError("invalid Messages thinking origin envelope")
        raw = cast(Json, parsed)
        kinds = (
            ("anthropic.thinking", "minimax.thinking")
            if field == "signature"
            else ("anthropic.redacted_thinking",)
        )
        if (
            set(raw) == {"provider", "continuationDomain", "model", "kind", "bytes"}
            and all(isinstance(v, str) and v for v in raw.values())
            and raw["kind"] in kinds
        ):
            state = {"type": raw.pop("kind"), field: raw.pop("bytes")}
            return state, raw
    raise ValueError("invalid Messages thinking origin envelope")


def native_thinking_origin(implementation: object) -> str:
    return "minimax" if implementation == "minimax.messages" else "anthropic"
