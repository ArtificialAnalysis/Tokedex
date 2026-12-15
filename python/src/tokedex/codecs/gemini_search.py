"""Translate reported Gemini server invocations and grounded answer spans to Responses."""

from __future__ import annotations

from typing import Any
from urllib.parse import urlsplit

from tokedex.core._internal.json import is_array, is_object

Json = dict[str, Any]


def _source(chunk: object) -> tuple[str, str] | None:
    if not is_object(chunk) or not is_object(web := chunk.get("web")):
        return None
    url, title = web.get("uri"), web.get("title")
    if not isinstance(url, str) or not url.lower().startswith(("https://", "http://")):
        return None
    try:
        parsed = urlsplit(url)
        if not parsed.hostname or parsed.username or parsed.password or " " in parsed.netloc:
            return None
        # urlsplit validates the port only when read.
        _ = parsed.port
    except ValueError:
        return None
    return url, title if isinstance(title, str) and title else url


class GeminiSearchCalls:
    """Pair server-side parts before attributing any search, source or citation."""

    def __init__(self, metadata: object):
        self.calls: dict[str, Json] = {}
        self.results: set[str] = set()
        self.first_answer: int | None = None
        chunks = metadata.get("groundingChunks") if is_object(metadata) else None
        supports = metadata.get("groundingSupports") if is_object(metadata) else None
        # Keep holes. A rejected source must never shift a later source onto its citation.
        self.sources = [_source(chunk) for chunk in chunks] if is_array(chunks) else []
        self.supports: list[Any] = supports if is_array(supports) else []

    def accept(self, part: Json, output: list[Json]) -> None:
        call = "toolCall" in part
        body = part["toolCall" if call else "toolResponse"]
        if (
            not is_object(body)
            or body.keys() - {"toolType", "id", "args" if call else "response"}
            or body.get("toolType") != "GOOGLE_SEARCH_WEB"
            or not isinstance(key := body.get("id"), str)
            or not key
        ):
            raise ValueError("Expected a Google Search invocation with an id")
        if not call:
            response = body.get("response", {})
            if (
                key not in self.calls
                or key in self.results
                or not is_object(response)
                or "error" in response
            ):
                raise ValueError("Invalid Google Search result or unmatched invocation")
            self.results.add(key)
            return
        args = body.get("args")
        queries = args.get("queries") if is_object(args) else None
        if (
            key in self.calls
            or not is_array(queries)
            or not queries
            or not all(isinstance(query, str) and query for query in queries)
        ):
            raise ValueError("Invalid Google Search queries or duplicate invocation")
        item: Json = {
            "type": "web_search_call",
            "status": "in_progress",
            "action": {"type": "search", "query": queries[0], "queries": queries},
            "extensions": {"google.gemini": {"toolType": body["toolType"]}},
        }
        self.calls[key] = item
        output.append(item)

    def finish(self) -> None:
        if not self.calls:
            return
        if len(self.results) != len(self.calls):
            raise ValueError("Missing Google Search result")
        for item in self.calls.values():
            item["status"] = "completed"
        # Grounding is candidate-wide. Report its sources only once, on the final call.
        sources = [{"type": "url", "url": source[0]} for source in self.sources if source]
        if sources:
            self.calls[next(reversed(self.calls))]["action"]["sources"] = sources

    def annotations(self, text: str, index: int, offset: int) -> list[Json]:
        if not self.results:
            return []
        if self.first_answer is None:
            self.first_answer = index
        if not self.supports:
            return []
        # Google indexes UTF-8 bytes. The canonical contract indexes UTF-16 code units.
        positions = {0: offset}
        size = 0
        for char in text:
            size += len(char.encode())
            offset += 1 if ord(char) < 0x10000 else 2
            positions[size] = offset
        raw = text.encode()
        citations: dict[tuple[str, int, int], Json] = {}
        for support in self.supports:
            if not is_object(support) or not is_object(segment := support.get("segment")):
                continue
            indices = support.get("groundingChunkIndices")
            target = segment.get("partIndex", self.first_answer)
            start, end = segment.get("startIndex", 0), segment.get("endIndex")
            if (
                type(target) is not int
                or target != index
                or type(start) is not int
                or type(end) is not int
                or start not in positions
                or end not in positions
                or start >= end
                or raw[start:end].decode() != segment.get("text")
                or not is_array(indices)
            ):
                continue
            for ref in indices:
                if type(ref) is not int or not 0 <= ref < len(self.sources):
                    continue
                source = self.sources[ref]
                if source:
                    url, title = source
                    citations[url, start, end] = {
                        "type": "url_citation",
                        "title": title,
                        "url": url,
                        "startIndex": positions[start],
                        "endIndex": positions[end],
                    }
        return list(citations.values())
