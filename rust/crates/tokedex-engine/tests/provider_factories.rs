//! Public native factories use the same canonical path with default and injected HTTP.
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_anthropic as anthropic;
use tokedex_anthropic::AnthropicOptions;
use tokedex_core::canonical_execution::ResponseCallOptions;
use tokedex_core::canonical_execution::respond;
use tokedex_core::canonical_execution::stream_response;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::Provider;
use tokedex_core::provider::RequestContext;
use tokedex_core::router::Route;
use tokedex_core::router::RouterConfig;
use tokedex_core::router::create_router;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_core::types::ChatRequest;
use tokedex_core::types::InputModality;
use tokedex_core::types::Message;
use tokedex_core::types::MessageContent;
use tokedex_google as google;
use tokedex_google::GoogleOptions;
use tokedex_openai as openai;
use tokedex_openai::OpenAiApi;
use tokedex_openai::OpenAiOptions;
use tokedex_openai_compatible as openai_compatible;
use tokedex_openai_compatible::OpenAiCompatibleOptions;

use wiremock::{Mock, MockServer, ResponseTemplate, matchers::method};
struct Recorded {
    response: Value,
    requests: Mutex<Vec<HttpRequest>>,
}
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.requests.lock().unwrap().push(request);
        Ok(HttpResponse::bytes(
            200,
            serde_json::to_vec(&self.response).unwrap(),
        ))
    }
}
fn factory(
    family: &str,
    origin: String,
    transport: Option<Arc<dyn HttpTransport>>,
) -> Arc<dyn Provider> {
    match family {
        "openai" => {
            let mut options = OpenAiOptions::new("obvious-fixture-key");
            options.base_url = Some(origin);
            options.transport = transport;
            options.keep_raw = true;
            Arc::new(openai::openai(options).unwrap())
        }
        "compatible" => {
            let mut options = OpenAiCompatibleOptions::new(origin);
            options.transport = transport;
            options.keep_raw = true;
            Arc::new(openai_compatible::openai_compatible(options).unwrap())
        }
        "anthropic" => {
            let mut options = AnthropicOptions::new("obvious-fixture-key");
            options.base_url = Some(origin);
            options.transport = transport;
            options.max_output_tokens = Some(128);
            options.keep_raw = true;
            Arc::new(anthropic::anthropic(options).unwrap())
        }
        "google" => {
            let mut options = GoogleOptions::new("obvious-fixture-key");
            options.base_url = Some(origin);
            options.transport = transport;
            options.keep_raw = true;
            Arc::new(google::google(options).unwrap())
        }
        _ => unreachable!(),
    }
}
fn request() -> ChatRequest {
    ChatRequest::builder()
        .model("invented")
        .messages(vec![Message::User {
            content: MessageContent::Text("hello".into()),
        }])
        .build()
}
#[tokio::test]
async fn default_and_injected_http_share_the_actual_factory_encoder() {
    for family in ["openai", "compatible", "anthropic", "google"] {
        let raw = match family {
            "anthropic" => {
                json!({"id":"native","model":"invented","content":[{"type":"text","text":"ready"}],"stop_reason":"end_turn","usage":{"input_tokens":2,"output_tokens":1}})
            }
            "google" => {
                json!({"responseId":"native","modelVersion":"invented","candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"ready"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":2,"candidatesTokenCount":1,"totalTokenCount":3}})
            }
            _ => {
                json!({"id":"native","model":"invented","choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}})
            }
        };
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(raw.clone()))
            .mount(&server)
            .await;
        let recorded = Arc::new(Recorded {
            response: raw,
            requests: Mutex::new(vec![]),
        });
        let actual = factory(family, server.uri(), None)
            .chat(request(), RequestContext::new())
            .await
            .unwrap();
        let expected = factory(family, server.uri(), Some(recorded.clone()))
            .chat(request(), RequestContext::new())
            .await
            .unwrap();
        assert_eq!(actual.text, "ready", "{family}");
        assert_eq!(actual.fidelity, expected.fidelity);
        assert!(actual.raw.is_some());
        let real = server.received_requests().await.unwrap();
        let mock = recorded.requests.lock().unwrap();
        assert_eq!(real.len(), 1);
        assert_eq!(mock.len(), 1);
        assert_eq!(
            real[0].body_json::<Value>().unwrap(),
            mock[0].body,
            "{family}"
        );
        if family == "openai" {
            assert_eq!(real[0].url.path(), "/v1/chat/completions");
        }
    }
}
#[tokio::test]
async fn native_structured_error_classification_never_discloses_the_dispatched_credential() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(400).set_body_json(
            json!({"error":{"status":"RESOURCE_EXHAUSTED","message":"obvious-fixture-key"}}),
        ))
        .mount(&server)
        .await;
    let error = factory("google", server.uri(), None)
        .chat(request(), RequestContext::new())
        .await
        .unwrap_err();
    assert!(matches!(
        error,
        RouterError::Provider {
            subkind: tokedex_core::errors::ProviderErrorSubkind::RateLimit,
            ..
        }
    ));
    assert!(
        !serde_json::to_string(&error.to_data())
            .unwrap()
            .contains("obvious-fixture-key")
    );
}

#[tokio::test]
async fn standalone_input_authority_is_explicit_and_precedes_credentials() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let resolved = Arc::new(AtomicUsize::new(0));
    let reads = resolved.clone();
    let mut options = OpenAiOptions::new(openai::ApiKey::resolver(move || {
        let reads = reads.clone();
        async move {
            reads.fetch_add(1, Ordering::SeqCst);
            "obvious-fixture-key".into()
        }
    }));
    options.api = OpenAiApi::ChatCompletions;
    let request = CanonicalResponseRequest::from_value(json!({"model":"unreviewed-fixture","input":[{"type":"message","role":"user","content":[{"type":"input_image","source":{"type":"url","url":"https://example.invalid/image.png"}}]}]})).unwrap();
    let provider = openai::openai(options.clone()).unwrap();
    assert!(
        provider
            .invoke(request.clone(), Default::default())
            .await
            .is_err()
    );
    assert_eq!(resolved.load(Ordering::SeqCst), 0);
    options.input_modalities = Some(vec![InputModality::Image]);
    let declared = openai::openai(options).unwrap();
    let report = declared.analyze_request(&request).unwrap();
    assert!(
        !report
            .issues
            .iter()
            .any(|issue| issue.fidelity == tokedex_core::ir::Fidelity::Unsupported)
    );

    let mut generic = OpenAiCompatibleOptions::new("https://example.invalid");
    generic.name = Some("xai".into());
    let provider = openai_compatible::openai_compatible(generic).unwrap();
    assert!(
        !provider
            .analyze_request(&request)
            .unwrap()
            .issues
            .iter()
            .any(|issue| issue.fidelity == tokedex_core::ir::Fidelity::Unsupported)
    );
    let mut reviewed = OpenAiCompatibleOptions::new("https://api.x.ai");
    reviewed.reviewed_host = Some("xai".into());
    let provider = openai_compatible::openai_compatible(reviewed.clone()).unwrap();
    assert!(
        provider
            .analyze_request(&request)
            .unwrap()
            .issues
            .iter()
            .any(|issue| issue.code.as_deref() == Some("provider.image_input.unsupported"))
    );
    reviewed.base_url = "https://example.invalid".into();
    assert!(openai_compatible::openai_compatible(reviewed).is_err());
}

struct RetryHook(std::sync::atomic::AtomicUsize);
#[async_trait]
impl tokedex_core::hooks::Hook for RetryHook {
    async fn on_error(
        &self,
        _: &RouterError,
        _: &ChatRequest,
        _: &tokedex_core::hooks::HookCtx,
    ) -> Result<Option<tokedex_core::hooks::OnErrorDecision>, RouterError> {
        self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(Some(tokedex_core::hooks::OnErrorDecision::Retry {
            request: None,
        }))
    }
}
struct InvalidSuccess(std::sync::atomic::AtomicUsize);
#[async_trait]
impl HttpTransport for InvalidSuccess {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(HttpResponse::bytes(
            200,
            if request.body["stream"] == true {
                "data: {invalid JSON}\n\n"
            } else {
                "{invalid JSON}"
            },
        ))
    }
}
#[tokio::test]
async fn malformed_factory_success_is_terminal_before_hook_retry_and_route_fallback() {
    for streaming in [false, true] {
        let transport = Arc::new(InvalidSuccess(std::sync::atomic::AtomicUsize::new(0)));
        let hook = Arc::new(RetryHook(std::sync::atomic::AtomicUsize::new(0)));
        let provider = factory(
            "openai",
            "https://example.invalid".into(),
            Some(transport.clone()),
        );
        let router = create_router(RouterConfig {
            routes: vec![
                Route {
                    deployment_id: None,
                    provider: provider.clone(),
                    model: "first".into(),
                    tags: None,
                },
                Route {
                    deployment_id: None,
                    provider,
                    model: "second".into(),
                    tags: None,
                },
            ],
            hooks: vec![hook.clone()],
            ..Default::default()
        })
        .unwrap();
        let error = if streaming {
            let mut stream = tokedex_core::stream::stream(&router, "hello", Default::default());
            let error = stream.next().await.unwrap().unwrap_err();
            assert!(stream.next().await.is_none());
            error
        } else {
            tokedex_core::chat::chat(&router, "hello", Default::default())
                .await
                .unwrap_err()
        };
        assert!(
            matches!(
                error,
                RouterError::Provider {
                    invalid_response: true,
                    ..
                }
            ),
            "{error:?}"
        );
        assert_eq!(transport.0.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(hook.0.load(std::sync::atomic::Ordering::SeqCst), 0);
    }
}

struct ChatRecorded(Mutex<Vec<Value>>);
#[async_trait]
impl HttpTransport for ChatRecorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let stream = request.body["stream"] == true;
        self.0.lock().unwrap().push(request.body);
        let mut body = json!({"id":"fixture","created":1,"model":"fixture-model"});
        Ok(HttpResponse::bytes(
            200,
            if stream {
                body["choices"] = json!([{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]);
                format!("data: {body}\n\ndata: [DONE]\n\n")
            } else {
                body["choices"] = json!([{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]);
                body.to_string()
            },
        ))
    }
}

// Native defaults join a Mistral body after encoding, so they are held to its
// request schema as the raw options they are: refused before dispatch unless
// the schema names them.
#[tokio::test]
async fn mistral_holds_native_defaults_to_its_request_schema_before_dispatch() {
    for (defaults, allowed) in [
        (json!({"seed":7}), false),
        (json!({"max_completion_tokens":9}), false),
        (json!({"stream_options":{"include_usage":true}}), false),
        (json!({"user":"fixture-user"}), false),
        (json!({"logit_bias":{"1":1}}), false),
        (json!({"fixture_unknown":true}), false),
        (json!({"random_seed":7}), true),
    ] {
        for stream in [false, true] {
            let http = Arc::new(ChatRecorded(Mutex::new(vec![])));
            let mut options = OpenAiCompatibleOptions::new("https://api.mistral.ai");
            options.reviewed_host = Some("mistral".into());
            options.api_key = Some("obvious-fixture-key".into());
            options.default_args = defaults.as_object().cloned();
            options.transport = Some(http.clone());
            let router = create_router(RouterConfig {
                routes: vec![Route {
                    deployment_id: None,
                    provider: Arc::new(openai_compatible::openai_compatible(options).unwrap()),
                    model: "fixture-model".into(),
                    tags: None,
                }],
                ..Default::default()
            })
            .unwrap();
            let request = CanonicalResponseRequest::from_value(
                json!({"model":"fixture-public","input":"hi"}),
            )
            .unwrap();
            let result = if stream {
                let mut events = stream_response(&router, request, ResponseCallOptions::default());
                let mut outcome = Ok(());
                while let Some(event) = events.next().await {
                    if let Err(error) = event {
                        outcome = Err(error);
                        break;
                    }
                }
                outcome
            } else {
                respond(&router, request, ResponseCallOptions::default())
                    .await
                    .map(|_| ())
            };
            let sent = http.0.lock().unwrap();
            let key = defaults.as_object().unwrap().keys().next().unwrap();
            if allowed {
                assert!(result.is_ok(), "{defaults} stream={stream}: {result:?}");
                assert_eq!(sent.len(), 1);
                assert_eq!(sent[0][key], defaults[key]);
                assert!(sent[0].get("seed").is_none() && sent[0].get("stream_options").is_none());
            } else {
                let error = result.unwrap_err().to_string();
                assert!(
                    error.contains(&format!(
                        "$.providerOptions.other.mistral.{key}: request field {key}"
                    )),
                    "{defaults} stream={stream}: {error}"
                );
                assert!(sent.is_empty(), "{defaults} stream={stream}");
            }
        }
    }
    // Flat Chat spreads the defaults and its per-call bag after encoding too, under the
    // client's name or openai's; a refusal names the bag the option came from.
    let mut cases: Vec<(&str, Value, Value, Option<String>)> = Vec::new();
    for key in [
        "seed",
        "max_completion_tokens",
        "stream_options",
        "user",
        "logit_bias",
        "fixture_unknown",
        "random_seed",
    ] {
        let value = match key {
            "stream_options" => json!({"include_usage":true}),
            "user" => json!("fixture-user"),
            "logit_bias" => json!({"1":1}),
            _ => json!(7),
        };
        let refused = (key != "random_seed")
            .then(|| format!("$.providerOptions.other.mistral.{key}: request field {key}"));
        cases.push(("mistral", json!({key: value}), Value::Null, refused));
    }
    for namespace in ["mistral", "openai"] {
        for (key, value) in [
            ("fixture_unknown", json!(true)),
            ("stream_options", json!({"include_usage":true})),
            ("logit_bias", json!({"1":1})),
            ("random_seed", json!(7)),
        ] {
            let refused = (key != "random_seed")
                .then(|| format!("$.providerOptions.other.{namespace}.{key}: request field {key}"));
            cases.push((
                "mistral",
                json!({}),
                json!({namespace: {key: value}}),
                refused,
            ));
        }
    }
    let named = Some("$.providerOptions.other.fixture-name.seed: request field seed".to_owned());
    cases.push(("fixture-name", json!({"seed":7}), Value::Null, named));
    for (name, defaults, bags, refused) in cases {
        for stream in [false, true] {
            let http = Arc::new(ChatRecorded(Mutex::new(vec![])));
            let mut options = OpenAiCompatibleOptions::new("https://api.mistral.ai");
            options.name = Some(name.into());
            options.reviewed_host = Some("mistral".into());
            options.api_key = Some("obvious-fixture-key".into());
            options.default_args = defaults.as_object().cloned();
            options.transport = Some(http.clone());
            let provider = openai_compatible::openai_compatible(options).unwrap();
            let mut request =
                json!({"model":"fixture-model","messages":[{"role":"user","content":"hi"}]});
            if !bags.is_null() {
                request["providerOptions"] = bags.clone();
            }
            let request: tokedex_core::types::ChatRequest =
                serde_json::from_value(request).unwrap();
            let result = if stream {
                let mut events = provider.stream(request, RequestContext::new());
                let mut outcome = Ok(());
                while let Some(event) = events.next().await {
                    if let Err(error) = event {
                        outcome = Err(error);
                        break;
                    }
                }
                outcome
            } else {
                provider
                    .chat(request, RequestContext::new())
                    .await
                    .map(|_| ())
            };
            let sent = http.0.lock().unwrap();
            let label = format!("{defaults} {bags} stream={stream}");
            match refused {
                None => {
                    assert!(result.is_ok(), "{label}: {result:?}");
                    assert_eq!(sent.len(), 1, "{label}");
                    assert_eq!(sent[0]["random_seed"], 7, "{label}");
                    assert!(
                        sent[0].get("seed").is_none() && sent[0].get("stream_options").is_none(),
                        "{label}"
                    );
                }
                Some(ref refused) => {
                    let error = result.unwrap_err().to_string();
                    assert!(error.contains(refused), "{label}: {error}");
                    assert!(sent.is_empty(), "{label}");
                }
            }
        }
    }
    // The canonical path names the client's bag too.
    let http = Arc::new(ChatRecorded(Mutex::new(vec![])));
    let mut options = OpenAiCompatibleOptions::new("https://api.mistral.ai");
    options.name = Some("fixture-name".into());
    options.reviewed_host = Some("mistral".into());
    options.api_key = Some("obvious-fixture-key".into());
    options.default_args = json!({"seed":7}).as_object().cloned();
    options.transport = Some(http.clone());
    let router = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider: Arc::new(openai_compatible::openai_compatible(options).unwrap()),
            model: "fixture-model".into(),
            tags: None,
        }],
        ..Default::default()
    })
    .unwrap();
    let request =
        CanonicalResponseRequest::from_value(json!({"model":"fixture-public","input":"hi"}))
            .unwrap();
    let error = respond(&router, request, ResponseCallOptions::default())
        .await
        .unwrap_err()
        .to_string();
    assert!(
        error.contains("$.providerOptions.other.fixture-name.seed: request field seed"),
        "{error}"
    );
    assert!(http.0.lock().unwrap().is_empty());
}

#[tokio::test]
async fn default_max_tokens_is_refused_only_where_it_does_not_bound_reasoning() {
    use futures::StreamExt;
    let code = "provider.constraint.openai_compatible.max_tokens_does_not_bound_reasoning";
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let hosts = catalogue.facts()["openAiCompatibleHosts"]
        .as_array()
        .unwrap();
    let ruled: Vec<&Value> = hosts
        .iter()
        .filter(|host| host["maxTokensDoesNotBoundReasoning"] == true)
        .collect();
    assert!(!ruled.is_empty());
    let plain = hosts
        .iter()
        .find(|host| host.get("maxTokensDoesNotBoundReasoning").is_none())
        .unwrap();
    let provider_for = |host: &Value, defaults: Value| {
        let transport = Arc::new(Recorded {
            response: json!({"choices":[{"message":{"content":"ready"},"finish_reason":"stop"}]}),
            requests: Mutex::new(Vec::new()),
        });
        let mut options = OpenAiCompatibleOptions::new(host["origin"].as_str().unwrap());
        options.reviewed_host = Some(host["providerId"].as_str().unwrap().into());
        options.transport = Some(transport.clone());
        options.default_args = Some(serde_json::from_value(defaults).unwrap());
        (
            openai_compatible::openai_compatible(options).unwrap(),
            transport,
        )
    };
    let canonical = |cap: Option<u64>| {
        let mut value = json!({"model":"fixture-upstream", "input":"hi"});
        if let Some(cap) = cap {
            value["maxOutputTokens"] = json!(cap);
        }
        tokedex_core::ir::CanonicalResponseRequest::from_value(value).unwrap()
    };
    let chat_request = |cap: Option<u64>| -> ChatRequest {
        let mut value =
            json!({"model":"fixture-upstream", "messages":[{"role":"user","content":"hi"}]});
        if let Some(cap) = cap {
            value["max_output_tokens"] = json!(cap);
        }
        serde_json::from_value(value).unwrap()
    };
    for host in ruled {
        let provider_id = host["providerId"].as_str().unwrap();
        let path = format!("$.providerOptions.other.{provider_id}.max_tokens");
        let refused = |error: &RouterError, lane: &str| {
            let shown = format!("{error:?}");
            assert!(
                shown.contains(code) && shown.contains(&path),
                "{provider_id} {lane}: {shown}"
            );
        };
        let (provider, transport) = provider_for(host, json!({"max_tokens":16}));
        for cap in [None, Some(32)] {
            let Err(RouterError::FidelityError(error)) =
                provider.invoke(canonical(cap), Default::default()).await
            else {
                panic!("{provider_id} cap={cap:?}: expected a refusal");
            };
            assert_eq!(
                (
                    error.issues[0].code.as_deref(),
                    error.issues[0].path.as_str()
                ),
                (Some(code), path.as_str())
            );
            let mut stream_request = canonical(cap);
            stream_request.stream = tokedex_core::ir::Presence::Value(true);
            let first = provider
                .stream_events(stream_request, Default::default())
                .next()
                .await
                .unwrap();
            refused(&first.err().unwrap(), "stream_events");
            refused(
                &provider
                    .chat(chat_request(cap.map(|cap| cap * 2)), Default::default())
                    .await
                    .unwrap_err(),
                "chat",
            );
            let first = provider
                .stream(chat_request(cap.map(|cap| cap * 2)), Default::default())
                .next()
                .await
                .unwrap();
            refused(&first.err().unwrap(), "chat stream");
        }
        assert!(transport.requests.lock().unwrap().is_empty());
        let (provider, transport) = provider_for(host, json!({"fixture_option":1}));
        provider
            .invoke(canonical(Some(16)), Default::default())
            .await
            .unwrap();
        let body = transport.requests.lock().unwrap()[0].body.clone();
        assert_eq!(
            (&body["fixture_option"], &body["max_completion_tokens"]),
            (&json!(1), &json!(16))
        );
        assert!(body.get("max_tokens").is_none());
    }
    // A host without the rule keeps folding a default max_tokens into the cap.
    let (provider, transport) = provider_for(plain, json!({"max_tokens":16}));
    provider
        .invoke(canonical(None), Default::default())
        .await
        .unwrap();
    let body = transport.requests.lock().unwrap()[0].body.clone();
    assert_eq!(body["max_completion_tokens"], 16);
    assert!(body.get("max_tokens").is_none());
}
