"""CLIENT-direction capture of the outbound provider-metadata lane (OpenAI Chat).

Port of ``codecs/src/openai-chat/metadata.ts``. Compatible upstreams can carry
response fields the canonical format does not model (top-level ``provider``, per-choice
``native_finish_reason``, ``usage.cost`` / ``cost_details`` / ``is_byok``). The
provider decoder narrows the body to the canonical response — which DROPS these
extras — so the verbatim body is the only place they survive. This reads them off
the verbatim wire into a namespaced metadata bag.

ROUTE-BLIND: the function keys the bag under whatever ``namespace`` string it is
handed by the provider client. The bag uses the WIRE key names so the egress
projection back to native fields is a 1:1 mapping. Self-gating: a plain OpenAI
body carries none of these → no lane entry (returns ``None``).
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, cast

__all__ = ["CHAT_EXTENSIONS_METADATA_NAMESPACE", "extract_provider_metadata"]

CHAT_EXTENSIONS_METADATA_NAMESPACE = "chat_extensions"


def extract_provider_metadata(raw: Any, namespace: str) -> dict[str, dict[str, Any]] | None:
    """Capture the OpenAI-superset extras off the verbatim wire into
    ``{namespace: {…}}``, or ``None`` when none are present (self-gating)."""
    if not isinstance(raw, Mapping):
        return None
    body = cast("Mapping[str, Any]", raw)
    bag: dict[str, Any] = {}

    provider = body.get("provider")
    if isinstance(provider, str):
        bag["provider"] = provider

    raw_choices = body.get("choices")
    choices: list[Any] = cast("list[Any]", raw_choices) if isinstance(raw_choices, list) else []
    first: Any = choices[0] if len(choices) > 0 else None
    if isinstance(first, Mapping):
        native_finish = cast("Mapping[str, Any]", first).get("native_finish_reason")
        if isinstance(native_finish, str):
            bag["native_finish_reason"] = native_finish

    usage = body.get("usage")
    if isinstance(usage, Mapping):
        usage_map = cast("Mapping[str, Any]", usage)
        cost = usage_map.get("cost")
        # bool is a subclass of int/float in Python; exclude it from numeric `cost`
        # (mirrors the TS `typeof === 'number'` guard).
        if isinstance(cost, (int, float)) and not isinstance(cost, bool):
            bag["cost"] = cost
        if "cost_details" in usage_map:
            bag["cost_details"] = usage_map["cost_details"]
        is_byok = usage_map.get("is_byok")
        if isinstance(is_byok, bool):
            bag["is_byok"] = is_byok

    if len(bag) == 0:
        return None
    return {namespace: bag}
