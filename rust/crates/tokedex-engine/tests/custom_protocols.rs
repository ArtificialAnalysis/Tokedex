//! Operator protocols preserve explicit wire selection, conservative authority and local history.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::types::ChatRequest;
use tokedex_engine::CallOptions as RequestOptions;
mod common;
use common::FixtureEngine as Router;
use futures::StreamExt;
use tokedex_core::continuation::InMemoryContinuationLeaseStore;
use tokedex_core::errors::RouterError;
use tokedex_core::provider::RequestContext;
use tokedex_core::provider_http::ApiKey;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_engine::ContinuationOptions as RouterContinuationOptions;
use tokedex_engine::CustomModel as RouterCustomModel;
use tokedex_engine::CustomProtocol as RouterCustomProtocol;
use tokedex_engine::EngineOptions as RouterOptions;
use tokedex_engine::create_in_memory_response_continuation_store;

#[derive(Default)]
struct Recorded(Mutex<Vec<HttpRequest>>);

struct Golden {
    response: String,
    requests: Mutex<Vec<HttpRequest>>,
}

#[async_trait]
impl HttpTransport for Golden {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.requests.lock().unwrap().push(request);
        Ok(HttpResponse::bytes(200, self.response.clone()))
    }
}

fn response(dialect: &str) -> Value {
    match dialect {
        "responses" => {
            json!({"id":"fixture-response","object":"response","created_at":1,"model":"fixture-upstream","status":"completed",
            "output":[{"type":"message","id":"fixture-item","role":"assistant","status":"completed","content":[{"type":"output_text","text":"ready","annotations":[]}]}],
            "usage":{"input_tokens":3,"output_tokens":2,"total_tokens":5}})
        }
        "messages" => {
            json!({"id":"fixture-message","type":"message","role":"assistant","model":"fixture-upstream",
            "content":[{"type":"text","text":"ready"}],"stop_reason":"end_turn","stop_sequence":null,"usage":{"input_tokens":3,"output_tokens":2}})
        }
        _ => {
            json!({"id":"fixture-chat","object":"chat.completion","created":1,"model":"fixture-upstream",
            "choices":[{"index":0,"finish_reason":"stop","message":{"role":"assistant","content":"ready"}}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}})
        }
    }
}

#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let dialect = request.url.rsplit('/').next().unwrap();
        let body = &request.body;
        let bytes = if body["stream"] != true {
            response(dialect).to_string()
        } else {
            let events = match dialect {
                "responses" => {
                    vec![json!({"type":"response.completed","response":response(dialect)})]
                }
                "messages" => vec![
                    json!({"type":"message_start","message":{"id":"fixture-message","type":"message","role":"assistant","model":"fixture-upstream","content":[],"usage":{"input_tokens":3,"output_tokens":0}}}),
                    json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
                    json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ready"}}),
                    json!({"type":"content_block_stop","index":0}),
                    json!({"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}),
                    json!({"type":"message_stop"}),
                ],
                _ => vec![
                    json!({"id":"fixture-chat","created":1,"model":"fixture-upstream","choices":[{"index":0,"delta":{"role":"assistant","content":"ready"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}),
                ],
            };
            events
                .iter()
                .map(|event| format!("data: {event}\n\n"))
                .collect()
        };
        self.0.lock().unwrap().push(request);
        Ok(HttpResponse::bytes(200, bytes.into_bytes()))
    }
}

fn protocols() -> [RouterCustomProtocol; 3] {
    [
        RouterCustomProtocol::ChatCompletions,
        RouterCustomProtocol::Responses,
        RouterCustomProtocol::Messages {
            api_version: "2023-06-01".into(),
            max_output_tokens: 128,
        },
    ]
}

fn shared_subject(vectors: &Value, case: &Value) -> (Router, Arc<Golden>) {
    let declaration = &case["customModel"];
    let protocol = declaration["protocol"].as_str().unwrap();
    let native = &vectors["responses"][protocol][if case["streaming"] == true {
        "streamed"
    } else {
        "buffered"
    }];
    let transport = Arc::new(Golden {
        response: native["text"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| native["json"].to_string()),
        requests: Mutex::new(vec![]),
    });
    let mut model = RouterCustomModel::new(
        declaration["model"].as_str().unwrap(),
        declaration["baseUrl"].as_str().unwrap(),
    );
    model.protocol = Some(match protocol {
        "openai.chat-completions" => RouterCustomProtocol::ChatCompletions,
        "openai.responses" => RouterCustomProtocol::Responses,
        "anthropic.messages" => RouterCustomProtocol::Messages {
            api_version: declaration["messages"]["apiVersion"]
                .as_str()
                .unwrap()
                .into(),
            max_output_tokens: declaration["messages"]["maxOutputTokens"]
                .as_u64()
                .unwrap()
                .try_into()
                .unwrap(),
        },
        _ => panic!("unknown shared protocol"),
    });
    model.upstream_model = declaration["upstreamModel"].as_str().map(str::to_owned);
    model.api_key = declaration["apiKey"].as_str().map(Into::into);
    let router = Router::new(RouterOptions {
        custom_models: vec![model],
        transport: Some(transport.clone()),
        continuation: RouterContinuationOptions {
            owner_key: Some("fixture-owner".into()),
            ..Default::default()
        },
        ..Default::default()
    })
    .unwrap();
    (router, transport)
}

fn shared_vectors() -> Value {
    let mut vectors: Value = serde_json::from_str(include_str!(
        "../../../../conformance/sdk-runtime/custom-endpoints.v1.json"
    ))
    .unwrap();
    for case in vectors["cases"].as_array_mut().unwrap() {
        if let Some(bytes) = case.get("expectedPromptCacheKeyBytes") {
            let hex: String = bytes
                .as_array()
                .unwrap()
                .iter()
                .map(|byte| format!("{:02x}", u8::try_from(byte.as_u64().unwrap()).unwrap()))
                .collect();
            case["expected"]["body"]["prompt_cache_key"] = json!(hex);
        }
    }
    vectors
}

#[tokio::test]
async fn shared_custom_endpoint_vectors_preserve_native_requests_and_responses() {
    let vectors = shared_vectors();
    let cases = vectors["cases"].as_array().unwrap();
    assert!(!cases.is_empty());
    for case in cases {
        let resources = case["resources"]
            .as_array()
            .cloned()
            .unwrap_or_else(|| vec![json!("responses"), json!("chat")]);
        for resource in resources {
            let (router, transport) = shared_subject(&vectors, case);
            if resource == "responses" {
                let response =
                    invoke(&router, case["input"].clone(), case["streaming"] == true).await;
                assert_eq!(response["status"], "completed", "{}", case["id"]);
                assert_eq!(
                    response["output"][0]["content"][0]["text"], vectors["responseText"],
                    "{}",
                    case["id"]
                );
            } else {
                assert_eq!(resource, "chat");
                let mut input = json!({"model":case["input"]["model"],"messages":case["input"]["input"].as_array().unwrap().iter().map(|item|json!({"role":item["role"],"content":item["content"]})).collect::<Vec<_>>()});
                if let Some(max) = case["input"].get("maxOutputTokens") {
                    input["maxOutputTokens"] = max.clone();
                }
                let input: ChatRequest = serde_json::from_value(input).unwrap();
                let text = if case["streaming"] == true {
                    let mut stream = router.chat_stream(input);
                    let mut text = String::new();
                    while let Some(delta) = stream.next().await {
                        text.push_str(delta.unwrap().text.as_deref().unwrap_or(""));
                    }
                    text
                } else {
                    router.chat_create(input).await.unwrap().text
                };
                assert_eq!(
                    text,
                    vectors["responseText"].as_str().unwrap(),
                    "{}",
                    case["id"]
                );
            }
            let requests = transport.requests.lock().unwrap();
            assert_eq!(requests.len(), 1, "{}", case["id"]);
            assert_eq!(
                requests[0].url,
                case["expected"]["url"].as_str().unwrap(),
                "{}",
                case["id"]
            );
            assert_eq!(requests[0].body, case["expected"]["body"], "{}", case["id"]);
            assert_eq!(
                serde_json::to_value(&requests[0].headers).unwrap(),
                case["expected"]["headers"],
                "{}",
                case["id"]
            );
        }
    }
}

#[tokio::test]
async fn shared_custom_endpoint_refusals_precede_dispatch() {
    let vectors = shared_vectors();
    for case in vectors["refusals"].as_array().unwrap() {
        let (router, transport) = shared_subject(&vectors, case);
        let input = CanonicalResponseRequest::from_value(case["input"].clone()).unwrap();
        if case["streaming"] == true {
            assert!(
                router.stream(input).next().await.unwrap().is_err(),
                "{}",
                case["id"]
            );
        } else {
            assert!(router.respond(input).await.is_err(), "{}", case["id"]);
        }
        assert!(
            transport.requests.lock().unwrap().is_empty(),
            "{}",
            case["id"]
        );
    }
}

fn router(protocol: RouterCustomProtocol, key: Option<ApiKey>) -> (Router, Arc<Recorded>) {
    let mut model =
        RouterCustomModel::new("fixture-custom", "https://synthetic.invalid/prefix/v1/")
            .with_protocol(protocol);
    model.upstream_model = Some("fixture-upstream".into());
    model.api_key = key;
    let transport = Arc::new(Recorded::default());
    let router = Router::new(RouterOptions {
        custom_models: vec![model],
        credentials: Some(Arc::new(|_| Some("unrelated-fixture-key".into()))),
        transport: Some(transport.clone()),
        ..Default::default()
    })
    .unwrap();
    (router, transport)
}

async fn invoke(router: &Router, request: Value, streaming: bool) -> Value {
    let request = CanonicalResponseRequest::from_value(request).unwrap();
    if streaming {
        let mut stream = router.stream(request);
        let mut terminal = None;
        while let Some(event) = stream.next().await {
            let value = serde_json::to_value(event.unwrap()).unwrap();
            if value["type"] == "response.completed" {
                terminal = Some(value["response"].clone());
            }
        }
        terminal.expect("stream must complete")
    } else {
        serde_json::to_value(router.respond(request).await.unwrap()).unwrap()
    }
}

#[tokio::test]
async fn explicit_protocols_select_wire_auth_and_preserve_keyless_execution() {
    for protocol in protocols() {
        for streaming in [false, true] {
            for keyed in [false, true] {
                let (router, transport) = router(
                    protocol.clone(),
                    keyed.then(|| "obvious-placeholder".into()),
                );
                let result = invoke(
                    &router,
                    json!({"model":"fixture-custom","input":"Hello","store":false}),
                    streaming,
                )
                .await;
                assert_eq!(result["status"], "completed");
                assert_eq!(result["output"][0]["content"][0]["text"], "ready");
                let requests = transport.0.lock().unwrap();
                assert_eq!(requests.len(), 1);
                let request = &requests[0];
                let body = &request.body;
                assert_eq!(body["model"], "fixture-upstream");
                assert_eq!(body["stream"], streaming);
                let (path, auth) = match protocol {
                    RouterCustomProtocol::ChatCompletions => ("chat/completions", "authorization"),
                    RouterCustomProtocol::Responses => {
                        assert_eq!(body["store"], false);
                        ("responses", "authorization")
                    }
                    RouterCustomProtocol::Messages { .. } => {
                        assert_eq!(
                            request.headers.get("anthropic-version").map(String::as_str),
                            Some("2023-06-01")
                        );
                        assert!(!request.headers.contains_key("anthropic-beta"));
                        assert_eq!(body["max_tokens"], 128);
                        assert!(body.get("thinking").is_none());
                        assert!(body.get("output_config").is_none());
                        ("messages", "x-api-key")
                    }
                    RouterCustomProtocol::GoogleGenerateContent
                    | RouterCustomProtocol::BedrockConverse => {
                        unreachable!("this fixture exercises server URL protocols")
                    }
                };
                assert_eq!(
                    request.url,
                    format!("https://synthetic.invalid/prefix/v1/{path}")
                );
                let expected = keyed.then_some(if auth == "x-api-key" {
                    "obvious-placeholder"
                } else {
                    "Bearer obvious-placeholder"
                });
                assert_eq!(request.headers.get(auth).map(String::as_str), expected);
                let other = if auth == "authorization" {
                    "x-api-key"
                } else {
                    "authorization"
                };
                assert!(!request.headers.contains_key(other));
            }
        }
    }
}

#[test]
fn messages_declarations_require_installed_version_and_positive_bounded_default() {
    for (version, maximum) in [
        ("unknown", 128),
        ("2023-06-01", 0),
        ("2023-06-01", 1_000_001),
    ] {
        let result = Router::new(RouterOptions {
            custom_models: vec![
                RouterCustomModel::new("fixture-custom", "https://synthetic.invalid")
                    .with_protocol(RouterCustomProtocol::Messages {
                        api_version: version.into(),
                        max_output_tokens: maximum,
                    }),
            ],
            ..Default::default()
        });
        assert!(result.is_err());
    }
}

#[tokio::test]
async fn new_custom_protocols_use_strict_fidelity_without_changing_legacy_chat_policy() {
    for protocol in protocols() {
        for streaming in [false, true] {
            let expected = if protocol == RouterCustomProtocol::ChatCompletions {
                "best_effort"
            } else {
                "strict"
            };
            let decisions = Arc::new(Mutex::new(Vec::new()));
            let captured = decisions.clone();
            let (router, _) = router(protocol.clone(), None);
            let router = router.with_options(RequestOptions {
                on_fidelity_decision: Some(Arc::new(move |decision| {
                    captured
                        .lock()
                        .unwrap()
                        .push(serde_json::to_value(decision).unwrap());
                })),
                ..Default::default()
            });
            invoke(
                &router,
                json!({"model":"fixture-custom","input":"Hello","fidelity":"best_effort"}),
                streaming,
            )
            .await;
            let decisions = decisions.lock().unwrap();
            assert!(!decisions.is_empty());
            assert!(
                decisions
                    .iter()
                    .all(|decision| decision["policy"] == expected)
            );
        }
    }
}

#[tokio::test]
async fn messages_explicit_output_limit_overrides_declared_default() {
    for maximum in [1, 64] {
        let (router, transport) = router(protocols()[2].clone(), None);
        invoke(
            &router,
            json!({"model":"fixture-custom","input":"Hello","maxOutputTokens":maximum}),
            false,
        )
        .await;
        let requests = transport.0.lock().unwrap();
        let body = &requests[0].body;
        assert_eq!(body["max_tokens"], maximum);
    }
    for streaming in [false, true] {
        let (router, transport) = router(protocols()[2].clone(), None);
        let request = CanonicalResponseRequest::from_value(
            json!({"model":"fixture-custom","input":"Hello","maxOutputTokens":256}),
        )
        .unwrap();
        if streaming {
            assert!(router.stream(request).next().await.unwrap().is_err());
        } else {
            assert!(router.respond(request).await.is_err());
        }
        assert!(transport.0.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn responses_refuses_native_stored_controls_before_resolving_credentials() {
    let resolves = Arc::new(AtomicUsize::new(0));
    let observed = resolves.clone();
    let (router, transport) = router(
        RouterCustomProtocol::Responses,
        Some(ApiKey::resolver(move || {
            observed.fetch_add(1, Ordering::SeqCst);
            async { "obvious-placeholder".into() }
        })),
    );
    let controls = [
        json!({"conversation":"fixture-conversation"}),
        json!({"previousResponseId":"fixture-unknown"}),
        json!({"extensions":{"openai.responses":{"previous_response_id":"fixture-previous"}}}),
        json!({"extensions":{"openai.responses":{"previous_response_id":null}}}),
        json!({"extensions":{"openai.responses":{"conversation":"fixture-conversation"}}}),
        json!({"extensions":{"openai.responses":{"store":true}}}),
        json!({"extensions":{"openai.responses":{"background":true}}}),
    ];
    for controls in controls {
        for streaming in [false, true] {
            let mut request = json!({"model":"fixture-custom","input":"Hello"});
            request
                .as_object_mut()
                .unwrap()
                .extend(controls.as_object().unwrap().clone());
            let request = CanonicalResponseRequest::from_value(request).unwrap();
            if streaming {
                assert!(router.stream(request).next().await.unwrap().is_err());
            } else {
                assert!(router.respond(request).await.is_err());
            }
        }
    }
    assert!(transport.0.lock().unwrap().is_empty());
    assert_eq!(resolves.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn responses_continues_router_owned_history_without_provider_storage() {
    for streaming in [false, true] {
        let (router, transport) = router(RouterCustomProtocol::Responses, None);
        let first = invoke(
            &router,
            json!({"model":"fixture-custom","input":"first","store":true}),
            streaming,
        )
        .await;
        invoke(
            &router,
            json!({"model":"fixture-custom","input":"second","previousResponseId":first["id"]}),
            false,
        )
        .await;
        let requests = transport.0.lock().unwrap();
        assert_eq!(requests.len(), 2);
        for request in requests.iter() {
            let body = &request.body;
            assert_eq!(body["store"], false);
            assert!(body.get("previous_response_id").is_none());
        }
        let body = &requests[1].body;
        let history = body["input"].as_array().unwrap();
        assert_eq!(history.len(), 3);
        assert_eq!(history[0]["content"], "first");
        assert_eq!(history[1]["content"][0]["text"], "ready");
        assert_eq!(history[2]["content"], "second");
    }
}

#[tokio::test]
async fn stored_turns_bind_the_protocol_and_messages_profile() {
    let transitions = [
        (
            RouterCustomProtocol::Responses,
            RouterCustomProtocol::ChatCompletions,
        ),
        (
            protocols()[2].clone(),
            RouterCustomProtocol::Messages {
                api_version: "2023-06-01".into(),
                max_output_tokens: 129,
            },
        ),
    ];
    for (before, after) in transitions {
        for streaming in [false, true] {
            let store = create_in_memory_response_continuation_store();
            let now = Arc::new(|| 0);
            let leases = Arc::new(InMemoryContinuationLeaseStore::new(now.clone()));
            let transport = Arc::new(Recorded::default());
            let build = |protocol| {
                Router::new(RouterOptions {
                    custom_models: vec![
                        RouterCustomModel::new("fixture-custom", "https://synthetic.invalid")
                            .with_protocol(protocol),
                    ],
                    transport: Some(transport.clone()),
                    now: Some(now.clone()),
                    continuation: RouterContinuationOptions {
                        store: Some(store.clone()),
                        lease_store: Some(leases.clone()),
                        owner_key: Some("fixture-owner".into()),
                        ttl_ms: None,
                    },
                    ..Default::default()
                })
                .unwrap()
            };
            let original = build(before.clone());
            let initial = invoke(
                &original,
                json!({"model":"fixture-custom","input":"first"}),
                streaming,
            )
            .await;
            let changed = build(after.clone());
            let resume = CanonicalResponseRequest::from_value(
                json!({"model":"fixture-custom","input":"next","previousResponseId":initial["id"]}),
            )
            .unwrap();
            assert!(changed.respond(resume.clone()).await.is_err());
            assert_eq!(transport.0.lock().unwrap().len(), 1);
            original.respond(resume).await.unwrap();
            assert_eq!(transport.0.lock().unwrap().len(), 2);
        }
    }
}

#[tokio::test]
async fn explicit_protocols_do_not_grant_reviewed_reasoning_or_messages_transport_controls() {
    for protocol in [protocols()[1].clone(), protocols()[2].clone()] {
        let (router, transport) = router(protocol.clone(), None);
        let mut refused = vec![json!({"reasoning":{"includeThoughts":true}})];
        if matches!(protocol, RouterCustomProtocol::Messages { .. }) {
            refused.extend([
                json!({"reasoning":{"mode":"manual","budgetTokens":1023}}),
                json!({"providerOptions":{"anthropic":{"betas":["fixture-beta"]}}}),
                json!({"extensions":{"anthropic.messages":{"thinking":{"type":"enabled","budget_tokens":10}}}}),
            ]);
        } else {
            refused.push(json!({"reasoning":{"mode":"pro"}}));
        }
        for controls in refused {
            for streaming in [false, true] {
                let mut request = json!({"model":"fixture-custom","input":"hello","store":false});
                request
                    .as_object_mut()
                    .unwrap()
                    .extend(controls.as_object().unwrap().clone());
                let request = CanonicalResponseRequest::from_value(request).unwrap();
                if streaming {
                    assert!(
                        router.stream(request).next().await.unwrap().is_err(),
                        "{protocol:?}"
                    );
                } else {
                    assert!(router.respond(request).await.is_err(), "{protocol:?}");
                }
            }
        }
        assert!(transport.0.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn server_models_forward_typed_reasoning_in_their_native_protocol() {
    let cases = [
        (
            RouterCustomProtocol::ChatCompletions,
            json!({"effort":"high"}),
            "reasoning_effort",
            json!("high"),
        ),
        (
            RouterCustomProtocol::Responses,
            json!({"effort":"low","summary":"concise","context":"all_turns"}),
            "reasoning",
            json!({"effort":"low","summary":"concise","context":"all_turns"}),
        ),
        (
            RouterCustomProtocol::Messages {
                api_version: "2023-06-01".into(),
                max_output_tokens: 2048,
            },
            json!({"mode":"manual","budgetTokens":1024}),
            "thinking",
            json!({"type":"enabled","budget_tokens":1024}),
        ),
    ];
    for (protocol, reasoning, field, expected) in cases {
        let (router, transport) = router(protocol.clone(), None);
        let request = || {
            CanonicalResponseRequest::from_value(json!({
                "model":"fixture-custom","input":"hello","store":false,"reasoning":reasoning,
            }))
            .unwrap()
        };
        router.respond(request()).await.unwrap();
        let mut events = router.stream(request());
        while let Some(event) = events.next().await {
            event.unwrap();
        }
        let sent = transport.0.lock().unwrap();
        assert_eq!(sent.len(), 2, "{protocol:?}");
        for request in sent.iter() {
            assert_eq!(request.body[field], expected, "{protocol:?}");
        }
    }
}

#[tokio::test]
async fn messages_server_refuses_output_effort_when_the_native_snapshot_cannot_be_restored() {
    let (router, transport) = router(protocols()[2].clone(), None);
    let body = json!({
        "model":"fixture-custom", "messages":[{"role":"user","content":"before"}],
        "thinking":{"type":"disabled"}, "output_config":{"effort":"high"},
    });
    let snapshot =
        Arc::new(tokedex_codecs::public_wire::MessagesRequestSnapshot::decode(&body).unwrap());
    let mut changed = serde_json::to_value(snapshot.request()).unwrap();
    changed["input"] = json!("after");
    let result = router
        .with_options(RequestOptions {
            client_dialect: Some("anthropic.messages".into()),
            messages_request: Some(snapshot),
            ..Default::default()
        })
        .respond(CanonicalResponseRequest::from_value(changed).unwrap())
        .await;
    let sent = transport.0.lock().unwrap();
    assert!(
        sent.is_empty(),
        "the encoder dispatched {:?}",
        sent.iter().map(|request| &request.body).collect::<Vec<_>>()
    );
    let error = result.unwrap_err();
    assert!(
        error.to_string().contains("$.output_config.effort"),
        "{error}"
    );
}

#[tokio::test]
async fn a_server_custom_model_is_refused_on_another_client_dialect() {
    let dialects = [
        "openai.chat-completions",
        "openai.responses",
        "anthropic.messages",
    ];
    for (protocol, own) in protocols().into_iter().zip(dialects) {
        let (router, transport) = router(protocol.clone(), None);
        for client in dialects {
            let request = CanonicalResponseRequest::from_value(
                json!({"model":"fixture-custom","input":"hello","store":false}),
            )
            .unwrap();
            let result = router
                .with_options(RequestOptions {
                    client_dialect: Some(client.into()),
                    ..Default::default()
                })
                .respond(request)
                .await;
            if client == own {
                result.unwrap();
                continue;
            }
            let Err(tokedex_engine::EngineError::Gateway(error)) = result else {
                panic!("{protocol:?} on {client}: {:?}", result.map(|_| ()))
            };
            assert_eq!(error.kind, tokedex_engine::GatewayErrorKind::BadRequest);
            assert_eq!(
                error.message,
                "model is not installed for this client dialect"
            );
        }
        // Only the call on its own API reached the server.
        assert_eq!(transport.0.lock().unwrap().len(), 1, "{protocol:?}");
    }
}
