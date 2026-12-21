"""A pin refusal recommends only providers that would serve the request as sent.

A provider the refusal names has a key here and admits the request, the same admission the
walk applies, so following its advice never meets that provider's own refusal. With none, the
refusal says what the providers that have keys refuse. A member's admission names every
setting it refuses in one refusal. The TypeScript reference is the engine's
``compiled-groups.test.ts``.
"""

from __future__ import annotations

import json
from collections.abc import Collection
from typing import Any

import httpx2
import pytest
from tests.engine.support import ManagedEngine, grant_degradation, install_invented_providers

from tokedex.core.ir import FidelityError
from tokedex.engine.provider_pin import ProviderNotServedError
from tokedex.engine.runtime import CallOptions

Json = dict[str, Any]
MODEL = "fixture/pinned"
TOOLS: list[Json] = [{"type": "function", "name": "lookup", "parameters": {"type": "object"}}]
FORCED: Json = {"model": MODEL, "input": "hi", "tools": TOOLS, "toolChoice": "required"}
FORCED_CHOICE_PIN = "pin-reasoning-effort-none-with-forced-tool-choice"
FORCED_CHOICE_REPORT = "provider.degradation.openai.chat_forced_tool_choice_reasoning_effort_none"


def install(
    monkeypatch: pytest.MonkeyPatch, members: list[tuple[str, str]], refusing: Collection[str]
) -> Json:
    """Serve ``MODEL`` on ``members``; those in ``refusing`` cannot honour a required choice."""
    authority = install_invented_providers(monkeypatch, {MODEL: members})
    for deployment in authority["deployments"]:
        if deployment["deploymentId"] in refusing:
            unbind(deployment, "chat.tools.required-choice")
    return authority


def unbind(deployment: Json, contract: str) -> None:
    """Leave a member without its binding of one classified control, so it refuses that control."""
    for operation in deployment["operations"]:
        operation["effectiveBehaviorBindings"] = [
            binding
            for binding in operation["effectiveBehaviorBindings"]
            if binding["behaviorContractId"] != contract
        ]


async def refusal(
    monkeypatch: pytest.MonkeyPatch, ready: Collection[str], request: Json, options: CallOptions
) -> Exception:
    """The error a call raises with only the ``ready`` deployments keyed; nothing is sent."""
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(500)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        async with ManagedEngine(
            credentials={"OPENAI_API_KEY": "fixture"}, http_client=client
        ) as engine:

            def keyed(deployment: Json) -> bool:
                return deployment["deploymentId"] in ready

            monkeypatch.setattr(engine, "deployment_ready", keyed)
            with pytest.raises((ProviderNotServedError, FidelityError)) as raised:
                await engine.create(request, options)
    assert sent == [], "a refused call reaches no provider"
    return raised.value


async def test_a_pin_without_a_key_recommends_no_provider_that_refuses_the_request(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    install(monkeypatch, [("refuser-1", "beta"), ("keyless-1", "gamma")], refusing={"refuser-1"})
    error = await refusal(monkeypatch, {"refuser-1"}, FORCED, CallOptions(providers=("gamma",)))
    assert isinstance(error, ProviderNotServedError)
    assert error.requested == ("gamma",)
    assert error.providers == ()
    message = str(error)
    assert message.startswith(
        "gamma is not configured here: no ready provider key. "
        "Providers that can serve it here: none. "
        "The providers configured here refuse it as sent: "
    )
    assert "$.toolChoice" in message


async def test_a_pin_recommends_only_the_keyed_providers_that_admit_the_request(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    install(
        monkeypatch,
        [("admitter-1", "alpha"), ("refuser-1", "beta"), ("keyless-1", "gamma")],
        refusing={"refuser-1"},
    )
    ready = {"admitter-1", "refuser-1"}
    forced = await refusal(monkeypatch, ready, FORCED, CallOptions(providers=("gamma",)))
    assert isinstance(forced, ProviderNotServedError)
    assert forced.providers == ("alpha",)
    assert str(forced) == (
        "gamma is not configured here: no ready provider key. "
        "Providers that can serve it here: alpha."
    )
    # Without the forced choice both keyed providers serve it, so both are named.
    plain = await refusal(
        monkeypatch,
        ready,
        {"model": MODEL, "input": "hi", "tools": TOOLS},
        CallOptions(providers=("gamma",)),
    )
    assert isinstance(plain, ProviderNotServedError)
    assert plain.providers == ("alpha", "beta")


async def test_a_pin_to_a_keyed_member_that_refuses_raises_that_members_refusal(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    install(monkeypatch, [("refuser-1", "beta"), ("keyless-1", "gamma")], refusing={"refuser-1"})
    error = await refusal(monkeypatch, {"refuser-1"}, FORCED, CallOptions(providers=("beta",)))
    assert isinstance(error, FidelityError)
    assert [issue.path for issue in error.issues] == ["$.toolChoice"]


def forced_choice_effort(authority: Json) -> None:
    """Every member of ``MODEL`` takes a forced tool choice only with reasoning effort none."""
    grant_degradation(
        authority,
        authority["deploymentGroups"][0],
        {
            "degradationId": FORCED_CHOICE_PIN,
            "operationId": "chat.completions",
            "defaultEligible": False,
            "when": {
                "semanticFeatureId": "advisory.reasoning-effort",
                "canonicalPath": "$.reasoning.effort",
            },
            "action": "approximate",
            "semanticClass": "advisory",
            "resultContract": {
                "kind": "reported-degradation",
                "reportCode": FORCED_CHOICE_REPORT,
            },
        },
    )


@pytest.mark.parametrize(
    ("refused_control", "request_fields", "paths"),
    [
        (
            "chat.tools.parallel-calls-disabled",
            {"toolChoice": "required", "parallelToolCalls": False},
            ["$.parallelToolCalls", "$.reasoning.effort"],
        ),
        (
            "chat.output.json-object",
            {"toolChoice": "required", "text": {"format": {"type": "json_object"}}},
            ["$.text.format.type", "$.reasoning.effort"],
        ),
    ],
)
async def test_a_strict_refusal_names_every_setting_the_member_refuses(
    monkeypatch: pytest.MonkeyPatch,
    refused_control: str,
    request_fields: Json,
    paths: list[str],
) -> None:
    authority = install_invented_providers(monkeypatch, {MODEL: [("refuser-1", "beta")]})
    unbind(authority["deployments"][0], refused_control)
    forced_choice_effort(authority)
    request = {
        "model": MODEL,
        "input": "hi",
        "tools": TOOLS,
        "reasoning": {"effort": "high"},
        **request_fields,
    }
    error = await refusal(monkeypatch, {"refuser-1"}, request, CallOptions(fidelity="strict"))
    assert isinstance(error, FidelityError)
    assert [issue.path for issue in error.issues] == paths
    assert all(path in str(error) for path in paths)
    # Without a forced choice the member refuses only the control, and names only it.
    alone = await refusal(
        monkeypatch,
        {"refuser-1"},
        {key: value for key, value in request.items() if key not in {"toolChoice", "reasoning"}},
        CallOptions(fidelity="strict"),
    )
    assert isinstance(alone, FidelityError)
    assert [issue.path for issue in alone.issues] == paths[:1]


async def test_leaving_a_refused_tool_choice_out_adds_no_refusal_the_request_does_not_meet(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # A member that needs an explicit tool choice would refuse the request without one, but the
    # request as sent carries one: its refusal names the choice once, as unhonoured.
    authority = install(monkeypatch, [("refuser-1", "beta")], {"refuser-1"})
    for operation in authority["deployments"][0]["operations"]:
        operation["requiresExplicitToolChoice"] = True
    error = await refusal(monkeypatch, {"refuser-1"}, FORCED, CallOptions(fidelity="strict"))
    assert isinstance(error, FidelityError)
    assert [issue.path for issue in error.issues] == ["$.toolChoice"]
    assert "explicit tool choice" not in str(error)
