"""Drive shared native codecs in gateway framing roundtrip tests."""

from typing import Any

from tokedex.catalogue import load_provider_facts
from tokedex.codecs.canonical import (
    CHAT,
    MESSAGES,
    ChatStreamProjector,
    NativeStream,
    chat_request,
    decode_response,
    encode_request,
    to_chat,
)
from tokedex.codecs.chat_scope import scope_chat_request
from tokedex.core.types import ChatDelta, ChatRequest, ChatResponse


def encode_provider_request(request: ChatRequest, dialect: str = CHAT) -> dict[str, Any]:
    provider = "anthropic" if dialect == MESSAGES else "openai"
    canonical, _ = scope_chat_request(chat_request(request), dialect, provider, "best_effort")
    return encode_request(
        canonical,
        {
            "providerId": provider,
            "upstreamModelId": request.model,
            "operation": {"providerDialectId": dialect},
            "limits": {"maxOutputTokens": 4096},
        },
        load_provider_facts(),
        prompt_cache_placement="caller",
    )


def decode_provider_response(raw: dict[str, Any]) -> ChatResponse:
    return to_chat(decode_response(raw, CHAT, "openai", "fixture-upstream"))


def encode_messages_request(request: ChatRequest) -> dict[str, Any]:
    return encode_provider_request(request, MESSAGES)


def project_chat_packet(packet: dict[str, Any]) -> list[ChatDelta]:
    decoder = NativeStream(CHAT, "openai", "fixture-upstream")
    projector = ChatStreamProjector()
    return [delta for event in decoder.feed(packet) for delta in projector.project(event)]
