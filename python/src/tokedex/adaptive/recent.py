"""Last-N tool results for the heuristic classifier.

``turns.py`` already projects the latest tool name and command. This module
looks a few results further back so a traceback two turns ago still pins DEBUG,
and a clean test run after a write can cheapen the next turn.
"""

from __future__ import annotations

import json
import re
from typing import Literal, cast

from pydantic import BaseModel, ConfigDict

from tokedex.adaptive.ports import JsonObject

Kind = Literal["write", "edit", "read", "plan", "other"]

_WINDOW = 3

# Needle -> score. Highest hit in a result body wins.
_ERROR_SCORE: dict[str, float] = {
    "out of memory": 1.0,
    "memoryerror": 1.0,
    "cannot allocate memory": 1.0,
    "connection refused": 1.0,
    "connectionrefusederror": 1.0,
    "econnrefused": 1.0,
    "traceback (most recent call last)": 0.7,
    "modulenotfounderror:": 0.7,
    "importerror:": 0.7,
    "no module named ": 0.7,
    "command not found": 0.7,
    "not found\n": 0.7,
    "/usr/bin/env: ": 0.7,
    "assertionerror": 0.7,
    "valueerror:": 0.7,
    "syntaxerror:": 0.7,
    "timed out": 0.7,
    "timeouterror": 0.7,
    "timeout expired": 0.7,
    "deadline exceeded": 0.7,
    "filenotfounderror:": 0.7,
    "no such file or directory": 0.7,
    "file does not exist": 0.7,
    "exit code 1": 0.3,
    "exit code 2": 0.3,
    "exit status 1": 0.3,
    "returned non-zero": 0.3,
    "exited with code": 0.3,
}

_KIND: dict[str, Kind] = {
    "write": "write",
    "create_file": "write",
    "new_file": "write",
    "write_file": "write",
    "edit": "edit",
    "multiedit": "edit",
    "multi_edit": "edit",
    "notebookedit": "edit",
    "str_replace": "edit",
    "str_replace_based_edit_tool": "edit",
    "text_editor": "edit",
    "patch": "edit",
    "apply_patch": "edit",
    "read": "read",
    "view": "read",
    "read_file": "read",
    "search_files": "read",
    "ls": "read",
    "list_dir": "read",
    "glob": "read",
    "find": "read",
    "tree": "read",
    "cat": "read",
    "grep": "read",
    "search": "read",
    "ripgrep": "read",
    "rg": "read",
    "todowrite": "plan",
    "todo_write": "plan",
    "todo": "plan",
    "update_plan": "plan",
}

_SHELL = frozenset(
    {
        "bash",
        "shell",
        "shell_command",
        "local_shell_call",
        "terminal",
        "run_command",
        "exec_command",
        "code_exec",
        "execute_code",
        "python",
    }
)

# Write / edit checked before read so `cat /x > out` counts as a write.
_SHELL_NEEDLES: tuple[tuple[Kind, tuple[str, ...]], ...] = (
    (
        "write",
        (
            "cat >",
            "cat >>",
            "echo >",
            "echo >>",
            "tee ",
            "printf >",
            "printf >>",
            "> /",
            ">> /",
            "<< 'eof'",
            "<<eof",
            "<<'eof'",
            "<< eof",
        ),
    ),
    (
        "edit",
        (
            "sed -i",
            "sed --in-place",
            "awk -i inplace",
            "perl -i",
            "perl -p -i",
            "perl -pi",
            "patch ",
            "patch -p",
        ),
    ),
    (
        "read",
        (
            "cat /",
            "cat ./",
            "cat ../",
            "grep ",
            "ls ",
            "ls -",
            "find ",
            "head ",
            "tail ",
            "wc ",
            "diff ",
            "which ",
            "ps ",
            "df ",
            "du ",
            "stat ",
            "file ",
            "less ",
            "more ",
        ),
    ),
)

_PASS_HINTS = (
    " passed",
    "passed in",
    "tests passed",
    "all tests passed",
    "test ok",
    "test result: ok",
    "passed.\n",
    "tests pass",
    "\nok ",
    "✓ ",
)
_FAIL_HINTS = ("✗ ", "fatal:", "assertionerror", "error:")
_COUNTED_FAIL = re.compile(r"(?<!\d)([1-9]\d*)\s*(?:failed|failure|failures|errors|error)\b")


class RecentWindow(BaseModel):
    """Counts and scores over the last few tool calls / results."""

    model_config = ConfigDict(frozen=True)

    severity: float = 0.0
    tests_passed: bool = False
    recent_write_count: int = 0
    recent_edit_count: int = 0
    recent_read_count: int = 0
    recent_plan_count: int = 0


def severity_of(text: str) -> float:
    """Highest error score found in one tool-result body."""
    low = text.lower()
    return max((score for needle, score in _ERROR_SCORE.items() if needle in low), default=0.0)


def tool_kind(name: str, command: str | None = None) -> Kind:
    """write / edit / read / plan from a tool name, or from the shell line."""
    key = name.strip().lower()
    if key in _KIND:
        return _KIND[key]
    if key not in _SHELL or not command:
        return "other"
    low = command.lower()
    for kind, needles in _SHELL_NEEDLES:
        if any(needle in low for needle in needles):
            return kind
    return "other"


def latest_tool_text(messages: list[JsonObject]) -> str:
    """Newest tool-result body, or empty."""
    for message in reversed(messages):
        texts = _result_bodies(message)
        if texts:
            return "\n".join(texts)
    return ""


def scan_messages(messages: list[JsonObject], window: int = _WINDOW) -> RecentWindow:
    """Walk a chat transcript and fill a :class:`RecentWindow`."""
    bodies: list[str] = []
    calls: list[tuple[str, str | None]] = []
    keep = max(window, 1)
    for message in messages:
        calls.extend(_calls_in(message))
        bodies.extend(_result_bodies(message))

    writes = edits = reads = plans = 0
    for name, command in calls[-keep:]:
        kind = tool_kind(name, command)
        if kind == "write":
            writes += 1
        elif kind == "edit":
            edits += 1
        elif kind == "read":
            reads += 1
        elif kind == "plan":
            plans += 1

    return RecentWindow(
        severity=max((severity_of(body) for body in bodies[-keep:]), default=0.0),
        tests_passed=_latest_clean_pass(bodies[-keep:]),
        recent_write_count=writes,
        recent_edit_count=edits,
        recent_read_count=reads,
        recent_plan_count=plans,
    )


def _latest_clean_pass(bodies: list[str]) -> bool:
    """Newest test-like result wins, so a later ``1 failed`` vetoes an earlier pass."""
    for body in reversed(bodies):
        if _looks_like_test_output(body):
            return _clean_pass(body)
    return False


def _looks_like_test_output(text: str) -> bool:
    low = text.lower()
    return (
        any(hint in low for hint in _PASS_HINTS)
        or any(hint in low for hint in _FAIL_HINTS)
        or _COUNTED_FAIL.search(low) is not None
    )


def _clean_pass(text: str) -> bool:
    low = text.lower()
    if not any(hint in low for hint in _PASS_HINTS):
        return False
    if any(hint in low for hint in _FAIL_HINTS):
        return False
    return _COUNTED_FAIL.search(low) is None


def _as_text(value: object) -> str:
    if isinstance(value, str):
        return value
    if not isinstance(value, list):
        return ""
    parts: list[str] = []
    for raw in cast(list[object], value):
        if isinstance(raw, str):
            parts.append(raw)
        elif isinstance(raw, dict):
            item = cast(dict[str, object], raw)
            text = item.get("text")
            if isinstance(text, str):
                parts.append(text)
            elif item.get("type") == "tool_result":
                parts.append(_as_text(item.get("content")))
    return "\n".join(part for part in parts if part)


def _calls_in(message: JsonObject) -> list[tuple[str, str | None]]:
    raw = message.get("tool_calls")
    if isinstance(raw, list) and raw:
        return [_name_and_command(cast(JsonObject, call)) for call in raw if isinstance(call, dict)]
    content = message.get("content")
    if not isinstance(content, list):
        return []
    return [
        _name_and_command(cast(JsonObject, block))
        for block in content
        if isinstance(block, dict) and block.get("type") == "tool_use"
    ]


def _name_and_command(call: JsonObject) -> tuple[str, str | None]:
    function = call.get("function")
    fn: dict[str, object] = cast(dict[str, object], function) if isinstance(function, dict) else {}
    name = str(fn.get("name") or call.get("name") or "")
    raw: object = fn.get("arguments") if fn else call.get("input", call.get("arguments"))
    args: dict[str, object] = {}
    if isinstance(raw, dict):
        args = cast(dict[str, object], raw)
    elif isinstance(raw, str):
        try:
            parsed = json.loads(raw)
        except ValueError:
            parsed = None
        if isinstance(parsed, dict):
            args = cast(dict[str, object], parsed)
    command = next(
        (
            value
            for key in ("command", "code", "cmd", "script")
            if isinstance(value := args.get(key), str) and value.strip()
        ),
        None,
    )
    return name, command


def _result_bodies(message: JsonObject) -> list[str]:
    if message.get("role") == "tool":
        text = _as_text(message.get("content"))
        return [text] if text else []
    content = message.get("content")
    if not isinstance(content, list):
        return []
    out: list[str] = []
    for block in content:
        if isinstance(block, dict) and block.get("type") == "tool_result":
            text = _as_text(block.get("content"))
            if text:
                out.append(text)
    return out
