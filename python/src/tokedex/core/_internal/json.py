"""Typed JSON container guards for validated wire boundaries."""

from typing import Any, TypeGuard


def is_object(value: Any) -> TypeGuard[dict[str, Any]]:
    return isinstance(value, dict)


def is_array(value: Any) -> TypeGuard[list[Any]]:
    return isinstance(value, list)


def array_value(value: Any) -> list[Any]:
    if value is None:
        return []
    if not is_array(value):
        raise ValueError("expected a JSON array")
    return value


def object_value(value: Any) -> dict[str, Any]:
    if value is None:
        return {}
    if not is_object(value):
        raise ValueError("expected a JSON object")
    return value


def is_json_object_text(text: str) -> bool:
    """Whether text is a JSON object once leading whitespace and byte order marks are skipped."""
    start = 0
    while start < len(text) and (text[start].isspace() or text[start] == "\ufeff"):
        start += 1
    return text.startswith("{", start)
