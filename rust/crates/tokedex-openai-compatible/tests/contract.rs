//! The OpenAI-compatible provider contract suite, driven off the shared
//! `local-llm` conformance vectors (lifted from this package's TS contract
//! fixtures). Proves the generic OpenAI-wire client against the same
//! capability-gated harness the real `openai` provider uses.
//!
//! The factory opts into the kitchen-sink declarative capabilities the local-llm
//! fixtures exercise (`toolCalling`, `parallelToolCalls`, `structuredOutput`,
//! `vision`) — `streaming` is always declared.

use std::sync::Arc;

use tokedex_core::capabilities::ProviderCapability;
use tokedex_core::chat::{ChatCallOptions, chat};
use tokedex_core::provider::Provider;
use tokedex_core::router::{Route, RouterConfig, TokedexRouter, create_router};
use tokedex_openai_compatible::{OpenAiCompatibleOptions, openai_compatible};
use tokedex_test_suite::fixtures::{ContractFixtures, ProviderFactory};
use tokedex_test_suite::helpers::assert_json_subset;
use tokedex_test_suite::run_provider_contract::run_provider_contract;
use tokedex_test_suite::vectors;
use wiremock::matchers::method;
use wiremock::{Mock, MockServer, ResponseTemplate};

fn local_llm_factory() -> ProviderFactory {
    Box::new(|base_url: &str| {
        let mut opts = OpenAiCompatibleOptions::new(base_url.to_owned());
        opts.name = Some("local-test".to_owned());
        opts.capabilities = Some(vec![
            ProviderCapability::ToolCalling,
            ProviderCapability::ParallelToolCalls,
            ProviderCapability::StructuredOutput,
            ProviderCapability::Vision,
        ]);
        Arc::new(openai_compatible(opts).expect("provider builds")) as Arc<dyn Provider>
    })
}

/// The full capability-gated contract, vector-driven.
#[tokio::test]
async fn local_llm_provider_contract() {
    let fixtures = ContractFixtures::from_vectors("local-llm", local_llm_factory());
    run_provider_contract(&fixtures).await;
}

/// The declared-cap ⇒ fixtures invariant holds: the manifest covers every
/// declared capability the factory advertises.
#[test]
fn local_llm_fixtures_cover_declared_capabilities() {
    let fixtures = ContractFixtures::from_vectors("local-llm", local_llm_factory());
    let probe = (fixtures.make_provider)("http://contract-probe.invalid");
    tokedex_test_suite::run_provider_contract::validate_fixtures(&fixtures, probe.capabilities())
        .expect("local-llm vectors must cover the declared capability set");
}

// ── End-to-end: create_router → run_call → provider → wiremock ────────────

#[tokio::test]
async fn end_to_end_chat_prompt_through_router() {
    let base = vectors::load_base("local-llm");
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200).set_body_json(base.native_response.clone()))
        .mount(&server)
        .await;

    let mut opts = OpenAiCompatibleOptions::new(server.uri());
    opts.name = Some("local-test".to_owned());
    let provider = openai_compatible(opts).expect("provider builds");
    let router: TokedexRouter = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider: Arc::new(provider),
            model: "qwen2.5-coder-7b-instruct".into(),
            tags: None,
        }],
        hooks: vec![],
        sinks: vec![],
        observers: vec![],
        retries: None,
    })
    .expect("router builds");

    let response = chat(&router, "Hi", ChatCallOptions::default())
        .await
        .expect("end-to-end chat succeeds");
    let as_value = serde_json::to_value(&response).unwrap();
    assert_json_subset(&as_value, &base.expected_response_subset);

    let requests = server.received_requests().await.unwrap();
    let body: serde_json::Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(body, base.native_request_subset);
}
