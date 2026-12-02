"""Place Anthropic system messages on the wire when only leading system blocks are supported."""

from __future__ import annotations

from typing import Any

Json = dict[str, Any]


def place_system_messages(body: Json) -> None:
    """Fold later instructions into adjacent user turns, following any leading tool results."""
    if not any(message["role"] == "system" for message in body["messages"]):
        return

    def blocks(content: Any) -> list[Json]:
        return [{"type": "text", "text": content}] if isinstance(content, str) else list(content)

    messages: list[Json] = []
    pending: list[Json] = []

    def extend_system(parts: list[Json]) -> None:
        original = body.get("system")
        body["system"] = (blocks(original) if original else []) + parts

    def user_parts() -> list[Json]:
        message = messages[-1]
        if isinstance(message["content"], str):
            message["content"] = blocks(message["content"])
        return message["content"]

    for message in body["messages"]:
        role = message["role"]
        if role == "system":
            parts = blocks(message["content"]) if message["content"] else []
            if messages:
                pending.extend(
                    part for part in parts if part["type"] != "text" or part["text"].strip()
                )
            else:
                extend_system(parts)
        elif role == "assistant":
            if pending and messages and messages[-1]["role"] == "user":
                user_parts().extend(pending)
                pending.clear()
            messages.append(message)
        elif pending or (messages and messages[-1]["role"] == "user"):
            if not messages or messages[-1]["role"] != "user":
                messages.append({"role": "user", "content": []})
            target = user_parts()
            for block in blocks(message["content"]):
                if pending and block["type"] != "tool_result":
                    target.extend(pending)
                    pending.clear()
                target.append(block)
        else:
            messages.append(message)

    if pending:
        if messages and messages[-1]["role"] == "user":
            user_parts().extend(pending)
        else:
            extend_system(pending)
    body["messages"] = messages
