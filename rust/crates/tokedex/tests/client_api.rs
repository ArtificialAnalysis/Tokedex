//! Async client policy, typed errors, and cancellation boundaries.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use futures::StreamExt;
use serde_json::json;
use tokedex::CancellationToken;
use tokedex::Error;
use tokedex::GatewayOptions;
use tokedex::RequestOptions;
use tokedex::Router;
use tokedex::RouterCustomModel;
use tokedex::RunRequest;
use tokedex_core::errors::NetworkErrorSubkind;
use tokedex_core::errors::RouterError;
use tokedex_core::provider::RequestContext;
use tokedex_core::run::RunOptions;
use tokedex_core::run_stream::RunEvent;
use tokedex_core::tools::tool;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;

#[derive(Default)]
struct RecordingTransport {
    deadlines: Mutex<Vec<Option<Duration>>>,
    tools: bool,
    json_output: bool,
}

#[async_trait]
impl HttpTransport for RecordingTransport {
    async fn send(
        &self,
        request: HttpRequest,
        context: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.deadlines.lock().unwrap().push(context.timeout);
        let tool_calls = if self.tools {
            json!([
                {"index":0,"id":"first","type":"function","function":{"name":"cancel","arguments":"{}"}},
                {"index":1,"id":"second","type":"function","function":{"name":"cancel","arguments":"{}"}}
            ])
        } else {
            json!([])
        };
        let finish = if self.tools { "tool_calls" } else { "stop" };
        let message = if self.tools {
            json!({"role":"assistant","tool_calls":tool_calls})
        } else {
            json!({"role":"assistant","content": if self.json_output { r#"{"ready":true}"# } else { "ready" }})
        };
        let packet = if request.body["stream"] == true {
            json!({"id":"fixture","model":"fixture-model","choices":[{"index":0,"delta":message,"finish_reason":finish}]})
        } else {
            json!({"id":"fixture","model":"fixture-model","choices":[{"index":0,"message":message,"finish_reason":finish}]})
        };
        Ok(HttpResponse::bytes(
            200,
            if request.body["stream"] == true {
                format!("data: {packet}\n\ndata: [DONE]\n\n")
            } else {
                packet.to_string()
            },
        ))
    }
}

fn router(transport: Arc<RecordingTransport>) -> Router {
    Router::builder()
        .credentials(Arc::new(|_| None))
        .transport(transport)
        .custom_model(RouterCustomModel::new(
            "fixture-model",
            "http://localhost:1",
        ))
        .build()
        .unwrap()
}

fn chat() -> tokedex::wire::ChatCompletionsRequest {
    tokedex::wire::ChatCompletionsRequest::new(
        "fixture-model",
        vec![tokedex::wire::Message::user("hello")],
    )
}

#[tokio::test(start_paused = true)]
async fn scoped_options_share_transport_and_start_a_fresh_deadline_for_each_operation() {
    let transport = Arc::new(RecordingTransport::default());
    let base = router(transport.clone());
    let scoped = base.with_options(RequestOptions::default().timeout(Duration::from_millis(100)));
    assert_eq!(
        scoped
            .chat()
            .completions()
            .create(chat())
            .await
            .unwrap()
            .choices[0]
            .message
            .content,
        Some(tokedex::wire::Content::Text("ready".into()))
    );
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(
        scoped
            .chat()
            .completions()
            .create(chat())
            .await
            .unwrap()
            .choices[0]
            .message
            .content,
        Some(tokedex::wire::Content::Text("ready".into()))
    );
    assert_eq!(
        base.chat()
            .completions()
            .create(chat())
            .await
            .unwrap()
            .choices[0]
            .message
            .content,
        Some(tokedex::wire::Content::Text("ready".into()))
    );
    let deadlines = transport.deadlines.lock().unwrap().clone();
    assert_eq!(deadlines.len(), 3);
    assert!(deadlines[..2].iter().all(|timeout| {
        timeout.is_some_and(|time| time > Duration::ZERO && time <= Duration::from_millis(100))
    }));
    assert_eq!(deadlines[2], None);

    let cancel = CancellationToken::new();
    cancel.cancel();
    let cancelled = base.with_options(RequestOptions::default().cancel(cancel));
    assert!(
        matches!(cancelled.chat().completions().create(chat()).await, Err(Error::Router(error)) if matches!(*error, RouterError::Network { subkind: NetworkErrorSubkind::Abort, .. }))
    );
    assert_eq!(
        transport.deadlines.lock().unwrap().len(),
        3,
        "cancelled request never dispatched"
    );
    assert_eq!(
        base.chat()
            .completions()
            .create(chat())
            .await
            .unwrap()
            .choices[0]
            .message
            .content,
        Some(tokedex::wire::Content::Text("ready".into()))
    );
}

#[derive(serde::Deserialize, schemars::JsonSchema)]
struct NoArguments {}

#[tokio::test]
async fn cancellation_in_a_tool_stops_both_run_modes_even_when_the_step_budget_is_exhausted() {
    for streamed in [false, true] {
        let transport = Arc::new(RecordingTransport {
            tools: true,
            ..Default::default()
        });
        let cancel = CancellationToken::new();
        let from_tool = cancel.clone();
        let completed = Arc::new(AtomicUsize::new(0));
        let from_callback = completed.clone();
        let cancel_tool = tool::<NoArguments, _, _, _, std::convert::Infallible>(
            "cancel",
            "Cancel after the first tool",
            move |_| {
                let cancel = from_tool.clone();
                let completed = from_callback.clone();
                async move {
                    cancel.cancel();
                    tokio::task::yield_now().await;
                    completed.fetch_add(1, Ordering::SeqCst);
                    Ok("side effect completed")
                }
            },
        );
        let scoped =
            router(transport.clone()).with_options(RequestOptions::default().cancel(cancel));
        let request = RunRequest::new("fixture-model", "go").options(RunOptions {
            tools: vec![cancel_tool],
            max_steps: Some(1),
            ..Default::default()
        });
        if streamed {
            let events = tokedex::stream_tools(&scoped, request)
                .collect::<Vec<_>>()
                .await;
            assert!(
                matches!(events.last(), Some(RunEvent::RunCancelled { .. })),
                "{events:?}"
            );
            assert_eq!(
                events
                    .iter()
                    .filter(|event| matches!(event, RunEvent::ToolStarted { .. }))
                    .count(),
                1
            );
            assert!(!events.iter().any(|event| matches!(
                event,
                RunEvent::RunCompleted { .. } | RunEvent::ToolCompleted { .. }
            )));
        } else {
            assert!(
                matches!(tokedex::run_tools(&scoped, request).await, Err(Error::Router(error)) if matches!(*error, RouterError::Network { subkind: NetworkErrorSubkind::Abort, .. }))
            );
        }
        assert_eq!(
            completed.load(Ordering::SeqCst),
            1,
            "the started tool finishes; later tools do not start"
        );
        assert_eq!(transport.deadlines.lock().unwrap().len(), 1);
    }
}

#[test]
fn batch_connection_debug_redacts_the_credential() {
    let options = GatewayOptions {
        provider_order: Default::default(),
        headers: Default::default(),
        on_response_headers: None,
        base_url: "http://localhost:1".into(),
        api_key: "DO_NOT_PRINT_THIS_PLACEHOLDER".into(),
        transport: None,
    };
    let debug = format!("{options:?}");
    assert!(!debug.contains("DO_NOT_PRINT_THIS_PLACEHOLDER"));
    assert!(debug.contains("[REDACTED]"));
    assert!(debug.contains("http://localhost:1"));
}

#[tokio::test(start_paused = true)]
async fn time_spent_in_on_step_counts_toward_the_operation_deadline() {
    for streamed in [false, true] {
        let transport = Arc::new(RecordingTransport::default());
        let scoped = router(transport.clone())
            .with_options(RequestOptions::default().timeout(Duration::from_millis(100)));
        let request = RunRequest::new("fixture-model", "go").options(RunOptions {
            max_steps: Some(1),
            on_step: Some(Arc::new(|_| {
                Box::pin(async {
                    tokio::time::sleep(Duration::from_millis(150)).await;
                    Ok(())
                })
            })),
            ..Default::default()
        });
        if streamed {
            let events = tokedex::stream_tools(&scoped, request)
                .collect::<Vec<_>>()
                .await;
            let Some(RunEvent::RunFailed { error }) = events.last() else {
                panic!("expected timeout: {events:?}");
            };
            assert_eq!(serde_json::to_value(error).unwrap()["subkind"], "Timeout");
            assert!(!events.iter().any(|event| matches!(
                event,
                RunEvent::RunCompleted { .. } | RunEvent::StepCompleted { .. }
            )));
        } else {
            assert!(matches!(tokedex::run_tools(&scoped, request).await,
            Err(Error::Router(error)) if matches!(*error, RouterError::Network {
                subkind: NetworkErrorSubkind::Timeout, ..
            })));
        }
        assert_eq!(transport.deadlines.lock().unwrap().len(), 1);
    }
}

#[derive(Debug, schemars::JsonSchema)]
struct ClockAdvancingOutput {
    #[allow(dead_code)]
    ready: bool,
}
impl<'de> serde::Deserialize<'de> for ClockAdvancingOutput {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(serde::Deserialize)]
        struct Wire {
            ready: bool,
        }
        let value = Wire::deserialize(deserializer)?;
        // Native deserialization is synchronous; advance the paused Tokio clock
        // without adding a wall-clock sleep or replacing the real deadline.
        let started = tokio::time::Instant::now();
        let _ = futures::FutureExt::now_or_never(tokio::time::advance(Duration::from_millis(150)));
        assert!(started.elapsed() >= Duration::from_millis(150));
        Ok(Self { ready: value.ready })
    }
}

#[tokio::test(start_paused = true)]
async fn successful_deserialization_cannot_outlive_the_public_operation_deadline() {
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
        .unwrap();
    for operation in ["structured", "run", "run-stream"] {
        let transport = Arc::new(RecordingTransport {
            json_output: true,
            ..Default::default()
        });
        let scoped = Router::builder()
            .transport(transport.clone())
            .credentials(Arc::new(|_| Some("obvious-fixture-key".into())))
            .build()
            .unwrap()
            .with_options(RequestOptions::default().timeout(Duration::from_millis(100)));
        if operation == "run-stream" {
            let events = tokedex::stream_tools_with_output::<ClockAdvancingOutput>(
                &scoped,
                RunRequest::new(model, "go"),
                Default::default(),
            )
            .collect::<Vec<_>>()
            .await;
            let Some(RunEvent::RunFailed { error }) = events.last() else {
                panic!("expected deadline refusal: {events:?}");
            };
            assert_eq!(serde_json::to_value(error).unwrap()["subkind"], "Timeout");
            assert!(
                !events
                    .iter()
                    .any(|event| matches!(event, RunEvent::RunCompleted { .. }))
            );
        } else {
            let error = if operation == "structured" {
                scoped
                    .responses()
                    .parse::<ClockAdvancingOutput>(tokedex::wire::ResponsesRequest::new(
                        model, "go",
                    ))
                    .await
                    .unwrap_err()
            } else {
                tokedex::run_tools_with_output::<ClockAdvancingOutput>(
                    &scoped,
                    RunRequest::new(model, "go"),
                    Default::default(),
                )
                .await
                .unwrap_err()
            };
            assert!(
                matches!(&error, Error::Router(error) if matches!(**error, RouterError::Network {
                    subkind: NetworkErrorSubkind::Timeout, ..
                })),
                "{operation}: {error:?}"
            );
        }
        assert_eq!(
            transport.deadlines.lock().unwrap().len(),
            if operation == "structured" { 1 } else { 2 }
        );
    }
}
