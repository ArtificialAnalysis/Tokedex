//! Exercise the public caller-routed lane through the same transport as native clients.
use async_trait::async_trait;
use serde_json::json;
use std::{
    collections::VecDeque,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};
use tokedex_core::canonical_execution::ResponseCallOptions;
use tokedex_core::canonical_execution::respond;
use tokedex_core::errors::ConfigurationErrorSubkind;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::RequestContext;
use tokedex_core::retry::RetryPolicy;
use tokedex_core::router::Route;
use tokedex_core::router::RouterConfig;
use tokedex_core::router::create_router;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_openai::OpenAiApi;
use tokedex_openai::OpenAiOptions;

struct Recorded {
    statuses: Mutex<VecDeque<u16>>,
    bodies: Mutex<Vec<serde_json::Value>>,
}

struct XaiReasoningTransport(Mutex<Vec<serde_json::Value>>);
#[async_trait]
impl HttpTransport for XaiReasoningTransport {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.0.lock().unwrap().push(request.body);
        Ok(HttpResponse::bytes(200,serde_json::to_vec(&json!({"id":"native","model":"invented","status":"completed","output":[{"type":"reasoning","id":"reasoning","encrypted_content":"opaque-state","summary":[]},{"type":"function_call","id":"function_native","call_id":"call_native","name":"lookup","arguments":"{}"}],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}})).unwrap()))
    }
}

#[tokio::test]
async fn public_xai_reasoning_tool_turn_retains_custody_and_refuses_foreign_provider() {
    let transport = Arc::new(XaiReasoningTransport(Mutex::new(vec![])));
    let provider = tokedex_openai_compatible::xai(tokedex_openai_compatible::XaiOptions {
        api: tokedex_openai_compatible::XaiApi::Responses,
        api_key: Some(tokedex_openai_compatible::ApiKey::Static(
            "obvious-fixture-key".into(),
        )),
        transport: Some(transport.clone()),
        ..Default::default()
    })
    .unwrap();
    let router = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider: Arc::new(provider),
            model: "invented".into(),
            tags: None,
        }],
        ..Default::default()
    })
    .unwrap();
    let first = respond(
        &router,
        CanonicalResponseRequest::from_value(
            json!({"model":"public","input":"hello","include":["reasoning.encrypted_content"]}),
        )
        .unwrap(),
        ResponseCallOptions::default(),
    )
    .await
    .unwrap();
    let mut input = serde_json::to_value(&first.responses[0].output).unwrap();
    assert_eq!(input[0]["id"], "rs_xai_reasoning");
    input
        .as_array_mut()
        .unwrap()
        .push(json!({"type":"function_call_output","callId":"call_native","output":"result"}));
    respond(
        &router,
        CanonicalResponseRequest::from_value(
            json!({"model":"public","input":input,"include":["reasoning.encrypted_content"]}),
        )
        .unwrap(),
        ResponseCallOptions::default(),
    )
    .await
    .unwrap();
    let bodies = transport.0.lock().unwrap().clone();
    assert_eq!(bodies[1]["input"][0]["id"], "reasoning");
    assert_eq!(bodies[1]["input"][0]["encrypted_content"], "opaque-state");
    let mut options = OpenAiOptions::new("obvious-fixture-key");
    options.api = OpenAiApi::Responses;
    options.transport = Some(transport.clone());
    let other = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider: Arc::new(tokedex_openai::openai(options).unwrap()),
            model: "invented".into(),
            tags: None,
        }],
        ..Default::default()
    })
    .unwrap();
    assert!(
        respond(
            &other,
            CanonicalResponseRequest::from_value(
                json!({"model":"public","input":input,"include":["reasoning.encrypted_content"]})
            )
            .unwrap(),
            ResponseCallOptions::default()
        )
        .await
        .is_err()
    );
    assert_eq!(transport.0.lock().unwrap().len(), 2);
}
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.bodies.lock().unwrap().push(request.body);
        let status = self
            .statuses
            .lock()
            .unwrap()
            .pop_front()
            .expect("bounded request inventory");
        let body = if status == 200 {
            json!({"id":"upstream-response","model":"fixture-model","status":"completed","output":[{"type":"message","id":"provider-message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"ok","annotations":[]}]}],"usage":{"input_tokens":2,"output_tokens":1,"total_tokens":3}})
        } else {
            json!({"error":{"type":"server_error"}})
        };
        Ok(HttpResponse::bytes(
            status,
            serde_json::to_vec(&body).unwrap(),
        ))
    }
}
fn router(recorded: Arc<Recorded>) -> tokedex_core::router::TokedexRouter {
    let mut options = OpenAiOptions::new("fixture-key");
    options.api = OpenAiApi::Responses;
    options.transport = Some(recorded);
    let provider = tokedex_openai::openai(options).unwrap();
    create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider: Arc::new(provider),
            model: "fixture-model".into(),
            tags: None,
        }],
        retries: Some(RetryPolicy {
            max_attempts: 2,
            initial_backoff_ms: 0,
            ..RetryPolicy::default()
        }),
        ..RouterConfig::default()
    })
    .unwrap()
}
#[tokio::test]
async fn caller_routed_responses_retry_with_native_wire_and_preparation() {
    let recorded = Arc::new(Recorded {
        statuses: Mutex::new(VecDeque::from([503, 200])),
        bodies: Mutex::new(vec![]),
    });
    let prepared = Arc::new(AtomicUsize::new(0));
    let counter = prepared.clone();
    let response = respond(
        &router(recorded.clone()),
        CanonicalResponseRequest::from_value(json!({"model":"public-alias","input":[{"type":"message","role":"user","content":"hello"}]})).unwrap(),
        ResponseCallOptions {
            prepare_candidate_request: Some(Arc::new(move |request, route| {
                assert_eq!(request.model, route.model);
                counter.fetch_add(1, Ordering::SeqCst);
                Ok(request)
            })),
            ..ResponseCallOptions::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(response.responses.len(), 1);
    assert_eq!(prepared.load(Ordering::SeqCst), 1);
    let bodies = recorded.bodies.lock().unwrap();
    assert_eq!(bodies.len(), 2);
    assert_eq!(bodies[0], bodies[1]);
    assert_eq!(bodies[0]["input"][0]["content"], json!("hello"));
}
#[tokio::test]
async fn fidelity_veto_precedes_invocation_and_is_never_retried() {
    let recorded = Arc::new(Recorded {
        statuses: Mutex::new(VecDeque::new()),
        bodies: Mutex::new(vec![]),
    });
    let result = respond(
        &router(recorded.clone()),
        CanonicalResponseRequest::new("public-alias", "hello"),
        ResponseCallOptions {
            admit_fidelity: Some(Arc::new(|decision| {
                Box::pin(async move {
                    assert_eq!(
                        decision.policy,
                        tokedex_core::ir::FidelityPolicy::BestEffort
                    );
                    Err(RouterError::Configuration {
                        subkind: ConfigurationErrorSubkind::UnsupportedRequest,
                        message: "caller veto".into(),
                        source: None,
                    })
                })
            })),
            ..ResponseCallOptions::default()
        },
    )
    .await;
    assert!(matches!(result,Err(RouterError::Configuration{message,..})if message=="caller veto"));
    assert!(recorded.bodies.lock().unwrap().is_empty());
}

struct StreamFixture;
#[async_trait]
impl HttpTransport for StreamFixture {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        assert_eq!(request.body["stream"], true);
        let created = json!({"type":"response.created","response":{"id":"native-stream","model":"fixture-model","status":"in_progress","output":[]}});
        let completed = json!({"type":"response.completed","response":{"id":"native-stream","model":"fixture-model","status":"completed","output":[],"usage":{"input_tokens":1,"output_tokens":0,"total_tokens":1}}});
        Ok(HttpResponse::bytes(
            200,
            format!("data: {created}\n\ndata: {completed}\n\ndata: [DONE]\n\n"),
        ))
    }
}
#[tokio::test]
async fn low_level_stream_has_coordinates_fidelity_and_candidate_terminal() {
    use futures::StreamExt;
    let mut options = OpenAiOptions::new("fixture-key");
    options.api = OpenAiApi::Responses;
    options.transport = Some(Arc::new(StreamFixture));
    let provider = tokedex_openai::openai(options).unwrap();
    let router = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider: Arc::new(provider),
            model: "fixture-model".into(),
            tags: None,
        }],
        ..Default::default()
    })
    .unwrap();
    let mut events = tokedex_core::canonical_execution::stream_response(
        &router,
        CanonicalResponseRequest::new("alias", "hello"),
        ResponseCallOptions::default(),
    );
    let mut values = Vec::new();
    while let Some(event) = events.next().await {
        let value = serde_json::to_value(event.unwrap()).unwrap();
        tokedex_core::ir::validate_canonical_value("ModelStreamEventSchema", &value).unwrap();
        values.push(value);
    }
    assert_eq!(values[0]["responseIndex"], 0);
    assert_eq!(values[0]["fidelity"]["policy"], "best_effort");
    assert_eq!(
        values
            .iter()
            .filter(|value| value["event"]["type"] == "response.completed")
            .count(),
        1
    );
}

#[tokio::test]
async fn public_token_count_estimates_without_dispatch_for_a_provider_without_a_counter() {
    let recorded = Arc::new(Recorded {
        statuses: Mutex::new(VecDeque::new()),
        bodies: Mutex::new(vec![]),
    });
    let router = router(recorded.clone());
    let request = CanonicalResponseRequest::new("alias", "four");
    let count = tokedex_core::canonical_execution::count_input_tokens(
        &router,
        request.clone(),
        tokedex_core::canonical_execution::InputTokenCountOptions::default(),
    )
    .await
    .unwrap();
    assert!(count.estimated);
    assert_eq!(
        count.input_tokens,
        tokedex_core::canonical_execution::estimate_canonical_input_tokens(&request)
    );
    assert_eq!(count.route.model, "fixture-model");
    assert!(recorded.bodies.lock().unwrap().is_empty());
    let target = tokedex_core::canonical_execution::response_continuation_target(&count.route);
    assert_eq!(target["provider"], "openai");
    assert_eq!(target["model"], "fixture-model");
}
struct CountFixture;
#[async_trait]
impl HttpTransport for CountFixture {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        assert!(request.url.ends_with("/models/fixture-model:countTokens"));
        assert_eq!(
            request.body["generateContentRequest"]["model"],
            "models/fixture-model"
        );
        assert_eq!(
            request.body["generateContentRequest"]["contents"][0]["parts"][0]["text"],
            "hello"
        );
        Ok(HttpResponse::bytes(200, r#"{"totalTokens":7}"#))
    }
}
#[tokio::test]
async fn native_counter_sizes_the_actual_encoded_request() {
    let mut options = tokedex_google::GoogleOptions::new("fixture-key");
    options.transport = Some(Arc::new(CountFixture));
    let provider = tokedex_google::google(options).unwrap();
    let router = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider: Arc::new(provider),
            model: "fixture-model".into(),
            tags: None,
        }],
        ..Default::default()
    })
    .unwrap();
    let count = tokedex_core::canonical_execution::count_input_tokens(
        &router,
        CanonicalResponseRequest::new("alias", "hello"),
        tokedex_core::canonical_execution::InputTokenCountOptions::default(),
    )
    .await
    .unwrap();
    assert!(!count.estimated);
    assert_eq!(count.input_tokens, 7);
}

#[tokio::test]
async fn sensitive_tool_credentials_require_issued_capabilities_at_provider_egress() {
    let recorded = Arc::new(Recorded {
        statuses: Mutex::new(VecDeque::from([200])),
        bodies: Mutex::new(vec![]),
    });
    let secrets = Arc::new(tokedex_core::ir::InvocationSecretRegistry::new());
    let reference = secrets.store("fixture-transient-mcp-credential");
    let request = CanonicalResponseRequest::from_value(json!({"model":"public-alias","input":"hello","tools":[{"type":"mcp","serverLabel":"fixture","serverUrl":"https://mcp.fixture.invalid","authorization":reference}]})).unwrap();
    let denied = respond(
        &router(recorded.clone()),
        request.clone(),
        ResponseCallOptions {
            secrets: Some(secrets.clone()),
            ..Default::default()
        },
    )
    .await;
    assert!(denied.is_err());
    assert!(recorded.bodies.lock().unwrap().is_empty());
    let result = respond(
        &router(recorded.clone()),
        request,
        ResponseCallOptions {
            secrets: Some(secrets.clone()),
            sensitive_references: vec![reference],
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(
        recorded.bodies.lock().unwrap()[0]["tools"][0]["authorization"],
        "fixture-transient-mcp-credential"
    );
    assert!(
        !serde_json::to_string(&result)
            .unwrap()
            .contains("fixture-transient-mcp-credential")
    );
    secrets.dispose();
}

#[tokio::test]
async fn canonical_factory_defaults_obey_request_precedence_and_candidate_bounds() {
    let recorded = Arc::new(Recorded {
        statuses: Mutex::new(VecDeque::from([200])),
        bodies: Mutex::new(vec![]),
    });
    let mut options = OpenAiOptions::new("fixture-key");
    options.api = OpenAiApi::Responses;
    options.transport = Some(recorded.clone());
    options.default_args = Some(
        json!({"temperature":0.1,"max_output_tokens":64,"safety_identifier":"factory"})
            .as_object()
            .unwrap()
            .clone(),
    );
    let provider = tokedex_openai::openai(options.clone()).unwrap();
    use tokedex_core::provider::Provider;
    provider.invoke(CanonicalResponseRequest::from_value(json!({"model":"fixture-model","input":"hello","temperature":0.2,"providerOptions":{"openai":{"safetyIdentifier":"caller"}}})).unwrap(), Default::default()).await.unwrap();
    let body = recorded.bodies.lock().unwrap()[0].clone();
    assert_eq!(body["temperature"], 0.2);
    assert_eq!(body["max_output_tokens"], 64);
    assert_eq!(body["safety_identifier"], "caller");
    options.default_args = Some(
        json!({"temperature":"invalid"})
            .as_object()
            .unwrap()
            .clone(),
    );
    let invalid = tokedex_openai::openai(options.clone()).unwrap();
    let request = CanonicalResponseRequest::new("fixture-model", "hello");
    assert!(invalid.analyze_request(&request).is_err());
    assert!(invalid.invoke(request, Default::default()).await.is_err());
    assert_eq!(recorded.bodies.lock().unwrap().len(), 1);
    options.default_args = Some(json!({"n":2}).as_object().unwrap().clone());
    let provider = tokedex_openai::openai(options).unwrap();
    assert!(
        provider
            .invoke(
                CanonicalResponseRequest::new("fixture-model", "hello"),
                Default::default()
            )
            .await
            .is_err()
    );
    assert_eq!(recorded.bodies.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn raw_provider_capture_redacts_the_dispatched_key_and_transient_tool_secret() {
    struct Echo;
    #[async_trait]
    impl HttpTransport for Echo {
        async fn send(
            &self,
            request: HttpRequest,
            _: RequestContext,
        ) -> Result<HttpResponse, RouterError> {
            let raw = json!({"id":"native-raw","status":"completed","output":[],"audit":{"authorization":request.headers["authorization"],"tool":request.body["tools"][0]["authorization"]}});
            Ok(HttpResponse::bytes(200, raw.to_string().into_bytes()))
        }
    }
    let mut options = OpenAiOptions::new("fixture-dispatched-api-credential");
    options.api = OpenAiApi::Responses;
    options.transport = Some(Arc::new(Echo));
    let router = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider: Arc::new(tokedex_openai::openai(options).unwrap()),
            model: "fixture-model".into(),
            tags: None,
        }],
        ..Default::default()
    })
    .unwrap();
    let secrets = Arc::new(tokedex_core::ir::InvocationSecretRegistry::new());
    let reference = secrets.store("fixture-transient-tool-credential");
    let captures = Arc::new(Mutex::new(Vec::new()));
    let collected = captures.clone();
    respond(&router,CanonicalResponseRequest::from_value(json!({"model":"public-alias","input":"hello","tools":[{"type":"mcp","serverLabel":"fixture","serverUrl":"https://mcp.fixture.invalid","authorization":reference}]})).unwrap(),ResponseCallOptions{secrets:Some(secrets),sensitive_references:vec![reference],capture_raw:Some(Arc::new(move|raw|collected.lock().unwrap().push(raw.clone()))),..Default::default()}).await.unwrap();
    let captures = captures.lock().unwrap();
    assert_eq!(captures.len(), 1);
    let raw = captures[0].to_string();
    assert!(!raw.contains("fixture-dispatched-api-credential"));
    assert!(!raw.contains("fixture-transient-tool-credential"));
    assert!(raw.contains("native-raw"));
}

#[tokio::test]
async fn responses_factory_refuses_foreign_options_before_dispatch_and_keeps_native_compaction() {
    let transport = Arc::new(Recorded {
        statuses: Mutex::new(VecDeque::from([200])),
        bodies: Mutex::new(vec![]),
    });
    let mut options = OpenAiOptions::new("obvious-fixture-key");
    options.api = OpenAiApi::Responses;
    options.transport = Some(transport.clone());
    let router = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider: Arc::new(tokedex_openai::openai(options).unwrap()),
            model: "invented".into(),
            tags: None,
        }],
        ..Default::default()
    })
    .unwrap();
    for provider_options in [
        json!({"openai":{"prediction":{"type":"content","content":"predicted"}}}),
        json!({"anthropic":{"container":"fixture-container"}}),
        json!({"google":{"cachedContent":"cachedContents/fixture"}}),
        json!({"other":{"openai":{"fixtureOption":true}}}),
    ] {
        let request=CanonicalResponseRequest::from_value(json!({"model":"public","input":"hello","providerOptions":provider_options,"fidelity":"best_effort"})).unwrap();
        assert!(
            respond(&router, request, ResponseCallOptions::default())
                .await
                .is_err()
        );
    }
    assert!(transport.bodies.lock().unwrap().is_empty());
    let edits = json!([{"type":"compaction","callerKey":{"maxOutputTokens":42}}]);
    respond(
        &router,
        CanonicalResponseRequest::from_value(
            json!({"model":"public","input":"hello","contextManagement":edits}),
        )
        .unwrap(),
        ResponseCallOptions::default(),
    )
    .await
    .unwrap();
    assert_eq!(
        transport.bodies.lock().unwrap()[0]["context_management"],
        edits
    );
}
