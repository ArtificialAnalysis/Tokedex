"""OpenAI affinity is scoped on the final HTTP body, including default options."""

import json
from typing import Any, Literal, cast

import httpx2
import pytest

from tokedex.core.errors import ConfigurationError, ProviderError
from tokedex.core.ir import CanonicalResponseRequest, FidelityError
from tokedex.core.provider import CancelToken, RequestContext, RespondFn, ResponseStreamFn
from tokedex.providers.openai import openai


@pytest.mark.parametrize("api", ["chat_completions", "responses"])
@pytest.mark.parametrize("streaming", [False, True])
@pytest.mark.parametrize("source", ["canonical", "defaults", "pass-through"])
async def test_openai_cache_scope(
    api: Literal["chat_completions", "responses"], streaming: bool, source: str
) -> None:
    bodies: list[dict[str, Any]] = []
    key = "fixture-client-key"

    def upstream(request: httpx2.Request) -> httpx2.Response:
        bodies.append(json.loads(request.content))
        return httpx2.Response(400, json={"error": {"message": "fixture rejection"}})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = openai(
            api_key="fixture-credential",
            api=api,
            http_client=client,
            default_args={"prompt_cache_key": key} if source == "defaults" else None,
        )

        invoke = cast(RespondFn, getattr(provider, "invoke"))
        stream_events = cast(ResponseStreamFn, getattr(provider, "stream_events"))

        async def send(scope: str | None, client_key: str = key, keyed: bool = True) -> str | None:
            request: dict[str, Any] = {"model": "fixture-upstream", "input": "hello"}
            if keyed and source == "canonical":
                request["promptCache"] = {"key": client_key}
            if keyed and source == "pass-through":
                if api == "responses":
                    request["extensions"] = {"openai.responses": {"prompt_cache_key": client_key}}
                else:
                    request["providerOptions"] = {
                        "other": {"openai": {"prompt_cache_key": client_key}}
                    }
            ctx = RequestContext(cancel=CancelToken(), prompt_cache_scope=scope)
            canonical = CanonicalResponseRequest.model_validate(request)
            missing_scope = scope is None and (keyed or source == "defaults")
            with pytest.raises(ConfigurationError if missing_scope else ProviderError):
                if streaming:
                    async for _ in stream_events(canonical, ctx):
                        pass
                else:
                    await invoke(canonical, ctx)
            affinity = bodies[-1].get("prompt_cache_key") if bodies else None
            assert affinity is None or isinstance(affinity, str)
            return affinity

        if api == "responses" and source != "canonical":
            # Raw cache extensions are already forbidden on this encoder.
            with pytest.raises(FidelityError):
                await send("fixture-owner-one")
            assert not bodies
            return
        first = await send("fixture-owner-one")
        assert isinstance(first, str) and len(first) == 64 and first != key
        assert await send("fixture-owner-one") == first
        assert await send("fixture-owner-two") != first
        if source != "defaults":
            assert await send("fixture-owner-one", "fixture-other-key") != first
            assert await send("fixture-owner-one", keyed=False) is None
            assert await send(None, keyed=False) is None
        count = len(bodies)
        await send(None)
        assert len(bodies) == count
