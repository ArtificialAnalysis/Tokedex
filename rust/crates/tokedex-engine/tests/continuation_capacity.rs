//! Stored-response success guarantees a resumable turn, including custom stores.
use async_trait::async_trait;
use serde_json::json;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_engine::ContinuationStoreError;
use tokedex_engine::EngineError as Error;
use tokedex_engine::GatewayErrorKind;
mod common;
use common::FixtureEngine as Router;
use futures::StreamExt;
use tokedex_catalogue::Catalogue;
use tokedex_core::continuation::InMemoryContinuationLeaseStore;
use tokedex_core::errors::RouterError;
use tokedex_core::observers::LifecycleEvent;
use tokedex_core::observers::LifecycleStage;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_engine::ContinuationOptions as RouterContinuationOptions;
use tokedex_engine::CustomModel as RouterCustomModel;
use tokedex_engine::EngineOptions as RouterOptions;
use tokedex_engine::MAX_RESPONSE_CONTINUATION_RECORD_BYTES;
use tokedex_engine::ResponseContinuationStore;
use tokedex_engine::StoredResponse;

struct Upstream {
    calls: AtomicUsize,
    text: String,
    handle: bool,
}
#[async_trait]
impl HttpTransport for Upstream {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let native = request.url.ends_with("/responses");
        let mut response = if native {
            json!({"object":"response","model":request.model,"status":"completed","output":[{"type":"message","id":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":self.text,"annotations":[]}]}]})
        } else {
            json!({"model":request.model,"choices":[{"index":0,"finish_reason":"stop","message":{"role":"assistant","content":self.text}}]})
        };
        if self.handle {
            response["id"] = json!("provider-turn");
        }
        if request.body["stream"] != true {
            return Ok(HttpResponse::bytes(200, response.to_string()));
        }
        let frames = if native {
            let mut created = response.clone();
            created["status"] = json!("in_progress");
            created["output"] = json!([]);
            vec![
                json!({"type":"response.created","response":created}),
                json!({"type":"response.completed","response":response}),
            ]
        } else {
            vec![
                json!({"id":"provider-turn","model":request.model,"choices":[{"index":0,"delta":{"content":self.text},"finish_reason":null}]}),
                json!({"id":"provider-turn","model":request.model,"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}),
            ]
        };
        Ok(HttpResponse::bytes(
            200,
            frames
                .iter()
                .map(|frame| format!("data: {frame}\n\n"))
                .collect::<String>()
                + "data: [DONE]\n\n",
        ))
    }
}
#[derive(Default)]
struct Store {
    writes: AtomicUsize,
    fail: bool,
}
#[async_trait]
impl ResponseContinuationStore for Store {
    async fn get(&self, _: &str, _: u64) -> Option<StoredResponse> {
        None
    }
    async fn reserve(&self, _: &str, _: &str, _: u64, _: u64) -> bool {
        true
    }
    async fn renew(&self, _: &str, _: &str, _: u64, _: u64) -> bool {
        true
    }
    async fn release(&self, _: &str, _: &str) {}
    async fn put(&self, _: &str, _: StoredResponse, _: u64) -> Result<(), ContinuationStoreError> {
        self.writes.fetch_add(1, Ordering::SeqCst);
        if self.fail {
            Err(ContinuationStoreError::Unavailable(Box::new(
                std::io::Error::other("private storage diagnostic"),
            )))
        } else {
            Ok(())
        }
    }
}
fn native_model() -> String {
    Catalogue::bundled().unwrap().compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "openai.responses"
                && group["operation"]["continuationPolicyId"] == "preserve-provider-state"
        })
        .expect("installed native handle group")["publicModelId"]
        .as_str()
        .unwrap()
        .into()
}
fn options(upstream: Arc<Upstream>, store: Arc<Store>) -> RouterOptions {
    RouterOptions {
        credentials: Some(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
        })),
        custom_models: vec![RouterCustomModel::new(
            "fixture-local",
            "http://localhost:9",
        )],
        transport: Some(upstream),
        now: Some(Arc::new(|| 1_000)),
        continuation: RouterContinuationOptions {
            store: Some(store),
            lease_store: Some(Arc::new(InMemoryContinuationLeaseStore::new(Arc::new(
                || 1_000,
            )))),
            owner_key: Some("fixture-owner".into()),
            ..Default::default()
        },
        ..Default::default()
    }
}
fn router(upstream: Arc<Upstream>, store: Arc<Store>) -> Router {
    Router::new(options(upstream, store)).unwrap()
}
async fn receive(
    router: &Router,
    request: CanonicalResponseRequest,
    stream: bool,
) -> Result<Vec<String>, (Vec<String>, Error)> {
    if !stream {
        return router
            .respond(request)
            .await
            .map(|_| vec![])
            .map_err(|e| (vec![], e));
    }
    let mut events = router.stream(request);
    let mut kinds = Vec::new();
    while let Some(event) = events.next().await {
        match event {
            Ok(event) => kinds.push(event.kind().into()),
            Err(error) => return Err((kinds, error)),
        }
    }
    Ok(kinds)
}
fn no_completion(events: &[String]) {
    assert!(
        !events
            .iter()
            .any(|kind| matches!(kind.as_str(), "response.completed" | "response.incomplete"))
    );
}

#[tokio::test]
async fn missing_native_handles_refuse_buffered_and_streamed_storage() {
    for stream in [false, true] {
        let upstream = Arc::new(Upstream {
            calls: AtomicUsize::new(0),
            text: "ready".into(),
            handle: false,
        });
        let store = Arc::new(Store::default());
        let router = router(upstream, store.clone());
        let (events, error) = receive(
            &router,
            CanonicalResponseRequest::new(native_model(), "first"),
            stream,
        )
        .await
        .unwrap_err();
        assert!(events.is_empty());
        assert!(
            matches!(error,Error::Gateway(ref error) if error.kind == GatewayErrorKind::ProviderInvalidResponse)
        );
        assert_eq!(
            error.to_string(),
            "the provider returned no response handle to continue from"
        );
        assert_eq!(store.writes.load(Ordering::SeqCst), 0);
        let request = CanonicalResponseRequest::from_value(
            json!({"model":native_model(),"input":"stateless","store":false}),
        )
        .unwrap();
        receive(&router, request, stream)
            .await
            .expect("stateless responses need no continuation handle");
    }
}
#[tokio::test]
async fn custom_store_failures_never_publish_completion_and_keep_private_sources() {
    for model in ["fixture-local".to_owned(), native_model()] {
        for stream in [false, true] {
            let upstream = Arc::new(Upstream {
                calls: AtomicUsize::new(0),
                text: "ready".into(),
                handle: true,
            });
            let store = Arc::new(Store {
                fail: true,
                ..Default::default()
            });
            let router = router(upstream, store.clone());
            let (events, error) = receive(
                &router,
                CanonicalResponseRequest::new(&model, "first"),
                stream,
            )
            .await
            .unwrap_err();
            no_completion(&events);
            assert_eq!(
                error.to_string(),
                "response continuation storage is unavailable"
            );
            let Error::Continuation(ContinuationStoreError::Unavailable(source)) = error else {
                panic!("typed storage failure lost")
            };
            assert_eq!(source.to_string(), "private storage diagnostic");
            assert_eq!(store.writes.load(Ordering::SeqCst), 1);
        }
    }
}

#[tokio::test]
async fn continuation_failures_report_the_actual_error_to_observers_once() {
    for (model, handle, fail) in [
        (native_model(), false, false),
        (native_model(), true, true),
        ("fixture-local".into(), true, true),
    ] {
        for stream in [false, true] {
            let observed = Arc::new(Mutex::new(Vec::new()));
            let captured = observed.clone();
            let router = Router::new(RouterOptions {
                observer: Some(Arc::new(move |event: &LifecycleEvent| {
                    if let LifecycleEvent::Canonical { event, .. } = event {
                        captured
                            .lock()
                            .unwrap()
                            .push((event.stage, event.error.clone()));
                    }
                })),
                ..options(
                    Arc::new(Upstream {
                        calls: AtomicUsize::new(0),
                        text: "ready".into(),
                        handle,
                    }),
                    Arc::new(Store {
                        fail,
                        ..Default::default()
                    }),
                )
            })
            .unwrap();
            let (_, error) = receive(
                &router,
                CanonicalResponseRequest::new(&model, "first"),
                stream,
            )
            .await
            .unwrap_err();
            let observed = observed.lock().unwrap();
            let errors: Vec<_> = observed
                .iter()
                .filter(|(stage, _)| *stage == LifecycleStage::Error)
                .collect();
            assert_eq!(errors.len(), 1, "one terminal observer error");
            let data = serde_json::to_value(errors[0].1.as_ref().unwrap()).unwrap();
            assert_eq!(data["message"], error.to_string());
            assert!(!data.to_string().contains("private storage diagnostic"));
            assert!(!observed.iter().any(|(stage, _)| matches!(
                stage,
                LifecycleStage::Completion | LifecycleStage::StreamEnd
            )));
        }
    }
}
#[tokio::test]
async fn oversized_input_is_refused_before_dispatch_but_stateless_calls_work() {
    for stream in [false, true] {
        let upstream = Arc::new(Upstream {
            calls: AtomicUsize::new(0),
            text: "ready".into(),
            handle: true,
        });
        let store = Arc::new(Store::default());
        let router = router(upstream.clone(), store.clone());
        let input = "x".repeat(MAX_RESPONSE_CONTINUATION_RECORD_BYTES);
        let (events, error) = receive(
            &router,
            CanonicalResponseRequest::new("fixture-local", input.clone()),
            stream,
        )
        .await
        .unwrap_err();
        assert!(events.is_empty());
        assert!(matches!(
            error,
            Error::Continuation(ContinuationStoreError::InputTooLarge)
        ));
        assert_eq!(upstream.calls.load(Ordering::SeqCst), 0);
        assert_eq!(store.writes.load(Ordering::SeqCst), 0);
        let request = CanonicalResponseRequest::from_value(
            json!({"model":"fixture-local","input":input,"store":false}),
        )
        .unwrap();
        receive(&router, request, stream).await.unwrap();
        assert_eq!(upstream.calls.load(Ordering::SeqCst), 1);
    }
}
#[tokio::test]
async fn oversized_output_is_refused_before_calling_any_store_or_publishing_completion() {
    for stream in [false, true] {
        let upstream = Arc::new(Upstream {
            calls: AtomicUsize::new(0),
            text: "é".repeat(MAX_RESPONSE_CONTINUATION_RECORD_BYTES / 2),
            handle: true,
        });
        let store = Arc::new(Store::default());
        let router = router(upstream, store.clone());
        let (events, error) = receive(
            &router,
            CanonicalResponseRequest::new("fixture-local", "first"),
            stream,
        )
        .await
        .unwrap_err();
        no_completion(&events);
        assert!(matches!(
            error,
            Error::Continuation(ContinuationStoreError::TooLarge)
        ));
        assert_eq!(store.writes.load(Ordering::SeqCst), 0);
    }
}
