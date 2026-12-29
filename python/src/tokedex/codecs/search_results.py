"""Convert provider evidence to search actions and public citations without replay secrets."""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any
from urllib.parse import urlsplit

from tokedex.core._internal.json import array_value, is_array, is_object

Json = dict[str, Any]


def public_url(value: Any) -> bool:
    if not isinstance(value, str) or not value.lower().startswith(("https://", "http://")):
        return False
    try:
        parsed = urlsplit(value)
        _ = parsed.port
        return bool(
            parsed.hostname and "@" not in parsed.netloc and not any(c.isspace() for c in value)
        )
    except ValueError:
        return False


def _units(text: str) -> int:
    return len(text.encode("utf-16-le")) // 2


def _source(url: str) -> Json:
    if not public_url(url):
        raise ValueError("Invalid web search result URL")
    return {"type": "url", "url": url}


def _citation(row: Json, start: int, end: int) -> Json:
    url = row["url"]
    if not public_url(url):
        raise ValueError("Invalid search citation URL")
    return {
        "type": "url_citation",
        "url": url,
        "title": row.get("title") or url,
        "startIndex": start,
        "endIndex": end,
    }


def _hosted_action(call: Json) -> Json:
    args = json.loads(call["arguments"])
    if call["name"] == "web_search":
        if not isinstance(args.get("query"), str) or not args["query"].strip():
            raise ValueError("Missing search query")
        return {"type": "search", "query": args["query"]}
    return {"type": "open_page", "url": _source(args["url"])["url"]}


def chat_evidence(message: Json, tool: str, output: list[Json], *, streaming: bool) -> None:
    actions: dict[str, Json] = {}
    citations: dict[tuple[str, int, int], Json] = {}
    text = message.get("content") or ""
    urls: dict[str, None] = {}
    if tool == "deepseek_web_search":
        for step in array_value(message.get("server_tool_calls")):
            for call in array_value(step.get("calls")):
                action: Json = call.get("action") or {}
                queries = action.get("queries")
                if (
                    call.get("type") == tool
                    and call.get("id")
                    and call.get("status") == "completed"
                    and action.get("type") == "search"
                    and is_array(queries)
                    and queries
                    and all(isinstance(q, str) for q in queries)
                ):
                    sources = dict.fromkeys(
                        s["url"]
                        for s in array_value(call.get("sources"))
                        if public_url(s.get("url"))
                    )
                    actions[call["id"]] = {
                        "type": "search",
                        "query": queries[0],
                        "queries": queries,
                        "sources": [_source(u) for u in sources],
                    }
    for row in array_value(message.get("annotations")):
        if tool == "orchestrated" and row.get("type") == "tool_use":
            meta: Json = row.get("tool_use") or {}
            if (
                meta.get("status") == "completed"
                and meta.get("call_id")
                and meta.get("name") in ("web_search", "web_fetch")
            ):
                actions[meta["call_id"]] = _hosted_action(meta)
        if row.get("type") != "url_citation":
            continue
        entry = row if tool == "web_search" else row.get("url_citation")
        if not is_object(entry) or not public_url(entry.get("url")):
            continue
        url = entry["url"]
        if tool == "web_search":
            urls[url] = None
            if url not in text:
                continue
            start = _units(text[: text.index(url)])
            end = start + _units(url)
        else:
            start, end = entry.get("start_index"), entry.get("end_index")
        if type(start) is int and type(end) is int and 0 <= start < end <= _units(text):
            citations[(url, start, end)] = _citation(entry, start, end)
    if urls:
        actions["aggregate"] = {"type": "search", "sources": [_source(u) for u in urls]}
    for item in output:
        if item["type"] == "message":
            for part in item["content"]:
                if part["type"] == "output_text":
                    part["annotations"] = list(citations.values())
    offset = len(output) if streaming else 0
    output[offset:offset] = [
        {"type": "web_search_call", "action": a, "status": "completed"} for a in actions.values()
    ]


def pending_search_event(event: Json) -> bool:
    if event["type"] == "response.hosted_tool.progress":
        return event.get("family") == "web_search_call"
    item: Json = event.get("item") or {}
    return (
        event["type"] == "response.output_item.added"
        and item.get("type") == "opaque"
        and item.get("dialect") == "openai.responses"
        and item.get("nativeType") == "web_search_call"
        and item.get("data", {}).get("status") == "in_progress"
    )


def _message_action(data: Json, *, history: bool) -> Json:
    # Public history includes actions translated from other dialects.
    if history and data.get("type") in ("open_page", "find_in_page"):
        action = {"type": data["type"], "url": _source(data["url"])["url"]}
        if data["type"] == "find_in_page":
            if not isinstance(data.get("pattern"), str):
                raise ValueError("Invalid search pattern")
            action["pattern"] = data["pattern"]
        return action
    if data.get("type", "search") != "search":
        raise ValueError("Invalid search action")
    result: Json = {"type": "search"}
    if "query" in data:
        if not isinstance(data.get("query"), str) or not data["query"].strip():
            raise ValueError("Missing search query")
        result["query"] = data["query"]
    if "queries" in data:
        queries = data["queries"]
        if not is_array(queries) or not all(isinstance(q, str) and q.strip() for q in queries):
            raise ValueError("Invalid search queries")
        result["queries"] = queries
    if not history and not (result.get("query") or result.get("queries")):
        raise ValueError("Missing search query")
    return result


def message_evidence(
    blocks: list[Json],
    partial: bool,
    *,
    history: bool = False,
    search_id: Callable[[Json, Json], str] | None = None,
) -> list[Json]:
    signed = history and any(
        b["type"] == "redacted_thinking" or (b["type"] == "thinking" and b.get("signature"))
        for b in blocks
    )
    calls: dict[str, tuple[int, Json]] = {}
    seen: set[str] = set()
    result: list[Json] = []
    for index, block in enumerate(blocks):
        if block["type"] == "server_tool_use" and block.get("name") == "web_search":
            key = block["id"]
            if not key or key in seen:
                raise ValueError("Duplicate server search")
            seen.add(key)
            calls[key] = (index, block)
        elif block["type"] == "web_search_tool_result":
            key = block["tool_use_id"]
            if key not in calls:
                raise ValueError("Unmatched server search result")
            call_index, call = calls.pop(key)
            # Collapsing a pair across another block would reorder the signed prefix.
            if signed and call_index + 1 != index:
                raise ValueError("signed web search history requires adjacent calls and results")
            data = json.loads(call["_arguments"]) if call.get("_arguments") else call["input"]
            action = _message_action(data, history=history)
            content = block["content"]
            if is_array(content):
                if any(row.get("type") != "web_search_result" for row in content):
                    raise ValueError("Invalid web search result")
                action["sources"] = [_source(row["url"]) for row in content]
            elif content.get("type") != "web_search_tool_result_error":
                raise ValueError("Invalid search failure")
            item: Json = {
                "type": "web_search_call",
                "status": "completed" if is_array(content) else "failed",
                "action": action,
                "id": key,
                "idSource": "provider",
            }
            if search_id is not None:
                native = {k: v for k, v in call.items() if k != "_arguments"}
                native["input"] = data
                item["id"] = search_id(item, {"call": native, "result": block})
                item["idSource"] = "router"
            elif history:
                mark = block.get("cache_control") or call.get("cache_control")
                if mark is not None and not signed:
                    # Sent as one piece of text, the pair keeps one breakpoint, at its end.
                    call = {k: v for k, v in call.items() if k != "cache_control"}
                    block = {**block, "cache_control": mark}
                item["extensions"] = {"anthropic.messages": {"call": call, "result": block}}
            result.append(item)
        else:
            result.append(block)
    if calls and not partial:
        raise ValueError("Server search has no result")
    return result


def message_annotation(citation: Json, text: str, translated: bool) -> Json:
    if translated and citation.get("type") == "web_search_result_location":
        return _citation(citation, 0, _units(text))
    return {"type": "provider_citation", "dialect": "anthropic.messages", "citation": citation}


def message_blocks(item: Json) -> list[Json]:
    if item.get("status") not in ("completed", "failed"):
        raise ValueError("Unfinished search")
    action = item["action"]
    data = {k: action[k] for k in ("query", "queries") if k in action}
    if action["type"] in ("open_page", "find_in_page"):
        data = {"type": action["type"], "url": _source(action["url"])["url"]}
        if action["type"] == "find_in_page":
            data["pattern"] = action["pattern"]
    content: Any = (
        {"type": "web_search_tool_result_error", "error_code": "unavailable"}
        if item["status"] == "failed"
        else [
            {
                "type": "web_search_result",
                "title": s.get("title") or s["url"],
                "url": _source(s["url"])["url"],
                "encrypted_content": "",
                "page_age": None,
            }
            for s in action.get("sources", [])
        ]
    )
    return [
        {
            "type": "server_tool_use",
            "id": item["id"],
            "name": "web_search",
            "input": data,
            "caller": {"type": "direct"},
        },
        {
            "type": "web_search_tool_result",
            "tool_use_id": item["id"],
            "content": content,
            "caller": {"type": "direct"},
        },
    ]


def public_citation(annotation: Json) -> Json:
    if annotation["type"] == "url_citation":
        return {
            "type": "web_search_result_location",
            "url": _source(annotation["url"])["url"],
            "title": annotation["title"],
            "encrypted_index": "",
            "cited_text": "",
        }
    if annotation["type"] == "provider_citation" and annotation["dialect"] == "anthropic.messages":
        return annotation["citation"]
    raise ValueError("Unsupported Messages citation")


def chat_output(items: list[Json]) -> tuple[list[Json], str]:
    """Extract Chat metadata, leaving other annotations for validation."""
    statuses = {item.get("status") for item in items if item["type"] == "web_search_call"}
    if not statuses:
        return [], ""
    if statuses - {"completed", "failed"}:
        raise ValueError("Unfinished search")
    annotations: list[Json] = []
    cited: set[str] = set()
    urls: dict[str, None] = {}
    text = ""
    for item in items:
        if item["type"] == "web_search_call" and item.get("status") == "completed":
            action = item["action"]
            for s in [action, *action.get("sources", [])]:
                if public_url(s.get("url")):
                    urls[s["url"]] = None
        if item["type"] != "message":
            continue
        for part in item["content"]:
            if part["type"] != "output_text":
                continue
            for a in part.get("annotations", []):
                if a["type"] != "url_citation":
                    continue
                if "completed" not in statuses or not public_url(a.get("url")):
                    raise ValueError("Invalid or ungrounded search citation")
                url = a["url"]
                if not 0 <= a["startIndex"] < a["endIndex"] <= _units(part["text"]):
                    urls[url] = None
                    continue
                cited.add(url)
                annotations.append(
                    {
                        "type": "url_citation",
                        "url_citation": {
                            "title": a["title"],
                            "url": url,
                            "start_index": _units(text) + a["startIndex"],
                            "end_index": _units(text) + a["endIndex"],
                        },
                    }
                )
            part["annotations"] = [
                a for a in part.get("annotations", []) if a["type"] != "url_citation"
            ]
            text += part["text"]
    appendix = ""
    for url in urls:
        if url in cited:
            continue
        if url in text:
            start = _units(text[: text.index(url)])
        else:
            appendix += "\n" if appendix else ("\n\n" if text else "") + "Sources:\n"
            start = _units(text + appendix)
            appendix += url
        annotations.append(
            {
                "type": "url_citation",
                "url_citation": {
                    "title": url,
                    "url": url,
                    "start_index": start,
                    "end_index": start + _units(url),
                },
            }
        )
    items[:] = [item for item in items if item["type"] != "web_search_call"]
    return annotations, appendix


def visible_history(item: Json) -> Json:
    """Replay public evidence only. A prior server call cannot be resumed on another host."""
    if item["type"] == "web_search_call":
        if item.get("status") not in ("completed", "failed"):
            raise ValueError("Unfinished web search cannot be translated")
        action = item["action"]
        visible: Json = {k: action[k] for k in ("type", "query") if isinstance(action.get(k), str)}
        if is_array(action.get("queries")):
            visible["queries"] = [q for q in action["queries"] if isinstance(q, str)]
        if public_url(action.get("url")):
            visible["url"] = action["url"]
        visible["urls"] = [
            s["url"]
            for s in array_value(action.get("sources"))
            if is_object(s) and public_url(s.get("url"))
        ]
        summary = json.dumps(visible, ensure_ascii=False, separators=(",", ":"))
        content: Any = f"Web search ({item['status']}): {summary}"
        native = item.get("extensions", {}).get("anthropic.messages", {})
        mark = native.get("result", {}).get("cache_control")
        if mark is not None:
            # A Messages caller's cache breakpoint on the search stays at the end of its text.
            content = [
                {
                    "type": "output_text",
                    "text": content,
                    "annotations": [],
                    "promptCacheBreakpoint": {**mark, "type": "prompt_cache_breakpoint"},
                }
            ]
        return {
            "type": "message",
            "role": "assistant",
            **(
                {"assistantMessageId": item["assistantMessageId"]}
                if "assistantMessageId" in item
                else {}
            ),
            "content": content,
        }
    if item["type"] == "message" and item["role"] == "assistant" and is_array(item.get("content")):
        for part in array_value(item.get("content")):
            if part["type"] == "output_text":
                urls = dict.fromkeys(
                    a["url"]
                    for a in array_value(part.get("annotations"))
                    if a["type"] == "url_citation"
                    and public_url(a.get("url"))
                    and a["url"] not in part["text"]
                )
                part["text"] = "\n".join([part["text"], *urls])
                part["annotations"] = [
                    a for a in array_value(part.get("annotations")) if a["type"] != "url_citation"
                ]
    return item


class OrchestratedSearch:
    """Keep a provider's internal tool rounds separate from local function calls."""

    def __init__(self) -> None:
        self.pending: dict[int, Json] = {}
        self.client_slots: dict[int, int] = {}
        self.resumed: dict[str, Json] = {}
        self.awaiting = False
        self.prefix: list[Json] = []
        self.usage: Json = {}
        self.seen: set[str] = set()

    def resume(self, previous: list[Json], usage: Json) -> None:
        self.prefix = previous
        self.usage = self.total_usage(usage)
        self.resumed.clear()

    def total_usage(self, current: Json) -> Json:
        combined = dict(current)
        for name, count in self.usage.items():
            if name in {
                "prompt_tokens",
                "completion_tokens",
                "total_tokens",
                "cache_read_input_tokens",
            }:
                combined[name] = count + current.get(name, 0)
            elif name in {"prompt_tokens_details", "completion_tokens_details"} and is_object(
                count
            ):
                details: Json = dict(current.get(name) or {})
                for key, value in count.items():
                    if type(value) is int:
                        details[key] = value + details.get(key, 0)
                combined[name] = details
        return combined

    def observe(self, delta: Json, reason: str | None, message: Json) -> Json:
        if self.awaiting:
            if delta.get("role") != "assistant":
                raise ValueError("Missing server search continuation")
            for call in self.pending.values():
                if call["call_id"] not in self.seen:
                    self.resumed[call["call_id"]] = call
                    self.seen.add(call["call_id"])
            self.pending.clear()
            self.client_slots.clear()
            self.awaiting = False
            message.clear()
        client: list[Json] = []
        for fragment in array_value(delta.get("tool_calls")):
            index = fragment.get("index")
            if type(index) is not int or index < 0:
                raise ValueError("Invalid tool call index")
            fn: Json = fragment.get("function") or {}
            name, key = fn.get("name"), fragment.get("id")
            if index not in self.pending and name in ("web_search", "web_fetch"):
                if not isinstance(key, str) or not key:
                    raise ValueError("Missing server tool call id")
                self.pending[index] = {"name": name, "call_id": key, "arguments": ""}
            call = self.pending.get(index)
            if call is None:
                # Hosted calls consume wire indices but have no client output slot.
                slot = self.client_slots.setdefault(index, len(self.client_slots))
                client.append({**fragment, "index": slot})
            else:
                if (name and name != call["name"]) or (key and key != call["call_id"]):
                    raise ValueError("Server tool call changed")
                call["arguments"] += fn.get("arguments") or ""
        if reason and self.pending:
            # The finish frame may arrive after all client call fragments.
            if reason == "tool_calls" and not self.client_slots:
                self.awaiting = True
            else:
                self.pending.clear()
        return {**delta, "tool_calls": client}

    def project(self, message: Json, output: list[Json], *, partial: bool) -> None:
        # Evidence is scoped to this assistant round. A citation cannot
        # identify which of several concurrent searches completed.
        rows = list(array_value(message.get("annotations")))
        visible = [
            row
            for row in rows
            if row.get("type") != "tool_use"
            or not is_object(row.get("tool_use"))
            or row["tool_use"].get("call_id") not in self.seen
        ]
        chat_evidence({**message, "annotations": visible}, "orchestrated", output, streaming=True)
        parts = [part for item in output if item["type"] == "message" for part in item["content"]]
        links = {a["url"] for part in parts for a in part.get("annotations", [])}
        searches: list[Json] = []
        for key, call in self.resumed.items():
            evidence = [
                row["tool_use"]
                for row in rows
                if row.get("type") == "tool_use"
                and is_object(row.get("tool_use"))
                and row["tool_use"].get("call_id") == key
            ]
            args = json.loads(call["arguments"])
            confirmed = (
                all(
                    meta.get("status") == "completed"
                    and meta.get("name") == call["name"]
                    and json.loads(meta["arguments"]) == args
                    for meta in evidence
                )
                if evidence
                else (
                    len(self.resumed) == 1
                    and bool(links)
                    and (call["name"] == "web_search" or args.get("url") in links)
                )
            )
            status = "completed" if confirmed else "failed"
            searches.append(
                {
                    "type": "web_search_call",
                    "action": _hosted_action(call),
                    "status": "in_progress" if partial else status,
                }
            )
        if self.resumed and (partial or not any(s["status"] == "completed" for s in searches)):
            for part in parts:
                if part["type"] == "output_text":
                    part["annotations"] = []
        output[:0] = [*self.prefix, *searches]
