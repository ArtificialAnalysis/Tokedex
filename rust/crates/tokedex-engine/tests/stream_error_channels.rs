use futures::StreamExt;
mod common;
use async_trait::async_trait;
use common::FixtureEngine as Router;
use futures::TryStreamExt;
use serde_json::json;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use tokedex_core::canonical_execution::ResponseCallOptions;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::observers::LifecycleEvent;
use tokedex_core::provider::Provider;
use tokedex_core::provider::RequestContext;
use tokedex_core::retry::RetryPolicy;
use tokedex_core::router::Route;
use tokedex_core::router::RouterConfig;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_core::types::ChatRequest;
use tokedex_core::types::Message;
use tokedex_core::types::MessageContent;
use tokedex_engine::EngineError as Error;
use tokedex_engine::EngineOptions as RouterOptions;

use tokedex_anthropic as anthropic;
use tokedex_anthropic::AnthropicOptions;
use tokedex_catalogue::Catalogue;
use tokedex_core::canonical_execution::stream_response;
use tokedex_core::router::create_router;

struct ErrorFrame {
    category: &'static str,
    dispatches: AtomicUsize,
    repeat: AtomicBool,
    /// Whether the provider sent text before the error.
    after_text: bool,
}
#[async_trait]
impl HttpTransport for ErrorFrame {
    async fn send(&self, _: HttpRequest, _: RequestContext) -> Result<HttpResponse, RouterError> {
        self.dispatches.fetch_add(1, Ordering::SeqCst);
        let frame = format!(
            "event: error\ndata: {}\n\n",
            json!({
                "type":"error", "error":{"type":self.category,
                    "message":"prompt is too long; private upstream prose"}
            })
        );
        let text: String = [
            json!({"type":"message_start","message":{"id":"msg_fixture","type":"message","role":"assistant","model":"fixture","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}),
            json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}),
        ]
        .iter()
        .filter(|_| self.after_text)
        .map(|event| format!("event: {}\ndata: {event}\n\n", event["type"].as_str().unwrap()))
        .collect();
        let frame = text + &frame;
        Ok(HttpResponse::bytes(
            200,
            if self.repeat.load(Ordering::SeqCst) {
                format!("{frame}{frame}")
            } else {
                frame
            },
        ))
    }
}
fn provider(category: &'static str) -> (Arc<dyn Provider>, Arc<ErrorFrame>) {
    let transport = Arc::new(ErrorFrame {
        category,
        dispatches: AtomicUsize::new(0),
        repeat: AtomicBool::new(false),
        after_text: false,
    });
    let mut options = AnthropicOptions::new("obvious-fixture-key");
    options.transport = Some(transport.clone());
    options.max_output_tokens = Some(128);
    (Arc::new(anthropic::anthropic(options).unwrap()), transport)
}

#[tokio::test]
async fn canonical_messages_keep_terminal_error_events_and_flat_chat_keeps_typed_errors() {
    for (category, code, flat_subkind) in [
        (
            "invalid_request_error",
            "invalid_request_error",
            "ContextWindowExceeded",
        ),
        (
            "not_authentication_error_fixture",
            "provider_error",
            "ServerError",
        ),
    ] {
        let (provider, transport) = provider(category);
        let request = CanonicalResponseRequest::from_value(json!({
            "model":"invented-model", "input":"ordinary", "maxOutputTokens":128
        }))
        .unwrap();
        let events = provider
            .stream_events(request, Default::default())
            .try_collect::<Vec<_>>()
            .await
            .unwrap();
        assert_eq!(events.len(), 1);
        let event = serde_json::to_value(&events[0]).unwrap();
        assert_eq!(event["event"]["type"], "error");
        assert_eq!(event["event"]["error"]["code"], code);
        assert_eq!(
            event["event"]["error"]["message"],
            "anthropic: provider response failed"
        );
        assert_eq!(transport.dispatches.load(Ordering::SeqCst), 1);

        let flat = ChatRequest::builder()
            .model("invented-model")
            .messages(vec![Message::User {
                content: MessageContent::Text("ordinary".into()),
            }])
            .max_output_tokens(128)
            .build();
        let error = provider
            .stream(flat, Default::default())
            .try_collect::<Vec<_>>()
            .await
            .unwrap_err();
        let data = serde_json::to_value(error.to_data()).unwrap();
        assert_eq!(data["kind"], "Provider");
        assert_eq!(data["subkind"], flat_subkind);
        assert!(!data.to_string().contains("private upstream prose"));
        assert_eq!(transport.dispatches.load(Ordering::SeqCst), 2);

        transport.repeat.store(true, Ordering::SeqCst);
        let request = CanonicalResponseRequest::from_value(json!({
            "model":"invented-model", "input":"ordinary", "maxOutputTokens":128
        }))
        .unwrap();
        let events = provider
            .stream_events(request, Default::default())
            .collect::<Vec<_>>()
            .await;
        assert!(events[0].is_ok());
        assert!(matches!(
            events.last().unwrap(),
            Err(RouterError::Provider {
                invalid_response: true,
                ..
            })
        ));
        assert_eq!(transport.dispatches.load(Ordering::SeqCst), 3);
    }
}

#[tokio::test]
async fn canonical_core_errors_remain_server_errors_and_credentials_remain_typed() {
    for (category, expected) in [
        ("invalid_request_error", "ServerError"),
        ("not_authentication_error_fixture", "ServerError"),
        ("authentication_error", "Authentication"),
    ] {
        let (provider, transport) = provider(category);
        let router = create_router(RouterConfig {
            routes: vec![Route {
                deployment_id: None,
                provider,
                model: "invented-model".into(),
                tags: None,
            }],
            retries: Some(RetryPolicy {
                max_attempts: 1,
                ..Default::default()
            }),
            ..Default::default()
        })
        .unwrap();
        let request = CanonicalResponseRequest::from_value(json!({
            "model":"public-fixture", "input":"ordinary", "maxOutputTokens":128
        }))
        .unwrap();
        let error = stream_response(&router, request, ResponseCallOptions::default())
            .try_collect::<Vec<_>>()
            .await
            .unwrap_err();
        let data = serde_json::to_value(error.to_data()).unwrap();
        assert_eq!(data["kind"], "Provider");
        assert_eq!(data["subkind"], expected);
        assert_eq!(transport.dispatches.load(Ordering::SeqCst), 1);
        assert!(!data.to_string().contains("private upstream prose"));
    }
}

#[tokio::test]
async fn compiled_messages_error_events_before_output_are_the_providers_classified_error() {
    compiled_messages_error_event(false).await;
}

#[tokio::test]
async fn compiled_messages_error_events_after_output_are_the_same_error() {
    compiled_messages_error_event(true).await;
}

async fn compiled_messages_error_event(after_text: bool) {
    let catalogue = Catalogue::bundled().unwrap();
    let mut authority = catalogue.compiled().clone();
    let group = authority["deploymentGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|group| {
            group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "anthropic.messages"
                && group["operations"][0]["providerDialectId"] == "anthropic.messages"
                // One member: a Group's facts are derived from all of them.
                && group["deploymentIds"].as_array().unwrap().len() == 1
                // Only the credential is configured here, so the host must not need a tenant setting.
                && catalogue
                    .deployment(group["deploymentIds"][0].as_str().unwrap())
                    .unwrap()
                    .get("slotResolverRefs")
                    .is_none()
        })
        .expect("a native Messages group for the Anthropic error-frame fixture");
    let deployment = catalogue
        .deployment(group["deploymentIds"][0].as_str().unwrap())
        .unwrap();
    group["publicModelId"] = json!("fixture-stream-errors");
    let reference = deployment["credentialResolverRef"]["reference"]
        .as_str()
        .unwrap()
        .to_owned();
    common::narrow_authority(&mut authority, &["fixture-stream-errors"]);
    for chat in [false, true] {
        let transport = Arc::new(ErrorFrame {
            category: "invalid_request_error",
            dispatches: AtomicUsize::new(0),
            repeat: AtomicBool::new(false),
            after_text,
        });
        let reference = reference.clone();
        let observed = Arc::new(Mutex::new(Vec::new()));
        let captured = observed.clone();
        let router = Router::new(RouterOptions {
            authority: Some(authority.clone()),
            credentials: Some(Arc::new(move |name| {
                (name == reference).then(|| "obvious-fixture-key".into())
            })),
            transport: Some(transport.clone()),
            observer: Some(Arc::new(move |event: &LifecycleEvent| {
                if let LifecycleEvent::Canonical { event, .. } = event {
                    captured
                        .lock()
                        .unwrap()
                        .push(json!({"stage":format!("{:?}",event.stage), "error":event.error}));
                }
            })),
            ..Default::default()
        })
        .unwrap();
        let error =
            if chat {
                router
                    .chat_stream(
                        ChatRequest::builder()
                            .model("fixture-stream-errors")
                            .messages(vec![Message::User {
                                content: MessageContent::Text("ordinary".into()),
                            }])
                            .max_output_tokens(128)
                            .build(),
                    )
                    .try_collect::<Vec<_>>()
                    .await
                    .unwrap_err()
            } else {
                router.stream(CanonicalResponseRequest::from_value(json!({
                "model":"fixture-stream-errors", "input":"ordinary", "maxOutputTokens":128
            })).unwrap()).try_collect::<Vec<_>>().await.unwrap_err()
            };
        let Error::Router(error) = error else {
            panic!("unexpected error: {error:?}");
        };
        // The error event is the provider's error, classified as the HTTP status its type is
        // documented with, whatever had reached the caller.
        let data = serde_json::to_value(error.to_data()).unwrap();
        assert_eq!(data["kind"], "Provider");
        assert_eq!(data["subkind"], "BadRequest");
        assert_eq!(data["statusCode"], 400);
        assert_eq!(data["providerType"], "invalid_request_error");
        assert_eq!(data["providerCode"], "invalid_request_error");
        assert!(data.get("invalidResponse").is_none());
        assert_eq!(transport.dispatches.load(Ordering::SeqCst), 1);
        let observed = observed.lock().unwrap();
        assert!(!observed.iter().any(|event| event["stage"] == "Completion"));
        let errors: Vec<_> = observed
            .iter()
            .filter(|event| event["stage"] == "Error")
            .collect();
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0]["error"]["kind"], "Provider");
    }
}
