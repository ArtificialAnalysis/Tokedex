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
