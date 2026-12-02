"""Manifest and schema guards for the shared observability goldens."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, cast

import pytest
from pydantic import ValidationError

from tokedex.conformance import (
    load_index,
    load_observability_console_otlp,
    load_observability_default_enablement,
    load_observability_otlp_behavior,
    load_observability_request_opt_out,
)


def test_observability_case_names_are_unique() -> None:
    console_names = [case.name for case in load_observability_console_otlp().cases]
    behavior_names = [case.name for case in load_observability_otlp_behavior().cases]
    enablement_names = [case.name for case in load_observability_default_enablement().cases]
    opt_out_names = [case.name for case in load_observability_request_opt_out().cases]

    assert len(console_names) == len(set(console_names))
    assert len(behavior_names) == len(set(behavior_names))
    assert len(enablement_names) == len(set(enablement_names))
    assert len(opt_out_names) == len(set(opt_out_names))


_OPTIONAL_USAGE_ATTRIBUTES = {
    "cached_input_tokens": (
        "gen_ai.usage.cache_read.input_tokens",
        "tokedex.usage.cached_input_tokens",
    ),
    "cache_creation_input_tokens": (
        "gen_ai.usage.cache_creation.input_tokens",
        "tokedex.usage.cache_creation_input_tokens",
    ),
    "reasoning_output_tokens": ("gen_ai.usage.reasoning.output_tokens",),
    "image_input_tokens": ("tokedex.usage.image_input_tokens",),
    "audio_input_tokens": ("tokedex.usage.audio_input_tokens",),
}


def test_behavior_golden_is_internally_consistent() -> None:
    for case in load_observability_otlp_behavior().cases:
        request = case.request_start
        response = case.response
        usage = response.usage
        expected = case.expected

        assert (request.request_id, request.provider, request.model) == (
            response.request_id,
            response.provider,
            response.model,
        )
        assert usage.total_tokens == usage.input_tokens + usage.output_tokens
        assert expected.attributes.keys().isdisjoint(expected.absent_attributes)
        assert expected.resource_attributes["service.name"].string_value == case.service_name

        cached = usage.cached_input_tokens or 0
        cache_creation = usage.cache_creation_input_tokens or 0
        non_cached = usage.input_tokens - cached - cache_creation
        assert expected.attributes["tokedex.usage.non_cached_input_tokens"].int_value == str(
            non_cached
        )

        # A count the case reports is exported, and one it leaves out is absent rather than 0.
        for count, keys in _OPTIONAL_USAGE_ATTRIBUTES.items():
            reported = getattr(usage, count)
            for key in keys:
                if reported is None:
                    assert key in expected.absent_attributes, f"{case.name}: {key}"
                else:
                    exported = expected.attributes[key].int_value
                    assert exported == str(reported), f"{case.name}: {key}"


def test_behavior_loader_rejects_unknown_nested_event_fields(tmp_path: Path) -> None:
    payload = load_observability_otlp_behavior().model_dump(by_alias=True, exclude_unset=True)
    cases = cast("list[dict[str, Any]]", payload["cases"])
    request = cast("dict[str, Any]", cases[0]["requestStart"])
    summary = cast("dict[str, Any]", request["requestSummary"])
    summary["newSummaryField"] = True
    root = _write_manifest_vector(
        tmp_path,
        relative=load_index().observability_otlp_behavior,
        payload=payload,
    )

    with pytest.raises(ValidationError, match="newSummaryField"):
        load_observability_otlp_behavior(root=root)


def test_behavior_loader_rejects_ambiguous_otlp_values(tmp_path: Path) -> None:
    payload = load_observability_otlp_behavior().model_dump(by_alias=True, exclude_unset=True)
    cases = cast("list[dict[str, Any]]", payload["cases"])
    expected = cast("dict[str, Any]", cases[0]["expected"])
    attributes = cast("dict[str, dict[str, Any]]", expected["attributes"])
    attributes["tokedex.endpoint"]["boolValue"] = True
    root = _write_manifest_vector(
        tmp_path,
        relative=load_index().observability_otlp_behavior,
        payload=payload,
    )

    with pytest.raises(ValidationError, match="exactly one value lane"):
        load_observability_otlp_behavior(root=root)


def test_console_loader_rejects_unknown_destination_fields(tmp_path: Path) -> None:
    payload = load_observability_console_otlp().model_dump(by_alias=True, exclude_unset=True)
    cases = cast("list[dict[str, Any]]", payload["cases"])
    expected = cast("dict[str, Any]", cases[1]["expected"])
    expected["transport"] = "http/protobuf"
    root = _write_manifest_vector(
        tmp_path,
        relative=load_index().observability_console_otlp,
        payload=payload,
    )

    with pytest.raises(ValidationError, match="transport"):
        load_observability_console_otlp(root=root)


def test_observability_loader_rejects_unknown_manifest_fields(tmp_path: Path) -> None:
    root = tmp_path / "vectors"
    root.mkdir()
    index = load_index().model_dump(by_alias=True)
    index["observabilityTraceBehavior"] = "observability/trace-behavior.json"
    (root / "index.json").write_text(json.dumps(index), encoding="utf-8")

    with pytest.raises(ValidationError, match="observabilityTraceBehavior"):
        load_observability_otlp_behavior(root=root)


def _write_manifest_vector(
    tmp_path: Path,
    *,
    relative: str,
    payload: dict[str, Any],
) -> Path:
    root = tmp_path / "vectors"
    index = load_index()
    destination = root / relative
    destination.parent.mkdir(parents=True)
    (root / "index.json").write_text(index.model_dump_json(by_alias=True), encoding="utf-8")
    destination.write_text(json.dumps(payload), encoding="utf-8")
    return root
