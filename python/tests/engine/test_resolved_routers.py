"""The sealed SDK projection is installed authority, never caller routing input."""

from __future__ import annotations

import copy
import json
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import httpx2
import pytest
from tests.engine.support import ManagedEngine

import tokedex.catalogue as catalogue
from tokedex.catalogue import content_digest
from tokedex.catalogue.resolved_routers import RESOLVED_ROUTERS_ASSET
from tokedex.core.ir import output_text
from tokedex.engine import GatewayError
from tokedex.engine.runtime import CallOptions

Json = dict[str, Any]


def seal(document: Json) -> None:
    domain = document["schemaVersion"]
    document["revision"] = content_digest(domain + "/revision", document["revisionInputs"])
    document["contentDigest"] = content_digest(
        domain + "/content",
        {key: value for key, value in document.items() if key != "contentDigest"},
    )


def write(path: Path, document: Json) -> None:
    path.write_text(json.dumps(document), encoding="utf-8")


def bind(root: Path, facts: Json, sidecar: Json) -> None:
    seal(sidecar)
    facts["revisionInputs"].update(
        resolvedRoutersDigest=sidecar["contentDigest"],
        catalogueRevision=sidecar["revisionInputs"]["catalogueRevision"],
    )
    seal(facts)
    write(root / "provider-facts.v1.json", facts)
    write(root / RESOLVED_ROUTERS_ASSET, sidecar)


@pytest.fixture
def installation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Iterator[tuple[Path, Json, Json]]:
    source = catalogue.runtime_assets()
    runtime: Json = json.loads(source.joinpath("runtime.v1.json").read_bytes())
    facts: Json = json.loads(source.joinpath("provider-facts.v1.json").read_bytes())
    compiled = catalogue.read_runtime(runtime)["compiled"]
    published = source.joinpath(RESOLVED_ROUTERS_ASSET)
    if published.is_file():
        sidecar: Json = json.loads(published.read_bytes())
    else:
        # The fenced legacy checkout can exercise the loader without publishing
        # anything. Its reviewed inline rows are the TypeScript compatibility oracle.
        seed = content_digest("fixture", "router-projection")
        sidecar = {
            "schemaVersion": "resolved-router-sidecar.v1",
            "revisionInputs": {
                "catalogueRevision": seed,
                "configurationRevision": compiled["revision"],
                "configurationContentDigest": compiled["contentDigest"],
                "modelMetadataContentDigest": runtime["modelMetadata"]["contentDigest"],
                "selectionFactsDigest": seed,
                "routerStrategyRegistryDigest": seed,
                "resolverVersion": "catalogue-own-groups.v1",
            },
            "routers": [
                {
                    "id": row["modelGroupId"],
                    "publicModelId": row["publicModelId"],
                    "routerDefinitionVersion": seed,
                    "state": "resolved",
                    "row": row,
                }
                for row in compiled["modelGroups"]
            ],
        }
    bind(tmp_path, facts, sidecar)
    write(tmp_path / "runtime.v1.json", runtime)
    (tmp_path / "canonical-ir.v1.json").write_bytes(
        source.joinpath("canonical-ir.v1.json").read_bytes()
    )
    monkeypatch.setattr(catalogue, "runtime_assets", lambda: tmp_path)
    for name in ("_installed_runtime", "_installed_facts"):
        getattr(catalogue, name).cache_clear()
    try:
        yield tmp_path, facts, sidecar
    finally:
        for name in ("_installed_runtime", "_installed_facts"):
            getattr(catalogue, name).cache_clear()


def options(_name: str) -> str:
    return "fixture-key"


def sent_model(request: httpx2.Request) -> str:
    """Gemini names the model in the path; the other native APIs name it in the body."""
    path = request.url.path
    if path.endswith(":generateContent"):
        return path.rsplit("/models/", 1)[1].removesuffix(":generateContent")
    return json.loads(request.content)["model"]


def upstream(request: httpx2.Request) -> httpx2.Response:
    body = json.loads(request.content)
    if request.url.path.endswith("/responses"):
        return httpx2.Response(
            200,
            json={
                "id": "provider-response",
                "model": body["model"],
                "status": "completed",
                "output": [
                    {
                        "type": "message",
                        "id": "provider-message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": "mock-routed"}],
                    }
                ],
            },
        )
    if request.url.path.endswith("/messages"):
        return httpx2.Response(
            200,
            json={
                "id": "provider-response",
                "model": body["model"],
                "role": "assistant",
                "type": "message",
                "stop_reason": "end_turn",
                "content": [{"type": "text", "text": "mock-routed"}],
                "usage": {"input_tokens": 1, "output_tokens": 1},
            },
        )
    if request.url.path.endswith(":generateContent"):
        return httpx2.Response(
            200,
            json={
                "candidates": [
                    {
                        "content": {"role": "model", "parts": [{"text": "mock-routed"}]},
                        "finishReason": "STOP",
                    }
                ],
                "usageMetadata": {"promptTokenCount": 1, "candidatesTokenCount": 1},
            },
        )
    assert request.url.path.endswith("/chat/completions")
    return httpx2.Response(
        200,
        json={
            "id": "provider-response",
            "model": body["model"],
            "choices": [
                {
                    "message": {"role": "assistant", "content": "mock-routed"},
                    "finish_reason": "stop",
                }
            ],
        },
    )


async def test_installed_routers_keep_canonical_members_rankings_and_native_dispatch(
    installation: tuple[Path, Json, Json],
) -> None:
    _, _, sidecar = installation
    sent: list[httpx2.Request] = []

    def transport(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return upstream(request)

    metric_fields = {
        "cost-per-task": ("costPerTask", "usd"),
        "time-per-task": ("timePerTask", "seconds"),
        "intelligence": ("intelligenceIndex", "value"),
    }
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(transport)) as client:
        async with ManagedEngine(credentials=options, http_client=client) as engine:
            records = sidecar["routers"]
            aliases = [item["publicModelId"] for item in records]
            assert len(aliases) == len(set(aliases))
            assert [model for model in engine.models() if model.startswith("aa/")] == aliases
            compiled = catalogue.load_runtime()["compiled"]
            assert engine.authority == compiled  # No combining or resealing the provider plan.
            deployments = {row["deploymentId"]: row for row in compiled["deployments"]}
            variants = {
                (model["modelId"], variant["variantId"]): variant
                for model in engine.metadata["models"]
                for variant in model["variants"]
            }
            seen: set[str] = set()
            # Routers that rank each member at one pinned variant; per-effort ones are
            # covered by the shared effort-ranking vectors.
            pinned = [
                record
                for record in records
                if all("rankingVariantId" in member for member in record["row"]["models"])
            ]
            for record in pinned:
                row = record["row"]
                [key] = row["modelGroupStrategy"]["facts"]
                seen.add(key)
                field, observation = metric_fields[key]
                scores = {
                    member["modelId"]: float(
                        variants[member["modelId"], member["rankingVariantId"]][field][observation]
                    )
                    for member in row["models"]
                }
                last_deployments: set[str] = set()
                for binding in row["clientDialects"]:
                    dialect = binding["clientDialectId"]
                    expected = sorted(
                        binding["candidates"],
                        key=lambda item: scores[item["modelId"]],
                        reverse=key == "intelligence",
                    )
                    groups, group = engine._plan(record["publicModelId"], (dialect,))  # pyright: ignore[reportPrivateUsage]
                    assert group == row
                    ranked = engine._rank(groups, group)  # pyright: ignore[reportPrivateUsage]
                    assert [entry["groupId"] for entry in ranked] == [
                        entry["groupId"] for entry in expected
                    ]
                    if dialect == "openai.responses":
                        last_deployments.update(ranked[0]["deploymentIds"])
                response = await engine.create(
                    {"model": record["publicModelId"], "input": "route fixture", "store": False},
                    CallOptions(),
                )
                assert output_text(response) == "mock-routed"
                assert sent_model(sent[-1]) in {
                    deployments[identifier]["upstreamModelId"] for identifier in last_deployments
                }
            assert seen == metric_fields.keys()
            assert len(sent) == len(pinned)


@pytest.mark.parametrize(
    "failure",
    [
        "missing",
        "unbound",
        "partial",
        "resealed",
        "stale",
        "variant",
        "missing-variant",
        "candidate",
        "strategy",
    ],
)
def test_default_engine_refuses_untrusted_router_authority(
    installation: tuple[Path, Json, Json],
    failure: str,
) -> None:
    root, facts, sidecar = installation
    path = root / RESOLVED_ROUTERS_ASSET
    row = sidecar["routers"][0]["row"]
    if failure == "missing":
        path.unlink()
        expected = "sidecar is missing"
    elif failure in {"unbound", "partial"}:
        del facts["revisionInputs"]["resolvedRoutersDigest"]
        if failure == "unbound":
            del facts["revisionInputs"]["catalogueRevision"]
        seal(facts)
        write(root / "provider-facts.v1.json", facts)
        expected = "provider facts binding"
    elif failure == "resealed":
        row["discovery"]["listed"] = False
        seal(sidecar)
        write(path, sidecar)
        expected = "differs from provider facts binding"
    elif failure == "stale":
        sidecar["revisionInputs"]["configurationRevision"] = content_digest("fixture", "stale")
        bind(root, facts, sidecar)
        expected = "binds a different catalogue or runtime"
    else:
        if failure == "variant":
            row["models"][0]["rankingVariantId"] = "uninstalled-variant"
        elif failure == "missing-variant":
            pinned = next(
                record["row"]
                for record in sidecar["routers"]
                if "rankingVariantId" in record["row"]["models"][0]
            )
            pinned["models"][0]["rankingVariantId"] = "fixture-unknown-variant"
        elif failure == "candidate":
            row["clientDialects"][0]["candidates"].reverse()
        else:
            row["modelGroupStrategy"]["strategy"]["pipeline"].clear()
        bind(root, facts, sidecar)
        expected = "invalid installed resolved router projection"
    with pytest.raises(ValueError, match=expected):
        ManagedEngine(credentials={})


async def test_explicit_model_group_pins_the_installed_sibling_registry(
    installation: tuple[Path, Json, Json],
) -> None:
    _, _, sidecar = installation
    runtime = catalogue.load_runtime()
    authority = runtime["compiled"]
    row = copy.deepcopy(sidecar["routers"][0]["row"])
    tree: Json = {
        "language": "strategy-tree.v1",
        "strategy": {"pipeline": []},
        "facts": {},
        "maximumNativeAttempts": 1,
        "fallbackEligibleFailureClasses": [],
    }
    digest = content_digest("strategy-tree.v1", tree)
    strategy: Json = {
        **tree,
        "modelGroupStrategyId": "fixture-ordered",
        "modelGroupStrategyVersion": digest,
        "strategyDigest": digest,
    }
    row.update(
        publicModelId="fixture/operator",
        modelGroupId="fixture-operator",
        strategySource="operator",
        modelGroupStrategy=strategy,
        maxRequestNativeAttempts=1,
        fallbackEligibleFailureClasses=[],
    )
    authority["modelGroups"] = [row]
    authority["modelGroupStrategies"] = [strategy]
    inputs = authority["revisionInputs"]
    pin = "modelGroupStrategyRegistryDigest"
    inputs[pin] = runtime["registries"]["modelGroupStrategy"]["contentDigest"]
    seal(authority)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials=options, http_client=client, authority=authority
        ) as engine:
            assert "fixture/operator" in engine.models()
            assert not any(model.startswith("aa/") for model in engine.models())
            response = await engine.create(
                {"model": "fixture/operator", "input": "route fixture", "store": False},
                CallOptions(),
            )
            assert output_text(response) == "mock-routed"

        for row_to_rename in (row, authority["deploymentGroups"][0]):
            original = row_to_rename["publicModelId"]
            row_to_rename["publicModelId"] = "aa/explicit-probe"
            seal(authority)
            with pytest.raises(ValueError, match="reserved router address"):
                ManagedEngine(credentials=options, http_client=client, authority=authority)
            row_to_rename["publicModelId"] = original

        inputs[pin] = sidecar["revisionInputs"]["routerStrategyRegistryDigest"]
        seal(authority)
        with pytest.raises(ValueError, match="installed ModelGroup strategy registry"):
            ManagedEngine(credentials=options, http_client=client, authority=authority)
        del inputs[pin]
        seal(authority)
        with pytest.raises(ValueError, match="installed ModelGroup strategy registry"):
            ManagedEngine(credentials=options, http_client=client, authority=authority)


async def test_unavailable_and_caller_supplied_rows_never_restore_installed_routes(
    installation: tuple[Path, Json, Json],
) -> None:
    root, facts, sidecar = installation
    first = sidecar["routers"][0]
    row = first.pop("row")
    first.update(state="unavailable", code="no-candidates")
    bind(root, facts, sidecar)
    address = first["publicModelId"]
    runtime = catalogue.load_runtime()
    authority = runtime["compiled"]
    authority["modelGroups"] = [copy.deepcopy(row)]
    authority["revisionInputs"]["modelGroupStrategyRegistryDigest"] = runtime["registries"][
        "modelGroupStrategy"
    ]["contentDigest"]
    seal(authority)

    def unexpected(_request: httpx2.Request) -> httpx2.Response:
        raise AssertionError("unavailable router must not send a request")

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(unexpected)) as client:
        async with ManagedEngine(credentials=options, http_client=client) as default:
            assert address not in default.models()
            with pytest.raises(GatewayError, match="not served"):
                await default.create({"model": address, "input": "hi"}, CallOptions())
        with pytest.raises(ValueError, match="reserved router address"):
            ManagedEngine(credentials=options, http_client=client, authority=authority)
