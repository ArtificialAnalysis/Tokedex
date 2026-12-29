"""Public error data preserves attachment meaning and actual admission custody."""

from __future__ import annotations

from typing import Any

import httpx2
import pytest

import tokedex.core
import tokedex.core.ir
import tokedex.engine.runtime
import tokedex.providers.google
import tokedex.sdk as sdk


@pytest.mark.parametrize("kind", ["Network", "DocumentInput"])
def test_public_error_data_roundtrip_preserves_current_semantics(kind: str) -> None:
    if kind == "Network":
        wire: dict[str, Any] = {
            "kind": kind,
            "subkind": "Timeout",
            "provider": "fixture",
            "model": "fixture",
            "message": "private transport URL",
            "admittedFidelity": {
                "policy": "strict",
                "providerProfileId": "fixture",
                "fidelity": "native",
                "degradations": [],
            },
        }
        data = tokedex.core.NetworkErrorData.model_validate(wire)
    else:
        wire = {
            "kind": kind,
            "reason": "unsupported-type",
            "subkind": "InvalidDocument",
            "message": "private image URL",
            "attachment": "image",
            "path": "$.input[0]",
        }
        data = tokedex.core.DocumentInputErrorData.model_validate(wire)
    error = tokedex.core.materialize_router_error(data)
    extracted = tokedex.core.extract_router_error_data(error)
    assert extracted is not None
    assert extracted.model_dump(by_alias=True, exclude_unset=True) == wire
    if kind == "DocumentInput":
        assert tokedex.core.client_safe_error_message(error) == (
            "the image at $.input[0] is not a PNG, JPEG, GIF or WebP image"
        )
    else:
        assert tokedex.core.client_safe_error_message(error) == "upstream network failure: Timeout"


@pytest.mark.parametrize("operation", ["respond", "stream", "count"])
@pytest.mark.parametrize("failure", ["transport", "abort", "admission"])
async def test_error_fidelity_records_only_the_executed_provider_boundary(
    operation: str, failure: str
) -> None:
    dispatches = 0
    decisions: list[tokedex.core.ir.FidelityDecision] = []
    cancel = tokedex.core.CancelToken()

    def upstream(request: httpx2.Request) -> httpx2.Response:
        nonlocal dispatches
        dispatches += 1
        raise httpx2.ReadTimeout("private transport URL", request=request)

    def admitted(decision: tokedex.core.ir.FidelityDecision) -> None:
        decisions.append(decision)
        if failure == "abort":
            cancel.abort()
        elif failure == "admission":
            raise tokedex.core.NetworkError(
                tokedex.core.NetworkErrorData.model_validate(
                    {
                        "subkind": "Timeout",
                        "provider": "fixture",
                        "model": "fixture",
                        "message": "veto",
                        "admittedFidelity": {
                            "policy": "best_effort",
                            "providerProfileId": "forged",
                            "fidelity": "native",
                            "degradations": [],
                        },
                    }
                )
            )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = tokedex.providers.google.google(
            api_key="obvious-fixture-key", http_client=client
        )
        router = tokedex.core.create_router(
            routes=[tokedex.core.Route(provider=provider, model="invented-fixture")],
            retries=tokedex.core.RetryPolicy(max_attempts=1),
        )
        options = tokedex.core.ResponseCallOptions(cancel=cancel, admit_fidelity=admitted)
        request = {"model": "caller", "input": "hello"}
        if operation == "count" and failure == "transport":
            result = await tokedex.core.count_input_tokens(router, request, options)
            assert result["estimated"] is True
        else:
            with pytest.raises(tokedex.core.NetworkError) as caught:
                if operation == "respond":
                    await tokedex.core.respond(router, request, options)
                elif operation == "stream":
                    async for _ in tokedex.core.stream_response(router, request, options):
                        pytest.fail("a failed request must not emit output")
                else:
                    await tokedex.core.count_input_tokens(router, request, options)
            data = tokedex.core.extract_router_error_data(caught.value)
            assert isinstance(data, tokedex.core.NetworkErrorData)
            if failure == "transport":
                assert data.admitted_fidelity == decisions[0].model_dump(
                    by_alias=True, exclude_unset=True
                )
            else:
                assert "admittedFidelity" not in data.model_dump(by_alias=True, exclude_unset=True)
    assert len(decisions) == 1
    assert dispatches == (1 if failure == "transport" else 0)


@pytest.mark.parametrize("value", [0, 7, -1, 1.5, 2**53])
async def test_public_counter_validates_the_native_result_after_admission(value: Any) -> None:
    async def unused(
        request: tokedex.core.ChatRequest, ctx: tokedex.core.RequestContext
    ) -> tokedex.core.ChatResponse:
        pytest.fail("token counting must not invoke chat")

    async def count(
        request: tokedex.core.ir.CanonicalResponseRequest, ctx: tokedex.core.RequestContext
    ) -> Any:
        return value

    provider = tokedex.core.define_provider(
        name="fixture", capabilities=(), chat=unused, count_input_tokens=count
    )
    router = tokedex.core.create_router(
        routes=[tokedex.core.Route(provider=provider, model="fixture")]
    )
    if value in (0, 7):
        result = await tokedex.core.count_input_tokens(
            router, {"model": "caller", "input": "hello"}
        )
        assert result["inputTokens"] == value and result["estimated"] is False
    else:
        with pytest.raises(tokedex.core.ServerError) as caught:
            await tokedex.core.count_input_tokens(router, {"model": "caller", "input": "hello"})
        assert caught.value.data.invalid_response is True
        assert caught.value.data.admitted_fidelity is not None
        assert caught.value.data.admitted_fidelity["policy"] == "best_effort"


async def test_counter_admission_refusal_stays_a_request_refusal() -> None:
    dispatches = 0

    def unexpected(request: httpx2.Request) -> httpx2.Response:
        nonlocal dispatches
        dispatches += 1
        pytest.fail("an unsupported image must fail before token-count dispatch")

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(unexpected)) as client:
        provider = tokedex.providers.google.google(
            api_key="obvious-fixture-key", http_client=client
        )
        router = tokedex.core.create_router(
            routes=[tokedex.core.Route(provider=provider, model="invented-fixture")]
        )
        with pytest.raises(tokedex.core.ir.FidelityError) as caught:
            await tokedex.core.count_input_tokens(
                router,
                {
                    "model": "caller",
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
            )
    assert caught.value.phase == "request" and caught.value.issues
    assert dispatches == 0


@pytest.mark.parametrize("streamed", [False, True])
@pytest.mark.parametrize("failure", ["transport", "abort", "admission"])
async def test_compiled_error_fidelity_uses_its_actual_admitted_candidate(
    streamed: bool, failure: str
) -> None:
    dispatches = 0
    selected: list[tokedex.core.ir.FidelityDecision] = []
    cancel = tokedex.core.CancelToken()

    def upstream(request: httpx2.Request) -> httpx2.Response:
        nonlocal dispatches
        dispatches += 1
        raise httpx2.ReadTimeout("private transport URL", request=request)

    def admitted(decision: tokedex.core.ir.FidelityDecision) -> None:
        selected.append(decision)
        if failure == "abort":
            cancel.abort()
        elif failure == "admission":
            raise tokedex.core.NetworkError(
                tokedex.core.NetworkErrorData(
                    subkind="Timeout",
                    provider="fixture",
                    model="fixture",
                    message="veto",
                    admitted_fidelity={
                        "policy": "best_effort",
                        "providerProfileId": "forged",
                        "fidelity": "native",
                        "degradations": [],
                    },
                )
            )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with sdk.AsyncRouter(
            credentials={},
            http_client=client,
            custom_models=[sdk.RouterCustomModel("fixture-custom", "http://127.0.0.1:9")],
        ) as router:
            options = tokedex.engine.runtime.CallOptions(
                cancel=cancel, on_fidelity_decision=admitted
            )
            with pytest.raises(tokedex.core.NetworkError) as caught:
                if streamed:
                    async for _ in router.chat.completions.stream(
                        model="fixture-custom",
                        messages=[{"role": "user", "content": "hello"}],
                        cancel=options.cancel,
                        on_fidelity_decision=options.on_fidelity_decision,
                    ):
                        pytest.fail("a failed provider must not emit a response")
                else:
                    await router.chat.completions.create(
                        model="fixture-custom",
                        messages=[{"role": "user", "content": "hello"}],
                        cancel=options.cancel,
                        on_fidelity_decision=options.on_fidelity_decision,
                    )
    assert len(selected) == 1
    assert dispatches == (1 if failure == "transport" else 0)
    data = tokedex.core.extract_router_error_data(caught.value)
    assert isinstance(data, tokedex.core.NetworkErrorData)
    if failure == "transport":
        assert data.admitted_fidelity == selected[0].model_dump(by_alias=True, exclude_unset=True)
    else:
        assert "admittedFidelity" not in data.model_dump(by_alias=True, exclude_unset=True)


@pytest.mark.parametrize("kind", ["Provider", "Network"])
@pytest.mark.parametrize(
    "decision",
    [
        None,
        {"forged": "value"},
        {
            "policy": "strict",
            "providerProfileId": "fixture",
            "fidelity": "native",
            "degradations": [],
        },
    ],
)
def test_public_error_extraction_drops_only_malformed_admission_metadata(
    kind: str,
    decision: dict[str, Any] | None,
) -> None:
    if kind == "Provider":
        original = tokedex.core.ProviderErrorData(
            subkind="ServerError", provider="fixture", model="fixture", message="fixture"
        )
    else:
        original = tokedex.core.NetworkErrorData(
            subkind="Timeout", provider="fixture", model="fixture", message="fixture"
        )
    data = original.model_copy(update={"admitted_fidelity": decision})
    error = tokedex.core.materialize_router_error(data)
    extracted = tokedex.core.extract_router_error_data(error)
    assert isinstance(extracted, type(original))
    valid = decision is not None and "policy" in decision
    wire = extracted.model_dump(by_alias=True, exclude_none=True)
    assert ("admittedFidelity" in wire) is valid
    if valid:
        assert wire["admittedFidelity"] == decision
    assert data.admitted_fidelity == decision


@pytest.mark.parametrize("operation", ["respond", "stream", "count"])
@pytest.mark.parametrize("phase", ["analysis", "preparation"])
async def test_local_request_failures_cannot_borrow_a_previous_admission(
    operation: str,
    phase: str,
) -> None:
    executions = 0
    forged: dict[str, Any] = {
        "policy": "best_effort",
        "providerProfileId": "unrelated-previous-provider",
        "fidelity": "native",
        "degradations": [],
    }

    def fail() -> None:
        raise tokedex.core.NetworkError(
            tokedex.core.NetworkErrorData(
                subkind="Timeout",
                provider="fixture",
                model="fixture",
                message="local callback",
                admitted_fidelity=forged,
            )
        )

    async def chat(
        request: tokedex.core.ChatRequest, ctx: tokedex.core.RequestContext
    ) -> tokedex.core.ChatResponse:
        nonlocal executions
        executions += 1
        pytest.fail("local request refusal must precede provider execution")

    def analyze(
        request: tokedex.core.ir.CanonicalResponseRequest,
        policy: tokedex.core.ir.FidelityPolicy,
    ) -> Any:
        if phase == "analysis":
            fail()
        return {"issues": []}

    def prepare(
        request: tokedex.core.ir.CanonicalResponseRequest, route: tokedex.core.Route
    ) -> tokedex.core.ir.CanonicalResponseRequest:
        if phase == "preparation":
            fail()
        return request

    provider = tokedex.core.define_provider(
        name="fixture", capabilities=(), chat=chat, analyze_request=analyze
    )
    router = tokedex.core.create_router(
        routes=[tokedex.core.Route(provider=provider, model="fixture")]
    )
    options = tokedex.core.ResponseCallOptions(prepare_candidate_request=prepare)
    with pytest.raises(tokedex.core.NetworkError) as caught:
        if operation == "respond":
            await tokedex.core.respond(router, {"model": "caller", "input": "hello"}, options)
        elif operation == "stream":
            async for _ in tokedex.core.stream_response(
                router, {"model": "caller", "input": "hello"}, options
            ):
                pytest.fail("local request refusal must precede public output")
        else:
            await tokedex.core.count_input_tokens(
                router, {"model": "caller", "input": "hello"}, options
            )
    assert "admittedFidelity" not in caught.value.data.model_dump(by_alias=True, exclude_none=True)
    assert executions == 0
