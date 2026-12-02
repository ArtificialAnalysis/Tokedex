//! The delegation negative, pinned by BEHAVIOUR rather than by wiring.
//!
//! The layer-2 coverage table records these presets as `N/A — covered
//! transitively`, on the strength of reading that `ollama()` and `lm_studio()`
//! hand their `api_key` to `openai_compatible` and define no error builders of
//! their own. Both halves are true today. Neither is CHECKED today, and the
//! table says "settled".
//!
//! WHY NOT ASSERT THE WIRING. "`ollama` passes `api_key` into
//! `OpenAiCompatibleOptions`" is a claim about how the code is spelled. A
//! refactor can satisfy that assertion and still add an unscrubbed error builder
//! — or drop the delegation entirely while some other line keeps the field
//! assignment alive. The coverage table would go on saying N/A, which is worse
//! than an unpinned claim because it reads as verified.
//!
//! SO ASSERT THE BEHAVIOUR: drive the preset at an upstream that rejects while
//! QUOTING the credential, and require the credential to be absent from the
//! resulting error. That fails the moment anyone introduces an error path that
//! does not scrub, however the delegation is spelled — and it keeps passing
//! through any refactor that preserves the property, which is the only thing the
//! table is actually claiming.

use tokedex_core::provider::{Provider, RequestContext};
use tokedex_core::types::{ChatRequest, Message, MessageContent};
use tokedex_local_llm::{LmStudioOptions, OllamaOptions, lm_studio, ollama};
use wiremock::matchers::method;
use wiremock::{Mock, MockServer, ResponseTemplate};

const API_KEY: &str = "local-proxy-token-SENTINEL-9931";
/// Provider prose is discarded even when it contains a non-secret token.
const BYSTANDER: &str = "request-id-abc123";

async fn rejecting_upstream() -> MockServer {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(401).set_body_json(serde_json::json!({
            "error": {
                "message": format!("Incorrect API key provided: {API_KEY}. Trace {BYSTANDER}."),
                "type": "invalid_request_error",
                "code": "invalid_api_key",
            }
        })))
        .mount(&server)
        .await;
    server
}

fn request() -> ChatRequest {
    ChatRequest::builder()
        .model("qwen2.5-coder-7b-instruct")
        .messages(vec![Message::User {
            content: MessageContent::Text("Hi".into()),
        }])
        .build()
}

fn assert_scrubbed(label: &str, err: &tokedex_core::errors::RouterError) {
    let rendered = format!("{err}");
    let serialized = serde_json::to_string(&err.to_data()).expect("serialize");
    for surface in [&rendered, &serialized] {
        assert!(
            !surface.contains(API_KEY),
            "{label}: the credential survived into the error — this preset has an \
             error path that does not scrub, so its `N/A — covered transitively` \
             row in the layer-2 table is wrong: {surface}"
        );
    }
    assert_eq!(rendered, "provider request failed with HTTP 401");
    assert!(!rendered.contains(BYSTANDER));
}

#[tokio::test]
async fn ollama_inherits_the_credential_scrub_from_its_delegate() {
    let server = rejecting_upstream().await;
    let provider = ollama(OllamaOptions {
        base_url: Some(server.uri()),
        api_key: Some(API_KEY.into()),
        ..Default::default()
    })
    .expect("provider builds");

    let err = Provider::chat(&provider, request(), RequestContext::new())
        .await
        .expect_err("upstream rejected");
    assert_scrubbed("ollama", &err);
}

#[tokio::test]
async fn lm_studio_inherits_the_credential_scrub_from_its_delegate() {
    let server = rejecting_upstream().await;
    let provider = lm_studio(LmStudioOptions {
        base_url: Some(server.uri()),
        api_key: Some(API_KEY.into()),
        ..Default::default()
    })
    .expect("provider builds");

    let err = Provider::chat(&provider, request(), RequestContext::new())
        .await
        .expect_err("upstream rejected");
    assert_scrubbed("lm-studio", &err);
}
