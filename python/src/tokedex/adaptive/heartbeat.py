"""TTL cache heartbeat (keepalive) for warm-but-idle endpoints.

A provider's prompt cache expires `cache_ttl_seconds` after its last use. While the
router stays on one endpoint, switching *back* to a previously-warm endpoint is only
cheap if that endpoint's cache has not lapsed (see `pricing._valid_cached_prefix`).
Once it lapses, the next prompt is a full cold re-read (~12.5x the cache-read rate).

A heartbeat issues a cheap cache-hit "ping" - the cached prefix plus a tiny throwaway
message, `max_tokens=1` - just before the TTL would expire, refreshing `last_used_at`
so the prefix stays valid. The ping is a pure cache read: it must NOT grow the
accounted prefix (no `router.account`), must never be accounted as a routed turn
(callers may still log ping-flagged spend rows for visibility), and is fired only
for warm, non-current endpoints whose cache is within `ping_margin` of expiry.

The decision logic (`due`, `endpoints_due`) is pure and DB/network-free; the I/O
(`run`) takes an injected `send_ping` callable so it is unit-testable with a fake.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from tokedex.adaptive.domain import Endpoint
from tokedex.adaptive.pricing import CacheStateStore, EndpointCacheState

# Issues the keepalive call for an endpoint given the prefix messages to re-send.
# Mirrors the real `endpoint.client.generate(messages, tools)` shape minus tools.
SendPing = Callable[[Endpoint, list[Any]], None]

# A ping carries the cached prefix plus a one-token user nudge; the response is capped
# at a single token (PING_MAX_TOKENS) so the keepalive is as close to free as the
# provider allows. Exposed so async callers can append the same nudge themselves.
PING_MAX_TOKENS = 1
HEARTBEAT_NUDGE = {"role": "user", "content": "."}


def _noop_send_ping(endpoint: Endpoint, messages: list[Any]) -> None:
    """Default `send_ping` for callers that only use the pure decide/refresh halves."""


@dataclass(frozen=True)
class CacheHeartbeat:
    """Decides and issues TTL keepalive pings for warm, non-current endpoints.

    `ping_margin` is how many seconds before TTL expiry a ping becomes due. It mirrors
    `pricing._valid_cached_prefix`: a prefix is valid while `now - last_used_at <= ttl`,
    so a ping is due once that gap enters the final `ping_margin` of the window.
    """

    store: CacheStateStore
    ping_margin: float
    send_ping: SendPing = _noop_send_ping

    def due(self, endpoint: Endpoint, now: float) -> bool:
        """True when `endpoint` holds a warm cache that is within `ping_margin` of expiry.

        Not due if caching is unsupported, the endpoint is cold, the cache has no TTL,
        it was never used, it has already lapsed (let it go cold), or it is still fresh.
        """
        cache = endpoint.cache
        if not cache.supports_caching or cache.cache_ttl_seconds is None:
            return False
        state = self.store.get(endpoint.id)
        if state.cached_prefix_tokens <= 0 or state.last_used_at is None:
            return False
        age = now - state.last_used_at
        if age > cache.cache_ttl_seconds:  # already cold; a ping would be a cold re-read
            return False
        return age >= cache.cache_ttl_seconds - self.ping_margin

    def endpoints_due(
        self, endpoints: list[Endpoint], current_id: str | None, now: float
    ) -> list[Endpoint]:
        """Warm non-current endpoints whose cache is about to expire, in input order."""
        return [e for e in endpoints if e.id != current_id and self.due(e, now)]

    def refresh(self, endpoint_id: str, now: float) -> None:
        """Mark the endpoint freshly used WITHOUT growing its cached prefix.

        A keepalive is a pure cache read, so only `last_used_at` advances; the prefix
        token count is untouched (unlike `router.account`, which adds the turn's tokens).
        """
        state = self.store.get(endpoint_id)
        self.store.set(
            endpoint_id,
            EndpointCacheState(cached_prefix_tokens=state.cached_prefix_tokens, last_used_at=now),
        )

    def run(
        self,
        endpoints: list[Endpoint],
        current_id: str | None,
        prefix_messages: list[Any],
        now: float,
    ) -> int:
        """Ping every due endpoint with the cached prefix + a tiny nudge; return the count.

        `prefix_messages` is the growing transcript the harness already holds; appending
        a one-token nudge keeps the whole prefix a cache hit for the pinged endpoint.
        """
        due = self.endpoints_due(endpoints, current_id, now)
        for endpoint in due:
            self.send_ping(endpoint, [*prefix_messages, HEARTBEAT_NUDGE])
            self.refresh(endpoint.id, now)
        return len(due)


__all__ = ["HEARTBEAT_NUDGE", "PING_MAX_TOKENS", "CacheHeartbeat", "SendPing"]
