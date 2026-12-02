//! Public request deadlines span preparation, retries, fallback, and streamed reads.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_engine::CallOptions as RequestOptions;
use tokedex_engine::EngineError as Error;
#[path = "../../tokedex-engine/tests/common/mod.rs"]
mod common;
use common::FixtureEngine as Router;
use futures::StreamExt;
use tokedex_catalogue::{Catalogue, content_digest};
use tokedex_core::canonical_execution::ResponseCallOptions;
use tokedex_core::canonical_execution::respond;
use tokedex_core::canonical_execution::stream_response;
use tokedex_core::errors::NetworkErrorSubkind;
use tokedex_core::errors::RouterError;
use tokedex_core::provider::FidelityAdmission;
use tokedex_core::provider::RequestContext;
use tokedex_core::retry::RetryPolicy;
use tokedex_core::router::Route;
use tokedex_core::router::RouterConfig;
use tokedex_core::router::create_router;
use tokedex_core::run::RunOptions;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_engine::CustomModel as RouterCustomModel;
use tokedex_engine::EngineOptions as RouterOptions;
use tokedex_openai_compatible as openai_compatible;
use tokedex_openai_compatible::OpenAiCompatibleOptions;
struct Active(Arc<AtomicUsize>);
impl Drop for Active {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}
struct Replay {
    calls: Mutex<Vec<Option<Duration>>>,
    delay: Duration,
    first_status: u16,
    retry_after: &'static str,
    active: Arc<AtomicUsize>,
    hold_body: bool,
    block_for_budget: bool,
    cancel_and_fail: bool,
}
impl Replay {
    fn new(delay: u64, first_status: u16) -> Self {
        Self {
            calls: Mutex::new(vec![]),
            delay: Duration::from_millis(delay),
            first_status,
            retry_after: "0",
            active: Arc::new(AtomicUsize::new(0)),
            hold_body: false,
            block_for_budget: false,
            cancel_and_fail: false,
        }
    }
}
#[async_trait]
impl HttpTransport for Replay {
    async fn send(
        &self,
        request: HttpRequest,
        context: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let index = {
            let mut calls = self.calls.lock().unwrap();
            calls.push(context.timeout);
            calls.len()
        };
        self.active.fetch_add(1, Ordering::SeqCst);
        let _active = Active(self.active.clone());
        if self.cancel_and_fail {
            context.cancel.cancel();
            return Err(RouterError::Network {
                subkind: NetworkErrorSubkind::Timeout,
                provider: "fixture".into(),
                model: "fixture".into(),
                message: "fixture transport timeout after cancellation".into(),
                admitted_fidelity: None,
                source: None,
            });
        }
        // An injected transport need not implement the execution owner's deadline policy.
        if self.block_for_budget {
            std::thread::sleep(
                context.timeout.expect("bounded transport") + Duration::from_millis(5),
            );
        } else {
            tokio::time::sleep(self.delay).await;
        }
        if index == 1 && self.first_status != 200 {
            let mut response = HttpResponse::bytes(
                self.first_status,
                r#"{"error":{"message":"fixture unavailable","type":"server_error"}}"#,
            );
            response
                .headers
                .insert("retry-after".into(), self.retry_after.into());
            return Ok(response);
        }
        if request.body["stream"] == true {
            let first = format!(
                "data: {}\n\n",
                json!({"id":"fixture-response","model":"fixture-model","choices":[{"index":0,"delta":{"role":"assistant","content":"ready"},"finish_reason":null}]})
            );
            let last = format!(
                "data: {}\n\ndata: [DONE]\n\n",
                json!({"id":"fixture-response","model":"fixture-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]})
            );
            if self.hold_body {
                let active = self.active.clone();
                active.fetch_add(1, Ordering::SeqCst);
                return Ok(HttpResponse {
                    status: 200,
                    headers: Default::default(),
                    body: Box::pin(
                        async_stream::stream! {let _active=Active(active);yield Ok(first.into_bytes().into());tokio::time::sleep(Duration::from_millis(200)).await;yield Ok(last.into_bytes().into());},
                    ),
                });
            }
            return Ok(HttpResponse::bytes(200, first + &last));
        }
        Ok(HttpResponse::bytes(200,json!({"id":"fixture-response","model":"fixture-model","choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]}).to_string()))
    }
}
fn compiled_authority() -> (Value, String) {
    let mut authority = Catalogue::bundled().unwrap().compiled().clone();
    let deployments = authority["deployments"].as_array().unwrap();
    let group = authority["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| {
            g["enabled"] == true
                && g["addressable"] != false
                && g["clientDialectId"] == "openai.responses"
                && g["routing"]["maxTotalNativeAttempts"].as_u64().unwrap_or(0) >= 2
                && g["routing"]["withinGroupRetryableFailureClasses"]
                    .as_array()
                    .is_some_and(|rows| rows.iter().any(|r| r == "provider-unavailable"))
                && g["deploymentIds"].as_array().is_some_and(|ids| {
                    !ids.is_empty()
                        && ids.iter().all(|id| {
                            deployments
                                .iter()
                                .find(|d| d["deploymentId"] == *id)
                                .is_some_and(|d| {
                                    d["operations"][0]["providerDialectId"]
                                        == "openai.chat-completions"
                                        // A plain-key host: the fixture's one credential serves it, where a
                                        // templated or signing member would end the retry on the first 503.
                                        && d["slotResolverRefs"]
                                            .as_object()
                                            .is_none_or(|refs| refs.is_empty())
                                })
                        })
                })
        })
        .expect("reviewed Chat-native retry Group")
        .clone();
    let alias = "fixture-overall-deadline".to_owned();
    authority["deploymentGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|g| g["groupId"] == group["groupId"])
        .unwrap()["publicModelId"] = json!(alias);
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(content_digest(
        "compiled-provider-configuration.v1/content",
        &authority
    ));
    (authority, alias)
}
fn engine_error(error: Error) -> RouterError {
    match error {
        Error::Router(error) => *error,
        other => panic!("unexpected gateway error: {other}"),
    }
}
async fn invoke(
    compiled: bool,
    streamed: bool,
    fallback: bool,
    replay: Arc<Replay>,
    context: RequestContext,
    admission: Option<FidelityAdmission>,
) -> (Vec<Value>, Result<(), RouterError>) {
    let mut events = vec![];
    let result = if compiled {
        let (authority, alias) = compiled_authority();
        let router = Router::new(RouterOptions {
            authority: Some(authority),
            credentials: Some(Arc::new(|_| Some("obvious-fixture-key".into()))),
            transport: Some(replay),
            ..Default::default()
        })
        .unwrap();
        let options = RequestOptions {
            admit_fidelity: admission,
            ..RequestOptions {
                context,
                ..Default::default()
            }
        };
        let request = CanonicalResponseRequest::new(alias, "hello");
        if streamed {
            let mut stream = router.with_options(options).stream(request);
            let mut result = Ok(());
            while let Some(event) = stream.next().await {
                match event {
                    Ok(event) => events.push(json!(event)),
                    Err(error) => {
                        result = Err(engine_error(error));
                        break;
                    }
                }
            }
            result
        } else {
            router
                .with_options(options)
                .respond(request)
                .await
                .map(|_| ())
                .map_err(engine_error)
        }
    } else {
        let mut provider = OpenAiCompatibleOptions::new("https://fixture.invalid");
        provider.transport = Some(replay);
        let provider = Arc::new(openai_compatible::openai_compatible(provider).unwrap());
        let mut routes = vec![Route {
            deployment_id: None,
            provider: provider.clone(),
            model: "fixture-model".into(),
            tags: None,
        }];
        if fallback {
            routes.push(Route {
                deployment_id: None,
                provider,
                model: "fallback-model".into(),
                tags: None,
            });
        }
        let router = create_router(RouterConfig {
            routes,
            retries: Some(RetryPolicy {
                max_attempts: if fallback { 1 } else { 2 },
                initial_backoff_ms: 0,
                ..Default::default()
            }),
            ..Default::default()
        })
        .unwrap();
        let options = ResponseCallOptions {
            context,
            admit_fidelity: admission,
            ..Default::default()
        };
        let request = CanonicalResponseRequest::new("fixture-public", "hello");
        if streamed {
            let mut stream = stream_response(&router, request, options);
            let mut result = Ok(());
            while let Some(event) = stream.next().await {
                match event {
                    Ok(event) => events.push(json!(event)),
                    Err(error) => {
                        result = Err(error);
                        break;
                    }
                }
            }
            result
        } else {
            respond(&router, request, options).await.map(|_| ())
        }
    };
    (events, result)
}
fn context(ms: u64) -> RequestContext {
    RequestContext {
        timeout: Some(Duration::from_millis(ms)),
        ..Default::default()
    }
}
fn assert_network(result: Result<(), RouterError>, expected: NetworkErrorSubkind) {
    assert!(
        matches!(&result,Err(RouterError::Network{subkind,..}) if *subkind==expected),
        "{result:?}"
    );
}
#[tokio::test(start_paused = true)]
async fn public_request_deadline_spans_native_retry_and_route_fallback() {
    for (compiled, fallback) in [(false, false), (false, true), (true, false)] {
        for streamed in [false, true] {
            let replay = Arc::new(Replay::new(80, 503));
            let start = tokio::time::Instant::now();
            let (_, result) = invoke(
                compiled,
                streamed,
                fallback,
                replay.clone(),
                context(100),
                None,
            )
            .await;
            assert_network(result, NetworkErrorSubkind::Timeout);
            assert_eq!(
                tokio::time::Instant::now() - start,
                Duration::from_millis(100)
            );
            assert_eq!(replay.calls.lock().unwrap().len(), 2);
            assert_eq!(replay.active.load(Ordering::SeqCst), 0);
        }
    }
}
#[tokio::test(start_paused = true)]
async fn public_deadline_includes_preparation_backoff_and_remaining_transport_budget() {
    for compiled in [false, true] {
        for streamed in [false, true] {
            let replay = Arc::new(Replay::new(80, 200));
            let callback: FidelityAdmission = Arc::new(|_| {
                Box::pin(async {
                    tokio::time::sleep(Duration::from_millis(80)).await;
                    Ok(None)
                })
            });
            let start = tokio::time::Instant::now();
            let (_, result) = invoke(
                compiled,
                streamed,
                false,
                replay.clone(),
                context(100),
                Some(callback),
            )
            .await;
            assert_network(result, NetworkErrorSubkind::Timeout);
            assert_eq!(
                tokio::time::Instant::now() - start,
                Duration::from_millis(100)
            );
            let calls = replay.calls.lock().unwrap();
            assert_eq!(calls.len(), 1);
            assert!(
                calls[0].is_some_and(|remaining| remaining <= Duration::from_millis(20)),
                "{calls:?}"
            );
            assert_eq!(replay.active.load(Ordering::SeqCst), 0);
        }
    }
    for streamed in [false, true] {
        let mut fixture = Replay::new(20, 503);
        fixture.retry_after = "1";
        let replay = Arc::new(fixture);
        let start = tokio::time::Instant::now();
        let (_, result) = invoke(false, streamed, false, replay.clone(), context(100), None).await;
        assert_network(result, NetworkErrorSubkind::Timeout);
        assert_eq!(
            tokio::time::Instant::now() - start,
            Duration::from_millis(100)
        );
        assert_eq!(replay.calls.lock().unwrap().len(), 1);
    }
}
#[tokio::test(start_paused = true)]
async fn public_deadline_preserves_abort_unbounded_success_and_stream_commitment() {
    for compiled in [false, true] {
        for streamed in [false, true] {
            let replay = Arc::new(Replay::new(80, 503));
            let (_, result) = invoke(
                compiled,
                streamed,
                false,
                replay.clone(),
                RequestContext::default(),
                None,
            )
            .await;
            assert!(result.is_ok(), "{result:?}");
            assert_eq!(replay.calls.lock().unwrap().len(), 2);
            let replay = Arc::new(Replay::new(300, 200));
            let ctx = context(100);
            let cancel = ctx.cancel.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(30)).await;
                cancel.cancel();
            });
            let (_, result) = invoke(compiled, streamed, false, replay.clone(), ctx, None).await;
            assert_network(result, NetworkErrorSubkind::Abort);
            assert_eq!(
                replay.calls.lock().unwrap().len(),
                1,
                "compiled={compiled} streamed={streamed}"
            );
            assert_eq!(replay.active.load(Ordering::SeqCst), 0);
        }
        let mut fixture = Replay::new(20, 200);
        fixture.hold_body = true;
        let replay = Arc::new(fixture);
        let (events, result) =
            invoke(compiled, true, false, replay.clone(), context(100), None).await;
        assert_network(result, NetworkErrorSubkind::Timeout);
        let wire = json!(events).to_string();
        assert!(wire.contains("ready"), "{wire}");
        assert!(!wire.contains("response.completed"), "{wire}");
        assert_eq!(replay.calls.lock().unwrap().len(), 1);
        assert_eq!(replay.active.load(Ordering::SeqCst), 0);
    }
}

struct SlowToolTurns {
    calls: Mutex<Vec<Option<Duration>>>,
    tool_calls: usize,
}
#[async_trait]
impl HttpTransport for SlowToolTurns {
    async fn send(
        &self,
        request: HttpRequest,
        context: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let first = {
            let mut calls = self.calls.lock().unwrap();
            calls.push(context.timeout);
            calls.len() == 1
        };
        tokio::time::sleep(Duration::from_millis(80)).await;
        let tool_calls = (0..self.tool_calls)
            .map(|index| json!({"index":index,"id":format!("call-{index}"),"type":"function","function":{"name":"lookup","arguments":"{}"}}))
            .collect::<Vec<_>>();
        if request.body["stream"] == true {
            let call = json!({"id":"fixture-response","model":"fixture-model","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":tool_calls},"finish_reason":"tool_calls"}]});
            return Ok(HttpResponse::bytes(
                200,
                format!("data: {call}\n\ndata: [DONE]\n\n"),
            ));
        }
        let message = if first {
            json!({"role":"assistant","content":null,"tool_calls":tool_calls})
        } else {
            json!({"role":"assistant","content":"ready"})
        };
        let finish = if first { "tool_calls" } else { "stop" };
        Ok(HttpResponse::bytes(200, json!({"id":"fixture-response","model":"fixture-model","choices":[{"index":0,"message":message,"finish_reason":finish}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}).to_string()))
    }
}
#[derive(serde::Deserialize, schemars::JsonSchema)]
struct LookupInput {}
#[tokio::test(start_paused = true)]
async fn public_deadline_spans_every_model_call_of_a_run() {
    use tokedex::{RequestOptions, Router};

    let transport = Arc::new(SlowToolTurns {
        calls: Mutex::new(vec![]),
        tool_calls: 1,
    });
    let router = Router::new(RouterOptions {
        credentials: Some(Arc::new(|_| None)),
        custom_models: vec![RouterCustomModel::new(
            "fixture-local",
            "http://127.0.0.1:9",
        )],
        transport: Some(transport.clone()),
        ..Default::default()
    })
    .unwrap();
    let ran = Arc::new(AtomicUsize::new(0));
    let executions = ran.clone();
    let lookup = tokedex_core::tools::tool::<LookupInput, _, _, _, std::convert::Infallible>(
        "lookup",
        "Look up one fixture key.",
        move |_| {
            let executions = executions.clone();
            async move {
                executions.fetch_add(1, Ordering::SeqCst);
                Ok("found")
            }
        },
    );
    let start = tokio::time::Instant::now();
    let result = tokedex::run_tools(
        &router.with_options(RequestOptions {
            ..RequestOptions::from(context(100))
        }),
        tokedex::RunRequest::new("fixture-local", "hello").options(RunOptions {
            tools: vec![lookup],
            max_steps: Some(3),
            ..Default::default()
        }),
    )
    .await
    .map(|_| ());
    assert_network(
        result.map_err(|error| match error {
            tokedex::Error::Router(error) => *error,
            other => panic!("expected provider error: {other}"),
        }),
        NetworkErrorSubkind::Timeout,
    );
    assert_eq!(
        tokio::time::Instant::now() - start,
        Duration::from_millis(100)
    );
    assert_eq!(ran.load(Ordering::SeqCst), 1);
    let calls = transport.calls.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert!(
        calls[1].is_some_and(|remaining| remaining <= Duration::from_millis(20)),
        "{calls:?}"
    );
}

#[tokio::test(start_paused = true)]
async fn public_deadline_ends_a_run_whose_tool_outlives_it() {
    use tokedex::{RequestOptions, Router};

    for (streamed, tool_calls) in [(false, 1), (true, 1), (false, 2), (true, 2)] {
        let router = Router::new(RouterOptions {
            credentials: Some(Arc::new(|_| None)),
            custom_models: vec![RouterCustomModel::new(
                "fixture-local",
                "http://127.0.0.1:9",
            )],
            transport: Some(Arc::new(SlowToolTurns {
                calls: Mutex::new(vec![]),
                tool_calls,
            })),
            ..Default::default()
        })
        .unwrap();
        let started = Arc::new(AtomicUsize::new(0));
        let finished = Arc::new(AtomicUsize::new(0));
        let (starts, finishes) = (started.clone(), finished.clone());
        let lookup = tokedex_core::tools::tool::<LookupInput, _, _, _, std::convert::Infallible>(
            "lookup",
            "Look up one fixture key.",
            move |_| {
                let (starts, finishes) = (starts.clone(), finishes.clone());
                async move {
                    starts.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    finishes.fetch_add(1, Ordering::SeqCst);
                    Ok("found")
                }
            },
        );
        let options = RunOptions {
            tools: vec![lookup],
            max_steps: Some(1),
            ..Default::default()
        };
        let call = RequestOptions {
            ..RequestOptions::from(context(100))
        };
        if streamed {
            let mut events = tokedex::stream_tools(
                &router.with_options(call),
                tokedex::RunRequest::new("fixture-local", "hello").options(options),
            );
            let mut last = Value::Null;
            while let Some(event) = events.next().await {
                last = json!(event);
            }
            assert_eq!(last["type"], "run.failed", "{last}");
            assert_eq!(last["error"]["subkind"], "Timeout", "{last}");
        } else {
            let result = tokedex::run_tools(
                &router.with_options(call),
                tokedex::RunRequest::new("fixture-local", "hello").options(options),
            )
            .await
            .map(|_| ());
            assert_network(
                result.map_err(|error| match error {
                    tokedex::Error::Router(error) => *error,
                    other => panic!("expected provider error: {other}"),
                }),
                NetworkErrorSubkind::Timeout,
            );
        }
        assert_eq!(
            started.load(Ordering::SeqCst),
            1,
            "no tool starts once the budget is gone"
        );
        assert_eq!(
            finished.load(Ordering::SeqCst),
            1,
            "the running tool is not interrupted"
        );
    }
}

#[tokio::test(start_paused = true)]
async fn public_factory_chat_deadline_includes_admission_before_native_preparation() {
    use tokedex_core::provider::Provider;
    for streamed in [false, true] {
        let replay = Arc::new(Replay::new(80, 200));
        let mut options = OpenAiCompatibleOptions::new("https://fixture.invalid");
        options.transport = Some(replay.clone());
        let provider = openai_compatible::openai_compatible(options).unwrap();
        let request = serde_json::from_value(
            json!({"model":"fixture-model","messages":[{"role":"user","content":"hello"}]}),
        )
        .unwrap();
        let mut context = context(100);
        context.admit_fidelity = Some(Arc::new(|_| {
            Box::pin(async {
                tokio::time::sleep(Duration::from_millis(80)).await;
                Ok(None)
            })
        }));
        let result = if streamed {
            let mut stream = provider.stream(request, context);
            let mut result = Ok(());
            while let Some(event) = stream.next().await {
                if let Err(error) = event {
                    result = Err(error);
                    break;
                }
            }
            result
        } else {
            provider.chat(request, context).await.map(|_| ())
        };
        assert_network(result, NetworkErrorSubkind::Timeout);
        assert_eq!(replay.calls.lock().unwrap().len(), 1);
        assert_eq!(replay.active.load(Ordering::SeqCst), 0);
    }
}

#[tokio::test]
#[ignore = "manual timing test"]
async fn public_deadline_rejects_late_synchronous_success_and_prioritizes_caller_abort() {
    for compiled in [false, true] {
        for streamed in [false, true] {
            // Initialize lazy validators outside the measured execution budget.
            let (_, warmup) = invoke(
                compiled,
                streamed,
                false,
                Arc::new(Replay::new(0, 200)),
                RequestContext::default(),
                None,
            )
            .await;
            assert!(warmup.is_ok(), "{warmup:?}");
            let mut fixture = Replay::new(0, 200);
            fixture.block_for_budget = true;
            let replay = Arc::new(fixture);
            let (events, result) = invoke(
                compiled,
                streamed,
                false,
                replay.clone(),
                context(1000),
                None,
            )
            .await;
            assert_network(result, NetworkErrorSubkind::Timeout);
            assert!(events.is_empty(), "{events:?}");
            assert_eq!(
                replay.calls.lock().unwrap().len(),
                1,
                "compiled={compiled} streamed={streamed}"
            );
            assert_eq!(replay.active.load(Ordering::SeqCst), 0);
            let mut fixture = Replay::new(0, 200);
            fixture.cancel_and_fail = true;
            let replay = Arc::new(fixture);
            let (_, result) = invoke(
                compiled,
                streamed,
                false,
                replay.clone(),
                context(1000),
                None,
            )
            .await;
            assert_network(result, NetworkErrorSubkind::Abort);
            assert_eq!(
                replay.calls.lock().unwrap().len(),
                1,
                "compiled={compiled} streamed={streamed}"
            );
            assert_eq!(replay.active.load(Ordering::SeqCst), 0);
        }
    }
}

#[derive(Default)]
struct EndSink {
    rows: Mutex<Vec<Value>>,
    chunk_delay: Duration,
}
#[async_trait]
impl tokedex_core::sinks::Sink for EndSink {
    async fn on_stream_chunk(
        &self,
        _: &tokedex_core::sinks::StreamChunkEvent,
    ) -> Result<(), tokedex_core::errors::BoxError> {
        tokio::time::sleep(self.chunk_delay).await;
        Ok(())
    }

    async fn on_stream_end(
        &self,
        event: &tokedex_core::sinks::StreamEndEvent,
    ) -> Result<(), tokedex_core::errors::BoxError> {
        self.rows
            .lock()
            .unwrap()
            .push(json!({"error":event.error,"chunks":event.chunk_count}));
        Ok(())
    }
    async fn on_response(
        &self,
        _: &tokedex_core::sinks::ResponseEvent,
    ) -> Result<(), tokedex_core::errors::BoxError> {
        self.rows.lock().unwrap().push(json!({"completion":true}));
        Ok(())
    }
}
#[tokio::test(start_paused = true)]
async fn public_chat_stream_timeout_finalizes_sink_without_completion() {
    let mut fixture = Replay::new(20, 200);
    fixture.hold_body = true;
    let replay = Arc::new(fixture);
    let sink = Arc::new(EndSink::default());
    let mut options = OpenAiCompatibleOptions::new("https://fixture.invalid");
    options.transport = Some(replay.clone());
    let provider = Arc::new(openai_compatible::openai_compatible(options).unwrap());
    let router = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider,
            model: "fixture-model".into(),
            tags: None,
        }],
        sinks: vec![sink.clone()],
        ..Default::default()
    })
    .unwrap();
    let mut stream = tokedex_core::stream::stream(
        &router,
        "hello",
        tokedex_core::stream::StreamCallOptions {
            timeout: Some(Duration::from_millis(100)),
            ..Default::default()
        },
    );
    let first = stream.next().await.unwrap().unwrap();
    assert_eq!(first.text.as_deref(), Some("ready"));
    tokio::time::advance(Duration::from_millis(100)).await;
    assert_network(
        stream.next().await.unwrap().map(|_| ()),
        NetworkErrorSubkind::Timeout,
    );
    for _ in 0..4 {
        tokio::task::yield_now().await;
    }
    {
        let rows = sink.rows.lock().unwrap();
        assert_eq!(rows.len(), 1, "{rows:?}");
        assert_eq!(rows[0]["error"]["subkind"], "Timeout");
        assert_eq!(rows[0]["chunks"], 1);
        assert_eq!(replay.active.load(Ordering::SeqCst), 0);
    }
    // A timely consumer drop stays a drop even if its detached sink work is slow.
    let mut fixture = Replay::new(20, 200);
    fixture.hold_body = true;
    let replay = Arc::new(fixture);
    let sink = Arc::new(EndSink {
        rows: Mutex::new(vec![]),
        chunk_delay: Duration::from_millis(200),
    });
    let mut options = OpenAiCompatibleOptions::new("https://fixture.invalid");
    options.transport = Some(replay.clone());
    let provider = Arc::new(openai_compatible::openai_compatible(options).unwrap());
    let router = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider,
            model: "fixture-model".into(),
            tags: None,
        }],
        sinks: vec![sink.clone()],
        ..Default::default()
    })
    .unwrap();
    let mut stream = tokedex_core::stream::stream(
        &router,
        "hello",
        tokedex_core::stream::StreamCallOptions {
            timeout: Some(Duration::from_millis(100)),
            ..Default::default()
        },
    );
    assert_eq!(
        stream.next().await.unwrap().unwrap().text.as_deref(),
        Some("ready")
    );
    tokio::task::yield_now().await;
    drop(stream);
    tokio::task::yield_now().await;
    tokio::time::advance(Duration::from_millis(200)).await;
    for _ in 0..4 {
        tokio::task::yield_now().await;
    }
    let rows = sink.rows.lock().unwrap();
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert!(rows[0]["error"].is_null(), "{rows:?}");
    assert_eq!(rows[0]["chunks"], 1);
}
