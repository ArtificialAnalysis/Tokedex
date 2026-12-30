"""Cohere provider client: the TypeScript client tests on httpx2.MockTransport."""

from __future__ import annotations

import asyncio
import copy
import json
from collections.abc import AsyncIterator, Callable
from typing import Any

import httpx2
import pytest

from tokedex.catalogue import load_runtime
from tokedex.core import (
    CancelToken,
    ChatRequest,
    ConfigurationError,
    ProviderError,
    RequestContext,
    UserMessage,
)
from tokedex.core.ir import CanonicalResponseRequest, FidelityError
from tokedex.providers.cohere import cohere
from tokedex.providers.error_body import MAX_ERROR_BODY_BYTES

# Every key, id and body below is invented.
KEY = "fixture-cohere-secret-0001"
MODEL = "fixture-command-1"
CITATION: dict[str, Any] = {
    "start": 0,
    "end": 5,
    "text": "Paris",
    "type": "TEXT_CONTENT",
    "sources": [{"type": "tool", "id": "call_1:0", "tool_output": {"note": f"key is {KEY}"}}],
}


def recording(
    handler: Callable[[httpx2.Request], httpx2.Response],
) -> tuple[httpx2.AsyncClient, list[httpx2.Request]]:
    calls: list[httpx2.Request] = []

    def on_request(request: httpx2.Request) -> httpx2.Response:
        request.read()
        calls.append(request)
        return handler(request)

    return httpx2.AsyncClient(transport=httpx2.MockTransport(on_request)), calls


def sse(events: list[dict[str, Any]]) -> httpx2.Response:
    body = "".join(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events)
    return httpx2.Response(
        200, headers={"content-type": "text/event-stream"}, content=body.encode()
    )


def ok(**message: Any) -> httpx2.Response:
    return httpx2.Response(
        200,
        json={
            "id": "r1",
            "finish_reason": message.pop("finish_reason", "COMPLETE"),
            "message": {
                "role": "assistant",
                "content": [{"type": "text", "text": "Hi"}],
                **message,
            },
            "usage": {"tokens": {"input_tokens": 1, "output_tokens": 1}},
        },
    )


def ctx(captured: list[Any] | None = None) -> RequestContext:
    sink = captured if captured is not None else []
    return RequestContext(
        cancel=CancelToken(), capture_raw=sink.append, capture_raw_event=sink.append
    )


def lanes(**options: Any) -> Any:
    """The provider's canonical invoke and stream_events lanes, which Provider does not type."""
    return cohere(**options)


def chat_request() -> ChatRequest:
    return ChatRequest(model=MODEL, messages=[UserMessage(content="Hi")])


def canonical() -> CanonicalResponseRequest:
    return CanonicalResponseRequest.model_validate({"model": MODEL, "input": "Hi"})


async def test_posts_to_v2_chat_with_a_bearer_and_does_not_follow_redirects() -> None:
    client, calls = recording(lambda _: ok())
    response = await cohere(api_key=KEY, http_client=client, base_url="https://cohere.test/").chat(
        chat_request(), ctx()
    )
    assert response.text == "Hi"
    assert str(calls[0].url) == "https://cohere.test/v2/chat"
    assert calls[0].headers["authorization"] == f"Bearer {KEY}"
    assert json.loads(calls[0].content)["model"] == MODEL


async def test_a_redirect_is_a_server_error_without_its_detail() -> None:
    client, calls = recording(
        lambda _: httpx2.Response(
            307,
            headers={"location": "https://elsewhere.test/v2/chat"},
            content=f"moved; {KEY}".encode(),
        )
    )
    with pytest.raises(ProviderError) as caught:
        await cohere(api_key=KEY, http_client=client).chat(chat_request(), ctx())
    assert caught.value.data.subkind == "ServerError" and caught.value.data.status_code == 307
    assert KEY not in json.dumps(caught.value.data.model_dump(mode="json"))
    assert len(calls) == 1


async def test_scrubs_an_echoed_key_from_a_buffered_citation_finish_reason_and_raw_capture() -> (
    None
):
    client, _ = recording(lambda _: ok(citations=[CITATION], finish_reason=f"NEW_{KEY}"))
    captured: list[Any] = []
    result = await lanes(api_key=KEY, http_client=client).invoke(canonical(), ctx(captured))
    dumped = json.dumps(result.model_dump(mode="json", by_alias=True))
    assert KEY not in dumped and "tool_output" in dumped
    assert len(captured) == 1 and KEY not in json.dumps(captured)


async def test_scrubs_an_echoed_key_from_a_streamed_citation_and_every_raw_event() -> None:
    client, calls = recording(
        lambda _: sse(
            [
                {"type": "message-start", "id": "r3", "delta": {"message": {"role": "assistant"}}},
                {
                    "type": "content-start",
                    "index": 0,
                    "delta": {"message": {"content": {"type": "text", "text": ""}}},
                },
                {
                    "type": "content-delta",
                    "index": 0,
                    "delta": {"message": {"content": {"text": "Paris"}}},
                },
                {"type": "content-end", "index": 0},
                {
                    "type": "citation-start",
                    "index": 0,
                    "delta": {"message": {"citations": CITATION}},
                },
                {"type": "citation-end", "index": 0},
                {
                    "type": "message-end",
                    "delta": {
                        "finish_reason": "COMPLETE",
                        "usage": {"tokens": {"input_tokens": 1, "output_tokens": 1}},
                    },
                },
            ]
        )
    )
    captured: list[Any] = []
    events = [
        event
        async for event in lanes(api_key=KEY, http_client=client).stream_events(
            canonical(), ctx(captured)
        )
    ]
    done = events[-1].event.model_dump(mode="json", by_alias=True, exclude_unset=True)
    assert done["type"] == "response.completed" and "tool_output" in json.dumps(
        done["response"]["extensions"]
    )
    assert KEY not in json.dumps([event.model_dump(mode="json", by_alias=True) for event in events])
    assert len(captured) == 7 and KEY not in json.dumps(captured)
    assert json.loads(calls[0].content)["stream"] is True


async def test_scrubs_an_echoed_key_and_header_from_a_streams_terminal_error() -> None:
    header = "fixture-static-header-value"
    client, _ = recording(
        lambda _: sse(
            [
                {"type": "message-start", "id": "r6", "delta": {"message": {"role": "assistant"}}},
                {
                    "type": "message-end",
                    "delta": {
                        "error": f"upstream rejected {KEY} with {header}",
                        "finish_reason": f"ERROR_{KEY}",
                    },
                },
            ]
        )
    )
    captured: list[Any] = []
    provider = lanes(api_key=KEY, http_client=client, headers={"x-fixture": header})
    events = [event async for event in provider.stream_events(canonical(), ctx(captured))]
    done = events[-1].event.model_dump(mode="json", by_alias=True, exclude_unset=True)
    assert (
        done["type"] == "response.failed"
        and "upstream rejected" in done["response"]["error"]["message"]
    )
    assert done["response"]["termination"]["nativeReason"].startswith("ERROR_")
    for value in (KEY, header):
        assert value not in json.dumps(
            [event.model_dump(mode="json", by_alias=True) for event in events]
        )
        assert value not in json.dumps(captured)


async def test_fails_a_stream_that_closes_before_message_end() -> None:
    client, _ = recording(
        lambda _: sse(
            [{"type": "message-start", "id": "r4", "delta": {"message": {"role": "assistant"}}}]
        )
    )
    with pytest.raises(ProviderError):
        _ = [
            event
            async for event in lanes(api_key=KEY, http_client=client).stream_events(
                canonical(), ctx()
            )
        ]


# The shape of Cohere's live stream: named events, then an unnamed `data: [DONE]`.
LIVE_STREAM: list[dict[str, Any]] = [
    {
        "type": "message-start",
        "id": "r5",
        "delta": {
            "message": {
                "role": "assistant",
                "content": [],
                "tool_plan": "",
                "tool_calls": [],
                "citations": [],
            }
        },
    },
    {
        "type": "content-start",
        "index": 0,
        "delta": {"message": {"content": {"type": "text", "text": ""}}},
    },
    {"type": "content-delta", "index": 0, "delta": {"message": {"content": {"text": "Hi"}}}},
    {"type": "content-end", "index": 0},
    {
        "type": "message-end",
        "delta": {
            "finish_reason": "COMPLETE",
            "usage": {
                "billed_units": {"input_tokens": 4, "output_tokens": 2},
                "tokens": {"input_tokens": 9, "output_tokens": 3},
                "cached_tokens": 4,
            },
        },
    },
]


def sse_text(events: list[dict[str, Any]], tail: str) -> httpx2.Response:
    body = "".join(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events)
    return httpx2.Response(
        200, headers={"content-type": "text/event-stream"}, content=(body + tail).encode()
    )


async def streamed(response: httpx2.Response) -> list[Any]:
    client, _ = recording(lambda _: response)
    return [
        event
        async for event in lanes(api_key=KEY, http_client=client).stream_events(canonical(), ctx())
    ]


async def test_refuses_a_done_record_before_message_end_and_any_record_after_done() -> None:
    late = f"event: content-delta\ndata: {json.dumps(LIVE_STREAM[2])}\n\n"
    for response in (
        sse_text(LIVE_STREAM[:4], "data: [DONE]\n\n"),
        sse_text(LIVE_STREAM, "data: [DONE]\n\n" + late),
        sse_text(LIVE_STREAM, "data: [DONE]\n\ndata: [DONE]\n\n"),
    ):
        with pytest.raises(ProviderError):
            await streamed(response)


async def test_a_named_effort_is_refused_before_any_request() -> None:
    client, calls = recording(lambda _: ok())
    request = CanonicalResponseRequest.model_validate(
        {"model": MODEL, "input": "Hi", "reasoning": {"effort": "high"}}
    )
    with pytest.raises(Exception, match="reasoning"):
        await lanes(api_key=KEY, http_client=client).invoke(request, ctx())
    assert calls == []


async def test_sends_the_ambient_key_to_cohere_only(monkeypatch: pytest.MonkeyPatch) -> None:
    for base_url in ("http://cohere.test", "https://elsewhere.test"):
        with pytest.raises(
            ConfigurationError, match="COHERE_API_KEY is sent to https://api.cohere.com only"
        ):
            cohere(base_url=base_url)
    cohere(base_url="https://elsewhere.test", api_key=KEY)
    cohere(base_url="https://api.cohere.com/")
    with pytest.raises(ConfigurationError, match="apiKey is required"):
        cohere(api_key="  ")
    monkeypatch.setenv("COHERE_API_KEY", KEY)
    client, calls = recording(lambda _: ok())
    await cohere(http_client=client).chat(chat_request(), ctx())
    assert calls[0].headers["authorization"] == f"Bearer {KEY}"


class FailedBody(httpx2.AsyncByteStream):
    """A failed body that counts the bytes pulled from it and can stall after them."""

    def __init__(self, chunks: int, *, stall: bool = False) -> None:
        self.chunks, self.stall, self.pulled = chunks, stall, 0

    async def __aiter__(self) -> AsyncIterator[bytes]:
        yield b'{"message":"'
        for _ in range(self.chunks):
            self.pulled += 1024
            yield b"x" * 1024
        if self.stall:
            await asyncio.sleep(30)
        yield b'"}'


async def test_a_failed_body_is_read_only_to_its_preview_limit() -> None:
    body = FailedBody(64)
    client, _ = recording(lambda _: httpx2.Response(400, stream=body))
    with pytest.raises(ProviderError) as caught:
        await cohere(api_key=KEY, http_client=client).chat(chat_request(), ctx())
    assert caught.value.data.subkind == "BadRequest"
    assert caught.value.data.message == "cohere: provider request failed"
    assert body.pulled <= MAX_ERROR_BODY_BYTES + 1024


async def test_a_stalled_failed_body_is_classified_at_its_read_deadline() -> None:
    client, _ = recording(lambda _: httpx2.Response(503, stream=FailedBody(1, stall=True)))
    with pytest.raises(ProviderError) as caught:
        await cohere(api_key=KEY, http_client=client).chat(chat_request(), ctx())
    assert caught.value.data.subkind == "ServiceUnavailable"


@pytest.mark.parametrize(
    ("fields", "loss"),
    [
        ({"metadata": {"trace": "fixture"}}, "request_metadata_omitted"),
        ({"promptCache": {"key": "fixture"}}, "prompt_cache_hint_omitted"),
        (
            {"providerOptions": {"anthropic": {"betas": ["fixture-2026-01-01"]}}},
            "public_beta_omitted",
        ),
        (
            {"input": [{"type": "message", "role": "user", "name": "ana", "content": "Hi"}]},
            "message_name_omitted",
        ),
    ],
    ids=["metadata", "cache-hint", "beta", "name"],
)
def test_the_direct_client_says_what_cohere_is_never_sent(
    fields: dict[str, Any], loss: str
) -> None:
    client = lanes(api_key=KEY)
    request = CanonicalResponseRequest.model_validate({"model": MODEL, "input": "Hi", **fields})
    assert client.analyze_request(request, "strict")["decision"] is None
    decision = client.analyze_request(request, "best_effort")["decision"]
    assert [entry["code"] for entry in decision["degradations"]] == [
        f"provider.degradation.cohere.{loss}"
    ]


def reviewed_model() -> Any:
    """A deployment the catalogue serves on Cohere's own API."""
    return next(
        deployment
        for deployment in load_runtime()["compiled"]["deployments"]
        if deployment["providerId"] == "cohere"
    )


def image_request(model: str) -> CanonicalResponseRequest:
    image = {"type": "base64", "mediaType": "image/png", "data": "iVBORw0KGgo="}
    content = [{"type": "input_text", "text": "Look."}, {"type": "input_image", "source": image}]
    return CanonicalResponseRequest.model_validate(
        {"model": model, "input": [{"type": "message", "role": "user", "content": content}]}
    )


TEXT_ONLY = reviewed_model()["upstreamModelId"]
TEXT_ONLY_API = reviewed_model()["providerApiId"]


@pytest.mark.parametrize("streamed", [False, True])
@pytest.mark.parametrize(
    ("model", "declared", "reason"),
    [
        (
            TEXT_ONLY,
            None,
            f"the catalogue does not admit image input for {TEXT_ONLY} on {TEXT_ONLY_API}",
        ),
        # What the caller declares never overrides what the catalogue reviewed.
        (
            TEXT_ONLY,
            ["image"],
            f"the catalogue does not admit image input for {TEXT_ONLY} on {TEXT_ONLY_API}",
        ),
        (
            MODEL,
            None,
            f"{MODEL} has no reviewed input authority; declare input_modalities on the client "
            "to send it image input",
        ),
        (
            MODEL,
            [],
            f"{MODEL} has no reviewed input authority, and this client's input_modalities "
            "do not declare image input",
        ),
    ],
)
async def test_refuses_an_image_the_model_does_not_take_before_asking_cohere(
    model: str, declared: list[str] | None, reason: str, streamed: bool
) -> None:
    client, calls = recording(lambda _: ok())
    provider = lanes(api_key=KEY, http_client=client, input_modalities=declared)
    request = image_request(model)
    with pytest.raises(FidelityError) as caught:
        if streamed:
            async for _ in provider.stream_events(request, ctx()):
                pass
        else:
            await provider.invoke(request, ctx())
    refused = [
        (issue.code, issue.path, issue.feature, issue.reason) for issue in caught.value.issues
    ]
    assert refused == [
        ("provider.image_input.unsupported", "$.input[0].content[1]", "image input", reason)
    ]
    assert calls == []
    analysis = provider.analyze_request(request)
    assert [(issue["path"], issue["reason"]) for issue in analysis["issues"]] == [
        ("$.input[0].content[1]", reason)
    ]
    assert analysis["decision"] is None


@pytest.mark.parametrize("reviewed", [False, True])
async def test_sends_an_image_to_a_model_that_takes_one(
    monkeypatch: pytest.MonkeyPatch, reviewed: bool
) -> None:
    client, calls = recording(lambda _: ok())
    if reviewed:
        # The catalogue may serve no Cohere model that takes images, so review one as doing so.
        runtime = copy.deepcopy(load_runtime())
        vision = next(
            row["behaviorContractId"]
            for row in runtime["compiled"]["behaviorContractDefinitions"]
            if row["capabilityId"] == "input.image"
        )
        for deployment in runtime["compiled"]["deployments"]:
            if deployment["upstreamModelId"] == TEXT_ONLY:
                for operation in deployment["operations"]:
                    operation["effectiveBehaviorBindings"].append({"behaviorContractId": vision})
        monkeypatch.setattr("tokedex.providers.request_analysis.load_runtime", lambda: runtime)
        provider = lanes(api_key=KEY, http_client=client)
    else:
        provider = lanes(api_key=KEY, http_client=client, input_modalities=["image"])
    request = image_request(TEXT_ONLY if reviewed else MODEL)
    assert provider.analyze_request(request)["issues"] == []
    await provider.invoke(request, ctx())
    sent = json.loads(calls[0].content)["messages"][0]["content"]
    assert [part["type"] for part in sent] == ["text", "image_url"]


async def test_refuses_each_kind_of_attachment_once_for_a_model_that_reads_text() -> None:
    client, calls = recording(lambda _: ok())
    kinds = {"file": "application/pdf", "audio": "audio/wav", "image": "image/png"}
    content = [
        {"type": f"input_{kind}", "source": {"type": "base64", "mediaType": mime, "data": "AAAA"}}
        for kind, mime in kinds.items()
        for _ in range(2)
    ]
    request = CanonicalResponseRequest.model_validate(
        {"model": TEXT_ONLY, "input": [{"type": "message", "role": "user", "content": content}]}
    )
    with pytest.raises(FidelityError) as caught:
        await lanes(api_key=KEY, http_client=client).invoke(request, ctx())
    assert [(issue.path, issue.feature) for issue in caught.value.issues] == [
        ("$.input[0].content[4]", "image input"),
        ("$.input[0].content[0]", "document input"),
        ("$.input[0].content[2]", "audio input"),
    ]
    assert calls == []


def test_input_modalities_must_be_distinct_known_kinds() -> None:
    for wrong in (["image", "image"], ["picture"]):
        with pytest.raises(ConfigurationError):
            cohere(api_key=KEY, input_modalities=wrong)
