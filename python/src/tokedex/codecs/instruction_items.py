"""Item-valued ``instructions`` on a Responses host.

Tokedex takes items in a Responses request's ``instructions``. The provider's API takes only
text there, but it places instructions before the input, so the items open the input instead. A
stored conversation or prompt template would come between the two, so beside one they are refused.
"""

from __future__ import annotations

import re
from typing import Any, TypeVar

from tokedex.core._internal.json import is_array
from tokedex.core.ir import FidelityDegradation, FidelityIssue

Json = dict[str, Any]
_Loss = TypeVar("_Loss", FidelityIssue, FidelityDegradation)


def with_instruction_items_in_input(request: Json) -> Json:
    """The request with item-valued instructions as the first items of its input."""
    instructions = request.get("instructions")
    if not is_array(instructions) or any(
        request.get(key) is not None for key in ("previousResponseId", "conversation", "prompt")
    ):
        return request
    history = request["input"]
    if isinstance(history, str):
        history = [{"type": "message", "role": "user", "content": history}]
    rest = {key: value for key, value in request.items() if key != "instructions"}
    return {**rest, "input": [*instructions, *history]}


def stored_instruction_item_issues(request: Json) -> list[FidelityIssue]:
    """The refusal of items that ``with_instruction_items_in_input`` left where they are."""
    if not is_array(request.get("instructions")):
        return []
    return [
        FidelityIssue(
            path="$.instructions",
            feature="item instructions beside a stored conversation or prompt",
            reason=(
                "The Responses API takes items only in its input, where they would follow what "
                "it stored."
            ),
        )
    ]


def at_written_paths(losses: list[_Loss], request: Json, sent: Json) -> list[_Loss]:
    """What the request as ``sent`` gave, at the paths the caller wrote."""
    instructions = request.get("instructions")
    if not is_array(instructions) or "instructions" in sent:
        return losses
    opening = len(instructions)

    def own(path: str) -> str:
        def place(match: re.Match[str]) -> str:
            index = int(match[1])
            if index < opening:
                return f"$.instructions[{index}]"
            return "$.input" if isinstance(request["input"], str) else f"$.input[{index - opening}]"

        return re.sub(r"^\$\.input\[(\d+)\]", place, path)

    return [
        loss.model_copy(
            update={
                "path": own(loss.path),
                **(
                    {"related_paths": [own(path) for path in loss.related_paths]}
                    if loss.related_paths is not None
                    else {}
                ),
            }
        )
        for loss in losses
    ]
