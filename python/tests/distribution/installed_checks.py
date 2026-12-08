"""Checks run by a fresh environment's interpreter against an installed tokedex.

``test_installed_distribution.py`` installs the wheel or source distribution into
a new virtual environment and runs this file there with ``python -I``, so it sees
only the installed package, never the checkout. ``--sdk`` adds the checks that
need the ``telemetry`` extra.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from importlib.metadata import version
from importlib.resources import files
from pathlib import Path

import tokedex
import tokedex.catalogue as catalogue
import tokedex.conformance as conformance
import tokedex.telemetry as telemetry
from tokedex.catalogue.resolved_routers import RESOLVED_ROUTERS_ASSET


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--sdk", action="store_true")
    args = parser.parse_args()

    assert Path(tokedex.__file__).resolve().is_relative_to(Path(sys.prefix).resolve())
    assert tokedex.__version__ == version("tokedex")
    assets = files("tokedex.catalogue").joinpath("_assets")
    for name in (
        "runtime.v1.json",
        "provider-facts.v1.json",
        "canonical-ir.v1.json",
    ):
        assert assets.joinpath(name).is_file()
    assert catalogue.runtime_assets() == assets
    assert catalogue.load_runtime()["schemaVersion"] == "compiled-catalogue-runtime.v1"
    facts = catalogue.load_provider_facts()
    assert facts["schemaVersion"] == "sdk-provider-facts.v1"
    assert assets.joinpath(RESOLVED_ROUTERS_ASSET).is_file() == (
        "resolvedRoutersDigest" in facts["revisionInputs"]
    )
    vectors = files("tokedex.conformance").joinpath("_vectors")
    assert vectors.joinpath("index.json").is_file()
    assert conformance.load_all_suites()
    assert conformance.load_observability_console_otlp().cases
    assert conformance.load_observability_otlp_behavior().cases
    assert conformance.load_run_behavior().cases
    for name in conformance.__all__:
        getattr(conformance, name)
    for name in telemetry.__all__:
        getattr(telemetry, name)
    _smoke_sync_router()
    asyncio.run(_smoke_async_router())
    sidecar = assets.joinpath(RESOLVED_ROUTERS_ASSET)
    if sidecar.is_file():
        resolved = json.loads(sidecar.read_bytes())
        assert resolved["contentDigest"] == facts["revisionInputs"]["resolvedRoutersDigest"]
        records = resolved["routers"]
        assert records
        asyncio.run(
            _smoke_router_discovery(
                [
                    record["publicModelId"]
                    for record in records
                    if record["state"] == "resolved" and record["row"]["discovery"]["listed"]
                ]
            )
        )
    asyncio.run(_smoke_core_and_telemetry())
    asyncio.run(_smoke_provider_timeout())
    if args.sdk:
        asyncio.run(_smoke_sdk())


async def _smoke_router_discovery(expected: list[str]) -> None:
    import httpx2

    from tokedex import AsyncRouter

    def no_egress(_request: httpx2.Request) -> httpx2.Response:
        raise AssertionError("local SDK discovery must not send a request")

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(no_egress)) as client:
        async with AsyncRouter(
            credentials=lambda name: None if name.endswith("_WORKLOAD_IDENTITY") else "fixture-key",
            http_client=client,
        ) as router:
            models = await router.models.list()
        actual = list(dict.fromkeys(row.id for row in models if row.id.startswith("aa/")))
        assert actual == expected


async def _smoke_sdk() -> None:
    from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
        InMemorySpanExporter,
    )

    recorder = telemetry.create_managed_open_telemetry_recorder(
        exporter=InMemorySpanExporter(),
        span_processor="simple",
    )
    await recorder.force_flush()
    await recorder.shutdown()
    assert recorder.closed


async def _smoke_provider_timeout() -> None:
    import httpx2

    from tokedex.core import CancelToken, ChatRequest, NetworkError, RequestContext, UserMessage
    from tokedex.providers.openai_compatible import openai_compatible

    requests: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        requests.append(request)
        raise httpx2.ReadTimeout("private upstream diagnostics", request=request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = openai_compatible(base_url="https://package.invalid", http_client=client)
        try:
            await provider.chat(
                ChatRequest(model="package-fixture", messages=[UserMessage(content="hello")]),
                RequestContext(cancel=CancelToken()),
            )
        except NetworkError as error:
            assert error.data.kind == "Network" and error.data.subkind == "Timeout"
            assert "private upstream diagnostics" not in str(error)
        else:
            raise AssertionError("provider timeout must raise Network.Timeout")
    assert len(requests) == 1 and requests[0].url.path == "/v1/chat/completions"


def _smoke_sync_router() -> None:
    import httpx2

    from tokedex import Router
    from tokedex.sdk import RouterCustomModel

    def upstream(request: httpx2.Request) -> httpx2.Response:
        assert request.url.path == "/v1/chat/completions"
        return httpx2.Response(
            200,
            json={
                "id": "package-fixture",
                "choices": [
                    {
                        "message": {"role": "assistant", "content": "packaged-sync-ok"},
                        "finish_reason": "stop",
                    }
                ],
            },
        )

    with httpx2.Client(transport=httpx2.MockTransport(upstream)) as client:
        with Router(
            credentials={},
            http_client=client,
            custom_models=[RouterCustomModel("package-fixture", "http://127.0.0.1:9")],
        ) as router:
            response = router.chat.completions.create(
                model="package-fixture", messages=[{"role": "user", "content": "hello"}]
            )
            assert response.choices[0].message.content == "packaged-sync-ok"
        assert not client.is_closed


async def _smoke_async_router() -> None:
    import httpx2

    from tokedex.sdk import AsyncRouter, RouterCustomModel

    def upstream(request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(
            200,
            json={
                "id": "package-fixture",
                "choices": [
                    {
                        "message": {"role": "assistant", "content": "packaged-ok"},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with AsyncRouter(
            credentials={},
            http_client=client,
            custom_models=[RouterCustomModel("package-fixture", "http://127.0.0.1:9")],
        ) as router:
            assert {entry.id for entry in await router.models.list()} == {"package-fixture"}
            response = await router.chat.completions.create(
                model="package-fixture", messages=[{"role": "user", "content": "hello"}]
            )
            assert response.choices[0].message.content == "packaged-ok"
        assert not client.is_closed


async def _smoke_core_and_telemetry() -> None:
    import json

    import httpx2

    from tokedex import AsyncRouter
    from tokedex.core import Route, chat, create_router, respond
    from tokedex.core.ir import output_text
    from tokedex.providers.openai import openai
    from tokedex.sdk.batch import (
        BatchItem,
    )
    from tokedex.telemetry import TokedexTelemetryOptions, flush_telemetry, tokedex_telemetry

    batches: list[dict[str, object]] = []
    paths: list[str] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        paths.append(request.url.path)
        if request.url.path == "/events":
            batches.append(json.loads(request.content))
            return httpx2.Response(202)
        if request.url.path == "/v1/batches":
            assert json.loads(request.content)["items"][0]["customId"] == "package-item"
            return httpx2.Response(
                201, json={"id": "package-batch", "native": {"status": "queued"}}
            )
        if request.url.path == "/v1/responses":
            return httpx2.Response(
                200,
                json={
                    "id": "package-canonical",
                    "model": "package-fixture",
                    "status": "completed",
                    "output": [
                        {
                            "type": "message",
                            "id": "package-message",
                            "role": "assistant",
                            "status": "completed",
                            "content": [
                                {
                                    "type": "output_text",
                                    "text": "private-answer",
                                    "annotations": [],
                                }
                            ],
                        }
                    ],
                },
            )
        assert request.url.path == "/v1/chat/completions"
        return httpx2.Response(
            200,
            json={
                "id": "package-chat",
                "choices": [
                    {
                        "message": {"role": "assistant", "content": "private-answer"},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"prompt_tokens": 1, "completion_tokens": 2, "total_tokens": 3},
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = openai(api_key="obvious-package-key", http_client=client)
        recorded = tokedex_telemetry(
            TokedexTelemetryOptions(
                collector_token="obvious-telemetry-key",
                endpoint="https://package.invalid/events",
                http_client=client,
            )
        )
        router = create_router(
            routes=[Route(provider=provider, model="package-fixture")],
            sinks=[recorded.sink],
        )
        canonical = await respond(router, {"model": "caller-fixture", "input": "private-prompt"})
        assert output_text(canonical.responses[0]) == "private-answer"
        assert (await chat(router, "private-prompt")).text == "private-answer"
        await flush_telemetry(recorded)
        assert paths == ["/v1/responses", "/v1/chat/completions", "/events"]
        assert len(batches) == 1
        serialized = json.dumps(batches)
        assert "request_start" in serialized and "response" in serialized
        assert "private-prompt" not in serialized and "private-answer" not in serialized
        batches_client = AsyncRouter(
            base_url="https://package.invalid", api_key="obvious-router-key", http_client=client
        )
        job = await batches_client.batches.create(
            model="public",
            operation="responses",
            items=[BatchItem(custom_id="package-item", body={"input": "hello"})],
        )
        assert job.id == "package-batch" and job.native["status"] == "queued"


if __name__ == "__main__":
    main()
