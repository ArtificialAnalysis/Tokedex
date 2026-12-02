"""The shared provider-routing vectors: id lists, order, follow-up retries and Retry-After."""

from __future__ import annotations

import json
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any, cast

import pytest
from tests.engine.support import ManagedEngine, install_invented_providers

from tokedex.codecs import gemini
from tokedex.codecs.canonical import CHAT
from tokedex.codecs.public import chat_completions_request, messages_request, responses_request
from tokedex.conformance.vectors import vectors_root
from tokedex.core.ir import request_dict
from tokedex.core.retry import parse_retry_after_milliseconds, parse_retry_after_ms
from tokedex.engine.follow_up import (
    MAX_NATIVE_CALLS_PER_REQUEST,
    RetryFailure,
    follow_up_retry_wait,
    is_follow_up_turn,
)
from tokedex.engine.provider_pin import (
    PROVIDER_ORDER_HEADER,
    PROVIDER_PIN_HEADER,
    ProviderNotServedError,
    ProviderPinError,
    call_provider_order,
    call_provider_pin,
    provider_order,
    provider_order_from_header,
    provider_pin,
    provider_pin_from_header,
)

Json = dict[str, Any]


def _vectors(name: str) -> Json:
    return cast(Json, json.loads((vectors_root() / "provider-routing" / name).read_text()))


GRAMMAR = _vectors("header-grammar.json")
ORDER = _vectors("order.json")
FOLLOW_UP_TURN = _vectors("follow-up-turn.json")
FOLLOW_UP_RETRY = _vectors("follow-up-retry.json")
RETRY_AFTER = _vectors("retry-after.json")

_PARSERS: dict[str, tuple[Callable[[str], object], Callable[[list[object]], object]]] = {
    PROVIDER_PIN_HEADER: (provider_pin_from_header, provider_pin),
    PROVIDER_ORDER_HEADER: (provider_order_from_header, provider_order),
}
_OPTIONS: dict[str, Callable[[Any], tuple[str, ...] | None]] = {
    PROVIDER_PIN_HEADER: lambda ids: call_provider_pin(ids, None),
    PROVIDER_ORDER_HEADER: lambda ids: call_provider_order(ids, None),
}


def _grammar_cases() -> list[Any]:
    return [
        pytest.param(case, header, id=f"{header}: {case['name']}")
        for case in GRAMMAR["cases"]
        for header in case.get("headers", GRAMMAR["headers"])
    ]


@pytest.mark.parametrize(("case", "header"), _grammar_cases())
def test_provider_id_list_case(case: Json, header: str) -> None:
    from_header, from_list = _PARSERS[header]
    expected = case["expected"]
    if "header" in case["input"]:
        value = case["input"]["header"]
        if expected.get("refused"):
            with pytest.raises(ProviderPinError) as refused:
                from_header(value)
            assert (refused.value.status, refused.value.param) == (400, header)
        else:
            assert from_header(value) == tuple(expected["ids"])
        return
    ids = case["input"]["list"]
    if expected.get("refused"):
        with pytest.raises(ProviderPinError) as refused:
            from_list(ids)
        assert refused.value.param == header
        # The SDK option refuses the same list locally, before anything is sent.
        with pytest.raises(ValueError):
            _OPTIONS[header](ids)
    else:
        assert from_list(ids) == tuple(expected["ids"])
        assert _OPTIONS[header](ids) == tuple(expected["ids"])


@pytest.mark.parametrize("case", ORDER["cases"], ids=lambda case: case["name"])
async def test_effective_order_case(case: Json, monkeypatch: pytest.MonkeyPatch) -> None:
    members = [(member["deploymentId"], member["providerId"]) for member in case["members"]]
    serving = {provider for _, provider in members}
    model = "fixture/order-vector"
    install_invented_providers(
        monkeypatch,
        {model: members},
        others=[provider for provider in case["known"] if provider not in serving],
    )
    order = None if case["order"] is None else tuple(case["order"])
    pin = None if case["pin"] is None else tuple(case["pin"])
    continuation = case["continuation"]
    expected = case["expected"]
    async with ManagedEngine(credentials={"OPENAI_API_KEY": "fixture-key"}) as engine:
        try:
            # The planning step a call takes; a bound continuation then tries its deployment.
            groups, _ = engine._plan(  # pyright: ignore[reportPrivateUsage]
                model, (CHAT,), pinned=continuation, pin=pin, order=order
            )
        except ProviderPinError as error:
            assert (expected.get("refused"), error.param) == ("unknown-provider", expected["param"])
            return
        except ProviderNotServedError as error:
            assert expected.get("refused") == "provider-not-served"
            assert (error.status, expected["param"]) == (422, PROVIDER_PIN_HEADER)
            return
        assert "refused" not in expected, "the case is refused"
        deployments = [
            key for key in groups[0]["deploymentIds"] if continuation is None or key == continuation
        ]
        assert deployments == expected["deployments"]


@pytest.mark.parametrize("case", FOLLOW_UP_TURN["canonical"], ids=lambda case: case["name"])
def test_follow_up_turn_case(case: Json) -> None:
    request = cast(Json, case["request"])
    assert (
        is_follow_up_turn(request, continuation=case.get("continuation", False)) is case["expected"]
    )


def _decode(dialect: str, model: str, body: Json) -> Json:
    if dialect == "openai.chat-completions":
        return chat_completions_request(body)
    if dialect == "openai.responses":
        return responses_request(body)
    if dialect == "anthropic.messages":
        return request_dict(messages_request(body))
    return gemini.decode_request(dict(body), model, False, False)


def _dialect_cases() -> list[Any]:
    return [
        pytest.param(
            group["clientDialectId"], case, id=f"{group['clientDialectId']}: {case['name']}"
        )
        for group in FOLLOW_UP_TURN["dialects"]
        for case in group["cases"]
    ]


@pytest.mark.parametrize(("dialect", "case"), _dialect_cases())
def test_follow_up_turn_through_a_dialect_case(dialect: str, case: Json) -> None:
    request = _decode(dialect, case["model"], json.loads(json.dumps(case["body"])))
    assert is_follow_up_turn(request) is case["expected"]


def test_the_native_call_cap_is_the_shared_one() -> None:
    assert FOLLOW_UP_RETRY["maxNativeCallsPerRequest"] == MAX_NATIVE_CALLS_PER_REQUEST


@pytest.mark.parametrize("case", FOLLOW_UP_RETRY["cases"], ids=lambda case: case["name"])
def test_follow_up_retry_case(case: Json) -> None:
    failure = case["failure"]
    wait = follow_up_retry_wait(
        operation=case["operation"],
        follow_up=case["followUp"],
        policy=case["policy"],
        tries_on_deployment=case["triesOnDeployment"],
        native_calls=case["nativeCalls"],
        committed=case["committed"],
        remaining_ms=case["remainingMs"],
        failure=RetryFailure(
            failure_class=failure["class"],
            status_code=failure.get("statusCode"),
            subkind=failure.get("subkind"),
            credential_fault=failure.get("credentialFault", False),
            signed_state_rejected=failure.get("signedStateRejected", False),
            retry_after_ms=failure.get("retryAfterMs"),
        ),
    )
    expected = case["expected"]
    if expected["action"] == "move-on":
        assert wait is None
    else:
        assert wait == expected["waitMs"]


@pytest.mark.parametrize("case", RETRY_AFTER["cases"], ids=lambda case: repr(case["value"]))
def test_retry_after_case(case: Json) -> None:
    now = datetime.fromtimestamp(RETRY_AFTER["now"] / 1000, UTC)
    assert parse_retry_after_ms(case["value"], now=lambda: now) == case["expectedMs"]


@pytest.mark.parametrize(
    "case", RETRY_AFTER["retryAfterMs"]["cases"], ids=lambda case: repr(case["value"])
)
def test_retry_after_ms_case(case: Json) -> None:
    assert parse_retry_after_milliseconds(case["value"]) == case["expectedMs"]
