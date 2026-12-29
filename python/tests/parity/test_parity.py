"""The Python SDK parity driver.

Every case of ``conformance/parity`` is replayed through the SDK's own transport
seam (``http_client`` with an ``httpx2.MockTransport``) and must reproduce the
golden that curl recorded against the self-hosted TypeScript gateway. Embedded,
the SDK must make the same upstream requests and return the same normalised
result; pointed at a gateway, it must send the golden's HTTP requests and parse
the golden's answers into that result. ``conformance/parity/README.md`` is the
contract; the TypeScript and Rust drivers check the same goldens.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import inspect
import json
import re
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import asdict, is_dataclass
from functools import cache
from pathlib import Path
from typing import Any, cast
from urllib.parse import unquote

import httpx2
import pytest
from jsonschema.validators import validator_for
from pydantic import BaseModel

from tokedex.sdk import (
    AsyncRouter,
    AsyncRouterOptions,
    RouterContinuationOptions,
    RouterCustomModel,
)
from tokedex.sdk.batch import BatchDownloadsResult, BatchFileResult, BatchItem
from tokedex.sdk.wire import WireModel

ROOT = Path(__file__).resolve().parents[3]
CORPUS = ROOT / "conformance" / "parity"
GATEWAY_URL = "http://gateway.parity.test"

Json = Any
JsonObject = dict[str, Any]


def read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


OPERATIONS_FILE = cast(JsonObject, read_json(CORPUS / "operations.v1.json"))
OPERATIONS: dict[str, JsonObject] = {
    row["id"]: row for row in [*OPERATIONS_FILE["operations"], *OPERATIONS_FILE["gatewayOnly"]]
}
SDK_OPERATIONS = [row["id"] for row in OPERATIONS_FILE["operations"]]
RULES = cast(JsonObject, read_json(CORPUS / "normalize.v1.json"))


# ── Corpus files ────────────────────────────────────────────────────────────


def case_ids() -> list[str]:
    root = CORPUS / "cases"
    return sorted(
        path.relative_to(root).with_suffix("").as_posix() for path in root.rglob("*.json")
    )


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def golden_ids() -> list[str]:
    root = CORPUS / "goldens"
    return sorted(
        path.relative_to(root).with_suffix("").as_posix() for path in root.rglob("*.json")
    )


def stale_corpus() -> list[str]:
    """What the goldens or authorities were not written from: a case file or the catalogue."""
    stale = [
        path
        for path, digest in packed_authorities()["catalogue"].items()
        if sha256((ROOT / path).read_bytes()) != digest
    ]
    if case_ids() != golden_ids():
        stale.append("the set of case files")
    for case_id in case_ids():
        golden = CORPUS / "goldens" / f"{case_id}.json"
        case = CORPUS / "cases" / f"{case_id}.json"
        if golden.exists() and read_json(golden)["caseDigest"] != sha256(case.read_bytes()):
            stale.append(f"cases/{case_id}.json")
    return stale


@cache
def packed_authorities() -> dict[str, dict[str, Json]]:
    return read_json(CORPUS / "authorities.v1.json")


def expand_shared(node: Json, shared: dict[str, Json]) -> Json:
    """Put back the subtrees ``authorities.v1.json`` stores once under ``shared``."""
    if isinstance(node, list):
        return [expand_shared(child, shared) for child in cast(list[Json], node)]
    if isinstance(node, dict):
        members = cast(dict[str, Json], node)
        key = members.get("$shared")
        if len(members) == 1 and isinstance(key, str):
            return expand_shared(shared[key], shared)
        return {name: expand_shared(child, shared) for name, child in members.items()}
    return node


def custom_models(case: JsonObject) -> list[RouterCustomModel]:
    """The custom models a case declares to its Router beside the authority.

    A row names a server (``baseUrl``) or a catalogue provider (``provider``) that hosts it.
    """
    rows = cast(list[JsonObject], cast(JsonObject, case.get("router", {})).get("customModels", []))

    def messages(row: JsonObject) -> Any:
        profile = cast(JsonObject | None, row.get("messages"))
        if profile is None:
            return None
        return {
            "api_version": profile.get("apiVersion", "2023-06-01"),
            "max_output_tokens": profile["maxOutputTokens"],
        }

    return [
        RouterCustomModel(
            model=row["model"],
            provider=row["provider"],
            upstream_model=row["upstreamModel"],
            listed=row.get("listed", True),
            protocol=row.get("protocol"),
            messages=messages(row),
            price=row.get("price"),
        )
        if "provider" in row
        else RouterCustomModel(
            model=row["model"],
            base_url=row["baseUrl"],
            upstream_model=row.get("upstreamModel"),
            api_key=row.get("apiKey"),
            listed=row.get("listed", True),
            protocol=row.get("protocol", "openai.chat-completions"),
            messages=messages(row),
        )
        for row in rows
    ]


@cache
def authority_snapshot(name: str) -> str:
    packed = packed_authorities()
    expanded = expand_shared(packed["authorities"][name], packed["shared"])
    return json.dumps(expanded, separators=(",", ":"))


def authority(name: str) -> Json:
    # Share only the serialized snapshot. Each router gets a fresh, private input.
    return json.loads(authority_snapshot(name))


# ── Normalisation ───────────────────────────────────────────────────────────


def supplied_strings(exchanges: list[JsonObject]) -> set[str]:
    """Strings an upstream exchange supplies: never host-minted, so compared exactly."""
    supplied: set[str] = set()

    def collect(node: Json) -> None:
        if isinstance(node, str):
            supplied.add(node)
        elif isinstance(node, list):
            for child in cast(list[Json], node):
                collect(child)
        elif isinstance(node, dict):
            for child in cast(JsonObject, node).values():
                collect(child)

    for exchange in exchanges:
        collect(exchange.get("json"))
        for line in cast(str, exchange.get("text", "")).split("\n"):
            if line.startswith("data:"):
                try:
                    collect(json.loads(line[5:]))
                except ValueError:
                    pass
    return supplied


def normalize_result(value: Json, supplied: set[str], generated_clocks: list[str]) -> Json:
    """Host identities to ``$identity-<n>`` in first-visit order, host clocks to ``$clock``.

    Object members are visited in code-point order of their keys.
    """
    rules = RULES["identities"]
    reasoning = rules["routerReasoning"]
    identities: dict[str, str] = {}

    def placeholder(identity: str) -> str:
        if identity == "":
            raise ValueError("a host-minted identity must be nonempty")
        if identity not in identities:
            identities[identity] = rules["placeholder"].replace("{n}", str(len(identities)))
        return identities[identity]

    def visit(node: Json) -> Json:
        if isinstance(node, list):
            return [visit(child) for child in cast(list[Json], node)]
        if not isinstance(node, dict):
            return node
        record = cast(JsonObject, node)
        result: JsonObject = {}
        for key in sorted(record):
            child = record[key]
            if key in rules["keys"] and isinstance(child, str) and child not in supplied:
                replaced = placeholder(child)
                router_reasoning = (
                    key == reasoning["key"]
                    and record.get("type") == reasoning["whenType"]
                    and re.fullmatch(reasoning["pattern"], child) is not None
                )
                result[key] = f"{reasoning['prefix']}{replaced}" if router_reasoning else replaced
            elif (record.get("object") == "response" and key in generated_clocks) or (
                isinstance(record.get("object"), str)
                and cast(str, record["object"]).startswith("chat.completion")
                and key == "created"
            ):
                if not isinstance(child, (int, float)) or isinstance(child, bool):
                    raise ValueError(f"clock {key} must be a number")
                result[key] = RULES["clocks"]["placeholder"]
            else:
                result[key] = visit(child)
        return result

    return visit(value)


def multipart_body(content_type: str, text: str) -> Json:
    match = re.search(r'boundary="?([^";]+)"?', content_type)
    if match is None:
        raise ValueError("a multipart body names no boundary")
    parts: list[JsonObject] = []
    for chunk in text.split(f"--{match[1]}")[1:]:
        if chunk.startswith("--"):
            break
        separator = chunk.index("\r\n\r\n")
        head = chunk[:separator].strip().split("\r\n")
        body = re.sub(r"\r\n$", "", chunk[separator + 4 :])

        def header(name: str, head: list[str] = head) -> str | None:
            for line in head:
                if line.lower().startswith(f"{name}:"):
                    return line[len(name) + 1 :].strip()
            return None

        disposition = header("content-disposition") or ""
        filename = re.search(r'filename="([^"]*)"', disposition)
        content = header("content-type")
        name = re.search(r'\bname="([^"]*)"', disposition)
        part: JsonObject = {"name": name[1] if name else ""}
        if filename is not None:
            part["filename"] = filename[1]
        if content is not None:
            part["contentType"] = content
        part["text"] = body
        parts.append(part)
    return {"$multipart": parts}


def normalize_upstream_request(
    method: str, url: str, body: Json, raw_headers: dict[str, str]
) -> JsonObject:
    rules = RULES["upstreamRequest"]
    headers = {name.lower(): value for name, value in raw_headers.items()}
    if headers.get("content-type", "").lower().startswith("multipart/form-data"):
        headers["content-type"] = "multipart/form-data; boundary=$boundary"
    return {
        "method": method,
        "url": url,
        "body": body,
        "headers": {name: headers[name] for name in rules["headerValues"] if name in headers},
        "headerNames": sorted(name for name in headers if name not in rules["headerNamesDropped"]),
    }


# ── Repeated text ───────────────────────────────────────────────────────────


def is_repeat(node: Json) -> bool:
    """``{"$repeat": "a", "count": 3}`` stands for ``"aaa"`` in case bodies and upstream JSON."""
    if not isinstance(node, dict):
        return False
    record = cast(JsonObject, node)
    return (
        set(record) == {"$repeat", "count"}
        and isinstance(record["$repeat"], str)
        and isinstance(record["count"], int)
    )


def repeats_of(value: Json) -> list[JsonObject]:
    if is_repeat(value):
        return [cast(JsonObject, value)]
    if isinstance(value, list):
        return [repeat for child in cast(list[Json], value) for repeat in repeats_of(child)]
    if isinstance(value, dict):
        return [
            repeat for child in cast(JsonObject, value).values() for repeat in repeats_of(child)
        ]
    return []


def expand_repeats(value: Json) -> Json:
    if is_repeat(value):
        record = cast(JsonObject, value)
        return cast(str, record["$repeat"]) * cast(int, record["count"])
    if isinstance(value, list):
        return [expand_repeats(child) for child in cast(list[Json], value)]
    if isinstance(value, dict):
        return {key: expand_repeats(child) for key, child in cast(JsonObject, value).items()}
    return value


def compress_repeats(value: Json, repeats: list[JsonObject]) -> Json:
    if not repeats:
        return value
    if isinstance(value, str):
        for repeat in repeats:
            text, count = cast(str, repeat["$repeat"]), cast(int, repeat["count"])
            if len(value) == len(text) * count and value == text * count:
                return repeat
        return value
    if isinstance(value, list):
        return [compress_repeats(child, repeats) for child in cast(list[Json], value)]
    if isinstance(value, dict):
        return {
            key: compress_repeats(child, repeats) for key, child in cast(JsonObject, value).items()
        }
    return value


# ── Native wire types ───────────────────────────────────────────────────────

WIRE_SCHEMA = cast(JsonObject, read_json(ROOT / "conformance" / "native-wire.v1.json"))
_VALIDATORS: dict[str, Any] = {}


def check_wire(operation: str, result: Json) -> None:
    row = OPERATIONS[operation]
    name = row.get("wire")
    if name is None:
        return
    if name not in _VALIDATORS:
        schema = {
            "$schema": WIRE_SCHEMA.get("$schema"),
            "$defs": WIRE_SCHEMA["$defs"],
            "$ref": f"#/$defs/{name}",
        }
        _VALIDATORS[name] = validator_for(schema)(schema)
    value = cast(JsonObject, result).get("response") if row.get("parsed") else result
    for payload in cast(list[Json], value) if row["streaming"] else [value]:
        errors = [error.message for error in _VALIDATORS[name].iter_errors(payload)]
        assert errors == [], f"{operation} violates the public wire type {name}: {errors[:5]}"


# ── Upstream replay ─────────────────────────────────────────────────────────


class ChunkedBody(httpx2.AsyncByteStream):
    """A text body delivered seven bytes at a time, optionally disconnecting or stalling."""

    def __init__(self, content: bytes, exchange: JsonObject) -> None:
        self._content = content
        self._disconnect = cast(int | None, exchange.get("disconnectAtByte"))
        self._stall = cast(int | None, exchange.get("stallAtByte"))
        self._stall_ms = cast(int, exchange.get("stallMs", 0))

    async def __aiter__(self) -> AsyncIterator[bytes]:
        boundary = self._disconnect if self._disconnect is not None else self._stall
        offset, stalled = 0, boundary is None
        while offset < len(self._content):
            if not stalled and boundary is not None and offset >= boundary:
                if self._disconnect is not None:
                    raise httpx2.ReadError("fixture body disconnected")
                stalled = True
                await asyncio.sleep(self._stall_ms / 1000)
            limit = len(self._content) if stalled or boundary is None else boundary
            end = min(offset + 7, limit, len(self._content))
            yield self._content[offset:end]
            offset = end
        if self._disconnect == offset:
            raise httpx2.ReadError("fixture body disconnected")


def compact(value: Json) -> bytes:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()


async def replay_response(exchange: JsonObject) -> httpx2.Response:
    if "wallDelayMs" in exchange:
        time.sleep(exchange["wallDelayMs"] / 1000)
    if "delayMs" in exchange:
        await asyncio.sleep(exchange["delayMs"] / 1000)
    headers = dict(cast(dict[str, str], exchange.get("headers", {})))
    status = cast(int, exchange.get("status", 200))
    if "base64" in exchange:
        payload = base64.b64decode(exchange["base64"])
        if "disconnectAtByte" in exchange:
            return httpx2.Response(status, headers=headers, stream=ChunkedBody(payload, exchange))
        return httpx2.Response(status, headers=headers, content=payload)
    if "json" in exchange:
        headers["content-type"] = "application/json"
        return httpx2.Response(status, headers=headers, content=compact(exchange["json"]))
    headers.setdefault("content-type", "text/event-stream")
    body = cast(str, exchange.get("text", "")).encode()
    return httpx2.Response(status, headers=headers, stream=ChunkedBody(body, exchange))


def upstream_transport(
    exchanges: list[JsonObject], requests: list[JsonObject]
) -> httpx2.MockTransport:
    pending = iter(exchanges)

    async def handle(request: httpx2.Request) -> httpx2.Response:
        content = await request.aread()
        content_type = request.headers.get("content-type", "")
        media = content_type.split(";", 1)[0].strip().lower()
        body: Json = None
        if content and media == "application/json":
            body = json.loads(content)
        elif content and media == "multipart/form-data":
            body = multipart_body(content_type, content.decode())
        requests.append(
            normalize_upstream_request(
                request.method, str(request.url), body, dict(request.headers)
            )
        )
        try:
            exchange = next(pending)
        except StopIteration:
            raise AssertionError(
                "the parity replay refuses an unrecorded upstream request"
            ) from None
        return await replay_response(exchange)

    return httpx2.MockTransport(handle)


def serialize_sse(records: list[JsonObject]) -> str:
    lines: list[str] = []
    for record in records:
        data = record["data"]
        prefix = f"event: {record['event']}\n" if "event" in record else ""
        lines.append(
            f"{prefix}data: {data if isinstance(data, str) else compact(data).decode()}\n\n"
        )
    return "".join(lines)


def gateway_transport(golden: JsonObject, sent: list[JsonObject]) -> httpx2.MockTransport:
    exchanges = iter(cast(list[JsonObject], golden["exchanges"]))
    rules = RULES["gatewayRequest"]

    async def handle(request: httpx2.Request) -> httpx2.Response:
        headers: dict[str, str] = {}
        for name, value in request.headers.items():
            lower = name.lower()
            if lower in rules["credentialHeaders"]:
                placeholder = rules["credentialPlaceholder"]
                headers[lower] = (
                    f"Bearer {placeholder}" if lower == "authorization" else placeholder
                )
            elif lower in rules["headerValues"]:
                headers[lower] = value
        content = await request.aread()
        sent.append(
            {
                "method": request.method,
                "path": request.url.raw_path.decode(),
                "headers": headers,
                "body": json.loads(content) if content else None,
            }
        )
        try:
            exchange = next(exchanges)
        except StopIteration:
            raise AssertionError(
                "the SDK sent a gateway request the golden does not record"
            ) from None
        response = cast(JsonObject, expand_repeats(exchange["response"]))
        if "events" in response:
            body = serialize_sse(response["events"]).encode()
        elif "body" in response:
            body = compact(response["body"])
        else:
            body = cast(str, response.get("text", "")).encode()
        return httpx2.Response(response["status"], headers=response["headers"], content=body)

    return httpx2.MockTransport(handle)


# ── The SDK as an application calls it ──────────────────────────────────────


# The typed answer every parity parse case asks for. No docstring: pydantic would
# put it in the JSON schema the SDK sends.
class Answer(BaseModel):  # noqa: D101
    ready: bool


def plain(value: Any) -> Any:
    """A wire model or result as the JSON it serialises to."""
    if isinstance(value, WireModel):
        return value.model_dump(mode="json", by_alias=True, exclude_unset=True)
    if isinstance(value, BaseModel):
        serialized = value.model_dump(mode="json", by_alias=True, exclude_unset=True)
        for name, field in type(value).model_fields.items():
            if (
                name in value.model_fields_set
                or field.is_required()
                or name in {"role", "type", "kind"}
            ):
                alias = field.serialization_alias or field.alias or name
                child = getattr(value, name)
                if isinstance(child, (BaseModel, dict, list, tuple)):
                    serialized[alias] = plain(child)
                elif alias not in serialized:
                    serialized[alias] = value.model_dump(mode="json", by_alias=True)[alias]
        return serialized
    if is_dataclass(value) and not isinstance(value, type):
        return plain(asdict(value))
    if isinstance(value, dict):
        return {key: plain(child) for key, child in cast(dict[str, Any], value).items()}
    if isinstance(value, (list, tuple)):
        return [plain(child) for child in cast(list[Any], value)]
    return value


GEMINI_NAMES = {
    "generationConfig": "generation_config",
    "systemInstruction": "system_instruction",
    "toolConfig": "tool_config",
    "safetySettings": "safety_settings",
}


async def native(
    router: AsyncRouter,
    operation: str,
    body: JsonObject,
    step: JsonObject,
) -> Any:
    resource_name, _, delivery = operation.rpartition(".")
    resource = {
        "generate_content": router.generate_content,
        "responses": router.responses,
        "messages": router.messages,
        "chat.completions": router.chat.completions,
    }[resource_name]
    names = GEMINI_NAMES if resource_name == "generate_content" else {}
    declared = inspect.signature(getattr(resource, delivery)).parameters
    # A member the SDK has no keyword for goes in extra_body, as an application sends it.
    keywords: dict[str, Any] = dict(step.get("callbacks", {}))
    extra: dict[str, Any] = {}
    for key, value in body.items():
        if names.get(key, key) in declared:
            keywords[names.get(key, key)] = value
        else:
            extra[key] = value
    if extra:
        keywords["extra_body"] = extra
    if "fidelity" in step:
        keywords["fidelity"] = step["fidelity"]
    if "providers" in step:
        keywords["providers"] = step["providers"]
    if "providerOrder" in step:
        keywords["provider_order"] = step["providerOrder"]
    if "headers" in step:
        keywords["extra_headers"] = step["headers"]
    if delivery == "stream":
        return [plain(event) async for event in cast(Any, resource).stream(**keywords)]
    if delivery == "count_tokens":
        return plain(await router.messages.count_tokens(**keywords))
    if delivery == "parse":
        keywords.pop("text", None)
        parsed = await router.responses.parse(text_format=Answer, **keywords)
        response = cast(JsonObject, plain(parsed))
        response.pop("output_parsed", None)
        return {"response": response, "output_parsed": plain(parsed.output_parsed)}
    return plain(await cast(Any, resource).create(**keywords))


async def batches(router: AsyncRouter, operation: str, body: JsonObject) -> Any:
    client = router.batches
    if operation == "batches.create":
        return plain(
            await client.create(
                model=body["model"],
                operation=body["operation"],
                client_dialect_id=body.get("clientDialectId"),
                items=[
                    BatchItem(custom_id=item["customId"], body=item["body"])
                    for item in body["items"]
                ],
            )
        )
    if operation == "batches.retrieve":
        return plain(await client.retrieve(body["id"]))
    if operation == "batches.cancel":
        return plain(await client.cancel(body["id"]))
    output = await client.results(body["id"], file=body.get("file"))
    if isinstance(output, BatchFileResult):
        try:
            return {"kind": "file", "body": (await output.response.aread()).decode()}
        finally:
            await output.response.aclose()
    if isinstance(output, BatchDownloadsResult):
        return {"kind": "downloads", "urls": dict(output.urls)}
    return {"kind": "inline", "data": plain(output.data)}


Method = Callable[[AsyncRouter, JsonObject, JsonObject], Awaitable[Any]]


def _native(operation: str) -> Method:
    return lambda router, body, step: native(router, operation, body, step)


def _batch(operation: str) -> Method:
    return lambda router, body, _step: batches(router, operation, body)


async def _models_list(router: AsyncRouter, _body: JsonObject, _step: JsonObject) -> Any:
    return [
        entry.model_dump(by_alias=True, exclude_unset=True) for entry in await router.models.list()
    ]


async def _models_discover(router: AsyncRouter, _body: JsonObject, _step: JsonObject) -> Any:
    return (await router.models.discover()).model_dump(exclude_unset=True)


async def _models_retrieve(router: AsyncRouter, body: JsonObject, _step: JsonObject) -> Any:
    return (await router.models.retrieve(str(body["model"]))).model_dump(exclude_unset=True)


async def _limits(router: AsyncRouter, _body: JsonObject, _step: JsonObject) -> Any:
    return (await router.limits.retrieve()).model_dump(exclude_unset=True)


# Each operation's SDK method; a new operation needs one before a case can name it.
METHODS: dict[str, Method] = {
    **{
        operation: _native(operation)
        for operation in (
            "responses.create",
            "responses.stream",
            "responses.parse",
            "messages.create",
            "messages.stream",
            "messages.count_tokens",
            "chat.completions.create",
            "chat.completions.stream",
            "generate_content.create",
            "generate_content.stream",
        )
    },
    "models.list": _models_list,
    "models.discover": _models_discover,
    "models.retrieve": _models_retrieve,
    "limits.retrieve": _limits,
    **{
        operation: _batch(operation)
        for operation in ("batches.create", "batches.retrieve", "batches.cancel", "batches.results")
    },
}


def member(node: Any, key: str) -> Any:
    """A JSON object's member, or None."""
    return cast(JsonObject, node).get(key) if isinstance(node, dict) else None


def members(node: Any) -> list[Any]:
    return cast(list[Any], node) if isinstance(node, list) else []


def native_call_ids(operation: str, result: Json) -> list[str]:
    """Every native tool-call id of a buffered result or an event list, in order."""
    found: list[Any] = []
    if operation.startswith("chat.completions"):
        if operation.endswith(".stream"):
            calls = [
                call
                for event in members(result)
                for choice in members(member(event, "choices"))
                for call in members(member(member(choice, "delta"), "tool_calls"))
                if member(call, "id")
            ]
        else:
            choice = (members(member(result, "choices")) or [None])[0]
            calls = members(member(member(choice, "message"), "tool_calls"))
        found = [member(call, "id") for call in calls]
    elif operation.startswith("messages"):
        blocks = (
            [
                member(event, "content_block")
                for event in members(result)
                if member(event, "type") == "content_block_start"
                and member(member(event, "content_block"), "type") == "tool_use"
            ]
            if operation.endswith(".stream")
            else [
                block
                for block in members(member(result, "content"))
                if member(block, "type") == "tool_use"
            ]
        )
        found = [member(block, "id") for block in blocks]
    elif operation.startswith("responses."):
        items = (
            [member(event, "item") for event in members(result)]
            if operation.endswith(".stream")
            else members(member(result, "output"))
        )
        found = [member(item, "call_id") for item in items]
    ids: list[str] = []
    for value in found:
        if isinstance(value, str) and value and value not in ids:
            ids.append(value)
    return ids


def response_id(result: Json) -> str | None:
    if isinstance(result, list):
        for event in reversed(cast(list[JsonObject], result)):
            response = event.get("response")
            if isinstance(response, dict) and "id" in response:
                return cast(str, cast(JsonObject, response)["id"])
        return None
    if isinstance(result, dict):
        record = cast(JsonObject, result)
        return cast(
            str | None,
            record["response"].get("id") if "output_parsed" in record else record.get("id"),
        )
    return None


def substitute(body: JsonObject, previous: dict[str, str]) -> JsonObject:
    def visit(node: Json) -> Json:
        if node == "$nativeCallId":
            return previous["nativeCallId"]
        # `$nativeCallId:N`: the previous step's N-th native call, counting from 0.
        if isinstance(node, str) and node.startswith("$nativeCallId:"):
            return previous[node[1:]]
        if node == "$batch":
            return previous["batchId"]
        if isinstance(node, list):
            return [visit(child) for child in cast(list[Json], node)]
        if isinstance(node, dict):
            return {key: visit(child) for key, child in cast(JsonObject, node).items()}
        return node

    resolved = cast(JsonObject, visit(body))
    if resolved.get("previous_response_id") == "$previous":
        resolved["previous_response_id"] = previous["responseId"]
    return resolved


def exposed(error: BaseException) -> str:
    """Everything a refusal hands the caller: its text, attributes, cause and HTTP body."""
    parts = [repr(error), str(error), repr(getattr(error, "__dict__", {})), repr(error.__cause__)]
    if isinstance(error, httpx2.HTTPStatusError):
        parts.append(error.response.text)
    return "\n".join(parts)


def error_record(error: BaseException) -> JsonObject:
    data = getattr(error, "data", None)
    record: JsonObject = {
        "kind": getattr(error, "kind", getattr(data, "kind", type(error).__name__)),
        "message": str(error),
    }
    subkind = getattr(data, "subkind", None)
    if isinstance(subkind, str):
        record["subkind"] = subkind
    status = getattr(error, "status", None) or getattr(error, "status_code", None)
    code = getattr(error, "code", None)
    if isinstance(error, httpx2.HTTPStatusError):
        status = error.response.status_code
        try:
            wire = error.response.json()
        except ValueError:
            wire = None
        if isinstance(wire, dict):
            detail = cast(JsonObject, wire).get("error", wire)
            if isinstance(detail, dict):
                code = cast(JsonObject, detail).get("code", code)
                record["message"] = cast(JsonObject, detail).get("message", record["message"])
    if isinstance(status, int):
        record["status"] = status
    if isinstance(code, (str, int)):
        record["code"] = code
    for name in ("phase", "issues", "path"):
        if hasattr(error, name):
            record[name] = plain(getattr(error, name))
    report = getattr(error, "response_projection_report", None)
    if report is None and isinstance(error, httpx2.HTTPStatusError):
        try:
            wire = error.response.json()
        except ValueError:
            wire = None
        if isinstance(wire, dict):
            report = cast(JsonObject, wire).get("x-tokedex-fidelity-v1")
    if report is not None:
        record["projectionReport"] = json.loads(json.dumps(plain(report)))
    return record


def stream_error(packet: Json) -> JsonObject | None:
    """The refusal a streamed event reports, as the reference reads the gateway's stream."""
    if not isinstance(packet, dict):
        return None
    record = cast(JsonObject, packet)
    response = member(record, "response")
    if record.get("error") is None and record.get("type") not in ("error", "response.failed"):
        return None
    error = record.get("error") or member(response, "error") or record
    found: JsonObject = dict(cast(JsonObject, error))
    if "x-tokedex-fidelity-v1" in record:
        found["projectionReport"] = record["x-tokedex-fidelity-v1"]
    return found


async def observe_step(
    router: AsyncRouter, step: JsonObject, previous: dict[str, str]
) -> tuple[Json, JsonObject | None]:
    """Resolve markers from this SDK's own replies for both goldens and catalogue cases."""
    operation = step["operation"]
    body = substitute(step.get("body", {}), previous)
    result = json.loads(json.dumps(await METHODS[operation](router, body, step)))
    reported = next((e for e in map(stream_error, members(result)) if e is not None), None)
    if reported is not None:
        return result, reported

    response = response_id(result)
    if isinstance(response, str):
        previous["responseId"] = response
    if operation.startswith("batches.") and isinstance(batch := member(result, "id"), str):
        previous["batchId"] = batch
    calls = native_call_ids(operation, result)
    if calls:
        previous["nativeCallId"] = calls[0]
        for index, call_id in enumerate(calls):
            previous[f"nativeCallId:{index}"] = call_id
    return result, None


async def observe(router: AsyncRouter, case: JsonObject) -> JsonObject:
    results: list[Json] = []
    previous: dict[str, str] = {}
    try:
        for step in cast(list[JsonObject], case["steps"]):
            result, reported = await observe_step(router, step, previous)
            if reported is not None:
                refusal: JsonObject = {
                    "kind": "StreamError",
                    "message": str(reported.get("message", "")),
                }
                if isinstance(reported.get("code"), (str, int)):
                    refusal["code"] = reported["code"]
                if "projectionReport" in reported:
                    refusal["projectionReport"] = reported["projectionReport"]
                # The failed stream is no result, but what it exposed is searched for secrets.
                return {
                    "ok": False,
                    "results": results,
                    "error": refusal,
                    "exposed": json.dumps(result, ensure_ascii=False),
                }
            results.append(result)
        return {"ok": True, "results": results}
    except Exception as error:  # noqa: BLE001 - every refusal is compared with the golden
        return {
            "ok": False,
            "results": results,
            "error": error_record(error),
            "exposed": exposed(error),
        }


def check_refusal(case: JsonObject, golden: JsonObject, observed: JsonObject, mode: str) -> None:
    error = cast(JsonObject, observed["error"])
    expected = cast(JsonObject, case["expect"])
    outcome = cast(JsonObject, golden["outcome"])
    reference = cast(JsonObject, outcome["error"])
    message = cast(str, error["message"])
    if "projectionReport" in reference:
        assert error.get("projectionReport") == reference["projectionReport"], (
            f"the refusal discloses the same fidelity report: {error}"
        )
    if mode == "gateway-client":
        assert error.get("status") == outcome["status"], f"gateway HTTP status: {error}"
        if reference.get("code") is not None:
            assert error.get("code") == reference["code"], f"gateway error code: {error}"
        if "streamErrorCode" in expected:
            assert message == reference.get("message"), error
        for fragment in (expected.get("issuePath"), expected.get("messageIncludes")):
            if fragment is not None:
                assert fragment in message, error
        return
    if any(OPERATIONS[step["operation"]].get("embeddedErrors") == "http" for step in case["steps"]):
        assert [error.get("status"), error.get("code"), message] == [
            outcome["status"],
            reference.get("code"),
            reference.get("message"),
        ], f"the gateway refusal, embedded: {error}"
    issues = cast(list[JsonObject], error.get("issues") or [])
    if "streamErrorCode" in expected:
        assert [error["kind"], error.get("phase")] == ["FidelityError", "response"], error
        assert any(issue.get("path") == expected["streamIssuePath"] for issue in issues), error
    if "messageIncludes" in expected:
        assert expected["messageIncludes"] in message, error
    if "issuePath" in expected:
        assert any(issue.get("path") == expected["issuePath"] for issue in issues), error
    if "providerSubkind" in expected:
        assert error.get("subkind") == expected["providerSubkind"], f"the provider's error: {error}"


async def run_case(declared: JsonObject, golden: JsonObject, mode: str) -> None:
    # Bodies and answers run written out; comparisons fold them back.
    repeats = repeats_of([declared["steps"], declared["upstream"]])
    case: JsonObject = {
        **declared,
        "steps": expand_repeats(declared["steps"]),
        "upstream": expand_repeats(declared["upstream"]),
    }
    upstream: list[JsonObject] = []
    sent: list[JsonObject] = []
    transport = (
        upstream_transport(case["upstream"], upstream)
        if mode == "embedded"
        else gateway_transport(golden, sent)
    )
    async with httpx2.AsyncClient(
        transport=transport, follow_redirects=False, timeout=None
    ) as client:
        try:
            if mode == "embedded":
                options = cast(JsonObject, case.get("router", {}))
                router = AsyncRouter(
                    AsyncRouterOptions(
                        credentials=case["credentials"],
                        now=lambda: options.get("nowMs", 1_767_312_000_000) / 1000,
                        continuation=RouterContinuationOptions(owner_key=options.get("ownerKey")),
                        batch_receipt_secret=options.get("batch", {}).get("receiptSecret"),
                        xiaomi_batch_origin=options.get("batch", {}).get("xiaomiBatchOrigin"),
                        authority=authority(case["authority"]),
                        custom_models=custom_models(case),
                        http_client=client,
                        provider_order=options.get("providerOrder"),
                    )
                )
            else:
                router = AsyncRouter(
                    base_url=GATEWAY_URL,
                    api_key="parity-gateway-key",
                    http_client=client,
                    provider_order=cast(JsonObject, case.get("router", {})).get("providerOrder"),
                )
        except Exception as error:  # noqa: BLE001 - a Router the SDK refuses to build is a refusal
            observed: JsonObject = {
                "ok": False,
                "results": [],
                "error": error_record(error),
                "exposed": exposed(error),
            }
        else:
            try:
                observed = await observe(router, case)
            finally:
                await router.close()
    outcome = cast(JsonObject, golden["outcome"])
    assert observed["ok"] == outcome["accepted"], f"outcome: {observed.get('error')}"
    if mode == "embedded":
        assert compress_repeats(upstream, repeats) == golden["upstream"], "upstream requests"
    else:
        expected = [
            {**exchange["request"], "path": unquote(exchange["request"]["path"])}
            for exchange in golden["exchanges"]
        ]
        folded = cast(list[JsonObject], compress_repeats(sent, repeats))
        assert [{**request, "path": unquote(request["path"])} for request in folded] == expected, (
            "gateway requests"
        )
    if outcome["accepted"]:
        results = cast(list[Json], observed["results"])
        for step, result in zip(case["steps"], results, strict=True):
            check_wire(step["operation"], result)
        supplied = supplied_strings(case["upstream"]) | set(case.get("supplied", []))
        normalized = normalize_result(
            compress_repeats(results if len(case["steps"]) > 1 else results[0], repeats),
            supplied,
            case["generatedClocks"],
        )
        assert normalized == outcome["result"], "normalised result"
    else:
        check_refusal(case, golden, observed, mode)
    for secret in case.get("sensitiveValues", []):
        assert secret not in json.dumps(observed, ensure_ascii=False), (
            "a sensitive value was retained"
        )


# ── The corpus checks ───────────────────────────────────────────────────────


@cache
def golden_cases() -> dict[str, JsonObject]:
    return {case_id: read_json(CORPUS / "cases" / f"{case_id}.json") for case_id in case_ids()}


def run_modes(case: JsonObject) -> list[str]:
    """The modes Python runs a case in: its modes less a recorded skip."""
    skip = case.get("skip", {}).get("python")
    modes = cast(list[str], case["modes"])
    if skip is None:
        return modes
    return [mode for mode in modes if "modes" in skip and mode not in skip["modes"]]


@cache
def planned_cases() -> list[str]:
    return [case_id for case_id, case in golden_cases().items() if run_modes(case)]


def pytest_generate_tests(metafunc: pytest.Metafunc) -> None:
    # Catalogue workers import the replay helpers. Only collect the committed
    # fixtures when pytest selects this module's golden tests.
    if "case_id" in metafunc.fixturenames:
        modes = [
            (case_id, mode)
            for case_id in planned_cases()
            for mode in run_modes(golden_cases()[case_id])
        ]
        metafunc.parametrize(("case_id", "mode"), modes, ids=lambda value: str(value))
    elif "skipped_id" in metafunc.fixturenames:
        skipped = [
            (case_id, mode)
            for case_id, case in golden_cases().items()
            for mode in case["modes"]
            if mode not in run_modes(case)
        ]
        metafunc.parametrize(
            ("skipped_id", "mode"), skipped or [("(none)", "")], ids=lambda value: str(value)
        )


def test_the_corpus_is_current() -> None:
    stale = stale_corpus()
    assert stale == [], (
        f"The parity corpus is stale ({', '.join(stale)}). Regenerate it: "
        "pnpm -C typescript exec vitest run --update --project parity:gateway"
    )


def test_the_python_normaliser_passes_the_shared_vectors() -> None:
    vectors = cast(JsonObject, read_json(CORPUS / "normalize" / "vectors.v1.json"))
    for vector in vectors["results"]:

        def run(vector: JsonObject = vector) -> Json:
            return normalize_result(
                vector["input"], set(vector["supplied"]), vector["generatedClocks"]
            )

        if vector.get("error"):
            with pytest.raises(ValueError):
                run()
        else:
            assert run() == vector["expected"], vector["name"]
    for vector in vectors["upstreamRequests"]:
        request = vector["input"]
        normalized = normalize_upstream_request(
            request["method"], request["url"], request["body"], request["headers"]
        )
        assert normalized == vector["expected"], vector["name"]
    for vector in vectors["supplied"]:
        assert sorted(supplied_strings(vector["upstream"])) == vector["expected"], vector["name"]


def test_every_operation_has_an_accepted_and_a_refused_case() -> None:
    corpus = golden_cases()
    for operation in SDK_OPERATIONS:
        cases = [
            corpus[case_id]
            for case_id in planned_cases()
            if any(step["operation"] == operation for step in corpus[case_id]["steps"])
        ]
        assert any(case["expect"]["accepted"] for case in cases), (
            f"{operation} has an accepted case"
        )
        assert any(not case["expect"]["accepted"] for case in cases), (
            f"{operation} has a refused case"
        )


def test_every_operation_has_a_method() -> None:
    assert sorted(set(SDK_OPERATIONS) - set(METHODS)) == []


def test_the_planned_cases_are_the_goldens_less_curl_only_cases_and_skips() -> None:
    expected = [case_id for case_id in golden_ids() if run_modes(golden_cases()[case_id])]
    assert planned_cases() == expected


async def test_python_reproduces_curl_against_the_gateway(case_id: str, mode: str) -> None:
    await run_case(golden_cases()[case_id], read_json(CORPUS / "goldens" / f"{case_id}.json"), mode)


async def test_recorded_python_difference_still_differs(skipped_id: str, mode: str) -> None:
    """A recorded difference must still differ; one that stops reproducing loses its skip."""
    if skipped_id == "(none)":
        return
    case = golden_cases()[skipped_id]
    skip = case["skip"]["python"]
    golden = read_json(CORPUS / "goldens" / f"{skipped_id}.json")
    with pytest.raises(AssertionError):
        await run_case(case, golden, mode)
    assert skip["ledger"], "every recorded difference names its ledger row"
