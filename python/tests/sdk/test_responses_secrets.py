"""Native MCP credentials remain strings publicly and scoped references inside execution."""

from __future__ import annotations

import copy
from collections.abc import AsyncIterator, Mapping
from typing import Any

import pytest

from tokedex import AsyncRouter
from tokedex.core.ir import (
    CanonicalResponse,
    CanonicalResponseRequest,
    CanonicalStreamEvent,
    InvocationSecretRegistry,
    request_dict,
)
from tokedex.engine.runtime import CallOptions, CompiledEngine


def response() -> CanonicalResponse:
    return CanonicalResponse(
        id="fixture-response",
        object="response",
        provider="fixture",
        model="fixture",
        created_at=0,
        status="completed",
        output=[],
    )


@pytest.mark.parametrize("streaming", [False, True])
@pytest.mark.parametrize("failure", [False, True])
async def test_native_responses_scope_mcp_credentials_for_one_operation(
    monkeypatch: pytest.MonkeyPatch,
    streaming: bool,
    failure: bool,
) -> None:
    scopes: list[InvocationSecretRegistry] = []
    authored: dict[str, Any] = {
        "model": "fixture",
        "input": "hello",
        "tools": [
            {
                "type": "mcp",
                "server_label": "fixture",
                "server_url": "https://fixture.invalid",
                "authorization": "fixture-authorization",
                "headers": {"x-fixture": "fixture-header"},
            }
        ],
    }
    before = copy.deepcopy(authored)

    def capture(value: Any, options: CallOptions | None) -> None:
        assert options is not None and isinstance(options.secrets, InvocationSecretRegistry)
        scope = options.secrets
        scopes.append(scope)
        request = request_dict(value)
        assert scope.resolve(request["tools"][0]["authorization"]) == "fixture-authorization"
        assert scope.resolve(request["tools"][0]["headers"]["x-fixture"]) == "fixture-header"
        assert "fixture-authorization" not in repr(request)
        if failure:
            raise RuntimeError("fixture failure")

    async def create(
        self: CompiledEngine, value: Any, options: CallOptions | None = None, **kwargs: Any
    ) -> CanonicalResponse:
        capture(value, options)
        return response()

    async def events(
        self: CompiledEngine, value: Any, options: CallOptions | None = None, **kwargs: Any
    ) -> AsyncIterator[CanonicalStreamEvent]:
        capture(value, options)
        event = CanonicalStreamEvent.model_validate(
            {
                "type": "response.completed",
                "response": response().model_dump(by_alias=True, exclude_unset=True),
                "sequenceNumber": 0,
                "responseId": "fixture-response",
            }
        )
        setattr(
            event,
            "_public_events",
            [
                {
                    "type": "response.completed",
                    "sequence_number": 0,
                    "response": {
                        "id": "fixture-response",
                        "object": "response",
                        "created_at": 0,
                        "model": "fixture",
                        "status": "completed",
                        "output": [],
                    },
                }
            ],
        )
        yield event

    monkeypatch.setattr(CompiledEngine, "create", create)
    monkeypatch.setattr(CompiledEngine, "stream", events)
    async with AsyncRouter(credentials={}) as router:

        async def invoke() -> None:
            if streaming:
                async with router.responses.stream(**authored) as stream:
                    await anext(stream)
            else:
                await router.responses.create(**authored)

        if failure:
            with pytest.raises(RuntimeError, match="fixture failure"):
                await invoke()
        else:
            await invoke()
    assert authored == before
    assert len(scopes) == 1 and scopes[0].disposed


@pytest.mark.parametrize(
    "value",
    [None, 1, {"type": "sensitive_reference", "handle": "foreign", "persistence": "transient"}],
)
async def test_native_mcp_credentials_require_strings(value: Any) -> None:
    async with AsyncRouter(credentials={}) as router:
        with pytest.raises(ValueError):
            await router.responses.create(
                model="fixture",
                input="hello",
                tools=[{"type": "mcp", "server_label": "fixture", "authorization": value}],
            )


async def test_native_messages_scopes_server_token_without_mutating_input(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    scopes: list[InvocationSecretRegistry] = []

    async def count(
        self: CompiledEngine,
        value: CanonicalResponseRequest | Mapping[str, Any],
        options: CallOptions | None = None,
    ) -> tuple[int, bool, None]:
        assert options is not None and isinstance(options.secrets, InvocationSecretRegistry)
        scopes.append(options.secrets)
        request = request_dict(value)
        server = request["providerOptions"]["anthropic"]["mcpServers"][0]
        reference = server["authorizationToken"]
        assert "toolConfiguration" not in server
        from tokedex.codecs.public import native_messages_snapshot

        snapshot = native_messages_snapshot(value)
        assert snapshot is not None and "tool_configuration" not in snapshot["mcp_servers"][0]
        assert options.secrets.resolve(reference) == "fixture-token"
        return 12, False, None

    monkeypatch.setattr(CompiledEngine, "count_tokens", count)
    servers = [
        {
            "type": "url",
            "name": "fixture",
            "url": "https://fixture.invalid",
            "authorization_token": "fixture-token",
            "tool_configuration": None,
        }
    ]
    async with AsyncRouter(credentials={}) as router:
        result = await router.messages.count_tokens(
            model="fixture",
            messages=[{"role": "user", "content": "hello"}],
            extra_body={"mcp_servers": servers},
        )
    assert result.input_tokens == 12 and not result.estimated
    assert servers[0]["authorization_token"] == "fixture-token"
    assert servers[0]["tool_configuration"] is None
    assert scopes[0].disposed


def test_messages_mcp_stream_has_no_reviewed_decoder() -> None:
    from tokedex.codecs.canonical import encode_request
    from tokedex.codecs.public import messages_request
    from tokedex.core.ir import FidelityError

    registry = InvocationSecretRegistry()
    try:
        request = messages_request(
            {
                "model": "fixture",
                "max_tokens": 64,
                "stream": True,
                "messages": [{"role": "user", "content": "hello"}],
                "mcp_servers": [
                    {"type": "url", "name": "fixture", "url": "https://fixture.invalid"}
                ],
            },
            secrets=registry,
        )
        with pytest.raises(FidelityError) as caught:
            encode_request(
                request_dict(request),
                {"operation": {"providerDialectId": "anthropic.messages"}},
                {},
                stream=True,
            )
        assert caught.value.issues[0].path == "$.providerOptions.anthropic.mcpServers"
    finally:
        registry.dispose()
