"""Embedded search replays carry native state only on the originating route."""

import json
import re
from typing import Any

import httpx2
import pytest

from tokedex import AsyncRouter
from tokedex.catalogue import load_provider_facts, load_runtime, single_wire_operation
from tokedex.catalogue.resolved_routers import load_installed_resolved_router_rows
from tokedex.codecs.canonical import MESSAGES, RESPONSES
from tokedex.core.errors import BadRequestError
from tokedex.engine.errors import GatewayError

Json = dict[str, Any]
CALL = {
    "type": "server_tool_use",
    "name": "web_search",
    "id": "native",
    "input": {"query": "lookup"},
}
RESULT = {
    "type": "web_search_tool_result",
    "tool_use_id": "native",
    "content": [
        {
            "type": "web_search_result",
            "title": "Reference",
            "url": "https://example.org",
            "encrypted_content": "private-result",
            "page_age": None,
        }
    ],
}
THINKING = {"type": "thinking", "thinking": "Check.", "signature": "signed"}
TEXT = {"type": "text", "text": "Reference."}
USER = {"role": "user", "content": "Find a reference."}
NEXT = {"role": "user", "content": "Repeat it."}


@pytest.fixture(scope="module")
def route() -> tuple[str, str]:
    authority = load_runtime()["compiled"]
    deployments = {d["deploymentId"]: d for d in authority["deployments"]}
    advertised: dict[str, set[str]] = {}
    for group in authority["deploymentGroups"]:
        if not group["enabled"] or len(group["deploymentIds"]) != 1:
            continue
        member = deployments[group["deploymentIds"][0]]
        if member["providerId"] != "anthropic":
            continue
        operation = single_wire_operation(group)
        if not any(
            d["degradationId"].startswith("translate-hosted-web-search")
            for d in operation["fidelityAdmission"]["degradationDecisions"]
        ):
            continue
        model = group["publicModelId"]
        apis = advertised.setdefault(model, set())
        apis.add(group["clientDialectId"])
        if {RESPONSES, MESSAGES} <= apis:
            return model, member["credentialResolverRef"]["reference"]
    raise AssertionError("Expected a Messages deployment serving both search APIs")


def _stream(message: Json) -> str:
    frames: list[Json] = [
        {"type": "message_start", "message": {**message, "content": [], "stop_reason": None}},
    ]
    for index, block in enumerate(message["content"]):
        start = dict(block)
        deltas: list[Json] = []
        for key in ("thinking", "signature", "text"):
            if key in block:
                start[key] = ""
                deltas.append({"type": key + "_delta", key: block[key]})
        if "input" in block:
            start["input"] = {}
            deltas.append({"type": "input_json_delta", "partial_json": json.dumps(block["input"])})
        frames.append({"type": "content_block_start", "index": index, "content_block": start})
        frames.extend({"type": "content_block_delta", "index": index, "delta": d} for d in deltas)
        frames.append({"type": "content_block_stop", "index": index})
    frames.append(
        {
            "type": "message_delta",
            "delta": {"stop_reason": "end_turn", "stop_sequence": None},
            "usage": {"output_tokens": 10},
        }
    )
    frames.append({"type": "message_stop"})
    return "".join(f"event: {f['type']}\ndata: {json.dumps(f)}\n\n" for f in frames)


@pytest.mark.parametrize("streaming", [False, True])
@pytest.mark.parametrize("messages", [False, True])
@pytest.mark.parametrize("signed", [False, True])
async def test_search_history_preserves_signed_prefix_and_scopes_private_results(
    route: tuple[str, str], messages: bool, signed: bool, streaming: bool
) -> None:
    model, credential = route
    calls: list[Json] = []
    blocks = [*([THINKING] if signed else []), CALL, RESULT, TEXT]

    def upstream(request: httpx2.Request) -> httpx2.Response:
        calls.append(json.loads(request.content))
        message: Json = {
            "id": "msg_test",
            "type": "message",
            "model": model,
            "role": "assistant",
            "content": blocks,
            "stop_reason": "end_turn",
            "stop_sequence": None,
            "usage": {"input_tokens": 10, "output_tokens": 10},
        }
        if calls[-1].get("stream"):
            return httpx2.Response(
                200, text=_stream(message), headers={"content-type": "text/event-stream"}
            )
        return httpx2.Response(200, json=message)

    tools = (
        [{"type": "web_search_20250305", "name": "web_search", "max_uses": 3}]
        if messages
        else [{"type": "web_search"}]
    )
    options: Json = {"model": model, "fidelity": "best_effort", "tools": tools}
    if messages:
        options["max_tokens"] = 512
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as http,
        AsyncRouter(http_client=http, credentials={credential: "fixture"}) as router,
        AsyncRouter(http_client=http, credentials={credential: "fixture"}) as other,
    ):
        api = router.messages if messages else router.responses
        first: Json = {"messages": [USER]} if messages else {"input": USER["content"]}
        raw: Json
        if streaming:
            async with api.stream(**options, **first) as source:
                events = [
                    event.model_dump(by_alias=True, exclude_unset=True) async for event in source
                ]
            transcript = json.dumps(events)
            assert "private-result" not in transcript
            ids = re.findall(r"srvtoolu_tokedex_v1_[a-zA-Z0-9_-]+", transcript)
            assert len(ids) >= 2 and len(set(ids)) == 1
            if messages:
                assert events[-1]["type"] == "message_stop"
                blocks_out = [
                    e["content_block"] for e in events if e["type"] == "content_block_start"
                ]
                for event in events:
                    if event["type"] != "content_block_delta":
                        continue
                    delta = event["delta"]
                    b = blocks_out[event["index"]]
                    if delta["type"] == "input_json_delta":
                        b["input"] = json.loads(delta["partial_json"])
                    else:
                        key = delta["type"].removesuffix("_delta")
                        b[key] = b.get(key, "") + delta[key]
                raw = {"content": blocks_out}
            else:
                assert events[-1]["type"] == "response.completed"
                raw = events[-1]["response"]
        else:
            result = await api.create(**options, **first, stream=False)
            raw = result.model_dump(by_alias=True, exclude_unset=True)
        assert "private-result" not in json.dumps(raw)
        assert "srvtoolu_tokedex_v1_" in json.dumps(raw)
        if messages:
            content = raw["content"]
            assert content[int(signed)]["id"] == content[int(signed) + 1]["tool_use_id"]
            follow: Json = {"messages": [USER, {"role": "assistant", "content": content}, NEXT]}
        else:
            follow = {"input": [USER, *raw["output"], NEXT]}
        await api.create(**options, **follow)
        if signed:
            assert calls[-1]["messages"][1]["content"] == blocks
            assert calls[-1]["tools"] == calls[0]["tools"]
            if not messages:
                await router.responses.create(
                    **options, input="Repeat it.", previous_response_id=raw["id"]
                )
                assert calls[-1]["messages"][1]["content"] == blocks
            sent = len(calls)
            with pytest.raises(GatewayError, match="same tools"):
                await api.create(**{**options, "tools": []}, **follow)
            foreign = other.messages if messages else other.responses
            with pytest.raises(GatewayError, match="same tools"):
                await foreign.create(**options, **follow)
            assert len(calls) == sent
        else:
            assert "private-result" not in json.dumps(calls[-1])
            assert "https://example.org" in json.dumps(calls[-1])


async def test_native_signed_search_requires_unambiguous_issuer(route: tuple[str, str]) -> None:
    model, credential = route
    runtime = load_runtime()
    routers = (
        load_installed_resolved_router_rows(runtime, load_provider_facts())
        or runtime["compiled"]["modelGroups"]
    )
    address = max(routers, key=lambda row: len(row["models"]))["publicModelId"]
    blocks = [THINKING, CALL, RESULT, TEXT]
    options: Json = {
        "messages": [USER, {"role": "assistant", "content": blocks}, NEXT],
        "tools": [{"type": "web_search_20250305", "name": "web_search"}],
        "max_tokens": 512,
    }
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(
            200,
            json={
                "id": "msg_test",
                "model": model,
                "role": "assistant",
                "type": "message",
                "content": [TEXT],
                "stop_reason": "end_turn",
                "stop_sequence": None,
                "usage": {"input_tokens": 5, "output_tokens": 3},
            },
        )

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as http,
        AsyncRouter(http_client=http, credentials={credential: "fixture"}) as router,
    ):
        with pytest.raises(GatewayError, match="original deployment"):
            await router.messages.create(model=address, **options)
        assert not sent
        await router.messages.create(model=model, **options)
        assert sent[0]["messages"][1]["content"] == blocks


MARK: Json = {"type": "ephemeral", "ttl": "1h"}
SEARCH_TOOL: Json = {"type": "web_search_20250305", "name": "web_search", "max_uses": 3}
LOOKUP: Json = {"name": "lookup", "input_schema": {"type": "object"}}
USE: Json = {"type": "tool_use", "id": "toolu_1", "name": "lookup", "input": {"q": 1}}
FOUND: Json = {"type": "tool_result", "tool_use_id": "toolu_1", "content": "found"}


def _marked(block: Json) -> Json:
    return {**block, "cache_control": MARK}


async def _sent(route: tuple[str, str], streaming: bool, **fields: Any) -> Json:
    """The body a Messages host gets for a Messages request whose search is translated."""
    model, credential = route
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(400, json={"error": {"type": "invalid_request_error"}})

    options: Json = {
        "model": model,
        "max_tokens": 512,
        "fidelity": "best_effort",
        "tools": [SEARCH_TOOL],
        **fields,
    }
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as http,
        AsyncRouter(http_client=http, credentials={credential: "fixture"}) as router,
    ):
        with pytest.raises(BadRequestError):
            if streaming:
                async with router.messages.stream(**options) as events:
                    async for _ in events:
                        pass
            else:
                await router.messages.create(**options)
    (body,) = sent
    return body


@pytest.mark.parametrize("streaming", [False, True])
async def test_a_translated_search_keeps_every_cache_mark_around_it(
    route: tuple[str, str], streaming: bool
) -> None:
    text = {"type": "text", "text": "Find it."}
    marked: Json = {
        "system": [_marked({"type": "text", "text": "Be brief."})],
        "tools": [_marked(SEARCH_TOOL), _marked(LOOKUP)],
        "messages": [
            {"role": "user", "content": [_marked(text)]},
            {"role": "assistant", "content": [_marked(TEXT), _marked(USE)]},
            {"role": "user", "content": [_marked(FOUND)]},
        ],
    }
    body = await _sent(route, streaming, **marked)
    assert {field: body[field] for field in marked} == marked


@pytest.mark.parametrize("streaming", [False, True])
@pytest.mark.parametrize("on", ["call", "result", "both"])
async def test_a_mark_on_a_search_sent_as_text_stays_at_its_end(
    route: tuple[str, str], on: str, streaming: bool
) -> None:
    call = CALL if on == "result" else _marked(CALL)
    result = RESULT if on == "call" else _marked(RESULT)
    history = [USER, {"role": "assistant", "content": [call, result, TEXT]}, NEXT]
    body = await _sent(route, streaming, messages=history)
    search, answer = body["messages"][1]["content"]
    assert search["type"] == "text"
    assert "https://example.org" in search["text"]
    assert search["cache_control"] == MARK
    assert answer == TEXT


@pytest.mark.parametrize("streaming", [False, True])
async def test_a_signed_search_goes_back_with_the_marks_on_its_blocks(
    route: tuple[str, str], streaming: bool
) -> None:
    blocks = [THINKING, CALL, _marked(RESULT), _marked(TEXT)]
    history = [USER, {"role": "assistant", "content": blocks}, NEXT]
    body = await _sent(route, streaming, messages=history)
    assert body["messages"][1]["content"] == blocks
