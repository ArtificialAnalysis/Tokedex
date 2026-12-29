"""Static-only authoring contract for typed buffered and streaming runs.

Pyright checks this file in strict mode. The functions are deliberately not
collected by pytest; their calls exist only to lock public inference/narrowing.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import assert_type

from pydantic import BaseModel

from tokedex import run_tools, stream_tools
from tokedex.core.router import TokedexRouter
from tokedex.core.run import (
    RunCompletedResult,
    RunIncompleteResult,
    RunMaxStepsResult,
    RunResultWithOutput,
    run,
)
from tokedex.core.run_stream import run_stream
from tokedex.core.tools import ToolDef
from tokedex.sdk import AsyncRouter


class Answer(BaseModel):
    answer: str


async def check_core_run_types(router: TokedexRouter, tools: Sequence[ToolDef]) -> None:
    plain = await run(router, "answer", tools=tools)
    if plain.termination_reason == "completed":
        assert_type(plain, RunCompletedResult)
    else:
        assert_type(plain, RunMaxStepsResult | RunIncompleteResult)

    typed = await run(router, "answer", tools=tools, output_schema=Answer)
    if typed.termination_reason == "completed":
        assert_type(typed, RunResultWithOutput[Answer])
        assert_type(typed.output, Answer)
    else:
        assert_type(typed, RunMaxStepsResult | RunIncompleteResult)


async def check_core_stream_types(router: TokedexRouter, tools: Sequence[ToolDef]) -> None:
    async for event in run_stream(
        router,
        "answer",
        tools=tools,
        output_schema=Answer,
    ):
        if event.type == "run.completed":
            if event.result.termination_reason == "completed":
                assert_type(event.result, RunResultWithOutput[Answer])
                assert_type(event.result.output, Answer)
            else:
                assert_type(event.result, RunMaxStepsResult | RunIncompleteResult)


async def check_sdk_run_types(router: AsyncRouter, tools: Sequence[ToolDef]) -> None:
    typed = await run_tools(
        router, "answer", model="fixture-model", tools=tools, output_schema=Answer
    )
    if typed.termination_reason == "completed":
        assert_type(typed, RunResultWithOutput[Answer])
        assert_type(typed.output, Answer)
    else:
        assert_type(typed, RunMaxStepsResult | RunIncompleteResult)

    async for event in stream_tools(
        router,
        "answer",
        model="fixture-model",
        tools=tools,
        output_schema=Answer,
    ):
        if event.type == "run.completed":
            if event.result.termination_reason == "completed":
                assert_type(event.result, RunResultWithOutput[Answer])
                assert_type(event.result.output, Answer)
            else:
                assert_type(event.result, RunMaxStepsResult | RunIncompleteResult)
