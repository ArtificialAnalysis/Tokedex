"""Batch clients expose matching sync/async results without casts or factories."""

from typing import assert_type

import httpx2

from tokedex import AsyncRouter, Router
from tokedex.sdk.batch import BatchItem, BatchJob, BatchResult


def synchronous(client: httpx2.Client, item: BatchItem) -> None:
    with Router(base_url="https://router.test", api_key="fixture", http_client=client) as batch:
        assert_type(
            batch.batches.create(model="fixture", operation="responses", items=[item]), BatchJob
        )
        assert_type(batch.batches.retrieve("job"), BatchJob)
        assert_type(batch.batches.cancel("job"), BatchJob)
        assert_type(batch.batches.results("job", file="errors"), BatchResult)


async def asynchronous(client: httpx2.AsyncClient, item: BatchItem) -> None:
    async with AsyncRouter(
        base_url="https://router.test", api_key="fixture", http_client=client
    ) as batch:
        assert_type(
            await batch.batches.create(model="fixture", operation="responses", items=[item]),
            BatchJob,
        )
        assert_type(await batch.batches.retrieve("job"), BatchJob)
        assert_type(await batch.batches.cancel("job"), BatchJob)
        assert_type(await batch.batches.results("job", file="errors"), BatchResult)
