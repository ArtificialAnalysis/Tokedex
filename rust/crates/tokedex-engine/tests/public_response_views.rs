use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::Arc;
use tokedex_core::errors::RouterError;
use tokedex_core::provider::Provider;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_core::types::ChatRequest;
use tokedex_core::types::Message;
use tokedex_core::types::MessageContent;
use tokedex_openai as openai;
use tokedex_openai::OpenAiApi;
use tokedex_openai::OpenAiOptions;

struct SamplingResponse;
#[async_trait]
impl HttpTransport for SamplingResponse {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let request = request.body;
        let bytes = if request["stream"] == true {
            let mut body = String::new();
            for (text, refusal, terminal) in [
                ("safe", "cannot ", Value::Null),
                (" answer", "comply", json!("stop")),
            ] {
                let packet = json!({"id":"native","model":"invented","choices":[{"index":0,"delta":{"content":text,"refusal":refusal},"finish_reason":terminal,"logprobs":{"content":[{"token":text,"logprob":-0.2,"top_logprobs":[]}]}}]});
                body.push_str(&format!("data: {packet}\n\n"));
            }
            body.push_str("data: [DONE]\n\n");
            body.into_bytes()
        } else {
            serde_json::to_vec(&json!({"id":"native","model":"invented","choices":[{"message":{"role":"assistant","content":"safe answer","refusal":"cannot comply"},"finish_reason":"stop","logprobs":{"content":[{"token":"safe answer","logprob":-0.2,"top_logprobs":[]}]}}]})).unwrap()
        };
        Ok(HttpResponse::bytes(200, bytes))
    }
}

#[tokio::test]
async fn public_chat_keeps_refusals_and_sampling_evidence_without_replaying_logprobs() {
    let mut options = OpenAiOptions::new("obvious-fixture-key");
    options.api = OpenAiApi::ChatCompletions;
    options.transport = Some(Arc::new(SamplingResponse));
    let provider = openai::openai(options).unwrap();
    let request = ChatRequest::builder()
        .model("invented")
        .messages(vec![Message::User {
            content: MessageContent::Text("hello".into()),
        }])
        .build();
    let response = provider
        .chat(request.clone(), RequestContext::new())
        .await
        .unwrap();
    assert_eq!(response.refusal.as_deref(), Some("cannot comply"));
    assert_eq!(
        response.logprobs.as_ref().unwrap()["content"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let assistant = serde_json::to_value(response.assistant.unwrap()).unwrap();
    assert_eq!(assistant["refusal"], "cannot comply");
    assert!(!assistant["replay"].to_string().contains("logprobs"));
    let mut stream = provider.stream(request, RequestContext::new());
    let mut refusals = String::new();
    let mut sampling_fragments = 0;
    let mut terminal = None;
    while let Some(delta) = stream.next().await {
        let delta = delta.unwrap();
        refusals.push_str(delta.refusal.as_deref().unwrap_or(""));
        sampling_fragments += usize::from(delta.logprobs.is_some());
        if delta.finish_reason.is_some() {
            terminal = delta.assistant;
        }
    }
    assert_eq!(refusals, "cannot comply");
    assert_eq!(sampling_fragments, 2);
    let assistant = serde_json::to_value(terminal.unwrap()).unwrap();
    assert_eq!(assistant["refusal"], "cannot comply");
    assert!(!assistant["replay"].to_string().contains("logprobs"));
}
