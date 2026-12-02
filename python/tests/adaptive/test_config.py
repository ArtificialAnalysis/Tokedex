from __future__ import annotations

import json
from importlib import resources

import pytest
from pydantic import ValidationError

from tokedex.adaptive.config import (
    ADAPTIVE_CONFIG_NAMES,
    LlmFallbackOptions,
    build_catalog,
    build_policy,
    load_config,
)
from tokedex.adaptive.domain import Objective

_EXPECTED_RUNGS = {
    "2tier_astra_maxlow_jev": (
        ("astramax", "openai/gpt-6-astra", "OPENAI_API_KEY"),
        ("astralow", "openai/gpt-6-astra", "OPENAI_API_KEY"),
    ),
    "2tier_astra_mimo_jev": (
        ("astra", "openai/gpt-6-astra", "OPENAI_API_KEY"),
        ("mimo", "openai/mimo-v2.6-pro", "XIAOMI_API_KEY"),
    ),
    "2tier_grok46_ds_pro": (
        ("grok", "openai/grok-4.6", "XAI_API_KEY"),
        ("dscheap", "openai/deepseek-v4-pro", "DEEPSEEK_API_KEY"),
    ),
    "2tier_kimik3_dsflash": (
        ("kimik3", "openai/kimi-k3", "MOONSHOT_API_KEY"),
        ("dscheap", "openai/deepseek-v4-flash", "DEEPSEEK_API_KEY"),
    ),
    "2tier_luna_dsflash": (
        ("luna", "openai/gpt-5.6-luna", "OPENAI_API_KEY"),
        ("dscheap", "openai/deepseek-v4-flash", "DEEPSEEK_API_KEY"),
    ),
    "2tier_opus5_luna": (
        ("opus5", "anthropic/claude-opus-5", "ANTHROPIC_API_KEY"),
        ("lunacheap", "openai/gpt-5.6-luna", "OPENAI_API_KEY"),
    ),
    "2tier_sol_ds_mid": (
        ("sol", "openai/gpt-5.6-sol", "OPENAI_API_KEY"),
        ("dscheap", "openai/deepseek-v4-pro", "DEEPSEEK_API_KEY"),
    ),
    "2tier_sol_luna_high": (
        ("sol", "openai/gpt-5.6-sol", "OPENAI_API_KEY"),
        ("lunacheap", "openai/gpt-5.6-luna", "OPENAI_API_KEY"),
    ),
}


@pytest.mark.parametrize("missing_field", ["model", "api_base", "api_key_env"])
def test_llm_fallback_requires_explicit_upstream(missing_field: str) -> None:
    fields = {
        "model": "example/classifier",
        "api_base": "https://classifier.example/v1",
        "api_key_env": "CLASSIFIER_API_KEY",
    }
    assert LlmFallbackOptions.model_validate(fields).model == "example/classifier"

    del fields[missing_field]
    with pytest.raises(ValidationError, match=missing_field):
        LlmFallbackOptions.model_validate(fields)


def test_packaged_configs_preserve_source_models_and_policy() -> None:
    assert ADAPTIVE_CONFIG_NAMES == tuple(_EXPECTED_RUNGS)

    package = resources.files("tokedex.adaptive.configs")
    for name, expected_rungs in _EXPECTED_RUNGS.items():
        raw = json.loads(package.joinpath(f"{name}.json").read_text(encoding="utf-8"))
        config = load_config(name)

        assert config.model_dump(mode="json", exclude_unset=True) == raw
        assert config.strategy == "adaptive"
        assert (
            tuple((rung.id, rung.litellm_model, rung.api_key_env) for rung in config.rungs)
            == expected_rungs
        )
        assert [rung.role for rung in config.rungs] == ["main", "cheap"]

        catalog = build_catalog(config)
        policy = build_policy(config)
        assert len(catalog) == 2
        assert policy.objective is Objective.COST
        assert policy.baseline_endpoint_id == config.main_rung().id
        assert policy.switch_amortization_turns == config.switch_amortization_turns
        assert policy.min_tier == {}

        for rung in config.rungs:
            endpoint = catalog.get(rung.id)
            assert endpoint.model_slug == rung.litellm_model
            assert endpoint.tier.name.lower() == rung.tier
            assert endpoint.overall_quality == rung.quality_prior
            assert endpoint.cache.cache_write_price == (rung.cache_write_price or 0.0)


def test_config_loader_rejects_non_allowlisted_names_and_paths() -> None:
    for name in (
        "2tier_sol_ds_mid.json",
        "../configs/2tier_sol_ds_mid",
        "2tier_opus_glm",
    ):
        with pytest.raises(ValueError, match="unknown adaptive config"):
            load_config(name)
