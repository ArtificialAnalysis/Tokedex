use async_trait::async_trait;
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
};
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_engine::CallOptions as RequestOptions;
use tokedex_engine::EngineError as Error;
use tokedex_engine::GatewayErrorKind;
mod common;
use common::FixtureEngine as Router;
use futures::StreamExt;
use tokedex_catalogue::Catalogue;
use tokedex_core::continuation::InMemoryContinuationLeaseStore;
use tokedex_core::errors::RouterError;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_engine::ContinuationOptions as RouterContinuationOptions;
use tokedex_engine::CustomModel as RouterCustomModel;
use tokedex_engine::EngineOptions as RouterOptions;
use tokedex_engine::ResponseContinuationStore;
use tokedex_engine::create_in_memory_response_continuation_store;
#[derive(Default)]
struct Recorded {
    requests: Mutex<Vec<HttpRequest>>,
    stored: Mutex<BTreeSet<String>>,
}
fn completion(request: &HttpRequest, index: usize) -> Value {
    if request.url.ends_with("/responses") {
        json!({"id":format!("provider-{index}"),"object":"response","model":request.model,"status":"completed","output":[{"type":"message","id":format!("message-{index}"),"role":"assistant","status":"completed","content":[{"type":"output_text","text":"ready","annotations":[]}]}],"usage":{"input_tokens":2,"output_tokens":1,"total_tokens":3}})
    } else {
        json!({"id":format!("provider-{index}"),"model":request.model,"choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}})
    }
}
fn completed_wire(request: &HttpRequest, index: usize) -> String {
    let raw = completion(request, index);
    if request.body["stream"] != true {
        return raw.to_string();
    }
    if request.url.ends_with("/responses") {
        format!(
            "data: {}\n\n",
            json!({"type":"response.completed","response":raw})
        )
    } else {
        format!(
            "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
            json!({"id":format!("provider-{index}"),"model":request.model,"choices":[{"index":0,"delta":{"role":"assistant","content":"ready"},"finish_reason":null}]}),
            json!({"id":format!("provider-{index}"),"model":request.model,"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}})
        )
    }
}
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let index = {
            let mut calls = self.requests.lock().unwrap();
            calls.push(request.clone());
            calls.len()
        };
        if let Some(previous) = request.body["previous_response_id"].as_str()
            && !self.stored.lock().unwrap().contains(previous)
        {
            return Ok(HttpResponse::bytes(
                400,
                r#"{"error":{"code":"previous_response_not_found","message":"fixture response was not stored"}}"#,
            ));
        }
        if request.url.ends_with("/responses") && request.body["store"] != false {
            self.stored
                .lock()
                .unwrap()
                .insert(format!("provider-{index}"));
        }
        Ok(HttpResponse::bytes(200, completed_wire(&request, index)))
    }
}
fn request(model: &str, input: &str) -> CanonicalResponseRequest {
    CanonicalResponseRequest::new(model, input)
}
fn custom_router(
    transport: Arc<dyn HttpTransport>,
    store: Arc<dyn ResponseContinuationStore>,
    clock: Arc<AtomicU64>,
    path: &str,
    upstream: &str,
    ttl: u64,
) -> Router {
    observed_custom_router(transport, store, clock, path, upstream, ttl, None)
}
fn observed_custom_router(
    transport: Arc<dyn HttpTransport>,
    store: Arc<dyn ResponseContinuationStore>,
    clock: Arc<AtomicU64>,
    path: &str,
    upstream: &str,
    ttl: u64,
    observer: Option<Arc<dyn tokedex_core::observers::Observer>>,
) -> Router {
    let now = Arc::new(move || clock.load(Ordering::SeqCst));
    let mut custom = RouterCustomModel::new("fixture-alias", format!("http://localhost:9/{path}"));
    custom.upstream_model = Some(upstream.into());
    custom.api_key = Some(tokedex_openai::ApiKey::from("fixture-key"));
    Router::new(RouterOptions {
        custom_models: vec![custom],
        transport: Some(transport),
        credentials: Some(Arc::new(|_| None)),
        now: Some(now.clone()),
        observer,
        continuation: RouterContinuationOptions {
            store: Some(store),
            lease_store: Some(Arc::new(InMemoryContinuationLeaseStore::new(now))),
            owner_key: Some("fixture-owner".into()),
            ttl_ms: Some(ttl),
        },
        ..Default::default()
    })
    .unwrap()
}
async fn receive(
    router: &Router,
    request: CanonicalResponseRequest,
    streaming: bool,
) -> Result<String, Error> {
    if streaming {
        let events = router.stream(request).collect::<Vec<_>>().await;
        let mut id = None;
        for event in events {
            let value = serde_json::to_value(event?).unwrap();
            if value["type"] == "response.completed" {
                id = value["response"]["id"].as_str().map(str::to_owned);
            }
        }
        Ok(id.expect("completed response event"))
    } else {
        Ok(router.respond(request).await?.id)
    }
}
#[tokio::test]
async fn public_response_store_releases_expired_payloads() {
    let transport = Arc::new(Recorded::default());
    let store = create_in_memory_response_continuation_store();
    let router = custom_router(
        transport,
        store.clone(),
        Arc::new(AtomicU64::new(0)),
        "tenant",
        "upstream",
        0,
    );
    let response = router
        .respond(request("fixture-alias", "first"))
        .await
        .unwrap();
    assert!(
        store.get(&response.id, 0).await.is_none(),
        "expired conversation payload remains retained in the default public store"
    );
}
#[tokio::test]
async fn shared_custom_continuation_binds_endpoint_path_and_upstream_model() {
    let mut failures = Vec::new();
    for (label, path, model) in [
        ("path", "tenant-b", "upstream-a"),
        ("model", "tenant-a", "upstream-b"),
    ] {
        let transport = Arc::new(Recorded::default());
        let store = create_in_memory_response_continuation_store();
        let clock = Arc::new(AtomicU64::new(100));
        let original = custom_router(
            transport.clone(),
            store.clone(),
            clock.clone(),
            "tenant-a",
            "upstream-a",
            60_000,
        );
        let first = original
            .respond(request("fixture-alias", "first"))
            .await
            .unwrap();
        let changed = custom_router(
            transport.clone(),
            store.clone(),
            clock.clone(),
            path,
            model,
            60_000,
        );
        let follow = CanonicalResponseRequest::from_value(
            json!({"model":"fixture-alias","input":"next","previousResponseId":first.id}),
        )
        .unwrap();
        let result = changed.respond(follow.clone()).await;
        if !matches!(result,Err(Error::Gateway(ref error))if error.kind==GatewayErrorKind::PreviousResponseNotFound)
            || transport.requests.lock().unwrap().len() != 1
        {
            failures.push(label);
        }
        let same = custom_router(
            transport.clone(),
            store,
            clock,
            "tenant-a",
            "upstream-a",
            60_000,
        );
        same.respond(follow)
            .await
            .expect("unchanged target may continue shared state");
    }
    assert!(
        failures.is_empty(),
        "changed custom targets reused stored history: {failures:?}"
    );
}
#[tokio::test]
async fn public_responses_default_stores_the_provider_handle_for_buffered_and_streamed_turns() {
    let catalogue = Catalogue::bundled().unwrap();
    let group = catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| {
            g["enabled"] == true
                && g["addressable"] != false
                && g["clientDialectId"] == "openai.responses"
                && g["operation"]["continuationPolicyId"] == "preserve-provider-state"
        })
        .expect("installed native Responses continuation group");
    let model = group["publicModelId"].as_str().unwrap();
    let mut failures = Vec::new();
    for streaming in [false, true] {
        let transport = Arc::new(Recorded::default());
        let router = Router::new(RouterOptions {
            transport: Some(transport.clone()),
            credentials: Some(Arc::new(|name: &str| {
                (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
            })),
            ..Default::default()
        })
        .unwrap();
        let first = receive(&router, request(model, "first"), streaming)
            .await
            .unwrap();
        let follow = CanonicalResponseRequest::from_value(
            json!({"model":model,"input":"next","previousResponseId":first}),
        )
        .unwrap();
        let result = receive(&router, follow, streaming).await;
        if result.is_err() {
            failures.push((streaming, "provider handle could not resume"));
        }
        let calls = transport.requests.lock().unwrap();
        if calls[0].body["store"] == false {
            failures.push((streaming, "upstream storage disabled"));
        }
        assert_eq!(calls.len(), 2, "exactly one native dispatch per turn");
        assert_eq!(calls[1].body["previous_response_id"], "provider-1");
    }
    assert!(
        failures.is_empty(),
        "default Responses continuation broke: {failures:?}"
    );
}
struct PendingStream {
    requests: AtomicUsize,
    dropped: Arc<AtomicUsize>,
}
struct BodyGuard(Arc<AtomicUsize>);
impl Drop for BodyGuard {
    fn drop(&mut self) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
}
#[async_trait]
impl HttpTransport for PendingStream {
    async fn send(
        &self,
        request: HttpRequest,
        context: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let index = self.requests.fetch_add(1, Ordering::SeqCst) + 1;
        if request.body["stream"] != true {
            return Ok(HttpResponse::bytes(200, completed_wire(&request, index)));
        }
        let dropped = self.dropped.clone();
        Ok(HttpResponse {
            status: 200,
            headers: Default::default(),
            body: Box::pin(
                async_stream::stream! {let _guard=BodyGuard(dropped);yield Ok(format!("data: {}\n\n",json!({"id":"stream-native","choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]})).into());context.cancel.cancelled().await;},
            ),
        })
    }
}
#[tokio::test(start_paused = true)]
async fn active_resume_keeps_its_reservation_until_stream_drop() {
    let transport = Arc::new(PendingStream {
        requests: AtomicUsize::new(0),
        dropped: Arc::new(AtomicUsize::new(0)),
    });
    let store = create_in_memory_response_continuation_store();
    let clock = Arc::new(AtomicU64::new(100));
    let router = custom_router(
        transport.clone(),
        store.clone(),
        clock.clone(),
        "tenant",
        "upstream",
        1_000_000,
    );
    let first = router
        .respond(request("fixture-alias", "first"))
        .await
        .unwrap();
    let follow = CanonicalResponseRequest::from_value(
        json!({"model":"fixture-alias","input":"next","previousResponseId":first.id}),
    )
    .unwrap();
    let options = RequestOptions::default();
    let caller_cancel = options.context.cancel.clone();
    let mut active = router.with_options(options).stream(follow.clone());
    active.next().await.unwrap().unwrap();
    for tick in 1..=7 {
        clock.store(100 + tick * 50_000, Ordering::SeqCst);
        tokio::time::advance(std::time::Duration::from_millis(50_000)).await;
        tokio::task::yield_now().await;
    }
    let second = router.respond(follow.clone()).await;
    drop(active);
    tokio::task::yield_now().await;
    assert!(
        matches!(second,Err(Error::Gateway(ref error))if error.kind==GatewayErrorKind::Conflict),
        "active reservation expired while the stream was still live"
    );
    assert_eq!(transport.requests.load(Ordering::SeqCst), 2);
    assert_eq!(transport.dropped.load(Ordering::SeqCst), 1);
    assert!(
        !caller_cancel.is_cancelled(),
        "guard cleanup must not cancel caller token"
    );
    router
        .respond(follow)
        .await
        .expect("drop releases the owned reservation");
}

#[tokio::test(start_paused = true)]
async fn overall_deadline_releases_stored_resume_without_cancelling_its_caller() {
    let transport = Arc::new(PendingStream {
        requests: AtomicUsize::new(0),
        dropped: Arc::new(AtomicUsize::new(0)),
    });
    let store = Arc::new(LostOwnership {
        inner: create_in_memory_response_continuation_store(),
        steal: std::sync::atomic::AtomicBool::new(false),
        renewals: AtomicUsize::new(0),
    });
    let clock = Arc::new(AtomicU64::new(100));
    let observed = Arc::new(Mutex::new(Vec::new()));
    let captured = observed.clone();
    let router = observed_custom_router(
        transport.clone(),
        store.clone(),
        clock.clone(),
        "tenant",
        "upstream",
        1_000_000,
        Some(Arc::new(
            move |event: &tokedex_core::observers::LifecycleEvent| {
                if let tokedex_core::observers::LifecycleEvent::Canonical { event, .. } = event {
                    captured.lock().unwrap().push(json!({
                        "stage": format!("{:?}", event.stage),
                        "error": event.error,
                    }));
                }
            },
        )),
    );
    let first = router
        .respond(request("fixture-alias", "first"))
        .await
        .unwrap();
    observed.lock().unwrap().clear();
    let follow = CanonicalResponseRequest::from_value(
        json!({"model":"fixture-alias","input":"next","previousResponseId":first.id}),
    )
    .unwrap();
    let options = RequestOptions {
        ..RequestOptions {
            context: RequestContext {
                timeout: Some(std::time::Duration::from_millis(100)),
                ..Default::default()
            },
            ..Default::default()
        }
    };
    let caller_cancel = options.context.cancel.clone();
    let mut active = router.with_options(options).stream(follow.clone());
    loop {
        let event = active.next().await.unwrap().unwrap();
        assert_ne!(event.kind(), "response.completed");
        if event.kind() == "response.output_text.delta"
            && matches!(&event.event, tokedex_core::ir::StreamEvent::TextDelta(delta) if delta.delta.as_deref() == Some("partial"))
        {
            break;
        }
    }
    tokio::time::advance(std::time::Duration::from_millis(100)).await;
    let error = active.next().await.unwrap().unwrap_err();
    let data = match error {
        Error::Router(error) => json!(error.to_data()),
        other => panic!("expected a public deadline error, got {other:?}"),
    };
    assert_eq!(data["kind"], "Network");
    assert_eq!(data["subkind"], "Timeout");
    tokio::task::yield_now().await;
    assert_eq!(transport.requests.load(Ordering::SeqCst), 2);
    assert_eq!(transport.dropped.load(Ordering::SeqCst), 1);
    assert!(!caller_cancel.is_cancelled());
    {
        let events = observed.lock().unwrap();
        let errors: Vec<_> = events
            .iter()
            .filter(|event| event["stage"] == "Error")
            .collect();
        assert_eq!(errors.len(), 1, "{events:?}");
        assert_eq!(errors[0]["error"]["kind"], "Network");
        assert_eq!(errors[0]["error"]["subkind"], "Timeout");
        assert!(!events.iter().any(|event| event["stage"] == "Completion"));
    }
    let renewals = store.renewals.load(Ordering::SeqCst);
    clock.store(100_100, Ordering::SeqCst);
    tokio::time::advance(std::time::Duration::from_millis(100_000)).await;
    tokio::task::yield_now().await;
    assert_eq!(store.renewals.load(Ordering::SeqCst), renewals);
    router
        .respond(follow)
        .await
        .expect("timeout releases the owned reservation before the failed iterator is dropped");
    assert_eq!(transport.requests.load(Ordering::SeqCst), 3);
    drop(active);
}

struct LostOwnership {
    inner: Arc<dyn ResponseContinuationStore>,
    steal: std::sync::atomic::AtomicBool,
    renewals: AtomicUsize,
}
#[async_trait]
impl ResponseContinuationStore for LostOwnership {
    async fn get(&self, id: &str, now: u64) -> Option<tokedex_engine::StoredResponse> {
        self.inner.get(id, now).await
    }
    async fn put(
        &self,
        id: &str,
        response: tokedex_engine::StoredResponse,
        now: u64,
    ) -> Result<(), tokedex_engine::ContinuationStoreError> {
        self.inner.put(id, response, now).await
    }
    async fn reserve(&self, id: &str, token: &str, expires: u64, now: u64) -> bool {
        self.inner.reserve(id, token, expires, now).await
    }
    async fn release(&self, id: &str, token: &str) {
        self.inner.release(id, token).await;
    }
    async fn renew(&self, id: &str, token: &str, expires: u64, now: u64) -> bool {
        self.renewals.fetch_add(1, Ordering::SeqCst);
        if self.steal.swap(false, Ordering::SeqCst) {
            self.inner.release(id, token).await;
            assert!(self.inner.reserve(id, "successor", expires, now).await);
            false
        } else {
            self.inner.renew(id, token, expires, now).await
        }
    }
}
#[tokio::test(start_paused = true)]
async fn lost_stream_reservation_cancels_only_its_operation_and_keeps_the_new_owner() {
    let transport = Arc::new(PendingStream {
        requests: AtomicUsize::new(0),
        dropped: Arc::new(AtomicUsize::new(0)),
    });
    let store = Arc::new(LostOwnership {
        inner: create_in_memory_response_continuation_store(),
        steal: std::sync::atomic::AtomicBool::new(false),
        renewals: AtomicUsize::new(0),
    });
    let clock = Arc::new(AtomicU64::new(100));
    let router = custom_router(
        transport.clone(),
        store.clone(),
        clock.clone(),
        "tenant",
        "upstream",
        1_000_000,
    );
    let first = router
        .respond(request("fixture-alias", "first"))
        .await
        .unwrap();
    let follow = CanonicalResponseRequest::from_value(
        json!({"model":"fixture-alias","input":"next","previousResponseId":first.id}),
    )
    .unwrap();
    let options = RequestOptions::default();
    let caller_cancel = options.context.cancel.clone();
    let mut active = router.with_options(options).stream(follow.clone());
    active.next().await.unwrap().unwrap();
    tokio::task::yield_now().await;
    store.steal.store(true, Ordering::SeqCst);
    clock.store(100_100, Ordering::SeqCst);
    tokio::time::advance(std::time::Duration::from_millis(100_000)).await;
    tokio::task::yield_now().await;
    let result = active.next().await.unwrap();
    assert!(
        matches!(result,Err(Error::Gateway(ref error))if error.kind==GatewayErrorKind::Conflict)
    );
    drop(active);
    tokio::task::yield_now().await;
    assert_eq!(transport.requests.load(Ordering::SeqCst), 2);
    assert_eq!(transport.dropped.load(Ordering::SeqCst), 1);
    assert!(!caller_cancel.is_cancelled());
    assert!(
        !store.reserve(&first.id, "third", 500_100, 100_100).await,
        "old operation released the successor's reservation"
    );
    let renewals = store.renewals.load(Ordering::SeqCst);
    clock.store(300_100, Ordering::SeqCst);
    tokio::time::advance(std::time::Duration::from_millis(200_000)).await;
    tokio::task::yield_now().await;
    assert_eq!(
        store.renewals.load(Ordering::SeqCst),
        renewals,
        "renewal task survived failed operation cleanup"
    );
    store.release(&first.id, "successor").await;
    router.respond(follow).await.unwrap();
}

struct ToolReply(Arc<AtomicUsize>);
#[async_trait]
impl HttpTransport for ToolReply {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let index = self.0.fetch_add(1, Ordering::SeqCst);
        if index == 0 {
            return Ok(HttpResponse::bytes(200,json!({"id":"tool-native","choices":[{"index":0,"message":{"role":"assistant","content":null,"tool_calls":[{"id":"fixture-call","type":"function","function":{"name":"lookup","arguments":"{}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}).to_string()));
        }
        Ok(HttpResponse::bytes(200, completed_wire(&request, index)))
    }
}
#[tokio::test]
async fn tool_affinity_rejects_a_changed_custom_path_without_consuming_the_shared_lease() {
    let calls = Arc::new(AtomicUsize::new(0));
    let transport = Arc::new(ToolReply(calls.clone()));
    let store = create_in_memory_response_continuation_store();
    let clock = Arc::new(AtomicU64::new(100));
    let now = {
        let clock = clock.clone();
        Arc::new(move || clock.load(Ordering::SeqCst))
    };
    let leases = Arc::new(InMemoryContinuationLeaseStore::new(now.clone()));
    let build = |path: &str| {
        let mut custom =
            RouterCustomModel::new("fixture-tools", format!("http://localhost:9/{path}"));
        custom.upstream_model = Some("upstream".into());
        Router::new(RouterOptions {
            custom_models: vec![custom],
            transport: Some(transport.clone()),
            credentials: Some(Arc::new(|_| None)),
            now: Some(now.clone()),
            continuation: RouterContinuationOptions {
                store: Some(store.clone()),
                lease_store: Some(leases.clone()),
                owner_key: Some("owner".into()),
                ttl_ms: Some(60_000),
            },
            ..Default::default()
        })
        .unwrap()
    };
    let first=build("tenant-a").respond(CanonicalResponseRequest::from_value(json!({"model":"fixture-tools","input":"use lookup","tools":[{"type":"function","name":"lookup","parameters":{"type":"object"}}],"store":false})).unwrap()).await.unwrap();
    let mut input = vec![json!({"type":"message","role":"user","content":"use lookup"})];
    input.extend(
        first
            .output
            .iter()
            .map(|item| serde_json::to_value(item).unwrap()),
    );
    input.push(json!({"type":"function_call_output","callId":"fixture-call","output":"ready"}));
    let follow =
        CanonicalResponseRequest::from_value(json!({"model":"fixture-tools","input":input}))
            .unwrap();
    let error = build("tenant-b").respond(follow.clone()).await.unwrap_err();
    assert!(matches!(error,Error::Gateway(ref error)if error.kind==GatewayErrorKind::BadRequest));
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    build("tenant-a")
        .respond(follow)
        .await
        .expect("failed foreign-path resume must not consume the valid shared lease");
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

struct PendingBuffer {
    requests: AtomicUsize,
    started: tokio::sync::Notify,
    cancelled: AtomicUsize,
}
#[async_trait]
impl HttpTransport for PendingBuffer {
    async fn send(
        &self,
        request: HttpRequest,
        context: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let index = self.requests.fetch_add(1, Ordering::SeqCst) + 1;
        if index == 2 {
            self.started.notify_one();
            context.cancel.cancelled().await;
            self.cancelled.fetch_add(1, Ordering::SeqCst);
            return Err(tokedex_core::transport::abort_error(
                &request.provider,
                &request.model,
            ));
        }
        Ok(HttpResponse::bytes(200, completed_wire(&request, index)))
    }
}
#[tokio::test(start_paused = true)]
async fn lost_buffered_reservation_cancels_dispatch_and_joins_renewal_without_cancelling_caller() {
    let transport = Arc::new(PendingBuffer {
        requests: AtomicUsize::new(0),
        started: tokio::sync::Notify::new(),
        cancelled: AtomicUsize::new(0),
    });
    let store = Arc::new(LostOwnership {
        inner: create_in_memory_response_continuation_store(),
        steal: std::sync::atomic::AtomicBool::new(false),
        renewals: AtomicUsize::new(0),
    });
    let clock = Arc::new(AtomicU64::new(100));
    let router = custom_router(
        transport.clone(),
        store.clone(),
        clock.clone(),
        "tenant",
        "upstream",
        1_000_000,
    );
    let first = router
        .respond(request("fixture-alias", "first"))
        .await
        .unwrap();
    let follow = CanonicalResponseRequest::from_value(
        json!({"model":"fixture-alias","input":"next","previousResponseId":first.id}),
    )
    .unwrap();
    let options = RequestOptions::default();
    let caller_cancel = options.context.cancel.clone();
    let worker = router.clone();
    let worker_follow = follow.clone();
    let active =
        tokio::spawn(async move { worker.with_options(options).respond(worker_follow).await });
    transport.started.notified().await;
    tokio::task::yield_now().await;
    store.steal.store(true, Ordering::SeqCst);
    clock.store(100_100, Ordering::SeqCst);
    tokio::time::advance(std::time::Duration::from_millis(100_000)).await;
    tokio::task::yield_now().await;
    let result = active.await.unwrap();
    assert!(
        matches!(result,Err(Error::Gateway(ref error))if error.kind==GatewayErrorKind::Conflict)
    );
    assert_eq!(transport.requests.load(Ordering::SeqCst), 2);
    assert_eq!(transport.cancelled.load(Ordering::SeqCst), 1);
    assert!(!caller_cancel.is_cancelled());
    assert!(!store.reserve(&first.id, "third", 500_100, 100_100).await);
    let renewals = store.renewals.load(Ordering::SeqCst);
    clock.store(200_100, Ordering::SeqCst);
    tokio::time::advance(std::time::Duration::from_millis(100_000)).await;
    tokio::task::yield_now().await;
    assert_eq!(store.renewals.load(Ordering::SeqCst), renewals);
    store.release(&first.id, "successor").await;
    router.respond(follow).await.unwrap();
}
