"""The two primary import paths expose the same small Python client API."""

from __future__ import annotations

import importlib

import tokedex
import tokedex.core
import tokedex.sdk as sdk

PRIMARY = {
    "Router",
    "AsyncRouter",
    "RouterOptions",
    "AsyncRouterOptions",
    "RouterCustomModel",
    "RouterCustomProtocol",
    "RouterMessagesConfig",
    "RouterContinuationOptions",
    "RouterCredentials",
    "RouterIdentitySource",
    "SyncStream",
    "AsyncStream",
    "__version__",
    "run_tools",
    "stream_tools",
    "ProviderNotServedError",
    "Served",
}


def test_root_and_sdk_share_the_exact_primary_surface() -> None:
    assert set(tokedex.__all__) == set(sdk.__all__) == PRIMARY
    assert len(tokedex.__all__) == len(sdk.__all__) == len(PRIMARY)
    for name in PRIMARY:
        assert getattr(tokedex, name) is getattr(sdk, name)


def test_advanced_functions_remain_in_explicit_namespaces() -> None:
    for module, name in (
        ("tokedex.core", "create_router"),
        ("tokedex.core", "chat"),
        ("tokedex.core.ir", "CanonicalResponseRequest"),
        ("tokedex.providers.openai", "openai"),
        ("tokedex.sdk.batch", "BatchItem"),
    ):
        assert getattr(importlib.import_module(module), name) is not None
    for name in ("TokedexRouter", "ChatRequest", "create_router", "RouterCallOptions", "openai"):
        assert not hasattr(tokedex, name)
        assert not hasattr(sdk, name)


def test_tokedex_public_names_replace_old_names() -> None:
    from tokedex.core.router import TokedexRouter
    from tokedex.telemetry import TokedexTelemetryOptions, tokedex_telemetry

    assert tokedex.core.TokedexRouter is TokedexRouter
    assert TokedexTelemetryOptions.__name__ == "TokedexTelemetryOptions"
    assert callable(tokedex_telemetry)
    for module in (tokedex, sdk, tokedex.core, importlib.import_module("tokedex.telemetry")):
        for name in ("AaRouter", "AaTelemetryOptions", "aa_telemetry"):
            assert not hasattr(module, name)
