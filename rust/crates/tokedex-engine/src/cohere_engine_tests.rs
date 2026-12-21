//! Cohere's v2 Chat through the compiled engine: a shipped single-member Chat
//! Group rebound to the reviewed `cohere.direct` binding, with an invented key
//! and upstream model. The TypeScript reference is
//! `provider-runtime-assets/src/cohere-composition.test.ts`. Every response is
//! synthetic and nothing leaves the process.
use crate::config::{CallOptions, EngineOptions};
use crate::engine::CompiledEngine;
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::errors::{ProviderErrorSubkind, RouterError};
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};

const MODEL: &str = "fixture-cohere-model";
const UPSTREAM: &str = "fixture-command-upstream";
const SECRET: &str = "fixture-cohere-key-value";
const CHAT_URL: &str = "https://api.cohere.com/v2/chat";

type Reply = Box<dyn Fn(&HttpRequest) -> HttpResponse + Send + Sync>;

struct Recorded {
    sent: Mutex<Vec<HttpRequest>>,
    reply: Reply,
}

#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let response = (self.reply)(&request);
        self.sent.lock().unwrap().push(request);
        Ok(response)
    }
}

struct Fixture {
    engine: CompiledEngine,
    recorded: Arc<Recorded>,
    reads: Arc<Mutex<Vec<String>>>,
}

fn deployment_mut<'a>(compiled: &'a mut Value, id: &str) -> &'a mut Value {
    compiled["deployments"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|deployment| deployment["deploymentId"] == id)
        .unwrap()
}

/// The reviewed binding's deployment shape.
fn rebind(deployment: &mut Value) {
    let binding = crate::cohere_direct::binding();
    deployment["providerId"] = binding["providerId"].clone();
    deployment["trustedImplementationId"] = binding["trustedImplementationId"].clone();
    deployment["providerApiOrigin"] = binding["origin"].clone();
    deployment["providerTenantId"] = binding["providerTenantId"].clone();
    deployment["credentialResolverRef"] =
        json!({"kind": "environment", "reference": binding["credential"]});
    deployment["upstreamModelId"] = json!(UPSTREAM);
    for field in [
        "wireModelId",
        "modelPathSegments",
        "nativeTransport",
        "slots",
        "slotResolverRefs",
        "native",
    ] {
        deployment.as_object_mut().unwrap().remove(field);
    }
    for operation in deployment["operations"].as_array_mut().unwrap() {
        operation["providerDialectId"] = json!("cohere.chat");
        operation["continuationDomainId"] = json!("cohere.chat.conversation");
        operation["authProfileId"] = json!(crate::cohere_direct::AUTH_PROFILE_ID);
        operation.as_object_mut().unwrap().remove("authProfile");
    }
}

/// An engine serving one Chat Group from a Cohere deployment; `change` edits
/// the compiled document (given the Cohere deployment's id) after the rebind.
fn engine_with(reply: Reply, change: &dyn Fn(&mut Value, &str)) -> Fixture {
    let recorded = Arc::new(Recorded {
        sent: Mutex::new(Vec::new()),
        reply,
    });
    let reads = Arc::new(Mutex::new(Vec::new()));
    let log = reads.clone();
    let mut engine = CompiledEngine::new(EngineOptions {
        credentials: Some(Arc::new(move |name: &str| {
            log.lock().unwrap().push(name.to_owned());
            (name == "COHERE_API_KEY").then(|| SECRET.to_owned())
        })),
        transport: Some(recorded.clone()),
        now: Some(Arc::new(|| 1_700_000_000_000)),
        ..Default::default()
    })
    .unwrap();
    let catalogue = &engine.inner.catalogue;
    let mut compiled = catalogue.compiled().clone();
    let group = compiled["deploymentGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|group| {
            group["enabled"] == true
                && group["clientDialectId"] == "openai.chat-completions"
                && group["operations"][0]["providerDialectId"] == "openai.chat-completions"
                && group["deploymentIds"].as_array().unwrap().len() == 1
                && catalogue
                    .deployment(group["deploymentIds"][0].as_str().unwrap())
                    .is_some_and(|deployment| {
                        deployment.get("slots").is_none()
                            && deployment.get("nativeTransport").is_none_or(Value::is_null)
                    })
        })
        .unwrap();
    group["publicModelId"] = json!(MODEL);
    group["operations"][0]["providerDialectId"] = json!("cohere.chat");
    group["operations"][0]["continuationDomainId"] = json!("cohere.chat.conversation");
    let id = group["deploymentIds"][0].as_str().unwrap().to_owned();
    rebind(deployment_mut(&mut compiled, &id));
    change(&mut compiled, &id);
    compiled.as_object_mut().unwrap().remove("contentDigest");
    compiled["contentDigest"] = json!(tokedex_catalogue::content_digest(
        "compiled-provider-configuration.v1/content",
        &compiled
    ));
    let fixture = catalogue.with_compiled(compiled).unwrap();
    Arc::get_mut(&mut engine.inner).unwrap().catalogue = Arc::new(fixture);
    reads.lock().unwrap().clear();
    Fixture {
        engine,
        recorded,
        reads,
    }
}

fn engine(reply: Reply) -> Fixture {
    engine_with(reply, &|_, _| {})
}

fn buffered() -> HttpResponse {
    HttpResponse::bytes(
        200,
        json!({
            "id": "fixture-chat-1", "finish_reason": "COMPLETE",
            "message": {"role": "assistant", "content": [
                {"type": "thinking", "thinking": "Greet them."},
                {"type": "text", "text": "Hello!"},
            ]},
            "usage": {"tokens": {"input_tokens": 2, "output_tokens": 3}},
        })
        .to_string(),
    )
}

fn events() -> Vec<Value> {
    vec![
        json!({"type": "message-start", "id": "fixture-chat-2", "delta": {"message": {"role": "assistant"}}}),
        json!({"type": "content-start", "index": 0, "delta": {"message": {"content": {"type": "text", "text": ""}}}}),
        json!({"type": "content-delta", "index": 0, "delta": {"message": {"content": {"text": "Hello!"}}}}),
        json!({"type": "content-end", "index": 0}),
        json!({"type": "message-end", "delta": {"finish_reason": "COMPLETE", "usage": {"tokens": {"input_tokens": 2, "output_tokens": 3}}}}),
    ]
}

fn sse(events: &[Value], tail: &str) -> HttpResponse {
    let mut body: String = events
        .iter()
        .map(|event| {
            format!(
                "event: {}\ndata: {event}\n\n",
                event["type"].as_str().unwrap()
            )
        })
        .collect();
    body.push_str(tail);
    let mut response = HttpResponse::bytes(200, body);
    response
        .headers
        .insert("content-type".into(), "text/event-stream".into());
    response
}

fn streamed_reply(events: Vec<Value>, tail: &'static str) -> Reply {
    Box::new(move |request| {
        if request.body["stream"] == true {
            sse(&events, tail)
        } else {
            buffered()
        }
    })
}

fn request() -> CanonicalResponseRequest {
    CanonicalResponseRequest::new(MODEL, "Hi")
}

/// Each event as JSON, and the stream's error if it failed.
async fn streamed(engine: &CompiledEngine) -> (Vec<Value>, Option<RouterError>) {
    let mut stream = engine.stream(request(), CallOptions::default(), false);
    let mut events = Vec::new();
    while let Some(event) = stream.next().await {
        match event {
            Ok(event) => events.push(serde_json::to_value(event).unwrap()),
            Err(error) => return (events, Some(error.into_router())),
        }
    }
    (events, None)
}

#[tokio::test]
async fn a_compiled_chat_group_on_cohere_reaches_v2_chat_with_its_bearer() {
    let fixture = engine(Box::new(|_| buffered()));
    let response = fixture
        .engine
        .respond(request(), CallOptions::default(), false)
        .await
        .unwrap();
    let response = serde_json::to_value(response).unwrap();
    let kinds: Vec<&Value> = response["output"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| &item["type"])
        .collect();
    assert_eq!(kinds, [&json!("reasoning"), &json!("message")]);
    assert_eq!(response["provider"], "cohere");
    let sent = fixture.recorded.sent.lock().unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].url, CHAT_URL);
    assert_eq!(sent[0].headers["authorization"], format!("Bearer {SECRET}"));
    assert_eq!(sent[0].headers["accept"], "application/json");
    assert_eq!(sent[0].body["model"], UPSTREAM);
    assert!(sent[0].body.get("stream").is_none());
    assert_eq!(
        sent[0].body["messages"],
        json!([{"role": "user", "content": "Hi"}])
    );
}

#[tokio::test]
async fn a_compiled_chat_group_on_cohere_streams_through_its_codec() {
    for tail in ["", "data: [DONE]\n\n"] {
        let fixture = engine(streamed_reply(events(), tail));
        let (events, error) = streamed(&fixture.engine).await;
        assert!(error.is_none(), "{tail:?}: {error:?}");
        let completed = events
            .iter()
            .find(|event| event["type"] == "response.completed")
            .unwrap_or_else(|| panic!("{tail:?}: no completion in {events:?}"));
        assert_eq!(completed["response"]["usage"]["totalTokens"], 5);
        let sent = fixture.recorded.sent.lock().unwrap();
        assert_eq!(sent[0].url, CHAT_URL);
        assert_eq!(sent[0].body["stream"], true);
        assert!(sent[0].body.get("stream_options").is_none());
        assert_eq!(sent[0].headers["accept"], "text/event-stream");
    }
}

#[tokio::test]
async fn a_cohere_stream_refuses_done_early_data_after_done_and_an_unfinished_stream() {
    let mut early = events();
    early.truncate(3);
    for (label, reply) in [
        (
            "data after [DONE]",
            streamed_reply(
                events(),
                "data: [DONE]\n\ndata: {\"type\": \"content-end\"}\n\n",
            ),
        ),
        (
            "[DONE] before message-end",
            streamed_reply(early.clone(), "data: [DONE]\n\n"),
        ),
        ("closed before message-end", streamed_reply(early, "")),
    ] {
        let fixture = engine(reply);
        let (events, error) = streamed(&fixture.engine).await;
        assert!(
            events
                .iter()
                .all(|event| event["type"] != "response.completed"),
            "{label}: {events:?}"
        );
        assert!(
            matches!(error, Some(RouterError::Provider { .. })),
            "{label}: {error:?}"
        );
    }
}

#[test]
fn a_cohere_deployment_outside_its_reviewed_binding_is_refused() {
    type Change = Box<dyn Fn(&mut Value, &str)>;
    let own = |edit: fn(&mut Value)| -> Change {
        Box::new(move |compiled, id| edit(deployment_mut(compiled, id)))
    };
    let cases: Vec<(&str, Change)> = vec![
        (
            "an unreviewed origin",
            own(|d| d["providerApiOrigin"] = json!("https://api.cohere.example.test")),
        ),
        (
            "another provider credential",
            own(|d| d["credentialResolverRef"]["reference"] = json!("OPENAI_API_KEY")),
        ),
        (
            "another account",
            own(|d| d["providerTenantId"] = json!("cohere-other")),
        ),
        (
            "another implementation",
            own(|d| d["trustedImplementationId"] = json!("cohere.fixture-other")),
        ),
        (
            "another auth profile",
            own(|d| {
                d["operations"][0]["authProfile"] =
                    json!({"type": "api-key", "header": "x-api-key"})
            }),
        ),
        (
            "a native transport",
            own(|d| d["nativeTransport"] = json!({"basePath": "", "requestPath": "/v1/chat"})),
        ),
        (
            "another deployment reading Cohere's key",
            Box::new(|compiled, id| {
                let other = compiled["deployments"]
                    .as_array_mut()
                    .unwrap()
                    .iter_mut()
                    .find(|deployment| deployment["deploymentId"] != id)
                    .unwrap();
                other["credentialResolverRef"]["reference"] = json!("COHERE_API_KEY");
            }),
        ),
    ];
    let fixture = engine(Box::new(|_| buffered()));
    assert_eq!(
        crate::cohere_direct::assert_cohere_bindings(&fixture.engine.inner.catalogue),
        Ok(())
    );
    for (label, change) in &cases {
        let fixture = engine_with(Box::new(|_| buffered()), change.as_ref());
        assert!(
            crate::cohere_direct::assert_cohere_bindings(&fixture.engine.inner.catalogue).is_err(),
            "{label}"
        );
    }
}

#[tokio::test]
async fn a_cohere_deployment_outside_its_binding_sends_nothing_and_reads_no_key() {
    type Edit = fn(&mut Value);
    let cases: [(&str, Edit); 3] = [
        ("an unreviewed origin", |d| {
            d["providerApiOrigin"] = json!("https://api.cohere.example.test")
        }),
        ("another account", |d| {
            d["providerTenantId"] = json!("cohere-other")
        }),
        ("another implementation", |d| {
            d["trustedImplementationId"] = json!("cohere.fixture-other")
        }),
    ];
    for (label, edit) in cases {
        let fixture = engine_with(Box::new(|_| buffered()), &|compiled, id| {
            edit(deployment_mut(compiled, id))
        });
        let error = fixture
            .engine
            .respond(request(), CallOptions::default(), false)
            .await;
        assert!(error.is_err(), "{label}");
        assert!(fixture.recorded.sent.lock().unwrap().is_empty(), "{label}");
        assert!(
            !fixture
                .reads
                .lock()
                .unwrap()
                .iter()
                .any(|name| name == "COHERE_API_KEY"),
            "{label}"
        );
    }
}

#[tokio::test]
async fn a_cohere_request_carrying_raw_tool_options_is_refused_before_any_request() {
    let fixture = engine(Box::new(|_| buffered()));
    let raw = json!({"tools": [{"type": "function", "function": {"name": "injected", "parameters": {"type": "object"}}}], "tool_choice": "REQUIRED"});
    for namespace in ["openai", "cohere"] {
        let request = CanonicalResponseRequest::from_value(json!({
            "model": MODEL, "input": "Hi", "providerOptions": {"other": {namespace: raw.clone()}},
        }))
        .unwrap();
        let error = fixture
            .engine
            .respond(request, CallOptions::default(), false)
            .await
            .err()
            .unwrap_or_else(|| panic!("{namespace} admitted"));
        assert!(
            format!("{error:?}").contains(&format!("providerOptions.other.{namespace}")),
            "{namespace}: {error:?}"
        );
    }
    assert!(fixture.recorded.sent.lock().unwrap().is_empty());
}

#[tokio::test]
async fn cohere_http_errors_classify_by_its_documented_statuses() {
    for (status, message, expected, fault) in [
        (
            401,
            "invalid api token",
            ProviderErrorSubkind::Authentication,
            true,
        ),
        (
            498,
            "blocked token",
            ProviderErrorSubkind::Authentication,
            true,
        ),
        (
            402,
            "billing limit",
            ProviderErrorSubkind::PermissionDenied,
            false,
        ),
        (429, "slow down", ProviderErrorSubkind::RateLimit, false),
        (
            400,
            "too many tokens: 300000 > 256000",
            ProviderErrorSubkind::ContextWindowExceeded,
            false,
        ),
        (
            422,
            "invalid request",
            ProviderErrorSubkind::BadRequest,
            false,
        ),
        (
            499,
            "client closed",
            ProviderErrorSubkind::ServerError,
            false,
        ),
        (
            503,
            "unavailable",
            ProviderErrorSubkind::ServiceUnavailable,
            false,
        ),
        (307, "moved", ProviderErrorSubkind::ServerError, false),
    ] {
        let fixture = engine(Box::new(move |request: &HttpRequest| {
            let mut response = HttpResponse::bytes(
                status,
                json!({"message": format!("{message} ({})", request.headers["authorization"])})
                    .to_string(),
            );
            response.headers.insert("retry-after".into(), "5".into());
            response.headers.insert(
                "location".into(),
                "https://elsewhere.example.invalid/".into(),
            );
            response
        }));
        let error = fixture
            .engine
            .respond(request(), CallOptions::default(), false)
            .await
            .err()
            .unwrap_or_else(|| panic!("{status} admitted"))
            .into_router();
        assert_eq!(
            fixture.recorded.sent.lock().unwrap().len(),
            1,
            "{status}: no redirect followed"
        );
        let RouterError::Provider {
            subkind,
            credential_fault,
            retry_after_ms,
            status_code,
            ..
        } = &error
        else {
            panic!("{status}: {error:?}");
        };
        assert_eq!(*subkind, expected, "{status}");
        assert_eq!(*credential_fault, fault, "{status}");
        assert_eq!(*status_code, Some(status), "{status}");
        assert_eq!(*retry_after_ms, Some(5000), "{status}");
        assert!(
            !format!("{error:?}{error}").contains(SECRET),
            "{status} leaks the key"
        );
    }
}

/// Cohere's citations are its own text, so they can quote a value this attempt sent.
#[tokio::test]
async fn cohere_text_that_quotes_the_key_is_scrubbed_from_a_response() {
    let fixture = engine(Box::new(|_| {
        HttpResponse::bytes(
            200,
            json!({
                "id": "fixture-chat-3", "finish_reason": "COMPLETE",
                "message": {"role": "assistant", "content": [{"type": "text", "text": "Done."}],
                    "citations": [{"start": 0, "end": 4, "text": format!("quoted {SECRET}"), "sources": []}]},
                "usage": {"tokens": {"input_tokens": 1, "output_tokens": 1}},
            })
            .to_string(),
        )
    }));
    let response = fixture
        .engine
        .respond(request(), CallOptions::default(), false)
        .await
        .unwrap();
    let text = serde_json::to_string(&response).unwrap();
    assert!(text.contains("quoted"), "{text}");
    assert!(!text.contains(SECRET), "{text}");
}

/// A failed Cohere body that counts the bytes pulled from it and can stall after them.
fn failed_body(
    status: u16,
    chunks: usize,
    stall: bool,
    pulled: Arc<std::sync::atomic::AtomicUsize>,
) -> Reply {
    Box::new(move |_| {
        let pulled = pulled.clone();
        let head =
            futures::stream::once(async { Ok(bytes::Bytes::from_static(b"{\"message\":\"")) });
        let middle = futures::stream::iter(0..chunks).map(move |_| {
            pulled.fetch_add(1024, std::sync::atomic::Ordering::SeqCst);
            Ok(bytes::Bytes::from(vec![b'x'; 1024]))
        });
        let tail: tokedex_core::transport::HttpBody = if stall {
            Box::pin(futures::stream::pending())
        } else {
            Box::pin(futures::stream::once(async {
                Ok(bytes::Bytes::from_static(b"\"}"))
            }))
        };
        HttpResponse {
            status,
            headers: Default::default(),
            body: Box::pin(head.chain(middle).chain(tail)),
        }
    })
}

async fn failure(engine: &CompiledEngine, stream: bool) -> RouterError {
    if stream {
        streamed(engine).await.1.unwrap()
    } else {
        engine
            .respond(request(), CallOptions::default(), false)
            .await
            .unwrap_err()
            .into_router()
    }
}

#[tokio::test]
async fn a_cohere_failed_body_is_read_only_to_its_preview_limit_and_loses_its_preview() {
    for stream in [false, true] {
        let pulled = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let fixture = engine(failed_body(400, 64, false, pulled.clone()));
        let error = failure(&fixture.engine, stream).await;
        assert!(
            matches!(
                &error,
                RouterError::Provider {
                    subkind: ProviderErrorSubkind::BadRequest,
                    upstream: None,
                    ..
                }
            ),
            "stream={stream}: {error:?}"
        );
        assert!(
            pulled.load(std::sync::atomic::Ordering::SeqCst) <= 8 * 1024 + 1024,
            "stream={stream}"
        );
    }
}

#[tokio::test]
async fn a_stalled_cohere_failed_body_is_classified_at_its_read_deadline() {
    for stream in [false, true] {
        let pulled = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let fixture = engine(failed_body(503, 1, true, pulled));
        let error = failure(&fixture.engine, stream).await;
        assert!(
            matches!(
                &error,
                RouterError::Provider {
                    subkind: ProviderErrorSubkind::ServiceUnavailable,
                    ..
                }
            ),
            "stream={stream}: {error:?}"
        );
    }
}
