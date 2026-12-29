"""Every call option holds on every operation that reaches a provider.

A call that has ended, may not use the provider or may lose nothing is never
sent. TypeScript and Rust run the same table, ``conformance/parity/call-options.v1.json``.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Awaitable, Callable
from typing import Any, NamedTuple, cast

import httpx2
import pytest

from tokedex.core.provider import CancelToken
from tokedex.sdk import (
    AsyncRouter,
    AsyncRouterOptions,
    RouterContinuationOptions,
    run_tools,
    stream_tools,
)
from tokedex.sdk.batch import BatchCallOptions, BatchItem

from . import test_parity as parity

TABLE = cast(dict[str, Any], parity.read_json(parity.CORPUS / "call-options.v1.json"))
OPERATIONS = cast(dict[str, dict[str, Any]], TABLE["operations"])

Call = Callable[[AsyncRouter, dict[str, Any], dict[str, Any]], Awaitable[object]]


def _native(operation: str) -> Call:
    # The driver passes `callbacks` on as keywords.
    return lambda router, body, call: parity.native(router, operation, body, {"callbacks": call})


async def _run_tools(router: AsyncRouter, body: dict[str, Any], call: dict[str, Any]) -> object:
    return await run_tools(router, "Reply ready.", tools=[], **body, **call)


async def _stream_tools(router: AsyncRouter, body: dict[str, Any], call: dict[str, Any]) -> object:
    async for event in stream_tools(router, "Reply ready.", tools=[], **body, **call):
        # A failed run ends its stream with an event, and raises nothing.
        if event.type in ("run.failed", "run.cancelled"):
            raise RuntimeError(event)
    return None


async def _create_batch(router: AsyncRouter, body: dict[str, Any], call: dict[str, Any]) -> object:
    return await router.batches.create(
        model=body["model"],
        operation=body["operation"],
        client_dialect_id=body["clientDialectId"],
        items=[BatchItem(custom_id=item["customId"], body=item["body"]) for item in body["items"]],
        options=BatchCallOptions(**call),
    )


CALLS: dict[str, Call] = {
    "run_tools": _run_tools,
    "stream_tools": _stream_tools,
    "batches.create": _create_batch,
}


def _cancelled() -> CancelToken:
    token = CancelToken()
    token.abort()
    return token


def _turn_down(_decision: object) -> None:
    raise ValueError("not that")


class Option(NamedTuple):
    call: dict[str, Any] = {}
    router: dict[str, Any] = {}
    lossy: bool = False
    slow_key: bool = False


OPTIONS = {
    "cancelled": Option({"cancel": _cancelled()}),
    "no time left": Option({"timeout_ms": 0}),
    # A busy event loop holds the timer back, so only the deadline itself can stop the call.
    "time runs out as the key is read": Option({"timeout_ms": 5}, slow_key=True),
    "another provider only": Option({"providers": ["cohere"]}),
    "the Router's list of another provider": Option(router={"providers": ["cohere"]}),
    "strict": Option({"fidelity": "strict"}, lossy=True),
    "the caller turns the losses down": Option({"admit_fidelity": _turn_down}, lossy=True),
}
# A Batch job is submitted whole, so a submission takes no timeout.
WITHOUT = {"batches.create": ("no time left", "time runs out as the key is read")}


async def send(name: str, option: Option) -> tuple[int, BaseException | None]:
    """How many requests the call sent, and what it raised."""
    operation = OPERATIONS[name]
    sent = 0

    async def refuse(_request: httpx2.Request) -> httpx2.Response:
        nonlocal sent
        sent += 1
        return httpx2.Response(400, json={"error": {"message": "refused"}})

    def key(binding: str) -> str | None:
        if option.slow_key:
            time.sleep(0.01)
        return TABLE["credentials"].get(binding)

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(refuse), timeout=None) as client,
        AsyncRouter(
            AsyncRouterOptions(
                credentials=key,
                continuation=RouterContinuationOptions(owner_key=TABLE["ownerKey"]),
                authority=parity.authority(operation["authority"]),
                http_client=client,
                batch_receipt_secret="obvious-fixture-receipt",
                **option.router,
            )
        ) as router,
    ):
        body = cast(dict[str, Any], operation["body"])
        if option.lossy:
            body = {**body, **operation["lossy"]}
        try:
            await (CALLS.get(name) or _native(name))(router, body, dict(option.call))
        except (Exception, asyncio.CancelledError) as error:  # noqa: BLE001 - every refusal counts
            return sent, error
    return sent, None


@pytest.mark.parametrize("name", OPERATIONS)
async def test_the_call_reaches_the_provider_without_them(name: str) -> None:
    assert (await send(name, Option()))[0] == 1
    if "lossy" in OPERATIONS[name]:
        assert (await send(name, Option(lossy=True)))[0] == 1


@pytest.mark.parametrize(
    ("name", "option"),
    [
        (name, option)
        for name, operation in OPERATIONS.items()
        for option, asked in OPTIONS.items()
        if not (asked.lossy and "lossy" not in operation) and option not in WITHOUT.get(name, ())
    ],
)
async def test_the_option_sends_nothing(name: str, option: str) -> None:
    sent, error = await send(name, OPTIONS[option])
    assert sent == 0
    assert error is not None
    assert "unexpected keyword" not in str(error), "the operation takes the option"
