"""Public native SDK and helper qualification; canonical fixtures use engine_consumer."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from typing import Any, ClassVar

import httpx2

from tokedex import run_tools, stream_tools

# Isolated interpreters omit the script directory; load only our sibling harness.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from consumer_support import Answer, main, plain

from tokedex.core.ir import create_in_memory_continuation_lease_store
from tokedex.core.types import ChatStreamOptions
from tokedex.engine.runtime import CallOptions
from tokedex.engine.state import create_in_memory_response_continuation_store
from tokedex.sdk import AsyncRouter, AsyncRouterOptions, RouterContinuationOptions
from tokedex.sdk._not_given import NOT_GIVEN
from tokedex.sdk.batch import BatchDownloadsResult, BatchFileResult, BatchItem


class SdkSession:
    # A process accepts one command at a time. Only the next command can
    # resume this owner's two-turn transcript, never another conversation.
    _prior: ClassVar[RouterContinuationOptions | None] = None

    @classmethod
    def _continuation(cls, command: dict[str, Any]) -> RouterContinuationOptions:
        prior, cls._prior = cls._prior, None
        config = command.get("continuation", {})
        owner = config.get("ownerKey")
        if "resume" not in config:
            return RouterContinuationOptions(owner_key=owner)
        if not owner:
            raise ValueError("a conversation requires a continuation owner")
        if config["resume"]:
            if prior is None or owner != prior.owner_key:
                raise ValueError("no matching conversation")
            return prior
        cls._prior = RouterContinuationOptions(
            owner_key=owner,
            store=create_in_memory_response_continuation_store(),
            lease_store=create_in_memory_continuation_lease_store(),
        )
        return cls._prior

    def __init__(
        self, command: dict[str, Any], client: httpx2.AsyncClient, custom_models: Any, observe: Any
    ):
        self.command = command
        continuation = self._continuation(command)
        if gateway := command.get("gateway"):
            self.router = AsyncRouter(
                base_url=gateway["baseUrl"], api_key=gateway["apiKey"], http_client=client
            )
            return
        self.router = AsyncRouter(
            AsyncRouterOptions(
                credentials=command.get("credentials"),
                now=(lambda: command["routingTimeMs"] / 1000)
                if "routingTimeMs" in command
                else None,
                continuation=continuation,
                batch_receipt_secret=command.get("batch", {}).get("receiptSecret"),
                xiaomi_batch_origin=command.get("batch", {}).get("xiaomiBatchOrigin"),
                batch_owner_key=command.get("batch", {}).get("ownerKey", "embedded"),
                authority=command.get("authority"),
                providers=command.get("routerProviders"),
                custom_models=custom_models,
                http_client=client,
                observer=observe,
            )
        )

    async def close(self) -> None:
        await self.router.close()

    async def invoke(
        self,
        operation: str,
        input: dict[str, Any],
        call_options: CallOptions,
        lookup_tool: Any,
        native_headers: Any,
        prompt_cache_scope: str | None,
    ) -> Any:
        if operation == "models":
            result: Any = list(dict.fromkeys(entry.id for entry in await self.router.models.list()))
        elif operation == "models.discover":
            result = (await self.router.models.discover()).model_dump(exclude_unset=True)
        elif operation == "limits.retrieve":
            result = (await self.router.limits.retrieve()).model_dump(exclude_unset=True)
        elif operation == "models.list":
            result = [
                entry.model_dump(by_alias=True, exclude_unset=True)
                for entry in await self.router.models.list()
            ]
        elif operation.startswith("batches."):
            batches = self.router.batches
            if operation == "batches.create":
                result = await batches.create(
                    model=input["model"],
                    operation=input["operation"],
                    client_dialect_id=input.get("clientDialectId"),
                    items=[
                        BatchItem(custom_id=item["customId"], body=item["body"])
                        for item in input["items"]
                    ],
                )
            elif operation == "batches.retrieve":
                result = await batches.retrieve(input["id"])
            elif operation == "batches.cancel":
                result = await batches.cancel(input["id"])
            elif operation == "batches.results":
                output = await batches.results(input["id"], file=input.get("file"))
                if isinstance(output, BatchFileResult):
                    try:
                        response = output.response
                        result = {
                            "kind": "file",
                            "body": (await response.aread()).decode(),
                            "status": response.status_code,
                            "contentType": response.headers.get("content-type"),
                            "cacheControl": response.headers.get("cache-control"),
                            "headerNames": sorted(response.headers),
                        }
                    finally:
                        await output.response.aclose()
                elif isinstance(output, BatchDownloadsResult):
                    result = {"kind": "downloads", "urls": dict(output.urls)}
                else:
                    result = {"kind": "inline", "data": output.data}
            else:
                raise ValueError("unknown Batch operation")
        elif operation.startswith("native."):
            resource_name, _, delivery = operation.removeprefix("native.").rpartition(".")
            resource = {
                "generate_content": self.router.generate_content,
                "responses": self.router.responses,
                "messages": self.router.messages,
                "chat.completions": self.router.chat.completions,
            }[resource_name]
            names = (
                {
                    "generationConfig": "generation_config",
                    "systemInstruction": "system_instruction",
                    "toolConfig": "tool_config",
                    "safetySettings": "safety_settings",
                }
                if resource_name == "generate_content"
                else {}
            )
            keywords = {
                **{names.get(key, key): value for key, value in input.items()},
                "fidelity": call_options.fidelity,
                "cancel": call_options.cancel,
                "timeout_ms": call_options.timeout_ms,
                "on_fidelity_decision": call_options.on_fidelity_decision,
                "admit_fidelity": call_options.admit_fidelity,
                "providers": call_options.providers,
                "provider_order": call_options.provider_order,
                "on_served": call_options.on_served,
            }
            if call_options.on_response_projection_report is not None:
                keywords["on_response_projection_report"] = (
                    call_options.on_response_projection_report
                )
            if native_headers is not None:
                keywords["extra_headers"] = native_headers
            if delivery == "parse" and resource_name == "responses":
                parsed = await self.router.responses.parse(text_format=Answer, **keywords)
                result = {"response": plain(parsed), "output_parsed": plain(parsed.output_parsed)}
            elif delivery == "create":
                result = await resource.create(**keywords)
            elif delivery == "count_tokens" and resource_name == "messages":
                result = await self.router.messages.count_tokens(**keywords)
            elif delivery == "stream":
                result = [plain(event) async for event in resource.stream(**keywords)]
            else:
                raise ValueError(f"unknown native delivery {delivery}")
        elif operation in {"tools.run", "tools.stream"}:
            lookup = lookup_tool()
            stream_options = (
                ChatStreamOptions.model_validate(input["streamOptions"])
                if input.get("streamOptions") is not None
                else None
            )
            if operation == "tools.run":
                result = await run_tools(
                    self.router,
                    input["prompt"],
                    model=input["model"],
                    client_dialect_id=input.get("clientDialectId", NOT_GIVEN),
                    tools=[lookup],
                    max_steps=input.get("maxSteps", 3),
                    stream_options=stream_options,
                    output_schema=Answer if input.get("finalSchema") else None,
                    seed=input.get("seed", NOT_GIVEN),
                    max_output_tokens=input.get(
                        "maxOutputTokens", self.command.get("maxOutputTokens")
                    ),
                    fidelity=call_options.fidelity,
                    cancel=call_options.cancel,
                    timeout_ms=call_options.timeout_ms,
                    on_fidelity_decision=call_options.on_fidelity_decision,
                    admit_fidelity=call_options.admit_fidelity,
                )
            else:
                result = [
                    plain(event)
                    async for event in stream_tools(
                        self.router,
                        input["prompt"],
                        model=input["model"],
                        client_dialect_id=input.get("clientDialectId", NOT_GIVEN),
                        tools=[lookup],
                        max_steps=input.get("maxSteps", 3),
                        stream_options=stream_options,
                        output_schema=Answer if input.get("finalSchema") else None,
                        seed=input.get("seed", NOT_GIVEN),
                        max_output_tokens=input.get(
                            "maxOutputTokens", self.command.get("maxOutputTokens")
                        ),
                        fidelity=call_options.fidelity,
                        cancel=call_options.cancel,
                        timeout_ms=call_options.timeout_ms,
                        on_fidelity_decision=call_options.on_fidelity_decision,
                        admit_fidelity=call_options.admit_fidelity,
                    )
                ]
        else:
            raise ValueError(f"unknown public SDK operation {operation}")
        return result


if __name__ == "__main__":
    asyncio.run(main(SdkSession))
