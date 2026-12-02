"""Supplied authority reuse must preserve validation and Router isolation."""

from __future__ import annotations

import copy
from typing import Any
from unittest.mock import patch
from uuid import uuid4

import pytest

from tokedex.catalogue import assert_seal, content_digest, load_runtime
from tokedex.sdk import AsyncRouter, RouterCustomModel


def authority() -> dict[str, Any]:
    value = load_runtime()["compiled"]
    value["deploymentGroups"][0]["publicModelId"] = "fixture-cache-" + uuid4().hex
    value["contentDigest"] = content_digest(
        value["schemaVersion"] + "/content",
        {key: child for key, child in value.items() if key != "contentDigest"},
    )
    return value


async def test_repeated_authority_validation_keeps_router_configuration_independent() -> None:
    supplied = authority()
    with patch("tokedex.engine.runtime.assert_seal", wraps=assert_seal) as validate:
        async with (
            AsyncRouter(
                authority=supplied,
                credentials={},
                custom_models=[RouterCustomModel("fixture-alpha", "http://127.0.0.1:9")],
            ) as first,
            AsyncRouter(
                authority=copy.deepcopy(supplied),
                credentials={},
                custom_models=[RouterCustomModel("fixture-beta", "http://127.0.0.1:9")],
            ) as second,
        ):
            assert "fixture-alpha" in {row.id for row in await first.models.list()}
            assert "fixture-alpha" not in {row.id for row in await second.models.list()}
            assert "fixture-beta" in {row.id for row in await second.models.list()}
            assert "fixture-beta" not in {row.id for row in await first.models.list()}
        assert validate.call_count == 1, "identical authority is fully validated only once"


async def test_warm_authority_cannot_hide_changed_content_or_execution_facts() -> None:
    supplied = authority()
    async with AsyncRouter(authority=supplied, credentials={}):
        pass

    invalid = copy.deepcopy(supplied)
    invalid["deployments"][0]["providerApiOrigin"] = "https://unreviewed.invalid"
    with pytest.raises(ValueError, match="content digest"):
        async with AsyncRouter(authority=invalid, credentials={}):
            pass

    invalid["contentDigest"] = content_digest(
        invalid["schemaVersion"] + "/content",
        {key: child for key, child in invalid.items() if key != "contentDigest"},
    )
    with pytest.raises(ValueError, match="reviewed provider execution facts"):
        async with AsyncRouter(authority=invalid, credentials={}):
            pass

    # Neither the caller's changed object nor a failed validation poisons the hit.
    async with AsyncRouter(authority=supplied, credentials={}) as restored:
        assert "fixture-alpha" not in {row.id for row in await restored.models.list()}


async def test_operator_can_narrow_batch_transport_but_cannot_redirect_jobs() -> None:
    supplied = authority()
    deployment = next(d for d in supplied["deployments"] if d.get("nativeBatchTransport"))
    transport = deployment["nativeBatchTransport"]
    transport["operations"] = transport["operations"][:1]

    def reseal() -> None:
        supplied["contentDigest"] = content_digest(
            supplied["schemaVersion"] + "/content",
            {key: value for key, value in supplied.items() if key != "contentDigest"},
        )

    reseal()
    async with AsyncRouter(authority=supplied, credentials={}):
        pass
    transport["basePath"] = "/fixture-other-api"
    reseal()
    with pytest.raises(ValueError, match="reviewed Batch transport"):
        async with AsyncRouter(authority=supplied, credentials={}):
            pass


def _batch_available(
    canonical: str,
    driver: str,
    policy: str | dict[str, str],
    origin: str,
    regional: str | None = None,
) -> bool:
    from unittest.mock import Mock

    from tokedex.engine.native_batch import EmbeddedBatches
    from tokedex.engine.runtime import CompiledEngine

    operation = {"nativeOperationId": "openai.chat-completions.create"}
    deployment = {
        "providerApiOrigin": canonical,
        "enabled": True,
        "upstreamModelId": "fixture",
        "operation": operation,
        "nativeBatch": {"status": "supported"},
        "nativeBatchTransport": {
            "driverId": driver,
            "operations": [operation],
            "originPolicy": policy,
        },
    }
    engine = Mock(spec=CompiledEngine)
    engine.authority = {"tenantId": "fixture"}
    engine.deployment_ready.return_value = True

    engine.deployment_origin.return_value = (origin, {}, [])
    batches = EmbeddedBatches(engine, None, "fixture", fireworks="fixture-account", xiaomi=regional)
    capability = batches.capability(deployment)
    assert capability is not None
    return capability["available"]


def test_regional_batch_origin_preserves_its_literal_authority() -> None:
    canonical = "https://realtime.fixture.invalid"
    regional = "https://jobs-cn-1.batch.fixture.invalid"

    def available(origin: str, batch_origin: str | None) -> bool:
        return _batch_available(
            canonical,
            "xiaomi-files",
            {"regionalHostTemplate": "jobs-{region}.batch.fixture.invalid"},
            origin,
            batch_origin,
        )

    assert available(canonical, regional)
    assert not available("https://elsewhere.fixture.invalid", regional)
    for invalid in (
        None,
        regional + ":443",
        regional + "/",
        regional + ".foreign.invalid",
        regional + "\n",
        regional.replace("cn-1", ""),
        regional.replace("cn-1", "a.b"),
        regional.replace("cn-1", "CN"),
        regional.replace("https://", "https://user@"),
    ):
        assert not available(canonical, invalid)


def test_management_batch_origin_uses_the_reviewed_realtime_path() -> None:
    canonical = "https://reviewed.fixture.invalid/tenant/live"
    host = "https://tenant.fixture.invalid"

    def available(origin: str) -> bool:
        return _batch_available(canonical, "fireworks-datasets", "fireworks-management", origin)

    assert available(host)
    assert available(host + "/tenant/live")
    assert not available(host + "/elsewhere")
    assert not available(host + "/inference")
