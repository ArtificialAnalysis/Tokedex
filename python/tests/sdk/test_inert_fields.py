"""A field that asks for nothing changes nothing about the request a provider is sent.

Each client API calls invented models on another protocol and, for a model on a server URL, on
its own. ``strict`` admits no loss, so a served request was not changed either.
"""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any, cast

import httpx2
import pytest
from tests.engine.support import GENERIC_AUTHORITY, omit_installed_router_rows

from tokedex import AsyncRouter, RouterCustomModel, RouterMessagesConfig
from tokedex.catalogue import load_runtime
from tokedex.core.ir import FidelityDecision

Json = dict[str, Any]
ANSWERS: Json = json.loads(
    (Path(__file__).parents[3] / "conformance/sdk-runtime/custom-endpoints.v1.json").read_text()
)["responses"]
CHAT, RESPONSES, MESSAGES = "openai.chat-completions", "openai.responses", "anthropic.messages"
HISTORY: list[Json] = [{"role": "user", "content": "hello"}]
BASE: dict[str, Json] = {
    CHAT: {"messages": HISTORY},
    RESPONSES: {"input": "hello"},
    MESSAGES: {"messages": HISTORY, "max_tokens": 64},
}
INERT: dict[str, Json] = {
    CHAT: {
        "frequency_penalty": 0,
        "logit_bias": {},
        "n": 1,
        "presence_penalty": 0,
        "service_tier": "auto",
        "stop": None,
        "store": False,
        "user": None,
    },
    RESPONSES: {
        "background": False,
        "context_management": [],
        "include": [],
        "metadata": {},
        "modalities": ["text"],
        "moderation": None,
        "prompt_cache_key": None,
        "reasoning": {"effort": None, "summary": None},
        "safety_identifier": None,
        "service_tier": "auto",
    },
    MESSAGES: {
        "cache_control": None,
        "container": None,
        "context_management": {"edits": []},
        "fallback_credit_token": None,
        "fallbacks": [],
        "mcp_servers": [],
        "metadata": {},
        "service_tier": "auto",
        "speed": "standard",
        "top_k": None,
    },
}
ASKS: list[tuple[str, Json]] = [
    (CHAT, {"n": 2}),
    (CHAT, {"store": True}),
    (CHAT, {"service_tier": "flex"}),
    (CHAT, {"frequency_penalty": 0.5}),
    (RESPONSES, {"service_tier": "flex"}),
    (RESPONSES, {"background": True}),
    (RESPONSES, {"reasoning": {"effort": "low"}}),
    (MESSAGES, {"service_tier": "standard_only"}),
    (MESSAGES, {"speed": "fast"}),
    (MESSAGES, {"top_k": 5}),
]


@pytest.fixture(autouse=True)
def invented_models(monkeypatch: pytest.MonkeyPatch) -> None:
    """The generic authority's first Chat model, offered on each client API."""
    authority: Json = json.loads(GENERIC_AUTHORITY.read_text())
    template = authority["deploymentGroups"][0]
    authority["deploymentGroups"] = [
        {**template, "groupId": dialect, "publicModelId": dialect, "clientDialectId": dialect}
        for dialect in BASE
    ]
    runtime = {**load_runtime(), "compiled": authority}
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: copy.deepcopy(runtime))
    omit_installed_router_rows(monkeypatch)


def _custom(protocol: str) -> RouterCustomModel:
    return RouterCustomModel(
        "custom/" + protocol,
        "https://example.invalid/v1",
        upstream_model="upstream",
        protocol=cast(Any, protocol),
        messages=RouterMessagesConfig(api_version="2023-06-01", max_output_tokens=64)
        if protocol == MESSAGES
        else None,
    )


async def _serve(dialect: str, model: str, fields: list[Json], *, stream: bool) -> list[Any]:
    """What the provider is sent for each request, or the error that refused it."""
    sent: list[Json] = []

    def answer(request: httpx2.Request) -> httpx2.Response:
        body: Json = json.loads(request.content)
        sent.append(body)
        protocol = dialect if model.startswith("custom/") else CHAT
        fixture = ANSWERS[protocol]["streamed" if stream else "buffered"]
        if not stream:
            return httpx2.Response(200, json=fixture["json"])
        return httpx2.Response(
            200, text=fixture["text"], headers={"content-type": "text/event-stream"}
        )

    outcomes: list[Any] = []
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(answer)) as client,
        AsyncRouter(
            credentials={"OPENAI_API_KEY": "obvious-fixture-key"},
            custom_models=[_custom(protocol) for protocol in BASE],
            http_client=client,
        ) as router,
    ):
        api: Any = {
            CHAT: router.chat.completions,
            RESPONSES: router.responses,
            MESSAGES: router.messages,
        }[dialect]
        for extra in fields:
            decisions: list[FidelityDecision] = []
            body = {
                "model": model,
                "fidelity": "strict",
                "on_fidelity_decision": decisions.append,
                **BASE[dialect],
                "extra_body": extra,
            }
            sent.clear()
            try:
                if stream:
                    async with await api.create(**body, stream=True) as events:
                        async for _ in events:
                            pass
                else:
                    await api.create(**body)
            except Exception as error:  # noqa: BLE001 - the refusal is the outcome
                assert sent == [], f"{extra} reached a provider: {error!r}"
                outcomes.append(error)
                continue
            assert all(not decision.degradations for decision in decisions)
            outcomes.append(sent[0])
    return outcomes


@pytest.mark.parametrize("stream", [False, True], ids=["buffered", "streamed"])
@pytest.mark.parametrize("dialect", BASE)
async def test_a_field_that_asks_for_nothing_is_not_sent_to_another_protocol(
    dialect: str, stream: bool
) -> None:
    fields = [{key: value} for key, value in INERT[dialect].items()]
    plain, together, *each = await _serve(
        dialect, dialect, [{}, INERT[dialect], *fields], stream=stream
    )
    assert not isinstance(plain, Exception), repr(plain)
    assert together == plain
    assert each == [plain] * len(fields)


@pytest.mark.parametrize("stream", [False, True], ids=["buffered", "streamed"])
@pytest.mark.parametrize("dialect", BASE)
async def test_a_custom_model_serves_a_field_that_asks_for_nothing(
    dialect: str, stream: bool
) -> None:
    inert = INERT[dialect]
    plain, served = await _serve(dialect, "custom/" + dialect, [{}, inert], stream=stream)
    # A Messages server gets the caller's own body.
    assert served == ({**plain, **inert} if dialect == MESSAGES else plain)


@pytest.mark.parametrize(("dialect", "fields"), ASKS, ids=lambda value: str(value))
async def test_a_field_that_asks_for_something_is_refused_before_dispatch(
    dialect: str, fields: Json
) -> None:
    (outcome,) = await _serve(dialect, dialect, [fields], stream=False)
    assert isinstance(outcome, Exception)
