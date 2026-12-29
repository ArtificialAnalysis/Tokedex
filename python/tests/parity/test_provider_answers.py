"""Every provider answer through the Python SDK.

Each answer in ``conformance/parity/provider-answers.v1.json`` gives the caller
the text, stop reason, token counts and items the gateway gave, and the same reports
on what was unusual about it, or an error where the gateway gave one.
"""

from __future__ import annotations

import json
import re
from typing import Any, cast

import httpx2
import pytest

from tokedex.core.errors import ProviderErrorData
from tokedex.sdk import AsyncRouter, AsyncRouterOptions, RouterContinuationOptions

from . import test_parity as parity

Members = dict[str, Any]
FILE = cast(Members, parity.read_json(parity.CORPUS / "provider-answers.v1.json"))


def _members(value: object) -> Members:
    return cast(Members, value) if isinstance(value, dict) else {}


def _first(value: object) -> Members:
    return _members(cast(list[object], value)[0]) if isinstance(value, list) and value else {}


def _list(value: object) -> list[Any]:
    return cast(list[Any], value) if isinstance(value, list) else []


def _joined(*values: object) -> str:
    return "".join(value for value in values if isinstance(value, str))


def _failed(part: Members) -> bool:
    """Whether a buffered body or stream event says the answer failed, as Responses can."""
    return part.get("type") in ("error", "response.failed") or isinstance(part.get("error"), dict)


def _said(part: Members) -> tuple[str, str]:
    """The text and stop reason in one buffered body or stream event of any client API."""
    kind = part.get("type")
    choice, candidate = _first(part.get("choices")), _first(part.get("candidates"))
    whole = part.get("object") == "response"
    delta = _members(part.get("delta"))
    blocks = [*_list(part.get("content")), *_list(_members(candidate.get("content")).get("parts"))]
    if whole:
        blocks += [
            block
            for item in _list(part.get("output"))
            if item.get("type") == "message"
            for block in _list(item.get("content"))
        ]
    ended = kind in ("response.completed", "response.incomplete")
    response = part if whole else _members(part.get("response")) if ended else {}
    return (
        _joined(
            _members(choice.get("message")).get("content"),
            _members(choice.get("delta")).get("content"),
            delta.get("text"),
            part.get("delta") if kind == "response.output_text.delta" else "",
            *(_members(block).get("text") for block in blocks),
        ),
        _joined(
            choice.get("finish_reason"),
            candidate.get("finishReason"),
            part.get("stop_reason"),
            delta.get("stop_reason"),
            response.get("status"),
        ),
    )


def _items(parts: list[Members]) -> list[Any]:
    """The items in a whole Responses answer, or in the one a stream ends with."""
    whole = [
        part if part.get("object") == "response" else _members(part.get("response"))
        for part in parts
        if part.get("object") == "response" or part.get("type") == "response.completed"
    ]
    return [item for response in whole for item in _list(response.get("output"))]


def _tokens(parts: list[Members]) -> dict[str, int]:
    """The last usage the caller got, in the same terms for every client API."""
    usage: Members = {}
    for part in parts:
        places = (part, _members(part.get("response")), _members(part.get("message")))
        found = (
            _members(place.get(name)) for place in places for name in ("usage", "usageMetadata")
        )
        usage |= next((value for value in found if value), usage)
    if not usage:
        return {}

    def number(*names: str, within: Members = usage) -> int:
        return next((within[name] for name in names if within.get(name) is not None), 0)

    read = _members(usage.get("prompt_tokens_details") or usage.get("input_tokens_details"))
    wrote = _members(usage.get("completion_tokens_details") or usage.get("output_tokens_details"))
    cached = number("cached_tokens", within=read) or number(
        "cache_read_input_tokens", "cachedContentTokenCount"
    )
    written = number("cache_write_tokens", within=read) or number("cache_creation_input_tokens")
    thought = number("reasoning_tokens", "thinking_tokens", within=wrote) or number(
        "thoughtsTokenCount"
    )
    apart = usage.get("cache_read_input_tokens") is not None
    return {
        "cached": cached,
        "written": written,
        "thought": thought,
        "input": number("prompt_tokens", "input_tokens", "promptTokenCount")
        + (cached + written if apart else 0),
        "output": number("completion_tokens", "output_tokens", "candidatesTokenCount")
        + (thought if usage.get("candidatesTokenCount") is not None else 0),
    }


def _told(reports: list[Any], parts: list[Members]) -> list[str]:
    """What the caller was told is unusual about the answer, by code."""
    decisions = [report.model_dump_json(by_alias=True) for report in reports]
    return sorted(
        set(
            re.findall(
                r'"provider\.(?:degradation\.)?answer\.([a-z_]+)"',
                "\n".join([*decisions, json.dumps(parts, separators=(",", ":"))]),
            )
        )
    )


@pytest.mark.parametrize("name", FILE["cells"])
async def test_every_answer_reaches_the_caller_as_the_gateway_gives_it(name: str) -> None:
    cell = FILE["cells"][name]
    answer = httpx2.Response(500)
    asked: list[httpx2.Request] = []

    def provider(request: httpx2.Request) -> httpx2.Response:
        asked.append(request)
        return answer

    async with (
        httpx2.AsyncClient(
            transport=httpx2.MockTransport(provider),
            follow_redirects=False,
            timeout=None,
        ) as client,
        AsyncRouter(
            AsyncRouterOptions(
                credentials=FILE["credentials"],
                continuation=RouterContinuationOptions(owner_key=FILE["ownerKey"]),
                authority=parity.authority(FILE["authority"]),
                http_client=client,
            )
        ) as router,
    ):
        different: list[str] = []
        for row in cell["rows"]:
            content_type = "text/event-stream" if row["streamed"] else "application/json"
            answer = httpx2.Response(
                200, headers={"content-type": content_type}, content=row["answer"].encode()
            )
            operation = cell["operation"]
            if row["streamed"]:
                operation = operation.replace(".create", ".stream")
            reports: list[Any] = []
            asked.clear()
            body = {
                "model": cell["model"],
                **cell["base"],
                **row["fields"],
                "on_response_projection_report": reports.append,
            }
            got: Members
            try:
                result = await parity.METHODS[operation](router, body, {})
                parts = [_members(part) for part in (result if row["streamed"] else [result])]
                said = [_said(part) for part in parts]
                got = (
                    {"failed": True}
                    if any(_failed(part) for part in parts)
                    else {
                        "text": "".join(text for text, _ in said),
                        "stop": " ".join(stop for _, stop in said).strip(),
                        "tokens": _tokens(parts),
                        **({"told": _told(reports, parts)} if "told" in row["got"] else {}),
                        **({"items": _items(parts)} if "items" in row["got"] else {}),
                    }
                )
                # A stream carries its report itself, except Gemini's.
                heard = not row["streamed"] or operation.startswith("generate_content")
                due = heard and (bool(got.get("told")) or any(r.degradations for r in reports))
                if "told" in got and len(reports) != due:
                    different.append(f"{row['kind']}: {name} told the observer {len(reports)}x")
            except Exception as error:  # noqa: BLE001 - every failure is compared
                # A failure the gateway puts on the provider must not read as the caller's here.
                data = getattr(error, "data", None)
                theirs = isinstance(data, ProviderErrorData) and "callersFault" not in row["got"]
                got = {
                    "failed": True,
                    **({} if theirs else {"callersFault": True}),
                    "error": repr(error),
                }
            if "python" in row.get("neverAsks", []):
                # The request is refused, so no such answer can come. If it is ever sent, serve it.
                if got.get("failed") is not True or asked:
                    different.append(f"{row['kind']}: {name} was asked for: {json.dumps(got)}")
                continue
            # A recorded gap must still differ: one that is fixed loses its row.
            same = {key: got[key] for key in got if key != "error"} == row["got"]
            if same != ("python" not in row.get("differs", [])):
                different.append(
                    f"{row['kind']}: {name} {'streamed' if row['streamed'] else 'buffered'}"
                    f"\n  sdk:     {json.dumps(got)}\n  gateway: {json.dumps(row['got'])}"
                )
    assert different == [], "\n".join(different)
