"""Native Stirrup tool session shared by the endpoint and coding agent checks."""

from collections.abc import Callable
from pathlib import Path
from typing import Any

from pydantic import BaseModel
from stirrup import Agent, Tool, ToolResult, ToolUseCountMetadata


class ExecParams(BaseModel):
    cmd: str


async def run_task(
    client: Any,
    prompt: str | list[Any],
    output_dir: Path,
    execute: Callable[[ExecParams], ToolResult[ToolUseCountMetadata]],
    description: str,
    *,
    cutoff: float = 0.8,
    max_turns: int = 5,
) -> tuple[Any, list[list[Any]], dict[str, Any]]:
    tool = Tool[ExecParams, ToolUseCountMetadata](
        name="exec_command", description=description, parameters=ExecParams, executor=execute
    )
    agent = Agent(
        client=client,
        context_summarization_cutoff=cutoff,
        max_turns=max_turns,
        name="aa_live_matrix",
        tools=[tool],
    )
    async with agent.session(output_dir=output_dir, cache_on_interrupt=False) as session:
        return await session.run(prompt)
