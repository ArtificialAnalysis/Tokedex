"""Source-compatible usage and cost accounting for adaptive-router attempts."""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict

from tokedex.adaptive.config import RungConfig
from tokedex.adaptive.ports import ProviderUsage
from tokedex.adaptive.pricing import TurnCost


class AttemptCosts(BaseModel):
    """The four source trace cost views for one billed provider call."""

    model_config = ConfigDict(frozen=True, allow_inf_nan=False)

    modeled_usd: float
    flat_usd: float
    actual_usd: float
    isolated_usd: float


def actual_cost(rung: RungConfig, usage: ProviderUsage) -> float:
    """Price the provider-reported cache split at the selected rung's rates."""
    hit_rate = rung.cache_hit_price if rung.supports_caching else rung.price_input
    write_rate = rung.cache_write_price if rung.cache_write_price is not None else rung.price_input
    fresh = max(
        usage.input_tokens - usage.cache_read_tokens - usage.cache_write_tokens,
        0,
    )
    return (
        usage.cache_read_tokens * hit_rate
        + usage.cache_write_tokens * write_rate
        + fresh * rung.price_input
        + usage.output_tokens * rung.price_output
    ) / 1_000_000


def isolated_cost(
    rung: RungConfig,
    actual_usd: float,
    modeled: TurnCost,
    usage: ProviderUsage,
) -> float:
    """Remove cross-conversation provider-cache windfalls from actual cost."""
    hit_rate = rung.cache_hit_price if rung.supports_caching else rung.price_input
    windfall = min(
        max(usage.cache_read_tokens - modeled.cache_read_tokens, 0),
        modeled.fresh_input_tokens,
    )
    correction = windfall * (rung.price_input - hit_rate)
    if windfall and usage.cache_write_tokens == 0 and rung.cache_write_price is not None:
        correction += modeled.fresh_input_tokens * (rung.cache_write_price - rung.price_input)
    return actual_usd + max(correction, 0.0) / 1_000_000


def attempt_costs(
    rung: RungConfig,
    usage: ProviderUsage,
    modeled: TurnCost,
) -> AttemptCosts:
    """Calculate one source trace cost record from normalized usage."""
    actual_usd = actual_cost(rung, usage)
    flat_usd = (
        usage.input_tokens * rung.price_input + usage.output_tokens * rung.price_output
    ) / 1_000_000
    return AttemptCosts(
        modeled_usd=modeled.total,
        flat_usd=flat_usd,
        actual_usd=actual_usd,
        isolated_usd=isolated_cost(rung, actual_usd, modeled, usage),
    )


def add_usage(left: ProviderUsage, right: ProviderUsage) -> ProviderUsage:
    """Aggregate provider attempts for exactly one public-request settlement."""
    return ProviderUsage(
        input_tokens=left.input_tokens + right.input_tokens,
        output_tokens=left.output_tokens + right.output_tokens,
        reasoning_tokens=left.reasoning_tokens + right.reasoning_tokens,
        cache_read_tokens=left.cache_read_tokens + right.cache_read_tokens,
        cache_write_tokens=left.cache_write_tokens + right.cache_write_tokens,
    )


__all__ = [
    "AttemptCosts",
    "actual_cost",
    "add_usage",
    "attempt_costs",
    "isolated_cost",
]
