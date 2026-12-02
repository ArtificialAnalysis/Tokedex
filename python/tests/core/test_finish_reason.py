"""Canonical finish-reason vocabulary."""

from __future__ import annotations

from typing import get_args

import pytest
from pydantic import TypeAdapter, ValidationError

from tokedex.core.finish_reason import FINISH_REASONS, FinishReason

_ADAPTER: TypeAdapter[FinishReason] = TypeAdapter(FinishReason)


def test_finish_reasons_match_the_literal_args() -> None:
    assert set(FINISH_REASONS) == set(get_args(FinishReason))


@pytest.mark.parametrize("value", ["stop", "length", "tool_calls", "content_filter", "error"])
def test_valid_finish_reasons_accepted(value: str) -> None:
    assert _ADAPTER.validate_python(value) == value


@pytest.mark.parametrize("value", ["done", "STOP", "function_call", "", "tool_call"])
def test_invalid_finish_reasons_rejected(value: str) -> None:
    with pytest.raises(ValidationError):
        _ADAPTER.validate_python(value)
