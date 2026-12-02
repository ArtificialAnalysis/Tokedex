"""Hook chain fold + short-circuit + the on_chunk ChunkOutcome shapes.

Ports `internal/hooks.test.ts` (runHookChain threading + onError short-circuit)
and the `applyChunkHooks` / `consumeHookResult` behaviours from
`internal/run-stream-call.ts` — including the FOUR on_chunk return shapes (the
ChunkOutcome lesson from the Rust port).
"""

from __future__ import annotations

from collections.abc import Callable, Mapping

from tokedex.core.errors import ProviderErrorData, RouterErrorData
from tokedex.core.factories import EmptyResponsePatchOptions, empty_response_patch
from tokedex.core.hooks import (
    ChunkPatch,
    HookCtx,
    RespondDecision,
    RetryDecision,
    apply_chunk_hooks,
    first_non_none,
    run_hook_chain,
)
from tokedex.core.provider import CancelToken, Provider, RequestContext, define_provider
from tokedex.core.router import Route
from tokedex.core.types import (
    AssistantMessage,
    ChatDelta,
    ChatRequest,
    ChatResponse,
    Message,
    ToolCall,
    ToolMessage,
    Usage,
    UserMessage,
)


# ── helpers ─────────────────────────────────────────────────────────────────
async def _chat(_req: ChatRequest, _ctx: RequestContext) -> ChatResponse:
    return _ok("unused")


def _provider() -> Provider:
    return define_provider(name="fake", capabilities=[], chat=_chat)


def _ctx() -> HookCtx:
    provider = _provider()
    return HookCtx(
        provider=provider,
        cancel=CancelToken(),
        attempt=0,
        route=Route(provider=provider, model="m"),
        request_id="req_test",
    )


def _req(text: str = "hi") -> ChatRequest:
    messages: list[Message] = [UserMessage(content=text)]
    return ChatRequest(model="m", messages=messages)


def _ok(text: str) -> ChatResponse:
    return ChatResponse(
        id="r",
        provider="fake",
        model="m",
        text=text,
        tool_calls=[],
        finish_reason="stop",
        usage=Usage(input_tokens=1, output_tokens=1, total_tokens=2),
    )


def _err() -> RouterErrorData:
    return ProviderErrorData(
        subkind="ServerError",
        provider="fake",
        model="m",
        message="boom",
        status_code=500,
    )


# ── run_hook_chain (transform fold) ─────────────────────────────────────────
async def test_run_hook_chain_threads_each_output_into_the_next() -> None:
    def add1(n: int, _ctx: HookCtx) -> int:
        return n + 1

    async def double(n: int, _ctx: HookCtx) -> int:
        return n * 2

    def sub3(n: int, _ctx: HookCtx) -> int:
        return n - 3

    result = await run_hook_chain([add1, double, sub3], 10, _ctx())
    assert result == (10 + 1) * 2 - 3


async def test_run_hook_chain_returns_initial_when_empty() -> None:
    hooks: list[Callable[[str, HookCtx], str]] = []
    assert await run_hook_chain(hooks, "init", _ctx()) == "init"


def test_empty_response_patch_rewrites_blank_content() -> None:
    request = ChatRequest(
        model="m",
        messages=[UserMessage(content="   "), UserMessage(content="real prompt")],
    )

    result = empty_response_patch()(request, _ctx())

    assert isinstance(result, ChatRequest)
    assert result.messages[0].content == "(no text)"
    assert result.messages[1].content == "real prompt"


def test_empty_response_patch_preserves_tool_results_and_assistant_tool_calls() -> None:
    assistant = AssistantMessage(
        content="",
        tool_calls=[ToolCall(id="t1", name="lookup", arguments={})],
    )
    tool_result = ToolMessage(tool_call_id="t1", content="")
    request = ChatRequest(model="m", messages=[assistant, tool_result])

    result = empty_response_patch()(request, _ctx())

    assert result is request


def test_empty_response_patch_empty_always_and_custom_placeholder() -> None:
    request = ChatRequest(
        model="m",
        messages=[
            AssistantMessage(
                content="",
                tool_calls=[ToolCall(id="t1", name="lookup", arguments={})],
            )
        ],
    )

    result = empty_response_patch(
        EmptyResponsePatchOptions(mode="empty_always", placeholder="...")
    )(request, _ctx())

    assert isinstance(result, ChatRequest)
    assert result.messages[0].content == "..."


# ── first_non_none (short-circuit driver) ───────────────────────────────────
async def test_first_non_none_returns_first_and_short_circuits() -> None:
    calls: list[int] = []

    def h1() -> str | None:
        calls.append(1)
        return None

    def h2() -> str | None:
        calls.append(2)
        return "found"

    def h3() -> str | None:
        calls.append(3)
        raise AssertionError("downstream hook ran — short-circuit broken")

    result = await first_non_none([h1, h2, h3], lambda h: h())
    assert result == "found"
    assert calls == [1, 2]  # h3 never invoked


async def test_first_non_none_returns_none_when_all_none() -> None:
    def h() -> str | None:
        return None

    assert await first_non_none([h, h], lambda f: f()) is None


async def test_first_non_none_awaits_async_results() -> None:
    async def h1() -> str | None:
        return None

    async def h2() -> str | None:
        return "async-hit"

    result = await first_non_none([h1, h2], lambda f: f())
    assert result == "async-hit"


# ── onError decision composition (drives first_non_none) ────────────────────
async def test_on_error_chain_short_circuits_on_respond() -> None:
    ctx, err, req = _ctx(), _err(), _req()
    called: list[int] = []

    async def first(_e: RouterErrorData, _r: ChatRequest, _c: HookCtx) -> RespondDecision:
        called.append(1)
        return RespondDecision(response=_ok("recovered"))

    async def second(_e: RouterErrorData, _r: ChatRequest, _c: HookCtx) -> RespondDecision:
        called.append(2)
        raise AssertionError("downstream onError ran — short-circuit broken")

    result = await first_non_none([first, second], lambda h: h(err, req, ctx))
    assert isinstance(result, RespondDecision)
    assert result.response.text == "recovered"
    assert called == [1]


def test_retry_decision_carries_modified_request() -> None:
    modified = _req().model_copy(update={"temperature": 0.123})
    decision = RetryDecision(request=modified)
    assert decision.action == "retry"
    assert decision.request is not None
    assert decision.request.temperature == 0.123


def test_retry_decision_defaults_request_to_none() -> None:
    assert RetryDecision().request is None


# ── consume_hook_result: the four on_chunk shapes (sans None drop) ──────────
# ── apply_chunk_hooks: full pipeline incl. the None drop ────────────────────
async def test_apply_chunk_hooks_none_drops_the_delta() -> None:
    def drop(_d: ChatDelta, _s: object, _c: HookCtx) -> None:
        return None

    deltas, _ = await apply_chunk_hooks(ChatDelta(text="x"), {}, _ctx(), [drop])
    assert deltas == []


async def test_apply_chunk_hooks_replaces_and_expands() -> None:
    def expand(d: ChatDelta, _s: object, _c: HookCtx) -> list[ChatDelta]:
        return [d, ChatDelta(text="extra")]

    deltas, _ = await apply_chunk_hooks(ChatDelta(text="x"), {}, _ctx(), [expand])
    assert [d.text for d in deltas] == ["x", "extra"]


async def test_apply_chunk_hooks_threads_state_only_patch_to_next_hook() -> None:
    seen_state: dict[str, object] = {}

    def patch(_d: ChatDelta, _s: object, _c: HookCtx) -> ChunkPatch:
        return ChunkPatch(state={"flag": True})

    def reader(d: ChatDelta, s: Mapping[str, object], _c: HookCtx) -> ChatDelta:
        seen_state.update(s)
        return d

    deltas, state = await apply_chunk_hooks(ChatDelta(text="x"), {}, _ctx(), [patch, reader])
    # The original delta survived the state-only patch and reached `reader`,
    # which saw the threaded state.
    assert [d.text for d in deltas] == ["x"]
    assert state == {"flag": True}
    assert seen_state == {"flag": True}


async def test_apply_chunk_hooks_async_hook_supported() -> None:
    async def replace(_d: ChatDelta, _s: object, _c: HookCtx) -> ChatDelta:
        return ChatDelta(text="async")

    deltas, _ = await apply_chunk_hooks(ChatDelta(text="x"), {}, _ctx(), [replace])
    assert [d.text for d in deltas] == ["async"]
