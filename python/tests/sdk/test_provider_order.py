"""A caller's provider order: the option, the header and the Router's order per model."""

from __future__ import annotations

import json
from collections import UserList
from collections.abc import Callable
from typing import Any, cast

import httpx2
import pytest
from pydantic import BaseModel
from tests.engine.support import install_invented_providers

from tokedex import AsyncRouter, Router, Served, run_tools, stream_tools
from tokedex.core.tools import tool
from tokedex.engine import CustomModel
from tokedex.engine.provider_pin import ProviderPinError
from tokedex.sdk.batch import BatchCallOptions, BatchItem

Json = dict[str, Any]
ORDER = "x-tokedex-provider-order"
CHAT: Json = {"model": "invented/model", "messages": [{"role": "user", "content": "Hi"}]}
COMPLETION: Json = {
    "id": "fixture",
    "object": "chat.completion",
    "created": 0,
    "model": "invented/model",
    "choices": [],
    "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
}
GEMINI: Json = {"candidates": [], "usageMetadata": {}}


def gateway(
    answer: Callable[[httpx2.Request], httpx2.Response],
    seen: list[httpx2.Request],
    **options: Any,
) -> AsyncRouter:
    def handle(request: httpx2.Request) -> httpx2.Response:
        seen.append(request)
        return answer(request)

    client = httpx2.AsyncClient(transport=httpx2.MockTransport(handle))
    return AsyncRouter(
        base_url="https://gateway.invalid", api_key="fixture-key", http_client=client, **options
    )


async def test_gateway_order_is_one_header_from_the_option_or_the_routers_config() -> None:
    seen: list[httpx2.Request] = []
    router = gateway(
        lambda _: httpx2.Response(200, json=COMPLETION),
        seen,
        provider_order={"invented/model": ["gamma", "alpha"]},
        default_headers={ORDER: "delta"},
    )
    other: Json = {**CHAT, "model": "invented/other"}
    # The Router's order for the model replaces a default header.
    await router.chat.completions.create(**CHAT)
    # The call's own order wins, as an option or as its header.
    await router.chat.completions.create(**CHAT, provider_order=["beta", "alpha"])
    await router.chat.completions.create(**CHAT, extra_headers={"X-Tokedex-Provider-Order": "beta"})
    await router.chat.completions.create(
        **CHAT, provider_order=["beta"], extra_headers={ORDER: " beta "}
    )
    # A model the Router names no order for sends the default header as written.
    await router.chat.completions.create(**other)
    assert [request.headers.get(ORDER) for request in seen] == [
        "gamma, alpha",
        "beta, alpha",
        "beta",
        "beta",
        "delta",
    ]
    await router.close()


async def test_gateway_refuses_a_malformed_or_disagreeing_order_before_sending() -> None:
    seen: list[httpx2.Request] = []
    router = gateway(lambda _: httpx2.Response(200, json={}), seen)
    for order in ([], ["Not An Id"], "alpha", [" alpha"]):
        with pytest.raises(ValueError):
            await router.chat.completions.create(**CHAT, provider_order=order)
    with pytest.raises(ValueError, match="different orders"):
        await router.chat.completions.create(
            **CHAT, provider_order=["alpha", "beta"], extra_headers={ORDER: "beta, alpha"}
        )
    assert seen == []
    await router.close()


async def test_gateway_reads_a_gemini_calls_model_from_its_path_for_the_routers_order() -> None:
    seen: list[httpx2.Request] = []
    router = gateway(
        lambda _: httpx2.Response(200, json=GEMINI),
        seen,
        provider_order={"invented/model": ["gamma"]},
    )
    await router.generate_content.create(
        model="invented/model", contents=[{"role": "user", "parts": [{"text": "Hi"}]}]
    )
    assert str(seen[0].url).endswith("/v1/models/invented%2Fmodel:generateContent")
    assert seen[0].headers.get(ORDER) == "gamma"
    await router.close()


async def test_gateway_batch_create_sends_its_order_and_reads_do_not() -> None:
    seen: list[httpx2.Request] = []
    router = gateway(
        lambda _: httpx2.Response(201, json={"id": "fixture-job", "native": {}}),
        seen,
        provider_order={"invented/routed": ["gamma"]},
    )
    items = [BatchItem(custom_id="item", body={"max_tokens": 16, "messages": []})]
    await router.batches.create(
        model="invented/model",
        operation="messages",
        items=items,
        options=BatchCallOptions(provider_order=["alpha", "beta"]),
    )
    await router.batches.create(model="invented/routed", operation="messages", items=items)
    await router.batches.retrieve("fixture-job", BatchCallOptions(provider_order=["alpha", "beta"]))
    assert [request.headers.get(ORDER) for request in seen] == ["alpha, beta", "gamma", None]
    with pytest.raises(ValueError):
        await router.batches.create(
            model="invented/model",
            operation="messages",
            items=items,
            options=BatchCallOptions(provider_order=["Not An Id"]),
        )
    assert len(seen) == 3
    await router.close()


def test_a_malformed_router_provider_order_is_refused_when_the_router_is_built() -> None:
    configs: list[Any] = [{"invented/model": []}, {"invented/model": "alpha"}, {"": ["alpha"]}]
    for config in configs:
        with pytest.raises(ValueError):
            AsyncRouter(provider_order=config)
        with pytest.raises(ValueError):
            AsyncRouter(
                base_url="https://gateway.invalid",
                api_key="fixture-key",
                provider_order=config,
            )


MODEL = "fixture/ordered"
MEMBERS = [("alpha-1", "alpha"), ("beta-1", "beta"), ("gamma-1", "gamma")]
EMBEDDED: Json = {"model": MODEL, "messages": [{"role": "user", "content": "Hi"}]}


def completion(request: httpx2.Request) -> httpx2.Response:
    return httpx2.Response(
        200,
        json={
            "id": "native-fixture",
            "choices": [
                {"message": {"role": "assistant", "content": "ready"}, "finish_reason": "stop"}
            ],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
        },
    )


def embedded(sent: list[str], **options: Any) -> AsyncRouter:
    def handle(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content)["model"])
        return completion(request)

    return AsyncRouter(
        credentials={"OPENAI_API_KEY": "fixture-key"},
        http_client=httpx2.AsyncClient(transport=httpx2.MockTransport(handle)),
        **options,
    )


@pytest.fixture
def invented(monkeypatch: pytest.MonkeyPatch) -> Json:
    return install_invented_providers(
        monkeypatch,
        {MODEL: MEMBERS, "fixture/other": [("alpha-2", "alpha"), ("beta-2", "beta")]},
        others=["delta"],
    )


async def test_embedded_order_serves_the_first_named_provider(invented: Json) -> None:
    sent: list[str] = []
    served: list[Served] = []
    router = embedded(sent)
    await router.chat.completions.create(**EMBEDDED)
    await router.chat.completions.create(
        **EMBEDDED, provider_order=["gamma"], on_served=served.append
    )
    await router.chat.completions.create(**EMBEDDED, extra_headers={ORDER: "beta, gamma"})
    # The pin filters and the order ranks what is left.
    await router.chat.completions.create(
        **EMBEDDED, providers=["alpha", "beta"], provider_order=["beta"]
    )
    # A provider known here that does not serve the model is skipped without an error.
    await router.chat.completions.create(**EMBEDDED, provider_order=["delta", "gamma"])
    await router.chat.completions.create(**EMBEDDED, provider_order=["delta"])
    assert sent == ["alpha-1", "gamma-1", "beta-1", "beta-1", "gamma-1", "alpha-1"]
    assert [entry.provider for entry in served] == ["gamma"]
    await router.close()


async def test_embedded_router_order_applies_per_model_and_the_call_overrides_it(
    invented: Json,
) -> None:
    sent: list[str] = []
    router = embedded(sent, provider_order={MODEL: ["beta", "gamma"]})
    await router.chat.completions.create(**EMBEDDED)
    await router.chat.completions.create(**EMBEDDED, provider_order=["gamma"])
    await router.chat.completions.create(**EMBEDDED, extra_headers={ORDER: "alpha"})
    other: Json = {**EMBEDDED, "model": "fixture/other"}
    await router.chat.completions.create(**other)
    assert sent == ["beta-1", "gamma-1", "alpha-1", "alpha-2"]
    await router.close()


async def test_embedded_unknown_order_is_invalid_request_naming_the_header(
    invented: Json,
) -> None:
    sent: list[str] = []
    router = embedded(sent)
    requests: list[Json] = [
        {**EMBEDDED, "provider_order": ["gamma", "zeta"]},
        {**EMBEDDED, "extra_headers": {ORDER: "zeta"}},
        # The order is checked before the pin.
        {**EMBEDDED, "provider_order": ["zeta"], "providers": ["eta"]},
    ]
    for request in requests:
        with pytest.raises(ProviderPinError) as refused:
            await router.chat.completions.create(**request)
        assert (refused.value.status, refused.value.code, refused.value.param) == (
            400,
            "invalid_request",
            ORDER,
        )
    with pytest.raises(ProviderPinError) as malformed:
        await router.chat.completions.create(**EMBEDDED, extra_headers={ORDER: "Alpha"})
    assert malformed.value.param == ORDER
    with pytest.raises(ValueError, match="different orders"):
        await router.chat.completions.create(
            **EMBEDDED, provider_order=["alpha"], extra_headers={ORDER: "beta"}
        )
    assert sent == []
    await router.close()


async def test_embedded_custom_model_drops_an_order_but_refuses_a_malformed_one(
    invented: Json,
) -> None:
    sent: list[str] = []
    router = embedded(
        sent,
        custom_models=[CustomModel("fixture-custom", "https://custom.fixture.invalid")],
        provider_order={"fixture-custom": ["zeta"]},
    )
    custom: Json = {**EMBEDDED, "model": "fixture-custom"}
    await router.chat.completions.create(**custom)
    await router.chat.completions.create(**custom, provider_order=["zeta"])
    with pytest.raises(ProviderPinError):
        await router.chat.completions.create(**custom, extra_headers={ORDER: "Not An Id"})
    assert sent == ["fixture-custom", "fixture-custom"]
    await router.close()


def test_a_blank_router_provider_order_model_is_refused_as_an_empty_one() -> None:
    for model in ("", " ", "\t\n"):
        with pytest.raises(ValueError, match="must map model ids to lists of provider ids"):
            AsyncRouter(provider_order={model: ["alpha"]})
        with pytest.raises(ValueError, match="must map model ids to lists of provider ids"):
            AsyncRouter(
                base_url="https://gateway.invalid",
                api_key="fixture-key",
                provider_order={model: ["alpha"]},
            )


async def test_gateway_joins_repeated_order_and_pin_header_lines_in_order() -> None:
    seen: list[httpx2.Request] = []
    router = gateway(
        lambda request: httpx2.Response(
            201 if request.url.path == "/v1/batches" else 200,
            json={"id": "fixture-job", "native": {}}
            if request.url.path == "/v1/batches"
            else COMPLETION,
        ),
        seen,
        default_headers={"X-Tokedex-Provider-Order": "delta", "x-tokedex-provider-order": "gamma"},
    )
    lines = {"X-Tokedex-Provider-Order": "beta", "x-tokedex-provider-order": "alpha"}
    await router.chat.completions.create(**CHAT, extra_headers=lines)
    # The typed option matches the lines read as one list.
    await router.chat.completions.create(
        **CHAT, provider_order=["beta", "alpha"], extra_headers=lines
    )
    await router.chat.completions.create(
        **CHAT, extra_headers={"X-Tokedex-Provider": "alpha", "x-tokedex-provider": "beta"}
    )
    # A Router's default lines are joined the same way, and a Batch sends them.
    await router.batches.create(
        model="invented/model",
        operation="messages",
        items=[BatchItem(custom_id="item", body={"max_tokens": 16, "messages": []})],
    )
    assert [request.headers.get_list(ORDER) for request in seen] == [
        ["beta, alpha"],
        ["beta, alpha"],
        ["delta, gamma"],
        ["delta, gamma"],
    ]
    assert seen[2].headers.get_list("x-tokedex-provider") == ["alpha, beta"]
    with pytest.raises(ValueError, match="different orders"):
        await router.chat.completions.create(
            **CHAT, provider_order=["alpha", "beta"], extra_headers=lines
        )
    assert len(seen) == 4
    await router.close()


async def test_embedded_reads_repeated_order_and_pin_header_lines_as_one_list(
    invented: Json,
) -> None:
    sent: list[str] = []
    failing = {"gamma-1"}

    def handle(request: httpx2.Request) -> httpx2.Response:
        model = json.loads(request.content)["model"]
        sent.append(model)
        if model in failing:
            return httpx2.Response(503, json={"error": {"message": "fixture failure"}})
        return completion(request)

    router = AsyncRouter(
        credentials={"OPENAI_API_KEY": "fixture-key"},
        http_client=httpx2.AsyncClient(transport=httpx2.MockTransport(handle)),
    )
    lines = {"X-Tokedex-Provider-Order": "gamma", "x-tokedex-provider-order": "beta"}
    # The first line's provider fails, so the second line's serves.
    await router.chat.completions.create(**EMBEDDED, extra_headers=lines)
    await router.chat.completions.create(
        **EMBEDDED, provider_order=["gamma", "beta"], extra_headers=lines
    )
    # A pin's lines allow both providers: the first fails and the second serves.
    failing = {"alpha-1"}
    await router.chat.completions.create(
        **EMBEDDED, extra_headers={"X-Tokedex-Provider": "alpha", "x-tokedex-provider": "gamma"}
    )
    assert sent == ["gamma-1", "beta-1", "gamma-1", "beta-1", "alpha-1", "gamma-1"]
    await router.close()


class LookupArgs(BaseModel):
    pass


LOOKUP = tool("lookup", "Look up a fixture", parameters=LookupArgs, execute=lambda _: "found")
TOOL_CALL: Json = {
    "id": "call-1",
    "type": "function",
    "function": {"name": "lookup", "arguments": "{}"},
}


def tool_turns(request: httpx2.Request) -> httpx2.Response:
    """Ask for the tool on the first turn and answer once its result comes back."""
    body = json.loads(request.content)
    final = body["messages"][-1]["role"] == "tool"
    finish = "stop" if final else "tool_calls"
    if body.get("stream"):
        delta: Json = (
            {"role": "assistant", "content": "done"}
            if final
            else {"role": "assistant", "tool_calls": [{"index": 0, **TOOL_CALL}]}
        )
        frames: list[Json] = [
            {"id": "fixture", "choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
            {"id": "fixture", "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]},
        ]
        text = "".join(f"data: {json.dumps(frame)}\n\n" for frame in frames) + "data: [DONE]\n\n"
        return httpx2.Response(200, text=text, headers={"content-type": "text/event-stream"})
    message: Json = (
        {"role": "assistant", "content": "done"}
        if final
        else {"role": "assistant", "content": None, "tool_calls": [TOOL_CALL]}
    )
    return httpx2.Response(
        200,
        json={
            **COMPLETION,
            "choices": [{"index": 0, "message": message, "finish_reason": finish}],
        },
    )


@pytest.mark.parametrize("streamed", [False, True], ids=["run_tools", "stream_tools"])
def test_a_sync_tool_run_sends_its_order_on_every_model_call(streamed: bool) -> None:
    seen: list[httpx2.Request] = []

    def handle(request: httpx2.Request) -> httpx2.Response:
        seen.append(request)
        return tool_turns(request)

    call: Json = {
        "model": "invented/model",
        "tools": [LOOKUP],
        "client_dialect_id": "openai.chat-completions",
        "provider_order": ["gamma", "alpha"],
    }
    with Router(
        base_url="https://gateway.invalid",
        api_key="fixture-key",
        http_client=httpx2.Client(transport=httpx2.MockTransport(handle)),
    ) as router:
        if streamed:
            with stream_tools(router, "Hello", **call) as stream:
                events = list(stream)
            assert events[-1].type == "run.completed"
        else:
            assert run_tools(router, "Hello", **call).final_response.text == "done"
    assert [request.headers.get_list(ORDER) for request in seen] == [["gamma, alpha"]] * 2


def unordered_orders() -> list[Any]:
    """Values that are not a sequence of provider ids: each is refused, never read in some order."""
    return [
        {"alpha", "beta"},
        frozenset({"alpha", "beta"}),
        {"alpha": 1, "beta": 2},
        {"alpha": 1, "beta": 2}.keys(),
        (provider for provider in ["alpha", "beta"]),
        iter(["alpha", "beta"]),
        "alpha",
        b"alpha",
        [b"alpha"],
        ["alpha", 1],
    ]


async def test_a_call_order_must_be_a_sequence_of_ids_not_an_unordered_collection() -> None:
    seen: list[httpx2.Request] = []
    router = gateway(
        lambda request: httpx2.Response(
            201 if request.url.path == "/v1/batches" else 200,
            json={"id": "fixture-job", "native": {}}
            if request.url.path == "/v1/batches"
            else COMPLETION,
        ),
        seen,
    )
    items = [BatchItem(custom_id="item", body={"max_tokens": 16, "messages": []})]
    for order in unordered_orders():
        with pytest.raises(ValueError, match="provider_order"):
            await router.chat.completions.create(**CHAT, provider_order=order)
    for order in unordered_orders():
        with pytest.raises(ValueError, match="provider_order"):
            await router.batches.create(
                model="invented/model",
                operation="messages",
                items=items,
                options=BatchCallOptions(provider_order=order),
            )
    assert seen == []
    for order in (["beta", "alpha"], ("beta", "alpha"), UserList(["beta", "alpha"])):
        await router.chat.completions.create(**CHAT, provider_order=order)
    await router.batches.create(
        model="invented/model",
        operation="messages",
        items=items,
        options=BatchCallOptions(provider_order=UserList(["beta", "alpha"])),
    )
    assert [request.headers.get(ORDER) for request in seen] == ["beta, alpha"] * 4
    await router.close()


async def test_an_embedded_call_order_must_be_a_sequence_of_ids(invented: Json) -> None:
    sent: list[str] = []
    router = embedded(sent)
    for order in unordered_orders():
        with pytest.raises(ValueError, match="provider_order"):
            await router.chat.completions.create(**EMBEDDED, provider_order=order)
    for order in unordered_orders():
        with pytest.raises(ValueError, match="provider_order"):
            await router.batches.create(
                model=MODEL,
                operation="chat.completions",
                items=[BatchItem(custom_id="item", body={"messages": []})],
                options=BatchCallOptions(provider_order=order),
            )
    with pytest.raises(ValueError, match="provider_order"):
        await run_tools(router, "Hello", model=MODEL, tools=[], provider_order=cast(Any, {"gamma"}))
    assert sent == []
    await router.chat.completions.create(**EMBEDDED, provider_order=UserList(["gamma"]))
    assert sent == ["gamma-1"]
    await router.close()


def test_a_router_order_takes_any_sequence_of_ids_and_refuses_unordered_collections() -> None:
    for order in unordered_orders():
        config = {"invented/model": order}
        with pytest.raises(ValueError, match="provider_order for invented/model"):
            AsyncRouter(provider_order=config)
        with pytest.raises(ValueError, match="provider_order for invented/model"):
            AsyncRouter(
                base_url="https://gateway.invalid", api_key="fixture-key", provider_order=config
            )
        with pytest.raises(ValueError, match="provider_order for invented/model"):
            Router(provider_order=config)
    for order in (("alpha", "beta"), UserList(["alpha", "beta"])):
        AsyncRouter(provider_order={"invented/model": order})
        Router(provider_order={"invented/model": order}).close()
