//! The stream runner — port of `internal/run-stream-call.ts`.
//!
//! Produces a [`ChatStream`] (`Stream<Item = Result<ChatDelta, RouterError>>`)
//! via `async_stream::try_stream!`. v0.1 stream policy:
//! * **No retry-within-route.** Any stream error triggers failover, not retry.
//! * **Failover only before the first delta yields.** Once a delta has reached
//!   the consumer, an error propagates as a terminal `Err` (restarting at the
//!   head would be incoherent).
//! * **Cache hit** (`on_cache_lookup`) synthesizes a single-delta stream:
//!   cached tool-calls as `toolCallDelta`s, then one terminal delta, then close.
//!
//! Threads `on_stream_start` → state, `on_stream_transform` (stream→stream),
//! per-chunk `on_chunk` (1→0 / 1→1 / 1→N + state patch), accumulates the
//! **post-`on_chunk`** deltas into the [`StreamAccumulator`], fires
//! observers/sinks per stage, and on natural close synthesizes a `ChatResponse`
//! for `on_completion` + the response sink. `on_stream_end` always fires (on
//! natural close or error).
//!
//! Divergences from the TS (migration notes):
//! * **No-streaming guard checks capability *declaration*, not method presence.**
//!   `route.provider.capabilities().contains(Streaming)` — a provider with chat
//!   only (no declared `streaming`) yields a terminal `Configuration` error. (TS
//!   checks `typeof provider.stream === 'function'`; in Rust every provider has a
//!   default `stream()` that errors, so the capability flag is the signal. Error
//!   message matches the TS.)
//! * **Per-chunk sink is fire-and-forget** (spawned, joined at stream-end) to
//!   match the TS `void safeSinkInvoke` non-blocking semantics — a slow sink
//!   can't stall delta delivery. The chunk *observer* fanout stays synchronous +
//!   in-order.
//! * **Early consumer drop** (`.take(n)`/`break`) — `try_stream!` has no
//!   async-drop, so a [`StreamEndGuard`] fires the finally-trio (on_stream_end
//!   hooks → stream-end observer → stream-end sink, TS intra-order) DETACHED in a
//!   spawned task, carrying the REAL live metrics and `error: None`. **No**
//!   completion synthesis on drop (parity: TS's completion sits after the
//!   try/finally, so a break skips it). The detached trio has no happens-before
//!   ordering vs. consumer code after the drop and is best-effort under runtime
//!   shutdown — the narrow, documented irreducible limitation. The guard is inert
//!   before the stream-start sink fired (started gate) and after the inline trio
//!   ran (no double-fire).

use std::sync::Arc;

use async_stream::try_stream;
use futures::StreamExt;

use crate::capabilities::ProviderCapability;
use crate::errors::{AttemptData, ConfigurationErrorSubkind, RouterError};
use crate::hooks::{Hook, StreamState};
use crate::observers::{LifecycleEvent, fanout_observers};
use crate::provider::{ChatStream, RequestContext};
use crate::provider_utils::stream_accumulator::{
    SnapshotMeta, StreamAccumulator, snapshot_to_chat_response,
};
use crate::request_deadline::RequestDeadline;
use crate::router::TokedexRouter;
use crate::sinks::{
    RequestStartEvent, StreamChunkEvent, StreamEndEvent, StreamStartEvent, safe_sink_invoke,
    summarize_request,
};
use crate::stream::StreamCallOptions;
use crate::types::{ChatDelta, ChatRequest, ToolCallDelta};

use super::runner_shared::{
    CtxArgs, SinkProjectionCtx, ctx_for, describe_error, emit_lifecycle, emit_sink_for,
    generate_request_id, lifecycle_base, now_iso8601, route_position, route_ref,
};
use crate::errors::RouterErrorData;
use crate::observers::Observer;
use crate::router::Route;
use crate::sinks::Sink;
use std::sync::Mutex;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

/// The visible delta stream plus the post-completion-hook response produced
/// when it closes naturally. Ordinary `stream()` callers only need the former;
/// multi-step run streaming needs both so its completed step is byte-for-byte
/// the same response observed by completion hooks and sinks.
pub(crate) use crate::chat_lane::ChatStreamWithCompletion;

/// Immutable data the stream-end trio needs, `Arc`-shared between the generator
/// and the [`StreamEndGuard`].
struct StreamEndCtx {
    hooks: Vec<Arc<dyn Hook>>,
    observers: Vec<Arc<dyn Observer>>,
    sinks: Vec<Arc<dyn Sink>>,
    route: Route,
    route_index: Option<usize>,
    cancel: CancellationToken,
    request_id: String,
    request_model: String,
    tags: Option<Vec<String>>,
    started_instant: std::time::Instant,
    deadline: RequestDeadline,
}

/// The mutable streaming metrics the drop-fired trio reports. The generator syncs
/// its live counters here per delta so a drop event carries REAL metrics (not a
/// zeroed telemetry lie). `started` gates arming (only after the stream-start
/// sink fired); `completed` prevents a double-fire once the inline trio ran.
#[derive(Default, Clone)]
struct DropMetrics {
    state: crate::hooks::StreamState,
    chunk_count: usize,
    text_chars: usize,
    reasoning_chars: usize,
    tool_argument_chars: usize,
    time_to_first_chunk_ms: Option<u64>,
    time_to_first_token_ms: Option<u64>,
    started: bool,
    completed: bool,
}

/// Fire the stream-end finally-trio in TS intra-order: `on_stream_end` HOOKS
/// (registration order, errors swallowed) → stream-end OBSERVER fanout →
/// stream-end SINK. Used both inline (natural close / error) and detached
/// (consumer drop). Ordinary consumer drop passes `error: None`; execution
/// cancellation or budget expiry retains its typed terminal error.
async fn fire_stream_end_trio(c: &StreamEndCtx, m: &DropMetrics, error: Option<RouterErrorData>) {
    let args = CtxArgs {
        route: &c.route,
        route_index: c.route_index,
        attempt: 0,
        cancel: &c.cancel,
        request_id: &c.request_id,
        tags: c.tags.as_deref(),
    };
    let ctx = ctx_for(&args);
    for hook in &c.hooks {
        if let Err(e) = hook.on_stream_end(&m.state, &ctx).await {
            tracing::warn!(target: "tokedex", "[tokedex] onStreamEnd hook threw — suppressed: {e}");
        }
    }
    fanout_observers(
        &c.observers,
        &LifecycleEvent::StreamEnd {
            base: lifecycle_base(&args),
        },
    );
    let duration_ms = u64::try_from(c.started_instant.elapsed().as_millis()).unwrap_or(u64::MAX);
    let end_ev = StreamEndEvent {
        request_id: c.request_id.clone(),
        provider: c.route.provider.name().to_string(),
        model: c.request_model.clone(),
        duration_ms,
        chunk_count: m.chunk_count,
        text_chars: m.text_chars,
        reasoning_chars: m.reasoning_chars,
        tool_argument_chars: m.tool_argument_chars,
        time_to_first_chunk_ms: m.time_to_first_chunk_ms,
        time_to_first_token_ms: m.time_to_first_token_ms,
        error,
    };
    let end_ev = &end_ev;
    safe_sink_invoke(&c.sinks, |s| async move { s.on_stream_end(end_ev).await }).await;
}

/// Drop guard for the stream-end trio. On an early consumer drop
/// (`.take(n)`/`break` — `try_stream!` has no async-drop), fires the finally-trio
/// DETACHED via a spawned task, preserving TS intra-order. Inert before the
/// stream actually started (`started` gate) and after the inline trio ran
/// (`completed`). It fires ONLY the trio — NO completion synthesis on drop
/// (parity: TS's completion sits after the try/finally, so a break skips it).
///
/// On early drop there is no happens-before ordering vs. consumer code after the
/// drop, and the task is best-effort under runtime shutdown. (A v0.2 explicit
/// `finish().await` could offer the inline guarantee; not built.)
struct StreamEndGuard {
    ctx: Arc<StreamEndCtx>,
    metrics: Arc<Mutex<DropMetrics>>,
    /// The fire-and-forget per-chunk sink task handles, SHARED with the generator
    /// (which pushes into it per delta). The drop finalizer drains + awaits them
    /// before firing the end trio so a late `on_stream_chunk` can never land after
    /// `on_stream_end` on an early consumer drop.
    chunk_handles: Arc<Mutex<Vec<tokio::task::JoinHandle<()>>>>,
    runtime: Option<tokio::runtime::Handle>,
}

impl Drop for StreamEndGuard {
    fn drop(&mut self) {
        // ZERO user code runs synchronously here — only handle.spawn (which is
        // panic-safe; tokio::spawn in Drop would panic off-runtime).
        let Some(rt) = self.runtime.clone() else {
            return;
        };
        let snapshot = {
            let mut m = self
                .metrics
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if !m.started || m.completed {
                return;
            }
            m.completed = true;
            m.clone()
        };
        let ctx = Arc::clone(&self.ctx);
        let chunk_handles = Arc::clone(&self.chunk_handles);
        let cancelled = ctx.cancel.is_cancelled();
        let expired = ctx.deadline.expired();
        rt.spawn(async move {
            // Await the pending per-chunk sink tasks FIRST so their
            // `on_stream_chunk` events complete before the `on_stream_end` event.
            let handles = std::mem::take(
                &mut *chunk_handles
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner),
            );
            for handle in handles {
                let _ = handle.await;
            }
            let error = if cancelled {
                Some(crate::errors::RouterError::Network {
                    subkind: crate::errors::NetworkErrorSubkind::Abort,
                    provider: ctx.route.provider.name().into(),
                    model: ctx.request_model.clone(),
                    message: "request cancelled".into(),
                    admitted_fidelity: None,
                    source: None,
                })
            } else if expired {
                Some(RequestDeadline::error(
                    ctx.route.provider.name(),
                    &ctx.request_model,
                ))
            } else {
                None
            };
            let error = error.map(|error| error.to_data());
            fire_stream_end_trio(&ctx, &snapshot, error).await;
        });
    }
}

/// Run a streaming chat call, returning the delta stream. Port of `runStreamCall`.
pub fn run_stream_call(
    router: TokedexRouter,
    initial_request: ChatRequest,
    opts: StreamCallOptions,
) -> ChatStream {
    run_stream_call_inner(router, initial_request, opts, None)
}

/// Run the same core streaming pipeline while retaining its naturally
/// completed, post-hook [`ChatResponse`](crate::types::ChatResponse).
pub(crate) fn run_stream_call_with_completion(
    router: TokedexRouter,
    initial_request: ChatRequest,
    opts: StreamCallOptions,
) -> ChatStreamWithCompletion {
    let (completion_tx, completion) = oneshot::channel();
    ChatStreamWithCompletion {
        stream: run_stream_call_inner(router, initial_request, opts, Some(completion_tx)),
        completion,
    }
}

fn run_stream_call_inner(
    router: TokedexRouter,
    initial_request: ChatRequest,
    opts: StreamCallOptions,
    completion_tx: Option<oneshot::Sender<crate::types::ChatResponse>>,
) -> ChatStream {
    let context = RequestContext {
        timeout: opts.timeout,
        cancel: opts.cancel.clone().unwrap_or_default(),
        ..Default::default()
    };
    RequestDeadline::stream(
        context,
        "router".into(),
        initial_request.model.clone(),
        move |deadline| {
            run_stream_call_with_deadline(router, initial_request, opts, completion_tx, deadline)
        },
    )
}
fn run_stream_call_with_deadline(
    router: TokedexRouter,
    initial_request: ChatRequest,
    opts: StreamCallOptions,
    mut completion_tx: Option<oneshot::Sender<crate::types::ChatResponse>>,
    deadline: RequestDeadline,
) -> ChatStream {
    Box::pin(try_stream! {
        let request_id = opts.request_id_override.clone().unwrap_or_else(generate_request_id);
        let cancel = opts.cancel.clone().unwrap_or_default();
        let tags = opts.tags.as_deref();
        // Captured in async ctx (first poll) so the drop guard can spawn the
        // detached stream-end trio. None ⇒ guard inert (best-effort).
        let runtime = tokio::runtime::Handle::try_current().ok();

        let mut attempts: Vec<AttemptData> = Vec::new();
        let mut request = initial_request.clone();
        let mut route_index: usize = 0;
        let mut distinct_routes_attempted: u32 = 0;
        let mut last_attempted_route_index: Option<usize> = None;
        let mut last_error: Option<RouterError> = None;

        while route_index < router.routes.len() {
            let strategy_route = &router.routes[route_index];
            if last_attempted_route_index != Some(route_index) {
                distinct_routes_attempted += 1;
                last_attempted_route_index = Some(route_index);
            }

            // onRouteSelect override (attempt is always 0 for streams).
            // Only clone the strategy route when no override wins.
            let mut override_route = None;
            {
                let strat_ctx = ctx_for(&CtxArgs { route: strategy_route, route_index: Some(route_index), attempt: 0, cancel: &cancel, request_id: &request_id, tags });
                for hook in &router.hooks {
                    if let Some(picked) = hook.on_route_select(&router.routes, &request, &strat_ctx).await? {
                        override_route = Some(picked);
                        break;
                    }
                }
            }
            // After an override, the ctx index reflects the SELECTED route's
            // configured position (or None if fabricated).
            let (route, selected_route_index) = match override_route {
                Some(picked) => {
                    let idx = route_position(&router.routes, &picked);
                    (picked, idx)
                }
                None => (strategy_route.clone(), Some(route_index)),
            };
            let args = CtxArgs { route: &route, route_index: selected_route_index, attempt: 0, cancel: &cancel, request_id: &request_id, tags };
            let ctx = ctx_for(&args);

            fanout_observers(&router.observers, &LifecycleEvent::RouteSelect { base: lifecycle_base(&args), route: route.clone() });

            let started_at_iso = now_iso8601();
            let started_instant = std::time::Instant::now();

            let mut base_for_route = request.clone();
            base_for_route.model = route.model.clone();

            // onPreSubmit errors are terminal. Inlined fold (not
            // run_pre_submit_chain) to avoid an HRTB lifetime issue with the
            // closure-returning-future helper inside this try_stream! generator.
            let mut prepared_request = base_for_route;
            for hook in &router.hooks {
                prepared_request = hook.on_pre_submit(prepared_request, &ctx).await?;
            }

            fanout_observers(&router.observers, &LifecycleEvent::PreSubmit { base: lifecycle_base(&args), request: prepared_request.clone() });

            // onCacheLookup → synthesize a single-delta stream.
            let mut cached = None;
            for hook in &router.hooks {
                if let Some(hit) = hook.on_cache_lookup(&prepared_request, &ctx).await? {
                    cached = Some(hit);
                    break;
                }
            }
            if let Some(cached) = cached {
                let cache_event = LifecycleEvent::CacheLookup { base: lifecycle_base(&args), response: cached.clone() };
                // Observer fires BEFORE the cached deltas yield; the sink
                // onResponse fires AFTER — so this is a split fanout + sink,
                // not a single emit_lifecycle, to preserve the timing.
                fanout_observers(&router.observers, &cache_event);
                for (index, call) in cached.tool_calls.iter().enumerate() {
                    yield ChatDelta {
                        tool_call_delta: Some(ToolCallDelta {
                            index: u32::try_from(index).unwrap_or(u32::MAX),
                            id: Some(call.id.clone()),
                            name: Some(call.name.clone()),
                            arguments_chunk: Some(serde_json::to_string(&call.arguments).unwrap_or_default()),
                            signature: call.signature.clone(),
                        }),
                        ..Default::default()
                    };
                }
                yield ChatDelta {
                    text: Some(cached.text.clone()),
                    reasoning: cached.reasoning.clone(),
                    finish_reason: Some(cached.finish_reason),
                    usage: Some(cached.usage),
                    ..Default::default()
                };
                // Observer already fired above (before the deltas yielded); emit
                // only the sink half here (after the stream drained).
                emit_sink_for(&router, &cache_event, SinkProjectionCtx { route: &route, request_model: &prepared_request.model }).await;
                if let Some(tx) = completion_tx.take() {
                    let _ = tx.send(cached);
                }
                return;
            }

            // No streaming capability → terminal Configuration error (no failover).
            if !route.provider.capabilities().contains(&ProviderCapability::Streaming) {
                Err(RouterError::Configuration {
                    subkind: ConfigurationErrorSubkind::InvalidConfig,
                    message: format!(
                        "Provider \"{}\" does not implement stream() — declare the \"streaming\" capability and add the method",
                        route.provider.name()
                    ),
                    source: None,
                })?;
            }

            let request_model = prepared_request.model.clone();
            {
                let start_ev = RequestStartEvent {
                    request_id: request_id.clone(),
                    provider: route.provider.name().to_string(),
                    model: request_model.clone(),
                    started_at: started_at_iso.clone(),
                    route_tags: route.tags.clone(),
                    request_summary: summarize_request(&prepared_request),
                };
                let start_ev = &start_ev;
                safe_sink_invoke(&router.sinks, |s| async move { s.on_request_start(start_ev).await }).await;
            }

            // onStreamStart → initial state (errors terminal).
            let mut state: StreamState = StreamState::new();
            for hook in &router.hooks {
                if let Some(patch) = hook.on_stream_start(&prepared_request, &ctx).await? {
                    for (k, v) in patch {
                        state.insert(k, v);
                    }
                }
            }

            fanout_observers(&router.observers, &LifecycleEvent::StreamStart { base: lifecycle_base(&args) });
            {
                let start_ev = StreamStartEvent {
                    request_id: request_id.clone(),
                    provider: route.provider.name().to_string(),
                    model: request_model.clone(),
                    started_at: started_at_iso.clone(),
                };
                let start_ev = &start_ev;
                safe_sink_invoke(&router.sinks, |s| async move { s.on_stream_start(start_ev).await }).await;
            }

            // Arm the stream-end drop guard only now — after the stream-start
            // sink fired (the started gate). Owns the trio-firing data + a
            // metrics cell the generator syncs per delta, so a consumer drop
            // fires the finally-trio detached with REAL counts.
            let end_ctx = Arc::new(StreamEndCtx {
                hooks: router.hooks.clone(),
                observers: router.observers.clone(),
                sinks: router.sinks.clone(),
                route: route.clone(),
                route_index: selected_route_index,
                cancel: cancel.clone(),
                request_id: request_id.clone(),
                request_model: request_model.clone(),
                tags: tags.map(<[String]>::to_vec),
                started_instant,
                deadline,
            });
            let metrics = Arc::new(Mutex::new(DropMetrics {
                state: state.clone(),
                started: true,
                ..Default::default()
            }));
            // Shared with the drop guard so an early consumer drop can await the
            // in-flight per-chunk sink tasks before firing the end trio.
            let chunk_sink_handles: Arc<Mutex<Vec<tokio::task::JoinHandle<()>>>> =
                Arc::new(Mutex::new(Vec::new()));
            // `_`-prefixed so it lives to end-of-iteration (drops with the
            // generator on consumer drop) without an unused-variable warning.
            let _stream_end_guard = StreamEndGuard {
                ctx: Arc::clone(&end_ctx),
                metrics: Arc::clone(&metrics),
                chunk_handles: Arc::clone(&chunk_sink_handles),
                runtime: runtime.clone(),
            };

            let mut error: Option<RouterError> = None;
            let mut yielded = false;
            let mut accumulator = StreamAccumulator::new();
            let mut chunk_count: usize = 0;
            let mut text_chars: usize = 0;
            let mut reasoning_chars: usize = 0;
            let mut tool_argument_chars: usize = 0;
            let mut time_to_first_chunk_ms: Option<u64> = None;
            let mut time_to_first_token_ms: Option<u64> = None;

            {
                let mut stream = route.provider.stream(prepared_request.clone(), deadline.context(&RequestContext {
                    prompt_cache_scope: opts.prompt_cache_scope.clone(),
                    fidelity: opts.fidelity,
                    admit_fidelity: opts.admit_fidelity.clone(),
                    on_fidelity_decision: opts.on_fidelity_decision.clone(),
                    cancel: cancel.clone(), timeout: opts.timeout,
                }));
                for hook in &router.hooks {
                    stream = hook.on_stream_transform(stream, &state, &ctx);
                }

                'consume: while let Some(item) = deadline.wait(&RequestContext{cancel:cancel.clone(),..Default::default()},route.provider.name(),&request_model,async{stream.next().await.transpose()}).await.map(|event|event.map(Ok)).unwrap_or_else(|error|Some(Err(error))) {
                    let raw_delta = match item {
                        Ok(d) => d,
                        Err(e) => { error = Some(e); break 'consume; }
                    };
                    let deltas = match apply_chunk_hooks(&router.hooks, raw_delta, &mut state, &ctx).await {
                        Ok(deltas) => deltas,
                        Err(e) => { error = Some(e); break 'consume; }
                    };
                    for d in deltas {
                        yielded = true;
                        accumulator.accumulate(&d);
                        let elapsed_ms = u64::try_from(started_instant.elapsed().as_millis()).unwrap_or(u64::MAX);
                        let text_delta_chars = d.text.as_deref().map_or(0, str::len);
                        let reasoning_delta_chars = d.reasoning.as_deref().map_or(0, str::len);
                        let tool_argument_delta_chars = d
                            .tool_call_delta
                            .as_ref()
                            .and_then(|t| t.arguments_chunk.as_deref())
                            .map_or(0, str::len);
                        if time_to_first_chunk_ms.is_none() {
                            time_to_first_chunk_ms = Some(elapsed_ms);
                        }
                        if time_to_first_token_ms.is_none()
                            && (text_delta_chars > 0 || reasoning_delta_chars > 0 || tool_argument_delta_chars > 0)
                        {
                            time_to_first_token_ms = Some(elapsed_ms);
                        }
                        chunk_count += 1;
                        text_chars += text_delta_chars;
                        reasoning_chars += reasoning_delta_chars;
                        tool_argument_chars += tool_argument_delta_chars;

                        fanout_observers(&router.observers, &LifecycleEvent::Chunk { base: lifecycle_base(&args), delta: d.clone() });
                        let chunk_ev = StreamChunkEvent {
                            request_id: request_id.clone(),
                            provider: route.provider.name().to_string(),
                            model: request_model.clone(),
                            chunk_index: chunk_count - 1,
                            elapsed_ms,
                            text_delta_chars,
                            reasoning_delta_chars,
                            tool_argument_delta_chars,
                            has_finish_reason: d.finish_reason.is_some(),
                            has_usage: d.usage.is_some(),
                        };
                        // Per-chunk sink is FIRE-AND-FORGET (the TS `void
                        // safeSinkInvoke`): a slow sink must not block delta
                        // delivery on the streaming hot path. The tasks are
                        // joined at stream-end so they still complete before the
                        // stream closes. (request-start / stream-start /
                        // stream-end ARE awaited, matching TS.)
                        if !router.sinks.is_empty() {
                            let sinks = router.sinks.clone();
                            let handle = tokio::spawn(async move {
                                let ev = &chunk_ev;
                                safe_sink_invoke(&sinks, |s| async move {
                                    s.on_stream_chunk(ev).await
                                })
                                .await;
                            });
                            chunk_sink_handles
                                .lock()
                                .unwrap_or_else(std::sync::PoisonError::into_inner)
                                .push(handle);
                        }

                        // Sync live metrics into the drop guard so an early
                        // consumer drop fires the stream-end trio with REAL counts.
                        {
                            let mut m = metrics
                                .lock()
                                .unwrap_or_else(std::sync::PoisonError::into_inner);
                            m.state = state.clone();
                            m.chunk_count = chunk_count;
                            m.text_chars = text_chars;
                            m.reasoning_chars = reasoning_chars;
                            m.tool_argument_chars = tool_argument_chars;
                            m.time_to_first_chunk_ms = time_to_first_chunk_ms;
                            m.time_to_first_token_ms = time_to_first_token_ms;
                        }
                        yield d;
                    }
                }
            }

            // Drain the fire-and-forget per-chunk sink tasks so they complete
            // before the stream closes (and before the stream-end sink fires).
            // The same shared handle list the drop guard drains on early drop.
            let pending_chunk_sinks = std::mem::take(
                &mut *chunk_sink_handles
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner),
            );
            for handle in pending_chunk_sinks {
                let _ = handle.await;
            }

            // Finally trio (natural close / error): mark the guard completed so
            // a subsequent drop won't re-fire, then run the same trio inline
            // (awaited), carrying the error if one occurred.
            let inline_metrics = DropMetrics {
                state: state.clone(),
                chunk_count,
                text_chars,
                reasoning_chars,
                tool_argument_chars,
                time_to_first_chunk_ms,
                time_to_first_token_ms,
                started: true,
                completed: true,
            };
            metrics
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .completed = true;
            fire_stream_end_trio(&end_ctx, &inline_metrics, error.as_ref().map(RouterError::to_data)).await;
            let duration_ms = u64::try_from(started_instant.elapsed().as_millis()).unwrap_or(u64::MAX);

            match error {
                None => {
                    // Happy path: synthesize from the accumulator, run onCompletion,
                    // emit completion lifecycle, and end the stream.
                    let assembled = snapshot_to_chat_response(
                        accumulator.snapshot(),
                        SnapshotMeta { id: request_id.clone(), provider: route.provider.name().to_string(), model: request_model.clone() },
                    );
                    let mut final_assembled = assembled;
                    for hook in &router.hooks {
                        final_assembled = hook.on_completion(final_assembled, &ctx).await?;
                    }
                    deadline.check(&RequestContext{cancel:cancel.clone(),..Default::default()},route.provider.name(),&request_model)?;
                    emit_lifecycle(
                        &router,
                        LifecycleEvent::Completion { base: lifecycle_base(&args), response: final_assembled.clone(), duration_ms },
                        SinkProjectionCtx { route: &route, request_model: &request_model },
                    ).await;
                    if let Some(tx) = completion_tx.take() {
                        let _ = tx.send(final_assembled);
                    }
                    return;
                }
                Some(err) => {
                    attempts.push(AttemptData {
                        route: route_ref(&route, &request_model),
                        error: err.to_data(),
                        duration_ms: duration_ms as f64,
                        started_at: started_at_iso.clone(),
                    });
                    emit_lifecycle(
                        &router,
                        LifecycleEvent::Error { base: lifecycle_base(&args), error: err.to_data(), duration_ms },
                        SinkProjectionCtx { route: &route, request_model: &request_model },
                    ).await;

                    if yielded || deadline.expired() || err.is_fidelity_admission_veto() || crate::schema_failure::is_error(&err) || matches!(err,RouterError::DocumentInput(_)|RouterError::Provider{invalid_response:true,..}|RouterError::Network{subkind:crate::errors::NetworkErrorSubkind::Abort,..}) {
                        // Post-yield error → propagate to the consumer (no failover).
                        Err(err.into_fidelity_admission_error())?;
                    } else {
                        // Pre-yield error → failover (no retry on v0.1 streams).
                        last_error = Some(err);
                        route_index += 1;
                        request = initial_request.clone();
                    }
                }
            }
        }

        // Every route's stream-open failed before yielding a delta.
        let last = last_error.expect("routes.len() > 0 guarantees at least one attempt");
        if distinct_routes_attempted > 1 {
            let message = format!(
                "All {distinct_routes_attempted} routes failed to open a stream; last error: {}",
                describe_error(&last.to_data())
            );
            Err(RouterError::AllRoutesFailed { attempts, message })?;
        }
        Err(last)?;
    })
}

/// Apply the `on_chunk` hook chain to one upstream delta, threading state and
/// fanning 1→0 / 1→1 / 1→N. Port of `applyChunkHooks` + `consumeHookResult`
/// (the four-shape union collapses to [`crate::hooks::ChunkOutcome`]).
async fn apply_chunk_hooks(
    hooks: &[Arc<dyn Hook>],
    initial: ChatDelta,
    state: &mut StreamState,
    ctx: &crate::hooks::HookCtx,
) -> Result<Vec<ChatDelta>, RouterError> {
    let mut deltas = vec![initial];
    for hook in hooks {
        let mut next: Vec<ChatDelta> = Vec::new();
        for delta in deltas {
            // Keep a copy of the ORIGINAL so a state-only patch (`deltas: None`)
            // can re-emit it unchanged — the port of TS `consumeHookResult`,
            // which pushes `originalDelta` for the `{ state }` shape.
            let original = delta.clone();
            let outcome = hook.on_chunk(delta, state, ctx).await?;
            match outcome.deltas {
                // `Some` REPLACES (empty vec ⇒ drop); `None` KEEPS the original.
                Some(replacement) => next.extend(replacement),
                None => next.push(original),
            }
            if let Some(patch) = outcome.state {
                for (k, v) in patch {
                    state.insert(k, v);
                }
            }
        }
        deltas = next;
    }
    Ok(deltas)
}
