"""What a conversation can hold that only some APIs have a place for.

What made a tool call, a refusal's own part, a provider's search, a block that says which model
answered: the caller didn't choose any of it for this target. It is what an earlier turn
returned, often from another provider.

Best effort sends the conversation without it, keeps every text in it as ordinary text and names
each place in the report. Strict refuses the target.
"""

from __future__ import annotations

import json
import re
from collections.abc import Callable, Collection, Iterable
from dataclasses import dataclass
from typing import Any

from tokedex.codecs.request_fields import (
    CHAT,
    COHERE,
    CONVERSE,
    GOOGLE,
    MESSAGES,
    RESPONSES,
    without_null_settings,
)
from tokedex.codecs.request_issues import asks_pdf_detail, names_caller, takes_caller
from tokedex.codecs.search_results import public_url
from tokedex.core._internal.json import array_value, is_array, is_object, object_value
from tokedex.core.ir import (
    FidelityDegradation,
    FidelityIssue,
    FidelityPolicy,
    apply_provider_degradations,
)

Json = dict[str, Any]

FEATURE = "input.conversation_detail"
NAME = "conversation detail"
# The one path a compiled degradation decision can name.
PATH = "$.input"
CONVERSATION_DETAIL_FEATURE_ID = "operational.conversation-detail"

_FIELDS = ("instructions", "input")
_TOOL_ITEMS = frozenset(
    {
        "function_call",
        "custom_tool_call",
        "function_call_output",
        "custom_tool_call_output",
    }
)
_POSITION = re.compile(r"\[\d+\]", re.ASCII)


def every_citation(_: Json) -> bool:
    return True


def _no_citation(_: Json) -> bool:
    return False


def _claude_citation(annotation: Json) -> bool:
    return annotation["type"] == "provider_citation" and annotation.get("dialect") == MESSAGES


def _every_search(_: Json) -> bool:
    return True


def _no_search(_: Json) -> bool:
    return False


def native_search(item: Json) -> tuple[Json, Json] | None:
    """Claude's own call and result, which an answer from it keeps beside the search it became."""
    kept = object_value(object_value(item.get("extensions")).get(MESSAGES))
    call, result = object_value(kept.get("call")), object_value(kept.get("result"))
    if (
        call.get("type") == "server_tool_use"
        and call.get("name") == "web_search"
        and call.get("id") == item.get("id")
        and result.get("type") == "web_search_tool_result"
        and result.get("tool_use_id") == item.get("id")
    ):
        return call, result
    return None


def _claude_search(item: Json) -> bool:
    return native_search(item) is not None


@dataclass(frozen=True)
class ConversationPlaces:
    """What a target's API has a place for. Anything it doesn't name is left out."""

    #: The API whose own items go back as they came.
    dialect: str
    #: The annotations an earlier answer's text goes back with. Its log probabilities go back
    #: only where every annotation does.
    citations: Callable[[Json], bool]
    searches: Callable[[Json], bool] = _no_search
    tool_callers: bool = False
    refusals: bool = False
    pdf_detail: bool = False
    custom_tool_calls: bool = False
    #: Whether a past call can name the namespace its tool is in.
    tool_namespaces: bool = False
    #: For an API with a place for a message's reasoning, and for a provider's state on its text.
    reasoning_text: bool = False
    text_state: bool = False
    #: For an API that takes only text in a tool's result.
    text_tool_results: bool = False
    #: For an API that takes no past tool call unless the request declares tools.
    tool_history_needs_tools: bool = False
    #: Whether the API takes a null setting, so one is sent as the caller wrote it.
    null_settings: bool = False


_PLACES: dict[str, ConversationPlaces] = {
    MESSAGES: ConversationPlaces(
        MESSAGES,
        _claude_citation,
        _claude_search,
        custom_tool_calls=True,
        null_settings=True,
    ),
    CONVERSE: ConversationPlaces(
        CONVERSE, _no_citation, text_tool_results=True, tool_history_needs_tools=True
    ),
    # A custom tool's calls are function calls before Cohere's codec sees them.
    COHERE: ConversationPlaces(COHERE, _claude_citation),
    # Gemini signs text. A custom tool's calls are function calls before its codec sees them.
    GOOGLE: ConversationPlaces(
        "google.gemini", _claude_citation, reasoning_text=True, text_state=True
    ),
}


def conversation_places(
    dialect: str, provider: str, *, closed_chat_schema: bool = False
) -> ConversationPlaces:
    """What this target's API has a place for in a conversation."""
    if dialect == CHAT:
        # A custom tool's calls are function calls before the Chat codec sees them.
        return ConversationPlaces("openai.chat", _claude_citation, refusals=not closed_chat_schema)
    if dialect == RESPONSES:
        xai = provider == "xai"
        return ConversationPlaces(
            "xai.responses" if xai else RESPONSES,
            every_citation,
            _no_search if xai else _every_search,
            tool_callers=not xai and takes_caller(provider),
            refusals=True,
            pdf_detail=not xai,
            custom_tool_calls=True,
            tool_namespaces=True,
            text_state=True,
            null_settings=True,
        )
    return _PLACES[dialect]


def open_paths(paths: Iterable[str]) -> list[str]:
    """Each kind of place once, with its position left open: a report travels in a header."""
    return list(dict.fromkeys(_POSITION.sub("[*]", path) for path in paths))


def _search_text(item: Json) -> str:
    """A past search as text: what was searched and the public pages it returned, without the
    provider's own state."""
    action = object_value(item.get("action"))
    visible: Json = {
        key: action[key] for key in ("type", "query") if isinstance(action.get(key), str)
    }
    if is_array(action.get("queries")):
        visible["queries"] = [entry for entry in action["queries"] if isinstance(entry, str)]
    if public_url(action.get("url")):
        visible["url"] = action["url"]
    visible["urls"] = [
        source["url"]
        for source in array_value(action.get("sources"))
        if is_object(source) and public_url(source.get("url"))
    ]
    text = json.dumps(visible, ensure_ascii=False, separators=(",", ":"))
    return f"Web search ({item.get('status') or 'completed'}): {text}"


def _spoken(item: Json, content: Any) -> Json:
    message: Json = {"type": "message", "role": "assistant", "content": content}
    if item.get("assistantMessageId") is not None:
        message["assistantMessageId"] = item["assistantMessageId"]
    return message


def search_message(item: Json) -> Json:
    """A past search as an assistant message. Its cache mark stays at the end of the text."""
    text = _search_text(item)
    kept = object_value(object_value(item.get("extensions")).get(MESSAGES))
    mark = next(
        (
            block["cache_control"]
            for block in (kept, kept.get("result"), kept.get("call"))
            if is_object(block) and block.get("cache_control") is not None
        ),
        None,
    )
    if mark is None:
        return _spoken(item, text)
    return _spoken(
        item,
        [
            {
                "type": "output_text",
                "text": text,
                "annotations": [],
                "promptCacheBreakpoint": {**mark, "type": "prompt_cache_breakpoint"},
            }
        ],
    )


def is_tool_item(item: Json) -> bool:
    return item["type"] in _TOOL_ITEMS


def _history(request: Json, field: str) -> list[Any]:
    """The items of a field that may also be a plain string."""
    value = request.get(field)
    return value if is_array(value) else []


def namespaced_calls(request: Json) -> set[str]:
    """The past calls whose tool is in a namespace. The result of one may leave it out."""
    return {
        item["callId"]
        for field in _FIELDS
        for item in _history(request, field)
        if is_tool_item(item) and item.get("namespace") is not None
    }


def _tool_text(item: Json) -> Json:
    """A past tool call or its result as text, for a target that can't be sent one. Its cache
    mark stays at the end of the text."""
    message = _tool_message(item)
    mark = item.get("promptCacheBreakpoint")
    if mark is None:
        return message
    if message["role"] == "assistant":
        parts: list[Json] = [{"type": "output_text", "text": message["content"], "annotations": []}]
    elif isinstance(message["content"], str):
        parts = [{"type": "input_text", "text": message["content"]}]
    else:
        parts = message["content"]
    marked: Json = {**parts[-1], "promptCacheBreakpoint": mark}
    return {**message, "content": [*parts[:-1], marked]}


def _tool_message(item: Json) -> Json:
    if item["type"] in {"function_call", "custom_tool_call"}:
        space = f"{item['namespace']}." if item.get("namespace") is not None else ""
        given = item["arguments" if item["type"] == "function_call" else "input"]
        return _spoken(item, f"Tool call {item['callId']} ({space}{item['name']}): {given}")
    failed = " (failed)" if item.get("isError") is True else ""
    label = f"Tool result {item['callId']}{failed}: "
    output = item["output"]
    return {
        "type": "message",
        "role": "user",
        "content": label + output
        if isinstance(output, str)
        else [{"type": "input_text", "text": label}, *output],
    }


def conversation_as_text(request: Json, as_text: Callable[[Json], bool]) -> tuple[Json, list[str]]:
    """The conversation with each past search and tool call that ``as_text`` names as ordinary
    text, and where those were."""
    paths: list[str] = []
    conversation: Json = {}
    for field in _FIELDS:
        history = request.get(field)
        if not is_array(history):
            continue
        carried: list[Json] = []
        for index, item in enumerate(history):
            search = item["type"] == "web_search_call"
            if (search or is_tool_item(item)) and as_text(item):
                paths.append(f"$.{field}[{index}]")
                item = search_message(item) if search else _tool_text(item)
            carried.append(item)
        conversation[field] = carried
    return ({**request, **conversation}, open_paths(paths)) if paths else (request, [])


def with_cited_pages(part: Json, keeps: Callable[[Json], bool]) -> Json:
    """The text with only the annotations ``keeps`` names, and the public pages the others cited
    after it."""
    annotations = array_value(part.get("annotations"))
    pages = dict.fromkeys(
        entry["url"]
        for entry in annotations
        if not keeps(entry)
        and entry["type"] == "url_citation"
        and public_url(entry.get("url"))
        and entry["url"] not in part["text"]
    )
    return {
        **part,
        "text": "\n".join([part["text"], *pages]),
        "annotations": [entry for entry in annotations if keeps(entry)],
    }


def visible_history(item: Json) -> Json:
    """The item with a past search as text, for a provider that can't take it back.

    A search that never ended is refused: its result would be missing.
    """
    if item["type"] == "web_search_call":
        if item.get("status") not in {"completed", "failed"}:
            raise ValueError("Unfinished web search cannot be translated")
        return search_message(item)
    content = item.get("content")
    if item["type"] != "message" or item["role"] != "assistant" or not is_array(content):
        return item
    return {
        **item,
        "content": [
            with_cited_pages(part, lambda entry: entry["type"] != "url_citation")
            if part["type"] == "output_text"
            else part
            for part in content
        ],
    }


def _assistant_part(part: Json, places: ConversationPlaces, searched: bool) -> Json | None:
    kind = part["type"]
    if kind == "reasoning_text":
        return part if places.reasoning_text else None
    if kind == "refusal":
        if places.refusals:
            return part
        return {"type": "output_text", "text": part["refusal"], "annotations": []}
    if kind != "output_text":
        return part
    if part.get("providerState") is not None and not places.text_state:
        part = {key: value for key, value in part.items() if key != "providerState"}
    if places.citations is every_citation:
        return part
    annotations = array_value(part.get("annotations"))
    if all(map(places.citations, annotations)) and part.get("logprobs") is None:
        return part
    rest = {key: value for key, value in part.items() if key != "logprobs"}
    if searched:
        # The search that goes back beside it names the pages.
        return {**rest, "annotations": [entry for entry in annotations if places.citations(entry)]}
    return with_cited_pages(rest, places.citations)


def _input_part(part: Json, places: ConversationPlaces, *, tool_result: bool) -> Json:
    if tool_result and places.text_tool_results and part["type"] != "input_text":
        kind = part["type"].removeprefix("input_")
        return {
            "type": "input_text",
            "text": f"[The tool also returned {kind} content that this model can't be sent in a "
            "tool result.]",
        }
    if places.pdf_detail or not asks_pdf_detail(part):
        return part
    return {key: value for key, value in part.items() if key != "detail"}


@dataclass(frozen=True)
class _Carrier:
    """One conversation on its way to a target, and the places it had something left out of."""

    places: ConversationPlaces
    omitted: list[str]
    namespaced: Collection[str]
    untooled: bool

    def _parts(
        self, values: Any, path: str, carried: Callable[[Json], Json | None], *, files: bool = False
    ) -> Any:
        if not is_array(values):
            return values
        kept: list[Json] = []
        for index, part in enumerate(values):
            sent = carried(part)
            if sent is not part:
                named = ".detail" if files and part["type"] == "input_file" else ""
                self.omitted.append(f"{path}[{index}]{named}")
            if sent is not None:
                kept.append(sent)
        return kept

    def item(self, item: Json, path: str, searched: Collection[str]) -> Json | None:
        places = self.places
        kind = item["type"]
        if kind == "opaque" and item["dialect"] != places.dialect:
            self.omitted.append(path)
            return None
        if kind == "web_search_call" and not places.searches(item):
            self.omitted.append(path)
            return search_message(item)
        if kind == "message":
            assistant = item["role"] == "assistant"
            beside = assistant and item.get("assistantMessageId") in searched

            def part(value: Json) -> Json | None:
                return (
                    _assistant_part(value, places, beside)
                    if assistant
                    else _input_part(value, places, tool_result=False)
                )

            before = len(self.omitted)
            content = self._parts(item["content"], path + ".content", part, files=not assistant)
            if len(self.omitted) == before:
                return item
            return {**item, "content": content} if content or not assistant else None
        if not is_tool_item(item):
            return item
        if (
            self.untooled
            or (kind.startswith("custom_") and not places.custom_tool_calls)
            or item["callId"] in self.namespaced
        ):
            self.omitted.append(path)
            return _tool_text(item)
        if not places.tool_callers and names_caller(item):
            self.omitted.append(path + ".caller")
            item = {key: value for key, value in item.items() if key != "caller"}
        if "output" not in item:
            return item
        output = self._parts(
            item["output"],
            path + ".output",
            lambda value: _input_part(value, places, tool_result=True),
            files=not places.text_tool_results,
        )
        return {**item, "output": output}


def _carry(
    request: Json, policy: FidelityPolicy | str, places: ConversationPlaces
) -> tuple[Json, list[str]]:
    """The request as the target is sent it, and each place it lost something."""
    if policy != "best_effort":
        return request, []
    carrier = _Carrier(
        places,
        omitted=[],
        namespaced=set[str]() if places.tool_namespaces else namespaced_calls(request),
        untooled=places.tool_history_needs_tools and not request.get("tools"),
    )
    conversation: Json = {}
    for field in _FIELDS:
        history = request.get(field)
        if not is_array(history):
            continue
        searched = {
            item.get("assistantMessageId")
            for item in history
            if item["type"] == "web_search_call" and places.searches(item)
        }
        carried = (
            carrier.item(item, f"$.{field}[{index}]", searched)
            for index, item in enumerate(history)
        )
        conversation[field] = [item for item in carried if item is not None]
    if not carrier.omitted:
        return request, []
    return {**request, **conversation}, open_paths(carrier.omitted)


def carried_conversation(
    request: Json, policy: FidelityPolicy | str, places: ConversationPlaces
) -> Json:
    """The request with the conversation this target can be sent.

    Strict gets the request back as it is: the codec then refuses each detail where it finds it.
    """
    stated = request if places.null_settings else without_null_settings(request)
    return _carry(stated, policy, places)[0]


def analyzed_conversation(
    request: Json, profile: Json, policy: FidelityPolicy, places: ConversationPlaces
) -> tuple[Json, list[FidelityDegradation]]:
    """The request a codec's analysis judges, with what was left out of its conversation.

    That goes ahead of whatever else the analysis reports.
    """
    carried, omitted = _carry(without_null_settings(request), policy, places)
    if not omitted:
        return carried, []
    rule = next(rule for rule in profile["degradations"] if FEATURE in rule["when"].get("all", []))
    loss = FidelityIssue(
        code=rule["code"], path=PATH, related_paths=omitted, feature=NAME, reason=rule["reason"]
    )
    report = apply_provider_degradations(profile, {FEATURE}, [loss], policy)
    return carried, report["degradations"]


def conversation_detail_rule(code: str, target: str) -> Json:
    """The reviewed rule that lets best effort send a conversation without them."""
    return {
        "code": code,
        "when": {"all": [FEATURE]},
        "path": PATH,
        "namesRelatedPaths": True,
        "feature": NAME,
        "action": "omit",
        "semantic": "operational",
        "source": FEATURE,
        "target": "provider_default",
        "reason": (
            f"{target} has no field for this part of the conversation, so it is left out. Any "
            "text in it is sent as ordinary text, except reasoning."
        ),
    }
