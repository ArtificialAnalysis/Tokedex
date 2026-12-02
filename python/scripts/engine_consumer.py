"""Internal engine/provider replay; this is not the public SDK consumer."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from typing import Any

import httpx2

# Isolated interpreters omit the script directory; load only our sibling harness.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from consumer_support import main, plain

from tokedex.core import ResponseCallOptions, Route, create_router, respond, stream_response
from tokedex.core.chat import chat as core_chat
from tokedex.core.ir import CanonicalResponseRequest
from tokedex.core.retry import RetryPolicy
from tokedex.core.stream import stream as core_stream
from tokedex.core.types import ChatRequest
from tokedex.engine.chat_lane import helper_lane
from tokedex.engine.runtime import CallDeadline, CallOptions, CompiledEngine
from tokedex.providers.anthropic import anthropic
from tokedex.providers.google import google
from tokedex.providers.openai import openai
from tokedex.providers.openai_compatible import openai_compatible, xai


class EngineSession:
    def __init__(
        self, command: dict[str, Any], client: httpx2.AsyncClient, custom_models: Any, observe: Any
    ):
        self.core = None
        core_provider = None
        spec = command.get("coreProvider")
        if spec is not None:
            common: dict[str, Any] = {
                "api_key": command.get("credentials", {}).get(spec["credential"]),
                "http_client": client,
                **({"headers": spec["headers"]} if "headers" in spec else {}),
                **(
                    {"input_modalities": spec["inputModalities"]}
                    if "inputModalities" in spec
                    else {}
                ),
                **({"capabilities": spec["capabilities"]} if "capabilities" in spec else {}),
            }
            provider_id = spec["providerId"]
            if spec.get("factory") == "openai-compatible":
                core_provider = openai_compatible(
                    **common, base_url=spec["origin"], name=provider_id
                )
            elif provider_id == "openai":
                core_provider = openai(
                    **common,
                    base_url=spec["origin"],
                    api="chat_completions"
                    if spec["dialect"] == "openai.chat-completions"
                    else "responses",
                )
            elif provider_id == "anthropic":
                core_provider = anthropic(**common, base_url=spec["origin"])
            elif provider_id == "google":
                core_provider = google(**common)
            elif provider_id == "xai":
                core_provider = xai(
                    **common,
                    api="responses"
                    if spec["dialect"] == "openai.responses"
                    else "chat_completions",
                )
            else:
                core_provider = openai_compatible(
                    **common,
                    base_url=spec["origin"],
                    name=provider_id,
                    reviewed_host=provider_id,
                )
            self.core = create_router(
                routes=[Route(provider=core_provider, model=spec["model"])],
                retries=(
                    RetryPolicy(max_attempts=spec["retries"]["maxAttempts"])
                    if "retries" in spec
                    else None
                ),
            )
        self.engine = CompiledEngine(
            credentials=command.get("credentials"),
            authority=command.get("authority"),
            custom_models=custom_models,
            http_client=client,
            observer=observe,
        )

    async def close(self) -> None:
        await self.engine.close()

    async def invoke(
        self,
        operation: str,
        input: dict[str, Any],
        call_options: CallOptions,
        lookup_tool: Any,
        native_headers: Any,
        prompt_cache_scope: str | None,
    ) -> Any:
        if self.core is not None:
            core_options = ResponseCallOptions(
                prompt_cache_scope=prompt_cache_scope,
                cancel=call_options.cancel,
                fidelity=call_options.fidelity,
                admit_fidelity=call_options.admit_fidelity or call_options.on_fidelity_decision,
            )
            if operation == "chat.create":
                result: Any = await core_chat(
                    self.core,
                    input,
                    cancel=call_options.cancel,
                    prompt_cache_scope=prompt_cache_scope,
                    fidelity=core_options.fidelity,
                    admit_fidelity=core_options.admit_fidelity,
                )
            elif operation == "chat.stream":
                result = [
                    plain(event)
                    async for event in core_stream(
                        self.core,
                        input,
                        cancel=call_options.cancel,
                        prompt_cache_scope=prompt_cache_scope,
                        fidelity=core_options.fidelity,
                        admit_fidelity=core_options.admit_fidelity,
                    )
                ]
            elif operation == "responses.create":
                canonical = CanonicalResponseRequest.model_validate(input)
                result: Any = await respond(self.core, canonical, core_options)
            elif operation == "responses.stream":
                canonical = CanonicalResponseRequest.model_validate(input)
                result = [
                    plain(event)
                    async for event in stream_response(self.core, canonical, core_options)
                ]
            else:
                raise ValueError("core provider mode requires a Chat or Responses operation")
        elif operation == "responses.create":
            result = await self.engine.create(input, call_options)
        elif operation == "responses.stream":
            result = [plain(event) async for event in self.engine.stream(input, call_options)]
        elif operation in {"chat.create", "chat.stream"}:
            request = ChatRequest.model_validate(input)
            lane = helper_lane(
                self.engine,
                request.model,
                call_options,
                deadline=CallDeadline(call_options.timeout_ms, call_options.cancel),
            )
            if operation == "chat.create":
                result = await lane.chat(request, None)
            else:
                result = [plain(event) async for event in lane.stream(request, None, None)]
        else:
            raise ValueError(f"unknown internal engine operation {operation}")
        return result


if __name__ == "__main__":
    asyncio.run(main(EngineSession))
