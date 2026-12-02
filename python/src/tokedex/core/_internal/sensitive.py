"""Resolve invocation secrets in canonical containers without changing their source."""

from collections.abc import Callable
from typing import Any

from tokedex.core._internal.json import is_array, is_object
from tokedex.core.ir import SensitiveReference, is_sensitive_reference


def resolve_sensitive_values(
    value: Any,
    resolve: Callable[[SensitiveReference], str],
    opened: list[str] | None = None,
) -> Any:
    """Resolve each reference in traversal order, optionally recording values for redaction."""
    if is_sensitive_reference(value):
        resolved = resolve(value)
        if opened is not None:
            opened.append(resolved)
        return resolved
    if is_object(value):
        return {
            key: resolve_sensitive_values(child, resolve, opened) for key, child in value.items()
        }
    if is_array(value):
        return [resolve_sensitive_values(child, resolve, opened) for child in value]
    return value
