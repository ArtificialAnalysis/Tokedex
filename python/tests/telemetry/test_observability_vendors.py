"""Vendor OTLP drain compatibility with the TypeScript gateway reference."""

from __future__ import annotations

import json
from typing import Any, cast

import httpx2
import pytest

import tokedex.telemetry.observability_http as observability_http
from tokedex.telemetry import (
    OtelExportPayload,
    create_arize_otel_drain,
    create_braintrust_otel_drain,
    create_datadog_otel_drain,
    create_galileo_otel_drain,
    create_honeycomb_otel_drain,
    create_langfuse_otel_drain,
    create_langsmith_otel_drain,
    create_new_relic_otel_drain,
    create_signoz_otel_drain,
    create_weave_otel_drain,
    vendor_otel_drains_from_env,
)
from tokedex.telemetry.observability_http import OtelHttpDrain


async def test_builders_pin_vendor_urls_headers_and_resource_attributes() -> None:
    requests: list[httpx2.Request] = []
    client = _recording_client(requests)
    drains = [
        create_braintrust_otel_drain(
            api_key="bt_test",
            project_name="Demo project",
            http_client=client,
        ),
        create_arize_otel_drain(
            api_key="arize_test",
            space_id="space_test",
            project_name="Demo project",
            http_client=client,
        ),
        create_langsmith_otel_drain(
            api_key="ls_test",
            project_name="Demo project",
            http_client=client,
        ),
        create_langfuse_otel_drain(
            public_key="pk_test",
            secret_key="sk_test",
            http_client=client,
        ),
        create_weave_otel_drain(
            api_key="wandb_test",
            entity="acme",
            project="demo",
            http_client=client,
        ),
        create_galileo_otel_drain(
            api_key="galileo_test",
            project_name="Demo project",
            log_stream="default",
            http_client=client,
        ),
        create_datadog_otel_drain(
            api_key="dd_test",
            site="datadoghq.eu",
            http_client=client,
        ),
        create_honeycomb_otel_drain(
            api_key="hny_test",
            dataset="llm-traces",
            region="eu",
            http_client=client,
        ),
        create_new_relic_otel_drain(
            license_key="nr_test",
            region="eu",
            http_client=client,
        ),
    ]
    try:
        assert [drain.name for drain in drains] == [
            "braintrust",
            "arize",
            "langsmith",
            "langfuse",
            "weave",
            "galileo",
            "datadog",
            "honeycomb",
            "new-relic",
        ]
        assert [drain.url for drain in drains] == [
            "https://api.braintrust.dev/otel/v1/traces",
            "https://otlp.arize.com/v1/traces",
            "https://api.smith.langchain.com/otel/v1/traces",
            "https://cloud.langfuse.com/api/public/otel/v1/traces",
            "https://trace.wandb.ai/otel/v1/traces",
            "https://api.galileo.ai/otel/traces",
            "https://otlp.datadoghq.eu/v1/traces",
            "https://api.eu1.honeycomb.io/v1/traces",
            "https://otlp.eu01.nr-data.net/v1/traces",
        ]
        assert [drain.resource_attributes for drain in drains] == [
            {"braintrust.project.name": "Demo project"},
            {
                "project.name": "Demo project",
                "arize.project.name": "Demo project",
                "arize.space_id": "space_test",
            },
            {"langsmith.project.name": "Demo project"},
            {},
            {"wandb.entity": "acme", "wandb.project": "demo"},
            {
                "galileo.project.name": "Demo project",
                "galileo.log_stream": "default",
            },
            {},
            {},
            {},
        ]

        payload = _payload()
        for drain in drains:
            await drain.export(payload)

        expected_headers = [
            {
                "authorization": "Bearer bt_test",
                "x-bt-parent": "project_name:Demo project",
            },
            {"api_key": "arize_test", "space_id": "space_test"},
            {"x-api-key": "ls_test", "langsmith-project": "Demo project"},
            {
                "authorization": "Basic cGtfdGVzdDpza190ZXN0",
                "x-langfuse-ingestion-version": "4",
            },
            {"wandb-api-key": "wandb_test", "project_id": "acme/demo"},
            {
                "galileo-api-key": "galileo_test",
                "project": "Demo project",
                "logstream": "default",
            },
            {"dd-api-key": "dd_test", "dd-otlp-source": "llmobs"},
            {
                "x-honeycomb-team": "hny_test",
                "x-honeycomb-dataset": "llm-traces",
            },
            {"api-key": "nr_test"},
        ]
        for request, expected in zip(requests, expected_headers, strict=True):
            for header, value in expected.items():
                assert request.headers[header] == value
            assert request.headers["content-type"] == "application/json"

        assert _span_attributes(payload) == []
        arize_payload = cast("OtelExportPayload", json.loads(requests[1].content))
        assert _span_attributes(arize_payload) == [
            {
                "key": "arize.project.name",
                "value": {"stringValue": "Demo project"},
            }
        ]
    finally:
        await _close_drains(drains)
        await client.aclose()


async def test_endpoint_derivation_regions_and_explicit_url_precedence() -> None:
    client = httpx2.AsyncClient()
    drains = [
        create_langfuse_otel_drain(
            public_key="public",
            secret_key="secret",
            base_url="https://langfuse.test",
            http_client=client,
        ),
        create_langfuse_otel_drain(
            public_key="public",
            secret_key="secret",
            base_url="https://langfuse.test/api/public/otel/",
            http_client=client,
        ),
        create_weave_otel_drain(
            api_key="key",
            entity="entity",
            project="project",
            base_url="https://weave.test/otel/",
            http_client=client,
        ),
        create_datadog_otel_drain(
            api_key="key",
            site="https://datadoghq.eu/",
            http_client=client,
        ),
        create_honeycomb_otel_drain(api_key="key", http_client=client),
        create_honeycomb_otel_drain(api_key="key", region="eu", http_client=client),
        create_new_relic_otel_drain(license_key="key", http_client=client),
        create_new_relic_otel_drain(license_key="key", region="eu", http_client=client),
        create_new_relic_otel_drain(
            license_key="key",
            region="fedramp",
            http_client=client,
        ),
        create_langfuse_otel_drain(
            public_key="public",
            secret_key="secret",
            url="",
            base_url="https://ignored.test",
            http_client=client,
        ),
    ]
    try:
        assert [drain.url for drain in drains] == [
            "https://langfuse.test/api/public/otel/v1/traces",
            "https://langfuse.test/api/public/otel/v1/traces",
            "https://weave.test/otel/v1/traces",
            "https://otlp.datadoghq.eu/v1/traces",
            "https://api.honeycomb.io/v1/traces",
            "https://api.eu1.honeycomb.io/v1/traces",
            "https://otlp.nr-data.net/v1/traces",
            "https://otlp.eu01.nr-data.net/v1/traces",
            "https://gov-otlp.nr-data.net/v1/traces",
            "",
        ]
    finally:
        await _close_drains(drains)
        await client.aclose()


async def test_signoz_cloud_and_self_hosted_drains() -> None:
    requests: list[httpx2.Request] = []
    client = _recording_client(requests)
    cloud = create_signoz_otel_drain(ingestion_key=" cloud-key ", region="eu", http_client=client)
    self_hosted = create_signoz_otel_drain(
        url="http://signoz-collector:4318/v1/traces", http_client=client
    )
    try:
        assert cloud.url == "https://ingest.eu.signoz.cloud:443/v1/traces"
        assert cloud.headers == {"signoz-ingestion-key": "cloud-key"}
        assert self_hosted.url == "http://signoz-collector:4318/v1/traces"
        assert self_hosted.headers == {}
        await cloud.export(_payload())
        await self_hosted.export(_payload())
        assert requests[0].headers["signoz-ingestion-key"] == "cloud-key"
        assert "signoz-ingestion-key" not in requests[1].headers
    finally:
        await _close_drains((cloud, self_hosted))
        await client.aclose()


async def test_signoz_exports_metadata_without_captured_content() -> None:
    sentinel = "SIGNOZ_CONTENT_SENTINEL"
    requests: list[httpx2.Request] = []
    client = _recording_client(requests)
    drain = create_signoz_otel_drain(
        url="http://signoz-collector:4318/v1/traces", http_client=client
    )
    payload = _payload(
        attributes=[
            {"key": "gen_ai.input.messages", "value": {"stringValue": sentinel}},
            {"key": "gen_ai.output.messages", "value": {"stringValue": sentinel}},
            {"key": "error.message", "value": {"stringValue": sentinel}},
            {"key": "tokedex.capture_text", "value": {"boolValue": True}},
        ]
    )
    span = _span(payload)
    span["events"] = [
        {
            "name": "tokedex.pre-submit",
            "attributes": [
                {"key": "tokedex.event.data_json", "value": {"stringValue": sentinel}},
                {"key": "tokedex.event.stage", "value": {"stringValue": "pre-submit"}},
            ],
        }
    ]
    span["status"] = {"code": 2, "message": sentinel}

    try:
        await drain.export(payload)
        posted = cast("OtelExportPayload", json.loads(requests[0].content))
        posted_text = json.dumps(posted)
        assert sentinel not in posted_text
        assert "tokedex.capture_text" in posted_text
        posted_span = _span_attributes(posted)[0]
        assert posted_span["key"] == "tokedex.capture_text"
        posted_events = cast("list[dict[str, Any]]", _span(posted).get("events"))
        assert posted_events[0]["attributes"][0]["key"] == "tokedex.event.stage"
        assert _span(posted).get("status") == {"code": 2}
        assert sentinel in json.dumps(payload)
    finally:
        await drain.aclose()
        await client.aclose()


def test_signoz_builder_rejects_empty_configuration() -> None:
    with pytest.raises(ValueError, match="requires ingestion_key.*or url"):
        create_signoz_otel_drain()


async def test_environment_discovery_has_fixed_order_and_isolates_secrets() -> None:
    requests: list[httpx2.Request] = []
    client = _recording_client(requests)
    env = {
        "TOKEDEX_OTEL_DRAINS": (
            " NEW_RELIC,honeycomb,datadog,galileo,wandb,langfuse,langsmith,"
            "arize,BrainTrust,braintrust "
        ),
        "TOKEDEX_CONSOLE_OTLP_INGEST_TOKEN": "must-not-leak",
        "BRAINTRUST_API_KEY": "bt_test",
        "BRAINTRUST_PROJECT_NAME": "Gateway project",
        "ARIZE_API_KEY": "arize_test",
        "ARIZE_SPACE_ID": "space_test",
        "ARIZE_PROJECT_NAME": "Gateway project",
        "LANGSMITH_API_KEY": "ls_test",
        "LANGSMITH_PROJECT": "Gateway project",
        "LANGFUSE_PUBLIC_KEY": "pk_test",
        "LANGFUSE_SECRET_KEY": "sk_test",
        "WANDB_API_KEY": "wandb_test",
        "WANDB_ENTITY": "acme",
        "WANDB_PROJECT": "gateway",
        "GALILEO_API_KEY": "galileo_test",
        "GALILEO_PROJECT": "Gateway project",
        "DD_API_KEY": "dd_test",
        "DD_SITE": "datadoghq.eu",
        "HONEYCOMB_API_KEY": "hny_test",
        "HONEYCOMB_DATASET": "gateway",
        "HONEYCOMB_REGION": "eu",
        "NEW_RELIC_LICENSE_KEY": "nr_test",
        "NEW_RELIC_REGION": "eu",
    }
    drains = vendor_otel_drains_from_env(env, http_client=client)
    try:
        assert [drain.name for drain in drains] == [
            "braintrust",
            "arize",
            "langsmith",
            "langfuse",
            "weave",
            "galileo",
            "datadog",
            "honeycomb",
            "new-relic",
        ]
        assert [drain.url for drain in drains] == [
            "https://api.braintrust.dev/otel/v1/traces",
            "https://otlp.arize.com/v1/traces",
            "https://api.smith.langchain.com/otel/v1/traces",
            "https://cloud.langfuse.com/api/public/otel/v1/traces",
            "https://trace.wandb.ai/otel/v1/traces",
            "https://api.galileo.ai/otel/traces",
            "https://otlp.datadoghq.eu/v1/traces",
            "https://api.eu1.honeycomb.io/v1/traces",
            "https://otlp.eu01.nr-data.net/v1/traces",
        ]

        for drain in drains:
            assert "x-tokedex-console-otlp-ingest-token" not in {
                header.lower() for header in drain.headers
            }
            await drain.export(_payload())

        expected_auth = [
            ("authorization", "Bearer bt_test"),
            ("api_key", "arize_test"),
            ("x-api-key", "ls_test"),
            ("authorization", "Basic cGtfdGVzdDpza190ZXN0"),
            ("wandb-api-key", "wandb_test"),
            ("galileo-api-key", "galileo_test"),
            ("dd-api-key", "dd_test"),
            ("x-honeycomb-team", "hny_test"),
            ("api-key", "nr_test"),
        ]
        secrets = {
            "must-not-leak",
            "bt_test",
            "arize_test",
            "ls_test",
            "pk_test",
            "sk_test",
            "wandb_test",
            "galileo_test",
            "dd_test",
            "hny_test",
            "nr_test",
        }
        for index, (request, (header, expected)) in enumerate(
            zip(requests, expected_auth, strict=True)
        ):
            assert request.headers[header] == expected
            assert secrets.isdisjoint(request.content.decode())
            header_text = json.dumps(dict(request.headers))
            for other_index, (_, other_secret) in enumerate(expected_auth):
                if other_index != index and not other_secret.startswith("Basic "):
                    assert other_secret not in header_text
            assert "must-not-leak" not in header_text
    finally:
        await _close_drains(drains)
        await client.aclose()


@pytest.mark.parametrize(
    "env",
    [
        {
            "TOKEDEX_OTEL_DRAINS": "weave",
            "WANDB_API_KEY": "",
            "WEAVE_API_KEY": "lower-priority-key",
            "WANDB_ENTITY": "entity",
            "WANDB_PROJECT": "project",
        },
        {
            "TOKEDEX_OTEL_DRAINS": "arize",
            "ARIZE_API_KEY": "key",
            "TOKEDEX_ARIZE_SPACE_ID": "",
            "ARIZE_SPACE_ID": "lower-priority-space",
        },
        {
            "TOKEDEX_OTEL_DRAINS": "datadog",
            "DD_API_KEY": "",
            "DATADOG_API_KEY": "lower-priority-key",
        },
        {
            "TOKEDEX_OTEL_DRAINS": "newrelic",
            "NEW_RELIC_LICENSE_KEY": "",
            "NEW_RELIC_API_KEY": "lower-priority-key",
        },
    ],
)
def test_empty_higher_precedence_values_suppress_lower_fallbacks(
    env: dict[str, str],
) -> None:
    assert vendor_otel_drains_from_env(env) == ()


async def test_vendor_drain_lifecycle_respects_http_client_ownership(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owned_client = httpx2.AsyncClient()
    injected_client = httpx2.AsyncClient()
    monkeypatch.setattr(observability_http.httpx2, "AsyncClient", lambda: owned_client)
    owned = create_datadog_otel_drain(api_key="owned-key")

    await owned.aclose()
    await owned.aclose()

    assert owned.closed
    assert owned_client.is_closed
    with pytest.raises(RuntimeError, match="closed"):
        await owned.export(_payload())

    injected = create_honeycomb_otel_drain(
        api_key="injected-key",
        http_client=injected_client,
    )
    try:
        await injected.aclose()
        await injected.aclose()

        assert injected.closed
        assert not injected_client.is_closed
    finally:
        await injected_client.aclose()


def _recording_client(requests: list[httpx2.Request]) -> httpx2.AsyncClient:
    def dispatch(request: httpx2.Request) -> httpx2.Response:
        requests.append(request)
        return httpx2.Response(200, json={})

    return httpx2.AsyncClient(transport=httpx2.MockTransport(dispatch))


def _payload(
    *,
    attributes: list[dict[str, Any]] | None = None,
) -> OtelExportPayload:
    return {
        "resourceSpans": [
            {
                "resource": {"attributes": []},
                "scopeSpans": [
                    {
                        "scope": {"name": "test", "version": "1"},
                        "spans": [
                            {
                                "attributes": list(attributes or []),
                            }
                        ],
                    }
                ],
            }
        ]
    }


def _span_attributes(payload: OtelExportPayload) -> list[dict[str, Any]]:
    return cast("list[dict[str, Any]]", _span(payload)["attributes"])


def _span(payload: OtelExportPayload) -> dict[str, Any]:
    resource_spans = cast("list[dict[str, Any]]", payload["resourceSpans"])
    scope_spans = cast("list[dict[str, Any]]", resource_spans[0]["scopeSpans"])
    spans = cast("list[dict[str, Any]]", scope_spans[0]["spans"])
    return spans[0]


async def _close_drains(drains: list[OtelHttpDrain] | tuple[OtelHttpDrain, ...]) -> None:
    for drain in drains:
        await drain.aclose()
