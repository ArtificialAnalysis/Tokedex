"""A failure the provider reported in an answer it had accepted, as the call's error."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from tokedex.core.errors import ProviderErrorData, RouterError, materialize_router_error
from tokedex.core.ir import CanonicalResponse


def failed_without_answer(response: CanonicalResponse) -> bool:
    """Whether a buffered response the provider marks as failed leaves the caller nothing.

    It names an error, or holds no output. Gemini also ends a turn this way after text it did
    write, and that text is the caller's answer.
    """
    return response.status == "failed" and (response.error is not None or not response.output)


def reported_failure(
    provider: str,
    model: str,
    error: Mapping[str, Any] | None,
    classified: Mapping[str, Any] | None = None,
) -> RouterError:
    """The provider's failure, a server error unless its dialect documents another kind.

    ``error`` is what a stream's error event or a failed response says went wrong, if anything.
    """
    error = error or {"code": "provider_error"}
    fields: dict[str, Any] = {
        "subkind": "ServerError",
        "provider": provider,
        "model": model,
        "message": error.get("message") or "provider response failed",
        **({"provider_code": error["code"]} if error.get("code") is not None else {}),
        **(classified or {}),
    }
    return materialize_router_error(ProviderErrorData(**fields))
