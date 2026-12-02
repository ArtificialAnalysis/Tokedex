use async_trait::async_trait;
use futures::StreamExt;
use serde_json::json;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use tokedex::Router;
use tokedex::RouterContinuationOptions;
use tokedex::RouterCustomModel;
use tokedex::RouterOptions;
use tokedex_core::continuation::create_in_memory_continuation_lease_store;
use tokedex_core::errors::RouterError;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_engine::create_in_memory_response_continuation_store;

struct Upstream(Arc<AtomicUsize>);
struct BodyGuard(Arc<AtomicUsize>);
impl Drop for BodyGuard {
    fn drop(&mut self) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
}
#[async_trait]
impl HttpTransport for Upstream {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        if request.url.ends_with("/responses") {
            let response = json!({"id":"resp_native", "model":"fixture-response", "object":"response", "status":"completed", "output":[{"type":"message", "id":"msg_native", "role":"assistant", "status":"completed", "content":[{"type":"output_text", "text":"stored", "annotations":[]}]}], "usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}});
            if request.body["stream"] != true {
                return Ok(HttpResponse::bytes(200, response.to_string()));
            }
            let dropped = self.0.clone();
            return Ok(HttpResponse {
                status: 200,
                headers: Default::default(),
                body: Box::pin(async_stream::stream! {
                    let _guard = BodyGuard(dropped);
                    yield Ok(format!("data: {}\n\n", json!({"type":"response.created", "response": {"id":"resp_native", "object":"response", "model":"fixture-response", "status":"in_progress", "output":[]}})).into());
                    futures::future::pending::<()>().await;
                }),
            });
        }
        if request.body["stream"] != true {
            return Ok(HttpResponse::bytes(200,json!({"id":"native","choices":[{"index":0,"message":{"role":"assistant","content":"stored"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}).to_string()));
        }
        let dropped = self.0.clone();
        Ok(HttpResponse {
            status: 200,
            headers: Default::default(),
            body: Box::pin(async_stream::stream! {
                let _guard=BodyGuard(dropped);
                yield Ok("data: {\"id\":\"native_stream\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"partial\"},\"finish_reason\":null}]}\n\n".into());
                futures::future::pending::<()>().await;
            }),
        })
    }
}
#[tokio::test]
async fn early_return_from_public_run_and_stored_response_stream_closes_body_and_releases_turn() {
    let dropped = Arc::new(AtomicUsize::new(0));
    let store = create_in_memory_response_continuation_store();
    let leases = create_in_memory_continuation_lease_store();
    let router = Router::new(RouterOptions {
        custom_models: vec![
            RouterCustomModel::new("fixture-local", "http://localhost:1"),
            RouterCustomModel::new("fixture-response", "http://localhost:1")
                .with_protocol(tokedex::RouterCustomProtocol::Responses),
        ],
        transport: Some(Arc::new(Upstream(dropped.clone()))),
        credentials: Some(Arc::new(|_| None)),
        now: Some(Arc::new(|| 100)),
        continuation: RouterContinuationOptions {
            store: Some(store.clone()),
            lease_store: Some(leases),
            owner_key: Some("fixture-owner".into()),
            ttl_ms: Some(60_000),
        },
        ..Default::default()
    })
    .unwrap();
    let mut run = tokedex::stream_tools(
        &router,
        tokedex::RunRequest::new("fixture-local", "go").options(Default::default()),
    );
    loop {
        let event = run.next().await.unwrap();
        if matches!(event, tokedex_core::run_stream::RunEvent::ModelDelta { .. }) {
            break;
        }
    }
    assert_eq!(dropped.load(Ordering::SeqCst), 0);
    drop(run);
    assert_eq!(
        dropped.load(Ordering::SeqCst),
        1,
        "the run owns and drops its live model stream"
    );
    let previous = router
        .responses()
        .create(tokedex::wire::ResponsesRequest::new(
            "fixture-response",
            "store",
        ))
        .await
        .unwrap();
    let follow = serde_json::from_value::<tokedex::wire::ResponsesRequest>(
        json!({"model":"fixture-response","input":"next","previous_response_id":previous.id}),
    )
    .unwrap();
    let mut stream = router.responses().stream(follow);
    stream.next().await.unwrap().unwrap();
    assert!(
        !store.reserve(&previous.id, "other", 60_100, 100).await,
        "the turn is reserved while its body is live"
    );
    drop(stream);
    assert_eq!(dropped.load(Ordering::SeqCst), 2);
    tokio::task::yield_now().await;
    assert!(
        store.reserve(&previous.id, "other", 60_100, 100).await,
        "drop releases the turn without a clock tick or lease expiry"
    );
    store.release(&previous.id, "other").await;
}

#[tokio::test]
async fn native_chat_stream_can_be_consumed_as_visible_text() {
    struct Complete;
    #[async_trait]
    impl HttpTransport for Complete {
        async fn send(
            &self,
            _: HttpRequest,
            _: RequestContext,
        ) -> Result<HttpResponse, RouterError> {
            let chunks = [
                json!({"role":"assistant","content":""}),
                json!({"reasoning_content":"private reasoning"}),
                json!({"content":""}),
                json!({"content":"visible"}),
            ];
            let mut body=chunks.into_iter().map(|delta|format!("data: {}\n\n",json!({"id":"native","choices":[{"index":0,"delta":delta,"finish_reason":null}]}))).collect::<String>();
            body.push_str(&format!("data: {}\n\ndata: [DONE]\n\n",json!({"id":"native","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}})));
            Ok(HttpResponse::bytes(200, body))
        }
    }
    let router = Router::new(RouterOptions {
        custom_models: vec![RouterCustomModel::new(
            "fixture-local",
            "http://localhost:1",
        )],
        transport: Some(Arc::new(Complete)),
        credentials: Some(Arc::new(|_| None)),
        ..Default::default()
    })
    .unwrap();
    let input = tokedex::wire::ChatCompletionsRequest::new(
        "fixture-local",
        vec![tokedex::wire::Message::user("go")],
    );
    let chunks = router
        .chat()
        .completions()
        .stream(input)
        .map(|chunk| {
            chunk.map(|chunk| {
                chunk
                    .choices
                    .iter()
                    .filter_map(|choice| choice.delta.content.as_ref().map(String::as_str))
                    .collect::<String>()
            })
        })
        .filter(|item| std::future::ready(item.as_ref().map_or(true, |text| !text.is_empty())))
        .collect::<Vec<_>>()
        .await;
    assert_eq!(
        chunks.into_iter().collect::<Result<Vec<_>, _>>().unwrap(),
        ["visible"]
    );
}

#[tokio::test]
async fn terminal_chat_errors_release_the_body_before_the_caller_polls_again() {
    struct BrokenBody(Arc<AtomicUsize>);
    #[async_trait]
    impl HttpTransport for BrokenBody {
        async fn send(
            &self,
            _: HttpRequest,
            _: RequestContext,
        ) -> Result<HttpResponse, RouterError> {
            let dropped = self.0.clone();
            Ok(HttpResponse {
                status: 200,
                headers: Default::default(),
                body: Box::pin(async_stream::stream! {
                    let _guard = BodyGuard(dropped);
                    yield Ok("data: {\"id\":\"native_stream\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"partial\"},\"finish_reason\":null}]}\n\n".into());
                    yield Err(RouterError::Network {
                        subkind: tokedex_core::errors::NetworkErrorSubkind::Other,
                        provider: "fixture".into(), model: "fixture".into(),
                        message: "fixture connection closed".into(),
                        admitted_fidelity: None, source: None,
                    });
                    futures::future::pending::<()>().await;
                }),
            })
        }
    }
    {
        let dropped = Arc::new(AtomicUsize::new(0));
        let router = Router::builder()
            .credentials(Arc::new(|_| None))
            .custom_model(RouterCustomModel::new(
                "fixture-local",
                "http://localhost:1",
            ))
            .transport(Arc::new(BrokenBody(dropped.clone())))
            .build()
            .unwrap();
        let request = tokedex::wire::ChatCompletionsRequest::new(
            "fixture-local",
            vec![tokedex::wire::Message::user("go")],
        );
        let mut stream = router.chat().completions().stream(request).map(|item| {
            item.map(|chunk| {
                chunk
                    .choices
                    .iter()
                    .filter_map(|choice| choice.delta.content.as_ref().map(String::as_str))
                    .collect::<String>()
            })
        });
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                if stream.next().await.unwrap().unwrap() == "partial" {
                    break;
                }
            }
            assert_eq!(dropped.load(Ordering::SeqCst), 0);
            assert!(stream.next().await.unwrap().is_err());
            assert_eq!(
                dropped.load(Ordering::SeqCst),
                1,
                "the caller still owns the stream after receiving its error"
            );
        })
        .await
        .unwrap();
    }
}
