"""Generated native resource signatures and forwarding. Do not edit by hand."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from typing import Any, Literal, TypeVar, cast, overload

from pydantic import BaseModel
from typing_extensions import Unpack

from tokedex.codecs import gemini
from tokedex.codecs.canonical import CHAT, GOOGLE, MESSAGES, RESPONSES
from tokedex.codecs.public import (
    ChatCompletionsProjector,
    MessagesProjector,
    chat_completions_request,
    chat_completions_response,
    messages_request,
    messages_response,
    responses_egress,
    responses_projector,
    responses_request,
    responses_response,
)
from tokedex.core.ir import FidelityPolicy, InvocationSecretRegistry
from tokedex.core.provider import CancelToken
from tokedex.engine.admission import FidelityAdmission
from tokedex.engine.provider_pin import Served
from tokedex.engine.runtime import CompiledEngine
from tokedex.sdk import _native_request_types as request_types
from tokedex.sdk._native_request_types import GeminiOptions
from tokedex.sdk._native_resource import (
    NativeHost,
    NativeResource,
    served_gemini_invocation,
)
from tokedex.sdk._not_given import NOT_GIVEN, NotGiven, provided
from tokedex.sdk._streams import AsyncOwner, AsyncStream
from tokedex.sdk._sync import SyncRuntime, SyncStream
from tokedex.sdk.wire import (
    ChatCompletion,
    ChatCompletionChunk,
    ChatCompletionsOptions,
    GeminiResponse,
    JsonObject,
    Message,
    MessagesOptions,
    MessageStreamEvent,
    MessageTokenCount,
    ParsedResponse,
    Response,
    ResponsesOptions,
    ResponseStreamEvent,
)

T = TypeVar("T", bound=BaseModel)


class AsyncResponsesResource(NativeResource[Response, ResponseStreamEvent]):
    """The native Responses API, using its installed public dialect only."""

    def __init__(self, engine: NativeHost, owner: AsyncOwner) -> None:
        super().__init__(
            engine,
            owner,
            RESPONSES,
            lambda body, _headers, secrets: responses_request(body, secrets),
            responses_response,
            Response,
            ResponseStreamEvent,
            responses_projector,
            egress=responses_egress,
        )

    @overload
    async def create(
        self,
        *,
        model: str,
        input: request_types.ResponseRequestInput | NotGiven = NOT_GIVEN,
        stream: Literal[False] = False,
        **options: Unpack[ResponsesOptions],
    ) -> Response: ...

    @overload
    async def create(
        self,
        *,
        model: str,
        input: request_types.ResponseRequestInput | NotGiven = NOT_GIVEN,
        stream: Literal[True],
        **options: Unpack[ResponsesOptions],
    ) -> AsyncStream[ResponseStreamEvent]: ...

    @overload
    async def create(
        self,
        *,
        model: str,
        input: request_types.ResponseRequestInput | NotGiven = NOT_GIVEN,
        stream: bool,
        **options: Unpack[ResponsesOptions],
    ) -> Response | AsyncStream[ResponseStreamEvent]: ...

    async def create(
        self,
        *,
        model: str,
        input: request_types.ResponseRequestInput | NotGiven = NOT_GIVEN,
        stream: bool | NotGiven = NOT_GIVEN,
        cancel: CancelToken | None | NotGiven = NOT_GIVEN,
        timeout_ms: int | None | NotGiven = NOT_GIVEN,
        fidelity: FidelityPolicy | None | NotGiven = NOT_GIVEN,
        on_fidelity_decision: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        admit_fidelity: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        providers: Sequence[str] | None | NotGiven = NOT_GIVEN,
        provider_order: Sequence[str] | None | NotGiven = NOT_GIVEN,
        on_served: Callable[[Served], Any] | None | NotGiven = NOT_GIVEN,
        on_response_projection_report: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        task_type: request_types.ResponseRequestTaskType | NotGiven = NOT_GIVEN,
        instructions: request_types.ResponseRequestInstructions | NotGiven = NOT_GIVEN,
        stream_options: request_types.ResponseRequestStreamOptions | NotGiven = NOT_GIVEN,
        store: request_types.ResponseRequestStore | NotGiven = NOT_GIVEN,
        previous_response_id: request_types.ResponseRequestPreviousResponseId
        | NotGiven = NOT_GIVEN,
        conversation: request_types.ResponseRequestConversation | NotGiven = NOT_GIVEN,
        background: request_types.ResponseRequestBackground | NotGiven = NOT_GIVEN,
        tools: request_types.ResponseRequestTools | NotGiven = NOT_GIVEN,
        tool_choice: request_types.ResponseRequestToolChoice | NotGiven = NOT_GIVEN,
        parallel_tool_calls: request_types.ResponseRequestParallelToolCalls | NotGiven = NOT_GIVEN,
        max_tool_calls: request_types.ResponseRequestMaxToolCalls | NotGiven = NOT_GIVEN,
        temperature: request_types.ResponseRequestTemperature | NotGiven = NOT_GIVEN,
        top_p: request_types.ResponseRequestTopP | NotGiven = NOT_GIVEN,
        max_output_tokens: request_types.ResponseRequestMaxOutputTokens | NotGiven = NOT_GIVEN,
        reasoning: request_types.ResponseRequestReasoning | NotGiven = NOT_GIVEN,
        text: request_types.ResponseRequestText | NotGiven = NOT_GIVEN,
        include: request_types.ResponseRequestInclude | NotGiven = NOT_GIVEN,
        top_logprobs: request_types.ResponseRequestTopLogprobs | NotGiven = NOT_GIVEN,
        metadata: request_types.ResponseRequestMetadata | NotGiven = NOT_GIVEN,
        service_tier: request_types.ResponseRequestServiceTier | NotGiven = NOT_GIVEN,
        context_management: request_types.ResponseRequestContextManagement | NotGiven = NOT_GIVEN,
        modalities: request_types.ResponseRequestModalities | NotGiven = NOT_GIVEN,
        audio: request_types.ResponseRequestAudio | NotGiven = NOT_GIVEN,
        seed: request_types.ResponseRequestSeed | NotGiven = NOT_GIVEN,
        truncation: request_types.ResponseRequestTruncation | NotGiven = NOT_GIVEN,
        prompt_cache_key: request_types.ResponseRequestPromptCacheKey | NotGiven = NOT_GIVEN,
        prompt_cache_retention: request_types.ResponseRequestPromptCacheRetention
        | NotGiven = NOT_GIVEN,
        prompt_cache_options: request_types.ResponseRequestPromptCacheOptions
        | NotGiven = NOT_GIVEN,
        user: request_types.ResponseRequestUser | NotGiven = NOT_GIVEN,
        safety_identifier: request_types.ResponseRequestSafetyIdentifier | NotGiven = NOT_GIVEN,
        prompt: request_types.ResponseRequestPrompt | NotGiven = NOT_GIVEN,
        moderation: request_types.ResponseRequestModeration | NotGiven = NOT_GIVEN,
        extra_headers: Mapping[str, str] | None | NotGiven = NOT_GIVEN,
        extra_body: JsonObject | NotGiven = NOT_GIVEN,
    ) -> Response | AsyncStream[ResponseStreamEvent]:
        """Create a native result, or return an owned stream when ``stream=True``."""
        options = provided(
            cancel=cancel,
            timeout_ms=timeout_ms,
            fidelity=fidelity,
            on_fidelity_decision=on_fidelity_decision,
            admit_fidelity=admit_fidelity,
            providers=providers,
            provider_order=provider_order,
            on_served=on_served,
            on_response_projection_report=on_response_projection_report,
            task_type=task_type,
            instructions=instructions,
            stream_options=stream_options,
            store=store,
            previous_response_id=previous_response_id,
            conversation=conversation,
            background=background,
            tools=tools,
            tool_choice=tool_choice,
            parallel_tool_calls=parallel_tool_calls,
            max_tool_calls=max_tool_calls,
            temperature=temperature,
            top_p=top_p,
            max_output_tokens=max_output_tokens,
            reasoning=reasoning,
            text=text,
            include=include,
            top_logprobs=top_logprobs,
            metadata=metadata,
            service_tier=service_tier,
            context_management=context_management,
            modalities=modalities,
            audio=audio,
            seed=seed,
            truncation=truncation,
            prompt_cache_key=prompt_cache_key,
            prompt_cache_retention=prompt_cache_retention,
            prompt_cache_options=prompt_cache_options,
            user=user,
            safety_identifier=safety_identifier,
            prompt=prompt,
            moderation=moderation,
            extra_headers=extra_headers,
            extra_body=extra_body,
        )
        body = {"model": model, **provided(input=input), **options}
        body.update(provided(stream=stream))
        if stream is True:
            return self._stream(body)
        return await self._create(body)

    def stream(
        self,
        *,
        model: str,
        input: request_types.ResponseRequestInput | NotGiven = NOT_GIVEN,
        cancel: CancelToken | None | NotGiven = NOT_GIVEN,
        timeout_ms: int | None | NotGiven = NOT_GIVEN,
        fidelity: FidelityPolicy | None | NotGiven = NOT_GIVEN,
        on_fidelity_decision: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        admit_fidelity: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        providers: Sequence[str] | None | NotGiven = NOT_GIVEN,
        provider_order: Sequence[str] | None | NotGiven = NOT_GIVEN,
        on_served: Callable[[Served], Any] | None | NotGiven = NOT_GIVEN,
        on_response_projection_report: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        task_type: request_types.ResponseRequestTaskType | NotGiven = NOT_GIVEN,
        instructions: request_types.ResponseRequestInstructions | NotGiven = NOT_GIVEN,
        stream_options: request_types.ResponseRequestStreamOptions | NotGiven = NOT_GIVEN,
        store: request_types.ResponseRequestStore | NotGiven = NOT_GIVEN,
        previous_response_id: request_types.ResponseRequestPreviousResponseId
        | NotGiven = NOT_GIVEN,
        conversation: request_types.ResponseRequestConversation | NotGiven = NOT_GIVEN,
        background: request_types.ResponseRequestBackground | NotGiven = NOT_GIVEN,
        tools: request_types.ResponseRequestTools | NotGiven = NOT_GIVEN,
        tool_choice: request_types.ResponseRequestToolChoice | NotGiven = NOT_GIVEN,
        parallel_tool_calls: request_types.ResponseRequestParallelToolCalls | NotGiven = NOT_GIVEN,
        max_tool_calls: request_types.ResponseRequestMaxToolCalls | NotGiven = NOT_GIVEN,
        temperature: request_types.ResponseRequestTemperature | NotGiven = NOT_GIVEN,
        top_p: request_types.ResponseRequestTopP | NotGiven = NOT_GIVEN,
        max_output_tokens: request_types.ResponseRequestMaxOutputTokens | NotGiven = NOT_GIVEN,
        reasoning: request_types.ResponseRequestReasoning | NotGiven = NOT_GIVEN,
        text: request_types.ResponseRequestText | NotGiven = NOT_GIVEN,
        include: request_types.ResponseRequestInclude | NotGiven = NOT_GIVEN,
        top_logprobs: request_types.ResponseRequestTopLogprobs | NotGiven = NOT_GIVEN,
        metadata: request_types.ResponseRequestMetadata | NotGiven = NOT_GIVEN,
        service_tier: request_types.ResponseRequestServiceTier | NotGiven = NOT_GIVEN,
        context_management: request_types.ResponseRequestContextManagement | NotGiven = NOT_GIVEN,
        modalities: request_types.ResponseRequestModalities | NotGiven = NOT_GIVEN,
        audio: request_types.ResponseRequestAudio | NotGiven = NOT_GIVEN,
        seed: request_types.ResponseRequestSeed | NotGiven = NOT_GIVEN,
        truncation: request_types.ResponseRequestTruncation | NotGiven = NOT_GIVEN,
        prompt_cache_key: request_types.ResponseRequestPromptCacheKey | NotGiven = NOT_GIVEN,
        prompt_cache_retention: request_types.ResponseRequestPromptCacheRetention
        | NotGiven = NOT_GIVEN,
        prompt_cache_options: request_types.ResponseRequestPromptCacheOptions
        | NotGiven = NOT_GIVEN,
        user: request_types.ResponseRequestUser | NotGiven = NOT_GIVEN,
        safety_identifier: request_types.ResponseRequestSafetyIdentifier | NotGiven = NOT_GIVEN,
        prompt: request_types.ResponseRequestPrompt | NotGiven = NOT_GIVEN,
        moderation: request_types.ResponseRequestModeration | NotGiven = NOT_GIVEN,
        extra_headers: Mapping[str, str] | None | NotGiven = NOT_GIVEN,
        extra_body: JsonObject | NotGiven = NOT_GIVEN,
    ) -> AsyncStream[ResponseStreamEvent]:
        """Return native events; use ``async with`` to close the stream when stopping early."""
        options = provided(
            cancel=cancel,
            timeout_ms=timeout_ms,
            fidelity=fidelity,
            on_fidelity_decision=on_fidelity_decision,
            admit_fidelity=admit_fidelity,
            providers=providers,
            provider_order=provider_order,
            on_served=on_served,
            on_response_projection_report=on_response_projection_report,
            task_type=task_type,
            instructions=instructions,
            stream_options=stream_options,
            store=store,
            previous_response_id=previous_response_id,
            conversation=conversation,
            background=background,
            tools=tools,
            tool_choice=tool_choice,
            parallel_tool_calls=parallel_tool_calls,
            max_tool_calls=max_tool_calls,
            temperature=temperature,
            top_p=top_p,
            max_output_tokens=max_output_tokens,
            reasoning=reasoning,
            text=text,
            include=include,
            top_logprobs=top_logprobs,
            metadata=metadata,
            service_tier=service_tier,
            context_management=context_management,
            modalities=modalities,
            audio=audio,
            seed=seed,
            truncation=truncation,
            prompt_cache_key=prompt_cache_key,
            prompt_cache_retention=prompt_cache_retention,
            prompt_cache_options=prompt_cache_options,
            user=user,
            safety_identifier=safety_identifier,
            prompt=prompt,
            moderation=moderation,
            extra_headers=extra_headers,
            extra_body=extra_body,
        )
        body = {"model": model, **provided(input=input), **options}
        return self._stream(body)

    async def parse(
        self,
        *,
        model: str,
        input: request_types.ResponseRequestInput | NotGiven = NOT_GIVEN,
        text_format: type[T],
        cancel: CancelToken | None | NotGiven = NOT_GIVEN,
        timeout_ms: int | None | NotGiven = NOT_GIVEN,
        fidelity: FidelityPolicy | None | NotGiven = NOT_GIVEN,
        on_fidelity_decision: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        admit_fidelity: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        providers: Sequence[str] | None | NotGiven = NOT_GIVEN,
        provider_order: Sequence[str] | None | NotGiven = NOT_GIVEN,
        on_served: Callable[[Served], Any] | None | NotGiven = NOT_GIVEN,
        on_response_projection_report: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        task_type: request_types.ResponseRequestTaskType | NotGiven = NOT_GIVEN,
        instructions: request_types.ResponseRequestInstructions | NotGiven = NOT_GIVEN,
        stream_options: request_types.ResponseRequestStreamOptions | NotGiven = NOT_GIVEN,
        store: request_types.ResponseRequestStore | NotGiven = NOT_GIVEN,
        previous_response_id: request_types.ResponseRequestPreviousResponseId
        | NotGiven = NOT_GIVEN,
        conversation: request_types.ResponseRequestConversation | NotGiven = NOT_GIVEN,
        background: request_types.ResponseRequestBackground | NotGiven = NOT_GIVEN,
        tools: request_types.ResponseRequestTools | NotGiven = NOT_GIVEN,
        tool_choice: request_types.ResponseRequestToolChoice | NotGiven = NOT_GIVEN,
        parallel_tool_calls: request_types.ResponseRequestParallelToolCalls | NotGiven = NOT_GIVEN,
        max_tool_calls: request_types.ResponseRequestMaxToolCalls | NotGiven = NOT_GIVEN,
        temperature: request_types.ResponseRequestTemperature | NotGiven = NOT_GIVEN,
        top_p: request_types.ResponseRequestTopP | NotGiven = NOT_GIVEN,
        max_output_tokens: request_types.ResponseRequestMaxOutputTokens | NotGiven = NOT_GIVEN,
        reasoning: request_types.ResponseRequestReasoning | NotGiven = NOT_GIVEN,
        text: request_types.ResponseRequestText | NotGiven = NOT_GIVEN,
        include: request_types.ResponseRequestInclude | NotGiven = NOT_GIVEN,
        top_logprobs: request_types.ResponseRequestTopLogprobs | NotGiven = NOT_GIVEN,
        metadata: request_types.ResponseRequestMetadata | NotGiven = NOT_GIVEN,
        service_tier: request_types.ResponseRequestServiceTier | NotGiven = NOT_GIVEN,
        context_management: request_types.ResponseRequestContextManagement | NotGiven = NOT_GIVEN,
        modalities: request_types.ResponseRequestModalities | NotGiven = NOT_GIVEN,
        audio: request_types.ResponseRequestAudio | NotGiven = NOT_GIVEN,
        seed: request_types.ResponseRequestSeed | NotGiven = NOT_GIVEN,
        truncation: request_types.ResponseRequestTruncation | NotGiven = NOT_GIVEN,
        prompt_cache_key: request_types.ResponseRequestPromptCacheKey | NotGiven = NOT_GIVEN,
        prompt_cache_retention: request_types.ResponseRequestPromptCacheRetention
        | NotGiven = NOT_GIVEN,
        prompt_cache_options: request_types.ResponseRequestPromptCacheOptions
        | NotGiven = NOT_GIVEN,
        user: request_types.ResponseRequestUser | NotGiven = NOT_GIVEN,
        safety_identifier: request_types.ResponseRequestSafetyIdentifier | NotGiven = NOT_GIVEN,
        prompt: request_types.ResponseRequestPrompt | NotGiven = NOT_GIVEN,
        moderation: request_types.ResponseRequestModeration | NotGiven = NOT_GIVEN,
        extra_headers: Mapping[str, str] | None | NotGiven = NOT_GIVEN,
        extra_body: JsonObject | NotGiven = NOT_GIVEN,
    ) -> ParsedResponse[T]:
        """Create a native Responses result and validate its final text with Pydantic."""
        options = provided(
            cancel=cancel,
            timeout_ms=timeout_ms,
            fidelity=fidelity,
            on_fidelity_decision=on_fidelity_decision,
            admit_fidelity=admit_fidelity,
            providers=providers,
            provider_order=provider_order,
            on_served=on_served,
            on_response_projection_report=on_response_projection_report,
            task_type=task_type,
            instructions=instructions,
            stream_options=stream_options,
            store=store,
            previous_response_id=previous_response_id,
            conversation=conversation,
            background=background,
            tools=tools,
            tool_choice=tool_choice,
            parallel_tool_calls=parallel_tool_calls,
            max_tool_calls=max_tool_calls,
            temperature=temperature,
            top_p=top_p,
            max_output_tokens=max_output_tokens,
            reasoning=reasoning,
            text=text,
            include=include,
            top_logprobs=top_logprobs,
            metadata=metadata,
            service_tier=service_tier,
            context_management=context_management,
            modalities=modalities,
            audio=audio,
            seed=seed,
            truncation=truncation,
            prompt_cache_key=prompt_cache_key,
            prompt_cache_retention=prompt_cache_retention,
            prompt_cache_options=prompt_cache_options,
            user=user,
            safety_identifier=safety_identifier,
            prompt=prompt,
            moderation=moderation,
            extra_headers=extra_headers,
            extra_body=extra_body,
        )
        body = {"model": model, **provided(input=input), **options}
        return await self._parse(body, text_format)


class ResponsesResource:
    """Synchronous native Responses calls and context-managed event streams."""

    def __init__(self, runtime: SyncRuntime, resource: AsyncResponsesResource) -> None:
        self._runtime = runtime
        self._resource = resource

    @overload
    def create(
        self,
        *,
        model: str,
        input: request_types.ResponseRequestInput | NotGiven = NOT_GIVEN,
        stream: Literal[False] = False,
        **options: Unpack[ResponsesOptions],
    ) -> Response: ...

    @overload
    def create(
        self,
        *,
        model: str,
        input: request_types.ResponseRequestInput | NotGiven = NOT_GIVEN,
        stream: Literal[True],
        **options: Unpack[ResponsesOptions],
    ) -> SyncStream[ResponseStreamEvent]: ...

    @overload
    def create(
        self,
        *,
        model: str,
        input: request_types.ResponseRequestInput | NotGiven = NOT_GIVEN,
        stream: bool,
        **options: Unpack[ResponsesOptions],
    ) -> Response | SyncStream[ResponseStreamEvent]: ...

    def create(
        self,
        *,
        model: str,
        input: request_types.ResponseRequestInput | NotGiven = NOT_GIVEN,
        stream: bool | NotGiven = NOT_GIVEN,
        cancel: CancelToken | None | NotGiven = NOT_GIVEN,
        timeout_ms: int | None | NotGiven = NOT_GIVEN,
        fidelity: FidelityPolicy | None | NotGiven = NOT_GIVEN,
        on_fidelity_decision: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        admit_fidelity: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        providers: Sequence[str] | None | NotGiven = NOT_GIVEN,
        provider_order: Sequence[str] | None | NotGiven = NOT_GIVEN,
        on_served: Callable[[Served], Any] | None | NotGiven = NOT_GIVEN,
        on_response_projection_report: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        task_type: request_types.ResponseRequestTaskType | NotGiven = NOT_GIVEN,
        instructions: request_types.ResponseRequestInstructions | NotGiven = NOT_GIVEN,
        stream_options: request_types.ResponseRequestStreamOptions | NotGiven = NOT_GIVEN,
        store: request_types.ResponseRequestStore | NotGiven = NOT_GIVEN,
        previous_response_id: request_types.ResponseRequestPreviousResponseId
        | NotGiven = NOT_GIVEN,
        conversation: request_types.ResponseRequestConversation | NotGiven = NOT_GIVEN,
        background: request_types.ResponseRequestBackground | NotGiven = NOT_GIVEN,
        tools: request_types.ResponseRequestTools | NotGiven = NOT_GIVEN,
        tool_choice: request_types.ResponseRequestToolChoice | NotGiven = NOT_GIVEN,
        parallel_tool_calls: request_types.ResponseRequestParallelToolCalls | NotGiven = NOT_GIVEN,
        max_tool_calls: request_types.ResponseRequestMaxToolCalls | NotGiven = NOT_GIVEN,
        temperature: request_types.ResponseRequestTemperature | NotGiven = NOT_GIVEN,
        top_p: request_types.ResponseRequestTopP | NotGiven = NOT_GIVEN,
        max_output_tokens: request_types.ResponseRequestMaxOutputTokens | NotGiven = NOT_GIVEN,
        reasoning: request_types.ResponseRequestReasoning | NotGiven = NOT_GIVEN,
        text: request_types.ResponseRequestText | NotGiven = NOT_GIVEN,
        include: request_types.ResponseRequestInclude | NotGiven = NOT_GIVEN,
        top_logprobs: request_types.ResponseRequestTopLogprobs | NotGiven = NOT_GIVEN,
        metadata: request_types.ResponseRequestMetadata | NotGiven = NOT_GIVEN,
        service_tier: request_types.ResponseRequestServiceTier | NotGiven = NOT_GIVEN,
        context_management: request_types.ResponseRequestContextManagement | NotGiven = NOT_GIVEN,
        modalities: request_types.ResponseRequestModalities | NotGiven = NOT_GIVEN,
        audio: request_types.ResponseRequestAudio | NotGiven = NOT_GIVEN,
        seed: request_types.ResponseRequestSeed | NotGiven = NOT_GIVEN,
        truncation: request_types.ResponseRequestTruncation | NotGiven = NOT_GIVEN,
        prompt_cache_key: request_types.ResponseRequestPromptCacheKey | NotGiven = NOT_GIVEN,
        prompt_cache_retention: request_types.ResponseRequestPromptCacheRetention
        | NotGiven = NOT_GIVEN,
        prompt_cache_options: request_types.ResponseRequestPromptCacheOptions
        | NotGiven = NOT_GIVEN,
        user: request_types.ResponseRequestUser | NotGiven = NOT_GIVEN,
        safety_identifier: request_types.ResponseRequestSafetyIdentifier | NotGiven = NOT_GIVEN,
        prompt: request_types.ResponseRequestPrompt | NotGiven = NOT_GIVEN,
        moderation: request_types.ResponseRequestModeration | NotGiven = NOT_GIVEN,
        extra_headers: Mapping[str, str] | None | NotGiven = NOT_GIVEN,
        extra_body: JsonObject | NotGiven = NOT_GIVEN,
    ) -> Response | SyncStream[ResponseStreamEvent]:
        """Create a native result, or return an owned stream when ``stream=True``."""
        options = cast(
            ResponsesOptions,
            provided(
                cancel=cancel,
                timeout_ms=timeout_ms,
                fidelity=fidelity,
                on_fidelity_decision=on_fidelity_decision,
                admit_fidelity=admit_fidelity,
                providers=providers,
                provider_order=provider_order,
                on_served=on_served,
                on_response_projection_report=on_response_projection_report,
                task_type=task_type,
                instructions=instructions,
                stream_options=stream_options,
                store=store,
                previous_response_id=previous_response_id,
                conversation=conversation,
                background=background,
                tools=tools,
                tool_choice=tool_choice,
                parallel_tool_calls=parallel_tool_calls,
                max_tool_calls=max_tool_calls,
                temperature=temperature,
                top_p=top_p,
                max_output_tokens=max_output_tokens,
                reasoning=reasoning,
                text=text,
                include=include,
                top_logprobs=top_logprobs,
                metadata=metadata,
                service_tier=service_tier,
                context_management=context_management,
                modalities=modalities,
                audio=audio,
                seed=seed,
                truncation=truncation,
                prompt_cache_key=prompt_cache_key,
                prompt_cache_retention=prompt_cache_retention,
                prompt_cache_options=prompt_cache_options,
                user=user,
                safety_identifier=safety_identifier,
                prompt=prompt,
                moderation=moderation,
                extra_headers=extra_headers,
                extra_body=extra_body,
            ),
        )
        if stream is True:
            return self.stream(model=model, input=input, **options)
        if isinstance(stream, NotGiven):
            return self._runtime.run(self._resource.create(model=model, input=input, **options))
        return self._runtime.run(
            self._resource.create(stream=stream, model=model, input=input, **options)
        )

    def stream(
        self,
        *,
        model: str,
        input: request_types.ResponseRequestInput | NotGiven = NOT_GIVEN,
        cancel: CancelToken | None | NotGiven = NOT_GIVEN,
        timeout_ms: int | None | NotGiven = NOT_GIVEN,
        fidelity: FidelityPolicy | None | NotGiven = NOT_GIVEN,
        on_fidelity_decision: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        admit_fidelity: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        providers: Sequence[str] | None | NotGiven = NOT_GIVEN,
        provider_order: Sequence[str] | None | NotGiven = NOT_GIVEN,
        on_served: Callable[[Served], Any] | None | NotGiven = NOT_GIVEN,
        on_response_projection_report: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        task_type: request_types.ResponseRequestTaskType | NotGiven = NOT_GIVEN,
        instructions: request_types.ResponseRequestInstructions | NotGiven = NOT_GIVEN,
        stream_options: request_types.ResponseRequestStreamOptions | NotGiven = NOT_GIVEN,
        store: request_types.ResponseRequestStore | NotGiven = NOT_GIVEN,
        previous_response_id: request_types.ResponseRequestPreviousResponseId
        | NotGiven = NOT_GIVEN,
        conversation: request_types.ResponseRequestConversation | NotGiven = NOT_GIVEN,
        background: request_types.ResponseRequestBackground | NotGiven = NOT_GIVEN,
        tools: request_types.ResponseRequestTools | NotGiven = NOT_GIVEN,
        tool_choice: request_types.ResponseRequestToolChoice | NotGiven = NOT_GIVEN,
        parallel_tool_calls: request_types.ResponseRequestParallelToolCalls | NotGiven = NOT_GIVEN,
        max_tool_calls: request_types.ResponseRequestMaxToolCalls | NotGiven = NOT_GIVEN,
        temperature: request_types.ResponseRequestTemperature | NotGiven = NOT_GIVEN,
        top_p: request_types.ResponseRequestTopP | NotGiven = NOT_GIVEN,
        max_output_tokens: request_types.ResponseRequestMaxOutputTokens | NotGiven = NOT_GIVEN,
        reasoning: request_types.ResponseRequestReasoning | NotGiven = NOT_GIVEN,
        text: request_types.ResponseRequestText | NotGiven = NOT_GIVEN,
        include: request_types.ResponseRequestInclude | NotGiven = NOT_GIVEN,
        top_logprobs: request_types.ResponseRequestTopLogprobs | NotGiven = NOT_GIVEN,
        metadata: request_types.ResponseRequestMetadata | NotGiven = NOT_GIVEN,
        service_tier: request_types.ResponseRequestServiceTier | NotGiven = NOT_GIVEN,
        context_management: request_types.ResponseRequestContextManagement | NotGiven = NOT_GIVEN,
        modalities: request_types.ResponseRequestModalities | NotGiven = NOT_GIVEN,
        audio: request_types.ResponseRequestAudio | NotGiven = NOT_GIVEN,
        seed: request_types.ResponseRequestSeed | NotGiven = NOT_GIVEN,
        truncation: request_types.ResponseRequestTruncation | NotGiven = NOT_GIVEN,
        prompt_cache_key: request_types.ResponseRequestPromptCacheKey | NotGiven = NOT_GIVEN,
        prompt_cache_retention: request_types.ResponseRequestPromptCacheRetention
        | NotGiven = NOT_GIVEN,
        prompt_cache_options: request_types.ResponseRequestPromptCacheOptions
        | NotGiven = NOT_GIVEN,
        user: request_types.ResponseRequestUser | NotGiven = NOT_GIVEN,
        safety_identifier: request_types.ResponseRequestSafetyIdentifier | NotGiven = NOT_GIVEN,
        prompt: request_types.ResponseRequestPrompt | NotGiven = NOT_GIVEN,
        moderation: request_types.ResponseRequestModeration | NotGiven = NOT_GIVEN,
        extra_headers: Mapping[str, str] | None | NotGiven = NOT_GIVEN,
        extra_body: JsonObject | NotGiven = NOT_GIVEN,
    ) -> SyncStream[ResponseStreamEvent]:
        """Return native events; use ``with`` to close the stream when stopping early."""
        options = cast(
            ResponsesOptions,
            provided(
                cancel=cancel,
                timeout_ms=timeout_ms,
                fidelity=fidelity,
                on_fidelity_decision=on_fidelity_decision,
                admit_fidelity=admit_fidelity,
                providers=providers,
                provider_order=provider_order,
                on_served=on_served,
                on_response_projection_report=on_response_projection_report,
                task_type=task_type,
                instructions=instructions,
                stream_options=stream_options,
                store=store,
                previous_response_id=previous_response_id,
                conversation=conversation,
                background=background,
                tools=tools,
                tool_choice=tool_choice,
                parallel_tool_calls=parallel_tool_calls,
                max_tool_calls=max_tool_calls,
                temperature=temperature,
                top_p=top_p,
                max_output_tokens=max_output_tokens,
                reasoning=reasoning,
                text=text,
                include=include,
                top_logprobs=top_logprobs,
                metadata=metadata,
                service_tier=service_tier,
                context_management=context_management,
                modalities=modalities,
                audio=audio,
                seed=seed,
                truncation=truncation,
                prompt_cache_key=prompt_cache_key,
                prompt_cache_retention=prompt_cache_retention,
                prompt_cache_options=prompt_cache_options,
                user=user,
                safety_identifier=safety_identifier,
                prompt=prompt,
                moderation=moderation,
                extra_headers=extra_headers,
                extra_body=extra_body,
            ),
        )
        return self._runtime.open_stream(
            lambda: self._resource.stream(model=model, input=input, **options)
        )

    def parse(
        self,
        *,
        model: str,
        input: request_types.ResponseRequestInput | NotGiven = NOT_GIVEN,
        text_format: type[T],
        cancel: CancelToken | None | NotGiven = NOT_GIVEN,
        timeout_ms: int | None | NotGiven = NOT_GIVEN,
        fidelity: FidelityPolicy | None | NotGiven = NOT_GIVEN,
        on_fidelity_decision: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        admit_fidelity: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        providers: Sequence[str] | None | NotGiven = NOT_GIVEN,
        provider_order: Sequence[str] | None | NotGiven = NOT_GIVEN,
        on_served: Callable[[Served], Any] | None | NotGiven = NOT_GIVEN,
        on_response_projection_report: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        task_type: request_types.ResponseRequestTaskType | NotGiven = NOT_GIVEN,
        instructions: request_types.ResponseRequestInstructions | NotGiven = NOT_GIVEN,
        stream_options: request_types.ResponseRequestStreamOptions | NotGiven = NOT_GIVEN,
        store: request_types.ResponseRequestStore | NotGiven = NOT_GIVEN,
        previous_response_id: request_types.ResponseRequestPreviousResponseId
        | NotGiven = NOT_GIVEN,
        conversation: request_types.ResponseRequestConversation | NotGiven = NOT_GIVEN,
        background: request_types.ResponseRequestBackground | NotGiven = NOT_GIVEN,
        tools: request_types.ResponseRequestTools | NotGiven = NOT_GIVEN,
        tool_choice: request_types.ResponseRequestToolChoice | NotGiven = NOT_GIVEN,
        parallel_tool_calls: request_types.ResponseRequestParallelToolCalls | NotGiven = NOT_GIVEN,
        max_tool_calls: request_types.ResponseRequestMaxToolCalls | NotGiven = NOT_GIVEN,
        temperature: request_types.ResponseRequestTemperature | NotGiven = NOT_GIVEN,
        top_p: request_types.ResponseRequestTopP | NotGiven = NOT_GIVEN,
        max_output_tokens: request_types.ResponseRequestMaxOutputTokens | NotGiven = NOT_GIVEN,
        reasoning: request_types.ResponseRequestReasoning | NotGiven = NOT_GIVEN,
        text: request_types.ResponseRequestText | NotGiven = NOT_GIVEN,
        include: request_types.ResponseRequestInclude | NotGiven = NOT_GIVEN,
        top_logprobs: request_types.ResponseRequestTopLogprobs | NotGiven = NOT_GIVEN,
        metadata: request_types.ResponseRequestMetadata | NotGiven = NOT_GIVEN,
        service_tier: request_types.ResponseRequestServiceTier | NotGiven = NOT_GIVEN,
        context_management: request_types.ResponseRequestContextManagement | NotGiven = NOT_GIVEN,
        modalities: request_types.ResponseRequestModalities | NotGiven = NOT_GIVEN,
        audio: request_types.ResponseRequestAudio | NotGiven = NOT_GIVEN,
        seed: request_types.ResponseRequestSeed | NotGiven = NOT_GIVEN,
        truncation: request_types.ResponseRequestTruncation | NotGiven = NOT_GIVEN,
        prompt_cache_key: request_types.ResponseRequestPromptCacheKey | NotGiven = NOT_GIVEN,
        prompt_cache_retention: request_types.ResponseRequestPromptCacheRetention
        | NotGiven = NOT_GIVEN,
        prompt_cache_options: request_types.ResponseRequestPromptCacheOptions
        | NotGiven = NOT_GIVEN,
        user: request_types.ResponseRequestUser | NotGiven = NOT_GIVEN,
        safety_identifier: request_types.ResponseRequestSafetyIdentifier | NotGiven = NOT_GIVEN,
        prompt: request_types.ResponseRequestPrompt | NotGiven = NOT_GIVEN,
        moderation: request_types.ResponseRequestModeration | NotGiven = NOT_GIVEN,
        extra_headers: Mapping[str, str] | None | NotGiven = NOT_GIVEN,
        extra_body: JsonObject | NotGiven = NOT_GIVEN,
    ) -> ParsedResponse[T]:
        """Create a native Responses result and validate its final text with Pydantic."""
        options = cast(
            ResponsesOptions,
            provided(
                cancel=cancel,
                timeout_ms=timeout_ms,
                fidelity=fidelity,
                on_fidelity_decision=on_fidelity_decision,
                admit_fidelity=admit_fidelity,
                providers=providers,
                provider_order=provider_order,
                on_served=on_served,
                on_response_projection_report=on_response_projection_report,
                task_type=task_type,
                instructions=instructions,
                stream_options=stream_options,
                store=store,
                previous_response_id=previous_response_id,
                conversation=conversation,
                background=background,
                tools=tools,
                tool_choice=tool_choice,
                parallel_tool_calls=parallel_tool_calls,
                max_tool_calls=max_tool_calls,
                temperature=temperature,
                top_p=top_p,
                max_output_tokens=max_output_tokens,
                reasoning=reasoning,
                text=text,
                include=include,
                top_logprobs=top_logprobs,
                metadata=metadata,
                service_tier=service_tier,
                context_management=context_management,
                modalities=modalities,
                audio=audio,
                seed=seed,
                truncation=truncation,
                prompt_cache_key=prompt_cache_key,
                prompt_cache_retention=prompt_cache_retention,
                prompt_cache_options=prompt_cache_options,
                user=user,
                safety_identifier=safety_identifier,
                prompt=prompt,
                moderation=moderation,
                extra_headers=extra_headers,
                extra_body=extra_body,
            ),
        )
        return self._runtime.run(
            self._resource.parse(text_format=text_format, model=model, input=input, **options)
        )


class AsyncMessagesResource(NativeResource[Message, MessageStreamEvent]):
    """The native Messages API, using its installed public dialect only."""

    def __init__(self, engine: NativeHost, owner: AsyncOwner) -> None:
        super().__init__(
            engine,
            owner,
            MESSAGES,
            messages_request,
            messages_response,
            Message,
            MessageStreamEvent,
            MessagesProjector,
        )

    @overload
    async def create(
        self,
        *,
        model: str,
        messages: request_types.MessageRequestMessages | NotGiven = NOT_GIVEN,
        max_tokens: request_types.MessageRequestMaxTokens | NotGiven = NOT_GIVEN,
        stream: Literal[False] = False,
        **options: Unpack[MessagesOptions],
    ) -> Message: ...

    @overload
    async def create(
        self,
        *,
        model: str,
        messages: request_types.MessageRequestMessages | NotGiven = NOT_GIVEN,
        max_tokens: request_types.MessageRequestMaxTokens | NotGiven = NOT_GIVEN,
        stream: Literal[True],
        **options: Unpack[MessagesOptions],
    ) -> AsyncStream[MessageStreamEvent]: ...

    @overload
    async def create(
        self,
        *,
        model: str,
        messages: request_types.MessageRequestMessages | NotGiven = NOT_GIVEN,
        max_tokens: request_types.MessageRequestMaxTokens | NotGiven = NOT_GIVEN,
        stream: bool,
        **options: Unpack[MessagesOptions],
    ) -> Message | AsyncStream[MessageStreamEvent]: ...

    async def create(
        self,
        *,
        model: str,
        messages: request_types.MessageRequestMessages | NotGiven = NOT_GIVEN,
        max_tokens: request_types.MessageRequestMaxTokens | NotGiven = NOT_GIVEN,
        stream: bool | NotGiven = NOT_GIVEN,
        cancel: CancelToken | None | NotGiven = NOT_GIVEN,
        timeout_ms: int | None | NotGiven = NOT_GIVEN,
        fidelity: FidelityPolicy | None | NotGiven = NOT_GIVEN,
        on_fidelity_decision: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        admit_fidelity: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        providers: Sequence[str] | None | NotGiven = NOT_GIVEN,
        provider_order: Sequence[str] | None | NotGiven = NOT_GIVEN,
        on_served: Callable[[Served], Any] | None | NotGiven = NOT_GIVEN,
        on_response_projection_report: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        task_type: request_types.MessageRequestTaskType | NotGiven = NOT_GIVEN,
        system: request_types.MessageRequestSystem | NotGiven = NOT_GIVEN,
        temperature: request_types.MessageRequestTemperature | NotGiven = NOT_GIVEN,
        top_p: request_types.MessageRequestTopP | NotGiven = NOT_GIVEN,
        top_k: request_types.MessageRequestTopK | NotGiven = NOT_GIVEN,
        cache_control: request_types.MessageRequestCacheControl | NotGiven = NOT_GIVEN,
        stop_sequences: request_types.MessageRequestStopSequences | NotGiven = NOT_GIVEN,
        tools: request_types.MessageRequestTools | NotGiven = NOT_GIVEN,
        mcp_servers: request_types.MessageRequestMcpServers | NotGiven = NOT_GIVEN,
        tool_choice: request_types.MessageRequestToolChoice | NotGiven = NOT_GIVEN,
        thinking: request_types.MessageRequestThinking | NotGiven = NOT_GIVEN,
        output_config: request_types.MessageRequestOutputConfig | NotGiven = NOT_GIVEN,
        metadata: request_types.MessageRequestMetadata | NotGiven = NOT_GIVEN,
        context_management: request_types.MessageRequestContextManagement | NotGiven = NOT_GIVEN,
        speed: request_types.MessageRequestSpeed | NotGiven = NOT_GIVEN,
        fallbacks: request_types.MessageRequestFallbacks | NotGiven = NOT_GIVEN,
        fallback_credit_token: request_types.MessageRequestFallbackCreditToken
        | NotGiven = NOT_GIVEN,
        container: request_types.MessageRequestContainer | NotGiven = NOT_GIVEN,
        service_tier: request_types.MessageRequestServiceTier | NotGiven = NOT_GIVEN,
        inference_geo: request_types.MessageRequestInferenceGeo | NotGiven = NOT_GIVEN,
        extra_headers: Mapping[str, str] | None | NotGiven = NOT_GIVEN,
        extra_body: JsonObject | NotGiven = NOT_GIVEN,
    ) -> Message | AsyncStream[MessageStreamEvent]:
        """Create a native result, or return an owned stream when ``stream=True``."""
        options = provided(
            cancel=cancel,
            timeout_ms=timeout_ms,
            fidelity=fidelity,
            on_fidelity_decision=on_fidelity_decision,
            admit_fidelity=admit_fidelity,
            providers=providers,
            provider_order=provider_order,
            on_served=on_served,
            on_response_projection_report=on_response_projection_report,
            task_type=task_type,
            system=system,
            temperature=temperature,
            top_p=top_p,
            top_k=top_k,
            cache_control=cache_control,
            stop_sequences=stop_sequences,
            tools=tools,
            mcp_servers=mcp_servers,
            tool_choice=tool_choice,
            thinking=thinking,
            output_config=output_config,
            metadata=metadata,
            context_management=context_management,
            speed=speed,
            fallbacks=fallbacks,
            fallback_credit_token=fallback_credit_token,
            container=container,
            service_tier=service_tier,
            inference_geo=inference_geo,
            extra_headers=extra_headers,
            extra_body=extra_body,
        )
        body = {"model": model, **provided(messages=messages, max_tokens=max_tokens), **options}
        body.update(provided(stream=stream))
        if stream is True:
            return self._stream(body)
        return await self._create(body)

    def stream(
        self,
        *,
        model: str,
        messages: request_types.MessageRequestMessages | NotGiven = NOT_GIVEN,
        max_tokens: request_types.MessageRequestMaxTokens | NotGiven = NOT_GIVEN,
        cancel: CancelToken | None | NotGiven = NOT_GIVEN,
        timeout_ms: int | None | NotGiven = NOT_GIVEN,
        fidelity: FidelityPolicy | None | NotGiven = NOT_GIVEN,
        on_fidelity_decision: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        admit_fidelity: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        providers: Sequence[str] | None | NotGiven = NOT_GIVEN,
        provider_order: Sequence[str] | None | NotGiven = NOT_GIVEN,
        on_served: Callable[[Served], Any] | None | NotGiven = NOT_GIVEN,
        on_response_projection_report: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        task_type: request_types.MessageRequestTaskType | NotGiven = NOT_GIVEN,
        system: request_types.MessageRequestSystem | NotGiven = NOT_GIVEN,
        temperature: request_types.MessageRequestTemperature | NotGiven = NOT_GIVEN,
        top_p: request_types.MessageRequestTopP | NotGiven = NOT_GIVEN,
        top_k: request_types.MessageRequestTopK | NotGiven = NOT_GIVEN,
        cache_control: request_types.MessageRequestCacheControl | NotGiven = NOT_GIVEN,
        stop_sequences: request_types.MessageRequestStopSequences | NotGiven = NOT_GIVEN,
        tools: request_types.MessageRequestTools | NotGiven = NOT_GIVEN,
        mcp_servers: request_types.MessageRequestMcpServers | NotGiven = NOT_GIVEN,
        tool_choice: request_types.MessageRequestToolChoice | NotGiven = NOT_GIVEN,
        thinking: request_types.MessageRequestThinking | NotGiven = NOT_GIVEN,
        output_config: request_types.MessageRequestOutputConfig | NotGiven = NOT_GIVEN,
        metadata: request_types.MessageRequestMetadata | NotGiven = NOT_GIVEN,
        context_management: request_types.MessageRequestContextManagement | NotGiven = NOT_GIVEN,
        speed: request_types.MessageRequestSpeed | NotGiven = NOT_GIVEN,
        fallbacks: request_types.MessageRequestFallbacks | NotGiven = NOT_GIVEN,
        fallback_credit_token: request_types.MessageRequestFallbackCreditToken
        | NotGiven = NOT_GIVEN,
        container: request_types.MessageRequestContainer | NotGiven = NOT_GIVEN,
        service_tier: request_types.MessageRequestServiceTier | NotGiven = NOT_GIVEN,
        inference_geo: request_types.MessageRequestInferenceGeo | NotGiven = NOT_GIVEN,
        extra_headers: Mapping[str, str] | None | NotGiven = NOT_GIVEN,
        extra_body: JsonObject | NotGiven = NOT_GIVEN,
    ) -> AsyncStream[MessageStreamEvent]:
        """Return native events; use ``async with`` to close the stream when stopping early."""
        options = provided(
            cancel=cancel,
            timeout_ms=timeout_ms,
            fidelity=fidelity,
            on_fidelity_decision=on_fidelity_decision,
            admit_fidelity=admit_fidelity,
            providers=providers,
            provider_order=provider_order,
            on_served=on_served,
            on_response_projection_report=on_response_projection_report,
            task_type=task_type,
            system=system,
            temperature=temperature,
            top_p=top_p,
            top_k=top_k,
            cache_control=cache_control,
            stop_sequences=stop_sequences,
            tools=tools,
            mcp_servers=mcp_servers,
            tool_choice=tool_choice,
            thinking=thinking,
            output_config=output_config,
            metadata=metadata,
            context_management=context_management,
            speed=speed,
            fallbacks=fallbacks,
            fallback_credit_token=fallback_credit_token,
            container=container,
            service_tier=service_tier,
            inference_geo=inference_geo,
            extra_headers=extra_headers,
            extra_body=extra_body,
        )
        body = {"model": model, **provided(messages=messages, max_tokens=max_tokens), **options}
        return self._stream(body)

    async def count_tokens(
        self,
        *,
        model: str,
        messages: request_types.MessageRequestMessages | NotGiven = NOT_GIVEN,
        max_tokens: request_types.MessageRequestMaxTokens | NotGiven = NOT_GIVEN,
        cancel: CancelToken | None | NotGiven = NOT_GIVEN,
        timeout_ms: int | None | NotGiven = NOT_GIVEN,
        fidelity: FidelityPolicy | None | NotGiven = NOT_GIVEN,
        on_fidelity_decision: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        admit_fidelity: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        providers: Sequence[str] | None | NotGiven = NOT_GIVEN,
        provider_order: Sequence[str] | None | NotGiven = NOT_GIVEN,
        on_served: Callable[[Served], Any] | None | NotGiven = NOT_GIVEN,
        on_response_projection_report: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        task_type: request_types.MessageRequestTaskType | NotGiven = NOT_GIVEN,
        system: request_types.MessageRequestSystem | NotGiven = NOT_GIVEN,
        temperature: request_types.MessageRequestTemperature | NotGiven = NOT_GIVEN,
        top_p: request_types.MessageRequestTopP | NotGiven = NOT_GIVEN,
        top_k: request_types.MessageRequestTopK | NotGiven = NOT_GIVEN,
        cache_control: request_types.MessageRequestCacheControl | NotGiven = NOT_GIVEN,
        stop_sequences: request_types.MessageRequestStopSequences | NotGiven = NOT_GIVEN,
        tools: request_types.MessageRequestTools | NotGiven = NOT_GIVEN,
        mcp_servers: request_types.MessageRequestMcpServers | NotGiven = NOT_GIVEN,
        tool_choice: request_types.MessageRequestToolChoice | NotGiven = NOT_GIVEN,
        thinking: request_types.MessageRequestThinking | NotGiven = NOT_GIVEN,
        output_config: request_types.MessageRequestOutputConfig | NotGiven = NOT_GIVEN,
        metadata: request_types.MessageRequestMetadata | NotGiven = NOT_GIVEN,
        context_management: request_types.MessageRequestContextManagement | NotGiven = NOT_GIVEN,
        speed: request_types.MessageRequestSpeed | NotGiven = NOT_GIVEN,
        fallbacks: request_types.MessageRequestFallbacks | NotGiven = NOT_GIVEN,
        fallback_credit_token: request_types.MessageRequestFallbackCreditToken
        | NotGiven = NOT_GIVEN,
        container: request_types.MessageRequestContainer | NotGiven = NOT_GIVEN,
        service_tier: request_types.MessageRequestServiceTier | NotGiven = NOT_GIVEN,
        inference_geo: request_types.MessageRequestInferenceGeo | NotGiven = NOT_GIVEN,
        extra_headers: Mapping[str, str] | None | NotGiven = NOT_GIVEN,
        extra_body: JsonObject | NotGiven = NOT_GIVEN,
    ) -> MessageTokenCount:
        """Count admitted Messages input, reporting when a local estimate was used."""
        options = provided(
            cancel=cancel,
            timeout_ms=timeout_ms,
            fidelity=fidelity,
            on_fidelity_decision=on_fidelity_decision,
            admit_fidelity=admit_fidelity,
            providers=providers,
            provider_order=provider_order,
            on_served=on_served,
            on_response_projection_report=on_response_projection_report,
            task_type=task_type,
            system=system,
            temperature=temperature,
            top_p=top_p,
            top_k=top_k,
            cache_control=cache_control,
            stop_sequences=stop_sequences,
            tools=tools,
            mcp_servers=mcp_servers,
            tool_choice=tool_choice,
            thinking=thinking,
            output_config=output_config,
            metadata=metadata,
            context_management=context_management,
            speed=speed,
            fallbacks=fallbacks,
            fallback_credit_token=fallback_credit_token,
            container=container,
            service_tier=service_tier,
            inference_geo=inference_geo,
            extra_headers=extra_headers,
            extra_body=extra_body,
        )
        body = {"model": model, **provided(messages=messages, max_tokens=max_tokens), **options}
        return await self._count_tokens(body)


class MessagesResource:
    """Synchronous native Messages calls and context-managed event streams."""

    def __init__(self, runtime: SyncRuntime, resource: AsyncMessagesResource) -> None:
        self._runtime = runtime
        self._resource = resource

    @overload
    def create(
        self,
        *,
        model: str,
        messages: request_types.MessageRequestMessages | NotGiven = NOT_GIVEN,
        max_tokens: request_types.MessageRequestMaxTokens | NotGiven = NOT_GIVEN,
        stream: Literal[False] = False,
        **options: Unpack[MessagesOptions],
    ) -> Message: ...

    @overload
    def create(
        self,
        *,
        model: str,
        messages: request_types.MessageRequestMessages | NotGiven = NOT_GIVEN,
        max_tokens: request_types.MessageRequestMaxTokens | NotGiven = NOT_GIVEN,
        stream: Literal[True],
        **options: Unpack[MessagesOptions],
    ) -> SyncStream[MessageStreamEvent]: ...

    @overload
    def create(
        self,
        *,
        model: str,
        messages: request_types.MessageRequestMessages | NotGiven = NOT_GIVEN,
        max_tokens: request_types.MessageRequestMaxTokens | NotGiven = NOT_GIVEN,
        stream: bool,
        **options: Unpack[MessagesOptions],
    ) -> Message | SyncStream[MessageStreamEvent]: ...

    def create(
        self,
        *,
        model: str,
        messages: request_types.MessageRequestMessages | NotGiven = NOT_GIVEN,
        max_tokens: request_types.MessageRequestMaxTokens | NotGiven = NOT_GIVEN,
        stream: bool | NotGiven = NOT_GIVEN,
        cancel: CancelToken | None | NotGiven = NOT_GIVEN,
        timeout_ms: int | None | NotGiven = NOT_GIVEN,
        fidelity: FidelityPolicy | None | NotGiven = NOT_GIVEN,
        on_fidelity_decision: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        admit_fidelity: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        providers: Sequence[str] | None | NotGiven = NOT_GIVEN,
        provider_order: Sequence[str] | None | NotGiven = NOT_GIVEN,
        on_served: Callable[[Served], Any] | None | NotGiven = NOT_GIVEN,
        on_response_projection_report: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        task_type: request_types.MessageRequestTaskType | NotGiven = NOT_GIVEN,
        system: request_types.MessageRequestSystem | NotGiven = NOT_GIVEN,
        temperature: request_types.MessageRequestTemperature | NotGiven = NOT_GIVEN,
        top_p: request_types.MessageRequestTopP | NotGiven = NOT_GIVEN,
        top_k: request_types.MessageRequestTopK | NotGiven = NOT_GIVEN,
        cache_control: request_types.MessageRequestCacheControl | NotGiven = NOT_GIVEN,
        stop_sequences: request_types.MessageRequestStopSequences | NotGiven = NOT_GIVEN,
        tools: request_types.MessageRequestTools | NotGiven = NOT_GIVEN,
        mcp_servers: request_types.MessageRequestMcpServers | NotGiven = NOT_GIVEN,
        tool_choice: request_types.MessageRequestToolChoice | NotGiven = NOT_GIVEN,
        thinking: request_types.MessageRequestThinking | NotGiven = NOT_GIVEN,
        output_config: request_types.MessageRequestOutputConfig | NotGiven = NOT_GIVEN,
        metadata: request_types.MessageRequestMetadata | NotGiven = NOT_GIVEN,
        context_management: request_types.MessageRequestContextManagement | NotGiven = NOT_GIVEN,
        speed: request_types.MessageRequestSpeed | NotGiven = NOT_GIVEN,
        fallbacks: request_types.MessageRequestFallbacks | NotGiven = NOT_GIVEN,
        fallback_credit_token: request_types.MessageRequestFallbackCreditToken
        | NotGiven = NOT_GIVEN,
        container: request_types.MessageRequestContainer | NotGiven = NOT_GIVEN,
        service_tier: request_types.MessageRequestServiceTier | NotGiven = NOT_GIVEN,
        inference_geo: request_types.MessageRequestInferenceGeo | NotGiven = NOT_GIVEN,
        extra_headers: Mapping[str, str] | None | NotGiven = NOT_GIVEN,
        extra_body: JsonObject | NotGiven = NOT_GIVEN,
    ) -> Message | SyncStream[MessageStreamEvent]:
        """Create a native result, or return an owned stream when ``stream=True``."""
        options = cast(
            MessagesOptions,
            provided(
                cancel=cancel,
                timeout_ms=timeout_ms,
                fidelity=fidelity,
                on_fidelity_decision=on_fidelity_decision,
                admit_fidelity=admit_fidelity,
                providers=providers,
                provider_order=provider_order,
                on_served=on_served,
                on_response_projection_report=on_response_projection_report,
                task_type=task_type,
                system=system,
                temperature=temperature,
                top_p=top_p,
                top_k=top_k,
                cache_control=cache_control,
                stop_sequences=stop_sequences,
                tools=tools,
                mcp_servers=mcp_servers,
                tool_choice=tool_choice,
                thinking=thinking,
                output_config=output_config,
                metadata=metadata,
                context_management=context_management,
                speed=speed,
                fallbacks=fallbacks,
                fallback_credit_token=fallback_credit_token,
                container=container,
                service_tier=service_tier,
                inference_geo=inference_geo,
                extra_headers=extra_headers,
                extra_body=extra_body,
            ),
        )
        if stream is True:
            return self.stream(model=model, messages=messages, max_tokens=max_tokens, **options)
        if isinstance(stream, NotGiven):
            return self._runtime.run(
                self._resource.create(
                    model=model, messages=messages, max_tokens=max_tokens, **options
                )
            )
        return self._runtime.run(
            self._resource.create(
                stream=stream, model=model, messages=messages, max_tokens=max_tokens, **options
            )
        )

    def stream(
        self,
        *,
        model: str,
        messages: request_types.MessageRequestMessages | NotGiven = NOT_GIVEN,
        max_tokens: request_types.MessageRequestMaxTokens | NotGiven = NOT_GIVEN,
        cancel: CancelToken | None | NotGiven = NOT_GIVEN,
        timeout_ms: int | None | NotGiven = NOT_GIVEN,
        fidelity: FidelityPolicy | None | NotGiven = NOT_GIVEN,
        on_fidelity_decision: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        admit_fidelity: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        providers: Sequence[str] | None | NotGiven = NOT_GIVEN,
        provider_order: Sequence[str] | None | NotGiven = NOT_GIVEN,
        on_served: Callable[[Served], Any] | None | NotGiven = NOT_GIVEN,
        on_response_projection_report: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        task_type: request_types.MessageRequestTaskType | NotGiven = NOT_GIVEN,
        system: request_types.MessageRequestSystem | NotGiven = NOT_GIVEN,
        temperature: request_types.MessageRequestTemperature | NotGiven = NOT_GIVEN,
        top_p: request_types.MessageRequestTopP | NotGiven = NOT_GIVEN,
        top_k: request_types.MessageRequestTopK | NotGiven = NOT_GIVEN,
        cache_control: request_types.MessageRequestCacheControl | NotGiven = NOT_GIVEN,
        stop_sequences: request_types.MessageRequestStopSequences | NotGiven = NOT_GIVEN,
        tools: request_types.MessageRequestTools | NotGiven = NOT_GIVEN,
        mcp_servers: request_types.MessageRequestMcpServers | NotGiven = NOT_GIVEN,
        tool_choice: request_types.MessageRequestToolChoice | NotGiven = NOT_GIVEN,
        thinking: request_types.MessageRequestThinking | NotGiven = NOT_GIVEN,
        output_config: request_types.MessageRequestOutputConfig | NotGiven = NOT_GIVEN,
        metadata: request_types.MessageRequestMetadata | NotGiven = NOT_GIVEN,
        context_management: request_types.MessageRequestContextManagement | NotGiven = NOT_GIVEN,
        speed: request_types.MessageRequestSpeed | NotGiven = NOT_GIVEN,
        fallbacks: request_types.MessageRequestFallbacks | NotGiven = NOT_GIVEN,
        fallback_credit_token: request_types.MessageRequestFallbackCreditToken
        | NotGiven = NOT_GIVEN,
        container: request_types.MessageRequestContainer | NotGiven = NOT_GIVEN,
        service_tier: request_types.MessageRequestServiceTier | NotGiven = NOT_GIVEN,
        inference_geo: request_types.MessageRequestInferenceGeo | NotGiven = NOT_GIVEN,
        extra_headers: Mapping[str, str] | None | NotGiven = NOT_GIVEN,
        extra_body: JsonObject | NotGiven = NOT_GIVEN,
    ) -> SyncStream[MessageStreamEvent]:
        """Return native events; use ``with`` to close the stream when stopping early."""
        options = cast(
            MessagesOptions,
            provided(
                cancel=cancel,
                timeout_ms=timeout_ms,
                fidelity=fidelity,
                on_fidelity_decision=on_fidelity_decision,
                admit_fidelity=admit_fidelity,
                providers=providers,
                provider_order=provider_order,
                on_served=on_served,
                on_response_projection_report=on_response_projection_report,
                task_type=task_type,
                system=system,
                temperature=temperature,
                top_p=top_p,
                top_k=top_k,
                cache_control=cache_control,
                stop_sequences=stop_sequences,
                tools=tools,
                mcp_servers=mcp_servers,
                tool_choice=tool_choice,
                thinking=thinking,
                output_config=output_config,
                metadata=metadata,
                context_management=context_management,
                speed=speed,
                fallbacks=fallbacks,
                fallback_credit_token=fallback_credit_token,
                container=container,
                service_tier=service_tier,
                inference_geo=inference_geo,
                extra_headers=extra_headers,
                extra_body=extra_body,
            ),
        )
        return self._runtime.open_stream(
            lambda: self._resource.stream(
                model=model, messages=messages, max_tokens=max_tokens, **options
            )
        )

    def count_tokens(
        self,
        *,
        model: str,
        messages: request_types.MessageRequestMessages | NotGiven = NOT_GIVEN,
        max_tokens: request_types.MessageRequestMaxTokens | NotGiven = NOT_GIVEN,
        cancel: CancelToken | None | NotGiven = NOT_GIVEN,
        timeout_ms: int | None | NotGiven = NOT_GIVEN,
        fidelity: FidelityPolicy | None | NotGiven = NOT_GIVEN,
        on_fidelity_decision: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        admit_fidelity: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        providers: Sequence[str] | None | NotGiven = NOT_GIVEN,
        provider_order: Sequence[str] | None | NotGiven = NOT_GIVEN,
        on_served: Callable[[Served], Any] | None | NotGiven = NOT_GIVEN,
        on_response_projection_report: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        task_type: request_types.MessageRequestTaskType | NotGiven = NOT_GIVEN,
        system: request_types.MessageRequestSystem | NotGiven = NOT_GIVEN,
        temperature: request_types.MessageRequestTemperature | NotGiven = NOT_GIVEN,
        top_p: request_types.MessageRequestTopP | NotGiven = NOT_GIVEN,
        top_k: request_types.MessageRequestTopK | NotGiven = NOT_GIVEN,
        cache_control: request_types.MessageRequestCacheControl | NotGiven = NOT_GIVEN,
        stop_sequences: request_types.MessageRequestStopSequences | NotGiven = NOT_GIVEN,
        tools: request_types.MessageRequestTools | NotGiven = NOT_GIVEN,
        mcp_servers: request_types.MessageRequestMcpServers | NotGiven = NOT_GIVEN,
        tool_choice: request_types.MessageRequestToolChoice | NotGiven = NOT_GIVEN,
        thinking: request_types.MessageRequestThinking | NotGiven = NOT_GIVEN,
        output_config: request_types.MessageRequestOutputConfig | NotGiven = NOT_GIVEN,
        metadata: request_types.MessageRequestMetadata | NotGiven = NOT_GIVEN,
        context_management: request_types.MessageRequestContextManagement | NotGiven = NOT_GIVEN,
        speed: request_types.MessageRequestSpeed | NotGiven = NOT_GIVEN,
        fallbacks: request_types.MessageRequestFallbacks | NotGiven = NOT_GIVEN,
        fallback_credit_token: request_types.MessageRequestFallbackCreditToken
        | NotGiven = NOT_GIVEN,
        container: request_types.MessageRequestContainer | NotGiven = NOT_GIVEN,
        service_tier: request_types.MessageRequestServiceTier | NotGiven = NOT_GIVEN,
        inference_geo: request_types.MessageRequestInferenceGeo | NotGiven = NOT_GIVEN,
        extra_headers: Mapping[str, str] | None | NotGiven = NOT_GIVEN,
        extra_body: JsonObject | NotGiven = NOT_GIVEN,
    ) -> MessageTokenCount:
        """Count admitted Messages input, reporting when a local estimate was used."""
        options = cast(
            MessagesOptions,
            provided(
                cancel=cancel,
                timeout_ms=timeout_ms,
                fidelity=fidelity,
                on_fidelity_decision=on_fidelity_decision,
                admit_fidelity=admit_fidelity,
                providers=providers,
                provider_order=provider_order,
                on_served=on_served,
                on_response_projection_report=on_response_projection_report,
                task_type=task_type,
                system=system,
                temperature=temperature,
                top_p=top_p,
                top_k=top_k,
                cache_control=cache_control,
                stop_sequences=stop_sequences,
                tools=tools,
                mcp_servers=mcp_servers,
                tool_choice=tool_choice,
                thinking=thinking,
                output_config=output_config,
                metadata=metadata,
                context_management=context_management,
                speed=speed,
                fallbacks=fallbacks,
                fallback_credit_token=fallback_credit_token,
                container=container,
                service_tier=service_tier,
                inference_geo=inference_geo,
                extra_headers=extra_headers,
                extra_body=extra_body,
            ),
        )
        return self._runtime.run(
            self._resource.count_tokens(
                model=model, messages=messages, max_tokens=max_tokens, **options
            )
        )


class AsyncChatCompletionsResource(NativeResource[ChatCompletion, ChatCompletionChunk]):
    """The native ChatCompletions API, using its installed public dialect only."""

    def __init__(self, engine: NativeHost, owner: AsyncOwner) -> None:
        super().__init__(
            engine,
            owner,
            CHAT,
            lambda body, _headers, _secrets: chat_completions_request(body),
            chat_completions_response,
            ChatCompletion,
            ChatCompletionChunk,
            ChatCompletionsProjector,
        )

    @overload
    async def create(
        self,
        *,
        model: str,
        messages: request_types.ChatCompletionRequestMessages | NotGiven = NOT_GIVEN,
        stream: Literal[False] = False,
        **options: Unpack[ChatCompletionsOptions],
    ) -> ChatCompletion: ...

    @overload
    async def create(
        self,
        *,
        model: str,
        messages: request_types.ChatCompletionRequestMessages | NotGiven = NOT_GIVEN,
        stream: Literal[True],
        **options: Unpack[ChatCompletionsOptions],
    ) -> AsyncStream[ChatCompletionChunk]: ...

    @overload
    async def create(
        self,
        *,
        model: str,
        messages: request_types.ChatCompletionRequestMessages | NotGiven = NOT_GIVEN,
        stream: bool,
        **options: Unpack[ChatCompletionsOptions],
    ) -> ChatCompletion | AsyncStream[ChatCompletionChunk]: ...

    async def create(
        self,
        *,
        model: str,
        messages: request_types.ChatCompletionRequestMessages | NotGiven = NOT_GIVEN,
        stream: bool | NotGiven = NOT_GIVEN,
        cancel: CancelToken | None | NotGiven = NOT_GIVEN,
        timeout_ms: int | None | NotGiven = NOT_GIVEN,
        fidelity: FidelityPolicy | None | NotGiven = NOT_GIVEN,
        on_fidelity_decision: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        admit_fidelity: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        providers: Sequence[str] | None | NotGiven = NOT_GIVEN,
        provider_order: Sequence[str] | None | NotGiven = NOT_GIVEN,
        on_served: Callable[[Served], Any] | None | NotGiven = NOT_GIVEN,
        on_response_projection_report: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        task_type: request_types.ChatCompletionRequestTaskType | NotGiven = NOT_GIVEN,
        stream_options: request_types.ChatCompletionRequestStreamOptions | NotGiven = NOT_GIVEN,
        web_search_options: request_types.ChatCompletionRequestWebSearchOptions
        | NotGiven = NOT_GIVEN,
        tools: request_types.ChatCompletionRequestTools | NotGiven = NOT_GIVEN,
        tool_choice: request_types.ChatCompletionRequestToolChoice | NotGiven = NOT_GIVEN,
        parallel_tool_calls: request_types.ChatCompletionRequestParallelToolCalls
        | NotGiven = NOT_GIVEN,
        temperature: request_types.ChatCompletionRequestTemperature | NotGiven = NOT_GIVEN,
        top_p: request_types.ChatCompletionRequestTopP | NotGiven = NOT_GIVEN,
        max_completion_tokens: request_types.ChatCompletionRequestMaxCompletionTokens
        | NotGiven = NOT_GIVEN,
        max_tokens: request_types.ChatCompletionRequestMaxTokens | NotGiven = NOT_GIVEN,
        reasoning_effort: request_types.ChatCompletionRequestReasoningEffort | NotGiven = NOT_GIVEN,
        prompt_cache_key: request_types.ChatCompletionRequestPromptCacheKey | NotGiven = NOT_GIVEN,
        response_format: request_types.ChatCompletionRequestResponseFormat | NotGiven = NOT_GIVEN,
        stop: request_types.ChatCompletionRequestStop | NotGiven = NOT_GIVEN,
        seed: request_types.ChatCompletionRequestSeed | NotGiven = NOT_GIVEN,
        logprobs: request_types.ChatCompletionRequestLogprobs | NotGiven = NOT_GIVEN,
        top_logprobs: request_types.ChatCompletionRequestTopLogprobs | NotGiven = NOT_GIVEN,
        logit_bias: request_types.ChatCompletionRequestLogitBias | NotGiven = NOT_GIVEN,
        frequency_penalty: request_types.ChatCompletionRequestFrequencyPenalty
        | NotGiven = NOT_GIVEN,
        presence_penalty: request_types.ChatCompletionRequestPresencePenalty | NotGiven = NOT_GIVEN,
        n: request_types.ChatCompletionRequestN | NotGiven = NOT_GIVEN,
        user: request_types.ChatCompletionRequestUser | NotGiven = NOT_GIVEN,
        extra_headers: Mapping[str, str] | None | NotGiven = NOT_GIVEN,
        extra_body: JsonObject | NotGiven = NOT_GIVEN,
    ) -> ChatCompletion | AsyncStream[ChatCompletionChunk]:
        """Create a native result, or return an owned stream when ``stream=True``."""
        options = provided(
            cancel=cancel,
            timeout_ms=timeout_ms,
            fidelity=fidelity,
            on_fidelity_decision=on_fidelity_decision,
            admit_fidelity=admit_fidelity,
            providers=providers,
            provider_order=provider_order,
            on_served=on_served,
            on_response_projection_report=on_response_projection_report,
            task_type=task_type,
            stream_options=stream_options,
            web_search_options=web_search_options,
            tools=tools,
            tool_choice=tool_choice,
            parallel_tool_calls=parallel_tool_calls,
            temperature=temperature,
            top_p=top_p,
            max_completion_tokens=max_completion_tokens,
            max_tokens=max_tokens,
            reasoning_effort=reasoning_effort,
            prompt_cache_key=prompt_cache_key,
            response_format=response_format,
            stop=stop,
            seed=seed,
            logprobs=logprobs,
            top_logprobs=top_logprobs,
            logit_bias=logit_bias,
            frequency_penalty=frequency_penalty,
            presence_penalty=presence_penalty,
            n=n,
            user=user,
            extra_headers=extra_headers,
            extra_body=extra_body,
        )
        body = {"model": model, **provided(messages=messages), **options}
        body.update(provided(stream=stream))
        if stream is True:
            return self._stream(body)
        return await self._create(body)

    def stream(
        self,
        *,
        model: str,
        messages: request_types.ChatCompletionRequestMessages | NotGiven = NOT_GIVEN,
        cancel: CancelToken | None | NotGiven = NOT_GIVEN,
        timeout_ms: int | None | NotGiven = NOT_GIVEN,
        fidelity: FidelityPolicy | None | NotGiven = NOT_GIVEN,
        on_fidelity_decision: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        admit_fidelity: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        providers: Sequence[str] | None | NotGiven = NOT_GIVEN,
        provider_order: Sequence[str] | None | NotGiven = NOT_GIVEN,
        on_served: Callable[[Served], Any] | None | NotGiven = NOT_GIVEN,
        on_response_projection_report: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        task_type: request_types.ChatCompletionRequestTaskType | NotGiven = NOT_GIVEN,
        stream_options: request_types.ChatCompletionRequestStreamOptions | NotGiven = NOT_GIVEN,
        web_search_options: request_types.ChatCompletionRequestWebSearchOptions
        | NotGiven = NOT_GIVEN,
        tools: request_types.ChatCompletionRequestTools | NotGiven = NOT_GIVEN,
        tool_choice: request_types.ChatCompletionRequestToolChoice | NotGiven = NOT_GIVEN,
        parallel_tool_calls: request_types.ChatCompletionRequestParallelToolCalls
        | NotGiven = NOT_GIVEN,
        temperature: request_types.ChatCompletionRequestTemperature | NotGiven = NOT_GIVEN,
        top_p: request_types.ChatCompletionRequestTopP | NotGiven = NOT_GIVEN,
        max_completion_tokens: request_types.ChatCompletionRequestMaxCompletionTokens
        | NotGiven = NOT_GIVEN,
        max_tokens: request_types.ChatCompletionRequestMaxTokens | NotGiven = NOT_GIVEN,
        reasoning_effort: request_types.ChatCompletionRequestReasoningEffort | NotGiven = NOT_GIVEN,
        prompt_cache_key: request_types.ChatCompletionRequestPromptCacheKey | NotGiven = NOT_GIVEN,
        response_format: request_types.ChatCompletionRequestResponseFormat | NotGiven = NOT_GIVEN,
        stop: request_types.ChatCompletionRequestStop | NotGiven = NOT_GIVEN,
        seed: request_types.ChatCompletionRequestSeed | NotGiven = NOT_GIVEN,
        logprobs: request_types.ChatCompletionRequestLogprobs | NotGiven = NOT_GIVEN,
        top_logprobs: request_types.ChatCompletionRequestTopLogprobs | NotGiven = NOT_GIVEN,
        logit_bias: request_types.ChatCompletionRequestLogitBias | NotGiven = NOT_GIVEN,
        frequency_penalty: request_types.ChatCompletionRequestFrequencyPenalty
        | NotGiven = NOT_GIVEN,
        presence_penalty: request_types.ChatCompletionRequestPresencePenalty | NotGiven = NOT_GIVEN,
        n: request_types.ChatCompletionRequestN | NotGiven = NOT_GIVEN,
        user: request_types.ChatCompletionRequestUser | NotGiven = NOT_GIVEN,
        extra_headers: Mapping[str, str] | None | NotGiven = NOT_GIVEN,
        extra_body: JsonObject | NotGiven = NOT_GIVEN,
    ) -> AsyncStream[ChatCompletionChunk]:
        """Return native events; use ``async with`` to close the stream when stopping early."""
        options = provided(
            cancel=cancel,
            timeout_ms=timeout_ms,
            fidelity=fidelity,
            on_fidelity_decision=on_fidelity_decision,
            admit_fidelity=admit_fidelity,
            providers=providers,
            provider_order=provider_order,
            on_served=on_served,
            on_response_projection_report=on_response_projection_report,
            task_type=task_type,
            stream_options=stream_options,
            web_search_options=web_search_options,
            tools=tools,
            tool_choice=tool_choice,
            parallel_tool_calls=parallel_tool_calls,
            temperature=temperature,
            top_p=top_p,
            max_completion_tokens=max_completion_tokens,
            max_tokens=max_tokens,
            reasoning_effort=reasoning_effort,
            prompt_cache_key=prompt_cache_key,
            response_format=response_format,
            stop=stop,
            seed=seed,
            logprobs=logprobs,
            top_logprobs=top_logprobs,
            logit_bias=logit_bias,
            frequency_penalty=frequency_penalty,
            presence_penalty=presence_penalty,
            n=n,
            user=user,
            extra_headers=extra_headers,
            extra_body=extra_body,
        )
        body = {"model": model, **provided(messages=messages), **options}
        return self._stream(body)


class ChatCompletionsResource:
    """Synchronous native ChatCompletions calls and context-managed event streams."""

    def __init__(self, runtime: SyncRuntime, resource: AsyncChatCompletionsResource) -> None:
        self._runtime = runtime
        self._resource = resource

    @overload
    def create(
        self,
        *,
        model: str,
        messages: request_types.ChatCompletionRequestMessages | NotGiven = NOT_GIVEN,
        stream: Literal[False] = False,
        **options: Unpack[ChatCompletionsOptions],
    ) -> ChatCompletion: ...

    @overload
    def create(
        self,
        *,
        model: str,
        messages: request_types.ChatCompletionRequestMessages | NotGiven = NOT_GIVEN,
        stream: Literal[True],
        **options: Unpack[ChatCompletionsOptions],
    ) -> SyncStream[ChatCompletionChunk]: ...

    @overload
    def create(
        self,
        *,
        model: str,
        messages: request_types.ChatCompletionRequestMessages | NotGiven = NOT_GIVEN,
        stream: bool,
        **options: Unpack[ChatCompletionsOptions],
    ) -> ChatCompletion | SyncStream[ChatCompletionChunk]: ...

    def create(
        self,
        *,
        model: str,
        messages: request_types.ChatCompletionRequestMessages | NotGiven = NOT_GIVEN,
        stream: bool | NotGiven = NOT_GIVEN,
        cancel: CancelToken | None | NotGiven = NOT_GIVEN,
        timeout_ms: int | None | NotGiven = NOT_GIVEN,
        fidelity: FidelityPolicy | None | NotGiven = NOT_GIVEN,
        on_fidelity_decision: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        admit_fidelity: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        providers: Sequence[str] | None | NotGiven = NOT_GIVEN,
        provider_order: Sequence[str] | None | NotGiven = NOT_GIVEN,
        on_served: Callable[[Served], Any] | None | NotGiven = NOT_GIVEN,
        on_response_projection_report: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        task_type: request_types.ChatCompletionRequestTaskType | NotGiven = NOT_GIVEN,
        stream_options: request_types.ChatCompletionRequestStreamOptions | NotGiven = NOT_GIVEN,
        web_search_options: request_types.ChatCompletionRequestWebSearchOptions
        | NotGiven = NOT_GIVEN,
        tools: request_types.ChatCompletionRequestTools | NotGiven = NOT_GIVEN,
        tool_choice: request_types.ChatCompletionRequestToolChoice | NotGiven = NOT_GIVEN,
        parallel_tool_calls: request_types.ChatCompletionRequestParallelToolCalls
        | NotGiven = NOT_GIVEN,
        temperature: request_types.ChatCompletionRequestTemperature | NotGiven = NOT_GIVEN,
        top_p: request_types.ChatCompletionRequestTopP | NotGiven = NOT_GIVEN,
        max_completion_tokens: request_types.ChatCompletionRequestMaxCompletionTokens
        | NotGiven = NOT_GIVEN,
        max_tokens: request_types.ChatCompletionRequestMaxTokens | NotGiven = NOT_GIVEN,
        reasoning_effort: request_types.ChatCompletionRequestReasoningEffort | NotGiven = NOT_GIVEN,
        prompt_cache_key: request_types.ChatCompletionRequestPromptCacheKey | NotGiven = NOT_GIVEN,
        response_format: request_types.ChatCompletionRequestResponseFormat | NotGiven = NOT_GIVEN,
        stop: request_types.ChatCompletionRequestStop | NotGiven = NOT_GIVEN,
        seed: request_types.ChatCompletionRequestSeed | NotGiven = NOT_GIVEN,
        logprobs: request_types.ChatCompletionRequestLogprobs | NotGiven = NOT_GIVEN,
        top_logprobs: request_types.ChatCompletionRequestTopLogprobs | NotGiven = NOT_GIVEN,
        logit_bias: request_types.ChatCompletionRequestLogitBias | NotGiven = NOT_GIVEN,
        frequency_penalty: request_types.ChatCompletionRequestFrequencyPenalty
        | NotGiven = NOT_GIVEN,
        presence_penalty: request_types.ChatCompletionRequestPresencePenalty | NotGiven = NOT_GIVEN,
        n: request_types.ChatCompletionRequestN | NotGiven = NOT_GIVEN,
        user: request_types.ChatCompletionRequestUser | NotGiven = NOT_GIVEN,
        extra_headers: Mapping[str, str] | None | NotGiven = NOT_GIVEN,
        extra_body: JsonObject | NotGiven = NOT_GIVEN,
    ) -> ChatCompletion | SyncStream[ChatCompletionChunk]:
        """Create a native result, or return an owned stream when ``stream=True``."""
        options = cast(
            ChatCompletionsOptions,
            provided(
                cancel=cancel,
                timeout_ms=timeout_ms,
                fidelity=fidelity,
                on_fidelity_decision=on_fidelity_decision,
                admit_fidelity=admit_fidelity,
                providers=providers,
                provider_order=provider_order,
                on_served=on_served,
                on_response_projection_report=on_response_projection_report,
                task_type=task_type,
                stream_options=stream_options,
                web_search_options=web_search_options,
                tools=tools,
                tool_choice=tool_choice,
                parallel_tool_calls=parallel_tool_calls,
                temperature=temperature,
                top_p=top_p,
                max_completion_tokens=max_completion_tokens,
                max_tokens=max_tokens,
                reasoning_effort=reasoning_effort,
                prompt_cache_key=prompt_cache_key,
                response_format=response_format,
                stop=stop,
                seed=seed,
                logprobs=logprobs,
                top_logprobs=top_logprobs,
                logit_bias=logit_bias,
                frequency_penalty=frequency_penalty,
                presence_penalty=presence_penalty,
                n=n,
                user=user,
                extra_headers=extra_headers,
                extra_body=extra_body,
            ),
        )
        if stream is True:
            return self.stream(model=model, messages=messages, **options)
        if isinstance(stream, NotGiven):
            return self._runtime.run(
                self._resource.create(model=model, messages=messages, **options)
            )
        return self._runtime.run(
            self._resource.create(stream=stream, model=model, messages=messages, **options)
        )

    def stream(
        self,
        *,
        model: str,
        messages: request_types.ChatCompletionRequestMessages | NotGiven = NOT_GIVEN,
        cancel: CancelToken | None | NotGiven = NOT_GIVEN,
        timeout_ms: int | None | NotGiven = NOT_GIVEN,
        fidelity: FidelityPolicy | None | NotGiven = NOT_GIVEN,
        on_fidelity_decision: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        admit_fidelity: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        providers: Sequence[str] | None | NotGiven = NOT_GIVEN,
        provider_order: Sequence[str] | None | NotGiven = NOT_GIVEN,
        on_served: Callable[[Served], Any] | None | NotGiven = NOT_GIVEN,
        on_response_projection_report: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        task_type: request_types.ChatCompletionRequestTaskType | NotGiven = NOT_GIVEN,
        stream_options: request_types.ChatCompletionRequestStreamOptions | NotGiven = NOT_GIVEN,
        web_search_options: request_types.ChatCompletionRequestWebSearchOptions
        | NotGiven = NOT_GIVEN,
        tools: request_types.ChatCompletionRequestTools | NotGiven = NOT_GIVEN,
        tool_choice: request_types.ChatCompletionRequestToolChoice | NotGiven = NOT_GIVEN,
        parallel_tool_calls: request_types.ChatCompletionRequestParallelToolCalls
        | NotGiven = NOT_GIVEN,
        temperature: request_types.ChatCompletionRequestTemperature | NotGiven = NOT_GIVEN,
        top_p: request_types.ChatCompletionRequestTopP | NotGiven = NOT_GIVEN,
        max_completion_tokens: request_types.ChatCompletionRequestMaxCompletionTokens
        | NotGiven = NOT_GIVEN,
        max_tokens: request_types.ChatCompletionRequestMaxTokens | NotGiven = NOT_GIVEN,
        reasoning_effort: request_types.ChatCompletionRequestReasoningEffort | NotGiven = NOT_GIVEN,
        prompt_cache_key: request_types.ChatCompletionRequestPromptCacheKey | NotGiven = NOT_GIVEN,
        response_format: request_types.ChatCompletionRequestResponseFormat | NotGiven = NOT_GIVEN,
        stop: request_types.ChatCompletionRequestStop | NotGiven = NOT_GIVEN,
        seed: request_types.ChatCompletionRequestSeed | NotGiven = NOT_GIVEN,
        logprobs: request_types.ChatCompletionRequestLogprobs | NotGiven = NOT_GIVEN,
        top_logprobs: request_types.ChatCompletionRequestTopLogprobs | NotGiven = NOT_GIVEN,
        logit_bias: request_types.ChatCompletionRequestLogitBias | NotGiven = NOT_GIVEN,
        frequency_penalty: request_types.ChatCompletionRequestFrequencyPenalty
        | NotGiven = NOT_GIVEN,
        presence_penalty: request_types.ChatCompletionRequestPresencePenalty | NotGiven = NOT_GIVEN,
        n: request_types.ChatCompletionRequestN | NotGiven = NOT_GIVEN,
        user: request_types.ChatCompletionRequestUser | NotGiven = NOT_GIVEN,
        extra_headers: Mapping[str, str] | None | NotGiven = NOT_GIVEN,
        extra_body: JsonObject | NotGiven = NOT_GIVEN,
    ) -> SyncStream[ChatCompletionChunk]:
        """Return native events; use ``with`` to close the stream when stopping early."""
        options = cast(
            ChatCompletionsOptions,
            provided(
                cancel=cancel,
                timeout_ms=timeout_ms,
                fidelity=fidelity,
                on_fidelity_decision=on_fidelity_decision,
                admit_fidelity=admit_fidelity,
                providers=providers,
                provider_order=provider_order,
                on_served=on_served,
                on_response_projection_report=on_response_projection_report,
                task_type=task_type,
                stream_options=stream_options,
                web_search_options=web_search_options,
                tools=tools,
                tool_choice=tool_choice,
                parallel_tool_calls=parallel_tool_calls,
                temperature=temperature,
                top_p=top_p,
                max_completion_tokens=max_completion_tokens,
                max_tokens=max_tokens,
                reasoning_effort=reasoning_effort,
                prompt_cache_key=prompt_cache_key,
                response_format=response_format,
                stop=stop,
                seed=seed,
                logprobs=logprobs,
                top_logprobs=top_logprobs,
                logit_bias=logit_bias,
                frequency_penalty=frequency_penalty,
                presence_penalty=presence_penalty,
                n=n,
                user=user,
                extra_headers=extra_headers,
                extra_body=extra_body,
            ),
        )
        return self._runtime.open_stream(
            lambda: self._resource.stream(model=model, messages=messages, **options)
        )


class AsyncGenerateContentResource(NativeResource[GeminiResponse, GeminiResponse]):
    """The native Gemini API, using its installed public dialect only."""

    def __init__(self, engine: NativeHost, owner: AsyncOwner) -> None:
        def decode(
            body: JsonObject, _headers: Mapping[str, str] | None, _secrets: InvocationSecretRegistry
        ) -> JsonObject:
            assert isinstance(engine, CompiledEngine)
            native = dict(body)
            model = native.pop("model")
            stream = native.pop("stream", False)
            return gemini.decode_request(native, model, stream, engine.google_request_v2(model))

        super().__init__(
            engine,
            owner,
            GOOGLE,
            decode,
            gemini.encode_response,
            GeminiResponse,
            GeminiResponse,
            gemini.stream_projector,
            (served_gemini_invocation, gemini.invocation_stream_projector),
        )

    async def create(
        self,
        *,
        model: str,
        contents: request_types.GeminiRequestContents,
        cancel: CancelToken | None | NotGiven = NOT_GIVEN,
        timeout_ms: int | None | NotGiven = NOT_GIVEN,
        fidelity: FidelityPolicy | None | NotGiven = NOT_GIVEN,
        on_fidelity_decision: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        admit_fidelity: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        providers: Sequence[str] | None | NotGiven = NOT_GIVEN,
        provider_order: Sequence[str] | None | NotGiven = NOT_GIVEN,
        on_served: Callable[[Served], Any] | None | NotGiven = NOT_GIVEN,
        on_response_projection_report: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        task_type: request_types.GeminiRequestTaskType | NotGiven = NOT_GIVEN,
        system_instruction: request_types.GeminiRequestSysteminstruction | NotGiven = NOT_GIVEN,
        generation_config: request_types.GeminiRequestGenerationconfig | NotGiven = NOT_GIVEN,
        tools: request_types.GeminiRequestTools | NotGiven = NOT_GIVEN,
        tool_config: request_types.GeminiRequestToolconfig | NotGiven = NOT_GIVEN,
        safety_settings: request_types.GeminiRequestSafetysettings | NotGiven = NOT_GIVEN,
        extra_headers: Mapping[str, str] | None | NotGiven = NOT_GIVEN,
        extra_body: JsonObject | NotGiven = NOT_GIVEN,
    ) -> GeminiResponse:
        """Generate a native Gemini response."""
        options = provided(
            cancel=cancel,
            timeout_ms=timeout_ms,
            fidelity=fidelity,
            on_fidelity_decision=on_fidelity_decision,
            admit_fidelity=admit_fidelity,
            providers=providers,
            provider_order=provider_order,
            on_served=on_served,
            on_response_projection_report=on_response_projection_report,
            task_type=task_type,
            systemInstruction=system_instruction,
            generationConfig=generation_config,
            tools=tools,
            toolConfig=tool_config,
            safetySettings=safety_settings,
            extra_headers=extra_headers,
            extra_body=extra_body,
        )
        body = {"model": model, "contents": contents, **options}
        return await self._create(body)

    def stream(
        self,
        *,
        model: str,
        contents: request_types.GeminiRequestContents,
        cancel: CancelToken | None | NotGiven = NOT_GIVEN,
        timeout_ms: int | None | NotGiven = NOT_GIVEN,
        fidelity: FidelityPolicy | None | NotGiven = NOT_GIVEN,
        on_fidelity_decision: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        admit_fidelity: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        providers: Sequence[str] | None | NotGiven = NOT_GIVEN,
        provider_order: Sequence[str] | None | NotGiven = NOT_GIVEN,
        on_served: Callable[[Served], Any] | None | NotGiven = NOT_GIVEN,
        on_response_projection_report: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        task_type: request_types.GeminiRequestTaskType | NotGiven = NOT_GIVEN,
        system_instruction: request_types.GeminiRequestSysteminstruction | NotGiven = NOT_GIVEN,
        generation_config: request_types.GeminiRequestGenerationconfig | NotGiven = NOT_GIVEN,
        tools: request_types.GeminiRequestTools | NotGiven = NOT_GIVEN,
        tool_config: request_types.GeminiRequestToolconfig | NotGiven = NOT_GIVEN,
        safety_settings: request_types.GeminiRequestSafetysettings | NotGiven = NOT_GIVEN,
        extra_headers: Mapping[str, str] | None | NotGiven = NOT_GIVEN,
        extra_body: JsonObject | NotGiven = NOT_GIVEN,
    ) -> AsyncStream[GeminiResponse]:
        """Return native events; use ``async with`` to close the stream when stopping early."""
        options = provided(
            cancel=cancel,
            timeout_ms=timeout_ms,
            fidelity=fidelity,
            on_fidelity_decision=on_fidelity_decision,
            admit_fidelity=admit_fidelity,
            providers=providers,
            provider_order=provider_order,
            on_served=on_served,
            on_response_projection_report=on_response_projection_report,
            task_type=task_type,
            systemInstruction=system_instruction,
            generationConfig=generation_config,
            tools=tools,
            toolConfig=tool_config,
            safetySettings=safety_settings,
            extra_headers=extra_headers,
            extra_body=extra_body,
        )
        body = {"model": model, "contents": contents, **options}
        return self._stream(body)


class GenerateContentResource:
    """Synchronous native Gemini calls and context-managed event streams."""

    def __init__(self, runtime: SyncRuntime, resource: AsyncGenerateContentResource) -> None:
        self._runtime = runtime
        self._resource = resource

    def create(
        self,
        *,
        model: str,
        contents: request_types.GeminiRequestContents,
        cancel: CancelToken | None | NotGiven = NOT_GIVEN,
        timeout_ms: int | None | NotGiven = NOT_GIVEN,
        fidelity: FidelityPolicy | None | NotGiven = NOT_GIVEN,
        on_fidelity_decision: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        admit_fidelity: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        providers: Sequence[str] | None | NotGiven = NOT_GIVEN,
        provider_order: Sequence[str] | None | NotGiven = NOT_GIVEN,
        on_served: Callable[[Served], Any] | None | NotGiven = NOT_GIVEN,
        on_response_projection_report: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        task_type: request_types.GeminiRequestTaskType | NotGiven = NOT_GIVEN,
        system_instruction: request_types.GeminiRequestSysteminstruction | NotGiven = NOT_GIVEN,
        generation_config: request_types.GeminiRequestGenerationconfig | NotGiven = NOT_GIVEN,
        tools: request_types.GeminiRequestTools | NotGiven = NOT_GIVEN,
        tool_config: request_types.GeminiRequestToolconfig | NotGiven = NOT_GIVEN,
        safety_settings: request_types.GeminiRequestSafetysettings | NotGiven = NOT_GIVEN,
        extra_headers: Mapping[str, str] | None | NotGiven = NOT_GIVEN,
        extra_body: JsonObject | NotGiven = NOT_GIVEN,
    ) -> GeminiResponse:
        """Generate a native Gemini response."""
        options = cast(
            GeminiOptions,
            provided(
                cancel=cancel,
                timeout_ms=timeout_ms,
                fidelity=fidelity,
                on_fidelity_decision=on_fidelity_decision,
                admit_fidelity=admit_fidelity,
                providers=providers,
                provider_order=provider_order,
                on_served=on_served,
                on_response_projection_report=on_response_projection_report,
                task_type=task_type,
                system_instruction=system_instruction,
                generation_config=generation_config,
                tools=tools,
                tool_config=tool_config,
                safety_settings=safety_settings,
                extra_headers=extra_headers,
                extra_body=extra_body,
            ),
        )
        return self._runtime.run(self._resource.create(model=model, contents=contents, **options))

    def stream(
        self,
        *,
        model: str,
        contents: request_types.GeminiRequestContents,
        cancel: CancelToken | None | NotGiven = NOT_GIVEN,
        timeout_ms: int | None | NotGiven = NOT_GIVEN,
        fidelity: FidelityPolicy | None | NotGiven = NOT_GIVEN,
        on_fidelity_decision: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        admit_fidelity: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        providers: Sequence[str] | None | NotGiven = NOT_GIVEN,
        provider_order: Sequence[str] | None | NotGiven = NOT_GIVEN,
        on_served: Callable[[Served], Any] | None | NotGiven = NOT_GIVEN,
        on_response_projection_report: FidelityAdmission | None | NotGiven = NOT_GIVEN,
        task_type: request_types.GeminiRequestTaskType | NotGiven = NOT_GIVEN,
        system_instruction: request_types.GeminiRequestSysteminstruction | NotGiven = NOT_GIVEN,
        generation_config: request_types.GeminiRequestGenerationconfig | NotGiven = NOT_GIVEN,
        tools: request_types.GeminiRequestTools | NotGiven = NOT_GIVEN,
        tool_config: request_types.GeminiRequestToolconfig | NotGiven = NOT_GIVEN,
        safety_settings: request_types.GeminiRequestSafetysettings | NotGiven = NOT_GIVEN,
        extra_headers: Mapping[str, str] | None | NotGiven = NOT_GIVEN,
        extra_body: JsonObject | NotGiven = NOT_GIVEN,
    ) -> SyncStream[GeminiResponse]:
        """Return native events; use ``with`` to close the stream when stopping early."""
        options = cast(
            GeminiOptions,
            provided(
                cancel=cancel,
                timeout_ms=timeout_ms,
                fidelity=fidelity,
                on_fidelity_decision=on_fidelity_decision,
                admit_fidelity=admit_fidelity,
                providers=providers,
                provider_order=provider_order,
                on_served=on_served,
                on_response_projection_report=on_response_projection_report,
                task_type=task_type,
                system_instruction=system_instruction,
                generation_config=generation_config,
                tools=tools,
                tool_config=tool_config,
                safety_settings=safety_settings,
                extra_headers=extra_headers,
                extra_body=extra_body,
            ),
        )
        return self._runtime.open_stream(
            lambda: self._resource.stream(model=model, contents=contents, **options)
        )
