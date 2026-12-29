"""Messages counting shares gateway admission and reports native versus estimated totals."""

from __future__ import annotations

import copy
import json
from typing import Any

import httpx2
import pytest
from tests.engine.support import omit_installed_router_rows

from tokedex import AsyncRouter, Router
from tokedex.catalogue import load_runtime
from tokedex.codecs.public import messages_request
from tokedex.core.errors import ProviderError
from tokedex.core.ir import FidelityDecision, FidelityError, request_dict
from tokedex.engine.token_count import estimate_input_tokens


def authority(monkeypatch: pytest.MonkeyPatch, dialect: str) -> str:
    runtime = load_runtime()
    compiled = runtime["compiled"]
    deployments = {row["deploymentId"]: row for row in compiled["deployments"]}
    group = next(
        row
        for row in compiled["deploymentGroups"]
        if row["enabled"]
        and row["clientDialectId"] == "anthropic.messages"
        and [wire["providerDialectId"] for wire in row["operations"]] == [dialect]
        and any(deployments[key].get("nativeTransport") is None for key in row["deploymentIds"])
        # Anthropic's own Group: another host's Group may state a default
        # effort its host lacks, which the native body then carries.
        and (
            dialect != "anthropic.messages"
            or all(deployments[key]["providerId"] == "anthropic" for key in row["deploymentIds"])
        )
    )
    deployment = next(
        deployments[key]
        for key in group["deploymentIds"]
        if deployments[key].get("nativeTransport") is None
    )
    deployment["wireModelId"] = "tenant/fixture-counter"
    group.update(publicModelId="fixture-count", deploymentIds=[deployment["deploymentId"]])
    compiled.update(deploymentGroups=[group], deployments=[deployment], modelGroups=[])
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)
    return deployment["wireModelId"]


@pytest.mark.parametrize("dialect", ["anthropic.messages", "google.generate-content"])
async def test_native_count_sends_counter_body_without_generation_fields(
    monkeypatch: pytest.MonkeyPatch,
    dialect: str,
) -> None:
    model = authority(monkeypatch, dialect)
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(200, json={"input_tokens": 17, "totalTokens": 17})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as http:
        async with AsyncRouter(
            credentials=lambda name: None if name.endswith("_WORKLOAD_IDENTITY") else "fixture-key",
            http_client=http,
        ) as router:
            count = await router.messages.count_tokens(
                model="fixture-count",
                messages=[{"role": "user", "content": "hello"}],
                max_tokens=32,
                temperature=0.3,
            )
            assert count.input_tokens == 17 and count.estimated is False
            assert count.fidelity is not None and count.fidelity.degradations == []
    assert len(sent) == 1
    body = json.loads(sent[0].content)
    if dialect == "anthropic.messages":
        assert sent[0].url.path.endswith("/messages/count_tokens")
        assert body == {"model": model, "messages": [{"role": "user", "content": "hello"}]}
    else:
        assert sent[0].url.raw_path.endswith(b"/tenant%2Ffixture-counter:countTokens")
        assert body["generateContentRequest"]["model"] == "models/" + model
        assert body["generateContentRequest"]["contents"][0]["parts"] == [{"text": "hello"}]


@pytest.mark.parametrize("status", [200, 429, 500, 503])
async def test_unavailable_counter_falls_back_without_second_provider_call(
    monkeypatch: pytest.MonkeyPatch,
    status: int,
) -> None:
    authority(monkeypatch, "anthropic.messages")
    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(status, json={"input_tokens": -1})

    body: dict[str, Any] = {
        "model": "fixture-count",
        "messages": [{"role": "user", "content": "hello"}],
    }
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as http:
        async with AsyncRouter(
            credentials=lambda name: None if name.endswith("_WORKLOAD_IDENTITY") else "fixture-key",
            http_client=http,
        ) as router:
            result = await router.messages.count_tokens(**body)
    assert result.estimated is True
    assert result.input_tokens == estimate_input_tokens(request_dict(messages_request(body)))
    assert len(sent) == 1


async def test_counter_authentication_failure_is_not_estimated(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    authority(monkeypatch, "anthropic.messages")
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(
            lambda _: httpx2.Response(401, json={"error": {"message": "fixture denial"}})
        )
    ) as http:
        async with AsyncRouter(
            credentials=lambda name: None if name.endswith("_WORKLOAD_IDENTITY") else "fixture-key",
            http_client=http,
        ) as router:
            with pytest.raises(ProviderError):
                await router.messages.count_tokens(
                    model="fixture-count", messages=[{"role": "user", "content": "hello"}]
                )


def test_sync_count_reports_estimate_without_provider_traffic(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    authority(monkeypatch, "openai.chat-completions")

    def unexpected(request: httpx2.Request) -> httpx2.Response:
        raise AssertionError("an estimated count must not dispatch")

    with httpx2.Client(transport=httpx2.MockTransport(unexpected)) as http:
        with Router(
            credentials=lambda name: None if name.endswith("_WORKLOAD_IDENTITY") else "fixture-key",
            http_client=http,
        ) as router:
            result = router.messages.count_tokens(
                model="fixture-count", messages=[{"role": "user", "content": "hello"}]
            )
            assert result.estimated and result.input_tokens > 0
            explicit = router.messages.count_tokens(
                model="fixture-count",
                messages=[{"role": "user", "content": "hello"}],
                fidelity="best_effort",
            )
            assert explicit.estimated and explicit.fidelity is not None
            assert not explicit.fidelity.degradations


async def test_counter_refuses_generation_only_fallback_before_dispatch(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    authority(monkeypatch, "anthropic.messages")
    async with AsyncRouter(
        credentials=lambda name: None if name.endswith("_WORKLOAD_IDENTITY") else "fixture-key"
    ) as router:
        with pytest.raises(FidelityError, match="generation-only"):
            await router.messages.count_tokens(
                model="fixture-count",
                messages=[{"role": "user", "content": "hello"}],
                fallbacks="default",
            )


def test_estimator_counts_utf16_and_ignores_replay_state() -> None:
    assert estimate_input_tokens({"input": "😀abc"}) == 2
    assert estimate_input_tokens({"input": [{"type": "base64", "data": "fixture"}]}) == 1600
    assert (
        estimate_input_tokens({"input": {"signature": "ignored", "encrypted_content": "ignored"}})
        == 0
    )


def test_context_fit_stably_partitions_text_at_the_canonical_budget_boundary() -> None:
    from tokedex.engine.token_count import prefer_context_fits

    request = {
        "instructions": "abc",
        "input": "😀",
        "tools": [{"type": "function", "name": "fixture", "parameters": {"😀": "a"}}],
        "maxOutputTokens": 8,
    }
    # 3 + 2 text units, then 4+8+4+7+10+2+1 units for the function tool.
    assert estimate_input_tokens(request) == 11
    members = [
        {"id": index, "limits": {"contextWindowTokens": window}}
        for index, window in enumerate([18, 19, 18, 24])
    ]
    prefer_context_fits(request, members, lambda _: True)
    assert [member["id"] for member in members] == [1, 3]


@pytest.mark.parametrize("unavailable", [False, True])
async def test_count_reports_the_same_refused_budget_pair_as_generation(unavailable: bool) -> None:
    compiled = load_runtime()["compiled"]
    # Other hosts of the model may accept the pair, so the calls are pinned to one that refuses it.
    paired = {
        d["deploymentId"]: d["providerId"]
        for d in compiled["deployments"]
        if d.get("native", {}).get("messagesWire", {}).get("budgetWithEffort") == "refused"
    }
    model, provider = next(
        (row["publicModelId"], paired[deployment_id])
        for row in compiled["deploymentGroups"]
        if row["enabled"] and row["clientDialectId"] == "anthropic.messages"
        for deployment_id in row["deploymentIds"]
        if deployment_id in paired
    )
    calls: list[dict[str, Any]] = []
    decisions: list[FidelityDecision] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        body = json.loads(request.content)
        calls.append(body)
        if request.url.path.endswith("/count_tokens"):
            return httpx2.Response(503 if unavailable else 200, json={"input_tokens": 17})
        return httpx2.Response(
            200,
            json={
                "id": "msg_fixture",
                "type": "message",
                "role": "assistant",
                "model": body["model"],
                "content": [{"type": "text", "text": "ready"}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 17, "output_tokens": 1},
            },
        )

    request: dict[str, Any] = {
        "model": model,
        "messages": [{"role": "user", "content": "hello"}],
        "max_tokens": 8192,
        "thinking": {"type": "enabled", "budget_tokens": 2048},
        "output_config": {"effort": "low"},
        "providers": [provider],
        "on_fidelity_decision": decisions.append,
    }
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as http,
        AsyncRouter(credentials=lambda _: "fixture", http_client=http) as router,
    ):
        with pytest.raises(FidelityError):
            await router.messages.count_tokens(**request, fidelity="strict")
        assert not calls and not decisions
        count = await router.messages.count_tokens(**request, fidelity="best_effort")
        await router.messages.create(**request, fidelity="best_effort")
    assert count.estimated is unavailable
    assert len(calls) == len(decisions) == 2
    for body in calls:
        assert body["thinking"] == {"type": "adaptive"}
        assert body["output_config"] == {"effort": "low"}
    assert count.fidelity is not None
    assert decisions[0] == decisions[1]
    assert count.fidelity.model_dump(exclude_unset=True) == decisions[0].model_dump(
        by_alias=True, exclude_unset=True
    )
    (loss,) = count.fidelity.degradations
    assert loss.code == "provider.degradation.anthropic.thinking_budget_omitted"
    assert loss.reasoning is not None
    assert loss.reasoning.requested.budgetTokens == 2048
    assert loss.reasoning.effective.budgetTokens is None
    assert loss.reasoning.effective.effort == "low"
    assert loss.reason.endswith(
        " Requested mode=manual, effort=low, budgetTokens=2048."
        " Effective mode=adaptive, effort=low."
    )


def test_gateway_count_only_trusts_a_valid_fidelity_header() -> None:
    report: dict[str, Any] = {
        "policy": "best_effort",
        "providerProfileId": "fixture",
        "fidelity": "native",
        "degradations": [],
    }
    headers = {"x-tokedex-token-count": "estimated"}

    def gateway(request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(200, json={"input_tokens": 17, "fidelity": report}, headers=headers)

    with (
        httpx2.Client(transport=httpx2.MockTransport(gateway)) as http,
        Router(base_url="https://gateway.invalid", api_key="fixture", http_client=http) as router,
    ):
        assert router.messages.count_tokens(model="fixture", messages=[]).fidelity is None
        headers["x-tokedex-fidelity-v1"] = json.dumps(report)
        result = router.messages.count_tokens(model="fixture", messages=[])
        assert result.estimated and result.input_tokens == 17
        assert result.fidelity is not None and result.fidelity.degradations == []
        for malformed in ("invalid", "null", "{}", '{"policy":"best_effort"}'):
            headers["x-tokedex-fidelity-v1"] = malformed
            with pytest.raises(ProviderError) as caught:
                router.messages.count_tokens(model="fixture", messages=[])
            assert caught.value.data.invalid_response
