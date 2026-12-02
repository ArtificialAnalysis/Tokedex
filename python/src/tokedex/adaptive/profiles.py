"""Stable public profiles for the portable adaptive source configurations.

Callers select one virtual router model.  The runtime owns the corresponding
source configuration and all provider/rung selection inside that profile.
"""

from __future__ import annotations

from collections.abc import Mapping
from types import MappingProxyType

ADAPTIVE_PROFILE_TO_CONFIG: Mapping[str, str] = MappingProxyType(
    {
        "aa/adaptive-astramaxlowjev": "2tier_astra_maxlow_jev",
        "aa/adaptive-astramimojev": "2tier_astra_mimo_jev",
        "aa/adaptive-grok46dspro": "2tier_grok46_ds_pro",
        "aa/adaptive-kimidsflash": "2tier_kimik3_dsflash",
        "aa/adaptive-lunadsflash": "2tier_luna_dsflash",
        "aa/adaptive-opus5luna": "2tier_opus5_luna",
        "aa/adaptive-soldspro": "2tier_sol_ds_mid",
        "aa/adaptive-solluna": "2tier_sol_luna_high",
    }
)

ADAPTIVE_CONFIG_TO_PROFILE: Mapping[str, str] = MappingProxyType(
    {config_id: model for model, config_id in ADAPTIVE_PROFILE_TO_CONFIG.items()}
)

ADAPTIVE_PROFILE_MODELS: tuple[str, ...] = tuple(ADAPTIVE_PROFILE_TO_CONFIG)

__all__ = [
    "ADAPTIVE_CONFIG_TO_PROFILE",
    "ADAPTIVE_PROFILE_MODELS",
    "ADAPTIVE_PROFILE_TO_CONFIG",
]
