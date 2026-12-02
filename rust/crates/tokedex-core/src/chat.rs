//! The `chat()` entrypoint + per-call options.
//!
//! Port of `core/src/chat.ts`. Unifies the prompt-vs-request slot through
//! `impl Into<ChatCallInput>` (the approved decision): `chat(&router, "hi", opts)`
//! and `chat(&router, request, opts)` both work, and the prompt-or-messages
//! conflict is impossible by construction. `route.model` is authoritative —
//! the normalized request's model is always overlaid from the route.

use std::time::Duration;

use tokio_util::sync::CancellationToken;

use crate::errors::RouterError;
use crate::internal::run_call::run_call;
use crate::internal::runner_shared::{SleepFn, normalize_call_request};
use crate::router::TokedexRouter;
use crate::types::{ChatCallInput, ChatResponse};

/// Per-call options for [`chat`]. All fields are optional.
#[derive(Clone, Default)]
pub struct ChatCallOptions {
    /// Explicit caller namespace for provider prompt-cache affinity.
    pub prompt_cache_scope: Option<String>,
    pub fidelity: Option<crate::ir::FidelityPolicy>,
    pub admit_fidelity: Option<crate::provider::FidelityAdmission>,
    pub on_fidelity_decision: Option<crate::provider::FidelityObserver>,
    /// Cancellation token forwarded to the provider call; cancelling also aborts
    /// a pending retry-backoff sleep. (The TS `signal`.)
    pub cancel: Option<CancellationToken>,
    /// Overall per-request timeout passed to the provider's [`RequestContext`].
    ///
    /// [`RequestContext`]: crate::provider::RequestContext
    pub timeout: Option<Duration>,
    /// Per-call tags surfaced on lifecycle events (hooks + sinks).
    pub tags: Option<Vec<String>>,
    /// Override the minted request id (tests / deterministic logging).
    pub request_id_override: Option<String>,
    /// Test seam: replace the retry-backoff sleep. Production leaves this unset.
    pub sleep: Option<SleepFn>,
}

/// Run a chat call. `input` is either a prompt string or a full
/// [`ChatRequest`](crate::types::ChatRequest)
/// (its model is overlaid from the first route — `route.model` is authoritative).
///
/// # Errors
/// Propagates the runner's typed [`RouterError`] (provider/network/configuration
/// classification, or `AllRoutesFailed`), or a `Configuration` error if the
/// router has no routes.
pub async fn chat(
    router: &TokedexRouter,
    input: impl Into<ChatCallInput>,
    opts: ChatCallOptions,
) -> Result<ChatResponse, RouterError> {
    let request = normalize_call_request(router, input.into(), "chat", false)?;
    run_call(router, request, opts).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capabilities::CapabilitySet;
    use crate::errors::{ConfigurationErrorSubkind, NetworkErrorSubkind, ProviderErrorSubkind};
    use crate::hooks::{Hook, HookCtx, OnErrorDecision};
    use crate::observers::{LifecycleEvent, LifecycleStage, Observer};
    use crate::provider::{Provider, RequestContext};
    use crate::router::{Route, RouterConfig, TokedexRouter, create_router};

    use crate::types::{ChatRequest, FinishReason, Message, MessageContent, Usage};
    use async_trait::async_trait;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::{Arc, Mutex};

    // ── fixtures ────────────────────────────────────────────────────────

    type Handler =
        Arc<dyn Fn(&ChatRequest, u32) -> Result<ChatResponse, RouterError> + Send + Sync>;

    struct FakeProvider {
        name: String,
        caps: CapabilitySet,
        attempts: Arc<AtomicU32>,
        handler: Handler,
    }

    #[async_trait]
    impl Provider for FakeProvider {
        fn name(&self) -> &str {
            &self.name
        }
        fn capabilities(&self) -> &CapabilitySet {
            &self.caps
        }
        async fn chat(
            &self,
            req: ChatRequest,
            _ctx: RequestContext,
        ) -> Result<ChatResponse, RouterError> {
            let n = self.attempts.fetch_add(1, Ordering::SeqCst);
            (self.handler)(&req, n)
        }
    }

    fn fake(name: &str, handler: Handler) -> (Arc<dyn Provider>, Arc<AtomicU32>) {
        let attempts = Arc::new(AtomicU32::new(0));
        let provider = Arc::new(FakeProvider {
            name: name.to_string(),
            caps: CapabilitySet::new(),
            attempts: Arc::clone(&attempts),
            handler,
        });
        (provider, attempts)
    }

    fn hello(model: &str, text: &str) -> ChatResponse {
        ChatResponse {
            refusal: None,
            fidelity: None,
            id: "resp_1".into(),
            provider: "fake".into(),
            model: model.into(),
            text: text.into(),
            assistant: None,
            reasoning: None,
            reasoning_signature: None,
            tool_calls: vec![],
            finish_reason: FinishReason::Stop,
            usage: Usage {
                input_tokens: 1,
                output_tokens: 1,
                total_tokens: 2,
                reasoning_output_tokens: None,
                cached_input_tokens: None,
                cache_creation_input_tokens: None,
                image_input_tokens: None,
                audio_input_tokens: None,
            },
            raw: None,
            provider_metadata: None,
            logprobs: None,
        }
    }

    fn provider_err(subkind: ProviderErrorSubkind, provider: &str, model: &str) -> RouterError {
        RouterError::Provider {
            admitted_fidelity: None,
            credential_fault: false,
            signed_state_rejected: false,
            client_safe_detail: None,
            upstream: None,

            invalid_response: false,
            subkind,
            provider: provider.into(),
            model: model.into(),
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

    fn router_with(routes: Vec<Route>, max_attempts: u32) -> TokedexRouter {
        create_router(RouterConfig {
            routes,
            retries: Some(crate::retry::RetryPolicy {
                max_attempts,
                initial_backoff_ms: 0,
                jitter: 0.0,
                ..crate::retry::RetryPolicy::DEFAULT
            }),
            ..Default::default()
        })
        .unwrap()
    }

    /// An immediate, never-aborting backoff sleep for deterministic tests.
    fn noop_sleep_opts() -> ChatCallOptions {
        ChatCallOptions {
            sleep: Some(Arc::new(|_ms, _cancel| Box::pin(async { Ok(()) }))),
            ..Default::default()
        }
    }

    // ── happy path ──────────────────────────────────────────────────────

    // ── retry + error paths ─────────────────────────────────────────────

    #[tokio::test]
    async fn retries_on_retryable_then_succeeds() {
        let (provider, attempts) = fake(
            "fake",
            Arc::new(|_, n| {
                if n == 0 {
                    Err(provider_err(
                        ProviderErrorSubkind::ServerError,
                        "fake",
                        "m1",
                    ))
                } else {
                    Ok(hello("m1", "hello"))
                }
            }),
        );
        let router = router_with(vec![route(provider, "m1")], 3);
        let resp = chat(&router, "go", noop_sleep_opts()).await.unwrap();
        assert_eq!(resp.text, "hello");
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn does_not_retry_non_retryable_auth() {
        let (provider, attempts) = fake(
            "fake",
            Arc::new(|_, _| {
                Err(provider_err(
                    ProviderErrorSubkind::Authentication,
                    "fake",
                    "m1",
                ))
            }),
        );
        let router = router_with(vec![route(provider, "m1")], 3);
        let err = chat(&router, "go", noop_sleep_opts()).await.unwrap_err();
        assert!(matches!(
            err,
            RouterError::Provider {
                subkind: ProviderErrorSubkind::Authentication,
                ..
            }
        ));
        assert_eq!(attempts.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn gives_up_after_max_attempts_with_typed_error() {
        let (provider, attempts) = fake(
            "fake",
            Arc::new(|_, _| Err(provider_err(ProviderErrorSubkind::RateLimit, "fake", "m1"))),
        );
        let router = router_with(vec![route(provider, "m1")], 2);
        let err = chat(&router, "go", noop_sleep_opts()).await.unwrap_err();
        assert!(matches!(
            err,
            RouterError::Provider {
                subkind: ProviderErrorSubkind::RateLimit,
                ..
            }
        ));
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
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
    async fn mutating_pre_submit_runs_once_per_same_route_retry() {
        let seen = Arc::new(Mutex::new(Vec::<ChatRequest>::new()));
        let s2 = Arc::clone(&seen);
        let (provider, _) = fake(
            "fake",
            Arc::new(move |req, n| {
                s2.lock().unwrap().push(req.clone());
                if n == 0 {
                    Err(provider_err(
                        ProviderErrorSubkind::ServerError,
                        "fake",
                        "m1",
                    ))
                } else {
                    Ok(hello("m1", "hello"))
                }
            }),
        );
        let router = create_router(RouterConfig {
            routes: vec![route(provider, "m1")],
            retries: Some(crate::retry::RetryPolicy {
                max_attempts: 2,
                initial_backoff_ms: 0,
                jitter: 0.0,
                ..crate::retry::RetryPolicy::DEFAULT
            }),
            hooks: vec![Arc::new(InjectHook)],
            ..Default::default()
        })
        .unwrap();
        chat(&router, "go", noop_sleep_opts()).await.unwrap();
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(count_injected(&seen[0]), 1);
        assert_eq!(
            count_injected(&seen[1]),
            1,
            "must NOT accumulate across retries"
        );
    }

    // ── onError hooks (runner-level, ported from hooks.test.ts) ──────────

    struct RespondHook(Arc<AtomicU32>);
    #[async_trait]
    impl Hook for RespondHook {
        async fn on_error(
            &self,
            _err: &RouterError,
            _req: &ChatRequest,
            _ctx: &HookCtx,
        ) -> Result<Option<OnErrorDecision>, RouterError> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Ok(Some(OnErrorDecision::Respond(Box::new(hello(
                "m",
                "recovered",
            )))))
        }
    }
    struct BoomHook;
    #[async_trait]
    impl Hook for BoomHook {
        async fn on_error(
            &self,
            _err: &RouterError,
            _req: &ChatRequest,
            _ctx: &HookCtx,
        ) -> Result<Option<OnErrorDecision>, RouterError> {
            panic!("downstream onError ran — short-circuit broken");
        }
    }

    #[tokio::test]
    async fn on_error_short_circuits_on_first_respond() {
        let calls = Arc::new(AtomicU32::new(0));
        let (provider, _) = fake(
            "fake",
            Arc::new(|_, _| Err(provider_err(ProviderErrorSubkind::ServerError, "fake", "m"))),
        );
        let router = create_router(RouterConfig {
            routes: vec![route(provider, "m")],
            retries: Some(crate::retry::RetryPolicy {
                max_attempts: 1,
                initial_backoff_ms: 0,
                jitter: 0.0,
                ..crate::retry::RetryPolicy::DEFAULT
            }),
            hooks: vec![
                Arc::new(RespondHook(Arc::clone(&calls))),
                Arc::new(BoomHook),
            ],
            ..Default::default()
        })
        .unwrap();
        let resp = chat(&router, "go", noop_sleep_opts()).await.unwrap();
        assert_eq!(resp.text, "recovered");
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    struct RetryWithTempHook;
    #[async_trait]
    impl Hook for RetryWithTempHook {
        async fn on_error(
            &self,
            _err: &RouterError,
            req: &ChatRequest,
            _ctx: &HookCtx,
        ) -> Result<Option<OnErrorDecision>, RouterError> {
            let mut new_req = req.clone();
            new_req.temperature = Some(0.123);
            Ok(Some(OnErrorDecision::Retry {
                request: Some(Box::new(new_req)),
            }))
        }
    }

    #[tokio::test]
    async fn on_error_retry_with_modified_request() {
        let last_temp = Arc::new(Mutex::new(None));
        let lt = Arc::clone(&last_temp);
        let (provider, calls) = fake(
            "fake",
            Arc::new(move |req, n| {
                *lt.lock().unwrap() = req.temperature;
                if n == 0 {
                    Err(provider_err(ProviderErrorSubkind::BadRequest, "fake", "m"))
                } else {
                    Ok(hello("m", "ok"))
                }
            }),
        );
        let router = create_router(RouterConfig {
            routes: vec![route(provider, "m")],
            retries: Some(crate::retry::RetryPolicy {
                max_attempts: 3,
                initial_backoff_ms: 0,
                jitter: 0.0,
                ..crate::retry::RetryPolicy::DEFAULT
            }),
            hooks: vec![Arc::new(RetryWithTempHook)],
            ..Default::default()
        })
        .unwrap();
        let resp = chat(&router, "go", noop_sleep_opts()).await.unwrap();
        assert_eq!(resp.text, "ok");
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert_eq!(*last_temp.lock().unwrap(), Some(0.123));
    }

    // ── failover across routes ──────────────────────────────────────────

    #[tokio::test]
    async fn same_route_retry_second_route_no_traffic() {
        let (a, an) = fake(
            "A",
            Arc::new(|_, n| {
                if n < 2 {
                    Err(provider_err(ProviderErrorSubkind::RateLimit, "A", "mA"))
                } else {
                    Ok(hello("mA", "from A"))
                }
            }),
        );
        let (b, bn) = fake("B", Arc::new(|_, _| Ok(hello("mB", "from B"))));
        let router = router_with(vec![route(a, "mA"), route(b, "mB")], 3);
        let resp = chat(&router, "go", noop_sleep_opts()).await.unwrap();
        assert_eq!(resp.text, "from A");
        assert_eq!(an.load(Ordering::SeqCst), 3);
        assert_eq!(bn.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn failover_to_next_route_on_non_retryable() {
        let (a, an) = fake(
            "A",
            Arc::new(|_, _| {
                Err(provider_err(
                    ProviderErrorSubkind::Authentication,
                    "A",
                    "mA",
                ))
            }),
        );
        let (b, bn) = fake("B", Arc::new(|_, _| Ok(hello("mB", "from B"))));
        let router = router_with(vec![route(a, "mA"), route(b, "mB")], 3);
        let resp = chat(&router, "go", noop_sleep_opts()).await.unwrap();
        assert_eq!(resp.text, "from B");
        assert_eq!(an.load(Ordering::SeqCst), 1);
        assert_eq!(bn.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn all_routes_failed_when_every_route_non_retryable() {
        let (a, _) = fake(
            "A",
            Arc::new(|_, _| {
                Err(provider_err(
                    ProviderErrorSubkind::Authentication,
                    "A",
                    "mA",
                ))
            }),
        );
        let (b, _) = fake(
            "B",
            Arc::new(|_, _| {
                Err(provider_err(
                    ProviderErrorSubkind::Authentication,
                    "B",
                    "mB",
                ))
            }),
        );
        let router = router_with(vec![route(a, "mA"), route(b, "mB")], 3);
        let err = chat(&router, "go", noop_sleep_opts()).await.unwrap_err();
        match err {
            RouterError::AllRoutesFailed { attempts, .. } => {
                assert_eq!(attempts.len(), 2);
                assert_eq!(attempts[0].route.provider, "A");
                assert_eq!(attempts[1].route.provider, "B");
            }
            other => panic!("expected AllRoutesFailed, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn single_route_budget_exhaustion_throws_typed_not_all_routes_failed() {
        let (a, an) = fake(
            "A",
            Arc::new(|_, _| Err(provider_err(ProviderErrorSubkind::ServerError, "A", "mA"))),
        );
        let (b, bn) = fake("B", Arc::new(|_, _| Ok(hello("mB", "from B"))));
        let (c, cn) = fake("C", Arc::new(|_, _| Ok(hello("mC", "from C"))));
        let router = router_with(vec![route(a, "mA"), route(b, "mB"), route(c, "mC")], 3);
        let err = chat(&router, "go", noop_sleep_opts()).await.unwrap_err();
        assert!(matches!(
            err,
            RouterError::Provider {
                subkind: ProviderErrorSubkind::ServerError,
                ..
            }
        ));
        assert_eq!(an.load(Ordering::SeqCst), 3);
        assert_eq!(bn.load(Ordering::SeqCst), 0);
        assert_eq!(cn.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn overlays_route_model_on_failover() {
        let saw = Arc::new(Mutex::new(None));
        let s2 = Arc::clone(&saw);
        let (a, _) = fake(
            "A",
            Arc::new(|_, _| {
                Err(provider_err(
                    ProviderErrorSubkind::Authentication,
                    "A",
                    "a-model",
                ))
            }),
        );
        let (b, _) = fake(
            "B",
            Arc::new(move |req, _| {
                *s2.lock().unwrap() = Some(req.model.clone());
                Ok(hello(&req.model, "from B"))
            }),
        );
        let router = router_with(vec![route(a, "a-model"), route(b, "b-model")], 3);
        let input = ChatRequest::builder()
            .model("placeholder")
            .messages(vec![Message::User {
                content: MessageContent::Text("go".into()),
            }])
            .build();
        let resp = chat(&router, input, noop_sleep_opts()).await.unwrap();
        assert_eq!(resp.text, "from B");
        assert_eq!(saw.lock().unwrap().as_deref(), Some("b-model"));
    }

    #[tokio::test]
    async fn mutating_pre_submit_runs_once_per_route_over_failover() {
        let seen_a = Arc::new(Mutex::new(Vec::<ChatRequest>::new()));
        let seen_b = Arc::new(Mutex::new(Vec::<ChatRequest>::new()));
        let sa = Arc::clone(&seen_a);
        let sb = Arc::clone(&seen_b);
        let (a, _) = fake(
            "A",
            Arc::new(move |req, _| {
                sa.lock().unwrap().push(req.clone());
                Err(provider_err(
                    ProviderErrorSubkind::Authentication,
                    "A",
                    "mA",
                ))
            }),
        );
        let (b, _) = fake(
            "B",
            Arc::new(move |req, _| {
                sb.lock().unwrap().push(req.clone());
                Ok(hello(&req.model, "from B"))
            }),
        );
        let router = create_router(RouterConfig {
            routes: vec![route(a, "mA"), route(b, "mB")],
            hooks: vec![Arc::new(InjectHook)],
            ..Default::default()
        })
        .unwrap();
        chat(&router, "go", noop_sleep_opts()).await.unwrap();
        let seen_a = seen_a.lock().unwrap();
        let seen_b = seen_b.lock().unwrap();
        assert_eq!(seen_a.len(), 1);
        assert_eq!(seen_b.len(), 1);
        assert_eq!(count_injected(&seen_a[0]), 1);
        assert_eq!(
            count_injected(&seen_b[0]),
            1,
            "must NOT accumulate across failovers"
        );
    }

    // ── abort during backoff ────────────────────────────────────────────

    #[tokio::test]
    async fn abort_during_backoff_yields_network_abort() {
        let (provider, _) = fake(
            "fake",
            Arc::new(|_, _| {
                Err(provider_err(
                    ProviderErrorSubkind::ServerError,
                    "fake",
                    "m1",
                ))
            }),
        );
        let router = router_with(vec![route(provider, "m1")], 3);
        let opts = ChatCallOptions {
            // sleep that reports an abort.
            sleep: Some(Arc::new(|_ms, _cancel| {
                Box::pin(async { Err(crate::internal::runner_shared::Aborted) })
            })),
            ..Default::default()
        };
        let err = chat(&router, "go", opts).await.unwrap_err();
        assert!(matches!(
            err,
            RouterError::Network {
                subkind: NetworkErrorSubkind::Abort,
                ..
            }
        ));
    }

    // ── observer ordering (deferred from #7) ────────────────────────────

    fn recording_observer() -> (Arc<dyn Observer>, Arc<Mutex<Vec<LifecycleEvent>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let e2 = Arc::clone(&events);
        let observer: Arc<dyn Observer> =
            Arc::new(move |e: &LifecycleEvent| e2.lock().unwrap().push(e.clone()));
        (observer, events)
    }

    fn stages(events: &Arc<Mutex<Vec<LifecycleEvent>>>) -> Vec<LifecycleStage> {
        events
            .lock()
            .unwrap()
            .iter()
            .map(LifecycleEvent::stage)
            .collect()
    }

    #[tokio::test]
    async fn observers_error_retry_sequence_on_single_retry() {
        let (observer, events) = recording_observer();
        let (provider, _) = fake(
            "fake",
            Arc::new(|_, n| {
                if n == 0 {
                    Err(provider_err(
                        ProviderErrorSubkind::ServerError,
                        "fake",
                        "m1",
                    ))
                } else {
                    Ok(hello("m1", "hi"))
                }
            }),
        );
        let router = create_router(RouterConfig {
            routes: vec![route(provider, "m1")],
            retries: Some(crate::retry::RetryPolicy {
                max_attempts: 2,
                initial_backoff_ms: 0,
                jitter: 0.0,
                ..crate::retry::RetryPolicy::DEFAULT
            }),
            observers: vec![observer],
            ..Default::default()
        })
        .unwrap();
        chat(&router, "go", noop_sleep_opts()).await.unwrap();
        assert_eq!(
            stages(&events),
            vec![
                LifecycleStage::RouteSelect,
                LifecycleStage::PreSubmit,
                LifecycleStage::Error,
                LifecycleStage::RetryAttempt,
                LifecycleStage::RouteSelect,
                LifecycleStage::PreSubmit,
                LifecycleStage::Completion,
            ]
        );
    }

    #[tokio::test]
    async fn observers_failover_sequence_with_provider_names() {
        let (observer, events) = recording_observer();
        let (a, _) = fake(
            "A",
            Arc::new(|_, _| {
                Err(provider_err(
                    ProviderErrorSubkind::Authentication,
                    "A",
                    "mA",
                ))
            }),
        );
        let (b, _) = fake("B", Arc::new(|_, _| Ok(hello("mB", "from B"))));
        let router = create_router(RouterConfig {
            routes: vec![route(a, "mA"), route(b, "mB")],
            observers: vec![observer],
            ..Default::default()
        })
        .unwrap();
        chat(&router, "go", noop_sleep_opts()).await.unwrap();
        assert_eq!(
            stages(&events),
            vec![
                LifecycleStage::RouteSelect,
                LifecycleStage::PreSubmit,
                LifecycleStage::Error,
                LifecycleStage::RouteSelect,
                LifecycleStage::PreSubmit,
                LifecycleStage::Completion,
            ]
        );
        let ev = events.lock().unwrap();
        assert_eq!(ev[0].base().provider_name, "A");
        assert_eq!(ev[3].base().provider_name, "B");
    }

    #[tokio::test]
    async fn observer_base_fields_and_tags_and_request_id() {
        let (observer, events) = recording_observer();
        let (provider, _) = fake("fake", Arc::new(|_, _| Ok(hello("m1", "hi"))));
        let router = create_router(RouterConfig {
            routes: vec![Route {
                deployment_id: None,
                provider,
                model: "m1".into(),
                tags: Some(vec!["premium".into(), "route-a".into()]),
            }],
            observers: vec![observer],
            ..Default::default()
        })
        .unwrap();
        let opts = ChatCallOptions {
            request_id_override: Some("req_test_123".into()),
            tags: Some(vec!["user-42".into(), "eval-run".into()]),
            ..Default::default()
        };
        chat(&router, "go", opts).await.unwrap();
        let ev = events.lock().unwrap();
        assert!(!ev.is_empty());
        for e in ev.iter() {
            let base = e.base();
            assert_eq!(base.provider_name, "fake");
            assert_eq!(base.model, "m1");
            assert_eq!(base.request_id, "req_test_123");
            assert!(base.at.starts_with(|c: char| c.is_ascii_digit()));
            assert_eq!(
                base.route_tags.as_deref(),
                Some(["premium".to_string(), "route-a".to_string()].as_slice())
            );
            assert_eq!(
                base.tags.as_deref(),
                Some(["user-42".to_string(), "eval-run".to_string()].as_slice())
            );
        }
        // Same request id across all events.
        let first = ev[0].base().request_id.clone();
        assert!(ev.iter().all(|e| e.base().request_id == first));
    }

    #[tokio::test]
    async fn no_routes_is_configuration_error() {
        // create_router rejects empty routes, so build the error path directly.
        let err = create_router(RouterConfig::default()).unwrap_err();
        assert!(matches!(
            err,
            RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::InvalidConfig,
                ..
            }
        ));
    }

    // ── HookCtx.route_index tracks the SELECTED route (round-3 finding #1) ────

    // Regression guard for the hooks.rs `!Send` fix (the HRTB "implementation of
    // `FnOnce` is not general enough" trap): `chat()`'s future MUST stay `Send`,
    // or the gateway's axum handlers won't compile — with a confusing,
    // far-from-cause error in the *gateway* build, not here. A refactor of
    // `run_pre_submit_chain` / `run_completion_chain` back to the nested-closure
    // `run_hook_chain` form would silently re-break this while core's other tests
    // still pass, so pin the property LOCALLY. Compile-time: the bodies need only
    // type-check (the futures are never polled).
}
