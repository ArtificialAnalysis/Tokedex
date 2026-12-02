"""Native Batch — submit a job through a running gateway, then poll and read it.

Needs TOKEDEX_BATCH_BASE_URL, TOKEDEX_API_KEY and TOKEDEX_BATCH_MODEL, a
public model with a supported deployment for the native Responses operation.
Waits up to TOKEDEX_BATCH_WAIT_SECONDS (default 300). An unfinished job keeps
running unless TOKEDEX_BATCH_CANCEL=1 asks to cancel it.
"""

from __future__ import annotations

import asyncio
import os
import sys
import time

from tokedex import AsyncRouter
from tokedex.sdk.batch import (
    AsyncBatchesResource,
    BatchFileResult,
    BatchInlineResult,
    BatchItem,
)

# Native statuses vary by provider. These are OpenAI's Batch statuses, so check
# `native` for the provider you use: any other status keeps this example polling.
RESULTS_READY = "completed"
ENDED_WITHOUT_RESULTS = {"failed", "expired", "cancelled"}
POLL_SECONDS = 10.0


async def wait_for_job(
    batches: AsyncBatchesResource, job_id: str, wait_seconds: float
) -> str | None:
    """Return the job's terminal status, or None if it is still running after the wait."""
    deadline = time.monotonic() + wait_seconds
    while True:
        status = (await batches.retrieve(job_id)).native.get("status")
        print("native status:", status)
        if isinstance(status, str) and (status == RESULTS_READY or status in ENDED_WITHOUT_RESULTS):
            return status
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return None
        await asyncio.sleep(min(POLL_SECONDS, remaining))


async def main() -> None:
    wait_seconds = float(os.environ.get("TOKEDEX_BATCH_WAIT_SECONDS", "300"))
    async with AsyncRouter(
        base_url=os.environ["TOKEDEX_BATCH_BASE_URL"],
        api_key=os.environ["TOKEDEX_API_KEY"],
    ) as router:
        batches = router.batches
        job = await batches.create(
            model=os.environ["TOKEDEX_BATCH_MODEL"],
            operation="responses",
            items=[BatchItem(custom_id="first", body={"input": "Summarize this."})],
        )
        # Keep the router job ID: it is the only way back to this job.
        print("job:", job.id)

        status = await wait_for_job(batches, job.id, wait_seconds)
        if status is None:
            print("still running; retrieve it later with the job ID")
            if os.environ.get("TOKEDEX_BATCH_CANCEL") == "1":
                cancelled = await batches.cancel(job.id)
                print("cancelling:", cancelled.native.get("status"))
            return
        if status != RESULTS_READY:
            sys.exit(f"job ended without results: {status}")

        result = await batches.results(job.id)
        if isinstance(result, BatchFileResult):
            async for line in result.response.aiter_lines():
                print(line)
        elif isinstance(result, BatchInlineResult):
            print(result.data)
        else:
            print(result.urls)


if __name__ == "__main__":
    asyncio.run(main())
