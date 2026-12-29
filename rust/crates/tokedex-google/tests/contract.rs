//! The Google provider contract suite — the third distinct API proving the
//! `Provider` trait + the contract harness generalize (after openai).
//!
//! Port of `providers/google/src/contract.test.ts`: constructs the
//! `ContractFixtures` from `conformance/vectors/google/*` and dispatches
//! through `run_provider_contract`, gated on the declared capability set.
//! Google exercises the harness's divergent-wire knobs: `modelInWireBody:
//! false` (model rides the URL path) and `wireMessagesKey: "contents"`.
//!
//! Also carries the end-to-end proofs through `create_router` →
//! `chat()`/`stream()` → provider → wiremock.

use std::sync::Arc;

use futures::StreamExt;
use tokedex_core::chat::{ChatCallOptions, chat};
use tokedex_core::finish_reason::FinishReason;
use tokedex_core::ir::FidelityPolicy;
use tokedex_core::provider::Provider;
use tokedex_core::router::{Route, RouterConfig, TokedexRouter, create_router};
use tokedex_core::stream::{StreamCallOptions, stream};
use tokedex_core::tools::ToolDef;
use tokedex_core::types::{ChatDelta, ChatRequest};
use tokedex_google::{GoogleOptions, google};
use tokedex_test_suite::fixtures::{ContractFixtures, ProviderFactory};
use tokedex_test_suite::helpers::assert_json_subset;
use tokedex_test_suite::run_provider_contract::run_provider_contract;
use tokedex_test_suite::vectors;
use wiremock::matchers::method;
use wiremock::{Mock, MockServer, ResponseTemplate};

fn google_factory() -> ProviderFactory {
    Box::new(|base_url: &str| {
        let mut opts = GoogleOptions::new("ai-studio-contract-key");
        opts.input_modalities = Some(vec![
            tokedex_core::types::InputModality::Image,
            tokedex_core::types::InputModality::File,
            tokedex_core::types::InputModality::Audio,
            tokedex_core::types::InputModality::Video,
        ]);
        opts.base_url = Some(base_url.to_owned());
        Arc::new(google(opts).expect("provider builds")) as Arc<dyn Provider>
    })
}

/// The full capability-gated contract, vector-driven.
#[tokio::test]
async fn google_provider_contract() {
    let fixtures = ContractFixtures::from_vectors("google", google_factory());
    run_provider_contract(&fixtures).await;
}

/// The google vectors cover every declared capability.
#[test]
fn google_fixtures_cover_declared_capabilities() {
    let fixtures = ContractFixtures::from_vectors("google", google_factory());
    let probe = (fixtures.make_provider)("http://contract-probe.invalid");
    tokedex_test_suite::run_provider_contract::validate_fixtures(&fixtures, probe.capabilities())
        .expect("google vectors must cover the declared capability set");
}

// ── End-to-end: create_router → runner → provider → wiremock ──────────────

fn router_for(server: &MockServer, model: &str) -> TokedexRouter {
    let mut opts = GoogleOptions::new("ai-studio-e2e-key");
    opts.input_modalities = Some(vec![
        tokedex_core::types::InputModality::Image,
        tokedex_core::types::InputModality::File,
        tokedex_core::types::InputModality::Audio,
        tokedex_core::types::InputModality::Video,
    ]);
    opts.base_url = Some(server.uri());
    let provider = google(opts).expect("provider builds");
    create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider: Arc::new(provider),
            model: model.to_owned(),
            tags: None,
        }],
        hooks: vec![],
        sinks: vec![],
        observers: vec![],
        retries: None,
    })
    .expect("router builds")
}

#[tokio::test]
async fn end_to_end_chat_prompt_through_router() {
    let base = vectors::load_base("google");
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200).set_body_json(base.native_response.clone()))
        .mount(&server)
        .await;
    let router = router_for(&server, "gemini-2.0-flash");

    let response = chat(&router, "Hi", ChatCallOptions::default())
        .await
        .expect("end-to-end chat succeeds");

    let as_value = serde_json::to_value(&response).unwrap();
    assert_json_subset(&as_value, &base.expected_response_subset);

    // The request hit the model-in-path URL with the vector's wire body.
    let requests = server.received_requests().await.unwrap();
    assert!(
        requests[0]
            .url
            .path()
            .ends_with("/models/gemini-2.0-flash:generateContent"),
        "model rides the URL path: {}",
        requests[0].url.path()
    );
    let body: serde_json::Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(body, base.native_request_subset, "exact wire body");
}

/// The tool helper marks a tool whose schema fits a strict mode. No caller asked for one, so a
/// provider without it still serves the tool under strict fidelity.
#[tokio::test]
async fn a_strict_compatible_tool_is_served_under_strict_fidelity() {
    let base = vectors::load_base("google");
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200).set_body_json(base.native_response.clone()))
        .mount(&server)
        .await;
    let router = router_for(&server, "gemini-2.0-flash");
    let schema =
        serde_json::json!({"type": "object", "properties": {}, "additionalProperties": false});
    let mut lookup = ToolDef::passthrough("lookup", "Look it up.", schema);
    lookup.strict_compatible = Some(true);
    let mut request: ChatRequest = serde_json::from_value(serde_json::json!({
        "model": "gemini-2.0-flash",
        "messages": [{"role": "user", "content": "Hi"}],
    }))
    .unwrap();
    request.tools = Some(vec![lookup]);

    for fidelity in [FidelityPolicy::Strict, FidelityPolicy::BestEffort] {
        let options = ChatCallOptions {
            fidelity: Some(fidelity),
            ..Default::default()
        };
        let response = chat(&router, request.clone(), options)
            .await
            .expect("the tool is served");
        let decision = response.fidelity.expect("a fidelity decision");
        assert!(decision.degradations.is_empty());
        assert!(decision.issues.iter().flatten().any(|issue| {
            issue.path == "$.strictTools"
                && issue.code.as_deref() == Some("request.legacy_chat_shape")
        }));
    }
    let requests = server.received_requests().await.unwrap();
    for request in &requests {
        let body: serde_json::Value = serde_json::from_slice(&request.body).unwrap();
        let declared = &body["tools"][0]["functionDeclarations"][0];
        assert_eq!(declared["name"], "lookup");
        assert!(declared.get("strict").is_none());
    }
}

#[tokio::test]
async fn end_to_end_stream_prompt_through_router() {
    let s = vectors::load_streaming("google");
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200).set_body_raw(
            s.basic_streaming_sse_body.as_bytes().to_vec(),
            "text/event-stream",
        ))
        .mount(&server)
        .await;
    let router = router_for(&server, "gemini-2.0-flash");

    let mut deltas: Vec<ChatDelta> = Vec::new();
    let mut delta_stream = stream(&router, "Hi", StreamCallOptions::default());
    while let Some(item) = delta_stream.next().await {
        deltas.push(item.expect("happy-path stream"));
    }

    let text: String = deltas.iter().filter_map(|d| d.text.clone()).collect();
    assert_eq!(text, "Hello!");
    assert!(
        deltas
            .iter()
            .any(|d| d.finish_reason == Some(FinishReason::Stop))
    );
    let usage = deltas.iter().find_map(|d| d.usage);
    assert_eq!(usage.map(|u| u.total_tokens), Some(10));

    // The stream URL carried alt=sse.
    let requests = server.received_requests().await.unwrap();
    assert!(
        requests[0]
            .url
            .path()
            .ends_with("/models/gemini-2.0-flash:streamGenerateContent")
    );
    assert_eq!(requests[0].url.query(), Some("alt=sse"));
}

/// Failover: first route 401s (UNAUTHENTICATED — terminal), second serves.
#[tokio::test]
async fn end_to_end_failover_to_second_route() {
    let base = vectors::load_base("google");

    let bad = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(401).set_body_json(serde_json::json!({
            "error": { "code": 401, "status": "UNAUTHENTICATED", "message": "API key not valid." }
        })))
        .mount(&bad)
        .await;
    let good = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200).set_body_json(base.native_response.clone()))
        .mount(&good)
        .await;

    let make = |server: &MockServer| {
        let mut opts = GoogleOptions::new("k");
        opts.input_modalities = Some(vec![
            tokedex_core::types::InputModality::Image,
            tokedex_core::types::InputModality::File,
            tokedex_core::types::InputModality::Audio,
            tokedex_core::types::InputModality::Video,
        ]);
        opts.base_url = Some(server.uri());
        Arc::new(google(opts).unwrap()) as Arc<dyn Provider>
    };
    let router = create_router(RouterConfig {
        routes: vec![
            Route {
                deployment_id: None,
                provider: make(&bad),
                model: "gemini-2.0-flash".into(),
                tags: None,
            },
            Route {
                deployment_id: None,
                provider: make(&good),
                model: "gemini-2.0-flash".into(),
                tags: None,
            },
        ],
        hooks: vec![],
        sinks: vec![],
        observers: vec![],
        retries: None,
    })
    .unwrap();

    let response = chat(&router, "Hi", ChatCallOptions::default())
        .await
        .expect("failover reaches the healthy route");
    assert_eq!(response.text, "Hello!");
    assert_eq!(bad.received_requests().await.unwrap().len(), 1);
    assert_eq!(good.received_requests().await.unwrap().len(), 1);
}
