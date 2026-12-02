"""Canonical field classification shared by request bounds guards."""

from __future__ import annotations

from typing import Literal

OPAQUE_CONTROL_LIST_PATHS = frozenset(
    {
        ("contextManagement",),
        ("providerOptions", "google", "safetySettings"),
    }
)
_CONTROL_LIST_PATHS = OPAQUE_CONTROL_LIST_PATHS | {
    ("include",),
    ("stop",),
    ("modalities",),
    ("providerOptions", "anthropic", "betas"),
    ("providerOptions", "anthropic", "mcpServers"),
}


def list_bound_key(
    parts: tuple[str | int, ...], *, opaque: bool = False
) -> Literal["tokenIdsMaxLength", "controlMaxItems"] | None:
    """Select a field-specific limit using canonical names, before allocation."""
    if not opaque:
        if parts and parts[-1] == "tokenIds":
            return "tokenIdsMaxLength"
        if parts in _CONTROL_LIST_PATHS:
            return "controlMaxItems"
    return None
