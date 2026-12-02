//! The `stream()` entrypoint + per-call options.
//!
//! Port of `core/src/stream.ts`. Mirrors [`crate::chat::chat`] but returns a
//! [`ChatStream`] (`Stream<Item = Result<ChatDelta, RouterError>>`) — consume it
//! with `futures::StreamExt`. Unlike `chat()` there is no `sleep` option: streams
//! have no retry backoff (any pre-yield error advances to the next route;
//! post-yield errors propagate to the consumer immediately).

use std::time::Duration;

use tokio_util::sync::CancellationToken;

use crate::internal::run_stream_call::run_stream_call;
use crate::internal::runner_shared::normalize_call_request;
use crate::provider::ChatStream;
use crate::router::TokedexRouter;
use crate::types::ChatCallInput;

/// Per-call options for [`stream`]. All fields are optional. (No `sleep` — see
/// the module docs.)
#[derive(Clone, Default)]
pub struct StreamCallOptions {
    /// Explicit caller namespace for provider prompt-cache affinity.
    pub prompt_cache_scope: Option<String>,
    pub fidelity: Option<crate::ir::FidelityPolicy>,
    pub admit_fidelity: Option<crate::provider::FidelityAdmission>,
    pub on_fidelity_decision: Option<crate::provider::FidelityObserver>,
    /// Cancellation token forwarded to the provider stream; cancelling ends the
    /// iterator. (The TS `signal`.)
    pub cancel: Option<CancellationToken>,
    /// Overall per-request timeout passed to the provider's `RequestContext`.
    pub timeout: Option<Duration>,
    /// Per-call tags surfaced on lifecycle events (hooks + sinks).
    pub tags: Option<Vec<String>>,
    /// Override the minted request id (tests / deterministic logging).
    pub request_id_override: Option<String>,
}

/// Stream a chat call. `input` is either a prompt string or a full
/// [`ChatRequest`](crate::types::ChatRequest) (model overlaid from the first
/// route — `route.model` is
/// authoritative). Returns a [`ChatStream`]; a router with no routes yields a
/// single terminal `Configuration` error.
pub fn stream(
    router: &TokedexRouter,
    input: impl Into<ChatCallInput>,
    opts: StreamCallOptions,
) -> ChatStream {
    match normalize_call_request(router, input.into(), "stream", true) {
        Ok(request) => run_stream_call(router.clone(), request, opts),
        Err(e) => Box::pin(async_stream::stream! { yield Err(e); }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capabilities::{CapabilitySet, ProviderCapability};
    use crate::errors::{BoxError, ConfigurationErrorSubkind, ProviderErrorSubkind, RouterError};
    use crate::hooks::{ChunkOutcome, Hook, HookCtx};
    use crate::observers::{LifecycleEvent, LifecycleStage, Observer};
    use crate::provider::{ChatStream, Provider, RequestContext};
    use crate::router::{Route, RouterConfig, TokedexRouter, create_router};
    use crate::sinks::{Sink, StreamChunkEvent, StreamEndEvent, StreamStartEvent};
    use crate::types::{
        ChatDelta, ChatRequest, ChatResponse, FinishReason, Message, MessageContent, ToolCall,
        ToolCallDelta, Usage,
    };
    use async_trait::async_trait;
    use futures::StreamExt;
    use serde_json::json;
    use std::sync::{Arc, Mutex};

    // ── fixtures ────────────────────────────────────────────────────────

    type StreamHandler =
        Arc<dyn Fn(&ChatRequest) -> Vec<Result<ChatDelta, RouterError>> + Send + Sync>;

    struct StreamProvider {
        name: String,
        caps: CapabilitySet,
        handler: StreamHandler,
        seen: Arc<Mutex<Vec<ChatRequest>>>,
    }

    #[async_trait]
    impl Provider for StreamProvider {
        fn name(&self) -> &str {
            &self.name
        }
        fn capabilities(&self) -> &CapabilitySet {
            &self.caps
        }
        fn implements_method_capability(&self, cap: ProviderCapability) -> bool {
            self.caps.contains(&cap)
        }
        async fn chat(
            &self,
            _req: ChatRequest,
            _ctx: RequestContext,
        ) -> Result<ChatResponse, RouterError> {
            unreachable!("chat not used in stream tests")
        }
        fn stream(&self, req: ChatRequest, _ctx: RequestContext) -> ChatStream {
            self.seen.lock().unwrap().push(req.clone());
            let items = (self.handler)(&req);
            Box::pin(async_stream::stream! {
                for item in items {
                    yield item;
                }
            })
        }
    }

    fn streaming(
        name: &str,
        handler: StreamHandler,
    ) -> (Arc<dyn Provider>, Arc<Mutex<Vec<ChatRequest>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let mut caps = CapabilitySet::new();
        caps.insert(ProviderCapability::Streaming);
        let provider = Arc::new(StreamProvider {
            name: name.to_string(),
            caps,
            handler,
            seen: Arc::clone(&seen),
        });
        (provider, seen)
    }

    /// Provider yielding a fixed delta list.
    fn deltas_provider(name: &str, deltas: Vec<ChatDelta>) -> Arc<dyn Provider> {
        streaming(
            name,
            Arc::new(move |_req| deltas.clone().into_iter().map(Ok).collect()),
        )
        .0
    }

    fn text(s: &str) -> ChatDelta {
        ChatDelta {
            text: Some(s.into()),
            ..Default::default()
        }
    }
    fn finish(reason: FinishReason) -> ChatDelta {
        ChatDelta {
            finish_reason: Some(reason),
            ..Default::default()
        }
    }
    fn usage_delta(u: Usage) -> ChatDelta {
        ChatDelta {
            usage: Some(u),
            ..Default::default()
        }
    }
    fn usage(i: u64, o: u64, t: u64) -> Usage {
        Usage {
            input_tokens: i,
            output_tokens: o,
            total_tokens: t,
            reasoning_output_tokens: None,
            cached_input_tokens: None,
            cache_creation_input_tokens: None,
            image_input_tokens: None,
            audio_input_tokens: None,
        }
    }
    fn provider_err(subkind: ProviderErrorSubkind, name: &str) -> RouterError {
        RouterError::Provider {
            admitted_fidelity: None,
            credential_fault: false,
            signed_state_rejected: false,
            client_safe_detail: None,
            upstream: None,

            invalid_response: false,
            subkind,
            provider: name.into(),
            model: name.into(),
            status_code: None,
            message: format!("{subkind:?}"),
            provider_code: None,
            provider_type: None,
            retry_after_ms: None,
            request_id: None,
            raw: None,
        }
    }
    fn route(provider: Arc<dyn Provider>, model: &str) -> Route {
        Route {
            deployment_id: None,
            provider,
            model: model.into(),
            tags: None,
        }
    }
    fn router_of(routes: Vec<Route>) -> TokedexRouter {
        create_router(RouterConfig {
            routes,
            ..Default::default()
        })
        .unwrap()
    }

    /// Drain a stream into its Ok deltas + an optional terminal error.
    async fn drain(stream: ChatStream) -> (Vec<ChatDelta>, Option<RouterError>) {
        let mut out = Vec::new();
        let mut err = None;
        let mut stream = stream;
        while let Some(item) = stream.next().await {
            match item {
                Ok(d) => out.push(d),
                Err(e) => {
                    err = Some(e);
                    break;
                }
            }
        }
        (out, err)
    }

    fn cached_response(text: &str, tool_calls: Vec<ToolCall>, fr: FinishReason) -> ChatResponse {
        ChatResponse {
            refusal: None,
            fidelity: None,
            id: "cached-1".into(),
            provider: "cache".into(),
            model: "m1".into(),
            text: text.into(),
            assistant: None,
            reasoning: None,
            reasoning_signature: None,
            tool_calls,
            finish_reason: fr,
            usage: usage(0, 1, 1),
            raw: None,
            provider_metadata: None,
            logprobs: None,
        }
    }

    // ── happy path ──────────────────────────────────────────────────────

    // ── onChunk hook ────────────────────────────────────────────────────

    struct ChunkFn(Arc<dyn Fn(ChatDelta) -> ChunkOutcome + Send + Sync>);
    #[async_trait]
    impl Hook for ChunkFn {
        async fn on_chunk(
            &self,
            delta: ChatDelta,
            _state: &crate::hooks::StreamState,
            _ctx: &HookCtx,
        ) -> Result<ChunkOutcome, RouterError> {
            Ok((self.0)(delta))
        }
    }

    #[tokio::test]
    async fn on_chunk_drop_yields_zero() {
        let provider = deltas_provider("fake", vec![text("keep"), text("DROP"), text("also keep")]);
        let drop = ChunkFn(Arc::new(|d: ChatDelta| {
            if d.text.as_deref() == Some("DROP") {
                ChunkOutcome::dropped() // explicit empty replacement = drop
            } else {
                ChunkOutcome::passthrough(d)
            }
        }));
        let router = create_router(RouterConfig {
            routes: vec![route(provider, "m1")],
            hooks: vec![Arc::new(drop)],
            ..Default::default()
        })
        .unwrap();
        let (deltas, _) = drain(stream(&router, "go", StreamCallOptions::default())).await;
        assert_eq!(
            deltas
                .iter()
                .filter_map(|d| d.text.clone())
                .collect::<Vec<_>>(),
            vec!["keep", "also keep"]
        );
    }

    // Port of TS `consumeHookResult`: a state-only patch (`ChunkOutcome` with
    // `deltas: None`) passes the ORIGINAL delta through unchanged AND patches
    // stream state — it is NOT a drop. A downstream hook reads the patched state.
    struct PatchStateHook;
    #[async_trait]
    impl Hook for PatchStateHook {
        async fn on_chunk(
            &self,
            _delta: ChatDelta,
            _state: &crate::hooks::StreamState,
            _ctx: &HookCtx,
        ) -> Result<ChunkOutcome, RouterError> {
            let mut patch = crate::hooks::StreamStatePatch::new();
            patch.insert("patched".into(), json!(true));
            Ok(ChunkOutcome::keep_with_state(patch))
        }
    }

    struct ReadStateHook(Arc<Mutex<bool>>);
    #[async_trait]
    impl Hook for ReadStateHook {
        async fn on_chunk(
            &self,
            delta: ChatDelta,
            state: &crate::hooks::StreamState,
            _ctx: &HookCtx,
        ) -> Result<ChunkOutcome, RouterError> {
            if state.get("patched") == Some(&json!(true)) {
                *self.0.lock().unwrap() = true;
            }
            Ok(ChunkOutcome::passthrough(delta))
        }
    }

    #[tokio::test]
    async fn on_chunk_state_only_patch_passes_delta_through_and_patches_state() {
        let provider = deltas_provider("fake", vec![text("hello")]);
        let seen = Arc::new(Mutex::new(false));
        let router = create_router(RouterConfig {
            routes: vec![route(provider, "m1")],
            hooks: vec![
                Arc::new(PatchStateHook),
                Arc::new(ReadStateHook(seen.clone())),
            ],
            ..Default::default()
        })
        .unwrap();
        let (deltas, _) = drain(stream(&router, "go", StreamCallOptions::default())).await;
        // The original delta survived (state-only patch is passthrough, not drop).
        assert_eq!(
            deltas
                .iter()
                .filter_map(|d| d.text.clone())
                .collect::<Vec<_>>(),
            vec!["hello"]
        );
        // The downstream hook observed the state patched by the first hook.
        assert!(
            *seen.lock().unwrap(),
            "state-only patch should be visible to a downstream chunk hook"
        );
    }

    // ── cache short-circuit ─────────────────────────────────────────────

    struct CacheHook(ChatResponse);
    #[async_trait]
    impl Hook for CacheHook {
        async fn on_cache_lookup(
            &self,
            _req: &ChatRequest,
            _ctx: &HookCtx,
        ) -> Result<Option<ChatResponse>, RouterError> {
            Ok(Some(self.0.clone()))
        }
    }

    #[tokio::test]
    async fn cache_hit_with_tool_calls_emits_tool_call_deltas_first() {
        let cached = cached_response(
            "",
            vec![
                ToolCall {
                    id: "c1".into(),
                    name: "get_weather".into(),
                    arguments: json!({ "city": "Tokyo" }),
                    signature: None,
                },
                ToolCall {
                    id: "c2".into(),
                    name: "get_news".into(),
                    arguments: json!({ "topic": "sports" }),
                    signature: None,
                },
            ],
            FinishReason::ToolCalls,
        );
        let (provider, _) = streaming(
            "fake",
            Arc::new(|_| panic!("provider must not be invoked on cache hit")),
        );
        let router = create_router(RouterConfig {
            routes: vec![route(provider, "m1")],
            hooks: vec![Arc::new(CacheHook(cached))],
            ..Default::default()
        })
        .unwrap();
        let (deltas, _) = drain(stream(&router, "go", StreamCallOptions::default())).await;
        assert_eq!(deltas.len(), 3);
        let tcd0 = deltas[0].tool_call_delta.as_ref().unwrap();
        let tcd1 = deltas[1].tool_call_delta.as_ref().unwrap();
        assert_eq!(tcd0.id.as_deref(), Some("c1"));
        assert_eq!(tcd0.name.as_deref(), Some("get_weather"));
        assert_eq!(tcd0.arguments_chunk.as_deref(), Some(r#"{"city":"Tokyo"}"#));
        assert_eq!(tcd1.id.as_deref(), Some("c2"));
        assert_eq!(tcd1.name.as_deref(), Some("get_news"));
        assert_eq!(deltas[2].finish_reason, Some(FinishReason::ToolCalls));
    }

    // ── failover ────────────────────────────────────────────────────────

    fn open_error(name: &str, subkind: ProviderErrorSubkind) -> Arc<dyn Provider> {
        let name = name.to_string();
        streaming(
            &name.clone(),
            Arc::new(move |_| vec![Err(provider_err(subkind, &name))]),
        )
        .0
    }

    #[tokio::test]
    async fn failover_on_open_non_retryable() {
        let a = open_error("A", ProviderErrorSubkind::Authentication);
        let b = deltas_provider("B", vec![text("from-B"), finish(FinishReason::Stop)]);
        let router = router_of(vec![route(a, "mA"), route(b, "mB")]);
        let (deltas, err) = drain(stream(&router, "go", StreamCallOptions::default())).await;
        assert!(err.is_none());
        assert_eq!(deltas[0].text.as_deref(), Some("from-B"));
    }

    #[tokio::test]
    async fn retryable_open_error_also_failovers() {
        let a = open_error("A", ProviderErrorSubkind::RateLimit);
        let b = deltas_provider("B", vec![text("from-B"), finish(FinishReason::Stop)]);
        let router = router_of(vec![route(a, "mA"), route(b, "mB")]);
        let (deltas, err) = drain(stream(&router, "go", StreamCallOptions::default())).await;
        assert!(err.is_none());
        assert_eq!(deltas[0].text.as_deref(), Some("from-B"));
    }

    #[tokio::test]
    async fn all_routes_failed_to_open() {
        let a = open_error("A", ProviderErrorSubkind::Authentication);
        let b = open_error("B", ProviderErrorSubkind::Authentication);
        let router = router_of(vec![route(a, "mA"), route(b, "mB")]);
        let (_deltas, err) = drain(stream(&router, "go", StreamCallOptions::default())).await;
        assert!(matches!(err, Some(RouterError::AllRoutesFailed { .. })));
    }

    #[tokio::test]
    async fn post_yield_error_propagates_no_failover() {
        let (a, _) = streaming(
            "A",
            Arc::new(|_| {
                vec![
                    Ok(text("partial")),
                    Err(RouterError::Network {
                        admitted_fidelity: None,

                        subkind: crate::errors::NetworkErrorSubkind::Other,
                        provider: "A".into(),
                        model: "mA".into(),
                        message: "midstream boom".into(),
                        source: None,
                    }),
                ]
            }),
        );
        let (b, b_seen) = streaming("B", Arc::new(|_| vec![Ok(text("should-not-fire"))]));
        let router = router_of(vec![route(a, "mA"), route(b, "mB")]);
        let (deltas, err) = drain(stream(&router, "go", StreamCallOptions::default())).await;
        assert_eq!(deltas.len(), 1);
        assert_eq!(deltas[0].text.as_deref(), Some("partial"));
        assert!(err.is_some(), "post-yield error must propagate");
        assert_eq!(b_seen.lock().unwrap().len(), 0, "B must never see traffic");
    }

    fn count_injected(req: &ChatRequest) -> usize {
        req.messages
            .iter()
            .filter(|m| matches!(m, Message::System { content, .. } if content == "INJECTED"))
            .count()
    }
    struct InjectHook;
    #[async_trait]
    impl Hook for InjectHook {
        async fn on_pre_submit(
            &self,
            mut req: ChatRequest,
            _ctx: &HookCtx,
        ) -> Result<ChatRequest, RouterError> {
            let mut messages = vec![Message::System {
                prompt_cache_breakpoint: None,
                content: "INJECTED".into(),
            }];
            messages.append(&mut req.messages);
            req.messages = messages;
            Ok(req)
        }
    }

    #[tokio::test]
    async fn mutating_pre_submit_once_per_route_over_failover() {
        let (a, a_seen) = streaming(
            "A",
            Arc::new(|_| vec![Err(provider_err(ProviderErrorSubkind::Authentication, "A"))]),
        );
        let (b, b_seen) = streaming(
            "B",
            Arc::new(|_| vec![Ok(text("from-B")), Ok(finish(FinishReason::Stop))]),
        );
        let router = create_router(RouterConfig {
            routes: vec![route(a, "mA"), route(b, "mB")],
            hooks: vec![Arc::new(InjectHook)],
            ..Default::default()
        })
        .unwrap();
        drain(stream(&router, "go", StreamCallOptions::default())).await;
        let sa = a_seen.lock().unwrap();
        let sb = b_seen.lock().unwrap();
        assert_eq!(sa.len(), 1);
        assert_eq!(sb.len(), 1);
        assert_eq!(count_injected(&sa[0]), 1);
        assert_eq!(
            count_injected(&sb[0]),
            1,
            "must NOT accumulate across failovers"
        );
    }

    #[tokio::test]
    async fn overlays_route_model_on_failover() {
        let a = open_error("A", ProviderErrorSubkind::Authentication);
        let (b, b_seen) = streaming(
            "B",
            Arc::new(|_| vec![Ok(text("from B")), Ok(finish(FinishReason::Stop))]),
        );
        let router = router_of(vec![route(a, "a-model"), route(b, "b-model")]);
        let input = ChatRequest::builder()
            .model("placeholder")
            .messages(vec![Message::User {
                content: MessageContent::Text("go".into()),
            }])
            .build();
        let (deltas, _) = drain(stream(&router, input, StreamCallOptions::default())).await;
        assert_eq!(deltas[0].text.as_deref(), Some("from B"));
        assert_eq!(b_seen.lock().unwrap()[0].model, "b-model");
    }

    // ── accumulator + onCompletion / onResponse ─────────────────────────

    struct CaptureCompletion(Arc<Mutex<Option<ChatResponse>>>);
    #[async_trait]
    impl Hook for CaptureCompletion {
        async fn on_completion(
            &self,
            res: ChatResponse,
            _ctx: &HookCtx,
        ) -> Result<ChatResponse, RouterError> {
            *self.0.lock().unwrap() = Some(res.clone());
            Ok(res)
        }
    }

    #[tokio::test]
    async fn on_completion_with_assembled_response() {
        let provider = deltas_provider(
            "fake",
            vec![
                text("Hello"),
                text(" world"),
                finish(FinishReason::Stop),
                usage_delta(usage(5, 2, 7)),
            ],
        );
        let captured = Arc::new(Mutex::new(None));
        let router = create_router(RouterConfig {
            routes: vec![route(provider, "m1")],
            hooks: vec![Arc::new(CaptureCompletion(Arc::clone(&captured)))],
            ..Default::default()
        })
        .unwrap();
        drain(stream(&router, "go", StreamCallOptions::default())).await;
        let assembled = captured
            .lock()
            .unwrap()
            .clone()
            .expect("onCompletion fired");
        assert_eq!(assembled.text, "Hello world");
        assert_eq!(assembled.finish_reason, FinishReason::Stop);
        assert_eq!(assembled.usage.input_tokens, 5);
        assert_eq!(assembled.usage.output_tokens, 2);
    }

    #[tokio::test]
    async fn assembles_tool_calls_from_fragments() {
        let provider = deltas_provider(
            "fake",
            vec![
                ChatDelta {
                    tool_call_delta: Some(ToolCallDelta {
                        index: 0,
                        id: Some("call_1".into()),
                        name: Some("get_weather".into()),
                        arguments_chunk: None,
                        signature: None,
                    }),
                    ..Default::default()
                },
                ChatDelta {
                    tool_call_delta: Some(ToolCallDelta {
                        index: 0,
                        id: None,
                        name: None,
                        arguments_chunk: Some(r#"{"city":""#.into()),
                        signature: None,
                    }),
                    ..Default::default()
                },
                ChatDelta {
                    fidelity: None,
                    tool_call_delta: Some(ToolCallDelta {
                        index: 0,
                        id: None,
                        name: None,
                        arguments_chunk: Some(r#"Paris"}"#.into()),
                        signature: None,
                    }),
                    ..Default::default()
                },
                finish(FinishReason::ToolCalls),
            ],
        );
        let captured = Arc::new(Mutex::new(None));
        let router = create_router(RouterConfig {
            routes: vec![route(provider, "m1")],
            hooks: vec![Arc::new(CaptureCompletion(Arc::clone(&captured)))],
            ..Default::default()
        })
        .unwrap();
        drain(stream(&router, "go", StreamCallOptions::default())).await;
        let assembled = captured.lock().unwrap().clone().unwrap();
        assert_eq!(assembled.tool_calls.len(), 1);
        let tc = &assembled.tool_calls[0];
        assert_eq!(tc.id, "call_1");
        assert_eq!(tc.name, "get_weather");
        assert_eq!(tc.arguments, json!({ "city": "Paris" }));
    }

    struct RedactHook;
    #[async_trait]
    impl Hook for RedactHook {
        async fn on_chunk(
            &self,
            mut delta: ChatDelta,
            _state: &crate::hooks::StreamState,
            _ctx: &HookCtx,
        ) -> Result<ChunkOutcome, RouterError> {
            if delta.text.is_some() {
                delta.text = Some("[REDACTED]".into());
            }
            Ok(ChunkOutcome::passthrough(delta))
        }
    }

    #[tokio::test]
    async fn accumulator_runs_post_on_chunk() {
        let provider = deltas_provider(
            "fake",
            vec![
                text("SECRET"),
                finish(FinishReason::Stop),
                usage_delta(usage(1, 1, 2)),
            ],
        );
        let captured = Arc::new(Mutex::new(None));
        let router = create_router(RouterConfig {
            routes: vec![route(provider, "m1")],
            hooks: vec![
                Arc::new(RedactHook),
                Arc::new(CaptureCompletion(Arc::clone(&captured))),
            ],
            ..Default::default()
        })
        .unwrap();
        let (deltas, _) = drain(stream(&router, "go", StreamCallOptions::default())).await;
        let yielded: Vec<_> = deltas.iter().filter_map(|d| d.text.clone()).collect();
        assert_eq!(yielded, vec!["[REDACTED]"]);
        let assembled = captured.lock().unwrap().clone().unwrap();
        assert_eq!(
            assembled.text, "[REDACTED]",
            "accumulator runs POST-onChunk"
        );
    }

    #[tokio::test]
    async fn emits_metadata_only_stream_sink_events() {
        #[derive(Clone)]
        enum Ev {
            Start,
            Chunk(StreamChunkEvent),
            End(Box<StreamEndEvent>),
        }
        struct MetaSink(Arc<Mutex<Vec<Ev>>>);
        #[async_trait]
        impl Sink for MetaSink {
            async fn on_stream_start(&self, _e: &StreamStartEvent) -> Result<(), BoxError> {
                self.0.lock().unwrap().push(Ev::Start);
                Ok(())
            }
            async fn on_stream_chunk(&self, e: &StreamChunkEvent) -> Result<(), BoxError> {
                self.0.lock().unwrap().push(Ev::Chunk(e.clone()));
                Ok(())
            }
            async fn on_stream_end(&self, e: &StreamEndEvent) -> Result<(), BoxError> {
                self.0.lock().unwrap().push(Ev::End(Box::new(e.clone())));
                Ok(())
            }
        }
        let provider = deltas_provider(
            "fake",
            vec![
                text("Hi"),
                ChatDelta {
                    reasoning: Some("think".into()),
                    ..Default::default()
                },
                ChatDelta {
                    tool_call_delta: Some(ToolCallDelta {
                        index: 0,
                        id: None,
                        name: None,
                        arguments_chunk: Some(r#"{"city":"Paris"}"#.into()),
                        signature: None,
                    }),
                    ..Default::default()
                },
                finish(FinishReason::ToolCalls),
                usage_delta(usage(3, 2, 5)),
            ],
        );
        let events = Arc::new(Mutex::new(Vec::new()));
        let router = create_router(RouterConfig {
            routes: vec![route(provider, "m1")],
            sinks: vec![Arc::new(MetaSink(Arc::clone(&events)))],
            ..Default::default()
        })
        .unwrap();
        drain(stream(&router, "go", StreamCallOptions::default())).await;
        let events = events.lock().unwrap();
        // start + 5 chunks + end. Start fires before the loop; End after the
        // per-chunk sink tasks are joined — so Start is first, End is last.
        assert_eq!(events.len(), 7);
        assert!(matches!(events[0], Ev::Start));
        assert!(matches!(events[6], Ev::End(_)));
        // Per-chunk sinks are fire-and-forget (spawned), so completion order
        // isn't guaranteed; sort by chunk_index to assert per-chunk payloads.
        let mut chunks: Vec<&StreamChunkEvent> = events
            .iter()
            .filter_map(|e| if let Ev::Chunk(c) = e { Some(c) } else { None })
            .collect();
        chunks.sort_by_key(|c| c.chunk_index);
        assert_eq!(
            chunks.iter().map(|c| c.chunk_index).collect::<Vec<_>>(),
            vec![0, 1, 2, 3, 4]
        );
        assert_eq!(
            chunks
                .iter()
                .map(|c| c.text_delta_chars)
                .collect::<Vec<_>>(),
            vec![2, 0, 0, 0, 0]
        );
        assert_eq!(
            chunks
                .iter()
                .map(|c| c.reasoning_delta_chars)
                .collect::<Vec<_>>(),
            vec![0, 5, 0, 0, 0]
        );
        assert_eq!(
            chunks
                .iter()
                .map(|c| c.tool_argument_delta_chars)
                .collect::<Vec<_>>(),
            vec![0, 0, 16, 0, 0]
        );
        assert!(chunks[3].has_finish_reason);
        assert!(chunks[4].has_usage);
        if let Ev::End(end) = &events[6] {
            assert_eq!(end.chunk_count, 5);
            assert_eq!(end.text_chars, 2);
            assert_eq!(end.reasoning_chars, 5);
            assert_eq!(end.tool_argument_chars, 16);
            assert!(end.time_to_first_chunk_ms.is_some());
            assert!(end.time_to_first_token_ms.is_some());
        } else {
            panic!("expected End");
        }
    }

    #[tokio::test]
    #[ignore = "manual timing test"]
    async fn early_drop_awaits_chunk_sinks_before_stream_end() {
        // Ordering guard: on an early consumer drop the stream-end trio must wait
        // for the in-flight per-chunk sink tasks, so no `on_stream_chunk` event
        // can land AFTER `on_stream_end`.
        #[derive(Clone, Copy, Debug, PartialEq)]
        enum Ev {
            Chunk,
            End,
        }
        struct OrderSink(Arc<Mutex<Vec<Ev>>>);
        #[async_trait]
        impl Sink for OrderSink {
            async fn on_stream_chunk(&self, _e: &StreamChunkEvent) -> Result<(), BoxError> {
                // Slow: without the fix the drop-fired end trio races ahead and
                // records End before this Chunk.
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                self.0.lock().unwrap().push(Ev::Chunk);
                Ok(())
            }
            async fn on_stream_end(&self, _e: &StreamEndEvent) -> Result<(), BoxError> {
                self.0.lock().unwrap().push(Ev::End);
                Ok(())
            }
        }

        // Provider: yield one delta, then block so the consumer can drop while the
        // stream is suspended mid-flight.
        struct OneThenPending {
            caps: CapabilitySet,
        }
        #[async_trait]
        impl Provider for OneThenPending {
            fn name(&self) -> &str {
                "block"
            }
            fn capabilities(&self) -> &CapabilitySet {
                &self.caps
            }
            fn implements_method_capability(&self, cap: ProviderCapability) -> bool {
                cap == ProviderCapability::Streaming
            }
            async fn chat(
                &self,
                _r: ChatRequest,
                _c: RequestContext,
            ) -> Result<ChatResponse, RouterError> {
                unreachable!("stream path")
            }
            fn stream(&self, _r: ChatRequest, _c: RequestContext) -> ChatStream {
                Box::pin(async_stream::stream! {
                    yield Ok(ChatDelta {  text: Some("hi".into()), ..Default::default() });
                    futures::future::pending::<()>().await;
                })
            }
        }

        let mut caps = CapabilitySet::new();
        caps.insert(ProviderCapability::Streaming);
        let events = Arc::new(Mutex::new(Vec::new()));
        let router = create_router(RouterConfig {
            routes: vec![route(Arc::new(OneThenPending { caps }), "m1")],
            sinks: vec![Arc::new(OrderSink(Arc::clone(&events)))],
            ..Default::default()
        })
        .unwrap();

        let mut s = stream(&router, "go", StreamCallOptions::default());
        // Pull one delta (the chunk-sink task is spawned before the yield), then
        // drop mid-stream.
        let first = s.next().await;
        assert!(matches!(first, Some(Ok(_))));
        drop(s);

        // Let both the (detached) end trio and the slow chunk sink settle.
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        let events = events.lock().unwrap();
        assert_eq!(
            &*events,
            &[Ev::Chunk, Ev::End],
            "on_stream_chunk must complete before on_stream_end on early drop"
        );
    }

    // ── observer ordering (deferred from #7) ────────────────────────────

    fn recording_observer() -> (Arc<dyn Observer>, Arc<Mutex<Vec<LifecycleEvent>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let e2 = Arc::clone(&events);
        let observer: Arc<dyn Observer> =
            Arc::new(move |e: &LifecycleEvent| e2.lock().unwrap().push(e.clone()));
        (observer, events)
    }

    #[tokio::test]
    async fn observers_full_stream_sequence_stream_end_before_completion() {
        let (observer, events) = recording_observer();
        let provider = deltas_provider(
            "fake",
            vec![
                text("a"),
                text("b"),
                text("c"),
                finish(FinishReason::Stop),
                usage_delta(usage(1, 3, 4)),
            ],
        );
        let router = create_router(RouterConfig {
            routes: vec![route(provider, "m1")],
            observers: vec![observer],
            ..Default::default()
        })
        .unwrap();
        drain(stream(&router, "go", StreamCallOptions::default())).await;
        let stages: Vec<LifecycleStage> = events
            .lock()
            .unwrap()
            .iter()
            .map(LifecycleEvent::stage)
            .collect();
        assert_eq!(
            stages,
            vec![
                LifecycleStage::RouteSelect,
                LifecycleStage::PreSubmit,
                LifecycleStage::StreamStart,
                LifecycleStage::Chunk,
                LifecycleStage::Chunk,
                LifecycleStage::Chunk,
                LifecycleStage::Chunk,
                LifecycleStage::Chunk,
                LifecycleStage::StreamEnd,
                LifecycleStage::Completion,
            ]
        );
        let se = stages
            .iter()
            .position(|s| *s == LifecycleStage::StreamEnd)
            .unwrap();
        let co = stages
            .iter()
            .position(|s| *s == LifecycleStage::Completion)
            .unwrap();
        assert!(se < co, "stream-end must fire before completion");
    }

    #[tokio::test]
    async fn no_streaming_capability_is_configuration_error() {
        // A chat-only provider (no Streaming capability) → terminal Configuration.
        struct ChatOnly;
        #[async_trait]
        impl Provider for ChatOnly {
            fn name(&self) -> &str {
                "chat-only"
            }
            fn capabilities(&self) -> &CapabilitySet {
                static EMPTY: std::sync::OnceLock<CapabilitySet> = std::sync::OnceLock::new();
                EMPTY.get_or_init(CapabilitySet::new)
            }
            async fn chat(
                &self,
                _req: ChatRequest,
                _ctx: RequestContext,
            ) -> Result<ChatResponse, RouterError> {
                unreachable!()
            }
        }
        let router = router_of(vec![route(Arc::new(ChatOnly), "m1")]);
        let (_d, err) = drain(stream(&router, "go", StreamCallOptions::default())).await;
        assert!(matches!(
            err,
            Some(RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::InvalidConfig,
                ..
            })
        ));
    }

    // ── stream-end drop guard (FINDING-1) ───────────────────────────────

    struct EndSink(Arc<Mutex<Vec<StreamEndEvent>>>);
    #[async_trait]
    impl Sink for EndSink {
        async fn on_stream_end(&self, e: &StreamEndEvent) -> Result<(), BoxError> {
            self.0.lock().unwrap().push(e.clone());
            Ok(())
        }
    }

    /// Let any detached drop-fired stream-end task run to completion.
    async fn settle() {
        for _ in 0..16 {
            tokio::task::yield_now().await;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }

    // .take(1)-then-drop fires the trio exactly once, with REAL counts, no error.
    #[tokio::test]
    #[ignore = "manual timing test"]
    async fn drop_mid_stream_fires_trio_once_with_real_counts() {
        let ends = Arc::new(Mutex::new(Vec::new()));
        let provider = deltas_provider("fake", vec![text("a"), text("b"), text("c")]);
        let router = create_router(RouterConfig {
            routes: vec![route(provider, "m1")],
            sinks: vec![Arc::new(EndSink(Arc::clone(&ends)))],
            ..Default::default()
        })
        .unwrap();
        let mut s = stream(&router, "go", StreamCallOptions::default());
        let first = s.next().await.unwrap().unwrap();
        assert_eq!(first.text.as_deref(), Some("a"));
        drop(s); // consumer drops mid-stream
        settle().await;
        let ends = ends.lock().unwrap();
        assert_eq!(ends.len(), 1, "stream-end fires exactly once on drop");
        assert_eq!(
            ends[0].chunk_count, 1,
            "REAL count — one delta was consumed"
        );
        assert!(ends[0].error.is_none(), "consumer drop is not an error");
    }

    // Natural close fires the trio once and the guard stays inert (no double-fire).
    #[tokio::test]
    async fn natural_close_fires_trio_once_guard_inert() {
        let ends = Arc::new(Mutex::new(Vec::new()));
        let provider = deltas_provider("fake", vec![text("a"), finish(FinishReason::Stop)]);
        let router = create_router(RouterConfig {
            routes: vec![route(provider, "m1")],
            sinks: vec![Arc::new(EndSink(Arc::clone(&ends)))],
            ..Default::default()
        })
        .unwrap();
        drain(stream(&router, "go", StreamCallOptions::default())).await;
        settle().await; // a stray drop-fire would show up here
        assert_eq!(ends.lock().unwrap().len(), 1);
    }

    // A mid-stream error fires the trio once inline (carrying the error); the
    // guard is inert afterward.
    #[tokio::test]
    async fn mid_stream_error_fires_trio_once_with_error() {
        let ends = Arc::new(Mutex::new(Vec::new()));
        let (provider, _) = streaming(
            "A",
            Arc::new(|_| {
                vec![
                    Ok(text("a")),
                    Err(RouterError::Network {
                        admitted_fidelity: None,

                        subkind: crate::errors::NetworkErrorSubkind::Other,
                        provider: "A".into(),
                        model: "mA".into(),
                        message: "boom".into(),
                        source: None,
                    }),
                ]
            }),
        );
        let router = create_router(RouterConfig {
            routes: vec![route(provider, "m1")],
            sinks: vec![Arc::new(EndSink(Arc::clone(&ends)))],
            ..Default::default()
        })
        .unwrap();
        let (deltas, err) = drain(stream(&router, "go", StreamCallOptions::default())).await;
        assert_eq!(deltas.len(), 1);
        assert!(err.is_some());
        settle().await;
        let ends = ends.lock().unwrap();
        assert_eq!(
            ends.len(),
            1,
            "exactly one stream-end (inline; guard inert)"
        );
        assert!(
            ends[0].error.is_some(),
            "inline error path carries the error"
        );
    }

    // Drop before the first poll fires nothing — the started gate (the stream
    // never opened / stream-start never fired).
    // ── HookCtx.route_index on the STREAM runner (round-3 finding #1, QA N1) ──
    // The run_call path is covered in chat.rs; pin the byte-symmetric
    // run_stream_call path too.

    /// on_route_select → record `ctx.route_index`, no override.
    struct StreamRecordIndexHook(Arc<Mutex<Vec<Option<usize>>>>);
    #[async_trait]
    impl Hook for StreamRecordIndexHook {
        async fn on_route_select(
            &self,
            _routes: &[Route],
            _req: &ChatRequest,
            ctx: &HookCtx,
        ) -> Result<Option<Route>, RouterError> {
            self.0.lock().unwrap().push(ctx.route_index);
            Ok(None)
        }
    }

    #[tokio::test]
    async fn stream_route_index_is_positional_across_failover() {
        use std::sync::atomic::{AtomicU32, Ordering};
        // ONE shared provider behind two IDENTICAL routes (same Arc + model): a
        // pre-yield error on the first open forces failover; positional indices
        // must be Some(0) then Some(1), never collapsed to Some(0) twice.
        let calls = Arc::new(AtomicU32::new(0));
        let cc = Arc::clone(&calls);
        let (provider, _) = streaming(
            "shared",
            Arc::new(move |_| {
                if cc.fetch_add(1, Ordering::SeqCst) == 0 {
                    vec![Err(provider_err(
                        ProviderErrorSubkind::Authentication,
                        "shared",
                    ))]
                } else {
                    vec![Ok(text("hi")), Ok(finish(FinishReason::Stop))]
                }
            }),
        );
        let indices = Arc::new(Mutex::new(Vec::new()));
        let router = create_router(RouterConfig {
            routes: vec![route(Arc::clone(&provider), "m"), route(provider, "m")],
            hooks: vec![Arc::new(StreamRecordIndexHook(Arc::clone(&indices)))],
            ..Default::default()
        })
        .unwrap();
        let (deltas, err) = drain(stream(&router, "go", StreamCallOptions::default())).await;
        assert!(err.is_none(), "{err:?}");
        assert_eq!(
            deltas
                .iter()
                .filter_map(|d| d.text.clone())
                .collect::<String>(),
            "hi"
        );
        assert_eq!(*indices.lock().unwrap(), vec![Some(0), Some(1)]);
    }
}
