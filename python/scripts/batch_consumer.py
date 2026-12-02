"""NDJSON driver for the public Batch client against an explicitly configured gateway."""

from __future__ import annotations

import asyncio
import json
import os
import sys
from typing import Any, cast

import httpx2

from tokedex import AsyncRouter
from tokedex.core import redact_secrets
from tokedex.sdk.batch import (
    AsyncBatchesResource,
    BatchClientError,
    BatchDownloadsResult,
    BatchFileResult,
    BatchItem,
    BatchOperation,
    BatchResultOptions,
)


async def consume(client: AsyncBatchesResource, command: dict[str, Any]) -> dict[str, Any]:
    operation = command.get("operation")
    if operation == "create":
        value = command["submission"]
        if value["operation"] not in (
            "chat.completions",
            "responses",
            "messages",
            "generateContent",
        ):
            raise ValueError("Invalid Batch submission operation")
        job = await client.create(
            model=value["model"],
            operation=cast(BatchOperation, value["operation"]),
            items=[
                BatchItem(custom_id=item["customId"], body=item["body"]) for item in value["items"]
            ],
            client_dialect_id=value.get("clientDialectId"),
        )
    elif operation == "retrieve":
        job = await client.retrieve(command["id"])
    elif operation == "cancel":
        job = await client.cancel(command["id"])
    elif operation == "results":
        selected = command.get("file")
        if selected not in (None, "output", "errors"):
            raise ValueError("Invalid Batch results file")
        result = await client.results(command["id"], BatchResultOptions(file=selected))
        if isinstance(result, BatchFileResult):
            try:
                await result.response.aread()
                return {"ok": True, "result": {"kind": "file", "body": result.response.text}}
            finally:
                await result.response.aclose()
        if isinstance(result, BatchDownloadsResult):
            return {"ok": True, "result": {"kind": "downloads", "urls": dict(result.urls)}}
        return {"ok": True, "result": {"kind": "inline", "data": result.data}}
    else:
        raise ValueError("Unknown Batch consumer operation")
    return {"ok": True, "job": {"id": job.id, "native": dict(job.native)}}


async def main() -> None:
    base_url = os.environ.get("TOKEDEX_BATCH_BASE_URL")
    api_key = os.environ.get("TOKEDEX_BATCH_API_KEY")
    embedded = os.environ.get("TOKEDEX_BATCH_EMBEDDED") == "true"
    if not embedded and (not base_url or not api_key):
        raise SystemExit("TOKEDEX_BATCH_BASE_URL and TOKEDEX_BATCH_API_KEY are required")
    async with httpx2.AsyncClient(timeout=120) as transport:
        if embedded:
            router = AsyncRouter(
                http_client=transport,
                batch_owner_key=os.environ.get("TOKEDEX_BATCH_OWNER_KEY", "embedded"),
                fireworks_account_id=os.environ.get("TOKEDEX_FIREWORKS_ACCOUNT_ID"),
                xiaomi_batch_origin=os.environ.get("TOKEDEX_XIAOMI_BATCH_ORIGIN"),
            )
        else:
            assert base_url and api_key
            router = AsyncRouter(base_url=base_url, api_key=api_key, http_client=transport)
        async with router as client:
            for line in sys.stdin:
                if not line.strip():
                    continue
                try:
                    command: object = json.loads(line)
                    if not isinstance(command, dict):
                        raise ValueError("Batch consumer command must be a JSON object")
                    output = await consume(client.batches, cast("dict[str, Any]", command))
                except Exception as error:
                    details: dict[str, Any] = {
                        "kind": type(error).__name__,
                        "message": redact_secrets(str(error), [api_key] if api_key else []),
                    }
                    if isinstance(error, BatchClientError):
                        details["status"] = error.status
                    output = {"ok": False, "error": details}
                print(json.dumps(output, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    asyncio.run(main())
