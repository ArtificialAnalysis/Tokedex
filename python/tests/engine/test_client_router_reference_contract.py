"""The SDK Router matches the TypeScript reference wherever a caller can observe it."""

from __future__ import annotations

import json
from typing import Any

import httpx2
import pytest
from tests.engine.support import ManagedEngine

from tokedex.catalogue import load_runtime, single_wire_operation
from tokedex.catalogue.resolved_routers import load_installed_resolved_router_rows
from tokedex.codecs.input_sources import inline_data_urls
from tokedex.core.errors import ProviderError, ProviderErrorData, upstream_error_body
from tokedex.core.ir import CanonicalValidationError
from tokedex.core.types import ChatRequest
from tokedex.engine import (
    GatewayError,
    create_in_memory_continuation_lease_store,
    create_in_memory_response_continuation_store,
)
from tokedex.engine.chat_lane import helper_lane
from tokedex.engine.runtime import CallDeadline, CallOptions, CompiledEngine
from tokedex.engine.state import InMemoryResponseContinuationStore, StoredContinuation
from tokedex.sdk import RouterContinuationOptions, RouterCustomModel

DAY_SECONDS = 24 * 60 * 60


def any_key(name: str) -> str | None:
    return None if name.endswith("_WORKLOAD_IDENTITY") else "fixture-key"


def completion(text: str = "hello") -> dict[str, Any]:
    return {
        "id": "upstream-response",
        "choices": [{"message": {"role": "assistant", "content": text}, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
    }


def recording_client(sent: list[httpx2.Request]) -> httpx2.AsyncClient:
    def respond(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(200, json=completion())

    return httpx2.AsyncClient(transport=httpx2.MockTransport(respond))


@pytest.fixture
def local() -> RouterCustomModel:
    return RouterCustomModel("fixture-local", "http://127.0.0.1:9", upstream_model="wire-model")


async def test_responses_turn_is_stored_unless_the_caller_opts_out(
    local: RouterCustomModel,
) -> None:
    sent: list[httpx2.Request] = []
    async with recording_client(sent) as client:
        async with ManagedEngine(
            credentials={}, custom_models=[local], http_client=client
        ) as router:
            first = await router.create({"model": local.model, "input": "first"}, CallOptions())
            await router.create(
                {"model": local.model, "input": "next", "previousResponseId": first.id},
                CallOptions(),
            )
            history = json.loads(sent[-1].content)["messages"]
            assert [message["role"] for message in history] == ["user", "assistant", "user"]

            refused = await router.create(
                {"model": local.model, "input": "first", "store": False}, CallOptions()
            )
            with pytest.raises(GatewayError, match="not found"):
                await router.create(
                    {"model": local.model, "input": "next", "previousResponseId": refused.id},
                    CallOptions(),
                )


async def test_streamed_responses_turn_is_stored_by_default(local: RouterCustomModel) -> None:
    packets: list[dict[str, Any]] = [
        {
            "id": "upstream-response",
            "choices": [{"index": 0, "delta": {"role": "assistant", "content": "hello"}}],
        },
        {
            "id": "upstream-response",
            "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
        },
    ]
    body = "".join(f"data: {json.dumps(packet)}\n\n" for packet in packets) + "data: [DONE]\n\n"
    sent: list[httpx2.Request] = []

    def respond(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        if json.loads(request.content).get("stream"):
            return httpx2.Response(200, text=body, headers={"content-type": "text/event-stream"})
        return httpx2.Response(200, json=completion())

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as client:
        async with ManagedEngine(
            credentials={}, custom_models=[local], http_client=client
        ) as router:
            response_id = ""
            async for event in router.stream(
                {"model": local.model, "input": "first"}, CallOptions()
            ):
                if event.type == "response.completed":
                    assert event.response is not None
                    response_id = event.response.id
            assert response_id
            await router.create(
                {"model": local.model, "input": "next", "previousResponseId": response_id},
                CallOptions(),
            )
            assert len(json.loads(sent[-1].content)["messages"]) == 3


@pytest.mark.parametrize(
    ("elapsed", "resumes"), [(DAY_SECONDS - 1, True), (DAY_SECONDS + 1, False)]
)
async def test_a_stored_turn_is_retained_for_a_day(
    local: RouterCustomModel, elapsed: int, resumes: bool
) -> None:
    clock = [1_000.0]
    sent: list[httpx2.Request] = []
    async with recording_client(sent) as client:
        async with ManagedEngine(
            credentials={}, custom_models=[local], http_client=client, now=lambda: clock[0]
        ) as router:
            first = await router.create({"model": local.model, "input": "first"}, CallOptions())
            clock[0] += elapsed
            follow = {"model": local.model, "input": "next", "previousResponseId": first.id}
            if resumes:
                await router.create(follow, CallOptions())
            else:
                with pytest.raises(GatewayError, match="not found"):
                    await router.create(follow, CallOptions())


class RecordingStore(InMemoryResponseContinuationStore):
    def __init__(self) -> None:
        super().__init__()
        self.committed: list[StoredContinuation] = []

    async def commit(self, record: StoredContinuation) -> None:
        self.committed.append(record)
        await super().commit(record)


def recording_continuation(store: RecordingStore) -> RouterContinuationOptions:
    return RouterContinuationOptions(
        store=store,
        lease_store=create_in_memory_continuation_lease_store(),
        owner_key="fixture-owner",
    )


async def test_chat_on_the_chat_dialect_stores_no_turn(local: RouterCustomModel) -> None:
    sent: list[httpx2.Request] = []
    store = RecordingStore()
    async with recording_client(sent) as client:
        async with ManagedEngine(
            credentials={},
            custom_models=[local],
            http_client=client,
            continuation=recording_continuation(store),
        ) as router:
            await helper_lane(
                router,
                ChatRequest.model_validate(
                    {"model": local.model, "messages": [{"role": "user", "content": "first"}]}
                ).model,
                CallOptions(),
                deadline=CallDeadline(None, None),
            ).chat(
                ChatRequest.model_validate(
                    {"model": local.model, "messages": [{"role": "user", "content": "first"}]}
                ),
                None,
            )
            assert store.committed == []
            await router.create({"model": local.model, "input": "next"}, CallOptions())
            assert len(store.committed) == 1


def _native_responses_model() -> str:
    groups = load_runtime()["compiled"]["deploymentGroups"]
    return next(
        group["publicModelId"]
        for group in groups
        if group["enabled"]
        and group.get("addressable") is not False
        and group["clientDialectId"] == "openai.responses"
        and single_wire_operation(group)["providerDialectId"] == "openai.responses"
        and group["continuationPolicyId"] == "preserve-provider-state"
    )


async def test_chat_landing_on_the_responses_dialect_stores_its_turn() -> None:
    model = _native_responses_model()
    store = RecordingStore()

    def respond(request: httpx2.Request) -> httpx2.Response:
        assert request.url.path.endswith("/responses")
        return httpx2.Response(
            200,
            json={
                "id": "provider-1",
                "status": "completed",
                "output": [
                    {
                        "type": "message",
                        "id": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": "hello"}],
                    }
                ],
                "usage": {"input_tokens": 3, "output_tokens": 2, "total_tokens": 5},
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as client:
        async with ManagedEngine(
            credentials=any_key,
            http_client=client,
            continuation=recording_continuation(store),
        ) as router:
            await helper_lane(
                router,
                model,
                CallOptions(),
                deadline=CallDeadline(None, None),
                client_dialect_id="openai.responses",
            ).chat(
                ChatRequest.model_validate(
                    {"model": model, "messages": [{"role": "user", "content": "first"}]}
                ),
                None,
            )
    assert [record.provider_response_id for record in store.committed] == ["provider-1"]


async def test_models_lists_groups_then_model_groups_then_custom_models() -> None:
    custom = [
        RouterCustomModel("fixture-zz", "http://127.0.0.1:9"),
        RouterCustomModel("fixture-aa", "http://127.0.0.1:9"),
    ]
    from tokedex import AsyncRouter

    async with AsyncRouter(credentials=any_key, custom_models=custom) as router:
        listed = list(dict.fromkeys(row.id for row in await router.models.list()))
    assert listed[-2:] == ["fixture-zz", "fixture-aa"]
    from tokedex.catalogue import load_provider_facts

    runtime = load_runtime()
    compiled = runtime["compiled"]
    resolved = load_installed_resolved_router_rows(runtime, load_provider_facts())
    groups = compiled.get("modelGroups", [])
    if resolved is not None:
        groups = [row for row in groups if not row["publicModelId"].startswith("aa/")] + resolved
    catalogue = listed[:-2]
    model_groups = {group["publicModelId"] for group in groups if group["enabled"]}
    positions = [catalogue.index(model) for model in model_groups if model in catalogue]
    assert positions, "the installed catalogue lists a ModelGroup"
    assert sorted(positions) == list(range(len(catalogue) - len(positions), len(catalogue)))


def test_a_malformed_data_url_stays_a_url_source() -> None:
    source = {"type": "url", "url": "data:image/png,not-base64"}
    request = {
        "input": [
            {
                "type": "message",
                "role": "user",
                "content": [{"type": "input_image", "source": source}],
            }
        ]
    }
    assert inline_data_urls(request)["input"][0]["content"][0]["source"] == source


@pytest.mark.parametrize(
    "fields",
    [
        {"subkind": "Authentication", "status_code": 401},
        {"subkind": "PermissionDenied", "status_code": 403},
        {"subkind": "BadRequest", "status_code": 400, "credential_fault": True},
        {"subkind": "BadRequest", "status_code": 402},
        {"subkind": "BadRequest", "status_code": 412},
    ],
)
def test_a_refused_credential_or_account_can_fall_back(fields: dict[str, Any]) -> None:
    error = ProviderError(ProviderErrorData(provider="p", model="m", message="no", **fields))
    assert CompiledEngine._failure(error) == "provider-unavailable"  # pyright: ignore[reportPrivateUsage]


def test_an_invalid_response_is_not_a_provider_outage() -> None:
    error = ProviderError(
        ProviderErrorData(
            provider="p",
            model="m",
            message="no",
            subkind="ServerError",
            status_code=401,
            invalid_response=True,
        )
    )
    assert CompiledEngine._failure(error) != "provider-unavailable"  # pyright: ignore[reportPrivateUsage]


def test_an_ordinary_refusal_stays_with_the_caller() -> None:
    error = ProviderError(
        ProviderErrorData(
            provider="p", model="m", message="no", subkind="BadRequest", status_code=400
        )
    )
    assert CompiledEngine._failure(error) != "provider-unavailable"  # pyright: ignore[reportPrivateUsage]


@pytest.mark.parametrize("model", ["", "   ", "aa/fixture", "fixture-dup"])
def test_a_custom_id_is_refused_when_blank_reserved_or_repeated(model: str) -> None:
    custom = [
        RouterCustomModel("fixture-dup", "http://127.0.0.1:9"),
        RouterCustomModel(model, "http://127.0.0.1:9"),
    ]
    with pytest.raises(ValueError, match="collides"):
        ManagedEngine(credentials={}, custom_models=custom)


def test_a_custom_id_cannot_shadow_a_catalogue_model() -> None:
    served = load_runtime()["compiled"]["deploymentGroups"][0]["publicModelId"]
    with pytest.raises(ValueError, match="collides"):
        ManagedEngine(
            credentials={}, custom_models=[RouterCustomModel(served, "http://127.0.0.1:9")]
        )


@pytest.mark.parametrize(
    "base_url",
    [
        "ftp://127.0.0.1:9",
        "http://user:secret@127.0.0.1:9",
        "http://127.0.0.1:9?key=value",
        "http://127.0.0.1:9#fragment",
    ],
)
def test_a_custom_base_url_must_be_a_plain_http_server(base_url: str) -> None:
    custom = [RouterCustomModel("fixture-local", base_url)]
    with pytest.raises(ValueError, match="base_url"):
        ManagedEngine(credentials={}, custom_models=custom)


@pytest.mark.parametrize(
    ("base_url", "dispatched"),
    [
        ("http://127.0.0.1:9", "http://127.0.0.1:9/v1/chat/completions"),
        ("http://127.0.0.1:9/", "http://127.0.0.1:9/v1/chat/completions"),
        ("http://127.0.0.1:9/v1", "http://127.0.0.1:9/v1/chat/completions"),
        ("http://127.0.0.1:9/v1/", "http://127.0.0.1:9/v1/chat/completions"),
        ("http://127.0.0.1:9/api/v1", "http://127.0.0.1:9/api/v1/chat/completions"),
        ("http://v1", "http://v1/v1/chat/completions"),
    ],
)
async def test_a_custom_server_is_named_by_its_host_and_path(
    base_url: str, dispatched: str
) -> None:
    model = RouterCustomModel("fixture-local", base_url)
    sent: list[httpx2.Request] = []
    async with recording_client(sent) as client:
        async with ManagedEngine(
            credentials={}, custom_models=[model], http_client=client
        ) as router:
            await router.create({"model": model.model, "input": "hello"}, CallOptions())
    assert str(sent[0].url) == dispatched


async def test_routers_naming_one_server_two_ways_share_its_stored_turns() -> None:
    store = create_in_memory_response_continuation_store()
    leases = create_in_memory_continuation_lease_store()
    continuation = RouterContinuationOptions(store=store, lease_store=leases, owner_key="owner")
    sent: list[httpx2.Request] = []
    async with recording_client(sent) as client:
        async with ManagedEngine(
            credentials={},
            custom_models=[RouterCustomModel("fixture-local", "http://127.0.0.1:9/v1")],
            http_client=client,
            continuation=continuation,
        ) as first_router:
            first = await first_router.create(
                {"model": "fixture-local", "input": "first"}, CallOptions()
            )
        async with ManagedEngine(
            credentials={},
            custom_models=[RouterCustomModel("fixture-local", "http://127.0.0.1:9")],
            http_client=client,
            continuation=continuation,
        ) as second_router:
            await second_router.create(
                {"model": "fixture-local", "input": "next", "previousResponseId": first.id},
                CallOptions(),
            )
    assert len(json.loads(sent[-1].content)["messages"]) == 3


async def test_a_stored_turn_from_another_model_is_not_found(local: RouterCustomModel) -> None:
    other = RouterCustomModel("fixture-other", "http://127.0.0.1:9", upstream_model="wire-model")
    sent: list[httpx2.Request] = []
    async with recording_client(sent) as client:
        async with ManagedEngine(
            credentials={}, custom_models=[local, other], http_client=client
        ) as router:
            first = await router.create({"model": local.model, "input": "one"}, CallOptions())
            with pytest.raises(GatewayError) as caught:
                await router.create(
                    {"model": other.model, "input": "two", "previousResponseId": first.id},
                    CallOptions(),
                )
    assert caught.value.kind == "PreviousResponseNotFound"
    assert len(sent) == 1


async def test_a_stored_turn_from_a_removed_deployment_is_not_found() -> None:
    continuation = RouterContinuationOptions(
        store=create_in_memory_response_continuation_store(),
        lease_store=create_in_memory_continuation_lease_store(),
        owner_key="owner",
    )
    sent: list[httpx2.Request] = []
    async with recording_client(sent) as client:
        async with ManagedEngine(
            credentials={},
            custom_models=[RouterCustomModel("fixture-local", "http://127.0.0.1:9")],
            http_client=client,
            continuation=continuation,
        ) as first_router:
            first = await first_router.create(
                {"model": "fixture-local", "input": "first"}, CallOptions()
            )
        async with ManagedEngine(
            credentials={},
            custom_models=[RouterCustomModel("fixture-local", "http://127.0.0.1:8")],
            http_client=client,
            continuation=continuation,
        ) as second_router:
            with pytest.raises(GatewayError) as caught:
                await second_router.create(
                    {"model": "fixture-local", "input": "next", "previousResponseId": first.id},
                    CallOptions(),
                )
    assert caught.value.kind == "PreviousResponseNotFound"
    assert len(sent) == 1


async def test_an_unlisted_custom_model_stays_callable() -> None:
    hidden = RouterCustomModel("fixture-hidden", "http://127.0.0.1:9", listed=False)
    sent: list[httpx2.Request] = []
    async with recording_client(sent) as client:
        async with ManagedEngine(
            credentials={}, custom_models=[hidden], http_client=client
        ) as router:
            assert router.models() == []
            await router.create({"model": hidden.model, "input": "hello"}, CallOptions())
            assert len(sent) == 1


@pytest.mark.parametrize(
    ("options", "message"),
    [
        (
            {"store": create_in_memory_response_continuation_store(), "owner_key": "owner"},
            "together",
        ),
        (
            {"lease_store": create_in_memory_continuation_lease_store(), "owner_key": "owner"},
            "together",
        ),
        (
            {
                "store": create_in_memory_response_continuation_store(),
                "lease_store": create_in_memory_continuation_lease_store(),
            },
            "owner_key",
        ),
        ({"ttl_ms": 0}, "ttl_ms"),
    ],
)
def test_shared_continuation_options_are_refused_when_incomplete(
    options: dict[str, Any], message: str
) -> None:
    with pytest.raises(ValueError, match=message):
        ManagedEngine(credentials={}, continuation=RouterContinuationOptions(**options))


async def test_a_blank_model_refuses_before_dispatch(local: RouterCustomModel) -> None:
    sent: list[httpx2.Request] = []
    async with recording_client(sent) as client:
        async with ManagedEngine(
            credentials={}, custom_models=[local], http_client=client
        ) as router:
            for model in ("", "   "):
                with pytest.raises((CanonicalValidationError, GatewayError)):
                    await router.create({"model": model, "input": "hello"}, CallOptions())
            assert sent == []


@pytest.mark.parametrize(
    "implementation,status,error,expected",
    [
        ("openai.direct", 400, {"code": "context_length_exceeded"}, True),
        ("openai.direct", 400, {"message": "context_length_exceeded"}, False),
        ("openai.direct", 422, {"code": "context_length_exceeded"}, False),
        ("fixture.compatible", 400, {"code": "context_length_exceeded"}, False),
        (
            "google.direct",
            400,
            {
                "status": "INVALID_ARGUMENT",
                "message": (
                    "The input token count (12) exceeds the maximum number of tokens allowed (11)."
                ),
            },
            True,
        ),
        ("google.direct", 400, {"status": "INVALID_ARGUMENT", "message": "too many tokens"}, False),
    ],
)
def test_context_fallback_requires_the_direct_binding_and_its_own_400_signal(
    implementation: str, status: int, error: dict[str, str], expected: bool
) -> None:
    data = ProviderErrorData(
        subkind="ContextWindowExceeded",
        provider="fixture",
        model="fixture",
        message="context window exceeded",
        status_code=status,
        provider_type=error.get("status"),
        upstream=upstream_error_body(status, json.dumps({"error": error})),
    )
    classification = CompiledEngine._failure(  # pyright: ignore[reportPrivateUsage]
        ProviderError(data), {"trustedImplementationId": implementation}
    )
    assert (classification == "context-length-exceeded") == expected
