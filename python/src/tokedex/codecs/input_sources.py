"""Canonical binary carriers, inline data and provider-owned file references."""

from __future__ import annotations

import base64
import copy
import json
from collections.abc import Iterator
from functools import cache
from typing import Any
from urllib.parse import urlsplit

from tokedex.catalogue import load_provider_facts
from tokedex.core._internal.json import is_array, is_object
from tokedex.core.ir import FidelityError, FidelityIssue

Json = dict[str, Any]


def _item_sources(item: Json, path: str) -> Iterator[tuple[Json, str]]:
    kind = item.get("type")
    if kind == "computer_call_output":
        yield item["output"], path + ".output"
        return
    carrier = "content" if kind == "message" else "output"
    if kind not in {"message", "function_call_output", "custom_tool_call_output"}:
        return
    parts = item.get(carrier)
    if is_array(parts):
        for at, part in enumerate(parts):
            if is_object(part) and is_object(part.get("source")):
                yield part, f"{path}.{carrier}[{at}]"


def source_parts(request: Json) -> Iterator[tuple[Json, str]]:
    for field in ("instructions", "input"):
        values = request.get(field)
        if is_array(values):
            for index, item in enumerate(values):
                yield from _item_sources(item, f"$.{field}[{index}]")


def inline_data_urls(request: Json) -> Json:
    result = copy.deepcopy(request)
    for part, _ in source_parts(result):
        source = part["source"]
        if source.get("type") != "url" or not source["url"].lower().startswith("data:"):
            continue
        header, comma, data = source["url"][5:].partition(",")
        essence, *parameters = [value.strip() for value in header.split(";")]
        # Only a base64 data URL is inline bytes; anything else stays the URL it was.
        if not comma or not essence or not parameters or parameters[-1].lower() != "base64":
            continue
        charset = next(
            (p[8:].strip('"') for p in parameters[:-1] if p.lower().startswith("charset=")), None
        )
        if charset is not None and charset.lower() not in {"utf-8", "us-ascii"}:
            essence += ";charset=" + charset
        part["source"] = {"type": "base64", "mediaType": essence, "data": data}
    return result


@cache
def _file_url_schemes() -> dict[str, str]:
    return load_provider_facts()["providerFileUrlSchemes"]


@cache
def _file_url_origins() -> dict[str, str]:
    return load_provider_facts()["providerFileUrlOrigins"]


def _https_origin(url: str) -> str | None:
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        return None
    if parts.scheme.lower() != "https" or not parts.hostname:
        return None
    return (
        f"https://{parts.hostname}" if port in (None, 443) else f"https://{parts.hostname}:{port}"
    )


def provider_file_url_owner(url: str) -> str | None:
    scheme, delimiter, _ = url.partition("://")
    if not delimiter or not scheme.isascii():
        return None
    owner = _file_url_schemes().get(scheme.lower())
    if owner is not None:
        return owner
    # Every URL on a reviewed origin is the owner's, whatever its path, so a
    # spelling the store did not issue still reaches only that provider.
    origin = _https_origin(url) if scheme.lower() == "https" else None
    return _file_url_origins().get(origin) if origin is not None else None


def input_requirements(part: Json) -> set[str]:
    kind = part.get("type", "computer_screenshot")
    source = part.get("source") or Json()
    mime = str(source.get("mediaType") or "").split(";", 1)[0].strip().lower()
    medium = next(
        (name for name in ("image", "audio", "video") if mime.startswith(name + "/")), None
    )
    if medium:
        return {medium}
    declared_document = "/" in mime and mime != "application/octet-stream"
    if declared_document:
        return {"file"}
    if kind == "input_file" or kind == "output_media" and part.get("modality") == "file":
        return {"file"} if source.get("type") == "url" and not mime else {"file", "image"}
    return {
        "input_image": {"image"},
        "input_audio": {"audio"},
        "input_video": {"video"},
        "computer_screenshot": {"image"},
        "output_media": {part.get("modality", "file")},
    }.get(kind, set())


def assert_source_carriers(request: Json, dialect: str) -> None:
    issues: list[FidelityIssue] = []
    for part, path in source_parts(request):
        source = part["source"]
        kind = part.get("type")
        required = input_requirements(part)
        code = None
        if (
            kind == "input_image"
            and required & {"audio", "video"}
            or kind == "input_audio"
            and required != {"audio"}
            or kind == "input_video"
            and required != {"video"}
        ):
            code = "provider.media_input.carrier_mismatch"
        pdf_bytes = False
        if source.get("type") == "base64":
            try:
                pdf_bytes = base64.b64decode(source["data"], validate=True).startswith(b"%PDF-")
            except (ValueError, TypeError):
                pass
        if (
            kind == "input_image"
            and dialect != "google.generate-content"
            and ("file" in required or pdf_bytes)
        ):
            code = "provider.document_input.in_image_url"
        if code:
            issues.append(
                FidelityIssue(code=code, path=path, feature="binary input carrier mismatch")
            )
    if issues:
        raise FidelityError(issues, "request")


def file_references(request: Json) -> list[Json]:
    found: list[Json] = []

    def add(source: Json, kind: str, part: str, path: str) -> None:
        carrier = source.get("type")
        owner = source.get("provider")
        if carrier == "url":
            owner = provider_file_url_owner(source.get("url", ""))
            if owner is None:
                return
        elif carrier != "file_id":
            return
        found.append(
            {
                "carrier": carrier,
                "kind": kind,
                "part": part,
                "path": path,
                **({"provider": owner} if owner is not None else {}),
            }
        )

    def tools(values: Any, path: str, depth: int = 0) -> None:
        if not is_array(values) or depth > 8:
            return
        for index, tool in enumerate(values):
            if not is_object(tool):
                continue
            at = f"{path}[{index}]"
            if tool.get("type") == "code_interpreter":
                container = tool.get("container")
                if is_object(container):
                    for key in ("fileIds", "file_ids"):
                        ids = container.get(key)
                        if is_array(ids):
                            for i, identity in enumerate(ids):
                                if isinstance(identity, str):
                                    add(
                                        {"type": "file_id"},
                                        "file",
                                        "code_interpreter_container",
                                        f"{at}.container.{key}[{i}]",
                                    )
            else:
                config = tool.get("config")
                if is_object(config):
                    tools(config.get("tools"), at + ".config.tools", depth + 1)
                tools(tool.get("tools"), at + ".tools", depth + 1)

    for field in ("instructions", "input"):
        values = request.get(field)
        if is_array(values):
            for index, item in enumerate(values):
                for part, path in _item_sources(item, f"$.{field}[{index}]"):
                    kind = part.get("type", "computer_screenshot")
                    modality = {
                        "input_image": "image",
                        "input_file": "file",
                        "input_audio": "audio",
                        "input_video": "video",
                        "output_media": part.get("modality"),
                        "computer_screenshot": "image",
                    }.get(kind)
                    if modality in {"image", "file", "audio", "video"}:
                        if modality == "file" and (
                            part["source"].get("mediaType") or ""
                        ).lower().startswith("image/"):
                            modality = "image"
                        add(part["source"], modality, kind, path + ".source")

                if item.get("type") in {"additional_tools", "tool_search_output"}:
                    tools(item.get("tools"), f"$.{field}[{index}].tools")
    extension = (request.get("extensions") or Json()).get("openai.responses") or Json()
    prompt = request.get("prompt") or Json()
    for variables, path in [
        (prompt.get("variables"), "$.prompt.variables"),
        (
            (prompt.get("extensions") or Json()).get("openai.responses", Json()).get("variables"),
            "$.prompt.extensions.openai.responses.variables",
        ),
        (
            (extension.get("prompt") or Json()).get("variables"),
            "$.extensions.openai.responses.prompt.variables",
        ),
    ]:
        if is_object(variables):
            for name, value in variables.items():
                if (
                    is_object(value)
                    and value.get("type") in {"input_file", "input_image"}
                    and isinstance(value.get("file_id"), str)
                ):
                    add(
                        {"type": "file_id"},
                        "image" if value["type"] == "input_image" else "file",
                        value["type"],
                        path + "[" + json.dumps(name, ensure_ascii=False) + "]",
                    )
    tools(request.get("tools"), "$.tools")
    tools(extension.get("tools"), "$.extensions.openai.responses.tools")
    return found


def carries_file_references(provider: str, dialect: str, references: list[Json]) -> bool:
    def carries(reference: Json) -> bool:
        if reference.get("provider", provider) != provider:
            return False
        if reference["part"] == "code_interpreter_container":
            return dialect == "openai.responses"
        ordinary = reference["part"] in {"input_image", "input_file"} and reference["kind"] in {
            "image",
            "file",
        }
        if reference["carrier"] == "url" and dialect == "google.generate-content":
            return reference["part"] != "computer_screenshot"
        if reference["carrier"] == "url":
            return (
                dialect == "openai.chat-completions" and ordinary and reference["kind"] == "image"
            )
        if dialect == "openai.responses":
            return ordinary or reference["part"] == "computer_screenshot"
        if dialect == "openai.chat-completions":
            return provider == "openai" and ordinary and reference["kind"] == "file"
        return dialect == "anthropic.messages" and provider == "anthropic" and ordinary

    return all(carries(reference) for reference in references)


def assert_file_reference_carriers(request: Json, provider: str, dialect: str) -> None:
    issues: list[FidelityIssue] = []
    for reference in file_references(request):
        if reference.get("provider", provider) != provider:
            issues.append(
                FidelityIssue(
                    code="provider.file_reference.foreign_owner",
                    path=reference["path"],
                    feature="provider file reference",
                    reason="The target cannot read a file held by another provider.",
                )
            )
        elif not carries_file_references(provider, dialect, [reference]):
            issues.append(
                FidelityIssue(
                    path=reference["path"], feature="unsupported provider file reference carrier"
                )
            )
    if issues:
        raise FidelityError(issues, "request")
