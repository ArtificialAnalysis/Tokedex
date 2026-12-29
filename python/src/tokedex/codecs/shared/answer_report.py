"""The report on an answer that is complete but said something nobody has named, held content no
client can be sent, or left its usage out.

It was served and billed, so strict reports it as best effort does. A client of the provider's own
API reads the stop reason as the provider sent it, so it isn't told of that. Unknown members and
events are noted: content is never one of them, because an unknown kind of content is refused.
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from tokedex.codecs.shared.termination import named_reason
from tokedex.codecs.shared.unknown_members import EXTENSION
from tokedex.core._internal.json import is_array, object_value
from tokedex.core._internal.schema_failure import SCHEMA_FAILURE
from tokedex.core.ir import (
    CanonicalResponse,
    FidelityDecision,
    FidelityDegradation,
    FidelityIssue,
)

_LOSS = "provider.degradation.answer."
_NOTE = "provider.answer."
_NAMES_LISTED = 8


@dataclass(frozen=True)
class AnswerReport:
    """What the client reads differently from what the provider said, and what it is told of but
    loses nothing by."""

    losses: tuple[FidelityDegradation, ...] = ()
    notes: tuple[FidelityIssue, ...] = ()

    def __bool__(self) -> bool:
        return bool(self.losses or self.notes)

    def on(self, decision: FidelityDecision) -> FidelityDecision:
        """The decision with these losses and notes. A note leaves the fidelity as it was."""
        found = {(loss.code, loss.path) for loss in decision.degradations}
        losses = [loss for loss in self.losses if (loss.code, loss.path) not in found]
        update: dict[str, object] = {}
        if self.losses:
            update["fidelity"] = "lossy_transform"
            update["degradations"] = [*decision.degradations, *losses]
        if self.notes:
            update["issues"] = [*(decision.issues or []), *self.notes]
        return decision.model_copy(update=update)


def _listed(names: Sequence[str]) -> list[str]:
    """A provider chose these names, and they leave in a response header of limited size."""
    plain = [re.sub(r"[^\x20-\x7e]", "?", name) for name in [*dict.fromkeys(names)][:_NAMES_LISTED]]
    return [f"{name[:93]}..." if len(name) > 96 else name for name in plain]


def _unlisted(names: Sequence[str]) -> str:
    """How the reason ends when there are more names than the report lists."""
    more = len(set(names)) - _NAMES_LISTED
    return f" {more} more {'is' if more == 1 else 'are'} not listed." if more > 0 else ""


def _paths(responses: Sequence[CanonicalResponse], kind: str) -> list[str]:
    return [
        path
        for response in responses
        if is_array(paths := object_value((response.extensions or {}).get(EXTENSION)).get(kind))
        for path in paths
        if isinstance(path, str)
    ]


def _stop_reason(
    responses: Sequence[CanonicalResponse], same_api: bool
) -> FidelityDegradation | None:
    replaced: list[tuple[dict[str, Any], str]] = []
    for response in responses:
        termination = object_value(response.termination)
        reason = termination.get("reason")
        told = named_reason(termination, response.status, response.output)
        if told is not None and told != reason and not (same_api and reason == "unknown"):
            replaced.append((termination, told))
    if not replaced:
        return None
    target = [told for _, told in replaced]
    raw = [termination.get("nativeReason") for termination, _ in replaced]
    if all(termination.get("reason") == "tool_calls" for termination, _ in replaced):
        why = (
            "The provider ended the answer to call a tool, but the answer holds no call, so it "
            "reads as one that ended normally."
        )
    elif "length" in target:
        why = (
            "The provider ended the answer early for a reason this API has no value for, so it "
            "reads as one that reached its length limit."
        )
    else:
        why = (
            "The provider ended the answer for a reason this API has no value for, so it reads as "
            "one that ended normally. All of it is returned."
        )
    return FidelityDegradation(
        code=f"{_LOSS}stop_reason_replaced",
        path="$.termination",
        feature="stop reason",
        action="approximate",
        source=", ".join(_listed(["not stated" if name is None else str(name) for name in raw])),
        target=", ".join(dict.fromkeys(target)),
        reason=why,
    )


def _usage(zero: bool) -> FidelityDegradation:
    loss = FidelityDegradation(
        code=f"{_LOSS}usage_unknown",
        path="$.usage",
        feature="token usage",
        action="approximate" if zero else "omit",
        source="not reported",
        reason=(
            "The provider reported no token usage. Messages requires counts, so they read 0 and "
            "do not say what the answer used."
            if zero
            else "The provider reported no token usage, so none is returned."
        ),
    )
    return loss.model_copy(update={"target": "0"}) if zero else loss


def answer_report(
    client: str,
    provider: str,
    responses: Sequence[CanonicalResponse],
    *,
    usage_reported: bool,
    unknown_events: Sequence[str] = (),
) -> AnswerReport:
    """``client`` and ``provider`` are dialect ids. ``usage_reported`` says whether the provider
    said what the call used, on the answer or on the call as a whole. ``unknown_events`` are the
    types of the stream events nobody has named, as the provider wrote them."""
    losses: list[FidelityDegradation] = []
    notes: list[FidelityIssue] = []
    same_api = client == provider
    if (stop := _stop_reason(responses, same_api)) is not None:
        losses.append(stop)
    if undelivered := _paths(responses, "undelivered_content"):
        losses.append(
            FidelityDegradation(
                code=f"{_LOSS}content_omitted",
                path="$.output",
                related_paths=_listed(undelivered),
                feature="answer content",
                action="omit",
                source=", ".join(_listed(undelivered)),
                reason=(
                    "The provider sent content that this answer has no place for, at the related "
                    f"paths of its answer. It is left out.{_unlisted(undelivered)}"
                ),
            )
        )
    if members := _paths(responses, "unknown_members"):
        notes.append(
            FidelityIssue(
                code=f"{_NOTE}unknown_members",
                path="$.output",
                related_paths=_listed(members),
                feature="provider members without a documented meaning",
                fidelity="native",
                reason=(
                    "The provider sent members that Tokedex does not know, at the related paths "
                    f"of its answer. They are left out.{_unlisted(members)}"
                ),
            )
        )
    # A Responses client reads an unknown Responses event as the provider sent it.
    if unknown_events and not (same_api and client == "openai.responses"):
        notes.append(
            FidelityIssue(
                code=f"{_NOTE}unknown_events",
                path="$.stream",
                feature="provider stream events without a documented meaning",
                fidelity="native",
                reason=(
                    "The provider sent stream events that Tokedex does not know: "
                    f"{', '.join(_listed(unknown_events))}. They are left out."
                    f"{_unlisted(unknown_events)}"
                ),
            )
        )
    # A Gemini client reads the counts Gemini gave, even too few of them to add up.
    partly_counted = same_api and any(
        object_value((response.extensions or {}).get("google.gemini")).get("usageMetadata")
        is not None
        for response in responses
    )
    if not usage_reported and not partly_counted:
        losses.append(_usage(client == "anthropic.messages"))
    return AnswerReport(tuple(losses), tuple(notes))


def reports_answer(report: FidelityDecision | None) -> bool:
    """Whether the report covers the answer itself, which a caller is told in every mode."""
    return report is not None and (
        any(
            loss.code == SCHEMA_FAILURE.code or loss.code.startswith(_LOSS)
            for loss in report.degradations
        )
        or any((note.code or "").startswith(_NOTE) for note in report.issues or [])
    )
