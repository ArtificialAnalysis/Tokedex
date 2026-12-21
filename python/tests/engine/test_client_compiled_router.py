"""Exercise the SDK host through real native bytes, state and public resources."""

from __future__ import annotations

import json
from typing import Any

import httpx2
import pytest
from tests.engine.support import ManagedEngine

from tokedex.catalogue import load_runtime, single_wire_operation
from tokedex.core.errors import ProviderError
from tokedex.core.ir import FidelityError, output_text
from tokedex.core.types import ChatRequest
from tokedex.engine import (
    GatewayError,
    create_in_memory_continuation_lease_store,
    create_in_memory_response_continuation_store,
)
from tokedex.engine.chat_lane import helper_lane
from tokedex.engine.runtime import CallDeadline, CallOptions
from tokedex.sdk import RouterContinuationOptions, RouterCustomModel


def completion(text: str = "hello", *, calls: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    return {
        "id": "upstream-response",
        "choices": [
            {
                "message": {
                    "role": "assistant",
                    "content": text,
                    **({"tool_calls": calls} if calls is not None else {}),
                },
                "finish_reason": "tool_calls" if calls else "stop",
            }
        ],
        "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
    }


@pytest.fixture
def local() -> RouterCustomModel:
    return RouterCustomModel("fixture-local", "http://127.0.0.1:9", upstream_model="wire-model")


async def test_custom_chat_and_responses_use_one_runtime(local: RouterCustomModel) -> None:
    sent: list[httpx2.Request] = []

    def respond(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(200, json=completion())

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as client:
        async with ManagedEngine(
            credentials={}, custom_models=[local], http_client=client
        ) as router:
            chat = await helper_lane(
                router,
                ChatRequest.model_validate(
                    {"model": local.model, "messages": [{"role": "user", "content": "hi"}]}
                ).model,
                CallOptions(),
                deadline=CallDeadline(None, None),
            ).chat(
                ChatRequest.model_validate(
                    {"model": local.model, "messages": [{"role": "user", "content": "hi"}]}
                ),
                None,
            )
            response = await router.create({"model": local.model, "input": "hi"}, CallOptions())
            assert chat.text == output_text(response) == "hello"
            assert chat.assistant is not None and chat.assistant.replay is not None
            assert router.models() == [local.model]
            assert [json.loads(request.content)["model"] for request in sent] == [
                "wire-model",
                "wire-model",
            ]
            assert all("authorization" not in request.headers for request in sent)
        assert not client.is_closed  # An injected client belongs to the caller.


async def test_admission_refuses_before_egress(local: RouterCustomModel) -> None:
    def unexpected(request: httpx2.Request) -> httpx2.Response:
        raise AssertionError("unsupported input must be refused before dispatch")

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(unexpected)) as client:
        async with ManagedEngine(
            credentials={}, custom_models=[local], http_client=client
        ) as router:
            with pytest.raises(FidelityError):
                await router.create(
                    {
                        "model": local.model,
                        "input": [
                            {
                                "type": "message",
                                "role": "user",
                                "content": [
                                    {
                                        "type": "input_image",
                                        "source": {
                                            "type": "url",
                                            "url": "https://example.invalid/image.png",
                                        },
                                    }
                                ],
                            }
                        ],
                    },
                    CallOptions(),
                )
            with pytest.raises(GatewayError, match="not served"):
                await router.create({"model": "missing-fixture", "input": "hi"}, CallOptions())


async def test_stored_tool_turn_replays_order_and_owner_isolation(local: RouterCustomModel) -> None:
    sent: list[dict[str, Any]] = []
    calls = [
        {
            "id": "call-fixture",
            "type": "function",
            "function": {"name": "lookup", "arguments": '{"key":"x"}'},
        }
    ]

    def respond(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200, json=completion("", calls=calls) if len(sent) == 1 else completion("done")
        )

    store = create_in_memory_response_continuation_store()
    leases = create_in_memory_continuation_lease_store()
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as client:
        config: dict[str, Any] = dict(credentials={}, custom_models=[local], http_client=client)
        async with ManagedEngine(
            **config,
            continuation=RouterContinuationOptions(
                store=store, lease_store=leases, owner_key="first"
            ),
        ) as router:
            first = await router.create(
                {
                    "model": local.model,
                    "input": "lookup x",
                    "store": True,
                    "tools": [
                        {"type": "function", "name": "lookup", "parameters": {"type": "object"}}
                    ],
                },
                CallOptions(),
            )
            second = await router.create(
                {
                    "model": local.model,
                    "previousResponseId": first.id,
                    "input": [
                        {
                            "type": "function_call_output",
                            "callId": "call-fixture",
                            "output": "found",
                        }
                    ],
                },
                CallOptions(),
            )
            assert output_text(second) == "done"
            history = sent[-1]["messages"]
            assert [message["role"] for message in history] == ["user", "assistant", "tool"]
            assert history[1]["tool_calls"][0]["id"] == "call-fixture"
        async with ManagedEngine(
            **config,
            continuation=RouterContinuationOptions(
                store=store, lease_store=leases, owner_key="second"
            ),
        ) as stranger:
            with pytest.raises(GatewayError, match="not found"):
                await stranger.create(
                    {"model": local.model, "previousResponseId": first.id, "input": "continue"},
                    CallOptions(),
                )
        assert len(sent) == 2


async def test_stream_delivers_live_text_and_final_usage(local: RouterCustomModel) -> None:
    def frame(value: Any) -> str:
        return "data: " + json.dumps(value) + "\n\n"  # noqa: E731

    chunks = "".join(
        [
            frame(
                {
                    "id": "stream-fixture",
                    "choices": [{"index": 0, "delta": {"content": "hel"}, "finish_reason": None}],
                }
            ),
            frame(
                {
                    "id": "stream-fixture",
                    "choices": [{"index": 0, "delta": {"content": "lo"}, "finish_reason": "stop"}],
                }
            ),
            frame(
                {
                    "id": "stream-fixture",
                    "choices": [],
                    "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
                }
            ),
            "data: [DONE]\n\n",
        ]
    )
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(lambda request: httpx2.Response(200, text=chunks))
    ) as client:
        async with ManagedEngine(
            credentials={}, custom_models=[local], http_client=client
        ) as router:
            deltas = [
                delta
                async for delta in helper_lane(
                    router,
                    ChatRequest.model_validate(
                        {"model": local.model, "messages": [{"role": "user", "content": "hi"}]}
                    ).model,
                    CallOptions(),
                    deadline=CallDeadline(None, None),
                ).stream(
                    ChatRequest.model_validate(
                        {"model": local.model, "messages": [{"role": "user", "content": "hi"}]}
                    ),
                    None,
                    None,
                )
            ]
            assert "".join(delta.text or "" for delta in deltas) == "hello"
            assert deltas[-1].usage is not None and deltas[-1].usage.total_tokens == 5
            assert deltas[-1].assistant is not None


async def test_truncated_stream_fails_instead_of_success(local: RouterCustomModel) -> None:
    chunk = (
        'data: {"id":"stream-fixture","choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n'
    )
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(lambda request: httpx2.Response(200, text=chunk))
    ) as client:
        async with ManagedEngine(
            credentials={}, custom_models=[local], http_client=client
        ) as router:
            with pytest.raises(ProviderError, match="invalid or incomplete"):
                _ = [
                    event
                    async for event in router.stream(
                        {"model": local.model, "input": "hi"}, CallOptions()
                    )
                ]


async def test_catalogue_native_routes_use_configured_auth_and_limits() -> None:
    runtime = load_runtime()
    deployments = {entry["deploymentId"]: entry for entry in runtime["compiled"]["deployments"]}
    for dialect in (
        "openai.chat-completions",
        "openai.responses",
        "anthropic.messages",
        "google.generate-content",
    ):
        group = next(
            entry
            for entry in runtime["compiled"]["deploymentGroups"]
            if entry["enabled"]
            and len(entry["deploymentIds"]) == 1
            and single_wire_operation(entry)["providerDialectId"] == dialect
            and entry["clientDialectId"] == dialect
            # This case supplies one credential and nothing else, by
            # construction. A host whose reviewed origin carries an endpoint
            # slot needs that slot's resolver supplied too, and resolve_endpoint
            # refuses the deployment without it, which arrives here as a
            # credentials refusal. Slot resolution has its own coverage; the
            # same gate as resolve_endpoint's keeps this case about configured
            # auth and limits.
            and not deployments[entry["deploymentIds"][0]].get("slots")
            and not deployments[entry["deploymentIds"][0]].get("slotResolverRefs")
            # Another maker's Messages host may authenticate another way.
            and (
                dialect != "anthropic.messages"
                or deployments[entry["deploymentIds"][0]]["providerId"] == "anthropic"
            )
        )
        deployment = deployments[group["deploymentIds"][0]]
        credential_name = deployment["credentialResolverRef"]["reference"]
        sent: list[httpx2.Request] = []

        def respond(request: httpx2.Request) -> httpx2.Response:
            sent.append(request)
            if dialect == "anthropic.messages":
                raw: dict[str, Any] = {
                    "id": "fixture",
                    "content": [{"type": "text", "text": "ok"}],
                    "stop_reason": "end_turn",
                    "usage": {"input_tokens": 3, "output_tokens": 2},
                }
            elif dialect == "google.generate-content":
                raw = {
                    "responseId": "fixture",
                    "candidates": [
                        {"content": {"parts": [{"text": "ok"}]}, "finishReason": "STOP"}
                    ],
                }
            elif dialect == "openai.responses":
                raw = {
                    "id": "fixture",
                    "status": "completed",
                    "output": [
                        {
                            "type": "message",
                            "role": "assistant",
                            "content": [{"type": "output_text", "text": "ok", "annotations": []}],
                        }
                    ],
                }
            else:
                raw = completion("ok")
            return httpx2.Response(200, json=raw)

        async with httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as client:
            async with ManagedEngine(
                credentials={credential_name: "fixture-key"}, http_client=client
            ) as router:
                response = await router.create(
                    {"model": group["publicModelId"], "input": "hi"}, CallOptions()
                )
                assert output_text(response) == "ok"
        assert len(sent) == 1
        body = json.loads(sent[0].content)
        if dialect == "anthropic.messages":
            assert body["max_tokens"] == deployment["limits"]["maxOutputTokens"]
            assert sent[0].headers["x-api-key"] == "fixture-key"
        elif dialect == "google.generate-content":
            assert "model" not in body
            assert sent[0].headers["x-goog-api-key"] == "fixture-key"
        else:
            assert sent[0].headers["authorization"] == "Bearer fixture-key"


async def test_self_sealed_authority_cannot_forge_reviewed_capabilities() -> None:
    from tokedex.catalogue import content_digest

    compiled = load_runtime()["compiled"]
    compiled["deploymentGroups"][0]["capabilities"].append("fixture.unreviewed-capability")
    compiled["contentDigest"] = content_digest(
        "compiled-provider-configuration.v1/content",
        {key: value for key, value in compiled.items() if key != "contentDigest"},
    )

    def unexpected(request: httpx2.Request) -> httpx2.Response:
        raise AssertionError("self-sealing cannot grant provider execution authority")

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(unexpected)) as client:
        with pytest.raises(ValueError, match="capability ceiling"):
            ManagedEngine(authority=compiled, http_client=client)


async def test_async_custom_credential_is_resolved_once_and_continuation_binds_actual_account() -> (
    None
):
    calls = 0
    sent: list[httpx2.Request] = []

    async def key() -> str:
        nonlocal calls
        calls += 1
        return "fixture-account-one" if calls == 1 else "fixture-account-two"

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(200, json=completion())

    model = RouterCustomModel("fixture-async-key", "http://127.0.0.1:9", api_key=key)
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={}, custom_models=[model], http_client=client
        ) as router:
            first = await router.create(
                {"model": model.model, "input": "one", "store": True}, CallOptions()
            )
            assert calls == 1 and sent[0].headers["authorization"] == "Bearer fixture-account-one"
            with pytest.raises(GatewayError, match="another provider account") as caught:
                await router.create(
                    {"model": model.model, "input": "two", "previousResponseId": first.id},
                    CallOptions(),
                )
            assert caught.value.kind == "PreviousResponseNotFound"
            assert calls == 2 and len(sent) == 1
