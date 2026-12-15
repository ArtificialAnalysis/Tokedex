"""The gateway client sends a native body as given; the gateway admits or refuses it."""

from __future__ import annotations

import json
from typing import Any

import httpx2
import pytest

from tokedex import AsyncRouter, Router

Json = dict[str, Any]
PATHS = {
    "responses": "/v1/responses",
    "messages": "/v1/messages",
    "chat.completions": "/v1/chat/completions",
}
LIST = {"responses": "input", "messages": "messages", "chat.completions": "messages"}
REFUSAL = {"error": {"code": "invalid_request", "message": "refused by the gateway"}}


def _api(router: Router | AsyncRouter, resource: str) -> Any:
    return router.chat.completions if resource == "chat.completions" else getattr(router, resource)


async def _sent(resource: str, keywords: Json, *, stream: bool = False) -> list[Json]:
    """The bodies each client sends for one call; the gateway refuses every one."""
    sent: list[Json] = []

    def gateway(request: httpx2.Request) -> httpx2.Response:
        assert request.url.path == PATHS[resource]
        sent.append(json.loads(request.content))
        return httpx2.Response(400, json=REFUSAL)

    transport = httpx2.MockTransport(gateway)
    with (
        httpx2.Client(transport=transport) as client,
        Router(base_url="https://gateway.invalid", api_key="fixture", http_client=client) as sync,
        pytest.raises(httpx2.HTTPStatusError, match="refused by the gateway"),
    ):
        if stream:
            with _api(sync, resource).stream(**keywords) as events:
                list(events)
        else:
            _api(sync, resource).create(**keywords)
    async with (
        httpx2.AsyncClient(transport=transport) as client,
        AsyncRouter(
            base_url="https://gateway.invalid", api_key="fixture", http_client=client
        ) as asynchronous,
    ):
        with pytest.raises(httpx2.HTTPStatusError, match="refused by the gateway"):
            if stream:
                async with _api(asynchronous, resource).stream(**keywords) as events:
                    async for _ in events:
                        pass
            else:
                await _api(asynchronous, resource).create(**keywords)
    return sent


def _body(resource: str) -> Json:
    if resource == "responses":
        return {"model": "fixture", "input": "hello"}
    body: Json = {"model": "fixture", "messages": [{"role": "user", "content": "hello"}]}
    if resource == "messages":
        body["max_tokens"] = 32
    return body


@pytest.mark.parametrize("resource", list(PATHS))
async def test_create_sends_no_stream_member_when_none_is_supplied(resource: str) -> None:
    assert await _sent(resource, _body(resource)) == [_body(resource)] * 2


@pytest.mark.parametrize(
    ("resource", "fields"),
    [
        (
            "responses",
            {
                "tools": [{"type": "web_search", "external_web_access": False}],
                "tool_choice": "none",
            },
        ),
        ("messages", {"tools": [{"type": "web_search_20250305", "name": "web_search"}]}),
        ("chat.completions", {"web_search_options": {}}),
    ],
)
@pytest.mark.parametrize("stream", [False, True])
async def test_gateway_receives_hosted_search_unchanged(
    resource: str, fields: Json, stream: bool
) -> None:
    body = _body(resource)
    keywords = {"extra_body": fields} if resource == "chat.completions" else fields
    sent = await _sent(resource, {**body, **keywords}, stream=stream)
    assert sent == [{**body, **fields, **({"stream": True} if stream else {})}] * 2


@pytest.mark.parametrize("resource", list(PATHS))
@pytest.mark.parametrize("stream", [False, True])
async def test_an_omitted_message_list_or_input_stays_omitted(resource: str, stream: bool) -> None:
    body = _body(resource)
    del body[LIST[resource]]
    sent = await _sent(resource, body, stream=stream)
    assert sent == [{**body, "stream": True} if stream else body] * 2


@pytest.mark.parametrize("resource", list(PATHS))
async def test_an_unknown_member_in_extra_body_reaches_the_gateway(resource: str) -> None:
    body = _body(resource)
    sent = await _sent(resource, {**body, "extra_body": {"unknown_fixture": None}})
    assert sent == [{**body, "unknown_fixture": None}] * 2
