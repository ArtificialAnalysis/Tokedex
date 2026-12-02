"""Cache freshness dates from dispatch, not from the reply landing.

A provider reads and re-dates its cached prefix during prefill, when it starts
serving the request. Stamping from a clock read taken after the reply arrives
understates the cache's age by the whole generation, so the keepalive is
scheduled that much too late and the prefix lapses into a cold re-read - which
costs about a cache write, against a ping costing a fraction of a cent.

The fakes here are deliberately local rather than imported from the smoke suite:
those are module-private, and reaching across for them trips pyright.
"""

from __future__ import annotations

from copy import deepcopy
from typing import Any, cast

import pytest
from pydantic import SecretStr

from tokedex.adaptive.lifecycle import LifecyclePorts, TurnRequest, route_turn
from tokedex.adaptive.ports import (
    ConversationRecord,
    JsonObject,
    ProviderRequest,
    ProviderResult,
    ProviderUsage,
    RevisionConflictError,
)

GENERATION_SECONDS = 130.0
DISPATCHED_AT = 1_800_000_000.0


class Clock:
    def __init__(self, wall: float) -> None:
        self.wall = wall
        self.monotonic = 10.0

    def wall_time(self) -> float:
        return self.wall

    def monotonic_time(self) -> float:
        return self.monotonic


class SlowTransport:
    """A generation long enough that dispatch and landing cannot be confused."""

    def __init__(self, clock: Clock) -> None:
        self.clock = clock

    async def call(
        self,
        request: ProviderRequest,
        *,
        secret: SecretStr,
        deadline: float | None = None,
    ) -> ProviderResult:
        self.clock.wall += GENERATION_SECONDS
        self.clock.monotonic += GENERATION_SECONDS
        return ProviderResult(
            attempt_id=request.attempt_id,
            model=request.model,
            message={"role": "assistant", "content": "Inspected the repository."},
            finish_reason="stop",
            usage=ProviderUsage(input_tokens=1_000, output_tokens=50, reasoning_tokens=25),
        )


class Secrets:
    async def resolve(self, name: str) -> SecretStr:
        return SecretStr(f"smoke-secret-for-{name}")


class Repository:
    def __init__(self) -> None:
        self.records: dict[str, ConversationRecord] = {}

    async def load(self, key: str) -> ConversationRecord | None:
        return self.records.get(key)

    async def read_prefix(self, key: str, rung_id: str) -> str | None:
        record = self.records.get(key)
        if record is None:
            return None
        cache = record.state.get("cache")
        if not isinstance(cache, dict):
            return None
        prefixes = cast(dict[str, Any], cache).get("prefixes")
        if not isinstance(prefixes, dict):
            return None
        value = cast(dict[str, Any], prefixes).get(rung_id)
        return value if isinstance(value, str) else None

    async def save(
        self,
        key: str,
        state: JsonObject,
        *,
        expected_revision: str | None,
        public_reply: JsonObject | None = None,
    ) -> ConversationRecord:
        current = self.records.get(key)
        current_revision = current.revision if current else None
        if current_revision != expected_revision:
            raise RevisionConflictError
        record = ConversationRecord(
            key=key,
            revision=str(int(current_revision or "0") + 1),
            state=deepcopy(state),
        )
        self.records[key] = record
        return record


class Sleeper:
    async def sleep(self, delay_seconds: float) -> None:
        return None


class Telemetry:
    async def provider_attempt(self, event: object) -> None:
        return None

    async def settle_request(self, event: object) -> None:
        return None


@pytest.mark.asyncio
async def test_cache_is_dated_from_dispatch_not_from_the_reply_landing() -> None:
    clock = Clock(DISPATCHED_AT)
    execution = await route_turn(
        TurnRequest(
            request_id="dispatch-stamp",
            principal_id="smoke-principal",
            conversation_id="dispatch-conversation",
            config_id="2tier_sol_ds_mid",
            messages=[
                {"role": "system", "content": "You are a synthetic coding agent."},
                {"role": "user", "content": "Inspect the repository."},
            ],
            max_output_tokens=2_048,
        ),
        LifecyclePorts(
            transport=SlowTransport(clock),
            secrets=Secrets(),
            conversations=Repository(),
            clock=clock,
            sleeper=Sleeper(),
            telemetry=Telemetry(),
        ),
    )

    assert execution.result is not None
    stamps = {
        rung: entry.last_used_at_epoch_s for rung, entry in execution.state.cache.heartbeat.items()
    }
    assert stamps, "the turn should have recorded a cache entry"
    for rung, stamp in stamps.items():
        assert stamp is not None
        # Explicit absolute tolerance: approx defaults to relative, and on a ~1.8e9
        # epoch that admits ~1800s of error - far more than the generation this
        # test exists to detect. The first draft of this test passed against the bug.
        assert stamp == pytest.approx(DISPATCHED_AT, abs=0.001), (
            f"{rung} was dated {stamp - DISPATCHED_AT:.0f}s late, "
            "i.e. from the reply landing rather than from dispatch"
        )
