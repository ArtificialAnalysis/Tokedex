"""structured(): typed parse, strict flag, schema_name/description, non-object guard.

Ports the behavioural assertions of `structured.test.ts`. The TS overload
disambiguation tests (`normalize*Args`: "both prompt and messages", "dynamic-args
smoke", "options form omits messages") are DROPPED — the keyword-only Python
surface makes those call shapes impossible by construction (a `RootModel[str]`
stands in for the TS `z.string()` non-object case).
"""

from __future__ import annotations

import json

import pytest
from pydantic import BaseModel, ConfigDict, RootModel, ValidationError

from tokedex.core.capabilities import ProviderCapability
from tokedex.core.errors import ConfigurationError
from tokedex.core.provider import RequestContext
from tokedex.core.router import Route, create_router
from tokedex.core.structured import structured
from tokedex.core.types import (
    ChatRequest,
    ChatResponse,
    ResponseFormatJsonSchema,
    Usage,
    UserMessage,
)


class _CaptureProvider:
    """Records the request the runner built (so tests can assert the
    response_format shape) and returns a scripted response text."""

    def __init__(self, response_text: str) -> None:
        self.name = "fake"
        self.capabilities: frozenset[ProviderCapability] = frozenset()
        self._text = response_text
        self.last_request: ChatRequest | None = None

    async def chat(self, req: ChatRequest, ctx: RequestContext) -> ChatResponse:
        self.last_request = req
        return ChatResponse(
            id="fake-1",
            provider="fake",
            model=req.model,
            text=self._text,
            tool_calls=[],
            finish_reason="stop",
            usage=Usage(input_tokens=1, output_tokens=1, total_tokens=2),
        )


class Weather(BaseModel):
    city: str
    temp: float


class Single(BaseModel):
    x: str


class OpenSchema(BaseModel):
    model_config = ConfigDict(extra="allow")
    x: str


class StrRoot(RootModel[str]):
    pass


async def test_raises_validation_error_on_non_conforming_json() -> None:
    provider = _CaptureProvider(json.dumps({"city": "Tokyo", "temp": "not a number"}))
    router = create_router(routes=[Route(provider=provider, model="m1")])
    with pytest.raises(ValidationError):
        await structured(router, "weather?", schema=Weather)


async def test_threads_schema_name_and_description() -> None:
    provider = _CaptureProvider(json.dumps({"x": "ok"}))
    router = create_router(routes=[Route(provider=provider, model="m1")])
    await structured(
        router,
        "go",
        schema=Single,
        schema_name="SearchResult",
        description="Structured search result for the query",
    )
    rf = provider.last_request.response_format if provider.last_request else None
    assert isinstance(rf, ResponseFormatJsonSchema)
    assert rf.name == "SearchResult"
    assert rf.description == "Structured search result for the query"


async def test_non_object_schema_raises_configuration_error() -> None:
    provider = _CaptureProvider('"hello"')
    router = create_router(routes=[Route(provider=provider, model="m1")])
    with pytest.raises(ConfigurationError) as excinfo:
        await structured(router, "go", schema=StrRoot)
    assert excinfo.value.data.subkind == "InvalidConfig"
    assert "requires an object schema" in excinfo.value.data.message


async def test_messages_form_preserved() -> None:
    provider = _CaptureProvider(json.dumps({"ok": True}))
    router = create_router(routes=[Route(provider=provider, model="m1")])

    class OkModel(BaseModel):
        ok: bool

    result = await structured(
        router,
        [UserMessage(content="go")],
        schema=OkModel,
    )
    assert result.parsed.ok is True
