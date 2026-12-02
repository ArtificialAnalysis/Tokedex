from __future__ import annotations

from copy import deepcopy
from typing import Any, cast

import pytest
from pydantic import SecretStr

from tokedex.adaptive.ports import (
    Clock,
    ConversationRecord,
    ConversationRepository,
    JsonObject,
    ProviderAttemptEvent,
    ProviderRejectedError,
    ProviderRequest,
    ProviderResult,
    ProviderTimeoutError,
    ProviderTransientError,
    ProviderTransport,
    ProviderUsage,
    RequestSettlementEvent,
    RevisionConflictError,
    SecretResolver,
    Sleeper,
    Telemetry,
)


class _FakeSecretResolver:
    async def resolve(self, name: str) -> SecretStr:
        assert name == "SOURCE_API_KEY"
        return SecretStr("provider-secret")


class _FakeTransport:
    async def call(
        self,
        request: ProviderRequest,
        *,
        secret: SecretStr,
        deadline: float | None = None,
    ) -> ProviderResult:
        assert secret.get_secret_value() == "provider-secret"
        assert deadline == 15.0
        return ProviderResult(
            attempt_id=request.attempt_id,
            model=request.model,
            message={"role": "assistant", "content": "done"},
            usage=ProviderUsage(input_tokens=12, output_tokens=7, reasoning_tokens=3),
        )


class _FakeRepository:
    def __init__(self) -> None:
        self.record: ConversationRecord | None = None

    async def load(self, key: str) -> ConversationRecord | None:
        return self.record if self.record is not None and self.record.key == key else None

    async def read_prefix(self, key: str, rung_id: str) -> str | None:
        record = await self.load(key)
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
        del public_reply
        current_revision = self.record.revision if self.record is not None else None
        if current_revision != expected_revision:
            raise RevisionConflictError
        next_revision = str(int(current_revision or "0") + 1)
        self.record = ConversationRecord(
            key=key,
            revision=next_revision,
            state=deepcopy(state),
        )
        return self.record


class _FakeClock:
    def wall_time(self) -> float:
        return 1_700_000_000.0

    def monotonic_time(self) -> float:
        return 10.0


class _FakeSleeper:
    def __init__(self) -> None:
        self.delays: list[float] = []

    async def sleep(self, delay_seconds: float) -> None:
        self.delays.append(delay_seconds)


class _FakeTelemetry:
    def __init__(self) -> None:
        self.attempts: list[ProviderAttemptEvent] = []
        self.settlements: list[RequestSettlementEvent] = []

    async def provider_attempt(self, event: ProviderAttemptEvent) -> None:
        self.attempts.append(event)

    async def settle_request(self, event: RequestSettlementEvent) -> None:
        self.settlements.append(event)


@pytest.mark.asyncio
async def test_ports_support_a_target_owned_lifecycle_with_fakes() -> None:
    resolver: SecretResolver = _FakeSecretResolver()
    transport: ProviderTransport = _FakeTransport()
    repository: ConversationRepository = _FakeRepository()
    clock: Clock = _FakeClock()
    fake_sleeper = _FakeSleeper()
    sleeper: Sleeper = fake_sleeper
    fake_telemetry = _FakeTelemetry()
    telemetry: Telemetry = fake_telemetry

    request = ProviderRequest(
        request_id="request-1",
        attempt_id="attempt-1",
        provider="openai-compatible",
        provider_api="responses",
        model="source-model",
        secret_name="SOURCE_API_KEY",
        messages=[{"role": "user", "content": [{"type": "text", "text": "work"}]}],
        tools=[{"type": "function", "name": "run", "parameters": {"type": "object"}}],
        request_kwargs={"temperature": 0.0, "tool_choice": "auto"},
    )
    assert request.model_dump(mode="json")["messages"] == [
        {"role": "user", "content": [{"type": "text", "text": "work"}]}
    ]

    result = await transport.call(
        request,
        secret=await resolver.resolve(request.secret_name),
        deadline=clock.monotonic_time() + 5.0,
    )
    saved = await repository.save(
        "conversation-1",
        {"reply": result.message},
        expected_revision=None,
    )
    assert (await repository.load("conversation-1")) == saved
    with pytest.raises(RevisionConflictError):
        await repository.save("conversation-1", saved.state, expected_revision="stale")

    await telemetry.provider_attempt(
        ProviderAttemptEvent(
            request_id=request.request_id,
            attempt_id=request.attempt_id,
            usage=result.usage,
        )
    )
    await telemetry.settle_request(
        RequestSettlementEvent(
            request_id=request.request_id,
            status="success",
            provider_attempt_count=1,
            usage=result.usage,
        )
    )
    await sleeper.sleep(0.25)

    assert result.usage.reasoning_tokens == 3
    assert fake_telemetry.attempts[0].usage == result.usage
    assert fake_telemetry.settlements[0].provider_attempt_count == 1
    assert fake_sleeper.delays == [0.25]


def test_provider_transport_errors_have_portable_retry_dispositions() -> None:
    assert ProviderTransientError("temporary").retryable is True
    assert ProviderTimeoutError("ambiguous timeout").retryable is False
    assert ProviderRejectedError("bad request").retryable is False
