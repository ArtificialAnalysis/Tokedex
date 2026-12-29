from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path
from typing import Any, Literal, cast

import httpx2
import pytest

from tokedex import AsyncRouter, AsyncRouterOptions, ProviderNotServedError, Served
from tokedex.catalogue import load_runtime
from tokedex.codecs.anthropic.thinking_origin import CLAUDE, MINIMAX
from tokedex.core.ir import FidelityDecision, FidelityError
from tokedex.engine.errors import GatewayError
from tokedex.engine.native_batch import BatchError
from tokedex.engine.provider_pin import (
    ProviderPinError,
    call_provider_pin,
    intersect_provider_pins,
    provider_pin_from_header,
)
from tokedex.sdk.batch import BatchCallOptions, BatchItem

Json = dict[str, Any]
CORPUS = Path(__file__).resolve().parents[3] / "conformance" / "parity"
SERVED_HEADERS = {
    "x-tokedex-provider": "beta",
    "x-tokedex-model": "beta-model",
    "x-tokedex-deployment": "beta-deployment",
    "x-tokedex-strategy": "routing.ordered.v1",
}
CHAT: Json = {"model": "invented/model", "messages": [{"role": "user", "content": "Hi"}]}
COMPLETION: Json = {
    "id": "fixture",
    "object": "chat.completion",
    "created": 0,
    "model": "invented/model",
    "choices": [],
    "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
}


def gateway(
    answer: Callable[[httpx2.Request], httpx2.Response], seen: list[httpx2.Request]
) -> AsyncRouter:
    def handle(request: httpx2.Request) -> httpx2.Response:
        seen.append(request)
        return answer(request)

    client = httpx2.AsyncClient(transport=httpx2.MockTransport(handle))
    return AsyncRouter(
        base_url="https://gateway.invalid", api_key="fixture-key", http_client=client
    )


def test_provider_pin_header_reads_provider_ids_and_refuses_anything_else() -> None:
    assert provider_pin_from_header(None) is None
    assert provider_pin_from_header(" alpha ,beta-two, alpha") == ("alpha", "beta-two")
    for value in ["", "alpha,", "Alpha", "alpha beta", "alpha--beta", "9alpha"]:
        with pytest.raises(ProviderPinError):
            provider_pin_from_header(value)
    assert intersect_provider_pins(("alpha", "beta"), ("beta", "gamma")) == ("beta",)
    assert intersect_provider_pins(None, None) is None
    with pytest.raises(ValueError, match="no provider in common"):
        call_provider_pin(["alpha"], "beta")
    with pytest.raises(ValueError):
        call_provider_pin("alpha", None)


async def test_gateway_pin_is_one_header_narrowed_by_the_calls_header() -> None:
    seen: list[httpx2.Request] = []
    router = gateway(lambda _: httpx2.Response(200, json=COMPLETION), seen)
    await router.chat.completions.create(**CHAT, providers=["beta", "alpha"])
    await router.chat.completions.create(
        **CHAT, providers=["beta", "alpha"], extra_headers={"x-tokedex-provider": "alpha, gamma"}
    )
    await router.chat.completions.create(**CHAT, extra_headers={"X-Tokedex-Provider": "gamma"})
    assert [request.headers.get("x-tokedex-provider") for request in seen] == [
        "beta, alpha",
        "alpha",
        "gamma",
    ]
    await router.close()


async def test_gateway_refuses_a_malformed_or_disjoint_pin_before_sending() -> None:
    seen: list[httpx2.Request] = []
    router = gateway(lambda _: httpx2.Response(200, json={}), seen)
    with pytest.raises(ValueError):
        await router.chat.completions.create(**CHAT, providers=[])
    with pytest.raises(ValueError):
        await router.chat.completions.create(**CHAT, providers=["Not An Id"])
    with pytest.raises(ValueError, match="no provider in common"):
        await router.chat.completions.create(
            **CHAT, providers=["alpha"], extra_headers={"x-tokedex-provider": "beta"}
        )
    assert seen == []
    await router.close()


async def test_gateway_on_served_hears_the_named_provider_and_not_a_refusal() -> None:
    served: list[Served] = []
    streaming = False
    chunk = {
        "id": "fixture",
        "object": "chat.completion.chunk",
        "created": 0,
        "model": "invented/model",
        "choices": [{"index": 0, "delta": {"content": "hi"}, "finish_reason": "stop"}],
    }

    def answer(_: httpx2.Request) -> httpx2.Response:
        if streaming:
            text = f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n"
            return httpx2.Response(
                200, text=text, headers={**SERVED_HEADERS, "content-type": "text/event-stream"}
            )
        return httpx2.Response(200, json=COMPLETION, headers=SERVED_HEADERS)

    router = gateway(answer, [])
    await router.chat.completions.create(**CHAT, on_served=served.append)
    streaming = True
    async for _ in router.chat.completions.stream(**CHAT, on_served=served.append):
        assert len(served) == 2
    assert served[0] == Served(
        provider="beta",
        upstream_model="beta-model",
        deployment="beta-deployment",
        strategy="routing.ordered.v1",
    )
    refused = gateway(
        lambda _: httpx2.Response(
            503,
            json={"error": {"code": "provider_unavailable", "message": "down"}},
            headers=SERVED_HEADERS,
        ),
        [],
    )
    with pytest.raises(httpx2.HTTPStatusError, match="down"):
        await refused.chat.completions.create(
            **CHAT, on_served=lambda _: pytest.fail("a refusal served")
        )
    await router.close()
    await refused.close()


async def test_gateway_refused_pin_raises_provider_not_served_in_each_envelope() -> None:
    message = (
        "gamma does not serve this model on this API. "
        "Providers that can serve it here: alpha, beta."
    )
    envelopes: list[Json] = [
        {
            "error": {
                "code": "provider_not_served",
                "message": message,
                "providers": ["alpha", "beta"],
            }
        },
        {
            "type": "error",
            "error": {
                "code": "provider_not_served",
                "type": "invalid_request_error",
                "message": message,
                "providers": ["alpha", "beta"],
            },
        },
        {
            "error": {
                "code": 422,
                "status": "FAILED_PRECONDITION",
                "message": message,
                "details": [
                    {
                        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                        "reason": "PROVIDER_NOT_SERVED",
                        "domain": "tokedex",
                        "metadata": {"providers": "alpha,beta"},
                    }
                ],
            }
        },
    ]
    for envelope in envelopes:
        router = gateway(lambda _, body=envelope: httpx2.Response(422, json=body), [])
        with pytest.raises(ProviderNotServedError) as raised:
            await router.chat.completions.create(**CHAT, providers=["gamma"])
        error = raised.value
        assert (error.status, error.code, str(error)) == (422, "provider_not_served", message)
        assert (error.requested, error.providers) == (("gamma",), ("alpha", "beta"))
        await router.close()


async def test_gateway_batch_create_sends_its_pin_and_reads_do_not() -> None:
    seen: list[httpx2.Request] = []
    router = gateway(lambda _: httpx2.Response(201, json={"id": "fixture-job", "native": {}}), seen)
    await router.batches.create(
        model="invented/model",
        operation="messages",
        items=[BatchItem(custom_id="item", body={"max_tokens": 16, "messages": []})],
        options=BatchCallOptions(providers=["alpha"]),
    )
    await router.batches.retrieve("fixture-job")
    assert [request.headers.get("x-tokedex-provider") for request in seen] == ["alpha", None]
    await router.close()


def _corpus_case(case_id: str) -> tuple[AsyncRouter, Json, list[str], Json]:
    case = cast(Json, json.loads((CORPUS / "cases" / f"{case_id}.json").read_text()))
    golden = cast(Json, json.loads((CORPUS / "goldens" / f"{case_id}.json").read_text()))
    packed = cast(Json, json.loads((CORPUS / "authorities.v1.json").read_text()))

    def expand(node: Any) -> Any:
        if isinstance(node, dict):
            members = cast(Json, node)
            if set(members) == {"$shared"}:
                return expand(packed["shared"][members["$shared"]])
            return {key: expand(value) for key, value in members.items()}
        if isinstance(node, list):
            return [expand(item) for item in cast(list[Any], node)]
        return node

    answers = iter(case["upstream"])

    def handle(_: httpx2.Request) -> httpx2.Response:
        exchange = next(answers)
        return httpx2.Response(exchange.get("status", 200), json=exchange["json"])

    router = AsyncRouter(
        AsyncRouterOptions(
            credentials=case["credentials"],
            authority=expand(packed["authorities"][case["authority"]]),
            http_client=httpx2.AsyncClient(transport=httpx2.MockTransport(handle)),
        )
    )
    step = case["steps"][0]
    return router, step["body"], step.get("providers", []), golden


async def test_embedded_buffered_omissions_are_separate_from_admission() -> None:
    for api in ("openai-chat-completions", "anthropic-messages"):
        router, body, _, _ = _corpus_case(f"projection-report/{api}-buffered")
        steps: list[str] = []

        def admitted(_: FidelityDecision) -> None:
            steps.append("admission")

        def projected(report: FidelityDecision) -> None:
            steps.extend(d.code for d in report.degradations)

        try:
            if api == "anthropic-messages":
                await router.messages.create(
                    **body, on_fidelity_decision=admitted, on_response_projection_report=projected
                )
            else:
                await router.chat.completions.create(
                    **body, on_fidelity_decision=admitted, on_response_projection_report=projected
                )
            assert steps == [
                "admission",
                "provider.degradation.response.encrypted_reasoning_omitted",
            ]
        finally:
            await router.close()

    seen: list[httpx2.Request] = []
    remote = gateway(lambda _: httpx2.Response(200, json=COMPLETION), seen)
    try:
        with pytest.raises(ValueError, match="require embedded mode"):
            await remote.chat.completions.create(
                **CHAT, on_response_projection_report=lambda _: pytest.fail("unexpected callback")
            )
        assert not seen
    finally:
        await remote.close()


async def test_embedded_on_served_names_the_provider_the_pin_chose() -> None:
    router, body, providers, _ = _corpus_case(
        "model-groups/fixture-pinnable-pinned-to-one-provider-serves-there-messages-create"
    )
    served: list[Served] = []
    await router.messages.create(**body, providers=providers, on_served=served.append)
    assert [entry.provider for entry in served] == providers
    assert served[0].deployment is not None and served[0].upstream_model
    await router.close()


async def test_embedded_refused_pin_raises_provider_not_served_naming_providers_with_a_key() -> (
    None
):
    router, body, providers, golden = _corpus_case(
        "model-groups/fixture-pinnable-pinned-to-a-provider-without-a-key-names-those-with-one-messages-create"
    )
    expected = golden["outcome"]["error"]
    with pytest.raises(ProviderNotServedError) as raised:
        await router.messages.create(**body, providers=providers)
    assert str(raised.value) == expected["message"]
    assert list(raised.value.providers) == expected["providers"]
    assert list(raised.value.requested) == providers
    await router.close()


async def test_embedded_batch_pin_is_refused_as_any_other_calls_is() -> None:
    router, body, providers, golden = _corpus_case(
        "model-groups/fixture-pinnable-pinned-to-a-provider-without-a-key-names-those-with-one-messages-create"
    )
    items = [BatchItem(custom_id="fixture-item", body=body)]

    async def submit(pin: list[str]) -> object:
        return await router.batches.create(
            model=str(body["model"]),
            operation="messages",
            items=items,
            options=BatchCallOptions(providers=pin),
        )

    # A malformed pin is the caller's ValueError; one naming no provider is refused as the
    # gateway refuses it.
    with pytest.raises(ValueError):
        await submit(["Not An Id"])
    with pytest.raises(BatchError) as unknown:
        await submit(["nowhere"])
    assert (unknown.value.status, unknown.value.code) == (400, "invalid_request")
    with pytest.raises(ProviderNotServedError) as refused:
        await submit(providers)
    assert list(refused.value.providers) == golden["outcome"]["error"]["providers"]
    # A provider that serves the model but runs no Batch for it is refused as the pin,
    # naming the providers that can take the job, not as a model without Batch.
    batch_capable = {"deepinfra"}
    no_batch = next(
        provider
        for provider in golden["outcome"]["error"]["providers"]
        if provider not in batch_capable
    )
    await router.close()

    # This part needs a model with verified Batch on one of its two enabled providers.
    compiled = load_runtime()["compiled"]
    deployments = {d["deploymentId"]: d for d in compiled["deployments"] if d["enabled"]}
    for group in compiled["deploymentGroups"]:
        if not group["enabled"] or group["clientDialectId"] != "anthropic.messages":
            continue
        members = {
            deployments[key]["providerId"]: deployments[key]
            for key in group["deploymentIds"]
            if key in deployments
        }
        if (
            group["operations"][0]["providerDialectId"] == "openai.chat-completions"
            and members.get("deepinfra", {}).get("nativeBatch", {}).get("status") == "supported"
            and no_batch in members
            and members[no_batch].get("nativeBatch", {}).get("status") != "supported"
        ):
            break
    else:
        pytest.fail("expected a Chat model on a Batch provider and a provider without Batch")
    credentials = {
        members[p]["credentialResolverRef"]["reference"]: "fixture-key"
        for p in ("deepinfra", no_batch)
    }

    def refuse_dispatch(_: httpx2.Request) -> httpx2.Response:
        raise AssertionError("a refused Batch pin must not dispatch")

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(refuse_dispatch)) as http,
        AsyncRouter(credentials=credentials, http_client=http) as batch_router,
    ):
        with pytest.raises(ProviderNotServedError) as unbatched:
            await batch_router.batches.create(
                model=group["publicModelId"],
                operation="chat.completions",
                items=[BatchItem(custom_id="fixture-item", body={"messages": []})],
                client_dialect_id="anthropic.messages",
                options=BatchCallOptions(providers=[no_batch]),
            )
    assert list(unbatched.value.providers) == sorted(batch_capable)
    assert str(unbatched.value) == (
        f"None of the requested providers ({no_batch}) can serve this request. "
        "Providers that can serve it here: deepinfra."
    )


def _signed_handoffs() -> list[tuple[Json, Json, Json]]:
    """Two providers of each Messages Group that labels the signed thinking its hosts share."""
    compiled = load_runtime()["compiled"]
    deployments = {d["deploymentId"]: d for d in compiled["deployments"] if d["enabled"]}
    signed = {
        row["behaviorContractId"]
        for row in compiled["behaviorContractDefinitions"]
        if row["capabilityId"] == "reasoning.signed-state"
    }
    pairs: list[tuple[Json, Json, Json]] = []
    for group in compiled["deploymentGroups"]:
        if not group["enabled"] or group["clientDialectId"] != "anthropic.messages":
            continue
        wire = next(
            (
                row
                for row in group["operations"]
                if row["providerDialectId"] == "anthropic.messages"
            ),
            None,
        )
        if wire is None or wire["continuationDomainId"] in (CLAUDE, MINIMAX):
            continue
        members = {
            deployment["providerId"]: deployment
            for deployment in (deployments.get(key) for key in group["deploymentIds"])
            if deployment is not None
            and "slotResolverRefs" not in deployment
            and any(
                binding["behaviorContractId"] in signed
                for operation in deployment["operations"]
                if operation["providerDialectId"] == wire["providerDialectId"]
                for binding in operation["effectiveBehaviorBindings"]
            )
        }
        if len(members) > 1:
            issuer, target, *_ = members.values()
            pairs.append((group, issuer, target))
    return pairs


SIGNED_HANDOFFS = _signed_handoffs()
assert SIGNED_HANDOFFS, "a Messages model several providers serve with shared signed thinking"


@pytest.mark.parametrize(
    "group,issuer,target", SIGNED_HANDOFFS, ids=[row[0]["groupId"] for row in SIGNED_HANDOFFS]
)
@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize("streamed", [False, True])
async def test_a_pin_keeps_signed_thinking_another_provider_of_the_model_issued(
    group: Json,
    issuer: Json,
    target: Json,
    policy: Literal["strict", "best_effort"],
    streamed: bool,
) -> None:
    sent: list[Json] = []
    thinking = {"type": "thinking", "thinking": "private", "signature": "opaque"}
    answer = {"type": "text", "text": "ready"}

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        message = {
            "id": "msg_fixture",
            "type": "message",
            "role": "assistant",
            "model": sent[-1]["model"],
            "content": [thinking, answer],
            "stop_reason": "end_turn",
            "stop_sequence": None,
            "usage": {"input_tokens": 1, "output_tokens": 1},
        }
        if not sent[-1].get("stream"):
            return httpx2.Response(200, json=message)
        events: list[Json] = [
            {"type": "message_start", "message": {**message, "content": [], "stop_reason": None}},
            {
                "type": "content_block_start",
                "index": 0,
                "content_block": {"type": "text", "text": ""},
            },
            {
                "type": "content_block_delta",
                "index": 0,
                "delta": {"type": "text_delta", "text": "ready"},
            },
            {"type": "content_block_stop", "index": 0},
            {
                "type": "message_delta",
                "delta": {"stop_reason": "end_turn"},
                "usage": {"output_tokens": 1},
            },
            {"type": "message_stop"},
        ]
        return httpx2.Response(
            200,
            text="".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events),
            headers={"content-type": "text/event-stream"},
        )

    body: Json = {
        "model": group["publicModelId"],
        "max_tokens": 2048,
        "messages": [{"role": "user", "content": "hello"}],
    }
    losses: list[str] = []

    def observe(decision: FidelityDecision) -> None:
        losses.extend(loss.code for loss in decision.degradations)

    credentials = {
        row["credentialResolverRef"]["reference"]: "fixture-key" for row in (issuer, target)
    }
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client,
        AsyncRouter(credentials=credentials, http_client=client) as router,
    ):
        create: Any = router.messages.create

        async def replay(content: list[Json]) -> None:
            history: Json = {
                **body,
                "messages": [
                    *body["messages"],
                    {"role": "assistant", "content": content},
                    {"role": "user", "content": "continue"},
                ],
                "providers": [target["providerId"]],
                "fidelity": policy,
                "on_fidelity_decision": observe,
            }
            if streamed:
                async with await create(**history, stream=True) as events:
                    async for _ in events:
                        pass
            else:
                await create(**history)

        first = await create(**body, providers=[issuer["providerId"]])
        labelled: list[Json] = first.model_dump(by_alias=True, exclude_none=True)["content"]
        prefix = "tokedex.messages-thinking.v1:"
        origin = json.loads(labelled[0]["signature"].removeprefix(prefix))
        assert origin["provider"] == issuer["providerId"]

        await replay(labelled)
        assert sent[-1]["messages"][1]["content"] == [thinking, answer]
        assert losses == []

        # A provider that does not serve the model cannot have issued its thinking.
        labelled[0]["signature"] = prefix + json.dumps({**origin, "provider": "unrelated-provider"})
        before = len(sent)
        if policy == "strict":
            with pytest.raises((FidelityError, GatewayError)):
                await replay(labelled)
            assert len(sent) == before
        else:
            await replay(labelled)
            assert sent[-1]["messages"][1]["content"] == [answer]
            assert losses == ["provider.degradation.anthropic.foreign_reasoning_state_dropped"]
