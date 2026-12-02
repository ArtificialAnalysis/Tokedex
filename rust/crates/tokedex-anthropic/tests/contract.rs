//! The Anthropic provider contract suite — completes the provider fleet
//! (openai, openai-compatible, local-llm, google, anthropic).
//!
//! Port of `providers/anthropic/src/contract.test.ts`: constructs the
//! `ContractFixtures` from `conformance/vectors/anthropic/*` and dispatches
//! through `run_provider_contract`, gated on the declared capability set (with
//! the `validate_fixtures` declared-cap ⇒ fixtures-present invariant enforced up
//! front). Anthropic exercises the harness's `CacheControlHints` +
//! `StructuredOutput` (forced-tool synthesis) + `MultipleSystemMessages` paths.
//!
//! Also carries the end-to-end proofs through `create_router` →
//! `chat()`/`stream()` → provider → wiremock, including failover.

use std::sync::Arc;

use futures::StreamExt;
use serde_json::json;
use tokedex_anthropic::{AnthropicOptions, anthropic};
use tokedex_core::chat::{ChatCallOptions, chat};
use tokedex_core::finish_reason::FinishReason;
use tokedex_core::provider::Provider;
use tokedex_core::router::{Route, RouterConfig, TokedexRouter, create_router};
use tokedex_core::stream::{StreamCallOptions, stream};
use tokedex_core::types::ChatDelta;
use tokedex_test_suite::fixtures::{ContractFixtures, ProviderFactory};
use tokedex_test_suite::helpers::assert_json_subset;
use tokedex_test_suite::run_provider_contract::run_provider_contract;
use tokedex_test_suite::vectors;
use wiremock::matchers::method;
use wiremock::{Mock, MockServer, ResponseTemplate};

const MODEL: &str = "claude-3-5-haiku-latest";

fn anthropic_factory() -> ProviderFactory {
    Box::new(|base_url: &str| {
        let mut opts = AnthropicOptions::new("sk-ant-contract-test");
        opts.input_modalities = Some(vec![tokedex_core::types::InputModality::Image]);
        opts.max_output_tokens = Some(4096);
        opts.base_url = Some(base_url.to_owned());
        Arc::new(anthropic(opts).expect("provider builds")) as Arc<dyn Provider>
    })
}

/// The full capability-gated contract, vector-driven.
#[tokio::test]
async fn anthropic_provider_contract() {
    let fixtures = ContractFixtures::from_vectors("anthropic", anthropic_factory());
    run_provider_contract(&fixtures).await;
}

/// The anthropic vectors cover every declared capability (incl. the
/// method-bearing `CacheControlHints`).
#[test]
fn anthropic_fixtures_cover_declared_capabilities() {
    let fixtures = ContractFixtures::from_vectors("anthropic", anthropic_factory());
    let probe = (fixtures.make_provider)("http://contract-probe.invalid");
    tokedex_test_suite::run_provider_contract::validate_fixtures(&fixtures, probe.capabilities())
        .expect("anthropic vectors must cover the declared capability set");
}

// ── End-to-end: create_router → runner → provider → wiremock ──────────────

fn router_for(server: &MockServer, model: &str) -> TokedexRouter {
    let mut opts = AnthropicOptions::new("sk-ant-e2e");
    opts.input_modalities = Some(vec![tokedex_core::types::InputModality::Image]);
    opts.max_output_tokens = Some(4096);
    opts.base_url = Some(server.uri());
    let provider = anthropic(opts).expect("provider builds");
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
    let base = vectors::load_base("anthropic");
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200).set_body_json(base.native_response.clone()))
        .mount(&server)
        .await;
    let router = router_for(&server, MODEL);

    let response = chat(&router, "Hi", ChatCallOptions::default())
        .await
        .expect("end-to-end chat succeeds");

    let as_value = serde_json::to_value(&response).unwrap();
    assert_json_subset(&as_value, &base.expected_response_subset);

    // The wire body matches the vector's nativeRequestSubset (model rides the
    // body, max_tokens defaults to 4096, the provider stamps stream:false).
    let requests = server.received_requests().await.unwrap();
    let body: serde_json::Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_json_subset(&body, &base.native_request_subset);
}

#[tokio::test]
async fn end_to_end_stream_prompt_through_router() {
    let s = vectors::load_streaming("anthropic");
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200).set_body_raw(
            s.basic_streaming_sse_body.as_bytes().to_vec(),
            "text/event-stream",
        ))
        .mount(&server)
        .await;
    let router = router_for(&server, MODEL);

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
            .any(|d| d.finish_reason == Some(FinishReason::Stop)),
        "terminal finish reason observed"
    );
    // message_start input_tokens 8 + message_delta output_tokens 2 = 10.
    let usage = deltas.iter().find_map(|d| d.usage);
    assert_eq!(usage.map(|u| u.total_tokens), Some(10));

    // The provider stamped stream:true on the wire (Anthropic terminates on the
    // message_stop event, not a [DONE] sentinel).
    let requests = server.received_requests().await.unwrap();
    let body: serde_json::Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(body["stream"], json!(true));
}

/// Failover: first route 401s (authentication_error — terminal for the route),
/// second route serves — the router surfaces the second provider's response.
#[tokio::test]
async fn end_to_end_failover_to_second_route() {
    let base = vectors::load_base("anthropic");

    let bad = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(401).set_body_json(json!({
            "type": "error",
            "error": { "type": "authentication_error", "message": "invalid x-api-key" }
        })))
        .mount(&bad)
        .await;
    let good = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200).set_body_json(base.native_response.clone()))
        .mount(&good)
        .await;

    let make = |server: &MockServer| {
        let mut opts = AnthropicOptions::new("sk-ant-e2e");
        opts.input_modalities = Some(vec![tokedex_core::types::InputModality::Image]);
        opts.max_output_tokens = Some(4096);
        opts.base_url = Some(server.uri());
        Arc::new(anthropic(opts).unwrap()) as Arc<dyn Provider>
    };
    let router = create_router(RouterConfig {
        routes: vec![
            Route {
                deployment_id: None,
                provider: make(&bad),
                model: MODEL.into(),
                tags: None,
            },
            Route {
                deployment_id: None,
                provider: make(&good),
                model: MODEL.into(),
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
