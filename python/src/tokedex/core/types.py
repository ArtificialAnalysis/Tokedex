"""Canonical request/response IR (pydantic v2 frozen models).

All canonical types are **frozen** pydantic models sharing one config: snake_case
attributes in code, camelCase on the wire via a global `to_camel` alias
generator. Wire boundaries dump with `model_dump(by_alias=True, exclude_none=True)`
— `by_alias` gives camelCase, `exclude_none` reproduces the TS conditional-spread
(omit absent optionals). `populate_by_name=True` accepts snake_case in code AND
camelCase from the wire/vectors. `extra="forbid"` keeps the canonical IR closed
(unknown keys are bugs).

Discriminated unions (the serde-tagged-enum analog) tag on `role` (`Message`),
`type` (`ContentPart`, `BinarySource`); `MessageContent`/`ToolChoice`/
`ResponseFormat` are str-or-object smart unions; `FinishReason`/`ReasoningEffort`
are `Literal`s. `BytesSource.data` is the fidelity-sensitive lane: held as
`bytes`, serialised as an array of byte values (`[72, 105]`) and validated back
from that array — base64 happens only at the wire boundary (the provider
translator), never here.
"""

from __future__ import annotations

from typing import Annotated, Any, Literal, cast, get_args

from pydantic import BaseModel, ConfigDict, Field, field_serializer, field_validator
from pydantic.alias_generators import to_camel

from tokedex.core.finish_reason import FINISH_REASONS, FinishReason
from tokedex.core.ir import FidelityDecision, PromptCacheBreakpoint
from tokedex.core.tools import ToolDef

__all__ = [
    "FINISH_REASONS",
    "AssistantMessage",
    "AudioPart",
    "Base64Source",
    "BinarySource",
    "BytesSource",
    "ChatDelta",
    "ChatRequest",
    "ChatResponse",
    "ChatStreamOptions",
    "ContentPart",
    "FilePart",
    "FileIdSource",
    "FinishReason",
    "ImagePart",
    "Message",
    "MessageContent",
    "PromptCacheBreakpoint",
    "ReasoningConfig",
    "ReasoningEffort",
    "ResponseFormat",
    "ResponseFormatJsonSchema",
    "SystemMessage",
    "TextPart",
    "ToolCall",
    "ToolCallDelta",
    "ToolChoice",
    "ToolChoiceTool",
    "ToolDef",
    "ToolMessage",
    "UrlSource",
    "Usage",
    "UserMessage",
    "VideoPart",
]


class _Canonical(BaseModel):
    """Shared config for every canonical IR model."""

    model_config = ConfigDict(
        frozen=True,
        populate_by_name=True,
        alias_generator=to_camel,
        extra="forbid",
        # `ChatRequest.tools` holds `ToolDef` (a frozen dataclass carrying a
        # callable + cached schema) opaquely; codecs read its fields directly.
        arbitrary_types_allowed=True,
    )


# ── scalar vocabularies ─────────────────────────────────────────────────────
ReasoningEffort = Literal["none", "minimal", "low", "medium", "high", "xhigh", "max"]
REASONING_EFFORTS: tuple[ReasoningEffort, ...] = get_args(ReasoningEffort)
__all__.append("REASONING_EFFORTS")


# ── binary sources (tagged on `type`) ───────────────────────────────────────
class UrlSource(_Canonical):
    """Binary content referenced by URL, with an optional media type."""

    type: Literal["url"] = "url"
    url: str
    media_type: str | None = None


class Base64Source(_Canonical):
    """Binary content carried inline as a base64 string with its media type."""

    type: Literal["base64"] = "base64"
    media_type: str
    data: str


class BytesSource(_Canonical):
    """Binary content carried as raw bytes with its media type; on the wire it is an array of byte
    values.
    """

    type: Literal["bytes"] = "bytes"
    media_type: str
    # Canonical IR holds raw bytes; the wire form is an array of byte values
    # (`[72, 105]`) — see VECTORS.md "Bytes". Base64 lives at the wire boundary.
    data: bytes

    @field_validator("data", mode="before")
    @classmethod
    def _coerce_bytes(cls, value: object) -> object:
        # Accept the int-array wire form, plus raw bytes/bytearray from code.
        if isinstance(value, (bytes, bytearray)):
            return bytes(value)
        if isinstance(value, list):
            return bytes(cast("list[int]", value))
        return value

    @field_serializer("data")
    def _dump_bytes(self, value: bytes) -> list[int]:
        return list(value)


class FileIdSource(_Canonical):
    """Binary content referenced by a provider-hosted file id, optionally scoped to one provider."""

    type: Literal["file_id"] = "file_id"
    file_id: str = Field(min_length=1)
    provider: str | None = Field(default=None, min_length=1)
    media_type: str | None = None


BinarySource = Annotated[
    UrlSource | Base64Source | BytesSource | FileIdSource,
    Field(discriminator="type"),
]


# ── content parts (tagged on `type`) ────────────────────────────────────────
class TextPart(_Canonical):
    """A text content part of a message."""

    type: Literal["text"] = "text"
    text: str
    prompt_cache_breakpoint: PromptCacheBreakpoint | None = None


class ImagePart(_Canonical):
    """An image content part of a message, with an optional detail level."""

    type: Literal["image"] = "image"
    source: BinarySource
    detail: Literal["auto", "low", "high", "original"] | None = None
    prompt_cache_breakpoint: PromptCacheBreakpoint | None = None


class AudioPart(_Canonical):
    """An audio content part of a message."""

    type: Literal["audio"] = "audio"
    source: BinarySource


class FilePart(_Canonical):
    """A file content part of a message, such as a document, with an optional file name."""

    type: Literal["file"] = "file"
    source: BinarySource
    filename: str | None = None
    prompt_cache_breakpoint: PromptCacheBreakpoint | None = None


class VideoPart(_Canonical):
    """A video content part of a message, with optional clip metadata."""

    # Google clip controls belong to the individual video part beside its
    # inlineData/fileData source, rather than request-level provider options.
    type: Literal["video"] = "video"
    source: BinarySource
    video_metadata: dict[str, Any] | None = None


ContentPart = Annotated[
    TextPart | ImagePart | AudioPart | FilePart | VideoPart,
    Field(discriminator="type"),
]

MessageContent = str | list[ContentPart]


# ── tool calls ──────────────────────────────────────────────────────────────
class ToolCall(_Canonical):
    """A tool call requested by the model: its id, tool name, raw arguments and, for providers that
    sign tool calls, the signature that must be sent back with it.
    """

    id: str
    name: str
    arguments: Any  # `unknown` analog — raw, provider-parsed call args
    # Opaque, provider-neutral signature that must ride back on this exact tool
    # call when the assistant turn is replayed in history. Google/Gemini thinking
    # models attach a ``thoughtSignature`` to each ``functionCall`` part and 400 if
    # it is not returned on the next turn; core owns the opaque bytes, never their
    # meaning (mirrors ``AssistantMessage.reasoning_signature`` for reasoning
    # blocks). Absent (``None``) for providers that do not sign tool calls.
    signature: str | None = None


# ── messages (tagged on `role`) ─────────────────────────────────────────────
class SystemMessage(_Canonical):
    """A system instruction message in a chat request."""

    role: Literal["system"] = "system"
    content: str
    prompt_cache_breakpoint: PromptCacheBreakpoint | None = None


class UserMessage(_Canonical):
    """A user turn in a chat request, as a string or a list of content parts."""

    role: Literal["user"] = "user"
    content: MessageContent


class AssistantMessage(_Canonical):
    """A model turn in a chat request or response: content, any tool calls, and reasoning with its
    signature for replay.
    """

    role: Literal["assistant"] = "assistant"
    content: MessageContent
    tool_calls: list[ToolCall] | None = None
    reasoning: str | None = None
    reasoning_signature: str | None = None
    # Authoritative ordered replay state when an SDK projection produced this
    # turn; the fields above are then convenience views. Hand-authored history
    # omits it. Carried verbatim: Python does not model the item IR it holds.
    replay: dict[str, Any] | None = None
    refusal: str | None = None


class ToolMessage(_Canonical):
    """The result of a tool call, sent back to the model in the turn that follows the assistant's
    call.
    """

    role: Literal["tool"] = "tool"
    tool_call_id: str
    # Widened from `str` to `MessageContent` (a pure widening): a bare string
    # tool result serializes byte-identically, while the array form carries
    # multimodal tool output (text + image parts).
    content: MessageContent
    is_error: bool | None = None
    prompt_cache_breakpoint: PromptCacheBreakpoint | None = None


Message = Annotated[
    SystemMessage | UserMessage | AssistantMessage | ToolMessage,
    Field(discriminator="role"),
]


# ── tool choice / reasoning / response format ───────────────────────────────
class ToolChoiceTool(_Canonical):
    """A tool choice that forces the model to call the named tool."""

    type: Literal["tool"] = "tool"
    name: str


ToolChoice = Literal["auto", "none", "required"] | ToolChoiceTool


class ReasoningConfig(_Canonical):
    """Reasoning settings for a request: effort level, token budget, summary and display options,
    and provider extensions.
    """

    effort: ReasoningEffort | None = None
    budget_tokens: int | None = None
    mode: str | None = None
    summary: Literal["auto", "concise", "detailed"] | None = None
    context: Literal["auto", "current_turn", "all_turns"] | None = None
    display: Literal["summarized", "omitted"] | None = None
    include_thoughts: bool | None = None
    extensions: dict[str, dict[str, Any]] | None = None


class ResponseFormatJsonSchema(_Canonical):
    """A response format asking for JSON that matches `json_schema`, with an optional name,
    description and strict flag.
    """

    json_schema: Any
    name: str | None = None
    description: str | None = None
    # Structured helpers set this explicitly; direct callers retain all four states.
    strict: bool | None = None


ResponseFormat = Literal["text", "json"] | ResponseFormatJsonSchema


class ChatStreamOptions(_Canonical):
    """Streaming options for a chat request; `include_usage` asks for token usage in the stream."""

    include_usage: bool | None = None


# ── request ─────────────────────────────────────────────────────────────────
# Some providers distinguish JSON 17 from 17.0 for seeds and counts.
# Prefer the integer representation whenever the value is exactly integral.
_ChatNumber = Annotated[int | float, Field(union_mode="left_to_right")]


class ChatRequest(_Canonical):
    """The canonical chat request: model, messages, tools, sampling and reasoning settings, and
    provider-specific option lanes.
    """

    model: str
    messages: list[Message]
    tools: list[ToolDef] | None = None
    tool_choice: ToolChoice | None = None
    temperature: float | None = None
    top_p: float | None = None
    max_output_tokens: _ChatNumber | None = None
    stream: bool | None = None
    stream_options: ChatStreamOptions | None = None
    stop_sequences: list[str] | None = None
    reasoning: ReasoningConfig | None = None
    response_format: ResponseFormat | None = None
    # Portable generation knobs lifted out of the provider-params lane; core
    # owns the value, each codec/translator owns the per-provider placement.
    seed: _ChatNumber | None = None
    logprobs: bool | None = None
    top_logprobs: _ChatNumber | None = None
    parallel_tool_calls: bool | None = None
    # Open lanes (provider-specific bags) — opaque to core.
    provider_options: dict[str, dict[str, Any]] | None = None
    extra: dict[str, dict[str, Any]] | None = None
    tags: list[str] | None = None


# ── usage / response ────────────────────────────────────────────────────────
class Usage(_Canonical):
    """Token counts for a call: input, output and total, with optional reasoning, cache, image and
    audio breakdowns.
    """

    input_tokens: int
    output_tokens: int
    total_tokens: int
    reasoning_output_tokens: int | None = None
    cached_input_tokens: int | None = None
    cache_creation_input_tokens: int | None = None
    image_input_tokens: int | None = None
    audio_input_tokens: int | None = None


class ChatResponse(_Canonical):
    """The canonical chat response: text, tool calls, reasoning, finish reason, usage, and the raw
    provider payload.
    """

    id: str
    provider: str
    model: str
    text: str
    # A complete, validated appendable assistant turn, or None when this response
    # or stream ended before such a turn could be assembled.
    assistant: AssistantMessage | None = None
    reasoning: str | None = None
    reasoning_signature: str | None = None
    refusal: str | None = None
    tool_calls: list[ToolCall]
    finish_reason: FinishReason
    usage: Usage
    raw: Any | None = None
    # OpenAI-shaped per-choice response logprobs, carried through the IR VERBATIM
    # as a PASSTHROUGH — NOT a normalized cross-provider model (mirror of the
    # request-side `logprobs`/`top_logprobs` philosophy: core owns the value,
    # never the shape). Only OpenAI-family Chat Completions upstreams populate it
    # (`{"content": [...], "refusal": ...}`, each entry
    # `{token, logprob, bytes, top_logprobs}`); the nested per-token detail is
    # intentionally opaque. Anthropic/Google decoders leave it absent → the
    # OpenAI egress then emits the wire's `logprobs: null` default. Passthrough
    # only: core never synthesizes or normalizes it.
    logprobs: dict[str, Any] | None = None
    # Outbound provider-metadata lane (mirror of `provider_options`): non-
    # canonical RESPONSE extras keyed by namespace; populated by the decoder.
    provider_metadata: dict[str, dict[str, Any]] | None = None
    fidelity: FidelityDecision | None = None


# ── streaming deltas ────────────────────────────────────────────────────────
class ToolCallDelta(_Canonical):
    """A streamed fragment of a tool call, identified by `index`: its id and name when first seen
    and a chunk of the argument text.
    """

    index: int
    id: str | None = None
    name: str | None = None
    arguments_chunk: str | None = None
    # Opaque tool-call signature (see ``ToolCall.signature``). Providers that
    # stream a complete tool call in one frame (Google) carry it on the identity
    # delta.
    signature: str | None = None


class ChatDelta(_Canonical):
    """One streamed chunk of a chat response: text, reasoning, refusal or tool-call fragments, and
    the finish reason and usage when they arrive.
    """

    text: str | None = None
    reasoning: str | None = None
    reasoning_signature: str | None = None
    refusal: str | None = None
    tool_call_delta: ToolCallDelta | None = None
    finish_reason: FinishReason | None = None
    usage: Usage | None = None
    # The completed assistant turn, present only on a validated completed stream
    # terminal.
    assistant: AssistantMessage | None = None
    # Streaming half of `ChatResponse.logprobs` — the per-chunk OpenAI logprobs
    # fragment (`choices[0].logprobs`, a sibling of `delta` on the wire). Provider
    # stream extractors emit one when an upstream chunk carries a logprobs object;
    # the OpenAI egress re-emits it verbatim at the choice level. Passthrough only.
    logprobs: dict[str, Any] | None = None
    provider_metadata: dict[str, dict[str, Any]] | None = None
    fidelity: FidelityDecision | None = None
