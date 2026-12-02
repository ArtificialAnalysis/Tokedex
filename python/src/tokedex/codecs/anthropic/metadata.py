"""Preserve Anthropic's raw stop fields in the caller's metadata namespace.

Canonical termination normalizes the native stop reason and does not carry the
matched stop sequence. This captures both fields before that projection.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, cast

__all__ = ["extract_provider_metadata"]


def extract_provider_metadata(raw: Any, namespace: str) -> dict[str, dict[str, Any]] | None:
    """Capture the raw ``stop_reason`` + real ``stop_sequence`` off the verbatim
    Anthropic body into ``{namespace: {…}}``, or ``None`` when neither is a
    string (self-gating)."""
    if not isinstance(raw, Mapping):
        return None
    body = cast("Mapping[str, Any]", raw)

    bag: dict[str, Any] = {}
    # The raw upstream stop_reason (e.g. `stop_sequence`), surviving the narrow's
    # canonical FinishReason collapse (end_turn + stop_sequence → 'stop').
    stop_reason = body.get("stop_reason")
    if isinstance(stop_reason, str):
        bag["stop_reason"] = stop_reason
    # The matched stop sequence — a STRING when a sequence triggered, `null`
    # otherwise. Only a string is meaningful; `null` is the common-path default.
    stop_sequence = body.get("stop_sequence")
    if isinstance(stop_sequence, str):
        bag["stop_sequence"] = stop_sequence

    if len(bag) == 0:
        return None
    return {namespace: bag}
