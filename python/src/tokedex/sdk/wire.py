"""Typed request and response values for the gateway-compatible SDK resources.

Wire names deliberately match the corresponding HTTP API. Application-owned JSON
schemas, arguments, and metadata retain their original keys.
"""

from __future__ import annotations

from typing import Any, Generic, Literal, TypeAlias, TypeVar

from pydantic import BaseModel, Field, PrivateAttr

from tokedex.codecs import _native_wire_models as result_types
from tokedex.sdk import _native_request_types as request_types
from tokedex.sdk._native_request_types import (
    ChatCompletionsOptions as ChatCompletionsOptions,
)
from tokedex.sdk._native_request_types import (
    MessagesOptions as MessagesOptions,
)
from tokedex.sdk._native_request_types import (
    ResponsesOptions as ResponsesOptions,
)

JsonObject: TypeAlias = dict[str, Any]
GeminiContent = request_types.InputGeminiContent
GeminiRequest = request_types.InputGeminiRequest
GeminiResponse = result_types.GeminiResponse
GeminiTextPart = result_types.GeminiTextPart
ResponseInputText = request_types.InputResponseInputText
ResponseInputImage = request_types.InputResponseInputImage
ResponseInputFile = request_types.InputResponseInputFile
ResponseInputMessage = request_types.InputResponseMessage
ResponseFunctionTool = request_types.InputFunctionTool
ResponseReasoning = request_types.InputReasoning
MessageText = request_types.InputMessageTextBlock
MessageParam: TypeAlias = request_types.InputConversationMessage | request_types.InputSystemMessage
MessageTool: TypeAlias = (
    request_types.InputMessageRequestToolsItemVariant0
    | request_types.InputMessageRequestToolsItemVariant1
)
MessageMcpServer = request_types.InputMessageRequestMcpServersItem
MessageFallback = request_types.InputMessageFallback
MessageOutputConfig = request_types.InputMessageRequestOutputConfig
MessageThinking: TypeAlias = request_types.MessageRequestThinking
MessageFallbackCredit: TypeAlias = request_types.MessageRequestFallbackCreditToken
ChatMessageParam: TypeAlias = request_types.InputChatMessage

ChatChoice = result_types.ChatChoice
ChatChunkChoice = result_types.ChatChunkChoice
ChatCompletion = result_types.ChatCompletion
ChatCompletionChunk = result_types.ChatCompletionChunk
ChatCompletionMessage = result_types.ChatCompletionMessage
ChatDelta = result_types.ChatDelta
ChatUsage = result_types.ChatUsage
FallbackBlock = result_types.FallbackBlock
Message = result_types.Message
MessageDelta = result_types.MessageDelta
MessageStreamEvent = result_types.MessageStreamEvent
MessageTokenCount = result_types.MessageTokenCount
MessageUsage = result_types.MessageUsage
RedactedThinkingBlock = result_types.RedactedThinkingBlock
Response = result_types.Response
ResponseFunctionCall = result_types.ResponseFunctionCall
ResponseOutputMessage = result_types.ResponseOutputMessage
ResponseOutputText = result_types.ResponseOutputText
ResponseStreamEvent = result_types.ResponseStreamEvent
ResponseUsage = result_types.ResponseUsage
TextBlock = result_types.TextBlock
ThinkingBlock = result_types.ThinkingBlock
ToolUseBlock = result_types.ToolUseBlock
WireModel = result_types.WireModel
MessageContent = result_types.WireMessageOutputBlock
ChatCustomToolCall = result_types.ChatCustomToolCall
CustomCall = result_types.CustomCall
ChatToolCall = result_types.WireWireToolCall
FunctionCall = result_types.WireWireToolCallFunction

T = TypeVar("T", bound=BaseModel)


class BatchCapability(WireModel):
    """Reviewed Batch eligibility for one native operation."""

    operation: str
    status: Literal["supported", "unsupported", "unverified"]
    available: bool
    unavailable_reason: str | None = Field(default=None, alias="unavailableReason")


class ModelInfo(WireModel):
    """One served model and its client dialect, capability and context-window metadata."""

    id: str
    object: str = "model"
    client_dialect_id: str
    native_batch: list[BatchCapability] = Field(default_factory=list[BatchCapability])
    context_window: int | None = None
    max_input_tokens: int | None = None
    owned_by: str | None = None
    created: int | None = None
    trust: Literal["unreviewed"] | None = None
    provider_ids: list[str] | None = None
    """The providers this router can route the model to on this API now: the values the
    ``providers`` keyword can name and be served. Absent for a custom model."""


class ModelProvider(WireModel):
    """One provider behind a model, with the catalogue facts it is listed by."""

    id: str
    client_dialect_ids: list[str]
    upstream_model_id: str
    context_window: int | None = None
    max_output_tokens: int | None = None
    reasoning_efforts: list[str] = Field(default_factory=list[str])
    native_batch: bool = False
    price: dict[str, Any] | None = None


class ModelRouting(WireModel):
    """How a model picks among its providers."""

    strategy: str
    set_by: Literal["catalogue", "operator"]
    order: list[str] | None = None


class ModelDetail(ModelInfo):
    """One model's row with the providers behind it, as ``GET /v1/models/{id}`` returns it."""

    routing: ModelRouting | None = None
    providers: list[ModelProvider] | None = None


class ModelProfile(WireModel):
    """Client metadata for a reviewed model on one client dialect."""

    slug: str
    display_name: str
    description: str
    supported_in_api: bool
    visibility: str
    client_dialect_id: str
    available: bool
    native_batch: list[BatchCapability]
    context_window: int | None = None
    max_context_window: int | None = None
    auto_compact_token_limit: int | None = None


class ModelDiscovery(WireModel):
    """The complete gateway discovery envelope for this credential."""

    object: Literal["list"]
    data: list[ModelInfo]
    models: list[ModelProfile]


class Budget(WireModel):
    """An applicable budget, including monetary amounts when disclosed."""

    scope: str
    model: str | None = None
    window: str
    applies_via: str
    resets_at: str | None
    exhausted: bool
    limit_usd: str | None = None
    spent_usd: str | None = None
    remaining_usd: str | None = None


class RateLimit(WireModel):
    """The current request allowance for one rate-limit scope."""

    scope: str
    requests_per_minute: int
    remaining: int
    reset_ms: int


class Limits(WireModel):
    """The gateway's live limits view for the calling inference key."""

    object: Literal["limits"]
    key_id: str
    budgets: list[Budget]
    rate_limits: list[RateLimit]


class ParsedResponse(Response, Generic[T]):
    """A native Responses result with its completed structured output validated locally."""

    _parsed: T | None = PrivateAttr(default=None)

    @property
    def output_parsed(self) -> T | None:
        """The validated final answer, or None for a refusal or an unfinished response."""
        return self._parsed

    @classmethod
    def from_response(cls, response: Response, text_format: type[T]) -> ParsedResponse[T]:
        """Preserve the validated native fields, including extensions and explicit nulls."""
        parsed = cls.model_construct(_fields_set=response.model_fields_set, **dict(response))
        if response.status == "completed":
            parts = [
                part
                for item in response.output
                if isinstance(item, ResponseOutputMessage)
                and item.status == "completed"
                and item.phase != "commentary"
                for part in item.content
            ]
            texts = [part.text for part in parts if part.type == "output_text"]
            if texts and not any(part.type == "refusal" for part in parts):
                parsed._parsed = text_format.model_validate_json("".join(texts), strict=True)
        return parsed
