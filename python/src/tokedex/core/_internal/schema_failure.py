"""Anthropic's ``schema_enforcement_failed`` ending: the whole turn must be discarded."""

from __future__ import annotations

from tokedex.core._internal.json import object_value
from tokedex.core.ir import (
    CanonicalResponse,
    FidelityDecision,
    FidelityDegradation,
    FidelityError,
    FidelityIssue,
)

_SCHEMA_ENFORCEMENT_FAILED = "schema_enforcement_failed"


def is_schema_failure(response: CanonicalResponse) -> bool:
    return names_schema_failure(response.termination)


def names_schema_failure(termination: object) -> bool:
    return object_value(termination).get("nativeReason") == _SCHEMA_ENFORCEMENT_FAILED


def can_leave_call_open(native_reason: object) -> bool:
    """The endings after which Anthropic can leave an unfinished strict call's block open."""
    return native_reason in (_SCHEMA_ENFORCEMENT_FAILED, "max_tokens")


def schema_failure_error() -> FidelityError:
    """For a caller on another API, which has no stop reason that says to discard the turn."""
    return FidelityError(
        [
            FidelityIssue(
                path="$.termination",
                feature="Anthropic schema_enforcement_failed",
                fidelity="unsupported",
                reason=(
                    "The output never matched the request's schema, so the whole turn must be "
                    "discarded, including any tool call in it. The turn was billed."
                ),
            )
        ]
    )


SCHEMA_FAILURE = FidelityDegradation(
    code="provider.degradation.anthropic.schema_enforcement_failed_as_length",
    path="$.termination",
    feature="Anthropic schema_enforcement_failed",
    action="approximate",
    source=_SCHEMA_ENFORCEMENT_FAILED,
    target="length",
    reason=(
        "The output never matched the request's schema. Discard this reply and leave it out of "
        "the conversation: it is not an answer that was cut short."
    ),
)


def reports_failure(report: FidelityDecision | None) -> bool:
    return report is not None and any(
        loss.code == SCHEMA_FAILURE.code for loss in report.degradations
    )


def failed_report(decision: FidelityDecision) -> FidelityDecision:
    if reports_failure(decision):
        return decision
    return decision.model_copy(
        update={
            "fidelity": "lossy_transform",
            "degradations": [*decision.degradations, SCHEMA_FAILURE],
        }
    )


def has_call(response: CanonicalResponse) -> bool:
    details = object_value(object_value(response.termination).get("details"))
    return details.get("hiddenToolCall") is True or any(
        item["type"] in {"function_call", "custom_tool_call"} for item in response.output
    )
