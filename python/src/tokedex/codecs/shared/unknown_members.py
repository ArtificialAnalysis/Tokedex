"""The members inside what a model said that no client is sent.

Providers add members to their answers over time. No client is sent one that Tokedex does not
read, because it may say what the operator pays. One inside what the model said could be content,
so the fidelity report names it. One anywhere else, such as in the usage, is left out without a
word. A member that is known to hold content, and that Tokedex cannot deliver, is a loss.

The places are those of TypeScript's ``shared/unknown-members.ts``.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any

from tokedex.core._internal.json import is_array, is_object

Json = dict[str, Any]
Names = frozenset[str]
EXTENSION = "tokedex.answer"


@dataclass(frozen=True)
class Place:
    """A place inside what the model said, and the members read there."""

    at: str
    """Its path from the answer or from one stream event. ``[*]`` is every entry of a list."""
    known: Names
    as_: str | None = None
    """Its path in the finished answer, where a stream event names it otherwise."""
    undelivered: Names = frozenset()
    """Members that hold content no answer of ours has a place for."""
    types: Names | None = None
    """The types read member by member, where one of another type is kept whole."""


def _names(*members: str) -> Names:
    return frozenset(members)


def _in_places(known: Names, places: Iterable[str], types: Names | None = None) -> list[Place]:
    """The same members read in several places, each written as ``at`` or as ``at -> as``."""
    found: list[Place] = []
    for place in places:
        at, arrow, target = place.partition(" -> ")
        found.append(Place(at, known, as_=target if arrow else None, types=types))
    return found


def _chat_places(message: Names, undelivered: Names) -> list[Place]:
    inside = (
        ("", message, undelivered),
        (
            ".content[*]",
            _names("type", "text", "thinking", "signature", "closed"),
            _names(),
        ),
        (".content[*].thinking[*]", _names("type", "text"), _names()),
        (
            ".tool_calls[*]",
            _names("index", "id", "type", "function", "extra_content"),
            _names(),
        ),
        (".tool_calls[*].function", _names("name", "arguments"), _names()),
    )
    return [
        Place(
            f"choices[*].{carrier}{path}",
            known,
            as_=f"choices[*].message{path}",
            undelivered=content,
        )
        for carrier in ("message", "delta")
        for path, known, content in inside
    ]


# ``channel`` labels the text beside it as reasoning or answer, which the member that holds the text
# says already.
_CHAT_MESSAGE = (
    "role",
    "content",
    "refusal",
    "reasoning",
    "reasoning_content",
    "tool_calls",
    "channel",
)
CHAT_PLACES = _chat_places(_names(*_CHAT_MESSAGE), _names("annotations", "audio", "function_call"))
# For a host whose own search says what it did beside the message.
CHAT_SEARCH_PLACES = _chat_places(
    _names(*_CHAT_MESSAGE, "annotations", "server_tool_calls"), _names("audio", "function_call")
)

MESSAGES_PLACES = [
    # `caller` says that the model made the call itself: no request this API takes lets code make
    # one.
    *_in_places(
        _names(
            "type",
            "text",
            "citations",
            "thinking",
            "signature",
            "data",
            "id",
            "name",
            "input",
            "caller",
        ),
        ["content[*]", "content_block -> content[*]"],
        _names("text", "thinking", "redacted_thinking", "tool_use"),
    ),
    *_in_places(
        _names("type", "text", "thinking", "signature", "partial_json", "citation"),
        ["delta -> content[*]"],
    ),
]

_RESPONSES_ITEM = _names(
    *"type id status role phase content summary encrypted_content created_by caller".split(),
    *"call_id name namespace arguments input output is_error queries results".split(),
    *"action actions pending_safety_checks acknowledged_safety_checks container_id".split(),
    *"code outputs result".split(),
    *"server_label error tools approval_request_id approve reason environment".split(),
    *"max_output_length operation execution fingerprint".split(),
)
_RESPONSES_ITEM_TYPES = _names(
    *"message reasoning function_call function_call_output custom_tool_call".split(),
    *"custom_tool_call_output file_search_call web_search_call computer_call".split(),
    *"computer_call_output code_interpreter_call image_generation_call mcp_call".split(),
    *"mcp_list_tools mcp_approval_request mcp_approval_response local_shell_call".split(),
    *"local_shell_call_output shell_call shell_call_output apply_patch_call".split(),
    *"apply_patch_call_output tool_search_call tool_search_output additional_tools".split(),
    *"compaction context_compaction program program_output".split(),
)
_RESPONSES_PART = _names(
    "type", "text", "annotations", "logprobs", "refusal", "id", "data", "transcript", "expires_at"
)
RESPONSES_PLACES = [
    place
    for at in ("output[*]", "response.output[*]", "item")
    for place in (
        *_in_places(_RESPONSES_ITEM, [f"{at} -> output[*]"], _RESPONSES_ITEM_TYPES),
        *_in_places(_RESPONSES_PART, [f"{at}.content[*] -> output[*].content[*]"]),
        *_in_places(_names("type", "text"), [f"{at}.summary[*] -> output[*].summary[*]"]),
    )
] + _in_places(_RESPONSES_PART, ["part -> output[*].content[*]"])
# An event that names the item it adds to.
RESPONSES_DELTA_PLACES = [
    *RESPONSES_PLACES,
    *_in_places(
        _names(
            *"type sequence_number response_id item_id output_index content_index".split(),
            *"summary_index annotation_index item part annotation delta text refusal".split(),
            *"logprobs obfuscation name call_id arguments input code".split(),
        ),
        [" -> output[*]"],
    ),
]

COHERE_PLACES = [
    *_in_places(
        _names("role", "content", "tool_plan", "tool_calls", "citations"),
        ["message", "delta.message -> message"],
    ),
    *_in_places(
        _names("type", "text", "thinking"),
        ["message.content[*]", "delta.message.content -> message.content[*]"],
    ),
    *_in_places(
        _names("id", "type", "function"),
        ["message.tool_calls[*]", "delta.message.tool_calls -> message.tool_calls[*]"],
    ),
    *_in_places(
        _names("name", "arguments"),
        [
            "message.tool_calls[*].function",
            "delta.message.tool_calls.function -> message.tool_calls[*].function",
        ],
    ),
]

_CONVERSE_BLOCK = "output.message.content[*]"
CONVERSE_PLACES = [
    *_in_places(_names("role", "content"), ["output.message"]),
    *_in_places(
        _names("toolUseId", "name", "input", "type"),
        [
            f"{_CONVERSE_BLOCK}.toolUse",
            f"start.toolUse -> {_CONVERSE_BLOCK}.toolUse",
            f"delta.toolUse -> {_CONVERSE_BLOCK}.toolUse",
        ],
    ),
    *_in_places(_names("text", "signature"), [f"{_CONVERSE_BLOCK}.reasoningContent.reasoningText"]),
]

GEMINI_PLACES = _in_places(_names("role", "parts"), ["candidates[*].content"])


def _says_nothing(value: object) -> bool:
    """Null, an empty text and an empty list or object say nothing, as leaving it out does."""
    return value is None or value == "" or (isinstance(value, (list, dict)) and not value)


def _placed(value: object, path: str) -> list[Json]:
    found: list[object] = [value]
    for step in path.split(".") if path else ():
        listed = step.endswith("[*]")
        name = step.removesuffix("[*]")
        members: list[object] = [entry.get(name) for entry in found if is_object(entry)]
        found = (
            [entry for member in members if is_array(member) for entry in member]
            if listed
            else members
        )
    return [entry for entry in found if is_object(entry)]


@dataclass
class UnknownMembers:
    """Collects the paths of the members inside what the model said that no client is sent."""

    unknown: dict[str, None] = field(default_factory=dict[str, None])
    undelivered: dict[str, None] = field(default_factory=dict[str, None])

    def note(self, answer: object, places: Iterable[Place]) -> None:
        """Note those that ``answer``, a whole answer or one stream event, holds in ``places``."""
        for place in places:
            target = place.at if place.as_ is None else place.as_
            path = f"$.{target}" if target else "$"
            for value in _placed(answer, place.at):
                if place.types is None or value.get("type") in place.types:
                    self.leave_out(value, place.known, path, place.undelivered)

    def leave_out(
        self, value: Mapping[str, Any], known: Names, path: str, undelivered: Names = frozenset()
    ) -> Json:
        """``value`` with its known members only. The others are noted."""
        for name, member in value.items():
            if name not in known and not _says_nothing(member):
                found = self.undelivered if name in undelivered else self.unknown
                found[f"{path}.{name}"] = None
        return {name: member for name, member in value.items() if name in known}

    def extension(self) -> Json:
        """The response extension that holds those paths, where the fidelity report finds them."""
        paths = {
            **({"unknown_members": list(self.unknown)} if self.unknown else {}),
            **({"undelivered_content": list(self.undelivered)} if self.undelivered else {}),
        }
        return {EXTENSION: paths} if paths else {}
