//! A flat Chat request is sent without what it addresses to another provider, and is told so.
//! The Messages case is in `compatible_messages_reasoning.rs`.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::FidelityPolicy;
use tokedex_core::provider::{Provider, RequestContext};
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};
use tokedex_core::types::ChatRequest;
use tokedex_google::GoogleOptions;
use tokedex_openai_compatible::{OpenAiCompatibleOptions, XaiOptions};

#[derive(Default)]
struct Recorded(Mutex<Vec<Value>>);

#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.0.lock().unwrap().push(request.body.clone());
        // Holds an answer in either API's shape.
        Ok(HttpResponse::bytes(
            200,
            json!({
                "id": "fixture", "object": "chat.completion", "created": 1, "model": "fixture",
                "choices": [{"index": 0, "finish_reason": "stop",
                    "message": {"role": "assistant", "content": "ready"}}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
                "responseId": "fixture", "modelVersion": "fixture",
                "candidates": [{"index": 0, "finishReason": "STOP",
                    "content": {"role": "model", "parts": [{"text": "ready"}]}}],
                "usageMetadata": {"promptTokenCount": 1, "candidatesTokenCount": 1, "totalTokenCount": 2},
            })
            .to_string(),
        ))
    }
}

async fn told(provider: &dyn Provider, options: Value, reasoning: Value) -> Vec<(String, String)> {
    let request: ChatRequest = serde_json::from_value(json!({
        "model": "fixture-model",
        "messages": [{"role": "user", "content": "Reply ready."}],
        "providerOptions": options,
        "reasoning": reasoning,
    }))
    .unwrap();
    let context = RequestContext {
        fidelity: Some(FidelityPolicy::Strict),
        ..Default::default()
    };
    let response = provider.chat(request, context).await.unwrap();
    assert_eq!(response.text, "ready");
    response
        .fidelity
        .unwrap()
        .issues
        .unwrap_or_default()
        .into_iter()
        .map(|issue| (issue.code.unwrap_or_default(), issue.path))
        .collect()
}

#[tokio::test]
async fn another_providers_options_and_reasoning_controls_are_left_out_and_told() {
    let recorded = Arc::new(Recorded::default());
    let mut options = OpenAiCompatibleOptions::new("https://host.test");
    options.name = Some("fixture-host".into());
    options.transport = Some(recorded.clone());
    let host = tokedex_openai_compatible::openai_compatible(options).unwrap();
    let xai = tokedex_openai_compatible::xai(XaiOptions {
        api_key: Some("obvious-fixture-key".into()),
        transport: Some(recorded.clone()),
        ..Default::default()
    })
    .unwrap();
    let mut options = GoogleOptions::new("obvious-fixture-key");
    options.transport = Some(recorded.clone());
    let gemini = tokedex_google::google(options).unwrap();

    let elsewhere = json!({"elsewhere": {"fixture_field": 1}});
    let chat: [(&dyn Provider, &str); 2] = [(&host, "fixture-host"), (&xai, "xai")];
    for (provider, name) in chat {
        let issues = told(provider, elsewhere.clone(), json!({"budgetTokens": 1024})).await;
        assert_eq!(
            issues,
            ["$.providerOptions.elsewhere", "$.reasoning.budgetTokens"]
                .map(|path| ("request.addressed_elsewhere".to_owned(), path.to_owned())),
            "{name}"
        );
    }
    let issues = told(&gemini, elsewhere, json!({"mode": "adaptive"})).await;
    assert_eq!(
        issues,
        ["$.providerOptions.elsewhere", "$.reasoning.mode"]
            .map(|path| ("request.addressed_elsewhere".to_owned(), path.to_owned()))
    );
    let sent = recorded.0.lock().unwrap();
    assert_eq!(sent.len(), 3);
    assert!(
        !sent
            .iter()
            .any(|body| body.to_string().contains("fixture_field"))
    );
}
