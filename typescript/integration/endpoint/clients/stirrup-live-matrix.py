#!/usr/bin/env python3
"""Run native Stirrup live-matrix scenarios without protocol adapters."""

from __future__ import annotations

import argparse
import asyncio
import json
import math
import os
from importlib.metadata import version
from pathlib import Path
from typing import Any

from pydantic import BaseModel
from stirrup import Agent, AssistantMessage, TextBlock, Tool, ToolMessage, ToolResult, ToolUseCountMetadata, UserMessage
from stirrup.clients.chat_completions_client import ChatCompletionsClient
from stirrup.clients.open_responses_client import OpenResponsesClient
from stirrup.core.models import SummaryMessage

TOOL_MARKER = "AA_MATRIX_TOOL_731"
ONE_SHOT_MARKER = "AA_MATRIX_ONE_SHOT_419"
REPLAY_MARKER = "violet-731"
# Mirrors foldMarkerText (config/markers.ts): Unicode hyphens and no-break
# spaces read as ASCII in marker comparisons only.
_MARKER_FOLD = str.maketrans({**{chr(code): "-" for code in (*range(0x2010, 0x2016), 0x2212)}, "\u00a0": " ", "\u202f": " "})


def fold_marker_text(text: str) -> str:
    return text.translate(_MARKER_FOLD)


class ExecParams(BaseModel):
    cmd: str


def execute_marker(params: ExecParams) -> ToolResult[ToolUseCountMetadata]:
    expected = f"printf {TOOL_MARKER}"
    if params.cmd != expected:
        return ToolResult(content=f"refused: expected {expected}", metadata=ToolUseCountMetadata(), success=False)
    return ToolResult(content=TOOL_MARKER, metadata=ToolUseCountMetadata(), success=True)


EXEC_TOOL = Tool[ExecParams, ToolUseCountMetadata](
    name="exec_command",
    description=f"Run only `printf {TOOL_MARKER}`.",
    parameters=ExecParams,
    executor=execute_marker,
)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--protocol", choices=("responses", "chat-completions"), required=True)
    parser.add_argument("--fidelity", choices=("strict", "best_effort"), required=True)
    parser.add_argument(
        "--scenario",
        choices=("agent-tool-turn", "agent-native-compaction", "non-agent-one-shot", "non-agent-transcript-replay"),
        required=True,
    )
    parser.add_argument("--context-window", type=int, default=32_000)
    parser.add_argument("--reasoning-effort")
    parser.add_argument("--auto-compact-token-limit", type=int)
    parser.add_argument("--version", action="version", version=f"Stirrup {version('stirrup')}")
    return parser.parse_args()


def make_client(args: argparse.Namespace) -> Any:
    api_key = os.environ.get("AA_ROUTER_STIRRUP_API_KEY")
    if not api_key:
        raise RuntimeError("AA_ROUTER_STIRRUP_API_KEY is required")
    common = {
        "api_key": api_key,
        "base_url": args.base_url.rstrip("/") + "/v1",
        "context_window_tokens": args.context_window,
        "max_retries": 0,
        "max_tokens": 8_192 if args.scenario == "agent-native-compaction" else 2_048,
        "model": args.model,
        "reasoning_effort": args.reasoning_effort,
        "kwargs": {"extra_headers": {"x-tokedex-fidelity-policy": args.fidelity}},
    }
    if args.protocol == "responses":
        return OpenResponsesClient(encrypted_reasoning=True, **common)
    return ChatCompletionsClient(**common)


def text_of(message: AssistantMessage) -> str:
    return "\n".join(block.text for block in message.blocks if isinstance(block, TextBlock))


async def non_agent_one_shot(client: Any) -> dict[str, Any]:
    prompt = f"Which identifier appears in this message: {ONE_SHOT_MARKER}? Answer in one short sentence. Do not call tools."
    response = await client.generate([UserMessage(content=prompt)], {})
    text = text_of(response)
    if ONE_SHOT_MARKER not in fold_marker_text(text):
        raise RuntimeError("one-shot semantic marker was absent")
    return {"semantic_marker": True, "turns": 1, "usage_total": response.token_usage.total}


async def non_agent_replay(client: Any) -> dict[str, Any]:
    first = UserMessage(content=f"Some context for later in this conversation: the project codename is {REPLAY_MARKER}. Acknowledge briefly.")
    first_response = await client.generate([first], {})
    second = UserMessage(content="What is the project codename I mentioned earlier? Answer in one short sentence.")
    second_response = await client.generate([first, first_response, second], {})
    text = text_of(second_response)
    # A correct recall may arrive capitalized at sentence start.
    if REPLAY_MARKER not in fold_marker_text(text).lower():
        raise RuntimeError("transcript replay did not preserve the earlier code")
    return {
        "semantic_marker": True,
        "turns": 2,
        "usage_total": first_response.token_usage.total + second_response.token_usage.total,
    }


async def agent_scenario(client: Any, args: argparse.Namespace) -> dict[str, Any]:
    filler = ""
    cutoff = 0.8
    if args.scenario == "agent-native-compaction":
        compact_limit = args.auto_compact_token_limit or math.floor(args.context_window * 0.55)
        if compact_limit <= 0 or compact_limit >= args.context_window:
            raise RuntimeError("automatic compaction limit must be below the context window")
        filler_repetitions = min(12_000, max(2_400, math.ceil(compact_limit / 4)))
        filler = " Retain this harmless filler until native compaction occurs: " + (
            "context-filler-731 " * filler_repetitions
        )
        cutoff = compact_limit / args.context_window
    prompt = (
        f"Use exec_command exactly once with `printf {TOOL_MARKER}`. "
        f"After reading its output, call the finish tool with {TOOL_MARKER} in the reason "
        "and an empty paths array because the command changes no files."
        f"{filler}"
    )
    agent = Agent(
        client=client,
        context_summarization_cutoff=cutoff,
        max_turns=8 if args.scenario == "agent-native-compaction" else 5,
        name="aa_live_matrix",
        tools=[EXEC_TOOL],
    )
    async with agent.session(output_dir=args.output_dir, cache_on_interrupt=False) as session:
        finish, history, metadata = await session.run(prompt)
    if finish is None or TOOL_MARKER not in finish.reason:
        raise RuntimeError("agent did not finish with the tool marker")
    tool_observed = any(
        isinstance(message, ToolMessage) and message.name == EXEC_TOOL.name and message.success and TOOL_MARKER in str(message.content)
        for segment in history
        for message in segment
    )
    if not tool_observed:
        raise RuntimeError("agent did not execute the required tool")
    summary_count = sum(
        isinstance(message, SummaryMessage)
        for segment in history
        for message in segment
    )
    if args.scenario == "agent-native-compaction" and summary_count == 0:
        raise RuntimeError("Stirrup native context summarization was not observed")
    return {
        "compaction_observed": summary_count > 0,
        "summary_messages": summary_count,
        "tool_observed": tool_observed,
        "turns": sum(isinstance(message, AssistantMessage) for segment in history for message in segment),
        "usage_total": getattr(metadata.get("token_usage"), "total", None),
    }


async def run(args: argparse.Namespace) -> dict[str, Any]:
    args.output_dir.mkdir(parents=True, exist_ok=True)
    client = make_client(args)
    if args.scenario == "non-agent-one-shot":
        assertions = await non_agent_one_shot(client)
    elif args.scenario == "non-agent-transcript-replay":
        assertions = await non_agent_replay(client)
    else:
        assertions = await agent_scenario(client, args)
    return {
        "client": "stirrup-agent" if args.scenario.startswith("agent-") else "stirrup",
        "client_version": version("stirrup"),
        "fidelity": args.fidelity,
        "model": args.model,
        "protocol": args.protocol,
        "scenario": args.scenario,
        "assertions": assertions,
    }


def main() -> None:
    args = parse_args()
    try:
        result = asyncio.run(run(args))
    except Exception as error:
        print(json.dumps({"ok": False, "error_type": type(error).__name__, "error": str(error)}))
        raise SystemExit(1) from None
    print(json.dumps({"ok": True, **result}, sort_keys=True))


if __name__ == "__main__":
    main()
