#![cfg(feature = "provider-http")]

use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use tokedex_core::{
    canonical_execution::{
        CanonicalClient, CanonicalDecoder, CanonicalModelDecoder, CanonicalRequestContext,
        ModelResponseStream, ResponseCallOptions, StreamFailureClassifier, count_input_tokens,
        respond, stream_response,
    },
    capabilities::CapabilitySet,
    documents::DocumentFetchOptions,
    errors::{ConfigurationErrorSubkind, ProviderErrorSubkind, RouterError},
    ir::{
        CanonicalResponseRequest, Fidelity, FidelityDecision, FidelityPolicy,
        ModelInvocationResult, ModelStreamEvent,
    },
    provider::{Provider, RequestContext},
    retry::RetryPolicy,
    router::{Route, RouterConfig, TokedexRouter, create_router},
    transport::{HttpMethod, HttpRequest, HttpResponse, HttpTransport},
    types::{ChatRequest, ChatResponse},
};

fn request(tools: Vec<Value>) -> CanonicalResponseRequest {
    CanonicalResponseRequest::from_value(
        json!({"model":"public-fixture","input":"hello","tools":tools}),
    )
    .unwrap()
}
fn response(id: &str, status: &str) -> Value {
    json!({"id":id,"object":"response","provider":"fixture","model":"native-fixture",
        "createdAt":1,"status":status,"output":[]})
}
fn event(payload: Value) -> Value {
    json!({"responseIndex":0,"inputIndex":0,"candidateIndex":0,"event":payload})
}
fn successful_events() -> Vec<Value> {
    vec![
        event(
            json!({"type":"response.created","responseId":"served","sequenceNumber":0,
            "response":response("served","in_progress")}),
        ),
        event(
            json!({"type":"response.completed","responseId":"served","sequenceNumber":1,
            "response":response("served","completed")}),
        ),
    ]
}
fn failed_events() -> Vec<Value> {
    vec![
        event(
            json!({"type":"response.created","responseId":"failed","sequenceNumber":0,
            "response":response("failed","in_progress")}),
        ),
        event(
            json!({"type":"error","responseId":"failed","sequenceNumber":1,
            "error":{"code":"temporarily_overloaded","message":"fixture upstream unavailable"}}),
        ),
    ]
}

struct FixtureProvider {
    name: &'static str,
    client: Option<CanonicalClient>,
    calls: Arc<AtomicUsize>,
    events: Vec<Value>,
    capabilities: CapabilitySet,
}
impl FixtureProvider {
    fn new(name: &'static str, events: Vec<Value>) -> Self {
        Self {
            name,
            client: None,
            calls: Arc::new(AtomicUsize::new(0)),
            events,
            capabilities: CapabilitySet::new(),
        }
    }
}
#[async_trait]
impl Provider for FixtureProvider {
    fn name(&self) -> &str {
        self.name
    }
    fn capabilities(&self) -> &CapabilitySet {
        &self.capabilities
    }
    fn canonical_client(&self) -> Option<&CanonicalClient> {
        self.client.as_ref()
    }
    fn provider_profile(&self, _: &CanonicalResponseRequest) -> Result<Value, RouterError> {
        Ok(
            json!({"id":"fixture:required-function-schema","capabilities":{"function_tools":"native"},
            "functionInputSchema":{"presence":"required","nullability":"non_null","topLevel":"object"}}),
        )
    }
    async fn chat(&self, _: ChatRequest, _: RequestContext) -> Result<ChatResponse, RouterError> {
        unreachable!("these tests exercise the canonical public call surface")
    }
    async fn invoke(
        &self,
        _: CanonicalResponseRequest,
        _: CanonicalRequestContext,
    ) -> Result<ModelInvocationResult, RouterError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(
            serde_json::from_value(json!({"responses":[response("served","completed")],
            "coordinates":[{"responseIndex":0,"inputIndex":0,"candidateIndex":0}]}))
            .unwrap(),
        )
    }
    fn stream_events(
        &self,
        _: CanonicalResponseRequest,
        _: CanonicalRequestContext,
    ) -> ModelResponseStream {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(futures::stream::iter(
            self.events
                .iter()
                .cloned()
                .map(|value| {
                    // Malformed provider wire data fails at typed decoding, before
                    // the runner can observe an impossible canonical event value.
                    serde_json::from_value::<ModelStreamEvent>(value).map_err(|source| {
                        RouterError::Configuration {
                            subkind: ConfigurationErrorSubkind::ProviderAuthorBug,
                            message: "fixture provider returned malformed canonical data".into(),
                            source: Some(Box::new(source)),
                        }
                    })
                })
                .collect::<Vec<_>>(),
        ))
    }
}
fn router(providers: &[Arc<FixtureProvider>], attempts: u32) -> TokedexRouter {
    create_router(RouterConfig {
        routes: providers
            .iter()
            .map(|provider| Route {
                deployment_id: None,
                provider: provider.clone(),
                model: "native-fixture".into(),
                tags: None,
            })
            .collect(),
        retries: Some(RetryPolicy {
            max_attempts: attempts,
            initial_backoff_ms: 0,
            max_backoff_ms: 0,
            ..RetryPolicy::DEFAULT
        }),
        ..Default::default()
    })
    .unwrap()
}

#[tokio::test]
async fn hosted_and_custom_tools_do_not_inherit_function_parameter_requirements() {
    for tool in [
        json!({"type":"mcp","serverLabel":"fixture","serverUrl":"https://mcp.example.test"}),
        json!({"type":"web_search"}),
        json!({"type":"custom","name":"freeform"}),
    ] {
        let provider = Arc::new(FixtureProvider::new("fixture", vec![]));
        let result = respond(
            &router(std::slice::from_ref(&provider), 1),
            request(vec![tool.clone()]),
            ResponseCallOptions::default(),
        )
        .await;
        assert!(
            result.is_ok(),
            "non-function tool must not require parameters: {tool}: {result:?}"
        );
        assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
    }
}

#[tokio::test]
async fn missing_function_parameters_still_refuse_before_dispatch() {
    let provider = Arc::new(FixtureProvider::new("fixture", vec![]));
    let router = router(std::slice::from_ref(&provider), 1);
    let error = respond(
        &router,
        request(vec![json!({"type":"function","name":"lookup"})]),
        ResponseCallOptions::default(),
    )
    .await
    .unwrap_err();
    let RouterError::FidelityError(error) = error else {
        panic!("expected request-phase fidelity failure")
    };
    assert!(
        error.issues.iter().any(
            |issue| issue.code.as_deref() == Some("provider.tool_schema.input_schema_required")
        )
    );
    assert_eq!(provider.calls.load(Ordering::SeqCst), 0);
    respond(
        &router,
        request(vec![
            json!({"type":"function","name":"lookup","parameters":{"type":"object"}}),
        ]),
        ResponseCallOptions::default(),
    )
    .await
    .unwrap();
    assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
}

struct CountTransport(Arc<Mutex<Vec<HttpRequest>>>);
#[async_trait]
impl HttpTransport for CountTransport {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.0.lock().unwrap().push(request.clone());
        if request.method == HttpMethod::Get {
            Ok(HttpResponse::bytes(200, "%PDF-1.4\nfixture document"))
        } else {
            Ok(HttpResponse::bytes(200, r#"{"input_tokens":41}"#))
        }
    }
}
struct UnusedDecoder;
impl CanonicalDecoder for UnusedDecoder {
    fn push(&mut self, _: &Value) -> Result<Vec<Value>, RouterError> {
        unreachable!()
    }
    fn done(&mut self) {
        unreachable!()
    }
    fn finish(&mut self) -> Result<(Vec<Value>, Value), RouterError> {
        unreachable!()
    }
}

struct ProjectionTransport(Arc<AtomicUsize>);
#[async_trait]
impl HttpTransport for ProjectionTransport {
    async fn send(&self, _: HttpRequest, _: RequestContext) -> Result<HttpResponse, RouterError> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(HttpResponse::bytes(200, "data: {}\n\n"))
    }
}

struct ProjectionDecoder {
    emit_on_finish: bool,
}
impl CanonicalModelDecoder for ProjectionDecoder {
    fn push(&mut self, _: &Value) -> Result<Vec<ModelStreamEvent>, RouterError> {
        Ok(if self.emit_on_finish {
            vec![]
        } else {
            successful_events()
                .into_iter()
                .map(|value| serde_json::from_value(value).unwrap())
                .collect()
        })
    }
    fn done(&mut self) {}
    fn finish(&mut self) -> Result<Vec<ModelStreamEvent>, RouterError> {
        self.emit_on_finish = !self.emit_on_finish;
        self.push(&Value::Null)
    }
}

#[tokio::test]
async fn model_stream_validates_projected_wire_before_typed_deserialization() {
    for emit_on_finish in [false, true] {
        for invalid in [false, true] {
            let calls = Arc::new(AtomicUsize::new(0));
            let client = CanonicalClient {
                provider: "fixture".into(),
                prepare_body: None,
                trusted_base_url: "https://provider.example.test".into(),
                request_authorizer: None,
                api_key: None,
                missing_key_message: None,
                auth_header: None,
                bearer: false,
                headers: Default::default(),
                request_headers: None,
                classify_http_error: |_, _, _, _, _| unreachable!("fixture has no HTTP failures"),
                transport: Arc::new(ProjectionTransport(calls.clone())),
                url: Arc::new(|_, _| "https://provider.example.test/generate".into()),
                encode: Arc::new(|value| Ok(value.clone())),
                decode: Arc::new(|_, _| unreachable!()),
                decoder: Arc::new(|_| Box::new(UnusedDecoder)),
                decode_invocation: None,
                model_decoder: Some(Arc::new(move |_| {
                    Box::new(ProjectionDecoder { emit_on_finish })
                })),
                profile: Arc::new(|_| Ok(json!({"id":"fixture","capabilities":{}}))),
                analyze: None,
                with_defaults: None,
                chat_projection: None,
                project_public: Some(Arc::new(move |value, _| {
                    if invalid {
                        value["event"]["unexpectedProtectedControl"] = json!("must not disappear");
                    } else {
                        value["event"]["extensions"] =
                            json!({"fixture.review":{"retained":[1,"value"]}});
                    }
                    Ok(())
                })),
                count_tokens: None,
                document_fetch: None,
                capture_raw: None,
                capture_raw_event: None,
                capture_secrets: Default::default(),
                stream_usage_option: true,
                redact_decoded: None,
            };
            let fidelity = FidelityDecision {
                policy: FidelityPolicy::Strict,
                provider_profile_id: "fixture".into(),
                fidelity: Fidelity::Native,
                degradations: vec![],
                issues: None,
            };
            let events = client
                .stream_model(request(vec![]), RequestContext::default(), fidelity.clone())
                .collect::<Vec<_>>()
                .await;
            assert_eq!(calls.load(Ordering::SeqCst), 1);
            if invalid {
                assert_eq!(
                    events.len(),
                    1,
                    "invalid projection must emit no public event"
                );
                assert!(
                    matches!(
                        &events[0],
                        Err(RouterError::Provider {
                            invalid_response: true,
                            ..
                        })
                    ),
                    "emit_on_finish={emit_on_finish}: {events:?}"
                );
            } else {
                let actual = events
                    .into_iter()
                    .map(|event| serde_json::to_value(event.unwrap()).unwrap())
                    .collect::<Vec<_>>();
                let mut expected = successful_events();
                for event in &mut expected {
                    event["event"]["response"]["createdAt"] = json!(1.0);
                    event["event"]["extensions"] =
                        json!({"fixture.review":{"retained":[1,"value"]}});
                }
                expected[0]["fidelity"] = serde_json::to_value(fidelity).unwrap();
                assert_eq!(actual, expected, "emit_on_finish={emit_on_finish}");
            }
        }
    }
}

#[tokio::test]
async fn native_token_counting_encodes_the_prepared_inline_document() {
    let calls = Arc::new(Mutex::new(vec![]));
    let mut provider = FixtureProvider::new("fixture", vec![]);
    provider.client = Some(CanonicalClient {
        provider: "fixture".into(),
        prepare_body: None,
        trusted_base_url: "https://provider.example.test".into(),
        request_authorizer: None,
        api_key: None,
        missing_key_message: None,
        auth_header: None,
        bearer: false,
        headers: Default::default(),
        request_headers: None,
        classify_http_error: |_, _, _, _, _| unreachable!("fixture has no HTTP failures"),
        transport: Arc::new(CountTransport(calls.clone())),
        url: Arc::new(|_, _| "https://provider.example.test/generate".into()),
        encode: Arc::new(|value| Ok(value.clone())),
        decode: Arc::new(|_, _| unreachable!()),
        decoder: Arc::new(|_| Box::new(UnusedDecoder)),
        decode_invocation: None,
        model_decoder: None,
        profile: Arc::new(|_| Ok(json!({"id":"fixture","capabilities":{}}))),
        analyze: None,
        with_defaults: None,
        chat_projection: None,
        project_public: None,
        count_tokens: Some((
            Arc::new(|_, _| "https://provider.example.test/count".into()),
            Arc::new(|value| Ok(json!({"countInput":value["input"]}))),
            Arc::new(|value| Ok(value["input_tokens"].as_u64().unwrap())),
        )),
        document_fetch: Some(DocumentFetchOptions::default()),
        capture_raw: None,
        capture_raw_event: None,
        capture_secrets: Default::default(),
        stream_usage_option: true,
        redact_decoded: None,
    });
    let request=CanonicalResponseRequest::from_value(json!({"model":"public-fixture","input":[
        {"type":"message","role":"user","content":[{"type":"input_file","filename":"fixture.pdf",
            "source":{"type":"url","url":"https://documents.example.test/fixture.pdf","mediaType":"application/pdf"}}]}]})).unwrap();
    let original = serde_json::to_value(&request).unwrap();
    let result = count_input_tokens(
        &router(&[Arc::new(provider)], 1),
        request.clone(),
        ResponseCallOptions::default(),
    )
    .await
    .unwrap();
    assert_eq!(result.input_tokens, 41);
    assert!(!result.estimated);
    let calls = calls.lock().unwrap();
    assert_eq!(calls.len(), 2, "one document fetch and one count dispatch");
    assert_eq!(calls[0].method, HttpMethod::Get);
    assert_eq!(calls[1].url, "https://provider.example.test/count");
    assert!(
        calls[1].body.get("stream").is_none(),
        "count endpoint must receive only count-encoder fields"
    );
    let source = &calls[1].body["countInput"][0]["content"][0]["source"];
    assert_eq!(
        source["type"], "base64",
        "count encoder must see prepared canonical document"
    );
    assert!(source.get("url").is_none());
    assert_eq!(source["data"], "JVBERi0xLjQKZml4dHVyZSBkb2N1bWVudA==");
    assert_eq!(
        serde_json::to_value(request).unwrap(),
        original,
        "caller request is immutable"
    );
}

fn assert_provider_error(error: &RouterError) {
    let RouterError::Provider {
        subkind,
        provider,
        model,
        message,
        provider_code,
        invalid_response,
        ..
    } = error
    else {
        panic!("expected typed upstream failure, received {error:?}")
    };
    assert_eq!(*subkind, ProviderErrorSubkind::ServerError);
    assert_eq!(provider, "failing");
    assert_eq!(model, "native-fixture");
    assert_eq!(message, "fixture upstream unavailable");
    assert_eq!(provider_code.as_deref(), Some("temporarily_overloaded"));
    assert!(!invalid_response);
}

#[tokio::test]
async fn committed_in_band_error_retains_provider_identity_code_and_observation() {
    let first = Arc::new(FixtureProvider::new("failing", failed_events()));
    let second = Arc::new(FixtureProvider::new("fallback", successful_events()));
    let observations = Arc::new(Mutex::new(vec![]));
    let captured = observations.clone();
    let options = ResponseCallOptions {
        observers: vec![Arc::new(move |event| {
            captured.lock().unwrap().push(event.clone())
        })],
        ..Default::default()
    };
    let values = stream_response(
        &router(&[first.clone(), second.clone()], 2),
        request(vec![]),
        options,
    )
    .collect::<Vec<_>>()
    .await;
    assert_eq!(
        values.len(),
        3,
        "created, in-band error, then typed failure"
    );
    let error = values.last().unwrap().as_ref().unwrap_err();
    assert_provider_error(error);
    assert_eq!(first.calls.load(Ordering::SeqCst), 1);
    assert_eq!(second.calls.load(Ordering::SeqCst), 0);
    let observations = observations.lock().unwrap();
    let terminal = observations
        .iter()
        .find(|event| event["stage"] == "error")
        .unwrap();
    assert_eq!(terminal["error"]["kind"], "Provider");
    assert_eq!(terminal["error"]["providerCode"], "temporarily_overloaded");
}

#[tokio::test]
async fn an_error_event_before_anything_is_committed_is_the_providers_classified_error() {
    let only_error = || {
        vec![event(
            json!({"type":"error","responseId":"failed","sequenceNumber":0,
            "error":{"code":"rate_limit_error","message":"provider response failed"}}),
        )]
    };
    let classify: StreamFailureClassifier = Arc::new(|error| {
        (error.code == "rate_limit_error")
            .then(|| (ProviderErrorSubkind::RateLimit, 429, error.code.clone()))
    });
    let options = || ResponseCallOptions {
        classify_stream_failure: Some(classify.clone()),
        ..Default::default()
    };
    let second = Arc::new(FixtureProvider::new("fallback", successful_events()));
    let values = stream_response(
        &router(
            &[
                Arc::new(FixtureProvider::new("failing", only_error())),
                second.clone(),
            ],
            1,
        ),
        request(vec![]),
        options(),
    )
    .collect::<Vec<_>>()
    .await;
    assert!(
        values.iter().all(Result::is_ok),
        "the next route serves: {values:?}"
    );
    assert_eq!(second.calls.load(Ordering::SeqCst), 1);
    let values = stream_response(
        &router(
            &[Arc::new(FixtureProvider::new("failing", only_error()))],
            1,
        ),
        request(vec![]),
        options(),
    )
    .collect::<Vec<_>>()
    .await;
    match values.into_iter().find_map(Result::err) {
        Some(RouterError::Provider {
            subkind,
            status_code,
            provider_type,
            provider,
            ..
        }) => assert_eq!(
            (
                subkind,
                status_code,
                provider_type.as_deref(),
                provider.as_str()
            ),
            (
                ProviderErrorSubkind::RateLimit,
                Some(429),
                Some("rate_limit_error"),
                "failing"
            )
        ),
        other => panic!("a lone route's failure is the provider's error: {other:?}"),
    }
}

#[tokio::test]
async fn uncommitted_in_band_error_retries_then_fails_over_without_leaking_frames() {
    let first = Arc::new(FixtureProvider::new("failing", failed_events()));
    let second = Arc::new(FixtureProvider::new("fallback", successful_events()));
    let observations = Arc::new(Mutex::new(vec![]));
    let captured = observations.clone();
    let options = ResponseCallOptions {
        commits_public_output: Some(Arc::new(|_, _| false)),
        observers: vec![Arc::new(move |event| {
            captured.lock().unwrap().push(event.clone())
        })],
        ..Default::default()
    };
    let values = stream_response(
        &router(&[first.clone(), second.clone()], 2),
        request(vec![]),
        options,
    )
    .collect::<Vec<_>>()
    .await;
    assert!(
        values.iter().all(Result::is_ok),
        "uncommitted transient failures must not become author bugs: {values:?}"
    );
    assert_eq!(
        values.len(),
        2,
        "only successful route frames are published"
    );
    assert!(values.iter().all(
        |value| serde_json::to_value(value.as_ref().unwrap()).unwrap()["event"]["responseId"]
            == "served"
    ));
    assert_eq!(
        first.calls.load(Ordering::SeqCst),
        2,
        "one bounded retry before failover"
    );
    assert_eq!(second.calls.load(Ordering::SeqCst), 1);
    let observations = observations.lock().unwrap();
    assert_eq!(
        observations
            .iter()
            .filter(|event| event["stage"] == "retry-attempt")
            .count(),
        1
    );
    let failures = observations
        .iter()
        .filter(|event| event["stage"] == "error")
        .collect::<Vec<_>>();
    assert_eq!(failures.len(), 2);
    assert!(
        failures
            .iter()
            .all(|event| event["error"]["providerCode"] == "temporarily_overloaded")
    );
}

#[tokio::test]
async fn malformed_error_event_remains_terminal_without_retry_or_failover() {
    let mut events = failed_events();
    events[1]["event"]["error"]["code"] = json!(123);
    let first = Arc::new(FixtureProvider::new("failing", events));
    let second = Arc::new(FixtureProvider::new("fallback", successful_events()));
    let options = ResponseCallOptions {
        commits_public_output: Some(Arc::new(|_, _| false)),
        ..Default::default()
    };
    let values = stream_response(
        &router(&[first.clone(), second.clone()], 2),
        request(vec![]),
        options,
    )
    .collect::<Vec<_>>()
    .await;
    assert_eq!(values.len(), 1);
    assert!(matches!(
        values[0],
        Err(RouterError::Configuration {
            subkind: ConfigurationErrorSubkind::ProviderAuthorBug,
            ..
        })
    ));
    assert_eq!(first.calls.load(Ordering::SeqCst), 1);
    assert_eq!(second.calls.load(Ordering::SeqCst), 0);
}
