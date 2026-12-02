"""Project chat transcripts into source routing-turn context.

This is the portable extraction of the transcript helpers in the pinned source
``aa_router.server``.  It deliberately knows nothing about HTTP, providers, or
storage; target adapters pass normalized message dictionaries in and receive a
deterministic :class:`TurnContext` plus stable identity fingerprints.
"""

from __future__ import annotations

import hashlib
import json
import re
from typing import cast

from pydantic import JsonValue

from tokedex.adaptive.domain import TaskClass, TurnContext
from tokedex.adaptive.ports import JsonObject
from tokedex.adaptive.recent import latest_tool_text, scan_messages

_FENCED_BLOCK_RE = re.compile(r"```[^\n]*\n(.*?)```", re.DOTALL)
_LAST_COMMAND_MAX_CHARS = 2000

# Source aliases plus the Codex-native spelling covered by the target-fix oracle.
_TOOL_NAME_ALIASES = {
    "code_exec": "run_command",
    "execute_code": "run_command",
    "exec_command": "run_command",
    "bash": "run_command",
    "python": "run_command",
    "shell": "run_command",
    "shell_command": "run_command",
    "local_shell_call": "run_command",
    "terminal": "run_command",
}


def content_text(message: JsonObject) -> str:
    """Return the text projection used by source conversation identity."""
    content = message.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(
            str(block.get("text", "")) if isinstance(block, dict) else str(block)
            for block in content
        )
    return str(content or "")


# Non-text content part types across the dialects the router speaks. `content_text`
# projects only `.text`, so without this an image part is invisible to classification
# and fingerprinting while still being forwarded to whichever rung was picked.
_NON_TEXT_PARTS: dict[str, str] = {
    "image_url": "image",
    "input_image": "image",
    "image": "image",
    "input_audio": "audio",
    "audio": "audio",
    "file": "file",
    "input_file": "file",
    "document": "file",
    "video": "video",
    "input_video": "video",
}


def required_modalities(messages: list[JsonObject]) -> set[str]:
    """Non-text input kinds present in a transcript; empty when it is text-only."""
    found: set[str] = set()
    for message in messages:
        content = message.get("content")
        if not isinstance(content, list):
            continue
        for block in content:
            if not isinstance(block, dict):
                continue
            kind = _NON_TEXT_PARTS.get(str(block.get("type", "")))
            if kind is not None:
                found.add(kind)
    return found


def conversation_key(messages: list[JsonObject]) -> str:
    """Stable source identity: SHA-256(system prompt + first user message)."""
    system = next(
        (content_text(message) for message in messages if message.get("role") == "system"), ""
    )
    first_user = next(
        (content_text(message) for message in messages if message.get("role") == "user"), ""
    )
    return hashlib.sha256(f"{system}\x00{first_user}".encode()).hexdigest()[:16]


def _non_text_signature(message: JsonObject) -> str:
    """Stable digest of a message's non-text parts.

    `content_text` projects only `.text`, so without this a client that swapped an
    image while keeping the same words would produce an identical fingerprint - the
    turn would read as unchanged to conversation identity, replay detection and the
    reasoning stores.
    """
    content = message.get("content")
    if not isinstance(content, list):
        return ""
    parts: list[str] = []
    for raw in cast(list[object], content):
        if not isinstance(raw, dict):
            continue
        block = cast(JsonObject, raw)
        if block.get("type") in {"text", "input_text"}:
            continue
        parts.append(json.dumps(block, sort_keys=True, separators=(",", ":")))
    return hashlib.sha256("\x00".join(parts).encode()).hexdigest()[:16] if parts else ""


def message_fingerprint(message: JsonObject) -> str:
    """Identify one message while excluding provider-mintable tool-call IDs."""
    calls_value = message.get("tool_calls")
    calls = calls_value if isinstance(calls_value, list) else []
    call_signature = "\x00".join(
        f"{function.get('name', '')}\x1f{function.get('arguments', '')}"
        for call in calls
        if isinstance(call, dict) and isinstance(function := call.get("function"), dict)
    )
    payload = f"{message.get('role', '')}\x00{content_text(message)}\x00{call_signature}"
    # Appended only when there IS non-text content. Adding an unconditional separator
    # would change the hash of every text-only message ever fingerprinted, so on
    # deploy every live conversation would fail the prefix check, reset its state and
    # lose its cache, reasoning and settled-request replay.
    signature = _non_text_signature(message)
    if signature:
        payload = f"{payload}\x00{signature}"
    return hashlib.sha256(payload.encode()).hexdigest()[:16]


def transcript_fingerprints(messages: list[JsonObject]) -> list[str]:
    """Return the source per-message fingerprint sequence."""
    return [message_fingerprint(message) for message in messages]


def terminus_command_list(text: str) -> list[str] | None:
    """Return nonblank Terminus ``commands[].keystrokes``, or ``None``."""
    candidate = text.strip()
    for raw in [candidate, *_FENCED_BLOCK_RE.findall(candidate)]:
        raw = raw.strip()
        if not raw.startswith("{"):
            continue
        try:
            parsed = cast(JsonValue, json.loads(raw))
        except ValueError:
            continue
        commands = parsed.get("commands") if isinstance(parsed, dict) else None
        if not isinstance(commands, list):
            continue
        keystrokes = [
            command.get("keystrokes", "") for command in commands if isinstance(command, dict)
        ]
        return [
            keystroke.strip()
            for keystroke in keystrokes
            if isinstance(keystroke, str) and keystroke.strip()
        ]
    return None


def terminus_keystrokes(text: str) -> str | None:
    """Join a Terminus reply's keystrokes into the source shell proxy."""
    keystrokes = terminus_command_list(text)
    if keystrokes is None:
        return None
    return "\n".join(keystrokes) or None


def terminus_task_complete(text: str) -> bool:
    """Return whether a Terminus reply explicitly completes the task."""
    candidate = text.strip()
    for raw in [candidate, *_FENCED_BLOCK_RE.findall(candidate)]:
        raw = raw.strip()
        if not raw.startswith("{"):
            continue
        try:
            parsed = cast(JsonValue, json.loads(raw))
        except ValueError:
            continue
        if isinstance(parsed, dict) and "task_complete" in parsed:
            return parsed["task_complete"] is True
    return False


def last_assistant_command(messages: list[JsonObject]) -> str | None:
    """Project the previous assistant reply to the source shell-intent input."""
    text = next(
        (
            content_text(message)
            for message in reversed(messages)
            if message.get("role") == "assistant"
        ),
        None,
    )
    if not text:
        return None
    keystrokes = terminus_keystrokes(text)
    if keystrokes is not None:
        return keystrokes[:_LAST_COMMAND_MAX_CHARS] or None
    blocks = _FENCED_BLOCK_RE.findall(text)
    command = (blocks[-1] if blocks else text).strip()
    return command[:_LAST_COMMAND_MAX_CHARS] or None


def no_command_reply(messages: list[JsonObject]) -> bool:
    """Return whether the latest assistant Terminus reply is a wait poll."""
    text = next(
        (
            content_text(message)
            for message in reversed(messages)
            if message.get("role") == "assistant"
        ),
        None,
    )
    return text is not None and terminus_command_list(text) == []


def narration_reply(messages: list[JsonObject]) -> bool:
    """Return whether the latest assistant reply is prose, not Terminus JSON."""
    text = next(
        (
            content_text(message)
            for message in reversed(messages)
            if message.get("role") == "assistant"
        ),
        None,
    )
    return text is not None and terminus_command_list(text) is None


def unchanged_terminal_output(messages: list[JsonObject]) -> bool:
    """Return whether the two latest user/terminal projections are identical."""
    outputs = [content_text(message) for message in messages if message.get("role") == "user"]
    return len(outputs) >= 2 and outputs[-1] == outputs[-2]


def tool_call_action(call: JsonValue) -> tuple[str, str | None]:
    """Return classifier tool name and bounded command/code from one call."""
    call_object = call if isinstance(call, dict) else {}
    function_value = call_object.get("function")
    function = function_value if isinstance(function_value, dict) else {}
    name = str(function.get("name") or call_object.get("name") or "")
    raw_arguments = (
        function.get("arguments")
        if function
        else call_object.get("input", call_object.get("arguments"))
    )
    if isinstance(raw_arguments, str):
        try:
            parsed = cast(JsonValue, json.loads(raw_arguments))
            arguments = parsed if isinstance(parsed, dict) else {}
        except ValueError:
            arguments = {}
    else:
        arguments = raw_arguments if isinstance(raw_arguments, dict) else {}
    command = next(
        (
            value[:_LAST_COMMAND_MAX_CHARS]
            for key in ("command", "code", "cmd", "script")
            if isinstance(value := arguments.get(key), str) and value.strip()
        ),
        None,
    )
    return _TOOL_NAME_ALIASES.get(name.lower(), name) or "run_command", command


def _assistant_tool_calls(message: JsonObject) -> list[JsonValue]:
    """OpenAI ``tool_calls`` or Anthropic ``tool_use`` content blocks."""
    calls_value = message.get("tool_calls")
    if isinstance(calls_value, list) and calls_value:
        return [call for call in calls_value]
    content = message.get("content")
    if not isinstance(content, list):
        return []
    return [
        block for block in content if isinstance(block, dict) and block.get("type") == "tool_use"
    ]


def last_tool_action(
    messages: list[JsonObject],
) -> tuple[str, str | None, tuple[str, ...]] | None:
    """Return the source lagged proxy from the latest assistant tool-call turn."""
    for message in reversed(messages):
        if message.get("role") != "assistant":
            continue
        calls = _assistant_tool_calls(message)
        if not calls:
            return None
        actions = [tool_call_action(call) for call in calls]
        name, command = actions[-1]
        return name, command, tuple(value for _, value in actions if value)
    return None


def last_tool_result_text(messages: list[JsonObject]) -> str:
    """Latest tool-result body, including Anthropic ``tool_result`` user blocks."""
    return latest_tool_text(messages)


# Alphanumeric-ish runs: base64/hex file dumps, minified bundles. A block may
# span consecutive line-wrapped rows (xxd -p wraps at 60 columns, MIME base64
# at 76, both under a single-line floor), while the 40-character per-line floor
# keeps ordinary prose, identifiers, and URLs out of the dense bucket. The
# entropy and periodicity filters in `_dense_chars` do the fine screening.
_DENSE_RUN = re.compile(r"[A-Za-z0-9+/=_-]{40,}(?:\r?\n[A-Za-z0-9+/=_-]{40,})*")


def _dense_chars(text: str) -> int:
    """Characters belonging to genuinely high-entropy runs.

    A run must use a real alphabet (16+ distinct characters) AND not be
    periodic: fixed-stride 8-character slices of repeating patterns collapse to
    a handful of distinct values, while slices of actual base64/hex data are
    effectively all distinct. BPE compresses periodic padding like repetition,
    so it must stay at the prose rate.
    """

    total = 0
    for match in _DENSE_RUN.finditer(text):
        run = match.group()
        if len(set(run)) < 16:
            continue
        offsets = range(0, len(run) - 8, 64)
        if offsets:
            slices = {run[offset : offset + 8] for offset in offsets}
            if len(slices) * 2 < len(offsets):
                continue
        total += len(run)
    return total


def estimate_input_tokens(text: str) -> int:
    """Density-aware token estimate for the routing context and window guard.

    Prose averages ~4 characters per token, but high-entropy runs (base64, hex
    file dumps) tokenize at ~1.5 - measured on grok-4.6, which counted a 1.47MB
    base64 blob as 997,771 tokens. A flat ``len // 4`` understates such content
    ~2.7x, so the context guard kept byte-heavy turns on a rung whose
    provider-side window they had already blown.
    """

    dense = _dense_chars(text)
    return (dense * 2) // 3 + (len(text) - dense) // 4


def _estimation_texts(message: JsonObject) -> list[str]:
    """Every text payload the wire will carry, for sizing purposes only.

    ``content_text`` is the identity projection and must stay stable; it reads
    only block ``text`` fields, which leaves an Anthropic-native tool_result's
    nested ``content`` payload invisible. The wire forwards that payload, so the
    size estimate has to count it.
    """

    texts = [content_text(message)]
    calls = message.get("tool_calls")
    if isinstance(calls, list):
        # Tool-call arguments carry file writes and other large payloads; the
        # wire forwards them verbatim.
        for call in calls:
            if isinstance(call, dict) and isinstance(function := call.get("function"), dict):
                arguments = function.get("arguments")
                if isinstance(arguments, str):
                    texts.append(arguments)
    content = message.get("content")
    if isinstance(content, list):
        for block in content:
            if not isinstance(block, dict):
                continue
            if block.get("type") == "tool_use":
                tool_input = block.get("input")
                if tool_input is not None:
                    texts.append(json.dumps(tool_input, separators=(",", ":"), ensure_ascii=False))
                continue
            if block.get("type") != "tool_result":
                continue
            nested = block.get("content")
            if isinstance(nested, str):
                texts.append(nested)
            elif isinstance(nested, list):
                texts.extend(
                    str(inner.get("text", "")) for inner in nested if isinstance(inner, dict)
                )
    return texts


def estimate_messages_input_tokens(messages: list[JsonObject]) -> int:
    """Density-aware estimate for a whole transcript.

    Character counts aggregate BEFORE the per-rate division: flooring each
    payload independently would count a transcript of many short messages as
    near zero.
    """

    dense_chars = 0
    other_chars = 0
    for message in messages:
        for text in _estimation_texts(message):
            dense = _dense_chars(text)
            dense_chars += dense
            other_chars += len(text) - dense
    return (dense_chars * 2) // 3 + other_chars // 4


def turn_context(
    messages: list[JsonObject],
    turn: int,
    current_endpoint_id: str | None,
    elapsed_seconds: float,
) -> TurnContext:
    """Build the source-derived lagged-proxy context for chat or native tools."""
    input_tokens = estimate_messages_input_tokens(messages)
    if turn == 0:
        return TurnContext(
            task_class=TaskClass.PLANNING,
            input_tokens=input_tokens,
            current_endpoint_id=current_endpoint_id,
            elapsed_seconds=elapsed_seconds,
        )

    action = last_tool_action(messages)
    signals = scan_messages(messages)
    if action is not None:
        tool_name, last_command, peer_commands = action
        text = last_tool_result_text(messages)
        wait_signal = False
    else:
        tool_name = "run_command"
        last_command = last_assistant_command(messages)
        peer_commands = None
        text = next(
            (
                content_text(message)
                for message in reversed(messages)
                if message.get("role") == "user"
            ),
            "",
        )
        wait_signal = no_command_reply(messages) or unchanged_terminal_output(messages)

    return TurnContext(
        task_class=None,
        turn_index=turn,
        tool_name=tool_name,
        text=text,
        text_is_tool_result=action is not None,
        last_command=last_command,
        peer_commands=peer_commands,
        wait_signal=wait_signal,
        input_tokens=input_tokens,
        current_endpoint_id=current_endpoint_id,
        elapsed_seconds=elapsed_seconds,
        recent_severity=signals.severity,
        tests_passed=signals.tests_passed,
        recent_write_count=signals.recent_write_count,
        recent_edit_count=signals.recent_edit_count,
        recent_read_count=signals.recent_read_count,
        recent_plan_count=signals.recent_plan_count,
    )


__all__ = [
    "content_text",
    "conversation_key",
    "last_assistant_command",
    "last_tool_action",
    "last_tool_result_text",
    "message_fingerprint",
    "narration_reply",
    "no_command_reply",
    "terminus_command_list",
    "terminus_keystrokes",
    "terminus_task_complete",
    "tool_call_action",
    "transcript_fingerprints",
    "turn_context",
    "unchanged_terminal_output",
]
