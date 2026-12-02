"""Telemetry wire schema: the batch envelope dumps to the exact camelCase,
optional-omitting byte-shape (wire-compatible with ``schema.ts``)."""

from __future__ import annotations

import json

from tokedex import __version__
from tokedex.telemetry.schema import (
    SCHEMA_VERSION,
    ErrorTelemetryEvent,
    EventBatch,
    EventBatchSchema,
    RequestStartTelemetryEvent,
    RequestSummaryWire,
    ResponseTelemetryEvent,
    Sdk,
    TelemetryEventSchema,
    UsageWire,
    WireError,
)


def test_public_schema_exports_validate_generated_wire_contracts() -> None:
    event = {
        "type": "response",
        "requestId": "request_fixture",
        "provider": "fixture",
        "model": "invented",
        "durationMs": 1,
        "finishReason": "stop",
        "usage": {"inputTokens": 1, "outputTokens": 2, "totalTokens": 3},
    }
    assert TelemetryEventSchema.parse(event).request_id == "request_fixture"
    batch = {
        "sdk": {"name": "native-fixture", "version": "0.0.0"},
        "schemaVersion": 1,
        "sentAt": "2026-01-02T03:04:05.000Z",
        "events": [event],
    }
    assert len(EventBatchSchema.parse(batch).events) == 1
    assert not EventBatchSchema.safe_parse({**batch, "schemaVersion": "invalid"}).success
    assert not TelemetryEventSchema.safe_parse({**event, "durationMs": "invalid"}).success
    assert not TelemetryEventSchema.safe_parse({**event, "unknown": True}).success


def test_schema_version_is_one() -> None:
    assert SCHEMA_VERSION == 1


def test_event_batch_dumps_camelcase_optional_omitting_golden() -> None:
    batch = EventBatch(
        sdk=Sdk(name="@tokedex/telemetry", version=__version__),
        schema_version=SCHEMA_VERSION,
        sent_at="2026-01-02T03:04:05.000Z",
        events=[
            RequestStartTelemetryEvent(
                request_id="req_1",
                provider="openai",
                model="gpt-4o-mini",
                started_at="2026-01-01T00:00:00.000Z",
                route_tags=["prod"],
                request_summary=RequestSummaryWire(
                    message_count=2,
                    has_tools=True,
                    has_images=False,
                    has_reasoning=False,
                    tool_count=1,
                ),
            ),
            ResponseTelemetryEvent(
                request_id="req_1",
                provider="openai",
                model="gpt-4o-mini",
                duration_ms=100,
                finish_reason="stop",
                usage=UsageWire(input_tokens=10, output_tokens=5, total_tokens=15),
            ),
            ErrorTelemetryEvent(
                request_id="req_2",
                provider="openai",
                model="gpt-4o-mini",
                error=WireError(
                    kind="Provider", subkind="RateLimit", status_code=429, retry_after_ms=5000
                ),
            ),
        ],
    )
    dumped = json.loads(batch.model_dump_json(by_alias=True, exclude_none=True))
    assert dumped == {
        "sdk": {"name": "@tokedex/telemetry", "version": __version__},
        "schemaVersion": 1,
        "sentAt": "2026-01-02T03:04:05.000Z",
        "events": [
            {
                "type": "request_start",
                "requestId": "req_1",
                "provider": "openai",
                "model": "gpt-4o-mini",
                "startedAt": "2026-01-01T00:00:00.000Z",
                "routeTags": ["prod"],
                "requestSummary": {
                    "messageCount": 2,
                    "hasTools": True,
                    "hasImages": False,
                    "hasReasoning": False,
                    "toolCount": 1,
                },
            },
            {
                "type": "response",
                "requestId": "req_1",
                "provider": "openai",
                "model": "gpt-4o-mini",
                "durationMs": 100,
                "finishReason": "stop",
                "usage": {"inputTokens": 10, "outputTokens": 5, "totalTokens": 15},
            },
            {
                "type": "error",
                "requestId": "req_2",
                "provider": "openai",
                "model": "gpt-4o-mini",
                "error": {
                    "kind": "Provider",
                    "subkind": "RateLimit",
                    "statusCode": 429,
                    "retryAfterMs": 5000,
                },
            },
        ],
    }
