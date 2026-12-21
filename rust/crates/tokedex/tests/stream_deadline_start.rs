//! Owned streams start their budget on first poll and retain it between polls.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use futures::StreamExt;
use futures::stream::BoxStream;
use serde_json::{Value, json};
use tokedex::CancellationToken;
use tokedex::OutputRunResult;
use tokedex::RequestOptions;
use tokedex::Router;
use tokedex::RunEvent;
use tokedex::RunRequest;
use tokedex_core::errors::RouterError;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;

const BUDGET: Duration = Duration::from_millis(100);

#[derive(Default)]
struct RecordingTransport(Mutex<Vec<Option<Duration>>>);

#[async_trait]
impl HttpTransport for RecordingTransport {
    async fn send(
        &self,
        request: HttpRequest,
        context: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        assert_eq!(request.body["stream"], true);
        self.0.lock().unwrap().push(context.timeout);
        let event = json!({
            "id": "fixture-response", "model": "fixture-model",
            "choices": [{"index": 0, "delta": {
                "role": "assistant", "content": r#"{"ready":true}"#
            }, "finish_reason": "stop"}]
        });
        Ok(HttpResponse::bytes(
            200,
            format!("data: {event}\n\ndata: [DONE]\n\n"),
        ))
    }
}

fn client(transport: Arc<RecordingTransport>) -> (Router, String) {
    // Select by the operations this test exercises, without depending on a model identity.
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let model = catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "openai.responses"
                && group["operations"][0]["providerDialectId"] == "openai.chat-completions"
                && group["capabilities"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|cap| cap == "output.json-schema")
        })
        .expect("a reviewed Chat-native structured-output Group")["publicModelId"]
        .as_str()
        .unwrap()
        .to_owned();
    let router = Router::builder()
        .credentials(Arc::new(|_| Some("obvious-fixture-key".into())))
        .transport(transport)
        .build()
        .unwrap()
        .with_options(RequestOptions::default().timeout(BUDGET));
    (router, model)
}

#[derive(Debug, serde::Deserialize, serde::Serialize, schemars::JsonSchema)]
struct Ready {
    ready: bool,
}

fn run_events(router: &Router, model: &str, typed: bool) -> BoxStream<'static, Value> {
    let request = RunRequest::new(model, "hello");
    if typed {
        tokedex::stream_tools_with_output::<Ready>(router, request, Default::default())
            .map(|event| serde_json::to_value(event).unwrap())
            .boxed()
    } else {
        tokedex::stream_tools(router, request)
            .map(|event| serde_json::to_value(event).unwrap())
            .boxed()
    }
}

#[tokio::test(start_paused = true)]
async fn deferred_streams_start_with_a_fresh_budget_and_outlive_the_client() {
    let transport = Arc::new(RecordingTransport::default());
    let (router, model) = client(transport.clone());
    let request = tokedex::wire::ChatCompletionsRequest::new(
        &model,
        vec![tokedex::wire::Message::user("hello")],
    );
    let chat = router.chat().completions().stream(request.clone());
    let text = router.chat().completions().stream(request).map(|chunk| {
        chunk.map(|chunk| {
            chunk
                .choices
                .iter()
                .filter_map(|choice| choice.delta.content.as_ref().map(String::as_str))
                .collect::<String>()
        })
    });
    let responses = router
        .responses()
        .stream(tokedex::wire::ResponsesRequest::new(&model, "hello"));
    let run = tokedex::stream_tools(&router, RunRequest::new(&model, "hello"));
    let typed = tokedex::stream_tools_with_output::<Ready>(
        &router,
        RunRequest::new(&model, "hello"),
        Default::default(),
    );
    drop(router);
    tokio::time::advance(BUDGET * 2).await;
    assert!(transport.0.lock().unwrap().is_empty());

    let chat = chat.collect::<Vec<_>>().await;
    assert!(!chat.is_empty());
    assert!(chat.iter().all(Result::is_ok), "{chat:?}");
    assert_eq!(
        text.collect::<Vec<_>>()
            .await
            .into_iter()
            .collect::<Result<String, _>>()
            .unwrap(),
        r#"{"ready":true}"#
    );
    let responses = responses.collect::<Vec<_>>().await;
    assert!(responses.iter().all(Result::is_ok), "{responses:?}");
    assert!(
        responses
            .iter()
            .any(|event| matches!(event.as_ref().unwrap().kind.as_str(), "response.completed"))
    );
    let run = run.collect::<Vec<_>>().await;
    assert!(
        matches!(run.last(), Some(RunEvent::RunCompleted { .. })),
        "{run:?}"
    );
    let typed = typed.collect::<Vec<_>>().await;
    assert!(
        matches!(typed.last(), Some(RunEvent::RunCompleted {
        result: OutputRunResult::Completed(result)
    }) if result.output.ready),
        "{typed:?}"
    );
    let budgets = transport.0.lock().unwrap();
    assert_eq!(
        budgets.len(),
        6,
        "typed output performs a separate finalization call"
    );
    assert!(budgets.iter().all(|budget| *budget == Some(BUDGET)));
}

#[tokio::test(start_paused = true)]
async fn run_stream_budget_includes_delays_after_first_poll() {
    for typed in [false, true] {
        let transport = Arc::new(RecordingTransport::default());
        let (router, model) = client(transport.clone());
        let mut events = run_events(&router, &model, typed);
        assert_eq!(events.next().await.unwrap()["type"], "model.started");
        tokio::time::advance(BUDGET * 2).await;
        let remaining = events.collect::<Vec<_>>().await;
        assert_eq!(remaining.len(), 1, "{remaining:?}");
        assert_eq!(remaining[0]["type"], "run.failed");
        assert_eq!(remaining[0]["error"]["subkind"], "Timeout");
        assert!(transport.0.lock().unwrap().is_empty());
    }
}

#[tokio::test(start_paused = true)]
async fn cancellation_before_first_poll_prevents_dispatch() {
    for typed in [false, true] {
        let transport = Arc::new(RecordingTransport::default());
        let (router, model) = client(transport.clone());
        let cancel = CancellationToken::new();
        let router = router.with_options(
            RequestOptions::default()
                .timeout(BUDGET)
                .cancel(cancel.clone()),
        );
        let events = run_events(&router, &model, typed);
        tokio::time::advance(BUDGET * 2).await;
        cancel.cancel();
        let events = events.collect::<Vec<_>>().await;
        assert_eq!(events.len(), 1, "{events:?}");
        assert_eq!(events[0]["type"], "run.cancelled");
        assert_eq!(events[0]["error"]["subkind"], "Abort");
        assert!(transport.0.lock().unwrap().is_empty());
    }
}
