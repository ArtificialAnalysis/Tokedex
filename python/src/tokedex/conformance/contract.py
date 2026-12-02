"""Provider contract harness — port of ``_test-suite``.

A reusable, capability-driven provider contract. Each provider's
``tests/providers/<p>/test_contract.py`` builds a :class:`ContractFixtures`
bundle (typically via :meth:`ContractFixtures.from_vectors`) and calls
:func:`run_provider_contract`, which:

1. probes ``make_provider(...).capabilities``,
2. runs :func:`validate_fixtures` — the *"declared capability ⇒ fixtures
   present, else fail before asserting"* invariant (the ``toolCalling`` +
   ``streaming`` pair gates ``tool_streaming``),
3. dispatches the capability-gated runners (``run_base`` always; the rest iff
   the cap is declared **and** the fixtures group is present).

The per-capability runner bodies (:func:`run_base`, :func:`run_streaming`, …)
are real, provider-agnostic ports of the TS ``_test-suite`` runners. Each builds
a recording :class:`httpx2.AsyncClient` (over a :class:`httpx2.MockTransport`),
calls ``make_provider(client)``, and drives the provider's ``chat``/``stream``
against scripted native bytes — exercising the real request-encode +
response-decode paths. The same generic runners serve every
later provider.

Coupling note: ``make_provider`` is typed ``Callable[[AsyncClient], Any]`` (a
``Provider`` in the finished SDK), and the canonical request/response lanes on
the fixtures stay raw JSON (``dict[str, Any]``) exactly as the vectors carry
them — the runners validate them into :class:`ChatRequest` at the boundary.
"""

from __future__ import annotations

import json
import re
from collections.abc import Callable
from collections.abc import Set as AbstractSet
from contextlib import aclosing
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

import httpx2

from tokedex.conformance.helpers import assert_json_subset, assert_schema_subset
from tokedex.conformance.vectors import (
    BaseVectors,
    CacheControlVectors,
    ExpectedReasoning,
    ExpectedToolCall,
    MultipleSystemVectors,
    NegativeCase,
    ParallelToolCallsVectors,
    ReasoningVectors,
    RecordedResponse,
    StreamingVectors,
    StructuredVectors,
    ToolCallSignatureVectors,
    ToolResultImagesCase,
    ToolResultImagesVectors,
    ToolStreamingVectors,
    VideoCase,
    VideoVectors,
    VisionVectors,
    load_provider_index,
    load_typed,
)
from tokedex.core.errors import ProviderErrorData, RouterError, RouterErrorData
from tokedex.core.provider import (
    CancelToken,
    RequestContext,
    validate_provider_capabilities,
)
from tokedex.core.provider_utils.stream_accumulator import new_stream_accumulator
from tokedex.core.types import ChatRequest, ChatResponse, ToolCallDelta

#: Build a provider against an injected HTTP client (the ``makeProvider(fetch)``
#: seam of the TypeScript suite). The return stays structural so third-party
#: provider implementations can run the contract without subclassing.
ProviderFactory = Callable[[httpx2.AsyncClient], Any]


class ContractFixtureError(Exception):
    """A declared capability lacks its required :class:`ContractFixtures` group."""


# ── Per-capability fixture groups (port of ``fixtures.ts``) ──────────────────


@dataclass(frozen=True)
class BaseFixtures:
    """Base fixtures — every provider runs these."""

    basic_request: dict[str, Any]
    basic_native_request: dict[str, Any]
    basic_native_response: dict[str, Any]
    basic_expected_response: dict[str, Any]
    auth401: NegativeCase
    rate_limit_429: NegativeCase
    context_overflow: NegativeCase
    #: ``False`` ⇒ the model rides the URL path, not the body (Google).
    model_in_wire_body: bool = True
    #: The history array key on the wire (``messages``, or ``contents``).
    wire_messages_key: str = "messages"
    #: An untyped 400 with context prose that must stay ``BadRequest``; only
    #: wires that refine 400 from prose under a typed error carry it.
    untyped_bad_request: NegativeCase | None = None


@dataclass(frozen=True)
class VisionFixtures:
    """Vision fixtures — gated on ``vision``."""

    image_bytes_request: dict[str, Any]
    image_bytes_native_response: dict[str, Any]
    #: Regex SOURCE string the wire body must match (proves base64 encoding).
    base64_wire_marker: str


@dataclass(frozen=True)
class StreamingFixtures:
    """Streaming fixtures — gated on ``streaming``. SSE bodies are raw strings."""

    basic_request: dict[str, Any]
    basic_streaming_sse_body: str
    mid_stream_error_sse_body: str
    # When present, the exact classified error the body must surface — mid-stream
    # sites emit a fixed client-authored string, and every port must emit the
    # SAME string (byte-exact pin): {"subkind": ..., "message": ...}.
    mid_stream_error_expected: dict[str, str] | None = None


@dataclass(frozen=True)
class ToolStreamingFixtures:
    """Tool-streaming fixtures — gated on ``toolCalling`` + ``streaming``."""

    basic_request: dict[str, Any]
    tool_call_streaming_sse_body: str
    # When the fixture pins expected tool calls, the deltas are additionally
    # driven through the real stream accumulator and the snapshot's tool calls
    # (incl. per-call ``signature``) are asserted — the Gemini streaming-signature
    # pin (``ToolCallDelta.signature`` → ``ToolCall.signature``).
    expected_tool_calls: list[ExpectedToolCall] | None = None


@dataclass(frozen=True)
class StructuredOutputFixtures:
    """Structured-output fixtures — gated on ``structuredOutput``."""

    structured_request: dict[str, Any]
    structured_native_request: dict[str, Any]
    structured_native_response: dict[str, Any]
    expected_parsed: dict[str, Any]


@dataclass(frozen=True)
class MultipleSystemMessagesFixtures:
    """Multiple-system-messages fixtures — gated on ``multipleSystemMessages``."""

    multi_system_request: dict[str, Any]
    multi_system_native_request: dict[str, Any]
    multi_system_native_response: dict[str, Any]


@dataclass(frozen=True)
class ParallelToolCallsFixtures:
    """Parallel-tool-calls fixtures — gated on ``parallelToolCalls``."""

    tool_call_request: dict[str, Any]
    parallel_tool_calls_native_response: dict[str, Any]
    expected_tool_calls: list[ExpectedToolCall]


@dataclass(frozen=True)
class ReasoningFixtures:
    """Reasoning fixtures — gated on ``reasoning``."""

    reasoning_request: dict[str, Any]
    reasoning_native_request: dict[str, Any]
    reasoning_native_response: dict[str, Any]
    expected_reasoning: ExpectedReasoning


@dataclass(frozen=True)
class CacheControlFixtures:
    """Cache-control fixtures — gated on method-bearing ``cacheControlHints``."""

    cacheable_request: dict[str, Any]
    cacheable_native_response: dict[str, Any]
    expected_wire_markers: list[str]


@dataclass(frozen=True)
class ToolResultImagesFixtures:
    """Tool-result images — run whenever supplied (no capability flag): every
    codec carries a multimodal tool result, natively or relocated."""

    cases: list[ToolResultImagesCase]
    #: Regex SOURCE string proving inline bytes were base64-encoded (native
    #: providers only; the OpenAI-wire family pins its data URLs directly).
    base64_wire_marker: str | None = None


@dataclass(frozen=True)
class ToolCallSignatureFixtures:
    """Gemini per-call thought signature, read and re-emitted — run whenever
    supplied (no capability flag)."""

    request: dict[str, Any]
    native_request_subset: dict[str, Any]
    native_response: dict[str, Any]
    expected_tool_calls: list[ExpectedToolCall]


@dataclass(frozen=True)
class VideoFixtures:
    """Video user parts — run whenever supplied (no capability flag). The
    happy-path response is borrowed from ``base``."""

    cases: list[VideoCase]
    base64_wire_marker: str | None = None


# ── Top-level bundle ─────────────────────────────────────────────────────────


@dataclass(frozen=True)
class ContractFixtures:
    """The full contract bundle driving :func:`run_provider_contract`."""

    name: str
    make_provider: ProviderFactory
    base: BaseFixtures
    vision: VisionFixtures | None = None
    streaming: StreamingFixtures | None = None
    tool_streaming: ToolStreamingFixtures | None = None
    structured_output: StructuredOutputFixtures | None = None
    multiple_system_messages: MultipleSystemMessagesFixtures | None = None
    parallel_tool_calls: ParallelToolCallsFixtures | None = None
    reasoning: ReasoningFixtures | None = None
    cache_control_hints: CacheControlFixtures | None = None
    tool_result_images: ToolResultImagesFixtures | None = None
    tool_call_signature: ToolCallSignatureFixtures | None = None
    video: VideoFixtures | None = None

    @classmethod
    def from_vectors(
        cls,
        provider: str,
        make_provider: ProviderFactory,
        *,
        root: str | Path | None = None,
    ) -> ContractFixtures:
        """Build the full bundle from ``conformance/vectors/<provider>/``.

        Loads every suite the provider's manifest declares — keeping the Python
        suite byte-faithful to the TS fixtures the vectors were exported from.
        """
        manifest = load_provider_index(provider, root=root)
        suites = set(manifest.suites)

        b = load_typed(provider, "base", BaseVectors, root=root)
        base = BaseFixtures(
            basic_request=b.request,
            basic_native_request=b.native_request_subset,
            basic_native_response=b.native_response,
            basic_expected_response=b.expected_response_subset,
            model_in_wire_body=b.wire.model_in_wire_body,
            wire_messages_key=b.wire.wire_messages_key,
            auth401=_find_negative(b.negative, "auth401", provider),
            rate_limit_429=_find_negative(b.negative, "rateLimit429", provider),
            context_overflow=_find_negative(b.negative, "contextOverflow", provider),
            untyped_bad_request=next(
                (negative for negative in b.negative if negative.case == "untypedBadRequest"),
                None,
            ),
        )

        vision: VisionFixtures | None = None
        if "vision" in suites:
            v = load_typed(provider, "vision", VisionVectors, root=root)
            vision = VisionFixtures(
                image_bytes_request=v.request,
                image_bytes_native_response=v.native_response,
                base64_wire_marker=v.base64_wire_marker,
            )

        streaming: StreamingFixtures | None = None
        if "streaming" in suites:
            s = load_typed(provider, "streaming", StreamingVectors, root=root)
            streaming = StreamingFixtures(
                basic_request=s.request,
                basic_streaming_sse_body=s.basic_streaming_sse_body,
                mid_stream_error_sse_body=s.mid_stream_error_sse_body,
                mid_stream_error_expected=s.mid_stream_error_expected,
            )

        tool_streaming: ToolStreamingFixtures | None = None
        if "tool-streaming" in suites:
            t = load_typed(provider, "tool-streaming", ToolStreamingVectors, root=root)
            tool_streaming = ToolStreamingFixtures(
                basic_request=t.request,
                tool_call_streaming_sse_body=t.tool_call_streaming_sse_body,
                expected_tool_calls=(
                    list(t.expected_tool_calls) if t.expected_tool_calls is not None else None
                ),
            )

        structured_output: StructuredOutputFixtures | None = None
        if "structured" in suites:
            o = load_typed(provider, "structured", StructuredVectors, root=root)
            structured_output = StructuredOutputFixtures(
                structured_request=o.request,
                structured_native_request=o.native_request_subset,
                structured_native_response=o.native_response,
                expected_parsed=o.expected_parsed,
            )

        multiple_system_messages: MultipleSystemMessagesFixtures | None = None
        if "multiple-system" in suites:
            m = load_typed(provider, "multiple-system", MultipleSystemVectors, root=root)
            multiple_system_messages = MultipleSystemMessagesFixtures(
                multi_system_request=m.request,
                multi_system_native_request=m.native_request_subset,
                multi_system_native_response=m.native_response,
            )

        parallel_tool_calls: ParallelToolCallsFixtures | None = None
        if "parallel-tools" in suites:
            p = load_typed(provider, "parallel-tools", ParallelToolCallsVectors, root=root)
            parallel_tool_calls = ParallelToolCallsFixtures(
                tool_call_request=p.request,
                parallel_tool_calls_native_response=p.native_response,
                expected_tool_calls=list(p.expected_tool_calls),
            )

        reasoning: ReasoningFixtures | None = None
        if "reasoning" in suites:
            r = load_typed(provider, "reasoning", ReasoningVectors, root=root)
            reasoning = ReasoningFixtures(
                reasoning_request=r.request,
                reasoning_native_request=r.native_request_subset,
                reasoning_native_response=r.native_response,
                expected_reasoning=r.expected_reasoning,
            )

        cache_control_hints: CacheControlFixtures | None = None
        if "cache-control" in suites:
            c = load_typed(provider, "cache-control", CacheControlVectors, root=root)
            cache_control_hints = CacheControlFixtures(
                cacheable_request=c.request,
                cacheable_native_response=c.native_response,
                expected_wire_markers=list(c.expected_wire_markers),
            )

        tool_result_images: ToolResultImagesFixtures | None = None
        if "tool-result-images" in suites:
            i = load_typed(provider, "tool-result-images", ToolResultImagesVectors, root=root)
            tool_result_images = ToolResultImagesFixtures(
                cases=list(i.cases), base64_wire_marker=i.base64_wire_marker
            )

        tool_call_signature: ToolCallSignatureFixtures | None = None
        if "tool-call-signature" in suites:
            g = load_typed(provider, "tool-call-signature", ToolCallSignatureVectors, root=root)
            tool_call_signature = ToolCallSignatureFixtures(
                request=g.request,
                native_request_subset=g.native_request_subset,
                native_response=g.native_response,
                expected_tool_calls=list(g.expected_tool_calls),
            )

        video: VideoFixtures | None = None
        if "video" in suites:
            d = load_typed(provider, "video", VideoVectors, root=root)
            video = VideoFixtures(cases=list(d.cases), base64_wire_marker=d.base64_wire_marker)

        return cls(
            name=provider,
            make_provider=make_provider,
            base=base,
            vision=vision,
            streaming=streaming,
            tool_streaming=tool_streaming,
            structured_output=structured_output,
            multiple_system_messages=multiple_system_messages,
            parallel_tool_calls=parallel_tool_calls,
            reasoning=reasoning,
            cache_control_hints=cache_control_hints,
            tool_result_images=tool_result_images,
            tool_call_signature=tool_call_signature,
            video=video,
        )


def _find_negative(negatives: list[NegativeCase], case: str, provider: str) -> NegativeCase:
    for negative in negatives:
        if negative.case == case:
            return negative
    raise ValueError(f"{provider}/base.json: missing negative case {case}")


# ── The capability ⇒ fixtures invariant ──────────────────────────────────────


def validate_fixtures(fixtures: ContractFixtures, caps: AbstractSet[str]) -> None:
    """Raise :class:`ContractFixtureError` if a declared capability lacks its
    fixtures group.

    The decision unit, run BEFORE any assertion so a forgotten fixture fails
    loudly with a clear message rather than half-running a knowingly-broken
    setup. Fixtures supplied for an *un*declared capability are silently allowed
    (they contribute no contract coverage; v0.1 does not warn) — matching the TS
    behaviour. The ``toolCalling`` + ``streaming`` pair gates ``tool_streaming``.
    """
    # (capability label, fixtures field name, declared, present)
    checks: list[tuple[str, str, bool, bool]] = [
        ("vision", "vision", "vision" in caps, fixtures.vision is not None),
        ("streaming", "streaming", "streaming" in caps, fixtures.streaming is not None),
        (
            "toolCalling + streaming",
            "tool_streaming",
            "toolCalling" in caps and "streaming" in caps,
            fixtures.tool_streaming is not None,
        ),
        (
            "structuredOutput",
            "structured_output",
            "structuredOutput" in caps,
            fixtures.structured_output is not None,
        ),
        (
            "multipleSystemMessages",
            "multiple_system_messages",
            "multipleSystemMessages" in caps,
            fixtures.multiple_system_messages is not None,
        ),
        (
            "parallelToolCalls",
            "parallel_tool_calls",
            "parallelToolCalls" in caps,
            fixtures.parallel_tool_calls is not None,
        ),
        ("reasoning", "reasoning", "reasoning" in caps, fixtures.reasoning is not None),
        (
            "cacheControlHints",
            "cache_control_hints",
            "cacheControlHints" in caps,
            fixtures.cache_control_hints is not None,
        ),
    ]
    for capability_label, fixtures_key, declared, present in checks:
        if declared and not present:
            raise ContractFixtureError(
                f'Provider contract: "{fixtures.name}" declares capability '
                f'"{capability_label}" but ContractFixtures.{fixtures_key} is missing. '
                f"Add the {fixtures_key} fixtures or drop the capability from the "
                "provider's declared set."
            )


# ── Dispatch ─────────────────────────────────────────────────────────────────


def _capabilities_of(probe: Any) -> frozenset[str]:
    return frozenset(probe.capabilities)


async def run_provider_contract(fixtures: ContractFixtures) -> None:
    """Run the full contract for a provider.

    Probes the static capability set (the probe client is never contacted),
    validates the fixtures upfront, then dispatches the capability-gated runners.
    Raises :class:`ContractFixtureError` (before any runner) on incomplete
    fixtures.
    """
    async with httpx2.AsyncClient(base_url="http://contract-probe.invalid") as probe_client:
        caps = _capabilities_of(fixtures.make_provider(probe_client))

    validate_fixtures(fixtures, caps)

    name = fixtures.name
    make = fixtures.make_provider

    await run_base(name, make, fixtures.base)

    if "vision" in caps and fixtures.vision is not None:
        await run_vision(name, make, fixtures.vision)
    if "streaming" in caps and fixtures.streaming is not None:
        await run_streaming(name, make, fixtures.streaming)
    if "toolCalling" in caps and "streaming" in caps and fixtures.tool_streaming is not None:
        await run_tool_streaming(name, make, fixtures.tool_streaming)
    if "structuredOutput" in caps and fixtures.structured_output is not None:
        await run_structured_output(name, make, fixtures.structured_output)
    if "multipleSystemMessages" in caps and fixtures.multiple_system_messages is not None:
        await run_multiple_system_messages(name, make, fixtures.multiple_system_messages)
    if "parallelToolCalls" in caps and fixtures.parallel_tool_calls is not None:
        await run_parallel_tool_calls(name, make, fixtures.parallel_tool_calls)
    if "reasoning" in caps and fixtures.reasoning is not None:
        await run_reasoning(name, make, fixtures.reasoning)
    if "cacheControlHints" in caps and fixtures.cache_control_hints is not None:
        await run_cache_control(name, make, fixtures.cache_control_hints)
    # The suites below have no capability flag: each runs whenever its fixtures
    # are supplied, as `run-provider-contract.ts` runs them.
    if fixtures.tool_result_images is not None:
        await run_tool_result_images(
            name, make, fixtures.tool_result_images, fixtures.base.basic_native_response
        )
    if fixtures.tool_call_signature is not None:
        await run_tool_call_signature(name, make, fixtures.tool_call_signature)
    if fixtures.video is not None:
        await run_video(name, make, fixtures.video, fixtures.base.basic_native_response)


# ── Runner-side scaffolding (the internal/helpers.ts analog) ─────────────────
#
# The TS suite hands each invariant a fresh `makeRecordingFetch` handler. The
# Python seam is `httpx2.MockTransport`: each invariant builds a recording
# `AsyncClient` and calls `make_provider(client)`, so the real request-encode +
# response-decode paths run against scripted native bytes.


def _make_ctx() -> RequestContext:
    return RequestContext(cancel=CancelToken())


def _chat_request(raw: dict[str, Any]) -> ChatRequest:
    """Validate a vector's canonical request dict into a :class:`ChatRequest`."""
    return ChatRequest.model_validate(raw)


def _require_stream(name: str, provider: Any) -> Any:
    """Assert the provider implements ``stream()`` (port of the TS
    ``provider.stream !== undefined`` guard) and return the bound method."""
    stream_fn = getattr(provider, "stream", None)
    assert callable(stream_fn), f'provider "{name}" does not implement stream()'
    return stream_fn


def _recording_client(
    handler: Callable[[httpx2.Request], httpx2.Response],
) -> tuple[httpx2.AsyncClient, list[httpx2.Request]]:
    """An ``AsyncClient`` over a ``MockTransport`` that records every request
    (the ``makeRecordingFetch`` analog). The handler returns the scripted
    response; the recorded requests are returned for wire-body inspection."""
    calls: list[httpx2.Request] = []

    def record(request: httpx2.Request) -> httpx2.Response:
        request.read()  # materialise `.content` for body inspection
        calls.append(request)
        return handler(request)

    return httpx2.AsyncClient(transport=httpx2.MockTransport(record)), calls


def _serve_recorded(recorded: RecordedResponse) -> httpx2.Response:
    """Build the ``httpx2.Response`` for a recorded native response."""
    headers = dict(recorded.headers) if recorded.headers else {}
    if recorded.body is None:
        return httpx2.Response(recorded.status, headers=headers or None)
    if isinstance(recorded.body, str):
        return httpx2.Response(
            recorded.status,
            headers={"content-type": "application/json", **headers},
            content=recorded.body,
        )
    return httpx2.Response(recorded.status, headers=headers or None, json=recorded.body)


def _sse_response(body: str) -> httpx2.Response:
    return httpx2.Response(
        200, headers={"content-type": "text/event-stream"}, content=body.encode("utf-8")
    )


def _request_body(request: httpx2.Request) -> dict[str, Any]:
    parsed: Any = json.loads(request.content)
    if not isinstance(parsed, dict):  # pragma: no cover - defensive
        raise AssertionError("request body should be a JSON object")
    return cast("dict[str, Any]", parsed)


async def _run_chat(
    make_provider: ProviderFactory, response_body: dict[str, Any], request: ChatRequest
) -> tuple[ChatResponse, list[httpx2.Request]]:
    """Serve ``response_body`` as a 200, run ``chat``, return ``(response, calls)``."""
    client, calls = _recording_client(
        lambda _req: _serve_recorded(RecordedResponse(status=200, body=response_body))
    )
    async with client:
        response = await make_provider(client).chat(request, _make_ctx())
    return response, calls


async def _capture_error(
    name: str,
    make_provider: ProviderFactory,
    recorded: RecordedResponse,
    request: ChatRequest,
    case: str,
) -> RouterErrorData:
    """Serve ``recorded``, run ``chat``, return the raised ``RouterError.data``."""
    client, _calls = _recording_client(lambda _req: _serve_recorded(recorded))
    async with client:
        try:
            await make_provider(client).chat(request, _make_ctx())
        except RouterError as exc:
            return exc.data
    raise AssertionError(f'{name}: expected a RouterError for negative case "{case}"')


def _assert_expected_error(actual: RouterErrorData, case: NegativeCase) -> None:
    expected = case.expected
    assert actual.kind == expected.kind
    assert getattr(actual, "subkind", None) == expected.subkind
    if "status_code" in expected.model_fields_set:
        assert getattr(actual, "status_code", None) == expected.status_code
    if "retry_after_ms" in expected.model_fields_set:
        assert getattr(actual, "retry_after_ms", None) == expected.retry_after_ms


def _assert_partial_response(response: ChatResponse, expected: dict[str, Any]) -> None:
    """Port of ``assertPartialResponseMatch`` — assert only the pinned fields."""
    if "text" in expected:
        assert response.text == expected["text"]
    if "finishReason" in expected:
        assert response.finish_reason == expected["finishReason"]
    if "provider" in expected:
        assert response.provider == expected["provider"]
    if "model" in expected:
        assert response.model == expected["model"]
    usage = expected.get("usage")
    if isinstance(usage, dict):
        usage_map: dict[str, Any] = cast("dict[str, Any]", usage)
        if "inputTokens" in usage_map:
            assert response.usage.input_tokens == usage_map["inputTokens"]
        if "outputTokens" in usage_map:
            assert response.usage.output_tokens == usage_map["outputTokens"]
        if "totalTokens" in usage_map:
            assert response.usage.total_tokens == usage_map["totalTokens"]


# ── Per-capability runners (generic; port of the _test-suite runners) ─────────


async def run_base(name: str, make_provider: ProviderFactory, fixtures: BaseFixtures) -> None:
    """Base contract — every provider. Non-streaming round-trip + the closed
    error taxonomy (port of ``run-base-contract.ts``)."""
    request = _chat_request(fixtures.basic_request)

    # Invariant 1 + 1b: the wire body carries the model + message count, and
    # subset-matches the recorded native request.
    response, calls = await _run_chat(make_provider, fixtures.basic_native_response, request)
    assert len(calls) == 1
    sent = _request_body(calls[0])
    if fixtures.model_in_wire_body:
        assert sent.get("model") == fixtures.basic_request["model"]
    sent_messages = sent.get(fixtures.wire_messages_key)
    assert isinstance(sent_messages, list), (
        f'wire body should carry a "{fixtures.wire_messages_key}" array'
    )
    assert len(cast("list[Any]", sent_messages)) == len(fixtures.basic_request["messages"])
    assert_json_subset(sent, fixtures.basic_native_request)

    # Invariant 2: fromNative populates usage.inputTokens > 0 + the pinned fields.
    assert response.usage.input_tokens > 0, (
        f"expected usage.inputTokens > 0, got {response.usage.input_tokens}"
    )
    _assert_partial_response(response, fixtures.basic_expected_response)

    # Invariant 3: 401 → Provider.Authentication (statusCode 401).
    auth = await _capture_error(
        name,
        make_provider,
        fixtures.auth401.response,
        request,
        fixtures.auth401.case,
    )
    assert isinstance(auth, ProviderErrorData)
    _assert_expected_error(auth, fixtures.auth401)

    # Invariant 4: 429 + Retry-After → Provider.RateLimit with retryAfterMs.
    rate_limit = await _capture_error(
        name,
        make_provider,
        fixtures.rate_limit_429.response,
        request,
        fixtures.rate_limit_429.case,
    )
    assert isinstance(rate_limit, ProviderErrorData)
    _assert_expected_error(rate_limit, fixtures.rate_limit_429)

    # Invariant 5: context-overflow-shaped 400 → Provider.ContextWindowExceeded.
    overflow = await _capture_error(
        name,
        make_provider,
        fixtures.context_overflow.response,
        request,
        fixtures.context_overflow.case,
    )
    assert isinstance(overflow, ProviderErrorData)
    _assert_expected_error(overflow, fixtures.context_overflow)

    # Invariant 5b: an untyped 400 stays a bad request, whatever its prose.
    if fixtures.untyped_bad_request is not None:
        untyped = await _capture_error(
            name,
            make_provider,
            fixtures.untyped_bad_request.response,
            request,
            fixtures.untyped_bad_request.case,
        )
        assert isinstance(untyped, ProviderErrorData)
        _assert_expected_error(untyped, fixtures.untyped_bad_request)

    # Invariant 6: every declared capability has its required strategy method
    # (the createRouter backstop, asserted at the provider layer).
    async with httpx2.AsyncClient(base_url="http://contract-probe.invalid") as probe:
        validate_provider_capabilities(make_provider(probe))

    # Invariant 7: chat does not mutate the input request (the canonical IR is a
    # frozen pydantic model — accidental mutation would raise; we additionally
    # assert deep-equality before/after).
    before = request.model_dump()
    await _run_chat(make_provider, fixtures.basic_native_response, request)
    assert request.model_dump() == before


async def run_vision(name: str, make_provider: ProviderFactory, fixtures: VisionFixtures) -> None:
    """Vision — image bytes become base64 on the wire (port of
    ``run-vision-contract.ts``)."""
    request = _chat_request(fixtures.image_bytes_request)
    _response, calls = await _run_chat(make_provider, fixtures.image_bytes_native_response, request)
    body_text = calls[0].content.decode("utf-8")
    assert '"data":{}' not in body_text, (
        "wire body contains an empty {} where bytes should have been — translator "
        "failed to base64-encode"
    )
    marker = re.compile(fixtures.base64_wire_marker)
    assert marker.search(body_text), (
        f"wire body should contain a base64 marker matching {fixtures.base64_wire_marker}"
    )


async def run_streaming(
    name: str, make_provider: ProviderFactory, fixtures: StreamingFixtures
) -> None:
    """Streaming — happy-path deltas, cancellation tears down, mid-stream errors
    propagate (port of ``run-streaming-contract.ts``)."""
    request = _chat_request(fixtures.basic_request)

    # Invariant: stream yields text-bearing ChatDeltas.
    client, _calls = _recording_client(
        lambda _req: _sse_response(fixtures.basic_streaming_sse_body)
    )
    async with client:
        stream_fn = _require_stream(name, make_provider(client))
        deltas: list[Any] = []
        async with aclosing(stream_fn(request, _make_ctx())) as stream:
            async for delta in stream:
                deltas.append(delta)
    assert len(deltas) > 0, "expected ≥1 delta from stream"
    assert any(isinstance(d.text, str) and len(d.text) > 0 for d in deltas), (
        "expected at least one delta with non-empty text"
    )

    # Invariant: cancellation tears the stream down — it must NOT keep draining
    # the buffered body. We abort after the first delta; a provider that ignores
    # the cancel token would keep yielding (and fail this assertion).
    client2, _ = _recording_client(lambda _req: _sse_response(fixtures.basic_streaming_sse_body))
    async with client2:
        stream_fn2 = _require_stream(name, make_provider(client2))
        ctx2 = _make_ctx()
        first_seen = False
        yielded_after_abort = 0
        threw = False
        try:
            async with aclosing(stream_fn2(request, ctx2)) as stream:
                async for _delta in stream:
                    if first_seen:
                        yielded_after_abort += 1
                        if yielded_after_abort > 50:  # runaway guard
                            break
                    else:
                        first_seen = True
                        ctx2.cancel.abort()
        except RouterError:
            threw = True
        assert threw or yielded_after_abort == 0, (
            "aborting mid-stream must tear the stream down (surface an error or stop "
            "immediately) — a provider that ignores the cancel token would keep draining"
        )

    # Invariant: a mid-stream error surfaces through the iterator after ≥1 delta.
    client3, _ = _recording_client(lambda _req: _sse_response(fixtures.mid_stream_error_sse_body))
    async with client3:
        stream_fn3 = _require_stream(name, make_provider(client3))
        seen: list[Any] = []
        caught: RouterError | None = None
        try:
            async with aclosing(stream_fn3(request, _make_ctx())) as stream:
                async for delta in stream:
                    seen.append(delta)
        except RouterError as exc:
            caught = exc
        assert caught is not None, "expected mid-stream error to propagate to the iterator"
        assert len(seen) >= 1, "expected ≥1 delta before the error fixture triggers"
        # When the vector pins the classified result, assert it
        # byte-exactly — mid-stream sites drop upstream prose for a fixed
        # client-authored string, and every port must emit the SAME string.
        expected = fixtures.mid_stream_error_expected
        if expected is not None:
            data = caught.data.model_dump(by_alias=True)
            assert data.get("subkind") == expected["subkind"], (
                "mid-stream error subkind diverged from the vector"
            )
            assert data.get("message") == expected["message"], (
                "mid-stream error message diverged from the vector pin"
            )


async def run_tool_streaming(
    name: str, make_provider: ProviderFactory, fixtures: ToolStreamingFixtures
) -> None:
    """Tool streaming — tool_call deltas accumulate by call id (port of
    ``run-tool-streaming-contract.ts``)."""
    request = _chat_request(fixtures.basic_request)
    client, _calls = _recording_client(
        lambda _req: _sse_response(fixtures.tool_call_streaming_sse_body)
    )
    tool_deltas: list[ToolCallDelta] = []
    accumulator = new_stream_accumulator()
    async with client:
        stream_fn = _require_stream(name, make_provider(client))
        async with aclosing(stream_fn(request, _make_ctx())) as stream:
            async for delta in stream:
                accumulator.accumulate(delta)
                if delta.tool_call_delta is not None:
                    tool_deltas.append(delta.tool_call_delta)

    assert len(tool_deltas) >= 2, "expected ≥2 tool-call delta fragments"
    first = tool_deltas[0]
    assert first.id is not None, "first fragment must carry the call id"
    assert first.name is not None, "first fragment must carry the function name"
    later = tool_deltas[1:]
    assert any(isinstance(frag.arguments_chunk, str) for frag in later), (
        "later fragments should contribute argumentsChunk content"
    )
    assembled = "".join(frag.arguments_chunk or "" for frag in tool_deltas)
    try:
        json.loads(assembled)
    except (ValueError, TypeError) as exc:
        raise AssertionError(f"reassembled arguments must be valid JSON; got {assembled}") from exc

    # When the fixture pins expectedToolCalls, drive the FULL delta stream through
    # the real stream accumulator and assert the materialized tool calls — this is
    # the pin that locks the streaming ToolCallDelta.signature →
    # ToolCall.signature path (Google). Every non-Google extractor never emits a
    # signature, so `signature` stays None there.
    if fixtures.expected_tool_calls is not None:
        got = [
            {
                "id": c.id,
                "name": c.name,
                "arguments": c.arguments,
                **({} if c.signature is None else {"signature": c.signature}),
            }
            for c in accumulator.snapshot().tool_calls
        ]
        want = [
            {
                "id": c.id,
                "name": c.name,
                "arguments": c.arguments,
                **({} if c.signature is None else {"signature": c.signature}),
            }
            for c in fixtures.expected_tool_calls
        ]
        assert got == want, f"accumulated tool calls diverged from fixture: {got} != {want}"


async def run_structured_output(
    name: str, make_provider: ProviderFactory, fixtures: StructuredOutputFixtures
) -> None:
    """Structured output — schema reaches the wire; response round-trips as
    JSON-in-text with no leaked tool calls (port of
    ``run-structured-output-contract.ts``)."""
    request = _chat_request(fixtures.structured_request)

    # Invariant 1: the response-format schema reaches the native request body.
    response, calls = await _run_chat(make_provider, fixtures.structured_native_response, request)
    sent = _request_body(calls[0])
    assert_schema_subset(sent, fixtures.structured_native_request)

    # Invariant 2: structured output round-trips as JSON-parseable text and reads
    # as an ordinary completed turn (no leaked tool calls).
    try:
        parsed: Any = json.loads(response.text)
    except (ValueError, TypeError) as exc:
        raise AssertionError(
            f"response.text is not valid JSON (structured() would throw): {exc} — "
            f"got {response.text!r}"
        ) from exc
    assert parsed == fixtures.expected_parsed, "parsed structured output diverged from fixture"
    assert len(response.tool_calls) == 0, "structured output must not leak tool calls to the caller"
    assert response.finish_reason == "stop", "structured output should present as a completed turn"

    # Invariant 3: the structured request is not mutated.
    before = request.model_dump()
    await _run_chat(make_provider, fixtures.structured_native_response, request)
    assert request.model_dump() == before


async def run_multiple_system_messages(
    name: str, make_provider: ProviderFactory, fixtures: MultipleSystemMessagesFixtures
) -> None:
    """Multiple system messages survive translation to the wire (port of
    ``run-multiple-system-messages-contract.ts``)."""
    request = _chat_request(fixtures.multi_system_request)
    _response, calls = await _run_chat(
        make_provider, fixtures.multi_system_native_response, request
    )
    sent = _request_body(calls[0])
    assert_json_subset(sent, fixtures.multi_system_native_request)


async def run_parallel_tool_calls(
    name: str, make_provider: ProviderFactory, fixtures: ParallelToolCallsFixtures
) -> None:
    """All tool calls from a single assistant turn are surfaced, order-preserving
    (port of ``run-parallel-tool-calls-contract.ts``)."""
    request = _chat_request(fixtures.tool_call_request)
    response, _calls = await _run_chat(
        make_provider, fixtures.parallel_tool_calls_native_response, request
    )
    got = [{"id": c.id, "name": c.name, "arguments": c.arguments} for c in response.tool_calls]
    expected = [
        {"id": c.id, "name": c.name, "arguments": c.arguments} for c in fixtures.expected_tool_calls
    ]
    assert len(got) == len(expected), (
        f"expected {len(expected)} tool calls, got {len(got)} "
        "(provider may be returning only the first)"
    )
    assert got == expected, "parsed tool calls diverged from fixture"


async def run_reasoning(
    name: str, make_provider: ProviderFactory, fixtures: ReasoningFixtures
) -> None:
    """Reasoning config reaches the wire; response surfaces reasoning into the
    canonical fields (port of ``run-reasoning-contract.ts``)."""
    request = _chat_request(fixtures.reasoning_request)

    # Invariant 1: reasoning config reaches the native request body.
    _response, calls = await _run_chat(make_provider, fixtures.reasoning_native_response, request)
    sent = _request_body(calls[0])
    assert_json_subset(sent, fixtures.reasoning_native_request)

    # Invariant 2: response surfaces reasoning into the canonical fields.
    response, _calls = await _run_chat(make_provider, fixtures.reasoning_native_response, request)
    exp = fixtures.expected_reasoning
    pinned = exp.model_fields_set
    if "reasoning" in pinned:
        assert response.reasoning == exp.reasoning, "canonical reasoning text diverged from fixture"
    if "reasoning_signature" in pinned:
        assert response.reasoning_signature == exp.reasoning_signature
    if "reasoning_output_tokens" in pinned:
        assert response.usage.reasoning_output_tokens == exp.reasoning_output_tokens
    if "output_tokens" in pinned:
        assert response.usage.output_tokens == exp.output_tokens
    assert pinned & {
        "reasoning",
        "reasoning_signature",
        "reasoning_output_tokens",
        "output_tokens",
    }, "expectedReasoning must pin at least one canonical field (text, signature, or tokens)"

    # Universal OpenAI-compatible usage invariants: reasoning tokens ⊆ output
    # tokens, and total == input + output (output incl. reasoning).
    usage = response.usage
    if usage.reasoning_output_tokens is not None:
        assert usage.reasoning_output_tokens <= usage.output_tokens, (
            f"reasoning tokens ({usage.reasoning_output_tokens}) must be ≤ output tokens "
            f"({usage.output_tokens})"
        )
    assert usage.total_tokens == usage.input_tokens + usage.output_tokens, (
        "total tokens must equal input + output (output incl. reasoning)"
    )


async def run_cache_control(
    name: str, make_provider: ProviderFactory, fixtures: CacheControlFixtures
) -> None:
    """Cache-control hints — applyCacheBreakpoints is pure, and its hints reach
    the wire (absent before, present after) (port of
    ``run-cache-control-contract.ts``)."""
    request = _chat_request(fixtures.cacheable_request)

    # Invariant 1: applyCacheBreakpoints is pure and returns a NEW hinted request.
    async with httpx2.AsyncClient(base_url="http://contract-probe.invalid") as probe:
        apply = getattr(make_provider(probe), "apply_cache_breakpoints", None)
        assert callable(apply), (
            "provider declaring cacheControlHints must expose apply_cache_breakpoints()"
        )
        hinted = apply(request)
        assert hinted is not request, (
            "apply_cache_breakpoints should return a NEW request carrying the hints"
        )

    # Invariant 2: markers absent without applyCacheBreakpoints...
    before_client, before_calls = _recording_client(
        lambda _req: _serve_recorded(
            RecordedResponse(status=200, body=fixtures.cacheable_native_response)
        )
    )
    async with before_client:
        await make_provider(before_client).chat(request, _make_ctx())
    before_text = before_calls[0].content.decode("utf-8")
    for marker in fixtures.expected_wire_markers:
        assert marker not in before_text, (
            f'wire marker "{marker}" should be ABSENT without apply_cache_breakpoints'
        )

    # ...and present after.
    after_client, after_calls = _recording_client(
        lambda _req: _serve_recorded(
            RecordedResponse(status=200, body=fixtures.cacheable_native_response)
        )
    )
    async with after_client:
        provider = make_provider(after_client)
        apply_after = getattr(provider, "apply_cache_breakpoints", None)
        assert callable(apply_after)
        await provider.chat(apply_after(request), _make_ctx())
    after_text = after_calls[0].content.decode("utf-8")
    for marker in fixtures.expected_wire_markers:
        assert marker in after_text, (
            f'wire marker "{marker}" should be PRESENT after apply_cache_breakpoints'
        )


def _assert_inline_bytes_encoded(
    body_text: str, marker: str | None, *, require_marker: bool = True
) -> None:
    """Inline bytes reach the wire as base64 text, never as a serialized byte
    object or byte array."""
    assert '"data":{}' not in body_text, (
        "wire body contains an empty {} where inline bytes should have been"
    )
    assert '"data":[' not in body_text, (
        "wire body contains a byte array where base64 text should have been"
    )
    if marker is not None and require_marker:
        assert re.search(marker, body_text), (
            f"wire body should contain a base64 marker matching {marker}"
        )


async def run_tool_result_images(
    name: str,
    make_provider: ProviderFactory,
    fixtures: ToolResultImagesFixtures,
    basic_native_response: dict[str, Any],
) -> None:
    """Each case's array-form tool result reaches the wire as the vector pins
    it (port of ``run-tool-result-images-contract.ts``). The vectors carry no
    response, so the base response answers."""
    for case in fixtures.cases:
        request = _chat_request(case.request)
        _response, calls = await _run_chat(make_provider, basic_native_response, request)
        assert len(calls) == 1, f"{name}/{case.name}: expected one upstream request"
        assert_json_subset(_request_body(calls[0]), case.native_request_subset)
        _assert_inline_bytes_encoded(calls[0].content.decode("utf-8"), fixtures.base64_wire_marker)


async def run_tool_call_signature(
    name: str, make_provider: ProviderFactory, fixtures: ToolCallSignatureFixtures
) -> None:
    """A call's thought signature decodes onto ``ToolCall.signature`` and is
    re-emitted beside its ``functionCall`` (port of
    ``run-tool-call-signature-contract.ts``)."""
    request = _chat_request(fixtures.request)
    response, calls = await _run_chat(make_provider, fixtures.native_response, request)
    got = [
        {
            "id": c.id,
            "name": c.name,
            "arguments": c.arguments,
            **({} if c.signature is None else {"signature": c.signature}),
        }
        for c in response.tool_calls
    ]
    want = [
        {
            "id": c.id,
            "name": c.name,
            "arguments": c.arguments,
            **({} if c.signature is None else {"signature": c.signature}),
        }
        for c in fixtures.expected_tool_calls
    ]
    assert got == want, f"{name}: decoded tool calls (incl. signature) diverged from fixture"
    assert_json_subset(_request_body(calls[0]), fixtures.native_request_subset)


async def run_video(
    name: str,
    make_provider: ProviderFactory,
    fixtures: VideoFixtures,
    basic_native_response: dict[str, Any],
) -> None:
    """Each video case reaches the wire as the vector pins it, through the
    public ``chat()`` path (port of ``run-video-contract.ts``)."""
    for case in fixtures.cases:
        request = _chat_request(case.request)
        _response, calls = await _run_chat(make_provider, basic_native_response, request)
        assert len(calls) == 1, f"{name}/{case.name}: expected one upstream request"
        body_text = calls[0].content.decode("utf-8")
        assert_json_subset(_request_body(calls[0]), case.native_request_subset)
        _assert_inline_bytes_encoded(
            body_text, fixtures.base64_wire_marker, require_marker="inlineData" in body_text
        )
