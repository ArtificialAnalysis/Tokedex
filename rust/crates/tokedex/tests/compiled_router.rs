use async_trait::async_trait;
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};
use tokedex_core::continuation::InMemoryContinuationLeaseStore;
use tokedex_core::errors::ConfigurationErrorSubkind;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::RequestContext;
use tokedex_engine::EngineError as Error;
use tokedex_engine::GatewayErrorKind;
#[path = "../../tokedex-engine/tests/common/mod.rs"]
mod common;
use common::FixtureEngine as Router;
use futures::StreamExt;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_engine::ContinuationOptions as RouterContinuationOptions;
use tokedex_engine::CustomModel as RouterCustomModel;
use tokedex_engine::EngineOptions as RouterOptions;
use tokedex_engine::create_in_memory_response_continuation_store;

struct Recorded {
    responses: Mutex<VecDeque<String>>,
    requests: Mutex<Vec<HttpRequest>>,
}
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _context: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.requests.lock().unwrap().push(request);
        let body = self.responses.lock().unwrap().pop_front().ok_or_else(|| {
            RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::InvalidConfig,
                message: "unexpected dispatch".into(),
                source: None,
            }
        })?;
        Ok(HttpResponse::bytes(200, body.into_bytes()))
    }
}
fn recorded(responses: Vec<Value>) -> Arc<Recorded> {
    Arc::new(Recorded {
        responses: Mutex::new(
            responses
                .into_iter()
                .map(|response| response.to_string())
                .collect(),
        ),
        requests: Mutex::new(Vec::new()),
    })
}
fn completion(content: Value) -> Value {
    json!({"id":"provider_turn","choices":[{"index":0,"finish_reason":if content.get("tool_calls").is_some(){"tool_calls"}else{"stop"},"message":content}],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}})
}
fn request(model: &str, input: Value) -> CanonicalResponseRequest {
    CanonicalResponseRequest::from_value(json!({"model":model,"input":input})).unwrap()
}

#[tokio::test]
async fn custom_server_is_keyless_and_stream_requires_a_terminal() {
    let transport = recorded(vec![completion(
        json!({"role":"assistant","content":"answer"}),
    )]);
    let router = Router::new(RouterOptions {
        credentials: Some(Arc::new(|_| Some("unrelated-fixture-key".into()))),
        transport: Some(transport.clone()),
        custom_models: vec![RouterCustomModel::new(
            "fixture-local",
            "http://127.0.0.1:9",
        )],
        ..Default::default()
    })
    .unwrap();
    let response = router
        .respond(request("fixture-local", json!("question")))
        .await
        .unwrap();
    assert_eq!(response.output.len(), 1);
    {
        let requests = transport.requests.lock().unwrap();
        assert_eq!(requests.len(), 1);
        assert!(!requests[0].headers.contains_key("authorization"));
    }
    transport.responses.lock().unwrap().push_back("data: {\"id\":\"unfinished\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"partial\"}}]}\n\n".into());
    let mut stream = router.stream(request("fixture-local", json!("question")));
    let mut failed = false;
    while let Some(event) = stream.next().await {
        if event.is_err() {
            failed = true;
            break;
        }
    }
    assert!(
        failed,
        "opening a stream does not establish successful completion"
    );
}

#[tokio::test]
async fn custom_chat_cap_uses_the_reviewed_host_field_at_its_base_url() {
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    // Any reviewed row that documents only max_tokens, so no provider is named here.
    let host = catalogue.facts()["openAiCompatibleHosts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| {
            row["maxTokensField"] == "max_tokens" && !row["origin"].as_str().unwrap().contains('{')
        })
        .expect("a reviewed row documents max_tokens");
    let prefix = host["pathPrefix"].as_str().unwrap_or("/v1");
    let reviewed = format!(
        "{}{}",
        host["origin"].as_str().unwrap(),
        prefix.strip_suffix("/v1").unwrap_or(prefix)
    );
    let host_name = reqwest::Url::parse(&reviewed)
        .unwrap()
        .host_str()
        .unwrap()
        .to_owned();
    for (base_url, field, absent) in [
        (reviewed.clone(), "max_tokens", "max_completion_tokens"),
        (
            format!("{reviewed}/v1"),
            "max_tokens",
            "max_completion_tokens",
        ),
        // The transport reaches the same server for a cased host or an explicit default port.
        (
            reviewed.replacen(&host_name, &host_name.to_uppercase(), 1),
            "max_tokens",
            "max_completion_tokens",
        ),
        (
            reviewed.replacen(&host_name, &format!("{host_name}:443"), 1),
            "max_tokens",
            "max_completion_tokens",
        ),
        // A server no reviewed row names keeps the Chat default.
        (
            "http://127.0.0.1:9".to_owned(),
            "max_completion_tokens",
            "max_tokens",
        ),
    ] {
        let transport = recorded(vec![completion(
            json!({"role":"assistant","content":"answer"}),
        )]);
        let router = Router::new(RouterOptions {
            transport: Some(transport.clone()),
            custom_models: vec![RouterCustomModel::new("fixture-local", &base_url)],
            ..Default::default()
        })
        .unwrap();
        router
            .respond(
                CanonicalResponseRequest::from_value(
                    json!({"model":"fixture-local","input":"question","maxOutputTokens":16}),
                )
                .unwrap(),
            )
            .await
            .unwrap();
        let requests = transport.requests.lock().unwrap();
        assert_eq!(requests[0].body[field], 16, "{base_url}");
        assert!(requests[0].body.get(absent).is_none(), "{base_url}");
    }
}

#[tokio::test]
async fn an_invalid_provider_response_names_its_part_without_provider_detail() {
    // A synthetic secret in the provider's body, in an unknown field and in the content.
    let sentinel = "sk-tokedex-sentinel-000000000000";
    let mut body = completion(json!({"role":"assistant","content":format!("answer {sentinel}")}));
    body[sentinel] = json!(sentinel);
    body["usage"] = json!({"prompt_tokens":3,"completion_tokens":2,"total_tokens":9});
    let transport = recorded(vec![body]);
    let router = Router::new(RouterOptions {
        transport: Some(transport.clone()),
        custom_models: vec![RouterCustomModel::new(
            "fixture-local",
            "http://127.0.0.1:9",
        )],
        ..Default::default()
    })
    .unwrap();
    let error = router
        .respond(request("fixture-local", json!("question")))
        .await
        .unwrap_err();
    let shown = format!("{error} {error:?}");
    assert!(
        shown.contains("invalid canonical response (usage)"),
        "{shown}"
    );
    assert!(!shown.contains(sentinel), "{shown}");
}

#[tokio::test]
async fn shared_stores_continue_tools_and_enforce_owner_and_expiry() {
    let transport = recorded(vec![
        completion(
            json!({"role":"assistant","content":null,"tool_calls":[{"id":"fixture_call","type":"function","function":{"name":"lookup","arguments":"{}"}}]}),
        ),
        completion(json!({"role":"assistant","content":"finished"})),
    ]);
    let clock = Arc::new(AtomicU64::new(100));
    let now = {
        let clock = clock.clone();
        Arc::new(move || clock.load(Ordering::SeqCst)) as Arc<dyn Fn() -> u64 + Send + Sync>
    };
    let store = create_in_memory_response_continuation_store();
    let leases = Arc::new(InMemoryContinuationLeaseStore::new(now.clone()));
    let build = |owner: &str| {
        Router::new(RouterOptions {
            credentials: Some(Arc::new(|_| None)),
            transport: Some(transport.clone()),
            custom_models: vec![RouterCustomModel::new(
                "fixture-local",
                "http://127.0.0.1:9",
            )],
            continuation: RouterContinuationOptions {
                store: Some(store.clone()),
                lease_store: Some(leases.clone()),
                owner_key: Some(owner.into()),
                ttl_ms: Some(100),
            },
            now: Some(now.clone()),
            ..Default::default()
        })
        .unwrap()
    };
    let first = build("owner")
        .respond(request("fixture-local", json!("look it up")))
        .await
        .unwrap();
    let follow=CanonicalResponseRequest::from_value(json!({"model":"fixture-local","previousResponseId":first.id,"input":[{"type":"function_call_output","callId":"fixture_call","output":"42"}]})).unwrap();
    let denied = build("another-owner")
        .respond(follow.clone())
        .await
        .unwrap_err();
    assert!(
        matches!(denied,Error::Gateway(error)if error.kind==GatewayErrorKind::PreviousResponseNotFound)
    );
    let second = build("owner").respond(follow.clone()).await.unwrap();
    assert_eq!(second.output.len(), 1);
    {
        let sent = transport.requests.lock().unwrap();
        let body = sent[1].body.to_string();
        assert!(
            body.contains("fixture_call") && body.contains("42") && body.contains("look it up")
        );
    }
    clock.store(201, Ordering::SeqCst);
    let expired = build("owner").respond(follow).await.unwrap_err();
    assert!(
        matches!(expired,Error::Gateway(error)if error.kind==GatewayErrorKind::PreviousResponseNotFound)
    );
    assert_eq!(transport.requests.lock().unwrap().len(), 2);
}

#[test]
fn shared_continuation_requires_both_stores_and_an_owner() {
    let result = Router::new(RouterOptions {
        continuation: RouterContinuationOptions {
            store: Some(create_in_memory_response_continuation_store()),
            ..Default::default()
        },
        ..Default::default()
    });
    assert!(result.is_err());
}

#[tokio::test]
async fn continuation_reservation_and_credential_rotation_refuse_before_dispatch() {
    let transport = recorded(vec![completion(
        json!({"role":"assistant","content":"first"}),
    )]);
    let store = create_in_memory_response_continuation_store();
    let now = Arc::new(|| 100_u64);
    let leases = Arc::new(InMemoryContinuationLeaseStore::new(now.clone()));
    let key = Arc::new(Mutex::new("fixture-account-one".to_owned()));
    let credential = key.clone();
    let mut custom = RouterCustomModel::new("fixture-reserved", "http://127.0.0.1:9");
    custom.api_key = Some(tokedex_openai::ApiKey::resolver(move || {
        let credential = credential.clone();
        async move { credential.lock().unwrap().clone() }
    }));
    let router = Router::new(RouterOptions {
        transport: Some(transport.clone()),
        custom_models: vec![custom],
        continuation: RouterContinuationOptions {
            store: Some(store.clone()),
            lease_store: Some(leases),
            owner_key: Some("fixture-owner".into()),
            ttl_ms: Some(100),
        },
        now: Some(now),
        ..Default::default()
    })
    .unwrap();
    let first = router
        .respond(request("fixture-reserved", json!("first")))
        .await
        .unwrap();
    assert!(
        store
            .reserve(&first.id, "another-inflight-turn", 200, 100)
            .await
    );
    let follow = CanonicalResponseRequest::from_value(
        json!({"model":"fixture-reserved","previousResponseId":first.id,"input":"continue"}),
    )
    .unwrap();
    let blocked = router.respond(follow.clone()).await.unwrap_err();
    assert!(matches!(blocked, Error::Gateway(error) if error.kind == GatewayErrorKind::Conflict));
    store.release(&first.id, "another-inflight-turn").await;
    *key.lock().unwrap() = "fixture-account-two".into();
    let rotated = router.respond(follow).await.unwrap_err();
    assert!(
        matches!(rotated, Error::Gateway(error) if error.kind == GatewayErrorKind::PreviousResponseNotFound)
    );
    assert_eq!(transport.requests.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn compiled_router_refuses_several_candidates_before_dispatch() {
    let transport = recorded(Vec::new());
    let router = Router::new(RouterOptions {
        transport: Some(transport.clone()),
        custom_models: vec![RouterCustomModel::new(
            "fixture-single",
            "http://127.0.0.1:9",
        )],
        ..Default::default()
    })
    .unwrap();
    let respond = |count: Value| {
        let request = CanonicalResponseRequest::from_value(
            json!({"model":"fixture-single","input":"hello","candidateCount":count}),
        )
        .unwrap();
        router.respond(request)
    };
    assert!(respond(json!(2)).await.is_err());
    assert!(transport.requests.lock().unwrap().is_empty());
    // Null leaves the count to the provider, whose only answer is one.
    let _ = respond(Value::Null).await;
    assert_eq!(transport.requests.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn compiled_router_accepts_the_public_console_observer_without_content_in_logs() {
    let transport = recorded(vec![completion(
        json!({"role":"assistant","content":"fixture-private-response"}),
    )]);
    let lines = Arc::new(Mutex::new(Vec::<String>::new()));
    let output = lines.clone();
    let router = Router::new(RouterOptions {
        transport: Some(transport),
        custom_models: vec![RouterCustomModel::new(
            "fixture-console",
            "http://127.0.0.1:9",
        )],
        observer: Some(Arc::new(
            tokedex_core::factories::console_observer::console_observer(
                tokedex_core::factories::console_observer::ConsoleObserverOptions {
                    log: Some(Arc::new(move |line| output.lock().unwrap().push(line))),
                    verbose: false,
                },
            ),
        )),
        ..Default::default()
    })
    .unwrap();
    router
        .respond(request("fixture-console", json!("fixture-private-prompt")))
        .await
        .unwrap();
    let output = lines.lock().unwrap().join("\n");
    assert!(output.contains("route-select") && output.contains("completion"));
    assert!(!output.contains("fixture-private-prompt"));
    assert!(!output.contains("fixture-private-response"));
}

#[tokio::test]
async fn public_tool_run_replays_the_validated_assistant_call_without_adding_fields() {
    use tokedex::Router;

    #[derive(serde::Deserialize, schemars::JsonSchema)]
    struct Lookup {
        key: String,
    }
    let transport = recorded(vec![
        completion(
            json!({"role":"assistant","content":null,"tool_calls":[{"id":"call_fixture","type":"function","function":{"name":"lookup","arguments":"{\"key\":\"fixture\"}"}}]}),
        ),
        completion(json!({"role":"assistant","content":"fixture answer"})),
    ]);
    let router = Router::new(RouterOptions {
        transport: Some(transport.clone()),
        custom_models: vec![RouterCustomModel::new(
            "fixture-local",
            "http://127.0.0.1:9",
        )],
        ..Default::default()
    })
    .unwrap();
    let lookup = tokedex_core::tools::tool::<Lookup, _, _, _, std::convert::Infallible>(
        "lookup",
        "Look up one fixture key.",
        |input| async move {
            assert_eq!(input.key, "fixture");
            Ok("fixture answer")
        },
    );
    let result = tokedex::run_tools(
        &router,
        tokedex::RunRequest::new("fixture-local", "Look up fixture.").options(
            tokedex_core::run::RunOptions {
                tools: vec![lookup],
                max_steps: Some(3),
                ..Default::default()
            },
        ),
    )
    .await
    .unwrap();
    assert!(
        serde_json::to_string(&result)
            .unwrap()
            .contains("fixture answer")
    );
    let requests = transport.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(
        requests[1].body["messages"][1]["tool_calls"][0]["id"],
        "call_fixture"
    );
    assert_eq!(
        requests[1].body["messages"][2]["tool_call_id"],
        "call_fixture"
    );
    assert_eq!(requests[1].body["messages"][2]["content"], "fixture answer");
    let replay = serde_json::to_value(&result.steps[0].response.assistant).unwrap();
    let call = replay["replay"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["type"] == "function_call")
        .unwrap();
    assert!(call.get("content").is_none());
}

#[tokio::test]
async fn repeated_stream_roles_and_empty_opening_text_preserve_reasoning_order() {
    let transport = recorded(vec![]);
    let packets = [
        json!({"choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}),
        json!({"choices":[{"index":0,"delta":{"role":"assistant","content":null}}]}),
        json!({"choices":[{"index":0,"delta":{"reasoning_content":"Think first."}}]}),
        json!({"choices":[{"index":0,"delta":{"content":"answer"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}),
    ];
    transport.responses.lock().unwrap().push_back(
        packets
            .iter()
            .map(|packet| format!("data: {packet}\n\n"))
            .collect::<String>()
            + "data: [DONE]\n\n",
    );
    let router = Router::new(RouterOptions {
        transport: Some(transport.clone()),
        custom_models: vec![RouterCustomModel::new(
            "fixture-local",
            "http://127.0.0.1:9",
        )],
        ..Default::default()
    })
    .unwrap();
    let mut stream = router.stream(request("fixture-local", json!("hello")));
    let mut accumulator = tokedex_core::ir::CanonicalStreamAccumulator::new();
    while let Some(event) = stream.next().await {
        accumulator.apply(&event.unwrap()).unwrap();
    }
    let response = serde_json::to_value(accumulator.value().unwrap()).unwrap();
    assert_eq!(response["output"][0]["type"], "reasoning");
    assert_eq!(response["output"][0]["content"][0]["text"], "Think first.");
    assert_eq!(response["output"][1]["type"], "message");
    assert_eq!(response["output"][1]["role"], "assistant");
    assert_eq!(response["output"][1]["content"][0]["text"], "answer");
    assert_eq!(transport.requests.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn chat_reasoning_sent_as_reasoning_is_kept_buffered_and_streamed() {
    let buffered =
        completion(json!({"role":"assistant","reasoning":"Think first.","content":"answer"}));
    let packets = [
        json!({"choices":[{"index":0,"delta":{"role":"assistant","reasoning":"Think first."}}]}),
        json!({"choices":[{"index":0,"delta":{"content":"answer"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}),
    ];
    let transport = recorded(vec![buffered]);
    transport.responses.lock().unwrap().push_back(
        packets
            .iter()
            .map(|packet| format!("data: {packet}\n\n"))
            .collect::<String>()
            + "data: [DONE]\n\n",
    );
    let router = Router::new(RouterOptions {
        transport: Some(transport.clone()),
        custom_models: vec![RouterCustomModel::new(
            "fixture-local",
            "http://127.0.0.1:9",
        )],
        ..Default::default()
    })
    .unwrap();
    let response = serde_json::to_value(
        router
            .respond(request("fixture-local", json!("hello")))
            .await
            .unwrap(),
    )
    .unwrap();
    let mut stream = router.stream(request("fixture-local", json!("hello")));
    let mut accumulator = tokedex_core::ir::CanonicalStreamAccumulator::new();
    while let Some(event) = stream.next().await {
        accumulator.apply(&event.unwrap()).unwrap();
    }
    let streamed = serde_json::to_value(accumulator.value().unwrap()).unwrap();
    for output in [&response["output"], &streamed["output"]] {
        assert_eq!(output[0]["type"], "reasoning", "{output}");
        assert_eq!(output[0]["content"][0]["text"], "Think first.");
        assert_eq!(output[1]["content"][0]["text"], "answer");
    }
}
