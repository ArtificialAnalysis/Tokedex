"""A metadata-only console observer with bounded, escaped identifiers."""

from __future__ import annotations

import json
import sys
from collections.abc import Callable
from typing import Any

from tokedex.core._internal.json import is_object


def console_observer(
    *, log: Callable[[str], None] | None = None, verbose: bool = False
) -> Callable[[Any], None]:
    """Build an observer that writes one metadata-only line per lifecycle event (stage,
    provider/model, route index, attempt, request id, error kind) to stderr or `log`. The
    pre-submit, stream-start, chunk and stream-end stages are written only when `verbose` is true.
    """

    def stderr(line: str) -> None:
        print(line, file=sys.stderr)

    writer = log or stderr

    def field(value: Any) -> str:
        return json.dumps(str(value)[:64], ensure_ascii=False)[1:-1]

    def observe(event: Any) -> None:
        def get(key: str, default: Any = None) -> Any:
            if is_object(event):
                return event.get(key, default)
            return getattr(event, key, default)

        stage = get("stage", get("type", "unknown"))
        if not verbose and stage in {"pre-submit", "stream-start", "chunk", "stream-end"}:
            return
        provider = field(get("provider_name", get("providerName", "unknown")))
        target = f"{provider}/{field(get('model', 'unknown'))}"
        parts = [
            "[tokedex]",
            field(stage),
            target,
            "route=" + field(get("route_index", get("routeIndex", 0))),
            "attempt=" + field(get("attempt", 0)),
            "req=" + field(get("request_id", get("requestId", ""))),
        ]
        error = get("error")
        if error is not None:
            kind = (
                error.get("kind", "unknown")
                if is_object(error)
                else getattr(error, "kind", "unknown")
            )
            subkind = (
                error.get("subkind", "") if is_object(error) else getattr(error, "subkind", "")
            )
            parts.append(field(kind) + "/" + field(subkind))
        # Prompts, arbitrary error messages, tool identifiers and arguments
        # never enter this formatting path.
        writer(" ".join(parts))

    return observe


__all__ = ["console_observer"]
