"""Stream runner (port of internal/run-stream-call.ts).

An `async def … yield` generator mirroring `runStreamCall`. v0.1 stream policy:

* **NO retry-within-route.** Stream errors don't consume a retry budget; they
  trigger failover instead.
* **Failover across routes ONLY before the first delta yields.** Once even one
  delta reaches the consumer, errors propagate via the iterator (partial output;
  restarting at the head would be incoherent).
* **Cache hit** synthesizes a single-delta stream (cached tool-calls first as
  `tool_call_delta`s, then the terminal delta) so a `for await` consumer sees
  text + finishReason + usage, then closes.

Cleanup contract (the consumer-drop invariant):

* The `on_stream_end` trio (hooks → observer → sink, with the REAL accumulated
  counters, third-party errors swallowed) lives in the generator's `finally:` so
  it runs on natural close, on in-generator error, AND on consumer `aclose()`
  (`GeneratorExit` injected at the suspended `yield`) — all inline-awaited.
* **Completion (`on_completion` + the response sink) sits AFTER the loop/finally**
  so an `aclose()` runs the trio but the `GeneratorExit` then propagates out and
  the completion code is SKIPPED — exactly matching the TS `finally`-then-completion
  ordering. The generator is `aclose`-safe; `stream_text`/`collect_text` (a later
  stream_utils slice) close it deterministically.
"""

from __future__ import annotations

import asyncio
import inspect
import json
from collections.abc import AsyncIterable, AsyncIterator, Awaitable, Callable, Sequence
from typing import TYPE_CHECKING, cast

from tokedex.core import observers as obs
from tokedex.core._internal.runner_shared import (
    epoch_ms,
    error_to_data,
    fanout_observers,
    generate_request_id,
    prepare_attempt,
    project_to_sink,
    raise_route_failure,
)
from tokedex.core.errors import (
    AttemptData,
    ConfigurationError,
    ConfigurationErrorData,
    RouterErrorData,
    materialize_router_error,
)
from tokedex.core.hooks import (
    StreamState,
    apply_chunk_hooks,
)
from tokedex.core.provider import CancelToken, FidelityAdmissionVeto, RequestContext
from tokedex.core.provider_utils.stream_accumulator import (
    new_stream_accumulator,
    snapshot_to_chat_response,
)
from tokedex.core.retry import is_terminal_failure
from tokedex.core.sinks import Sink, StreamChunkEvent, safe_sink_invoke, sink_warn
from tokedex.core.types import ChatDelta, ChatResponse, ToolCallDelta

if TYPE_CHECKING:
    from tokedex.core.router import Route, TokedexRouter
    from tokedex.core.stream import StreamCallOptions
    from tokedex.core.types import ChatRequest


_STREAM_CHUNK_SINK_BUFFER_SIZE = 64


async def run_stream_call(
    router: TokedexRouter,
    initial_request: ChatRequest,
    opts: StreamCallOptions,
    *,
    on_final_response: Callable[[ChatResponse], None] | None = None,
) -> AsyncIterator[ChatDelta]:
    """Run a stream call through the route loop (port of `runStreamCall`)."""
    request_id = (
        opts.request_id_override if opts.request_id_override is not None else generate_request_id()
    )
    cancel = opts.cancel if opts.cancel is not None else CancelToken()

    attempts: list[AttemptData] = []
    request: ChatRequest = initial_request
    route_index = 0
    distinct_routes_attempted = 0
    last_attempted_route_index = -1

    while route_index < len(router.routes):
        if route_index != last_attempted_route_index:
            distinct_routes_attempted += 1
            last_attempted_route_index = route_index
        current = await prepare_attempt(
            router,
            request,
            route_index=route_index,
            number=0,
            request_id=request_id,
            cancel=cancel,
            tags=opts.tags,
        )
        route, ctx, prepared = current.route, current.ctx, current.prepared
        started_ms = current.started_ms
        cached = await current.cache()
        if cached is not None:
            # Built once; reused for the post-yield sink projection. Unlike the
            # chat path the observer fanout and sink emission are NOT adjacent —
            # the cached deltas yield BETWEEN them (observer fires before the
            # consumer sees anything; the sink onResponse fires after the stream
            # is fully drained). So this stays split, preserving observable timing.
            cache_event = obs.CacheLookupEvent(
                **current.lifecycle(),
                response=cached,
            )
            fanout_observers(router.observers, cache_event)
            # Emit cached tool-calls as toolCallDeltas BEFORE the terminal delta —
            # else a cached tool-calling response silently becomes "model stopped".
            for index, call in enumerate(cached.tool_calls):
                yield ChatDelta(
                    tool_call_delta=ToolCallDelta(
                        index=index,
                        id=call.id,
                        name=call.name,
                        arguments_chunk=json.dumps(call.arguments, separators=(",", ":")),
                        # Propagate a cached per-call thought signature so a signed
                        # Gemini response served from cache via the streaming path
                        # keeps its signature (parity with the live stream). `None`
                        # when unset → the synthesized delta is byte-identical to
                        # before for every unsigned replay.
                        signature=call.signature,
                    )
                )
            yield ChatDelta(
                text=cached.text,
                reasoning=cached.reasoning,
                finish_reason=cached.finish_reason,
                usage=cached.usage,
            )
            # Mirror the chat-path cache-hit sink emission (durationMs:0) so cached
            # stream responses don't disappear from observability. No on_completion.
            invoke = project_to_sink(cache_event, route=route, request_model=prepared.model)
            if invoke is not None:
                await safe_sink_invoke(router.sinks, invoke)
            if on_final_response is not None:
                on_final_response(cached)
            return

        # Provider must declare `streaming` AND implement stream(). createRouter's
        # backstop caught the no-method case; this guards the no-capability case.
        provider_stream = getattr(route.provider, "stream", None)
        if not callable(provider_stream):
            raise ConfigurationError(
                ConfigurationErrorData(
                    subkind="InvalidConfig",
                    message=(
                        f'Provider "{route.provider.name}" does not implement stream() — '
                        'declare the "streaming" capability and add the method'
                    ),
                )
            )

        await current.start()

        # ── on_stream_start → initial state ─────────────────────────────────
        state: StreamState = {}
        for start_hook in router.hooks.on_stream_start:
            patch = start_hook(prepared, ctx)
            if inspect.isawaitable(patch):
                patch = await patch
            if patch is not None:
                state = {**state, **patch}

        # ── observer + sink: stream-start (after on_stream_start hooks) ─────
        fanout_observers(
            router.observers,
            obs.StreamStartEvent(
                **current.lifecycle(),
            ),
        )
        await _emit_stream_start(
            router.sinks, request_id, route, prepared.model, current.started_iso
        )

        yielded_at_least_one = False
        error_data: RouterErrorData | None = None
        accumulator = new_stream_accumulator()
        chunk_count = 0
        text_chars = 0
        reasoning_chars = 0
        tool_argument_chars = 0
        time_to_first_chunk_ms: float | None = None
        time_to_first_token_ms: float | None = None
        chunk_sink_queue: asyncio.Queue[StreamChunkEvent | None] | None = None
        chunk_sink_worker: asyncio.Task[None] | None = None
        if router.sinks:
            chunk_sink_queue = asyncio.Queue(maxsize=_STREAM_CHUNK_SINK_BUFFER_SIZE)
            chunk_sink_worker = asyncio.create_task(
                _deliver_stream_chunks(router.sinks, chunk_sink_queue),
                name="tokedex-stream-chunk-sinks",
            )

        stream_iterators: list[AsyncIterator[ChatDelta]] = []
        try:
            # Open the provider stream lazily — the request fires on first iter.
            # `stream` is an optional, capability-gated method discovered via
            # getattr (not on the Provider protocol), so its call type is opaque.
            upstream: AsyncIterable[ChatDelta] = cast(
                "AsyncIterable[ChatDelta]",
                provider_stream(
                    prepared,
                    RequestContext(
                        cancel=cancel,
                        fidelity=opts.fidelity,
                        admit_fidelity=opts.admit_fidelity,
                        prompt_cache_scope=opts.prompt_cache_scope,
                    ),
                ),
            )
            # ── on_stream_transform chain (stream → stream) ─────────────────
            stream_iter = _track_stream_iterator(stream_iterators, upstream)
            for transform in router.hooks.on_stream_transform:
                transformed = transform(stream_iter, state, ctx)
                stream_iter = _track_stream_iterator(stream_iterators, transformed)

            # ── per-chunk: on_chunk chain → accumulate POST-on_chunk → yield ─
            async for raw_delta in stream_iter:
                deltas, state = await apply_chunk_hooks(
                    raw_delta, state, ctx, router.hooks.on_chunk
                )
                for delta in deltas:
                    yielded_at_least_one = True
                    accumulator.accumulate(delta)
                    elapsed_ms = epoch_ms() - started_ms
                    text_delta_chars = len(delta.text) if delta.text is not None else 0
                    reasoning_delta_chars = (
                        len(delta.reasoning) if delta.reasoning is not None else 0
                    )
                    tool_argument_delta_chars = (
                        len(delta.tool_call_delta.arguments_chunk)
                        if delta.tool_call_delta is not None
                        and delta.tool_call_delta.arguments_chunk is not None
                        else 0
                    )
                    if time_to_first_chunk_ms is None:
                        time_to_first_chunk_ms = elapsed_ms
                    if time_to_first_token_ms is None and (
                        text_delta_chars > 0
                        or reasoning_delta_chars > 0
                        or tool_argument_delta_chars > 0
                    ):
                        time_to_first_token_ms = elapsed_ms
                    chunk_count += 1
                    text_chars += text_delta_chars
                    reasoning_chars += reasoning_delta_chars
                    tool_argument_chars += tool_argument_delta_chars
                    # ── observer: chunk (POST-on_chunk, what the consumer sees) ─
                    fanout_observers(
                        router.observers,
                        obs.ChunkEvent(
                            **current.lifecycle(),
                            delta=delta,
                        ),
                    )
                    if chunk_sink_queue is not None:
                        await chunk_sink_queue.put(
                            StreamChunkEvent(
                                request_id=request_id,
                                provider=route.provider.name,
                                model=prepared.model,
                                chunk_index=chunk_count - 1,
                                elapsed_ms=elapsed_ms,
                                text_delta_chars=text_delta_chars,
                                reasoning_delta_chars=reasoning_delta_chars,
                                tool_argument_delta_chars=tool_argument_delta_chars,
                                has_finish_reason=delta.finish_reason is not None,
                                has_usage=delta.usage is not None,
                            )
                        )
                    yield delta
        except FidelityAdmissionVeto as exc:
            if isinstance(exc.vetoed, BaseException):
                raise exc.vetoed
            raise
        except Exception as exc:  # noqa: BLE001 — classify any stream throw
            error_data = error_to_data(exc, route)
        finally:
            try:
                await _close_stream_iterators(stream_iterators)
                # on_stream_end ALWAYS fires — natural close, error, or aclose().
                # Errors here are swallowed (observation-only).
                for end_hook in router.hooks.on_stream_end:
                    try:
                        end_result = end_hook(state, ctx)
                        if inspect.isawaitable(end_result):
                            await end_result
                    except Exception as hook_exc:  # noqa: BLE001 — observation only
                        sink_warn("[tokedex] onStreamEnd hook threw — suppressed:", hook_exc)
                # ── observer: stream-end (canonical: fires BEFORE completion) ───
                fanout_observers(
                    router.observers,
                    obs.StreamEndEvent(
                        **current.lifecycle(),
                    ),
                )
            finally:
                if chunk_sink_queue is not None and chunk_sink_worker is not None:
                    await _finish_stream_chunk_delivery(chunk_sink_queue, chunk_sink_worker)
            await _emit_stream_end(
                router.sinks,
                request_id=request_id,
                route=route,
                model=prepared.model,
                duration_ms=epoch_ms() - started_ms,
                chunk_count=chunk_count,
                text_chars=text_chars,
                reasoning_chars=reasoning_chars,
                tool_argument_chars=tool_argument_chars,
                time_to_first_chunk_ms=time_to_first_chunk_ms,
                time_to_first_token_ms=time_to_first_token_ms,
                error=error_data,
            )

        if error_data is None:
            # Happy path — stream closed naturally. Synthesize a ChatResponse from
            # the accumulator (POST-on_chunk), run on_completion, emit on_response.
            duration_ms = epoch_ms() - started_ms
            assembled = snapshot_to_chat_response(
                accumulator.snapshot(),
                id=request_id,
                provider=route.provider.name,
                model=prepared.model,
            )
            final_assembled = await current.complete(assembled, duration_ms)
            if on_final_response is not None:
                on_final_response(final_assembled)
            return

        # ── error path: record + emit ───────────────────────────────────────
        error_duration_ms = epoch_ms() - started_ms
        await current.record_failure(error_data, error_duration_ms, attempts)

        if is_terminal_failure(error_data):
            raise materialize_router_error(error_data)

        # Post-yield error → can't failover; throw to the consumer immediately.
        if yielded_at_least_one:
            raise materialize_router_error(error_data)

        # Pre-yield error → failover to the next route. v0.1: no retry-within-route
        # (retryable + non-retryable both failover). Seed from initial_request.
        route_index += 1
        request = initial_request

    # Loop exited — every route's stream open failed before yielding a delta.
    raise_route_failure(attempts, distinct_routes_attempted, streaming=True)


def _track_stream_iterator(
    tracked: list[AsyncIterator[ChatDelta]],
    stream: AsyncIterable[ChatDelta],
) -> AsyncIterator[ChatDelta]:
    iterator = aiter(stream)
    if all(iterator is not existing for existing in tracked):
        tracked.append(iterator)
    return iterator


async def _close_stream_iterators(iterators: Sequence[AsyncIterator[ChatDelta]]) -> None:
    for iterator in reversed(iterators):
        close = getattr(iterator, "aclose", None)
        if not callable(close):
            continue
        try:
            result = close()
            if inspect.isawaitable(result):
                await result
        except Exception as exc:  # cleanup must not mask the stream outcome
            sink_warn("[tokedex] stream iterator aclose threw — suppressed:", exc)


# ── stream sink emitters (presence-checked per the Sink.onX?.(…) analog) ────
# Stream start/end bracket a bounded, ordered chunk-delivery worker. Delivery only
# back-pressures the stream when its buffer is full, and stream-end drains it.
async def _emit_stream_start(
    sinks: Sequence[Sink],
    request_id: str,
    route: Route,
    model: str,
    started_iso: str,
) -> None:
    from tokedex.core.sinks import StreamStartEvent

    def invoke(sink: Sink) -> Awaitable[None] | None:
        fn = getattr(sink, "on_stream_start", None)
        if fn is None:
            return None
        return fn(
            StreamStartEvent(
                request_id=request_id,
                provider=route.provider.name,
                model=model,
                started_at=started_iso,
            )
        )

    await safe_sink_invoke(sinks, invoke)


async def _emit_stream_chunk(sinks: Sequence[Sink], event: StreamChunkEvent) -> None:
    def invoke(sink: Sink) -> Awaitable[None] | None:
        fn = getattr(sink, "on_stream_chunk", None)
        if fn is None:
            return None
        return fn(event)

    await safe_sink_invoke(sinks, invoke)


async def _deliver_stream_chunks(
    sinks: Sequence[Sink], queue: asyncio.Queue[StreamChunkEvent | None]
) -> None:
    while True:
        event = await queue.get()
        if event is None:
            return
        await _emit_stream_chunk(sinks, event)


async def _finish_stream_chunk_delivery(
    queue: asyncio.Queue[StreamChunkEvent | None], worker: asyncio.Task[None]
) -> None:
    try:
        await queue.put(None)
        await worker
    except Exception as exc:  # sink delivery must not change the request outcome
        sink_warn("[tokedex] stream chunk sink worker threw — suppressed:", exc)
    except BaseException:
        worker.cancel()
        await asyncio.gather(worker, return_exceptions=True)
        raise


async def _emit_stream_end(
    sinks: Sequence[Sink],
    *,
    request_id: str,
    route: Route,
    model: str,
    duration_ms: float,
    chunk_count: int,
    text_chars: int,
    reasoning_chars: int,
    tool_argument_chars: int,
    time_to_first_chunk_ms: float | None,
    time_to_first_token_ms: float | None,
    error: RouterErrorData | None,
) -> None:
    from tokedex.core.sinks import StreamEndEvent

    def invoke(sink: Sink) -> Awaitable[None] | None:
        fn = getattr(sink, "on_stream_end", None)
        if fn is None:
            return None
        return fn(
            StreamEndEvent(
                request_id=request_id,
                provider=route.provider.name,
                model=model,
                duration_ms=duration_ms,
                chunk_count=chunk_count,
                text_chars=text_chars,
                reasoning_chars=reasoning_chars,
                tool_argument_chars=tool_argument_chars,
                time_to_first_chunk_ms=time_to_first_chunk_ms,
                time_to_first_token_ms=time_to_first_token_ms,
                error=error,
            )
        )

    await safe_sink_invoke(sinks, invoke)
