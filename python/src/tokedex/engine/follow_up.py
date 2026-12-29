"""Follow-up turns and the in-place retry that keeps their provider's prompt cache.

A follow-up turn carries conversation history the provider may have cached. After
one of its native calls fails, the engine retries the same deployment under the
serving Group's ``followUpRetry`` policy before it moves on (``spec/failover.md``).
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Literal, cast

# No request makes more native calls than this, counting first calls, in-place
# retries and key moves.
MAX_NATIVE_CALLS_PER_REQUEST = 16

# The failure classes a follow-up retries in place.
RETRYABLE_IN_PLACE = frozenset(
    {"provider-unavailable", "rate-limited", "timeout", "transport-error"}
)

RetryOperation = Literal["create", "stream", "count-tokens", "batch-create"]

_FIRST_TURN_ITEMS = frozenset({"message", "additional_tools"})


def _first_turn_item(item: object) -> bool:
    if not isinstance(item, Mapping):
        return False
    entry = cast(Mapping[str, Any], item)
    kind = entry.get("type")
    if kind == "compaction_trigger":
        return True
    return kind in _FIRST_TURN_ITEMS and entry.get("role") != "assistant"


def is_follow_up_turn(request: Mapping[str, Any], *, continuation: bool = False) -> bool:
    """Whether a canonical request is a follow-up turn, before stored history is loaded.

    ``continuation`` marks a call that resumes engine-held state: a serving receipt, a
    continuation lease or tool custody restored from signed history.
    """
    if continuation:
        return True
    if request.get("previousResponseId") is not None or request.get("conversation") is not None:
        return True
    value = request.get("input")
    if isinstance(value, list):
        return not all(_first_turn_item(item) for item in cast(list[object], value))
    return False


@dataclass(frozen=True)
class RetryFailure:
    """What the retry decision reads from one failed native call."""

    failure_class: str | None
    """The failure's class, such as ``rate-limited``; ``None`` when it has none."""
    status_code: int | None = None
    subkind: str | None = None
    credential_fault: bool = False
    signed_state_rejected: bool = False
    retry_after_ms: float | None = None


def _refused(failure: RetryFailure) -> bool:
    # Another try gets the same refusal.
    return (
        failure.credential_fault
        or failure.status_code in {401, 402, 403, 404, 412}
        or failure.subkind in {"Authentication", "PermissionDenied"}
    )


def follow_up_retry_wait(
    *,
    operation: RetryOperation,
    follow_up: bool,
    policy: Mapping[str, Any] | None,
    tries_on_deployment: int,
    native_calls: int,
    committed: bool,
    remaining_ms: float | None,
    failure: RetryFailure,
) -> float | None:
    """The wait before calling the same deployment again, or ``None`` to move on.

    ``tries_on_deployment`` counts this visit's native calls on the deployment and
    ``native_calls`` the request's, the failed one included in both. The first rule
    that applies decides, in the order ``spec/failover.md`` lists them.
    """
    if operation not in ("create", "stream"):
        return None
    if not follow_up or policy is None or committed:
        return None
    if _refused(failure) or failure.signed_state_rejected:
        return None
    if failure.failure_class not in RETRYABLE_IN_PLACE:
        return None
    if tries_on_deployment >= policy["attemptsPerDeployment"]:
        return None
    if native_calls >= MAX_NATIVE_CALLS_PER_REQUEST:
        return None
    if failure.retry_after_ms is not None:
        if failure.retry_after_ms > policy["maxRetryAfterMs"]:
            return None
        wait: float = failure.retry_after_ms
    else:
        wait = policy["backoffMs"][tries_on_deployment - 1]
    if remaining_ms is not None and wait > remaining_ms:
        return None
    return wait
