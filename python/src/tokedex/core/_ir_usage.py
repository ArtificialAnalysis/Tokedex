"""Normalize complete and streamed provider usage under explicit profile semantics."""

from __future__ import annotations

import copy
import math
from collections.abc import Mapping
from typing import Any, cast

from tokedex.core._ir_validation import CanonicalValidationError, validate

_COUNTS = (
    "inputTokens",
    "outputTokens",
    "totalTokens",
    "cachedTokens",
    "cacheWriteTokens",
    "reasoningTokens",
    "answerTokens",
    "acceptedPredictionTokens",
    "rejectedPredictionTokens",
    "toolUseTokens",
)


USAGE_DISCLOSURE_EXTENSION = "tokedex.usage"
"""Where usage records a provider count that normalization corrected."""


def _validate_counts(raw: Mapping[str, Any], path: str) -> None:
    for key in _COUNTS:
        if key in raw:
            value = raw[key]
            if (
                type(value) not in (int, float)
                or not math.isfinite(value)
                or value < 0
                or int(value) != value
            ):
                raise CanonicalValidationError(
                    path + "." + key, "must be a finite non-negative integer"
                )


def normalize_provider_usage(
    raw: Mapping[str, Any], profile: Mapping[str, Any], path: str = "$.usage"
) -> dict[str, Any]:
    _validate_counts(raw, path)
    semantics = profile["usage"]
    incoming, outgoing = raw.get("inputTokens", 0), raw.get("outputTokens", 0)
    reasoning = raw.get("reasoningTokens", 0)
    if semantics["inputTokens"] == "cache_exclusive":
        incoming += raw.get("cachedTokens", 0) + raw.get("cacheWriteTokens", 0)
    elif semantics["inputTokens"] != "cache_inclusive":
        raise CanonicalValidationError(path, "unknown input usage semantics")
    mode = semantics["outputTokens"]
    if mode == "reasoning_exclusive":
        outgoing += reasoning
    elif mode == "infer_from_total":
        if reasoning and "totalTokens" not in raw:
            raise CanonicalValidationError(
                path + ".totalTokens",
                "is required to infer whether reasoning tokens are bundled or additive",
            )
        if reasoning and raw["totalTokens"] == incoming + outgoing + reasoning:
            outgoing += reasoning
    elif mode != "reasoning_inclusive":
        raise CanonicalValidationError(path, "unknown output usage semantics")
    if "totalTokens" in raw and raw["totalTokens"] != incoming + outgoing:
        raise CanonicalValidationError(
            path + ".totalTokens", "is inconsistent with the provider profile usage semantics"
        )
    inp = {
        key: raw[key] for key in ("cachedTokens", "cacheWriteTokens", "toolUseTokens") if key in raw
    }
    out = {
        key: raw[key]
        for key in (
            "reasoningTokens",
            "answerTokens",
            "acceptedPredictionTokens",
            "rejectedPredictionTokens",
        )
        if key in raw
    }
    # A host that cuts generation off at the cap can count a few more reasoning tokens than it
    # generated. With no answer count to contradict it, reasoning is clamped to the output it is
    # part of, and the provider's figure is kept as a disclosure; every other count stays as sent.
    overcounted = "reasoningTokens" in raw and "answerTokens" not in raw and reasoning > outgoing
    if overcounted:
        reasoning = out["reasoningTokens"] = outgoing
    if "reasoningTokens" in raw and "answerTokens" not in raw:
        out["answerTokens"] = outgoing - reasoning
    # Keep the extensions field's presence and shape for validation to judge; the disclosure
    # joins only an absent field or a mapping.
    present = "extensions" in raw
    extensions: Any = copy.deepcopy(raw["extensions"]) if present else None
    if overcounted and (not present or isinstance(extensions, dict)):
        present = True
        extensions = {
            **cast("dict[str, Any]", extensions or {}),
            USAGE_DISCLOSURE_EXTENSION: {"reportedReasoningTokens": raw["reasoningTokens"]},
        }
    result = {
        "inputTokens": incoming,
        "outputTokens": outgoing,
        "totalTokens": incoming + outgoing,
        **({"inputTokensDetails": inp} if inp else {}),
        **({"outputTokensDetails": out} if out else {}),
        **({"extensions": extensions} if present else {}),
    }
    validate("CanonicalUsageSchema", result)
    return result


class ProviderUsageAccumulator:
    def __init__(self, profile: Mapping[str, Any]):
        self._profile = copy.deepcopy(profile)
        self._raw: dict[str, Any] = {}

    def apply(self, snapshot: Mapping[str, Any]) -> dict[str, Any]:
        _validate_counts(snapshot, "$.usage")
        updated = self._raw.copy()
        if self._profile["usage"]["streaming"] == "delta":
            for key in _COUNTS:
                if key in updated or key in snapshot:
                    updated[key] = updated.get(key, 0) + snapshot.get(key, 0)
            if "extensions" in snapshot:
                updated["extensions"] = copy.deepcopy(snapshot["extensions"])
        else:
            updated.update(copy.deepcopy(snapshot))
            if "totalTokens" not in snapshot and (
                "inputTokens" in snapshot or "outputTokens" in snapshot
            ):
                updated.pop("totalTokens", None)
        normalized = normalize_provider_usage(updated, self._profile)
        self._raw = updated
        return normalized
