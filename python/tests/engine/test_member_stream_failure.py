"""A failure the provider reports in an answer it had accepted belongs to the provider."""

from __future__ import annotations

import copy
import json
from typing import Any

import httpx2
import pytest
from tests.engine.support import install_invented_providers, on_responses

from tokedex import AsyncRouter
from tokedex.catalogue import single_wire_operation
from tokedex.codecs.canonical import CHAT, MESSAGES, RESPONSES
from tokedex.core.errors import ProviderErrorData, RouterError
from tokedex.engine import runtime

Json = dict[str, Any]
MODEL = "fixture/failing"
FAILURE: Json = {"code": "server_error", "message": "busy"}


def test_pre_commit_stream_error_follows_the_attempting_members_wire() -> None:
    # The same rate_limit_error code is a documented rate limit only on Messages.
    slices = {
        "chat-member": {"providerDialectId": "openai.chat-completions"},
        "messages-member": {"providerDialectId": "anthropic.messages"},
    }
    group = {
        "groupId": "g",
        "clientDialectId": "openai.responses",
        "deploymentIds": list(slices),
        "operations": list(slices.values()),
    }
    event = {
        "type": "error",
        "error": {"code": "rate_limit_error", "message": "provider response failed"},
    }
    subkinds: list[str] = []
    for member, wire in slices.items():
        deployment = {
            "deploymentId": member,
            "providerId": "p",
            "upstreamModelId": "m",
            "operations": [wire],
        }
        failure = runtime._stream_failure(  # pyright: ignore[reportPrivateUsage]
            event, deployment, group
        )
        assert failure is not None and isinstance(failure.data, ProviderErrorData)
        subkinds.append(failure.data.subkind)
    assert subkinds == ["ServerError", "RateLimit"]


def _text(text: str) -> Json:
    return {
        "type": "message",
        "id": "msg_1",
        "role": "assistant",
        "status": "completed",
        "content": [{"type": "output_text", "text": text, "annotations": []}],
    }


def _body(status: str, *output: Json, error: Json | None = None) -> Json:
    return {
        "id": "resp_native",
        "object": "response",
        "model": "fixture-upstream",
        "created_at": 1,
        "status": status,
        "output": list(output),
        "error": error,
        "usage": {"input_tokens": 2, "output_tokens": 1, "total_tokens": 3},
    }


def _events(body: Json) -> list[Json]:
    """A stream that says everything ``body`` does and ends as it does.

    One with nothing to say is its terminal event alone: an opening event would already have
    reached the caller, and committed the call to this member.
    """
    start: Json = {**body, "status": "in_progress", "output": [], "error": None}
    at = {"output_index": 0, "item_id": "msg_1", "content_index": 0}
    events: list[Json] = [{"type": "response.created", "response": start}] if body["output"] else []
    for item in body["output"]:
        (part,) = item["content"]
        opened: Json = {**item, "status": "in_progress", "content": []}
        empty: Json = {**part, "text": ""}
        delta: Json = {"delta": part["text"], "logprobs": []}
        done: Json = {"text": part["text"], "logprobs": []}
        events += [
            {"type": "response.output_item.added", "output_index": 0, "item": opened},
            {"type": "response.content_part.added", **at, "part": empty},
            {"type": "response.output_text.delta", **at, **delta},
            {"type": "response.output_text.done", **at, **done},
            {"type": "response.content_part.done", **at, "part": part},
            {"type": "response.output_item.done", "output_index": 0, "item": item},
        ]
    events.append({"type": f"response.{body['status']}", "response": body})
    return [{**event, "sequence_number": index} for index, event in enumerate(events)]


def _install(monkeypatch: pytest.MonkeyPatch, client: str, members: int) -> None:
    """Serve one invented model to ``client`` from ``members`` Responses deployments."""
    ids = ["alpha", "beta"][:members]
    generic = install_invented_providers(
        monkeypatch, {MODEL: [(name, f"fixture-{name}") for name in ids]}
    )
    (group,) = generic["deploymentGroups"]
    for owner in [group, *generic["deployments"]]:
        operation = single_wire_operation(owner) if owner is group else owner["operations"][0]
        owner["operations"] = [on_responses(copy.deepcopy(operation))]
    group["clientDialectId"] = client


async def _call(
    client: str, replies: dict[str, Json], *, streamed: bool
) -> tuple[list[str], list[Json], RouterError | None]:
    """The members asked, what the caller received, and the error it caught."""
    asked: list[str] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        model = json.loads(request.content)["model"]
        asked.append(model)
        if not streamed:
            return httpx2.Response(200, json=replies[model])
        frames = [f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in _events(replies[model])]
        return httpx2.Response(
            200, text="".join(frames), headers={"content-type": "text/event-stream"}
        )

    messages: Json = {"messages": [{"role": "user", "content": "hello"}]}
    body: Json = {
        CHAT: messages,
        MESSAGES: {**messages, "max_tokens": 16},
        RESPONSES: {"input": "hello"},
    }[client]
    received: list[Json] = []
    error: RouterError | None = None
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as http,
        AsyncRouter(credentials={"OPENAI_API_KEY": "obvious-fixture-key"}, http_client=http) as r,
    ):
        resources: dict[str, Any] = {
            CHAT: r.chat.completions,
            MESSAGES: r.messages,
            RESPONSES: r.responses,
        }
        resource = resources[client]
        try:
            if streamed:
                async for event in resource.stream(model=MODEL, **body):
                    received.append(event.model_dump(exclude_unset=True))
            else:
                answer = await resource.create(model=MODEL, **body)
                received.append(answer.model_dump(exclude_unset=True))
        except RouterError as caught:
            error = caught
    return asked, received, error


def _failure(error: RouterError | None) -> tuple[str, str | None, str]:
    assert error is not None and isinstance(error.data, ProviderErrorData), error
    return error.data.subkind, error.data.provider_code, error.data.message


@pytest.mark.parametrize("streamed", [False, True])
@pytest.mark.parametrize("client", [CHAT, MESSAGES])
async def test_a_failed_response_moves_to_the_next_member_on_an_api_without_one(
    monkeypatch: pytest.MonkeyPatch, client: str, streamed: bool
) -> None:
    _install(monkeypatch, client, members=2)
    replies = {"alpha": _body("failed", error=FAILURE), "beta": _body("completed", _text("ready"))}
    asked, received, error = await _call(client, replies, streamed=streamed)
    assert error is None, error
    assert asked == ["alpha", "beta"]
    assert "ready" in json.dumps(received)


@pytest.mark.parametrize("streamed", [False, True])
@pytest.mark.parametrize("client", [CHAT, MESSAGES])
@pytest.mark.parametrize(
    ("named", "expected"),
    [
        (FAILURE, ("ServerError", "server_error", "busy")),
        (None, ("ServerError", "provider_error", "provider response failed")),
    ],
)
async def test_a_failed_response_is_the_providers_error_on_an_api_without_one(
    monkeypatch: pytest.MonkeyPatch,
    client: str,
    streamed: bool,
    named: Json | None,
    expected: tuple[str, str, str],
) -> None:
    _install(monkeypatch, client, members=1)
    replies = {"alpha": _body("failed", error=named)}
    asked, received, error = await _call(client, replies, streamed=streamed)
    assert _failure(error) == expected
    assert (asked, received) == (["alpha"], [])


@pytest.mark.parametrize("client", [CHAT, MESSAGES])
async def test_a_failed_response_after_text_ends_the_stream_with_the_providers_error(
    monkeypatch: pytest.MonkeyPatch, client: str
) -> None:
    _install(monkeypatch, client, members=2)
    failed = _body("failed", _text("partial"), error=FAILURE)
    asked, received, error = await _call(client, {"alpha": failed}, streamed=True)
    assert asked == ["alpha"], "the caller already has text"
    assert "partial" in json.dumps(received)
    assert "busy" not in json.dumps(received), "the exception is the one error the caller gets"
    assert _failure(error) == ("ServerError", "server_error", "busy")


@pytest.mark.parametrize("streamed", [False, True])
async def test_a_responses_caller_gets_a_failed_response_as_it_is(
    monkeypatch: pytest.MonkeyPatch, streamed: bool
) -> None:
    _install(monkeypatch, RESPONSES, members=2)
    replies = {"alpha": _body("failed", error=FAILURE)}
    asked, received, error = await _call(RESPONSES, replies, streamed=streamed)
    assert error is None, error
    assert asked == ["alpha"]
    final = received[-1]["response"] if streamed else received[-1]
    assert (final["status"], final["error"]) == ("failed", FAILURE)
