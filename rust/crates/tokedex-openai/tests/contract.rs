//! The OpenAI provider contract suite — the first green provider contract,
//! proving the `Provider` trait + `openai_chat` codec + wiremock seam
//! end-to-end (parity goal #1).
//!
//! Port of `providers/openai/src/contract.test.ts`: constructs the
//! `ContractFixtures` from `conformance/vectors/openai/*` and dispatches
//! through `run_provider_contract`, gated on the provider's declared
//! capability set (with the `validate_fixtures` declared-cap ⇒
//! fixtures-present invariant enforced up front).
//!
//! Also carries the end-to-end proof: `chat(&router, "prompt")` and
//! `stream(&router, …)` through `create_router` → runner → provider →
//! wiremock → canonical response.

use std::sync::Arc;

use futures::StreamExt;
use serde_json::json;
use tokedex_core::chat::{ChatCallOptions, chat};
use tokedex_core::finish_reason::FinishReason;
use tokedex_core::provider::Provider;
use tokedex_core::router::{Route, RouterConfig, TokedexRouter, create_router};
use tokedex_core::stream::{StreamCallOptions, stream};
use tokedex_core::types::ChatDelta;
use tokedex_openai::{OpenAiOptions, openai};
use tokedex_test_suite::fixtures::{ContractFixtures, ProviderFactory};
use tokedex_test_suite::helpers::assert_json_subset;
use tokedex_test_suite::run_provider_contract::run_provider_contract;
use tokedex_test_suite::vectors;
use wiremock::matchers::method;
use wiremock::{Mock, MockServer, ResponseTemplate};

fn openai_factory() -> ProviderFactory {
    Box::new(|base_url: &str| {
        let mut opts = OpenAiOptions::new("sk-contract-test");
        opts.input_modalities = Some(vec![tokedex_core::types::InputModality::Image]);
        opts.base_url = Some(base_url.to_owned());
        Arc::new(openai(opts).expect("provider builds")) as Arc<dyn Provider>
    })
}

/// The full capability-gated contract, vector-driven.
#[tokio::test]
async fn openai_provider_contract() {
    let fixtures = ContractFixtures::from_vectors("openai", openai_factory());
    run_provider_contract(&fixtures).await;
}

/// The declared-cap ⇒ fixtures invariant holds for the real openai bundle: the
/// manifest covers every declared capability.
#[test]
fn openai_fixtures_cover_declared_capabilities() {
    let fixtures = ContractFixtures::from_vectors("openai", openai_factory());
    let probe = (fixtures.make_provider)("http://contract-probe.invalid");
    tokedex_test_suite::run_provider_contract::validate_fixtures(&fixtures, probe.capabilities())
        .expect("openai vectors must cover the declared capability set");
}

// ── End-to-end: create_router → run_call → provider → wiremock ────────────

fn router_for(server: &MockServer, model: &str) -> TokedexRouter {
    let mut opts = OpenAiOptions::new("sk-e2e");
    opts.input_modalities = Some(vec![tokedex_core::types::InputModality::Image]);
    opts.base_url = Some(server.uri());
    let provider = openai(opts).expect("provider builds");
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

/// Parity goal #1, non-streaming: a bare prompt through the full engine path
/// resolves to the canonical response recorded in the conformance vectors.
#[tokio::test]
async fn end_to_end_chat_prompt_through_router() {
    let base = vectors::load_base("openai");
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200).set_body_json(base.native_response.clone()))
        .mount(&server)
        .await;
    let router = router_for(&server, "gpt-4o-mini");

    let response = chat(&router, "Hi", ChatCallOptions::default())
        .await
        .expect("end-to-end chat succeeds");

    // The canonical response subset-matches the vector's pinned expectation.
    let as_value = serde_json::to_value(&response).unwrap();
    assert_json_subset(&as_value, &base.expected_response_subset);

    // And the wire body is the vector's nativeRequestSubset EXACTLY (including
    // the provider-owned `stream: false` — asserted at this layer, not the
    // translator's).
    let requests = server.received_requests().await.unwrap();
    let body: serde_json::Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(body, base.native_request_subset);
}

/// Parity goal #1, streaming: a prompt through `stream(&router, …)` yields the
/// recorded delta sequence and terminates cleanly on `[DONE]`.
#[tokio::test]
async fn end_to_end_stream_prompt_through_router() {
    let s = vectors::load_streaming("openai");
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200).set_body_raw(
            s.basic_streaming_sse_body.as_bytes().to_vec(),
            "text/event-stream",
        ))
        .mount(&server)
        .await;
    let router = router_for(&server, "gpt-4o-mini");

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
    let usage = deltas.iter().find_map(|d| d.usage);
    assert_eq!(
        usage.map(|u| u.total_tokens),
        Some(6),
        "usage chunk surfaced"
    );

    // The provider set stream:true + defaulted include_usage on the wire.
    let requests = server.received_requests().await.unwrap();
    let body: serde_json::Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(body["stream"], json!(true));
    assert_eq!(body["stream_options"], json!({ "include_usage": true }));
}

/// Failover: first route 401s (terminal for the route), second route serves —
/// the router surfaces the second provider's response.
#[tokio::test]
async fn end_to_end_failover_to_second_route() {
    let base = vectors::load_base("openai");

    let bad = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(
            ResponseTemplate::new(401)
                .set_body_json(json!({ "error": { "message": "Incorrect API key provided" } })),
        )
        .mount(&bad)
        .await;
    let good = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200).set_body_json(base.native_response.clone()))
        .mount(&good)
        .await;

    let make = |server: &MockServer| {
        let mut opts = OpenAiOptions::new("sk-e2e");
        opts.input_modalities = Some(vec![tokedex_core::types::InputModality::Image]);
        opts.base_url = Some(server.uri());
        Arc::new(openai(opts).unwrap()) as Arc<dyn Provider>
    };
    let router = create_router(RouterConfig {
        routes: vec![
            Route {
                deployment_id: None,
                provider: make(&bad),
                model: "gpt-4o-mini".into(),
                tags: None,
            },
            Route {
                deployment_id: None,
                provider: make(&good),
                model: "gpt-4o-mini".into(),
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
