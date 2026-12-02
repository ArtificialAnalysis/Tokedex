"""Route each turn by asking a decision model one fixed question.

The question never changes: given a trimmed snapshot of the trajectory, which
rung should generate the next assistant turn? The answer is a choice between the
configured rungs with a calibrated probability. Anything that stops the model
from answering (transport failure, timeout, missing credential, an option it
was not offered, low confidence) routes to the main rung, which is the same
default the Sentry turn router applies when its classifier cannot be trusted.
"""

from __future__ import annotations

from typing import cast

from pydantic import JsonValue

from tokedex.adaptive.config import JevOptions, ServerConfig
from tokedex.adaptive.ports import (
    DecisionOracle,
    DecisionRequest,
    JsonObject,
    RouteDecision,
    SecretResolver,
)
from tokedex.adaptive.turns import content_text

_TRUNCATION_MARKER = " …[truncated]… "
_TOOL_ARGS_CHARS = 300


def _clip(text: str, limit: int) -> str:
    """Keep both ends of an over-long text: the head frames it, the tail is newest."""
    text = text.strip()
    if len(text) <= limit:
        return text
    head = max(limit * 2 // 5, 1)
    tail = max(limit - head, 1)
    return text[:head].rstrip() + _TRUNCATION_MARKER + text[-tail:].lstrip()


def _tool_calls(message: JsonObject) -> list[str]:
    calls = message.get("tool_calls")
    if not isinstance(calls, list):
        return []
    summaries: list[str] = []
    for call in calls:
        if not isinstance(call, dict):
            continue
        function = call.get("function")
        name = function.get("name") if isinstance(function, dict) else call.get("name")
        arguments = function.get("arguments") if isinstance(function, dict) else call.get("input")
        args_text = arguments if isinstance(arguments, str) else str(arguments or "")
        summaries.append(f"{name or 'tool'}({_clip(args_text, _TOOL_ARGS_CHARS)})")
    return summaries


def _snapshot_message(message: JsonObject, limit: int) -> JsonObject:
    role = str(message.get("role") or "")
    entry: JsonObject = {"role": role}
    text = _clip(content_text(message), limit)
    if text:
        entry["text"] = text
    calls = _tool_calls(message)
    if calls:
        entry["tool_calls"] = cast(list[JsonValue], calls)
    return entry


def jev_state(
    messages: list[JsonObject],
    *,
    turn_index: int,
    current_rung: str | None,
    options: JevOptions,
) -> JsonObject:
    """Build the JSON snapshot the decision model classifies for one turn."""
    task = next(
        (content_text(m) for m in messages if m.get("role") == "user" and content_text(m).strip()),
        "",
    )
    conversation = [m for m in messages if m.get("role") != "system"]
    recent = conversation[-options.recent_messages :] if options.recent_messages > 0 else []
    return {
        "turn_index": turn_index,
        "current_model": current_rung,
        "task": _clip(task, options.task_head_chars),
        "recent_messages": cast(
            list[JsonValue],
            [_snapshot_message(m, options.message_chars) for m in recent],
        ),
    }


def jev_request(
    config: ServerConfig,
    *,
    request_id: str,
    messages: list[JsonObject],
    turn_index: int,
    current_rung: str | None,
) -> DecisionRequest:
    options = config.jev
    assert options is not None
    rung_ids = {rung.id for rung in config.rungs}
    described = set(options.rung_descriptions)
    if described != rung_ids:
        raise ValueError(f"jev.rung_descriptions must describe exactly {sorted(rung_ids)}")
    return DecisionRequest(
        request_id=request_id,
        model=options.model,
        secret_name=options.api_key_env,
        base_url=options.api_base,
        instructions=options.instructions,
        options=dict(options.rung_descriptions),
        state=cast(
            JsonValue,
            jev_state(
                messages,
                turn_index=turn_index,
                current_rung=current_rung,
                options=options,
            ),
        ),
    )


def apply_decision(config: ServerConfig, decision: RouteDecision) -> tuple[str, str]:
    """Map the model's answer to a rung id and a `decided_by` reason."""
    options = config.jev
    assert options is not None
    main = config.main_rung().id
    if decision.choice not in {rung.id for rung in config.rungs}:
        return main, "jev->unknown-option"
    confidence = decision.probabilities.get(decision.choice, decision.confidence)
    if confidence < options.confidence_threshold:
        return main, f"jev->low-confidence:{decision.choice}:{confidence:.2f}"
    return decision.choice, f"jev:{decision.choice}:{confidence:.2f}"


async def choose_rung(
    oracle: DecisionOracle | None,
    secrets: SecretResolver,
    config: ServerConfig,
    *,
    request_id: str,
    messages: list[JsonObject],
    turn_index: int,
    current_rung: str | None,
    deadline: float | None,
) -> tuple[str, str]:
    """Return ``(rung_id, decided_by)`` for this turn; the main rung on any failure."""
    main = config.main_rung().id
    if oracle is None:
        return main, "jev->no-oracle"
    try:
        request = jev_request(
            config,
            request_id=request_id,
            messages=messages,
            turn_index=turn_index,
            current_rung=current_rung,
        )
        secret = await secrets.resolve(request.secret_name)
        decision = await oracle.decide(request, secret=secret, deadline=deadline)
    except Exception as error:
        return main, f"jev->error:{type(error).__name__}"
    return apply_decision(config, decision)


__all__ = ["apply_decision", "choose_rung", "jev_request", "jev_state"]
