"""Responses parsing keeps the native request, result, refusal and dialect contracts."""

import asyncio
import json
from datetime import date
from types import SimpleNamespace
from typing import Annotated, Any

import httpx2
import pytest
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

from tokedex import AsyncRouter, Router, RouterCustomModel
from tokedex.core import CancelToken
from tokedex.core.errors import NetworkError
from tokedex.engine import GatewayError


class Answer(BaseModel):
    ready: bool


def response(content: list[dict[str, Any]], *, status: str = "completed") -> dict[str, Any]:
    return {
        "object": "response",
        "id": "resp_fixture",
        "created_at": 0,
        "model": "unlisted",
        "status": status,
        "output": [
            {
                "type": "message",
                "id": "msg_fixture",
                "role": "assistant",
                "status": "completed",
                "content": content,
            },
        ],
        "provider_extension": {"kept": True},
        "previous_response_id": None,
    }


def test_gateway_parse_uses_responses_directly_and_preserves_native_response() -> None:
    native = response([{"type": "output_text", "text": '{"ready":true}'}])
    seen: list[dict[str, Any]] = []

    def transport(request: httpx2.Request) -> httpx2.Response:
        assert request.url.path == "/v1/responses"
        seen.append(json.loads(request.content))
        return httpx2.Response(200, json=native)

    with (
        httpx2.Client(transport=httpx2.MockTransport(transport)) as http,
        Router(base_url="https://gateway.invalid", api_key="fixture", http_client=http) as client,
    ):
        parsed = client.responses.parse(
            model="unlisted", input="answer", text_format=Answer, text={"verbosity": "low"}
        )
        assert parsed.output_parsed == Answer(ready=True)
        assert parsed.model_dump(exclude_unset=True) == native
        assert parsed.output_text == '{"ready":true}' and parsed.id == "resp_fixture"
        with pytest.raises(ValueError, match="text.format"):
            client.responses.parse(
                model="unlisted", text_format=Answer, text={"format": {"type": "json_object"}}
            )
        assert len(seen) == 1
        assert seen[0]["text"] == {
            "verbosity": "low",
            "format": {
                "type": "json_schema",
                "name": "response",
                "strict": True,
                "schema": {
                    "type": "object",
                    "properties": {"ready": {"type": "boolean"}},
                    "required": ["ready"],
                    "additionalProperties": False,
                },
            },
        }


def test_gateway_parse_preserves_a_required_nullable_field() -> None:
    class NullableAnswer(BaseModel):
        comment: str | None

    def transport(request: httpx2.Request) -> httpx2.Response:
        assert request.url.path == "/v1/responses"
        assert json.loads(request.content)["text"]["format"]["schema"] == {
            "type": "object",
            "properties": {"comment": {"anyOf": [{"type": "string"}, {"type": "null"}]}},
            "required": ["comment"],
            "additionalProperties": False,
        }
        native = response([{"type": "output_text", "text": '{"comment":null}'}])
        return httpx2.Response(200, json=native)

    with (
        httpx2.Client(transport=httpx2.MockTransport(transport)) as http,
        Router(base_url="https://gateway.invalid", api_key="fixture", http_client=http) as client,
    ):
        parsed = client.responses.parse(
            model="unlisted", input="Return an empty comment.", text_format=NullableAnswer
        )
        assert parsed.output_parsed == NullableAnswer(comment=None)


@pytest.mark.parametrize(
    ("status", "content"),
    [
        ("incomplete", [{"type": "output_text", "text": "partial"}]),
        ("completed", [{"type": "refusal", "refusal": "declined"}]),
        ("completed", []),
    ],
)
async def test_parse_returns_unparsed_refusal_or_unfinished_output(
    status: str, content: list[dict[str, Any]]
) -> None:
    native = response(content, status=status)
    async with (
        httpx2.AsyncClient(
            transport=httpx2.MockTransport(lambda _: httpx2.Response(200, json=native))
        ) as http,
        AsyncRouter(
            base_url="https://gateway.invalid", api_key="fixture", http_client=http
        ) as client,
    ):
        parsed = await client.responses.parse(model="unlisted", input="answer", text_format=Answer)
        assert parsed.output_parsed is None and parsed.model_dump(exclude_unset=True) == native


async def test_parse_validates_final_text_and_refuses_messages_only_models() -> None:
    native = response([{"type": "output_text", "text": '{"other":"value"}'}])
    requests: list[str] = []

    def transport(request: httpx2.Request) -> httpx2.Response:
        requests.append(request.url.path)
        return httpx2.Response(200, json=native)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(transport)) as http:
        async with AsyncRouter(
            base_url="https://gateway.invalid", api_key="fixture", http_client=http
        ) as gateway:
            with pytest.raises(ValidationError):
                await gateway.responses.parse(model="unlisted", text_format=Answer)
        async with AsyncRouter(
            http_client=http,
            custom_models=[
                RouterCustomModel(
                    "messages-only",
                    "https://provider.invalid",
                    protocol="anthropic.messages",
                    messages={"api_version": "2023-06-01", "max_output_tokens": 256},
                )
            ],
        ) as embedded:
            with pytest.raises(GatewayError):
                await embedded.responses.parse(
                    model="messages-only", input="hi", text_format=Answer
                )
    assert requests == ["/v1/responses"]


async def test_embedded_parse_and_create_send_the_same_native_responses_request() -> None:
    requests: list[dict[str, Any]] = []
    native = response([{"type": "output_text", "text": '{"ready":true}'}])
    native["usage"] = {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2}

    def provider(request: httpx2.Request) -> httpx2.Response:
        assert request.url.path == "/v1/responses"
        requests.append(json.loads(request.content))
        return httpx2.Response(200, json=native)

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(provider)) as http,
        AsyncRouter(
            http_client=http,
            custom_models=[
                RouterCustomModel(
                    "fixture", "https://provider.invalid", protocol="openai.responses"
                )
            ],
        ) as client,
    ):
        parsed = await client.responses.parse(
            model="fixture", input="answer", text_format=Answer, store=False
        )
        ordinary = await client.responses.create(
            model="fixture", input="answer", text=requests[0]["text"], store=False
        )
    assert parsed.output_parsed == Answer(ready=True)
    assert parsed.output_text == ordinary.output_text and requests[0] == requests[1]


@pytest.mark.parametrize("gateway", [False, True], ids=["embedded", "gateway"])
async def test_parse_rejects_numeric_strings_and_accepts_json_dates(gateway: bool) -> None:
    class Rating(BaseModel):
        rating: int
        recorded_on: date

    replies = iter(
        [
            '{"rating":"3","recorded_on":"2025-03-07"}',
            '{"rating":3,"recorded_on":"2025-03-07"}',
        ]
    )

    def provider(request: httpx2.Request) -> httpx2.Response:
        fmt = json.loads(request.content)["text"]["format"]
        assert fmt["strict"] is True
        assert fmt["schema"]["properties"]["rating"]["type"] == "integer"
        native = response([{"type": "output_text", "text": next(replies)}])
        native["usage"] = {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2}
        return httpx2.Response(200, json=native)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(provider)) as http:
        client = (
            AsyncRouter(base_url="https://gateway.invalid", api_key="fixture", http_client=http)
            if gateway
            else AsyncRouter(
                http_client=http,
                custom_models=[
                    RouterCustomModel(
                        "fixture", "https://provider.invalid", protocol="openai.responses"
                    )
                ],
            )
        )
        async with client:
            with pytest.raises(ValidationError) as error:
                await client.responses.parse(model="fixture", text_format=Rating, store=False)
            assert [(item["loc"], item["type"]) for item in error.value.errors()] == [
                (("rating",), "int_type")
            ]

            parsed = await client.responses.parse(model="fixture", text_format=Rating, store=False)
            assert parsed.output_parsed == Rating(rating=3, recorded_on=date(2025, 3, 7))


def test_parse_accepts_closed_nested_models_and_refuses_unconstrained_records() -> None:
    class Nested(BaseModel):
        answer: Annotated[Answer, Field(description="The answer")]

    class OpenRecord(BaseModel):
        arbitrary: dict[str, Any]

    requests: list[dict[str, Any]] = []

    def provider(request: httpx2.Request) -> httpx2.Response:
        requests.append(json.loads(request.content))
        return httpx2.Response(
            200, json=response([{"type": "output_text", "text": '{"answer":{"ready":true}}'}])
        )

    with (
        httpx2.Client(transport=httpx2.MockTransport(provider)) as http,
        Router(base_url="https://gateway.invalid", api_key="fixture", http_client=http) as client,
    ):
        with pytest.raises(ValueError, match="strict-compatible"):
            client.responses.parse(model="fixture", input="answer", text_format=OpenRecord)
        assert not requests
        parsed = client.responses.parse(model="fixture", input="answer", text_format=Nested)
    assert parsed.output_parsed == Nested(answer=Answer(ready=True))
    fmt = requests[0]["text"]["format"]
    assert fmt["strict"] is True
    assert fmt["schema"]["properties"]["answer"]["properties"]["ready"] == {"type": "boolean"}


@pytest.mark.parametrize("gateway", [False, True], ids=["embedded", "gateway"])
@pytest.mark.parametrize(
    "stop", ["cancel-in-validation", "budget-across-hooks", "expired-in-schema"]
)
async def test_parse_preserves_operation_controls_through_user_hooks(
    gateway: bool, stop: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    clock = [0.0]
    token = CancelToken()
    monkeypatch.setattr("tokedex.engine.runtime.time", SimpleNamespace(monotonic=lambda: clock[0]))

    def prepare(_schema: dict[str, Any]) -> None:
        clock[0] += 1.1 if stop == "expired-in-schema" else 0.6

    class TimedAnswer(BaseModel):
        model_config = ConfigDict(json_schema_extra=prepare)
        ready: bool

        @field_validator("ready")
        @classmethod
        def validate_ready(cls, value: bool) -> bool:
            if stop == "cancel-in-validation":
                token.abort()
            else:
                clock[0] += 0.6
            return value

    paths: list[str] = []

    def provider(request: httpx2.Request) -> httpx2.Response:
        paths.append(request.url.path)
        native = response([{"type": "output_text", "text": '{"ready":true}'}])
        native["usage"] = {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2}
        return httpx2.Response(200, json=native)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(provider)) as http:
        client = (
            AsyncRouter(base_url="https://gateway.invalid", api_key="fixture", http_client=http)
            if gateway
            else AsyncRouter(
                http_client=http,
                custom_models=[
                    RouterCustomModel(
                        "fixture", "https://provider.invalid", protocol="openai.responses"
                    )
                ],
            )
        )
        expected = (
            asyncio.CancelledError if stop == "cancel-in-validation" and gateway else NetworkError
        )
        async with client:
            with pytest.raises(expected) as raised:
                await client.responses.parse(
                    model="fixture",
                    input="answer",
                    text_format=TimedAnswer,
                    cancel=token,
                    timeout_ms=1000,
                    store=False,
                )
        if isinstance(raised.value, NetworkError):
            assert raised.value.data.subkind == (
                "Abort" if stop == "cancel-in-validation" else "Timeout"
            )
    assert paths == ([] if stop == "expired-in-schema" else ["/v1/responses"])
