"""Provider capability registry (data) + the method-bearing backstop table."""

from __future__ import annotations

from typing import get_args

from tokedex.core.capabilities import (
    METHOD_CHECKS,
    PROVIDER_CAPABILITIES,
    MethodBearingCapability,
    ProviderCapability,
)

_ALL_CAPS = set(get_args(ProviderCapability))
_METHOD_BEARING = set(get_args(MethodBearingCapability))


def test_provider_capabilities_frozenset_matches_literal() -> None:
    assert isinstance(PROVIDER_CAPABILITIES, frozenset)
    assert set(PROVIDER_CAPABILITIES) == _ALL_CAPS


def test_six_method_bearing_capabilities() -> None:
    assert _METHOD_BEARING == {
        "streaming",
        "cacheControlHints",
        "contextRecovery",
        "tokenEstimation",
        "emptyContentPatching",
        "reasoningEffortMap",
    }
    assert _METHOD_BEARING <= _ALL_CAPS


def test_method_checks_maps_each_method_bearing_cap_to_snake_method() -> None:
    assert dict(METHOD_CHECKS) == {
        "streaming": "stream",
        "cacheControlHints": "apply_cache_breakpoints",
        "contextRecovery": "recover_from_context_overflow",
        "tokenEstimation": "estimate_input_tokens",
        "emptyContentPatching": "patch_empty_content",
        "reasoningEffortMap": "map_reasoning_effort",
    }


def test_method_checks_keys_are_exactly_the_method_bearing_caps() -> None:
    assert set(METHOD_CHECKS.keys()) == _METHOD_BEARING
