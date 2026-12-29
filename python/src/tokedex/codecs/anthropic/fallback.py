"""Closed native fallback grammar shared by request and provider-response codecs.

These checks establish syntax only. The engine separately admits target/account
authority and checks observed serving transitions before granting continuation custody.
"""

from __future__ import annotations

import math
from typing import Any

from tokedex.codecs.shared.termination import MESSAGES_STOP_REASONS
from tokedex.core._internal.json import is_array, is_object

Json = dict[str, Any]


def fields(value: Any, allowed: set[str], path: str) -> Json:
    """Require an object whose protocol-owned fields are installed."""
    if not is_object(value) or set(value) - allowed:
        raise ValueError(f"{path}: unsupported native fields")
    return value


def _choice(value: Any, choices: set[str], path: str) -> None:
    if value is not None and (not isinstance(value, str) or value not in choices):
        raise ValueError(f"{path}: unsupported native value")


def _number(value: Any, minimum: int, path: str) -> None:
    if (
        not isinstance(value, (int, float))
        or isinstance(value, bool)
        or not math.isfinite(value)
        or value < minimum
    ):
        raise ValueError(f"{path}: expected a finite number at least {minimum}")


def _thinking(value: Any) -> None:
    if value is None:
        return
    value = fields(value, {"type", "budget_tokens", "display", "block_binding"}, "thinking")
    kind = value.get("type")
    if kind in {"disabled", "between_tools"}:
        fields(value, {"type"}, "thinking")
        return
    if kind not in {"enabled", "adaptive"}:
        raise ValueError("fallback thinking.type is unsupported")
    if kind == "enabled":
        _number(value.get("budget_tokens"), 1024, "thinking.budget_tokens")
    elif "budget_tokens" in value:
        raise ValueError("adaptive thinking has no budget_tokens")
    _choice(value.get("display"), {"summarized", "omitted", "updates"}, "thinking.display")
    if value.get("block_binding") is not None:
        binding = fields(
            value["block_binding"], {"prefix_mismatch_behavior"}, "thinking.block_binding"
        )
        _choice(
            binding.get("prefix_mismatch_behavior"),
            {"error", "drop_block"},
            "prefix_mismatch_behavior",
        )


def _output(value: Any) -> None:
    if value is None:
        return
    value = fields(value, {"effort", "format", "task_budget"}, "output_config")
    _choice(value.get("effort"), {"low", "medium", "high", "xhigh", "max"}, "output_config.effort")
    if value.get("format") is not None:
        fmt = fields(value["format"], {"type", "schema"}, "output_config.format")
        if fmt.get("type") != "json_schema" or not isinstance(fmt.get("schema"), dict):
            raise ValueError("fallback output format requires JSON schema")
    if value.get("task_budget") is not None:
        budget = fields(value["task_budget"], {"type", "total", "remaining"}, "task_budget")
        if budget.get("type") != "tokens":
            raise ValueError("task_budget.type must be tokens")
        _number(budget.get("total"), 1024, "task_budget.total")
        if budget.get("remaining") is not None:
            _number(budget["remaining"], 0, "task_budget.remaining")


def validate_request(body: Json, betas: list[str]) -> None:
    """Validate fallback and credit syntax without authorizing execution."""
    fallbacks = body.get("fallbacks")
    if fallbacks is not None and fallbacks != "default":
        if not is_array(fallbacks) or len(fallbacks) > 3:
            raise ValueError("fallbacks must be default or at most three entries")
        models: set[str] = set()
        for raw in fallbacks:
            target = fields(
                raw, {"model", "max_tokens", "thinking", "output_config", "speed"}, "fallbacks"
            )
            model = target.get("model")
            if not isinstance(model, str) or not model or model in models:
                raise ValueError("fallback targets require distinct non-empty model IDs")
            models.add(model)
            if target.get("max_tokens") is not None:
                _number(target["max_tokens"], 0, "fallback.max_tokens")
            _choice(target.get("speed"), {"standard", "fast"}, "fallback.speed")
            _thinking(target.get("thinking"))
            _output(target.get("output_config"))
    if fallbacks is not None:
        dates = [beta for beta in betas if beta.startswith("server-side-fallback-")]
        if set(dates) - {"server-side-fallback-2026-06-01", "server-side-fallback-2026-07-01"}:
            raise ValueError("unsupported server-side fallback beta date")
        if fallbacks == "default" and dates and "server-side-fallback-2026-07-01" not in dates:
            raise ValueError("default fallback requires the July beta date")
    credit = body.get("fallback_credit_token")
    if credit is None:
        return
    if fallbacks is not None:
        raise ValueError("fallback credit cannot combine with active fallbacks")
    if isinstance(credit, str):
        return
    token = fields(credit, {"token", "mode"}, "fallback_credit_token")
    if not isinstance(token.get("token"), str) or not 1 <= len(token["token"]) <= 2048:
        raise ValueError("fallback credit token must have length 1..2048")
    _choice(token.get("mode"), {"strict", "best_effort"}, "fallback_credit_token.mode")
    if (
        any(beta.startswith("fallback-credit-") for beta in betas)
        and "fallback-credit-2026-07-01" not in betas
    ):
        raise ValueError("object fallback credit requires the July beta date")


def validate_boundary(value: Any) -> Json:
    """Validate a provider fallback boundary without treating it as authority."""
    block = fields(value, {"type", "from", "to", "trigger"}, "fallback")
    for name in ("from", "to"):
        segment = fields(block.get(name), {"model"}, "fallback." + name)
        if not isinstance(segment.get("model"), str) or not segment["model"]:
            raise ValueError("fallback boundary requires a model")
    trigger = fields(block.get("trigger"), {"type", "category"}, "fallback.trigger")
    if trigger.get("type") != "refusal":
        raise ValueError("fallback trigger must be refusal")
    if trigger.get("category") not in {
        "cyber",
        "cryptanalysis",
        "bio",
        "frontier_llm",
        "reasoning_extraction",
        "general_harms",
    }:
        raise ValueError("fallback refusal category is unsupported")
    return block


def validate_observation(value: Json, *, streaming: bool) -> None:
    """Check semantic constraints beyond the shared structural wire schema."""
    raw = value.get("message", value) if streaming else value
    for location in (raw, raw.get("delta", {})):
        for key in ("container", "diagnostics", "input_transformations"):
            if location.get(key) is not None:
                raise ValueError("native fallback projection does not support provider metadata")
        context = location.get("context_management")
        if context is not None and context != {"applied_edits": []}:
            raise ValueError("native fallback projection does not support applied context edits")
        # The answer decides what each attempt costs, so all of it has to be understood.
        stop = location.get("stop_reason")
        if stop is not None and stop not in MESSAGES_STOP_REASONS:
            raise ValueError("native fallback projection does not support an unknown stop reason")
    blocks = raw.get("content", [])
    if "content_block" in raw:
        blocks = [raw["content_block"]]
    for block in blocks:
        if block.get("type") == "tool_use" and (
            ("caller" in block and block["caller"] != {"type": "direct"})
            or block.get("toolset_name") is not None
        ):
            raise ValueError("native fallback projection does not support server tool identity")
    usage = raw.get("usage", {})
    if "usage" in raw and not usage:
        raise ValueError("native fallback usage is missing")

    def count(value: Any) -> None:
        if (
            type(value) not in {int, float}
            or not math.isfinite(value)
            or value < 0
            or int(value) != value
        ):
            raise ValueError("native billing count must be a nonnegative integer")

    def counts(usage: Json, *, iteration: bool = False) -> None:
        for key in (
            "input_tokens",
            "output_tokens",
            "cache_creation_input_tokens",
            "cache_read_input_tokens",
        ):
            if iteration or usage.get(key) is not None:
                count(usage.get(key))
        for key, names in (
            ("cache_creation", ("ephemeral_1h_input_tokens", "ephemeral_5m_input_tokens")),
            ("server_tool_use", ("web_fetch_requests", "web_search_requests")),
        ):
            if usage.get(key) is not None:
                for name in names:
                    count(usage[key].get(name))

    counts(usage)
    iterations: list[Json] = usage.get("iterations") or []
    for iteration in iterations:
        counts(iteration, iteration=True)
    credit = usage.get("fallback_credit")
    if credit is not None:
        status = credit["status"]
        if status.get("reason") == "variant_fields_present":
            if not status.get("remove_to_redeem"):
                raise ValueError("variant-field credit requires fields to remove")
        elif "remove_to_redeem" in status:
            raise ValueError("credit removal fields require variant_fields_present")
