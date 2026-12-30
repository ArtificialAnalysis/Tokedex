"""What a Group's reviewed losses leave out of a conversation before its capabilities are judged."""

from __future__ import annotations

from collections.abc import Callable, Iterable, Set
from typing import Any

from tokedex.codecs.canonical import MESSAGES
from tokedex.codecs.conversation_details import (
    CONVERSATION_DETAIL_FEATURE_ID,
    conversation_as_text,
    is_tool_item,
    namespaced_calls,
)
from tokedex.codecs.responses_cache import without_cache_marks
from tokedex.core._internal.json import array_value
from tokedex.core.ir import FidelityDegradation, FidelityPolicy

Json = dict[str, Any]

#: What a loss says it gave up when the Group's own admission sent past calls as text.
HISTORY_AS_TEXT = "input.conversation_detail"


def _decision(rules: Iterable[Json], feature: str, policy: FidelityPolicy) -> Json | None:
    if policy != "best_effort":
        return None
    return next((rule for rule in rules if rule["when"].get("semanticFeatureId") == feature), None)


def _loss(decision: Json, **said: Any) -> FidelityDegradation:
    return FidelityDegradation(
        code=decision["resultContract"]["reportCode"],
        action=decision["action"],
        path=decision["when"]["canonicalPath"],
        target="provider_default",
        **said,
    )


def _taken_as_text(
    request: Json, capabilities: Set[str], *, same_protocol: bool, unapproved_custom: bool
) -> Callable[[Json], bool]:
    """Whether the member can take a past call only as text: it admits no such tool, and this turn
    declares none.

    A tool the caller still offers is never left out, so a request that declares one keeps its
    calls and is refused.
    """
    declared = {tool["type"] for tool in array_value(request.get("tools"))}
    replays_search = "tools.web-search" in capabilities or (
        same_protocol and "tools.cached-web-search" in capabilities
    )
    search = not replays_search and not declared & {"web_search", "web_search_preview"}
    functions = "tools.function-roundtrip" not in capabilities and "function" not in declared
    custom = "custom" not in declared and (
        unapproved_custom or "tools.custom-roundtrip" not in capabilities
    )
    namespaced: set[str] = set() if "namespace" in declared else namespaced_calls(request)

    def as_text(item: Json) -> bool:
        if not is_tool_item(item):
            return search
        is_custom = item["type"].startswith("custom_")
        namespace = "tools.namespaced-custom-roundtrip" if is_custom else "tools.namespace"
        if item["callId"] in namespaced and namespace not in capabilities:
            return True
        return custom if is_custom else functions

    return as_text


def history_taken_as_text(
    request: Json,
    capabilities: Set[str],
    rules: Iterable[Json],
    policy: FidelityPolicy,
    *,
    same_protocol: bool,
    unapproved_custom: bool,
) -> tuple[Json, list[FidelityDegradation]]:
    """The conversation with every past call the member can't be sent as text.

    ``unapproved_custom`` says that a custom tool would be sent as a function, which this
    caller isn't approved for.
    """
    decision = _decision(rules, CONVERSATION_DETAIL_FEATURE_ID, policy)
    if decision is None:
        return request, []
    as_text = _taken_as_text(
        request, capabilities, same_protocol=same_protocol, unapproved_custom=unapproved_custom
    )
    carried, paths = conversation_as_text(request, as_text)
    if not paths:
        return request, []
    return carried, [
        _loss(
            decision,
            related_paths=paths,
            feature="conversation detail",
            source=HISTORY_AS_TEXT,
            reason=(
                "This model takes no such tool, so its earlier calls and results "
                "are sent as ordinary text."
            ),
        )
    ]


def _cache_controls(request: Json) -> bool:
    cache: Json = request.get("promptCache") or Json()
    return cache.get("mode") is not None or cache.get("ttl") is not None


def _cache_mark_decision(rules: Iterable[Json], policy: FidelityPolicy) -> Json | None:
    return _decision(rules, "advisory.prompt-cache-breakpoint", policy)


def codec_takes_cache_marks(
    request: Json, dialect: str, rules: Iterable[Json], policy: FidelityPolicy
) -> bool:
    """Whether the codec can be left to place a conversation's cache marks.

    Messages has the same mark, and best effort may leave one out.
    """
    return not _cache_controls(request) and (
        dialect == MESSAGES or _cache_mark_decision(rules, policy) is not None
    )


def without_unread_cache_controls(
    request: Json,
    capabilities: Set[str],
    rules: Iterable[Json],
    policy: FidelityPolicy,
) -> tuple[Json, list[FidelityDegradation]]:
    """The request without the Responses API's cache marks and controls, for a model that takes
    neither."""
    decision = _cache_mark_decision(rules, policy)
    if (
        decision is None
        or not _cache_controls(request)
        or "conversation.explicit-cache-breakpoints" in capabilities
    ):
        return request, []
    return without_cache_marks(request), [
        _loss(
            decision,
            feature="prompt-cache breakpoint",
            source="prompt_cache.breakpoint",
            reason=(
                "This model takes no cache breakpoint, so every breakpoint is dropped and the "
                "provider caches as it would without one."
            ),
        )
    ]
