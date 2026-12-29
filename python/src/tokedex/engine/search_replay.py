"""Keep native Messages search results private while callers echo public search IDs."""

from __future__ import annotations

import base64
import json
import secrets
from collections.abc import Callable, Iterable
from typing import Any, NoReturn

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from tokedex.catalogue import deployment_operation
from tokedex.core._internal.json import array_value, is_array
from tokedex.engine.errors import GatewayError

Json = dict[str, Any]
_PREFIX = "srvtoolu_tokedex_v1_"
# Embedded routers have process-local custody. The authenticated scope also
# separates tenants, continuation owners and individual serving deployments.
_KEY = AESGCM(AESGCM.generate_key(bit_length=256))


def _binding(scope: tuple[str, str], deployment: str, tools: Any, item: Json) -> bytes:
    return json.dumps(
        [scope, deployment, tools, item["status"], item["action"]], sort_keys=True
    ).encode()


def search_ids(scope: tuple[str, str], deployment: str, tools: Any) -> Callable[[Json, Json], str]:
    """Issue one ID per paired native result, stable through all streaming events."""
    ids: dict[str, str] = {}

    def seal(item: Json, pair: Json) -> str:
        native = item["id"]
        if native not in ids:
            iv = secrets.token_bytes(12)
            payload = json.dumps(pair, separators=(",", ":")).encode()
            sealed = _KEY.encrypt(iv, payload, _binding(scope, deployment, tools, item))
            ids[native] = _PREFIX + base64.urlsafe_b64encode(iv + sealed).rstrip(b"=").decode()
        return ids[native]

    return seal


def _refuse() -> NoReturn:
    raise GatewayError(
        "UnsupportedRequest",
        "Signed web search history requires the original deployment, owner and same tools.",
    )


def _signed(items: list[Json]) -> bool:
    signed = {
        item["assistantMessageId"]
        for item in items
        if item["type"] == "reasoning"
        and "assistantMessageId" in item
        and any(
            state["type"]
            in ("anthropic.thinking", "minimax.thinking", "anthropic.redacted_thinking")
            for state in array_value(item.get("providerState"))
        )
    }
    return any(
        item["type"] == "web_search_call" and item.get("assistantMessageId") in signed
        for item in items
    )


def raw_signed_search(request: Json | None) -> bool:
    if request is None or not is_array(request.get("input")):
        return False
    items = array_value(request["input"])
    return any(
        item["type"] == "web_search_call"
        and not item.get("id", "").startswith(_PREFIX)
        and "anthropic.messages" in item.get("extensions", {})
        for item in items
    ) and _signed(items)


def check_search_origin(groups: Iterable[Json], deployments: dict[str, Json]) -> None:
    """Check all permitted issuers, even when only one currently has a credential."""
    issuers: set[str] = set()
    for group in groups:
        for member in group["deploymentIds"]:
            operation = deployment_operation(deployments[member])
            if operation["providerDialectId"] != "anthropic.messages":
                continue
            if any(
                rule["degradationId"]
                in {"translate-hosted-web-search", "translate-hosted-web-search-explicit"}
                and rule["clientDialectId"] == group["clientDialectId"]
                for rule in operation["fidelityAdmission"]["degradationDecisions"]
            ):
                issuers.add(member)
                if len(issuers) > 1:
                    _refuse()


def restore_searches(
    request: Json,
    deployment: str,
    scope: tuple[str, str] | None,
    *,
    translated_messages: bool,
    native_messages: bool,
) -> bool:
    """Restore signed turns only. Unsigned history uses the visible projection."""
    items = array_value(request.get("input"))
    if not any(item["type"] == "web_search_call" for item in items) or not _signed(items):
        return False
    tools = request.get("tools")
    if (
        not translated_messages
        or scope is None
        or not any(
            item["type"] in ("web_search", "web_search_preview") for item in array_value(tools)
        )
    ):
        _refuse()
    seen: set[str] = set()
    restored: list[Json] = []
    for item in items:
        if item["type"] != "web_search_call":
            # A public URL citation no longer has the native citation handle.
            # Preserve the assistant text without adding URLs to the signed prefix.
            if item.get("role") == "assistant" and is_array(item.get("content")):
                for part in item["content"]:
                    if part["type"] == "output_text":
                        part["annotations"] = [
                            a for a in part["annotations"] if a["type"] != "url_citation"
                        ]
            restored.append(item)
            continue
        identity = item.get("id")
        if not identity or identity in seen:
            _refuse()
        seen.add(identity)
        echoed: Json = item.get("extensions", {}).get("anthropic.messages", {})
        if identity.startswith(_PREFIX):
            try:
                token = identity[len(_PREFIX) :]
                payload = base64.b64decode(
                    token + "=" * (-len(token) % 4), altchars=b"-_", validate=True
                )
                if base64.urlsafe_b64encode(payload).rstrip(b"=").decode() != token:
                    _refuse()
                pair: Json = json.loads(
                    _KEY.decrypt(
                        payload[:12], payload[12:], _binding(scope, deployment, tools, item)
                    )
                )
            except (ValueError, InvalidTag, KeyError):
                _refuse()
            # The sealed pair predates any breakpoint the caller placed on it.
            for name, block in echoed.items():
                if block.get("cache_control") is not None:
                    pair[name]["cache_control"] = block["cache_control"]
        else:
            # Only an unambiguous native Messages request may already have
            # the original encrypted result. A projected result lacks it.
            pair = echoed
            if not native_messages or not pair:
                _refuse()
            results = pair["result"]["content"]
            if is_array(results) and any(not row.get("encrypted_content") for row in results):
                _refuse()
        for block in (pair["call"], pair["result"]):
            restored.append(
                {
                    "type": "opaque",
                    "dialect": "anthropic.messages",
                    "nativeType": block["type"],
                    "assistantMessageId": item["assistantMessageId"],
                    "data": block,
                }
            )
    request["input"] = restored
    return True
