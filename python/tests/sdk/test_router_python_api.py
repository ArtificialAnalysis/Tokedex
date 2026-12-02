"""The Python facade validates authoring input before dispatch and scopes credentials."""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from dataclasses import asdict
from functools import partial

import pytest
from pydantic import SecretStr

from tokedex import run_tools, stream_tools
from tokedex.core.chat import ChatCallOptions
from tokedex.core.chat_lane import ChatLane, FinalResponse
from tokedex.core.stream import StreamCallOptions
from tokedex.core.types import ChatDelta, ChatRequest, ChatResponse, Usage, UserMessage
from tokedex.sdk import AsyncRouter, AsyncRouterOptions, Router, RouterCustomModel, RouterOptions


@pytest.mark.parametrize("options_type", [RouterOptions, AsyncRouterOptions])
@pytest.mark.parametrize("use_callback", [False, True])
def test_configuration_protects_secrets_before_building_a_client(
    options_type: type[RouterOptions] | type[AsyncRouterOptions], use_callback: bool
) -> None:
    marker = "obvious-fixture-secret"
    keys = {"PROVIDER_KEY": marker}
    reads: list[str] = []

    def lookup(values: dict[str, str], name: str) -> str | None:
        reads.append(name)
        return values.get(name)

    # A partial's own repr includes its arguments, including the plaintext key.
    options = options_type(
        credentials=partial(lookup, keys) if use_callback else keys,
        custom_models=[
            RouterCustomModel("static", "https://fixture.invalid", api_key=marker),
            RouterCustomModel("dynamic", "https://fixture.invalid", api_key=partial(str, marker)),
        ],
        batch_receipt_secret=marker,
    )
    assert isinstance(options.custom_models[0].api_key, SecretStr)
    assert isinstance(options.batch_receipt_secret, SecretStr)
    assert marker not in repr(options)
    assert marker not in json.dumps(asdict(options), default=str)
    assert reads == []
    assert callable(options.credentials)
    for value in ("fixture-first", "fixture-rotated"):
        keys["PROVIDER_KEY"] = value
        assert options.credentials("PROVIDER_KEY") == SecretStr(value)


@pytest.mark.parametrize("client", [Router, AsyncRouter])
def test_gateway_key_validation_keeps_value_out_of_diagnostics(
    client: type[Router] | type[AsyncRouter],
) -> None:
    marker = "obvious invalid fixture"
    with pytest.raises(ValueError, match="api_key") as error:
        client(base_url="https://fixture.invalid", api_key=SecretStr(marker))
    assert marker not in str(error.value)


@pytest.mark.parametrize("operation", ["run", "run_stream"])
async def test_helpers_preserve_mapping_authoring_until_core_validation(
    operation: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen: list[ChatRequest] = []
    response = ChatResponse(
        id="fixture-response",
        provider="fixture",
        model="fixture-model",
        text='{"value":"hello"}',
        tool_calls=[],
        finish_reason="stop",
        usage=Usage(input_tokens=1, output_tokens=1, total_tokens=2),
    )

    async def complete(request: ChatRequest, options: ChatCallOptions | None) -> ChatResponse:
        seen.append(request)
        return response

    async def stream(
        request: ChatRequest,
        options: StreamCallOptions | None,
        on_final: FinalResponse | None,
    ) -> AsyncIterator[ChatDelta]:
        seen.append(request)
        yield ChatDelta(text=response.text, finish_reason="stop", usage=response.usage)
        if on_final is not None:
            on_final(response)

    def lane(*args: object, **kwargs: object) -> ChatLane:
        return ChatLane(provider="fixture", model="fixture-model", chat=complete, stream=stream)

    monkeypatch.setattr("tokedex.sdk.tool_runs.helper_lane", lane)
    router = AsyncRouter()
    messages = ({"role": "system", "content": "Be concise."}, UserMessage(content="hello"))
    if operation == "run":
        result = await run_tools(
            router,
            messages,
            model="fixture-model",
            tools=[],
            stream_options={"include_usage": False},
            reasoning={"effort": "low"},
        )
        assert result.final_response.text == response.text
    else:
        events = [
            event
            async for event in stream_tools(
                router,
                messages,
                model="fixture-model",
                tools=[],
                stream_options={"include_usage": False},
                reasoning={"effort": "low"},
            )
        ]
        assert events[-1].type == "run.completed"
    assert len(seen) == 1
    assert [(message.role, message.content) for message in seen[0].messages] == [
        ("system", "Be concise."),
        ("user", "hello"),
    ]
    await router.close()
    assert seen[0].reasoning is not None and seen[0].reasoning.effort == "low"
    assert seen[0].stream_options is not None
    assert seen[0].stream_options.include_usage is False
    assert messages == ({"role": "system", "content": "Be concise."}, UserMessage(content="hello"))
