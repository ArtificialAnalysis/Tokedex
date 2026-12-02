"""Select canonical thinking ownership from the installed Messages implementation."""

from __future__ import annotations


def native_thinking_origin(implementation: object) -> str:
    return "minimax" if implementation == "minimax.messages" else "anthropic"
