"""Distinguish omitted Python arguments from explicit null values."""

from typing import Any, Final


class NotGiven:
    """The type of an omitted argument in an explicit SDK signature."""

    __slots__ = ()

    def __repr__(self) -> str:
        return "NOT_GIVEN"


NOT_GIVEN: Final = NotGiven()


def provided(**values: Any) -> dict[str, Any]:
    """Collect supplied arguments without dropping explicit None or false values."""
    return {name: value for name, value in values.items() if value is not NOT_GIVEN}
