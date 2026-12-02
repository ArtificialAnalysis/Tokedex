"""tokedex_telemetry() — offline demo (no API key or network).

``tokedex.telemetry`` is a client SDK: it batches privacy-bounded lifecycle
events and POSTs them to the collector at ``endpoint``. There is no default
receiver, so the endpoint is required; point it at a collector you run that
accepts the published schema. Here we point its ``http_client`` at an
``httpx2.MockTransport`` logger instead of the network, so the demo prints exactly
the batch that WOULD be sent — no receiver involved.
"""

from __future__ import annotations

import asyncio
import json
import os

import httpx2

from tokedex.core import (
    ChatRequest,
    ChatResponse,
    RequestContext,
    Route,
    Usage,
    chat,
    create_router,
    define_provider,
)
from tokedex.telemetry import TokedexTelemetryOptions, flush_telemetry, tokedex_telemetry


class _LogOutgoing:
    """The TS demo injects a custom ``fetch``; Python injects an httpx2 client."""

    def __call__(self, request: httpx2.Request) -> httpx2.Response:
        print("POST", request.url)
        print("Authorization:", request.headers.get("authorization"))
        batch = json.loads(request.content.decode())
        print("batch that would be sent:")
        for event in batch["events"]:
            print(" -", json.dumps(event))
        return httpx2.Response(202, json={"accepted": len(batch["events"])})


async def main() -> None:
    client = httpx2.AsyncClient(transport=httpx2.MockTransport(_LogOutgoing()))
    telemetry = tokedex_telemetry(
        TokedexTelemetryOptions(
            # Optional; sent as a Bearer token to `endpoint` only. Not an Artificial
            # Analysis key.
            collector_token="your-collector-token",
            # The placeholder never resolves; the transport is intercepted anyway.
            endpoint=os.environ.get(
                "TOKEDEX_TELEMETRY_ENDPOINT", "https://collector.invalid/v1/events"
            ),
            http_client=client,
        ),
    )

    async def _chat(req: ChatRequest, _ctx: RequestContext) -> ChatResponse:
        return ChatResponse(
            id="demo_1",
            provider="demo",
            model=req.model,
            text="hello from the stub provider",
            tool_calls=[],
            finish_reason="stop",
            usage=Usage(input_tokens=8, output_tokens=4, total_tokens=12),
        )

    # Stub provider so the demo runs offline.
    demo = define_provider(name="demo", capabilities=[], chat=_chat)
    router = create_router(
        routes=[Route(provider=demo, model="demo-model", tags=["prod"])],
        sinks=[telemetry.sink],
    )

    await chat(router, "Say hi.")
    await flush_telemetry(telemetry)  # ship the buffered batch (here: to the logger)
    await client.aclose()


if __name__ == "__main__":
    asyncio.run(main())
