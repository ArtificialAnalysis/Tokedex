"""Cache-aware cost model.

Agent transcripts are append-only: each turn sends the whole prior context plus a
new delta. Prompt caching means an endpoint only pays full price for the part of
the prompt it has not seen before; the matching prefix is billed at the (cheap)
cache-read rate. This module simulates that per endpoint, which is what makes
model switching expensive:

  * Staying on an endpoint -> it cache-reads the growing prefix it already holds,
    paying full rate only on the new delta.
  * Switching to a *new* endpoint -> it has no warm cache, so the first prompt is a
    full cache miss (no cache-read on any of it).
  * Switching *back* to an endpoint -> it cache-reads the prefix it held when last
    used, but pays full rate for everything produced while it was inactive, and
    only if its cache has not expired (TTL).

The optimizer can therefore see that frequent switching erodes the savings that
naive per-turn pricing would predict.
"""

from __future__ import annotations

from pydantic import BaseModel

from tokedex.adaptive.domain import Endpoint


class EndpointCacheState(BaseModel):
    """How much of the transcript an endpoint currently holds cached."""

    cached_prefix_tokens: int = 0
    last_used_at: float | None = None  # elapsed seconds when last used


class TurnCost(BaseModel):
    cache_read_tokens: int = 0
    fresh_input_tokens: int = 0
    output_tokens: int = 0
    cache_read_cost: float = 0.0
    fresh_input_cost: float = 0.0
    output_cost: float = 0.0

    @property
    def total(self) -> float:
        return self.cache_read_cost + self.fresh_input_cost + self.output_cost


def _per_token(price_per_1m: float) -> float:
    return price_per_1m / 1_000_000.0


class CacheAwareCostModel:
    """Prices turns while tracking each endpoint's warm-cache prefix.

    Holds no instance state, so its methods are static; call them on the class or on an
    instance (instances still work) interchangeably.
    """

    @staticmethod
    def cost_for_turn(
        endpoint: Endpoint,
        state: EndpointCacheState,
        input_tokens: int,
        output_tokens: int,
        now: float = 0.0,
    ) -> tuple[TurnCost, EndpointCacheState]:
        """Price one turn and return the endpoint's updated cache state.

        `input_tokens` is the full prompt size for this turn (all prior context +
        the new delta). `now` is elapsed seconds, used only for TTL expiry.
        """
        cache = endpoint.cache
        cached = CacheAwareCostModel._valid_cached_prefix(endpoint, state, now)

        # An endpoint only benefits from cache once the warm prefix clears the
        # provider's minimum cacheable length.
        if cached < cache.cache_minimum_tokens:
            cached = 0

        cache_read_tokens = min(cached, input_tokens)
        fresh_input_tokens = input_tokens - cache_read_tokens

        if cache.supports_caching:
            cache_read_cost = cache_read_tokens * _per_token(cache.cache_hit_price)
            # New tokens are written into the cache at the (marked-up) write rate.
            fresh_rate = cache.cache_write_price or endpoint.price_input
        else:
            cache_read_cost = cache_read_tokens * _per_token(endpoint.price_input)
            fresh_rate = endpoint.price_input

        fresh_input_cost = fresh_input_tokens * _per_token(fresh_rate)
        output_cost = output_tokens * _per_token(endpoint.price_output)

        cost = TurnCost(
            cache_read_tokens=cache_read_tokens,
            fresh_input_tokens=fresh_input_tokens,
            output_tokens=output_tokens,
            cache_read_cost=cache_read_cost,
            fresh_input_cost=fresh_input_cost,
            output_cost=output_cost,
        )
        # The endpoint's warm prefix after a turn is the prompt it just processed; the
        # generated answer is not in the cache until a later request resends it as input,
        # so only the prompt counts.
        new_state = EndpointCacheState(
            cached_prefix_tokens=input_tokens,
            last_used_at=now,
        )
        return cost, new_state

    @staticmethod
    def _valid_cached_prefix(endpoint: Endpoint, state: EndpointCacheState, now: float) -> int:
        if not endpoint.cache.supports_caching:
            return 0
        ttl = endpoint.cache.cache_ttl_seconds
        if ttl is not None and state.last_used_at is not None and (now - state.last_used_at) > ttl:
            return 0
        return state.cached_prefix_tokens


class CacheStateStore:
    """Per-endpoint cache state for a single conversation/run."""

    def __init__(self) -> None:
        self._states: dict[str, EndpointCacheState] = {}

    def get(self, endpoint_id: str) -> EndpointCacheState:
        return self._states.get(endpoint_id, EndpointCacheState())

    def set(self, endpoint_id: str, state: EndpointCacheState) -> None:
        self._states[endpoint_id] = state

    def clear(self) -> None:
        """Drop all modeled cache prefixes (e.g. after a transcript rewrite/compaction,
        where the provider caches no longer match the new prompt)."""
        self._states.clear()

    def snapshot(self) -> dict[str, EndpointCacheState]:
        """Return detached values suitable for a persistence adapter."""
        return {
            endpoint_id: state.model_copy(deep=True) for endpoint_id, state in self._states.items()
        }

    def restore(self, states: dict[str, EndpointCacheState]) -> None:
        """Replace the live store from validated, detached persistence values."""
        self._states = {
            endpoint_id: state.model_copy(deep=True) for endpoint_id, state in states.items()
        }

    def is_warm(self, endpoint_id: str) -> bool:
        return self._states.get(endpoint_id, EndpointCacheState()).cached_prefix_tokens > 0
