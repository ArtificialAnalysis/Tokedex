"""Conformance-vector loader tests.

The loader loads every existing suite for every provider (the smoke test), the
vector models parse the real committed JSON (camelCase aliases included), and the
discriminated union returns the concrete per-suite model.
"""

from __future__ import annotations

import math
from pathlib import Path

import pytest

import tokedex.conformance.vectors as vector_module
from tokedex.conformance import (
    BaseVectors,
    CacheControlVectors,
    ExpectedError,
    ExpectedReasoning,
    MultipleSystemVectors,
    ParallelToolCallsVectors,
    ReasoningVectors,
    RunBehaviorVectors,
    RunStreamVectors,
    RunTerminalOutputVectors,
    RunVectorIndex,
    StreamingVectors,
    StructuredVectors,
    ToolCallSignatureVectors,
    ToolResultImagesVectors,
    ToolStreamingVectors,
    VectorIndex,
    VideoVectors,
    VisionVectors,
    load_index,
    load_observability_console_otlp,
    load_observability_default_enablement,
    load_observability_otlp_behavior,
    load_observability_request_opt_out,
    load_provider_index,
    load_run_behavior,
    load_run_index,
    load_run_stream_events,
    load_run_terminal_output,
    load_strict_patch,
    load_suite,
    vectors_root,
)

PROVIDERS = ["openai", "anthropic", "google", "local-llm", "amazon-bedrock"]

SUITE_MODELS: dict[str, type] = {
    "base": BaseVectors,
    "vision": VisionVectors,
    "streaming": StreamingVectors,
    "tool-streaming": ToolStreamingVectors,
    "structured": StructuredVectors,
    "multiple-system": MultipleSystemVectors,
    "parallel-tools": ParallelToolCallsVectors,
    "reasoning": ReasoningVectors,
    "cache-control": CacheControlVectors,
    "tool-result-images": ToolResultImagesVectors,
    "tool-call-signature": ToolCallSignatureVectors,
    "video": VideoVectors,
}


def test_packaged_vectors_are_the_default_outside_a_checkout(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    packaged = vectors_root()
    monkeypatch.delenv(vector_module.VECTORS_ROOT_ENV, raising=False)
    monkeypatch.setattr(vector_module, "_repo_vectors_root", lambda: tmp_path / "missing")
    monkeypatch.setattr(vector_module, "_packaged_vectors_root", lambda: packaged)

    assert vector_module.vectors_root() == packaged
    assert {entry.provider for entry in vector_module.load_index().providers} == set(PROVIDERS)


def test_load_index_lists_every_provider() -> None:
    index = load_index()
    assert isinstance(index, VectorIndex)
    listed = {entry.provider for entry in index.providers}
    assert listed == set(PROVIDERS)
    assert index.schema_goldens == "json-schema/strict-patch.json"
    assert index.observability_console_otlp == "observability/console-otlp.json"
    assert index.observability_otlp_behavior == "observability/otlp-behavior.json"
    assert index.observability_default_enablement == "observability/default-enablement.json"
    assert index.observability_request_opt_out == "observability/request-opt-out.json"
    assert index.run == "run/index.json"
    assert index.google_reasoning_signatures == "canonical/google-reasoning-signature.json"


def test_observability_goldens_load_through_public_loader() -> None:
    console = load_observability_console_otlp()
    behavior = load_observability_otlp_behavior()
    enablement = load_observability_default_enablement()
    opt_out = load_observability_request_opt_out()

    assert enablement.env_var == "TOKEDEX_OBSERVABILITY"
    assert enablement.env_var_alias == "TOKEDEX_OBSERVABILITY_STORE"
    assert enablement.config_key == "server.observability.enabled"
    assert enablement.truthy == ["1", "true", "yes", "on"]
    assert enablement.falsy == ["0", "false", "no", "off"]
    assert opt_out.header == "x-tokedex-trace"
    assert opt_out.header_alias == "x-tokedex-trace-enabled"
    assert opt_out.text_header == "x-tokedex-trace-text"
    # Required-case-NAMES, no counts — the house convention for vector families (see
    # conformance/VECTORS.md, "Guarding the cases themselves"). These names exist
    # because something was DECIDED and must stay decided, so the guard is semantic:
    # it fires when a decision is silently un-pinned (case dropped or renamed) and
    # stays quiet when the canon legitimately grows. Silent EXPANSION needs no guard
    # here — the vector tests iterate `cases[]`, so new cases are driven on arrival.
    assert {case.name for case in enablement.cases} >= {
        "fresh-default-no-env-no-config",
        "config-false-opts-out",
        "canonical-env-wins-over-alias",
        "unrecognized-env-value-disables-and-warns",
    }
    assert {case.name for case in opt_out.cases} >= {
        "fresh-default-no-header-observes",
        "per-trace-falsy-records-nothing",
        # The full global-OFF matrix row (spec §2): neither header value changes it.
        "global-off-truthy-header-cannot-force-on",
        "global-off-falsy-header-changes-nothing",
        "text-capture-needs-both-switches",
        # The spec §4 pair: per-app "metadata-only" is unreachable; the header
        # override still opts individual requests back in.
        "per-app-default-off-records-nothing",
        "per-app-default-off-header-opts-back-in",
        # Spec §2: header aliasing is by first VALID token, unlike the env vars.
        "unrecognized-canonical-falls-through-to-alias",
    }

    assert console.token_header == "x-tokedex-console-otlp-ingest-token"
    assert len(console.cases) == 10
    assert any(case.expected is None for case in console.cases)
    assert behavior.cases[0].service_name == "tokedex-conformance"
    assert "secret prompt" in behavior.cases[0].forbidden_payload_substrings
    # Pins leaving out a count the provider did not report, rather than sending 0.
    assert {case.name for case in behavior.cases} >= {"direct-success-unreported-counts-left-out"}


def test_run_goldens_load_through_public_loader() -> None:
    index = load_run_index()
    behavior = load_run_behavior()
    terminal = load_run_terminal_output()
    stream_events = load_run_stream_events()

    assert isinstance(index, RunVectorIndex)
    assert index.files == ["behavior.json", "terminal-output.json", "stream-events.json"]
    assert isinstance(behavior, RunBehaviorVectors)
    assert isinstance(terminal, RunTerminalOutputVectors)
    assert isinstance(stream_events, RunStreamVectors)
    assert len(behavior.cases) == 10
    assert len(terminal.cases) == 5
    assert len(stream_events.cases) == 12
    assert {case.name for case in behavior.cases} >= {
        "terminal-text-one-step",
        "max-steps-is-a-result",
        "fractional-max-steps-error",
    }


def test_top_level_provider_entries_match_manifests_and_committed_files() -> None:
    root = vectors_root()
    index = load_index()
    for entry in index.providers:
        manifest = load_provider_index(entry.provider)
        committed = {
            path.stem
            for path in (root / entry.provider).glob("*.json")
            if path.name != "index.json"
        }
        assert manifest.provider == entry.provider
        assert manifest.suites == entry.suites
        assert set(entry.suites) == committed


def test_top_level_non_provider_paths_exist() -> None:
    root = vectors_root()
    index = load_index()
    referenced = (
        index.schema_goldens,
        index.observability_console_otlp,
        index.observability_otlp_behavior,
        index.observability_default_enablement,
        index.observability_request_opt_out,
        index.run,
        index.google_reasoning_signatures,
    )
    for relative in referenced:
        assert (root / relative).is_file(), f"manifest references missing vector: {relative}"


@pytest.mark.parametrize("provider", PROVIDERS)
def test_each_declared_suite_loads_into_its_model(provider: str) -> None:
    manifest = load_provider_index(provider)
    for suite_name in manifest.suites:
        loaded = load_suite(provider, suite_name)
        assert type(loaded) is SUITE_MODELS[suite_name]
        assert loaded.provider == provider
        assert loaded.suite == suite_name


@pytest.mark.parametrize("provider", PROVIDERS)
def test_base_carries_the_negatives_with_expected_subkinds(provider: str) -> None:
    base = load_suite(provider, "base")
    assert isinstance(base, BaseVectors)
    expected = {
        "auth401": "Authentication",
        "rateLimit429": "RateLimit",
        "contextOverflow": "ContextWindowExceeded",
    }
    # The Messages and Converse wires keep an untyped 400 a bad request.
    if provider in {"anthropic", "amazon-bedrock"}:
        expected["untypedBadRequest"] = "BadRequest"
    assert {n.case: n.expected.subkind for n in base.negative} == expected
    assert len(base.negative) == len(expected)
    rate_limit = next(n for n in base.negative if n.case == "rateLimit429")
    assert rate_limit.expected.status_code == 429
    # JavaScript's Math.round is half-up for the non-negative Retry-After domain.
    headers = rate_limit.response.headers or {}
    retry_after = headers.get("Retry-After") or headers.get("retry-after")
    assert retry_after is not None
    assert rate_limit.expected.retry_after_ms == math.floor(float(retry_after) * 1000 + 0.5)


def test_discriminated_union_returns_concrete_models() -> None:
    reasoning = load_suite("openai", "reasoning")
    assert isinstance(reasoning, ReasoningVectors)
    # OpenAI surfaces only a reasoning-token count.
    assert reasoning.expected_reasoning.reasoning_output_tokens == 64
    assert reasoning.expected_reasoning.reasoning is None

    anthropic_reasoning = load_suite("anthropic", "reasoning")
    assert isinstance(anthropic_reasoning, ReasoningVectors)
    # Anthropic surfaces the thinking text + signature.
    assert anthropic_reasoning.expected_reasoning.reasoning is not None
    assert anthropic_reasoning.expected_reasoning.reasoning_signature == "sig_xyz"

    cache = load_suite("anthropic", "cache-control")
    assert isinstance(cache, CacheControlVectors)
    assert "cache_control" in cache.expected_wire_markers


def test_reasoning_expectations_distinguish_explicit_null_from_omission() -> None:
    omitted = ExpectedReasoning()
    explicit_null = ExpectedReasoning(reasoning=None)

    assert "reasoning" not in omitted.model_fields_set
    assert "reasoning" in explicit_null.model_fields_set


def test_error_expectations_distinguish_explicit_null_from_omission() -> None:
    omitted = ExpectedError(kind="Provider", subkind="Authentication")
    explicit_null = ExpectedError(
        kind="Provider",
        subkind="Authentication",
        status_code=None,
    )

    assert "status_code" not in omitted.model_fields_set
    assert "status_code" in explicit_null.model_fields_set


def test_vision_marker_recompilable() -> None:
    import re

    vision = load_suite("openai", "vision")
    assert isinstance(vision, VisionVectors)
    # base64WireMarker is a regex SOURCE string — must recompile.
    pattern = re.compile(vision.base64_wire_marker)
    assert pattern.search('{"url":"data:image/png;base64,aGk="}') is not None


def test_strict_patch_goldens_load() -> None:
    goldens = load_strict_patch()
    assert goldens.cases, "expected end-to-end strict-patch goldens"
    assert goldens.patcher_cases, "expected generator-agnostic patcher cases"
    # The patcher cases must exercise both outcomes (the point of the set).
    assert any(c.expected.strict_compatible for c in goldens.patcher_cases)
    assert any(not c.expected.strict_compatible for c in goldens.patcher_cases)
    for case in goldens.cases + goldens.patcher_cases:
        assert isinstance(case.expected.json_schema, dict)
        assert isinstance(case.expected.strict_compatible, bool)


def test_explicit_root_argument_is_honoured() -> None:
    # Passing the resolved root explicitly must load identically.
    index = load_index(root=vectors_root())
    assert {e.provider for e in index.providers} == set(PROVIDERS)


def test_missing_root_raises_file_not_found() -> None:
    with pytest.raises(FileNotFoundError):
        load_index(root="/no/such/conformance/vectors")
